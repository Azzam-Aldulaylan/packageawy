package io.github.azzamaldulaylan.packageawy.ide

import io.github.azzamaldulaylan.packageawy.testPath
import com.google.gson.Gson
import io.github.azzamaldulaylan.packageawy.files.ExactWatch
import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import io.github.azzamaldulaylan.packageawy.files.WatchMatcher
import io.github.azzamaldulaylan.packageawy.rpc.Params
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.nio.file.Path

class ExactSubscriptionDeliveryTest {
    private val path = Path.of(testPath("/outside/.npmrc"))
    private val initial = EntrySignature(true, "file", 10, 1L, 2L, "original")
    private val replacement = initial.copy(identity = "replacement", ctime = 3L)
    private val native = FileWatchEvent("change", path.toString())
    private val created = FileWatchEvent("create", path.toString())

    private fun matcher(content: Boolean): WatchMatcher {
        val exact = ExactWatch.parse(Params.of(Gson().toJsonTree(mapOf(
            "parent" to path.parent.toString(), "pattern" to "*", "recursive" to false,
            "caseSensitivity" to "sensitive", "files" to if (content) listOf(path.toString()) else emptyList(),
            "structuralPaths" to listOf(path.toString()),
        ))))
        return WatchMatcher(path.parent.toString(), "*", true, exact)
    }

    private inner class Fixture(structuralOnly: Boolean) : AutoCloseable {
        val subscriptions = linkedMapOf<Any, WatchMatcher>("content" to matcher(true)).apply {
            if (structuralOnly) put("structure", matcher(false))
        }
        val received = subscriptions.mapValues { mutableListOf<FileWatchEvent>() }
        var signature = initial
        val clock = ObservationTestClock()
        val refreshes = ArrayDeque<(Boolean) -> Unit>()
        private lateinit var tick: () -> Unit
        val loop = ExactWatchRefresh(
            schedule = { _, action -> tick = action; AutoCloseable {} },
            deadline = clock::deadline,
            refresh = { _, _, done ->
                refreshes.add(done)
                object : RefreshPass {
                    override val stopped = true
                    override fun close() {}
                }
            },
            pending = { _, _ -> },
            probe = ExactEntryProbe { signature },
            now = { clock.now },
            work = { sample, done ->
                done(sample())
                object : RefreshPass {
                    override val stopped = true
                    override fun close() {}
                }
            },
            recipients = { event -> subscriptions.filterValues { it.matches(event) }.keys },
            deliverTo = { targets, done ->
                targets.forEach { (recipient, events) -> received.getValue(recipient).addAll(events) }
                done(true)
            },
        )

        init {
            subscriptions.keys.forEach { loop.publish(it, setOf(path)) }
            loop.visibility(true)
            finish()
            assertTrue(received.values.all { it.isEmpty() })
        }

        fun advance() {
            clock.advanceTo(clock.now + 1_000)
            tick()
        }

        fun finish() = refreshes.removeFirst()(true)
        override fun close() = loop.close()
    }

    @Test
    fun `only the subscription missing native content receives the replacement fallback`() {
        for (nativeBeforeProbe in listOf(false, true)) {
            Fixture(structuralOnly = true).use { f ->
                f.signature = replacement
                if (nativeBeforeProbe) f.loop.observed(listOf(native))
                f.advance()
                if (!nativeBeforeProbe) f.loop.observed(listOf(native))
                assertEquals(listOf(native), f.received.getValue("content"))
                assertTrue(f.received.getValue("structure").isEmpty())
                f.finish()
                assertEquals(listOf(native), f.received.getValue("content"))
                assertEquals(listOf(created), f.received.getValue("structure"))
                repeat(3) { f.advance() }
                assertEquals(listOf(native), f.received.getValue("content"))
                assertEquals(listOf(created), f.received.getValue("structure"))

                f.signature = replacement.copy(identity = "later", ctime = 4L)
                f.advance()
                f.finish()
                assertEquals(listOf(native, created), f.received.getValue("content"))
                assertEquals(listOf(created, created), f.received.getValue("structure"))
                repeat(3) { f.advance() }
                assertEquals(2, f.received.getValue("content").size)
                assertEquals(2, f.received.getValue("structure").size)

                f.signature = f.signature.copy(ctime = 5L)
                f.advance()
                f.finish()
                assertEquals(listOf(native, created, native), f.received.getValue("content"))
                assertEquals(listOf(created, created), f.received.getValue("structure"))
            }
        }
    }

    @Test
    fun `one subscription covering content and structure receives one replacement notification`() {
        Fixture(structuralOnly = false).use { f ->
            f.signature = replacement
            f.advance()
            f.loop.observed(listOf(native))
            f.finish()
            repeat(3) { f.advance() }
            assertEquals(listOf(native), f.received.getValue("content"))
            f.signature = replacement.copy(ctime = 4L)
            f.advance()
            f.finish()
            repeat(3) { f.advance() }
            assertEquals(listOf(native, native), f.received.getValue("content"))
        }
    }
}
