package io.github.azzamaldulaylan.packageawy.files

import com.google.gson.JsonElement
import io.github.azzamaldulaylan.packageawy.rpc.JsonRpcConnection
import java.util.concurrent.CompletableFuture
import java.util.concurrent.atomic.AtomicBoolean

/** A reserved RPC slot has one outcome, including before the host returns its handle. */
internal class FileWatchSlot(val watch: RpcFileWatch, private val remove: () -> Unit) {
    val result = CompletableFuture<JsonElement?>()
    private val settled = AtomicBoolean(false)

    fun installed() {
        if (settled.compareAndSet(false, true)) {
            complete { result.complete(JsonRpcConnection.toJson(mapOf("ready" to true, "version" to 1))) }
        }
    }

    fun stop(error: Throwable, pendingOnly: Boolean = false) {
        val failed = settled.compareAndSet(false, true)
        if (!failed && pendingOnly) return
        remove()
        // Claim failure before cleanup: closing a handle may synchronously signal readiness.
        try { watch.close() } finally {
            if (failed) complete { result.completeExceptionally(error) }
        }
    }

    private fun complete(action: () -> Unit) {
        // CompletableFuture callbacks write RPC responses. Neither teardown nor the
        // deadline executor may wait for a blocked transport writer.
        CompletableFuture.runAsync(action)
    }
}
