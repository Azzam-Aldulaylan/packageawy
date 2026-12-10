package io.github.azzamaldulaylan.packageawy.files

import java.util.concurrent.CompletableFuture

/** Owned before asynchronous installation begins. Late handles are immediately closed. */
class FileWatchRegistration : AutoCloseable {
    val ready = CompletableFuture<Unit>()
    private var closed = false
    private var prepared = false
    private var handle: AutoCloseable? = null
    val isClosed: Boolean @Synchronized get() = closed

    fun attach(value: AutoCloseable) {
        val dispose = synchronized(this) {
            if (closed) true else { handle = value; false }
        }
        if (dispose) value.close()
    }

    fun installed() {
        val complete = synchronized(this) {
            if (closed) false else { prepared = true; true }
        }
        if (complete) ready.complete(Unit)
    }

    fun failed(error: Throwable) = closeWith(error)

    override fun close() = closeWith(java.util.concurrent.CancellationException("Watch disposed"))

    private fun closeWith(error: Throwable) {
        val (attached, wasPrepared) = synchronized(this) {
            if (closed) return
            closed = true
            (handle to prepared).also { handle = null }
        }
        // Future callbacks and host cleanup may take other ownership locks.
        try { attached?.close() } finally {
            if (wasPrepared) ready.complete(Unit) else ready.completeExceptionally(error)
        }
    }
}

/** Absolute literal identities. Rename and move remain one indivisible event. */
data class FileWatchEvent(val kind: String, val path: String, val oldPath: String? = null) {
    init {
        require(kind in setOf("change", "create", "delete", "move", "rename"))
        require((kind in setOf("move", "rename")) == (oldPath != null))
        require(java.nio.file.Path.of(path).isAbsolute)
        require(oldPath == null || java.nio.file.Path.of(oldPath).isAbsolute)
    }
    val paths: List<String> get() = listOfNotNull(oldPath, path)
    val structural: Boolean get() = kind != "change"
}
