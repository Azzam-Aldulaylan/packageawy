package io.github.azzamaldulaylan.packageawy.files

import io.github.azzamaldulaylan.packageawy.testPath
import io.github.azzamaldulaylan.packageawy.host.FakeHost
import io.github.azzamaldulaylan.packageawy.rpc.JsonRpcConnection
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.io.ByteArrayInputStream
import java.io.OutputStream
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class FileWatchTeardownTest {
    @Test
    fun `registration deadlines and session teardown survive blocked transport delivery`() {
        val block = AtomicBoolean(false)
        val wrote = CountDownLatch(1)
        val sending = CountDownLatch(1)
        val release = CountDownLatch(1)
        val output = object : OutputStream() {
            override fun write(value: Int) {
                if (block.get()) {
                    sending.countDown()
                    release.await(5, TimeUnit.SECONDS)
                }
                wrote.countDown()
            }
        }
        val connection = JsonRpcConnection(ByteArrayInputStream(byteArrayOf()), output)
        val host = FakeHost()
        val handlers = FileWatchHandlers(connection, host, 100)
        val closer = Executors.newSingleThreadExecutor()
        handlers.register()
        fun watch(id: Int, glob: String) = connection.handleBody(JsonRpcConnection.GSON.toJson(mapOf(
            "jsonrpc" to "2.0", "id" to id, "method" to "files/watch",
            "params" to mapOf("watchId" to id, "baseDir" to testPath("/work/app"), "glob" to glob),
        )))
        try {
            watch(1, "package.json")
            assertEquals("watch:package.json", host.events.poll(5, TimeUnit.SECONDS))
            assertTrue(wrote.await(5, TimeUnit.SECONDS))
            block.set(true)
            host.fileListeners.single()(FileWatchEvent("change", testPath("/work/app/package.json")))
            assertTrue(sending.await(5, TimeUnit.SECONDS))
            host.fileWatchReady = CompletableFuture()
            watch(2, ".npmrc")
            assertEquals("watch:.npmrc", host.events.poll(5, TimeUnit.SECONDS))
            assertEquals("unwatch:.npmrc", host.events.poll(5, TimeUnit.SECONDS))
            assertEquals(listOf("${testPath("/work/app")}|package.json"), host.openWatches.toList())
            closer.submit { handlers.close() }.get(1, TimeUnit.SECONDS)
            assertTrue(host.openWatches.isEmpty())
        } finally {
            block.set(false); release.countDown()
            handlers.close(); connection.close(); closer.shutdownNow()
        }
    }
}
