package io.github.azzamaldulaylan.packageawy.files

import com.google.gson.JsonElement
import io.github.azzamaldulaylan.packageawy.ConnectedPair
import io.github.azzamaldulaylan.packageawy.host.FakeHost
import io.github.azzamaldulaylan.packageawy.host.HostServices
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.concurrent.CompletableFuture
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

class ExactWatchUpdateTest {
    private fun exact(file: String) = mapOf(
        "parent" to "/work/app", "pattern" to "*", "recursive" to false, "caseSensitivity" to "sensitive",
        "files" to listOf(file), "structuralPaths" to listOf("/work/app"),
    )
    private fun params() = mapOf("watchId" to 1, "baseDir" to "/work/app", "glob" to "*",
        "exact" to exact("/work/app/a"), "eventVersion" to 1)

    @Test
    fun `replacement reuses parent readiness and both matching layers without another registration`() {
        val pair = ConnectedPair()
        val fake = FakeHost()
        lateinit var matcher: WatchMatcher
        val host = object : HostServices by fake {
            override fun watchFiles(baseDir: String, glob: String, exact: ExactWatch?,
                onChange: (FileWatchEvent) -> Unit): FileWatchRegistration {
                matcher = WatchMatcher(baseDir, glob, true, exact)
                return fake.watchFiles(baseDir, glob, exact, onChange)
            }
        }
        val handlers = FileWatchHandlers(pair.a, host)
        val received = LinkedBlockingQueue<JsonElement>()
        handlers.register()
        pair.b.onNotification("files/didChange") { received.add(it!!) }
        pair.start()
        try {
            pair.b.sendRequest("files/watch", params()).get(5, TimeUnit.SECONDS)
            val update = mapOf("watchId" to 1, "exact" to exact("/work/app/b"))
            assertTrue(pair.b.sendRequest("files/watchExact", update).get(5, TimeUnit.SECONDS)!!.asJsonObject["ready"].asBoolean)
            assertEquals(1, fake.fileListeners.size)
            assertEquals(1, fake.openWatches.size)
            assertFalse(matcher.matches(FileWatchEvent("change", "/work/app/a")))
            val renamed = FileWatchEvent("rename", "/elsewhere/b", "/work/app/b")
            assertTrue(matcher.matches(renamed))
            fake.fileListeners.single()(FileWatchEvent("change", "/work/app/a"))
            fake.fileListeners.single()(renamed)
            val events = received.poll(5, TimeUnit.SECONDS)!!.asJsonObject["events"].asJsonArray
            assertEquals(1, events.size())
            assertEquals("/work/app/b", events.single().asJsonObject["oldPath"].asString)
            assertTrue(matcher.matches(FileWatchEvent("delete", "/work/app")))
        } finally { handlers.close(); pair.close() }
    }

    @Test
    fun `updates before readiness share failure and teardown without resurrection`() {
        for (mode in listOf("ready", "failure", "unwatch", "disconnect")) {
            val pair = ConnectedPair()
            val host = FakeHost().apply { fileWatchReady = CompletableFuture() }
            val handlers = FileWatchHandlers(pair.a, host)
            handlers.register()
            pair.a.onRequest("test/barrier") { _, _ -> CompletableFuture.completedFuture(null) }
            pair.start()
            try {
                val first = pair.b.sendRequest("files/watch", params())
                assertEquals("watch:*", host.events.poll(5, TimeUnit.SECONDS))
                val update = pair.b.sendRequest("files/watchExact", mapOf("watchId" to 1, "exact" to exact("/work/app/b")))
                pair.b.sendRequest("test/barrier", emptyMap<String, Any>()).get(5, TimeUnit.SECONDS)
                assertFalse(update.isDone)
                when (mode) {
                    "ready" -> host.fileWatchReady!!.complete(Unit)
                    "failure" -> host.fileWatchReady!!.completeExceptionally(IllegalStateException("refresh failed"))
                    "unwatch" -> pair.b.sendNotification("files/unwatch", mapOf("watchId" to 1))
                    "disconnect" -> pair.close()
                }
                if (mode == "ready") {
                    assertTrue(first.get(5, TimeUnit.SECONDS)!!.asJsonObject["ready"].asBoolean)
                    assertTrue(update.get(5, TimeUnit.SECONDS)!!.asJsonObject["ready"].asBoolean)
                } else {
                    assertThrows(Exception::class.java) { first.get(5, TimeUnit.SECONDS) }
                    assertThrows(Exception::class.java) { update.get(5, TimeUnit.SECONDS) }
                    host.fileWatchReady!!.complete(Unit)
                    assertEquals("unwatch:*", host.events.poll(5, TimeUnit.SECONDS))
                    assertTrue(host.openWatches.isEmpty())
                }
            } finally { handlers.close(); pair.close() }
        }
    }

    @Test
    fun `invalid or retired updates cannot change filters or recreate a slot`() {
        val pair = ConnectedPair()
        val host = FakeHost()
        val handlers = FileWatchHandlers(pair.a, host)
        val received = LinkedBlockingQueue<JsonElement>()
        handlers.register()
        pair.b.onNotification("files/didChange") { received.add(it!!) }
        pair.a.onRequest("test/barrier") { _, _ -> CompletableFuture.completedFuture(null) }
        pair.start()
        try {
            pair.b.sendRequest("files/watch", params()).get(5, TimeUnit.SECONDS)
            val original = exact("/work/app/a")
            for (invalid in listOf(
                original + ("parent" to "/elsewhere"), original + ("caseSensitivity" to "insensitive"),
                original + ("files" to listOf("/work/app/b", "relative")), original + ("extra" to true),
            )) {
                assertThrows(Exception::class.java) {
                    pair.b.sendRequest("files/watchExact", mapOf("watchId" to 1, "exact" to invalid)).get(5, TimeUnit.SECONDS)
                }
                host.fileListeners.single()(FileWatchEvent("change", "/work/app/a"))
                assertNotNull(received.poll(5, TimeUnit.SECONDS))
                assertEquals(1, host.openWatches.size)
            }
            pair.b.sendNotification("files/unwatch", mapOf("watchId" to 1))
            pair.b.sendRequest("test/barrier", emptyMap<String, Any>()).get(5, TimeUnit.SECONDS)
            assertThrows(Exception::class.java) {
                pair.b.sendRequest("files/watchExact", mapOf("watchId" to 1, "exact" to original)).get(5, TimeUnit.SECONDS)
            }
            assertTrue(host.openWatches.isEmpty())
            assertTrue(host.fileListeners.isEmpty())
        } finally { handlers.close(); pair.close() }
    }
}
