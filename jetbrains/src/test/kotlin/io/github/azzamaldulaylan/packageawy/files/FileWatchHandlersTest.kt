package io.github.azzamaldulaylan.packageawy.files

import io.github.azzamaldulaylan.packageawy.testPath
import io.github.azzamaldulaylan.packageawy.ConnectedPair
import io.github.azzamaldulaylan.packageawy.host.FakeHost
import io.github.azzamaldulaylan.packageawy.host.HostServices
import io.github.azzamaldulaylan.packageawy.rpc.ErrorCodes
import io.github.azzamaldulaylan.packageawy.rpc.ResponseError
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit

class FileWatchHandlersTest {
    private fun params(extra: Map<String, Any> = emptyMap()) =
        mapOf("watchId" to 1, "baseDir" to testPath("/work/app"), "glob" to "package.json", "eventVersion" to 1) + extra

    @Test
    fun `disposal before attachment rejects an already prepared registration`() {
        val pair = ConnectedPair()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val closed = CountDownLatch(1)
        val registration = FileWatchRegistration().apply {
            attach(AutoCloseable { closed.countDown() })
            installed()
        }
        val host = object : HostServices by FakeHost() {
            override fun watchFiles(baseDir: String, glob: String, exact: ExactWatch?,
                onChange: (FileWatchEvent) -> Unit): FileWatchRegistration {
                entered.countDown()
                check(release.await(5, TimeUnit.SECONDS))
                return registration
            }
        }
        val handlers = FileWatchHandlers(pair.a, host)
        handlers.register()
        pair.start()
        try {
            val result = pair.b.sendRequest("files/watch", params())
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            handlers.close()
            release.countDown()
            val error = assertThrows(ExecutionException::class.java) { result.get(5, TimeUnit.SECONDS) }
            assertEquals(ErrorCodes.REQUEST_CANCELLED, (error.cause as ResponseError).code)
            assertTrue(closed.await(5, TimeUnit.SECONDS))
        } finally { release.countDown(); handlers.close(); pair.close() }
    }

    @Test
    fun `timeout claims failure before cleanup synchronously signals readiness`() {
        val pair = ConnectedPair()
        val registration = FileWatchRegistration()
        val closed = CountDownLatch(1)
        registration.attach(AutoCloseable {
            // Simulate installation finishing synchronously while its handle is removed.
            registration.ready.complete(Unit)
            closed.countDown()
        })
        val host = object : HostServices by FakeHost() {
            override fun watchFiles(baseDir: String, glob: String, exact: ExactWatch?,
                onChange: (FileWatchEvent) -> Unit) = registration
        }
        val handlers = FileWatchHandlers(pair.a, host, 100)
        handlers.register()
        pair.start()
        try {
            val error = assertThrows(ExecutionException::class.java) {
                pair.b.sendRequest("files/watch", params()).get(5, TimeUnit.SECONDS)
            }
            assertEquals(ErrorCodes.WATCH_REGISTRATION_TIMEOUT, (error.cause as ResponseError).code)
            assertTrue(closed.await(5, TimeUnit.SECONDS))
            assertTrue(registration.ready.isDone)
        } finally { handlers.close(); pair.close() }
    }

    @Test
    fun `reply waits for readiness and structured rename survives transport`() {
        val pair = ConnectedPair()
        val host = FakeHost()
        host.fileWatchReady = CompletableFuture()
        val handlers = FileWatchHandlers(pair.a, host)
        handlers.register()
        val notification = CompletableFuture<com.google.gson.JsonElement?>()
        pair.b.onNotification("files/didChange") { notification.complete(it) }
        pair.start()
        try {
            val result = pair.b.sendRequest("files/watch", params())
            assertEquals("watch:package.json", host.events.poll(5, TimeUnit.SECONDS))
            assertFalse(result.isDone)
            host.fileWatchReady!!.complete(Unit)
            assertTrue(result.get(5, TimeUnit.SECONDS)!!.asJsonObject["ready"].asBoolean)
            host.fileListeners.single()(FileWatchEvent("rename", testPath("/work/moved"), testPath("/work/app")))
            val message = notification.get(5, TimeUnit.SECONDS)!!.asJsonObject
            val event = message["events"].asJsonArray.single().asJsonObject
            assertEquals("rename", event["kind"].asString)
            assertEquals(testPath("/work/app"), event["oldPath"].asString)
            assertEquals(testPath("/work/moved"), event["path"].asString)
        } finally { handlers.close(); pair.close() }
    }

    @Test
    fun `unwatch timeout failure and disconnect close pending registration without late resurrection`() {
        for (mode in listOf("unwatch", "timeout", "failure", "disconnect", "dispose", "cancel")) {
            val pair = ConnectedPair()
            val host = FakeHost()
            host.fileWatchReady = CompletableFuture()
            val handlers = FileWatchHandlers(pair.a, host, if (mode == "timeout") 50 else 5000)
            handlers.register()
            pair.start()
            try {
                val result = pair.b.sendRequest("files/watch", params())
                assertEquals("watch:package.json", host.events.poll(5, TimeUnit.SECONDS), mode)
                when (mode) {
                    "unwatch" -> pair.b.sendNotification("files/unwatch", mapOf("watchId" to 1))
                    "failure" -> host.fileWatchReady!!.completeExceptionally(IllegalStateException("refresh failed"))
                    "disconnect" -> pair.close()
                    "dispose" -> handlers.close()
                    "cancel" -> pair.b.sendNotification("\$/cancelRequest", mapOf("id" to 1))
                }
                assertThrows(Exception::class.java) { result.get(5, TimeUnit.SECONDS) }
                assertEquals("unwatch:package.json", host.events.poll(5, TimeUnit.SECONDS), mode)
                host.fileWatchReady!!.complete(Unit)
                assertTrue(host.openWatches.isEmpty(), mode)
                assertTrue(host.fileListeners.isEmpty(), mode)
            } finally { handlers.close(); pair.close() }
        }
    }

    @Test
    fun `unknown version and malformed fields fail before host registration`() {
        val pair = ConnectedPair()
        val host = FakeHost()
        val handlers = FileWatchHandlers(pair.a, host)
        handlers.register()
        pair.start()
        try {
            for (extra in listOf(mapOf("eventVersion" to 2), mapOf("eventVersion" to "1"),
                mapOf("exact" to true), mapOf("extra" to true))) {
                assertThrows(Exception::class.java) { pair.b.sendRequest("files/watch", params(extra)).get(5, TimeUnit.SECONDS) }
            }
            assertTrue(host.openWatches.isEmpty())
        } finally { handlers.close(); pair.close() }
    }
}
