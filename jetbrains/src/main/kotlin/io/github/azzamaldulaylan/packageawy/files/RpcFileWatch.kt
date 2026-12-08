package io.github.azzamaldulaylan.packageawy.files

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
    private val send: (List<String>) -> Unit,
) : AutoCloseable {
    private val base = Path.of(baseDir).toAbsolutePath().normalize()
    private val evidencePaths = paths.map { Path.of(it).toAbsolutePath().normalize() }.toMutableSet()
    private val pending = linkedSetOf<String>()
    private var scheduled: ScheduledFuture<*>? = null
    private var closed = false
    private var watch: AutoCloseable? = null

    @Synchronized fun attach(value: AutoCloseable) {
        if (closed) value.close() else watch = value
    }

    @Synchronized fun updatePaths(paths: List<String>, replace: Boolean) {
        if (closed) return
        if (replace) evidencePaths.clear()
        evidencePaths.addAll(paths.map { Path.of(it).toAbsolutePath().normalize() })
    }

    @Synchronized fun onPath(raw: String) {
        if (closed) return
        if (include != null) {
            val path = runCatching { Path.of(raw).toAbsolutePath().normalize() }.getOrNull() ?: return
            if (!path.startsWith(base)) return
            // Evidence includes directory membership and missing paths. Ancestor
            // moves/deletes and descendant changes both affect that evidence.
            if (evidencePaths.none { path.startsWith(it) || it.startsWith(path) }) {
                val relative = FileFinder.relative(base, path)
                val segments = relative.split('/')
                if (segments.dropLast(1).any { it in excludedDirectories }) return
                if (include.none { it.matches(relative) }) {
                    // Path-only events cannot distinguish files from renamed or
                    // deleted folders, including dotted names. Keep possible
                    // directories holding included files without filesystem IO.
                    if (include.isEmpty() || segments.last() in excludedDirectories) return
                }
            }
        }
        pending.add(raw)
        if (scheduled == null) scheduled = scheduler.schedule(::flush, 10, TimeUnit.MILLISECONDS)
    }

    @Synchronized private fun flush() {
        scheduled = null
        if (closed) return
        pending.toList().chunked(256).forEach(send)
        pending.clear()
    }

    @Synchronized override fun close() {
        closed = true
        scheduled?.cancel(false)
        pending.clear()
        watch?.close()
        watch = null
    }
}
