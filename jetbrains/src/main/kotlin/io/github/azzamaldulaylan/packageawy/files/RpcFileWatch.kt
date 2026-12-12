package io.github.azzamaldulaylan.packageawy.files

import io.github.azzamaldulaylan.packageawy.rpc.Params
import java.nio.file.Path
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/** Filter before transport, then bound and deduplicate each RPC batch. */
class RpcFileWatch(
    baseDir: String,
    private val include: List<Glob>?,
    private val excludedDirectories: Set<String>,
    paths: List<String>,
    private val scheduler: ScheduledExecutorService,
    private val exact: ExactWatch? = null,
    private val send: (List<FileWatchEvent>) -> Unit,
) : AutoCloseable {
    private val base = Path.of(baseDir).toAbsolutePath().normalize()
    private val evidencePaths = watchPaths(paths).toMutableSet()
    private val pending = linkedSetOf<FileWatchEvent>()
    private var scheduled: ScheduledFuture<*>? = null
    private var closed = false
    private var watch: AutoCloseable? = null

    fun attach(value: AutoCloseable) {
        val dispose = synchronized(this) {
            if (closed) true else { watch = value; false }
        }
        if (dispose) value.close()
    }

    fun updatePaths(paths: List<String>, replace: Boolean) = updateValidatedPaths(watchPaths(paths), replace)

    @Synchronized internal fun updateValidatedPaths(paths: List<Path>, replace: Boolean) {
        if (closed) return
        if (replace) evidencePaths.clear()
        evidencePaths.addAll(paths)
    }

    @Synchronized fun updateExact(next: ExactWatch): java.util.concurrent.CompletableFuture<Unit> {
        if (closed) Params.invalid("Watch disposed")
        val current = exact ?: Params.invalid("Watch is not exact")
        return current.replace(next)
    }

    fun onPath(raw: String) = onEvent(FileWatchEvent("change", raw))

    @Synchronized fun onEvent(event: FileWatchEvent) {
        if (closed) return
        if (exact != null && !exact.matches(event)) return
        if (event.paths.none { matches(it, event.structural) }) return
        pending.add(event)
        if (scheduled == null) scheduled = scheduler.schedule(::flush, 10, TimeUnit.MILLISECONDS)
    }

    private fun matches(raw: String, structural: Boolean): Boolean {
        if (include != null) {
            val path = runCatching { Path.of(raw).toAbsolutePath().normalize() }.getOrNull() ?: return false
            if (!path.startsWith(base)) return false
            // Evidence includes directory membership and missing paths. Ancestor
            // moves/deletes and descendant changes both affect that evidence.
            if (evidencePaths.none { path.startsWith(it) || it.startsWith(path) }) {
                val relative = FileFinder.relative(base, path)
                val segments = relative.split('/')
                if (segments.dropLast(1).any { it in excludedDirectories }) return false
                if (include.none { it.matches(relative) }) {
                    // Retain structural directory candidates for the sidecar's
                    // evidence/type check. Content changes need an included
                    // pattern or consumed evidence, without filesystem IO here.
                    if (!structural || include.isEmpty() || segments.last() in excludedDirectories) return false
                }
            }
        }
        return true
    }

    internal fun flush() {
        val drained = synchronized(this) {
            scheduled?.cancel(false)
            scheduled = null
            if (closed) return
            pending.toList().also { pending.clear() }
        }
        for (batch in drained.chunked(256)) {
            if (synchronized(this) { closed }) return
            send(batch)
        }
    }

    override fun close() {
        val attached = synchronized(this) {
            if (closed) return
            closed = true
            scheduled?.cancel(false)
            pending.clear()
            watch.also { watch = null }
        }
        attached?.close()
    }
}

/** Validate the entire replacement before looking up a slot or changing evidence. */
internal fun watchPaths(paths: List<String>): List<Path> = paths.map { raw ->
    val path = runCatching { Path.of(raw) }.getOrNull()
        ?: Params.invalid("Invalid watch path")
    if (!path.isAbsolute) Params.invalid("Watch path must be absolute")
    path.normalize()
}
