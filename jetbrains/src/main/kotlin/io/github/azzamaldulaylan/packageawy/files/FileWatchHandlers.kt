package io.github.azzamaldulaylan.packageawy.files

import io.github.azzamaldulaylan.packageawy.host.HostServices
import io.github.azzamaldulaylan.packageawy.rpc.ErrorCodes
import io.github.azzamaldulaylan.packageawy.rpc.JsonRpcConnection
import io.github.azzamaldulaylan.packageawy.rpc.Params
import io.github.azzamaldulaylan.packageawy.rpc.ResponseError
import java.nio.file.Path
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Registration slots are reserved on the reader thread before asynchronous preparation. */
class FileWatchHandlers(private val connection: JsonRpcConnection, private val host: HostServices, private val timeoutMillis: Long = 15_000) : AutoCloseable {
    private val watches = mutableMapOf<Long, FileWatchSlot>()
    private val scheduler = Executors.newSingleThreadScheduledExecutor { task ->
        Thread(task, "Packageawy file events").apply { isDaemon = true }
    }
    private val deadlines = Executors.newSingleThreadScheduledExecutor { task ->
        Thread(task, "Packageawy watch deadlines").apply { isDaemon = true }
    }
    private var closed = false

    fun register() {
        connection.onClose(::close)
        connection.onRequest("files/releaseObservation") { raw, cancel ->
            val p = Params.of(raw)
            p.only("generation")
            val value = p.raw("generation")
            if (value == null || !value.isJsonPrimitive || !value.asJsonPrimitive.isNumber)
                Params.invalid("generation must be a safe nonnegative integer")
            val generation = runCatching { value.asBigDecimal.toBigIntegerExact().longValueExact() }.getOrNull()
                ?: Params.invalid("generation must be a safe nonnegative integer")
            if (generation < 0 || generation > 9007199254740991L)
                Params.invalid("generation must be a safe nonnegative integer")
            val release = host.releaseObservation(generation)
            cancel.onCancel { release.cancel(false) }
            release.thenApply { com.google.gson.JsonPrimitive(it) }
        }
        connection.onRequest("files/watch") { raw, cancel ->
            val p = Params.of(raw)
            p.only("watchId", "baseDir", "glob", "filter", "exact", "eventVersion")
            for (field in listOf("exact", "eventVersion", "filter")) {
                if (p.has(field) && p.raw(field) == null) Params.invalid("Invalid $field")
            }
            val id = watchId(p)
            val base = runCatching { Path.of(p.string("baseDir")) }.getOrNull() ?: Params.invalid("Invalid watch base")
            if (!base.isAbsolute) Params.invalid("Watch base must be absolute")
            val glob = p.string("glob")
            val exact = p.optObj("exact")?.let { ExactWatch.parse(it) }
            if (p.raw("exact") != null && exact == null) Params.invalid("Invalid exact watch")
            if (exact != null && (exact.parent != base.normalize().toString() || glob != "*" || p.raw("filter") != null)) {
                Params.invalid("Invalid exact watch base or filter")
            }
            val version = p.raw("eventVersion")
            if (version != null && version.toString() != "1") Params.invalid("Unknown event version")
            if (exact != null && version == null) Params.invalid("Exact watches require structured events")
            val filter = p.optObj("filter")
            filter?.only("include", "excludeDirectories", "paths")
            val watch = RpcFileWatch(base.toString(), filter?.stringList("include")?.map(::Glob),
                filter?.stringList("excludeDirectories")?.toSet() ?: emptySet(),
                filter?.stringList("paths") ?: emptyList(), scheduler, exact) { events ->
                val message = mutableMapOf<String, Any>("watchId" to id, "paths" to events.flatMap { it.paths }.distinct())
                if (version != null) {
                    message["eventVersion"] = 1
                    message["events"] = events.map { event ->
                        mutableMapOf("kind" to event.kind, "path" to event.path).apply {
                            event.oldPath?.let { put("oldPath", it) }
                        }
                    }
                }
                connection.sendNotification("files/didChange", message)
            }
            lateinit var slot: FileWatchSlot
            slot = FileWatchSlot(watch) {
                synchronized(this) { if (watches[id] === slot) watches.remove(id) }
            }
            val timeout = synchronized(this) {
                if (closed) throw ResponseError(ErrorCodes.REQUEST_CANCELLED, "Watch session closed")
                if (watches.containsKey(id)) Params.invalid("Duplicate watch id")
                watches[id] = slot
                deadlines.schedule({ slot.stop(ResponseError(ErrorCodes.WATCH_REGISTRATION_TIMEOUT,
                    "Watch registration timed out"), pendingOnly = true) }, timeoutMillis, TimeUnit.MILLISECONDS)
            }
            cancel.onCancel { slot.stop(ResponseError(ErrorCodes.REQUEST_CANCELLED, "Watch cancelled")) }
            slot.result.whenComplete { _, _ -> timeout.cancel(false) }
            try {
                val registration = host.watchFiles(base.toString(), glob, exact, watch::onEvent)
                watch.attach(registration)
                registration.ready.whenComplete { _, error ->
                    if (error != null) slot.stop(error)
                    else {
                        val disposed = synchronized(this) {
                            if (closed) true else { slot.installed(); false }
                        }
                        if (disposed) slot.stop(ResponseError(ErrorCodes.REQUEST_CANCELLED, "Watch session closed"))
                    }
                }
            } catch (error: Exception) { slot.stop(error) }
            slot.result
        }
        connection.onRequest("files/watchExact") { raw, _ ->
            val p = Params.of(raw)
            p.only("watchId", "exact")
            val id = watchId(p)
            val exact = ExactWatch.parse(p.optObj("exact") ?: Params.invalid("Missing exact watch"))
            val slot = synchronized(this) { watches[id] } ?: Params.invalid("Unknown watch")
            slot.result.thenCompose { ready -> slot.watch.updateExact(exact).thenApply { ready } }
        }
        connection.onNotification("files/unwatch") { raw ->
            val p = Params.of(raw)
            p.only("watchId")
            val id = watchId(p)
            synchronized(this) { watches[id] }?.stop(ResponseError(ErrorCodes.REQUEST_CANCELLED, "Watch disposed"))
        }
        connection.onNotification("files/watchPaths") { raw ->
            val p = Params.of(raw)
            p.only("watchId", "paths", "replace")
            val id = watchId(p)
            val replace = p.raw("replace")
            if (replace == null || !replace.isJsonPrimitive || !replace.asJsonPrimitive.isBoolean) Params.invalid("replace must be a boolean")
            val paths = watchPaths(p.stringList("paths"))
            synchronized(this) { watches[id] }?.watch?.updateValidatedPaths(paths, replace.asBoolean)
        }
    }

    private fun watchId(params: Params): Long {
        val value = params.raw("watchId")
        val message = "watchId must be a safe positive integer"
        if (value == null || !value.isJsonPrimitive || !value.asJsonPrimitive.isNumber) Params.invalid(message)
        val id = runCatching { value.asBigDecimal.longValueExact() }.getOrNull() ?: Params.invalid(message)
        if (id !in 1L..9007199254740991L) Params.invalid(message)
        return id
    }

    fun observationBarrier(): java.util.concurrent.CompletableFuture<Unit> {
        val result = java.util.concurrent.CompletableFuture<Unit>()
        try {
            scheduler.execute {
                try {
                    val active = synchronized(this) { check(!closed); watches.values.map { it.watch } }
                    active.forEach { it.flush() }
                    synchronized(this) { check(!closed) }
                    result.complete(Unit)
                } catch (error: Exception) { result.completeExceptionally(error) }
            }
        } catch (error: java.util.concurrent.RejectedExecutionException) { result.completeExceptionally(error) }
        return result
    }

    fun observationPending(update: io.github.azzamaldulaylan.packageawy.ide.ObservationUpdate) {
        try {
            scheduler.execute {
                val active = synchronized(this) { if (closed) return@execute else watches.values.map { it.watch } }
                if (!update.pending || update.terminal) active.forEach { it.flush() }
                connection.sendNotification("files/observationPending", mapOf(
                    "pending" to update.pending, "generation" to update.generation, "terminal" to update.terminal))
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) { /* Session closed. */ }
    }

    override fun close() {
        val owned = synchronized(this) {
            if (closed) return
            closed = true
            watches.values.toList().also { watches.clear() }
        }
        owned.forEach { it.stop(ResponseError(ErrorCodes.REQUEST_CANCELLED, "Watch session closed")) }
        scheduler.shutdownNow()
        deadlines.shutdownNow()
    }
}
