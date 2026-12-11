package io.github.azzamaldulaylan.packageawy.files

import io.github.azzamaldulaylan.packageawy.rpc.JsonRpcConnection
import io.github.azzamaldulaylan.packageawy.rpc.Params
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

class FileWatchRegistrationTest {
    @Test
    fun `readiness is explicit and dispose closes late installation exactly once`() {
        val registration = FileWatchRegistration()
        assertFalse(registration.ready.isDone)
        registration.installed()
        registration.ready.get(1, TimeUnit.SECONDS)
        registration.close()
        var closed = 0
        registration.attach(AutoCloseable { closed++ })
        registration.close()
        assertEquals(1, closed)

        val pending = FileWatchRegistration()
        pending.close()
        assertTrue(pending.ready.isCompletedExceptionally)
        pending.installed()
        pending.attach(AutoCloseable { closed++ })
        assertEquals(2, closed)
    }

    @Test
    fun `failed preparation reports failure and releases the installed listener`() {
        val registration = FileWatchRegistration()
        var closed = 0
        registration.attach(AutoCloseable { closed++ })
        registration.failed(IllegalStateException("refresh failed"))
        assertTrue(registration.ready.isCompletedExceptionally)
        assertEquals(1, closed)
    }

    @Test
    fun `readiness callbacks can dispose from another thread without lock inversion`() {
        val executor = Executors.newSingleThreadExecutor()
        try {
            for (mode in listOf("installed", "failed", "disposed")) {
                val registration = FileWatchRegistration()
                val callback = registration.ready.handle { _, _ ->
                    executor.submit { registration.close() }.get(2, TimeUnit.SECONDS)
                }
                when (mode) {
                    "installed" -> registration.installed()
                    "failed" -> registration.failed(IllegalStateException("failed"))
                    else -> registration.close()
                }
                callback.get(2, TimeUnit.SECONDS)
                assertTrue(registration.isClosed)
            }
        } finally { executor.shutdownNow() }
    }

    private fun exact(): ExactWatch = ExactWatch.parse(Params.of(JsonRpcConnection.toJson(mapOf(
        "parent" to "/work/app", "pattern" to "*", "recursive" to false,
        "caseSensitivity" to "sensitive", "files" to listOf("/work/app/.npmrc"),
        "structuralPaths" to listOf("/work/app", "/work/app/member"),
    ))))

    @Test
    fun `parent folder rename passes the filename matcher with both identities`() {
        val matcher = WatchMatcher("/work/app", "package.json")
        val event = FileWatchEvent("rename", "/work/moved", "/work/app")
        assertTrue(matcher.matches(event))
        assertTrue(WatchMatcher("/work/app", "*", true, exact()).matches(event))
        assertFalse(matcher.matches(FileWatchEvent("change", "/work/app")))
        assertFalse(matcher.matches(FileWatchEvent("change", "/work/app/other.json")))
        assertTrue(WatchMatcher("/work/app", "*", true).matches(FileWatchEvent("create", "/work/app/member")))
        assertFalse(WatchMatcher("/work/app", "*", true).matches(FileWatchEvent("create", "/work/app/member/deep")))
    }

    @Test
    fun `shallow exact filtering preserves kinds and indivisible rename pairs through batching`() {
        val scheduler = Executors.newSingleThreadScheduledExecutor()
        val gate = CountDownLatch(1)
        scheduler.execute { gate.await() }
        val events = LinkedBlockingQueue<List<FileWatchEvent>>()
        val watch = RpcFileWatch("/work/app", null, emptySet(), emptyList(), scheduler, exact()) { events.add(it) }
        try {
            val expected = listOf(FileWatchEvent("change", "/work/app/.npmrc"),
                FileWatchEvent("create", "/work/app/member"), FileWatchEvent("delete", "/work/app/member"),
                FileWatchEvent("move", "/outside/moved", "/work/app/member"),
                FileWatchEvent("rename", "/work/app/member", "/outside/old"))
            expected.forEach(watch::onEvent)
            watch.onEvent(FileWatchEvent("change", "/work/app/member"))
            watch.onEvent(FileWatchEvent("create", "/work/app/sibling"))
            gate.countDown()
            assertEquals(expected, events.poll(5, TimeUnit.SECONDS))
            watch.close()
            var lateClosed = false
            watch.attach(AutoCloseable { lateClosed = true })
            assertTrue(lateClosed)
        } finally {
            gate.countDown()
            watch.close()
            scheduler.shutdownNow()
        }
    }

    @Test
    fun `per-segment policies preserve insensitive ancestors and sensitive children`() {
        val watch = ExactWatch.parse(Params.of(JsonRpcConnection.toJson(mapOf(
            "parent" to "/Work/App", "pattern" to "*", "recursive" to false,
            "caseSensitivity" to "sensitive", "caseSensitivityBySegment" to listOf("sensitive", "insensitive", "insensitive", "sensitive"),
            "files" to listOf("/WORK/APP/.npmrc"), "structuralPaths" to listOf("/Work/App/Member"),
        ))))
        assertTrue(watch.matches(FileWatchEvent("change", "/work/app/.npmrc")))
        assertFalse(watch.matches(FileWatchEvent("change", "/work/app/.NPMRC")))
        assertTrue(watch.matches(FileWatchEvent("rename", "/elsewhere", "/work/app/Member")))
        assertFalse(watch.matches(FileWatchEvent("rename", "/elsewhere", "/work/app/member")))
        assertTrue(WatchMatcher("/Work/App", "*", true, watch).matches(FileWatchEvent("change", "/work/app/.npmrc")))
    }

    @Test
    fun `conservative unknown children survive both Kotlin matchers with sensitive ancestors`() {
        val exact = ExactWatch.parse(Params.of(JsonRpcConnection.toJson(mapOf(
            "parent" to "/Work/Empty", "pattern" to "*", "recursive" to false,
            "caseSensitivity" to "insensitive",
            "caseSensitivityBySegment" to listOf("sensitive", "sensitive", "sensitive", "insensitive"),
            "files" to listOf("/Work/Empty/npmrc"), "structuralPaths" to listOf("/Work/Empty/missing"),
        ))))
        val matcher = WatchMatcher("/Work/Empty", "*", true, exact)
        val scheduler = Executors.newSingleThreadScheduledExecutor()
        val gate = CountDownLatch(1)
        scheduler.execute { gate.await() }
        val batches = LinkedBlockingQueue<List<FileWatchEvent>>()
        val watch = RpcFileWatch("/Work/Empty", null, emptySet(), emptyList(), scheduler, exact) { batches.add(it) }
        try {
            val expected = listOf(FileWatchEvent("create", "/Work/Empty/NPMRC"),
                FileWatchEvent("create", "/Work/Empty/MISSING"),
                FileWatchEvent("rename", "/away", "/Work/Empty/MISSING"))
            val rejected = listOf(FileWatchEvent("create", "/work/Empty/NPMRC"),
                FileWatchEvent("create", "/Work/empty/NPMRC"),
                FileWatchEvent("create", "/Work/Empty/NPMRC-other"),
                FileWatchEvent("change", "/Work/Empty/MISSING"))
            expected.forEach { assertTrue(exact.matches(it)); assertTrue(matcher.matches(it)); watch.onEvent(it) }
            rejected.forEach { assertFalse(exact.matches(it)); assertFalse(matcher.matches(it)); watch.onEvent(it) }
            gate.countDown()
            assertEquals(expected, batches.poll(5, TimeUnit.SECONDS))
        } finally { gate.countDown(); watch.close(); scheduler.shutdownNow() }
    }

    @Test
    fun `malformed exact fields and invalid event pairs are rejected`() {
        val base = mapOf("parent" to "/work/app", "pattern" to "*", "recursive" to false,
            "caseSensitivity" to "sensitive", "files" to emptyList<String>(), "structuralPaths" to emptyList<String>())
        for (change in listOf(mapOf("recursive" to true), mapOf("pattern" to "**/*"), mapOf("extra" to true),
            mapOf("caseSensitivity" to "auto"), mapOf("files" to listOf("/elsewhere/file")),
            mapOf("caseSensitivityBySegment" to listOf("sensitive")))) {
            assertThrows(RuntimeException::class.java) { ExactWatch.parse(Params.of(JsonRpcConnection.toJson(base + change))) }
        }
        assertThrows(IllegalArgumentException::class.java) { FileWatchEvent("rename", "/work/app") }
        assertThrows(IllegalArgumentException::class.java) { FileWatchEvent("change", "/work/app", "/work/old") }
        assertThrows(IllegalArgumentException::class.java) { FileWatchEvent("unknown", "/work/app") }
    }
}
