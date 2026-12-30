package io.github.azzamaldulaylan.packageawy.ide

import com.intellij.openapi.Disposable
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.newvfs.events.VFileCopyEvent
import com.intellij.openapi.vfs.newvfs.events.VFileCreateEvent
import com.intellij.openapi.vfs.newvfs.events.VFileDeleteEvent
import com.intellij.openapi.vfs.newvfs.events.VFileEvent
import com.intellij.openapi.vfs.newvfs.events.VFileMoveEvent
import com.intellij.openapi.vfs.newvfs.events.VFilePropertyChangeEvent
import io.github.azzamaldulaylan.packageawy.files.ExactWatch
import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import io.github.azzamaldulaylan.packageawy.files.FileWatchRegistration
import io.github.azzamaldulaylan.packageawy.files.WatchMatcher
import io.github.azzamaldulaylan.packageawy.git.GitHeadState
import io.github.azzamaldulaylan.packageawy.git.GitHeadWatcher
import java.nio.file.Path
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** `files/watch` and `git/watchHead` on one VFS listener per project. */
class FileEvents internal constructor(
    private val project: Project, parent: Disposable, pending: (ObservationUpdate) -> Unit,
    private val access: FileEventAccess, private val probe: ExactEntryProbe = ExactEntryProbe(),
    private val barrier: () -> java.util.concurrent.CompletableFuture<Unit> = { java.util.concurrent.CompletableFuture.completedFuture(Unit) },
) {
    constructor(project: Project, parent: Disposable, pending: (ObservationUpdate) -> Unit,
        barrier: () -> java.util.concurrent.CompletableFuture<Unit>) :
        this(project, parent, pending, IdeFileEventAccess(project), barrier = barrier)

    private val registrations = CopyOnWriteArrayList<AutoCloseable>()
    private val closed = java.util.concurrent.atomic.AtomicBoolean()

    private class FileWatch(val matcher: WatchMatcher, val exact: ExactWatch?, val listener: (FileWatchEvent) -> Unit)

    private val fileWatches = CopyOnWriteArrayList<FileWatch>()
    private val headWatches = CopyOnWriteArrayList<GitHeadWatcher>()

    private val events = Executors.newSingleThreadScheduledExecutor { task ->
        Thread(task, "Packageawy VFS observation").apply { isDaemon = true }
    }
    private val replacements = mutableMapOf<java.util.concurrent.CompletableFuture<Unit>, FileWatchRegistration>()
    private val workers = observationWorkers()
    private class SeedRequest(val registration: FileWatchRegistration, val paths: Set<Path>,
        val complete: (Map<Path, EntrySignature>?) -> Unit)
    private val pendingSeeds = mutableListOf<SeedRequest>()
    private val activeSeeds = mutableListOf<SeedRequest>()
    private var seedPass: RefreshPass? = null
    private val refresh = ExactWatchRefresh(
        schedule = { interval, tick ->
            val timer = events.scheduleAtFixedRate(tick, pollOffsets.next(interval), interval, TimeUnit.MILLISECONDS)
            AutoCloseable { timer.cancel(false) }
        },
        refresh = { parents, entries, done ->
            val pass = access.refresh(workers, parents, entries) { success -> enqueue { done(success) } }
            object : RefreshPass {
                override val stopped get() = pass.stopped
                override val uncertainParents get() = pass.uncertainParents
                private val cancelled = java.util.concurrent.atomic.AtomicBoolean()
                override fun close() {
                    if (cancelled.compareAndSet(false, true)) workers.cancel { pass.close() }
                }
            }
        },
        deadline = { delay, action ->
            val timer = events.schedule(action, delay, TimeUnit.MILLISECONDS)
            AutoCloseable { timer.cancel(false) }
        },
        work = { sample, done -> runObservationProbe(workers, ::enqueue, sample, done) },
        pending = { value, generation -> pending(ObservationUpdate(value, generation)) }, probe = probe,
        terminal = { generation -> pending(ObservationUpdate(true, generation, true)) },
        recipients = { event -> fileWatches.filter { it.exact != null && it.matcher.matches(event) }.toSet() },
        deliverTo = { targets, done ->
            for ((recipient, changes) in targets) {
                val watch = recipient as FileWatch
                if (watch in fileWatches) changes.forEach(watch.listener)
            }
            barrier().whenComplete { _, error -> enqueue { done(error == null) } }
        },
    )

    fun releaseObservation(generation: Long): java.util.concurrent.CompletableFuture<Boolean> {
        val result = java.util.concurrent.CompletableFuture<Boolean>()
        try {
            events.execute {
                if (result.isCancelled) return@execute
                val released = refresh.releaseValidated(generation)
                // The release notification must enter the ordered RPC stream before the reply.
                barrier().whenComplete { _, error ->
                    if (error != null) result.completeExceptionally(error) else result.complete(released)
                }
            }
        } catch (error: java.util.concurrent.RejectedExecutionException) { result.completeExceptionally(error) }
        return result
    }

    fun retryObservation() = enqueue { refresh.retry() }

    fun visibility(showing: Boolean) = enqueue { refresh.visibility(showing && !project.isDisposed) }

    private fun enqueue(action: () -> Unit) {
        try { events.execute(action) } catch (_: java.util.concurrent.RejectedExecutionException) { /* Session closed. */ }
    }

    private fun seed(registration: FileWatchRegistration, paths: Set<Path>, complete: (Map<Path, EntrySignature>?) -> Unit) {
        val unseeded = refresh.unseeded(paths)
        if (unseeded.isEmpty()) {
            complete(emptyMap())
            return
        }
        pendingSeeds.add(SeedRequest(registration, unseeded, complete))
        seedPending()
    }

    private fun seedPending() {
        if (closed.get() || seedPass != null || pendingSeeds.isEmpty()) return
        activeSeeds.addAll(pendingSeeds.filterNot { it.registration.isClosed })
        pendingSeeds.clear()
        if (activeSeeds.isEmpty()) return
        val paths = activeSeeds.flatMap { it.paths }.toSet()
        seedPass = runObservationProbe(workers::seed, ::enqueue, { probe.sample(paths, emptyMap(), false) }) { sampled ->
            if (!closed.get()) {
                val batch = activeSeeds.toList()
                activeSeeds.clear()
                for (request in batch) {
                    if (request.registration.isClosed) continue
                    val signatures = sampled?.signatures?.filterKeys { path ->
                        sampled.origins[path].orEmpty().any { it in request.paths }
                    }
                    request.complete(signatures)
                }
                seedPass = null
                seedPending()
            }
        }
    }

    private val listener = access.listen(parent) { events ->
        if (!closed.get() && (fileWatches.isNotEmpty() || headWatches.isNotEmpty())) {
            val paths = events.mapNotNull { runCatching { normalize(it) }.getOrNull() }.distinct()
            if (paths.isNotEmpty()) enqueue {
                refresh.observed(paths.filter { event -> fileWatches.any { it.exact != null && it.matcher.matches(event) } })
                dispatch(paths, exactOnly = false)
            }
        }
    }

    init { Disposer.register(parent) { close() } }

    fun watchFiles(
        baseDir: String, glob: String, exact: ExactWatch?, listener: (FileWatchEvent) -> Unit,
    ): FileWatchRegistration {
        val shallow = exact != null
        val registration = FileWatchRegistration()
        registrations.add(registration)
        if (closed.get()) { registration.close(); return registration }
        val watch = FileWatch(WatchMatcher(baseDir, glob, shallow, exact), exact, listener)
        if (exact != null) exact.onReplace = { apply ->
            val acknowledged = java.util.concurrent.CompletableFuture<Unit>()
            try {
                events.execute {
                    try {
                        check(!closed.get() && !registration.isClosed) { "Watch disposed" }
                        replacements[acknowledged] = registration
                        apply()
                        val paths = exact.refreshPaths
                        val revision = exact.revision
                        seed(registration, paths) { signatures ->
                            try {
                                check(!closed.get() && !registration.isClosed && exact.revision == revision) { "Watch superseded" }
                                refresh.publish(watch, paths, revision, checkNotNull(signatures) { "Watch metadata unavailable" })
                                barrier().whenComplete { _, error -> enqueue {
                                    replacements.remove(acknowledged)
                                    if (error != null) acknowledged.completeExceptionally(error)
                                    else if (closed.get() || registration.isClosed || exact.revision != revision)
                                        acknowledged.completeExceptionally(java.util.concurrent.CancellationException("Watch superseded"))
                                    else acknowledged.complete(Unit)
                                } }
                            } catch (error: Exception) {
                                replacements.remove(acknowledged)
                                acknowledged.completeExceptionally(error)
                            }
                        }
                    } catch (error: Exception) {
                        replacements.remove(acknowledged)
                        acknowledged.completeExceptionally(error)
                    }
                }
            } catch (error: java.util.concurrent.RejectedExecutionException) { acknowledged.completeExceptionally(error) }
            acknowledged
        }
        access.background {
            try {
                val requests = mutableListOf<AutoCloseable>()
                val preparation = FileWatchRegistration()
                registration.attach(AutoCloseable {
                    preparation.close()
                    fileWatches.remove(watch)
                    enqueue {
                        pendingSeeds.removeAll { it.registration === registration }
                        activeSeeds.removeAll { it.registration === registration }
                        rejectReplacements(registration)
                        refresh.retire(watch)
                    }
                    requests.forEach { it.close() }
                    registrations.remove(registration)
                })
                // Install first, then refresh and load on this worker. No UI thread waits.
                // Synchronize setup with disposal so no root can be added after cleanup.
                synchronized(registration) {
                    if (registration.isClosed) return@background
                    requests.add(access.root(watch.matcher.base, !shallow))
                    if (shallow) watch.matcher.base.parent?.takeIf { it != it.root }?.let { parent ->
                        requests.add(access.root(parent, false))
                    }
                    fileWatches.add(watch)
                }
                val parents = if (shallow) listOfNotNull(watch.matcher.base.parent?.takeIf { it != it.root }, watch.matcher.base) else listOf(watch.matcher.base)
                access.prepare(preparation, parents)
                preparation.ready.whenComplete { _, error ->
                    if (error != null) registration.failed(error)
                    else enqueue {
                        if (!closed.get() && !registration.isClosed) {
                            if (exact == null) registration.installed()
                            else {
                                val paths = exact.refreshPaths
                                seed(registration, paths) { signatures ->
                                    if (!closed.get() && !registration.isClosed) {
                                        if (signatures == null) registration.failed(IllegalStateException("Watch metadata unavailable"))
                                        else {
                                            refresh.publish(watch, paths, exact.revision, signatures)
                                            registration.installed()
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            } catch (error: Exception) {
                registration.failed(error)
            }
        }
        return registration
    }

    private fun rejectReplacements(registration: FileWatchRegistration? = null) {
        val rejected = replacements.filterValues { registration == null || it === registration }.keys.toList()
        rejected.forEach {
            replacements.remove(it)
            it.completeExceptionally(java.util.concurrent.CancellationException("Watch disposed"))
        }
    }

    fun close() {
        if (!closed.compareAndSet(false, true)) return
        listener.close()
        registrations.toList().forEach { it.close() }
        registrations.clear()
        enqueue {
            rejectReplacements()
            pendingSeeds.clear()
            activeSeeds.clear()
            seedPass?.close()
            seedPass = null
            refresh.close()
            workers.close()
            fileWatches.clear()
            headWatches.clear()
            events.shutdown()
        }
    }

    fun watchGitHead(projectPath: String, onChange: () -> Unit): AutoCloseable? {
        val location = GitHeadState.locate(Path.of(projectPath)) ?: return null
        if (GitHeadState.identity(location) == null) return null
        val watcher = GitHeadWatcher(location, onChange)
        if (closed.get()) return null
        val requests = mutableListOf<AutoCloseable>()
        try {
            setOf(location.gitDir, location.commonDir).forEach { requests.add(access.root(it, true)) }
            access.loadChildren(location.gitDir)
            access.loadChildren(location.commonDir)
            access.loadChildren(location.commonDir.resolve("refs").resolve("heads"))
        } catch (error: Exception) {
            requests.forEach { it.close() }
            throw error
        }
        headWatches.add(watcher)
        val released = java.util.concurrent.atomic.AtomicBoolean()
        lateinit var handle: AutoCloseable
        handle = AutoCloseable {
            if (released.compareAndSet(false, true)) {
                headWatches.remove(watcher)
                requests.forEach { it.close() }
                registrations.remove(handle)
            }
        }
        registrations.add(handle)
        if (closed.get()) handle.close()
        return handle
    }

    private fun dispatch(paths: List<FileWatchEvent>, exactOnly: Boolean) {
        for (watch in fileWatches.filter { (it.exact != null) == exactOnly }) {
            for (path in paths) if (watch.matcher.matches(path)) watch.listener(path)
        }
        if (!exactOnly && headWatches.isNotEmpty()) {
            val nioPaths = paths.flatMap { it.paths }.distinct().mapNotNull { runCatching { Path.of(it) }.getOrNull() }
            for (watcher in headWatches) watcher.onPathsChanged(nioPaths)
        }
    }

    /** A blocked native call cannot delay control teardown. */
    internal fun awaitClosed(timeout: Long): Boolean =
        events.awaitTermination(timeout, TimeUnit.SECONDS)

    internal fun awaitWorkersStopped(timeout: Long): Boolean = workers.awaitStopped(timeout, TimeUnit.SECONDS)

    internal fun seedCounts() = events.submit<Pair<Int, Int>> { pendingSeeds.size to activeSeeds.size }

    private companion object {
        val pollOffsets = ObservationPollOffsets()
    }

    private fun normalize(event: VFileEvent): FileWatchEvent = when (event) {
        is VFileMoveEvent -> FileWatchEvent("move", event.newPath, event.oldPath)
        is VFilePropertyChangeEvent -> if (event.isRename) FileWatchEvent("rename", event.newPath, event.oldPath)
            else FileWatchEvent("change", event.path)
        is VFileCopyEvent -> FileWatchEvent("create", event.path)
        is VFileCreateEvent -> FileWatchEvent("create", event.path)
        is VFileDeleteEvent -> FileWatchEvent("delete", event.path)
        else -> FileWatchEvent("change", event.path)
    }
}
