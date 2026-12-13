package io.github.azzamaldulaylan.packageawy.ide

import io.github.azzamaldulaylan.packageawy.testPath
import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.nio.file.Path

class ExactNativeCoverageTest {
    private val path = Path.of(testPath("/outside/.npmrc"))
    private val other = Path.of(testPath("/work/package.json"))
    private val initial = EntrySignature(true, "file", 10, 1L, 2L, "original")
    private val replacement = initial.copy(identity = "replacement", ctime = 3L)
    private val native = FileWatchEvent("change", path.toString())

    private inner class Fixture : AutoCloseable {
        val clock = ObservationTestClock()
        val signatures = mutableMapOf(path to initial, other to initial)
        val events = mutableListOf<FileWatchEvent>()
        val holds = mutableListOf<Boolean>()
        val samples = ArrayDeque<() -> Unit>()
        val refreshes = ArrayDeque<(Boolean) -> Unit>()
        val acknowledgements = ArrayDeque<(Boolean) -> Unit>()
        var deferSamples = false
        var deferDelivery = false
        private lateinit var tick: () -> Unit
        val loop = ExactWatchRefresh(
            schedule = { interval, action ->
                assertEquals(1_000L, interval)
                tick = action
                AutoCloseable {}
            },
            deadline = clock::deadline,
            refresh = { _, _, done ->
                refreshes.add(done)
                object : RefreshPass {
                    override val stopped = true
                    override fun close() {}
                }
            },
            pending = { held, _ -> holds.add(held) },
            probe = ExactEntryProbe { signatures.getValue(it) },
            now = { clock.now },
            deliver = { next, done ->
                if (next.isNotEmpty()) assertTrue(holds.last(), "Delivery must precede hold release")
                events.addAll(next)
                if (deferDelivery) acknowledgements.add(done) else done(true)
            },
            work = { sample, done ->
                val observation = sample()
                if (deferSamples) samples.add { done(observation) } else done(observation)
                object : RefreshPass {
                    override val stopped = true
                    override fun close() {}
                }
            },
        )

        init {
            loop.publish(this, signatures.keys)
            loop.visibility(true)
            finish()
            assertTrue(events.isEmpty())
            assertFalse(holds.last())
        }

        fun advance() {
            clock.advanceTo(clock.now + 1_000)
            tick()
        }

        fun finish() = refreshes.removeFirst()(true)
        override fun close() = loop.close()
    }

    @Test
    fun `native change covers replacement before during and after probe sampling`() {
        for (timing in listOf("before probe", "during probe", "during refresh")) {
            Fixture().use { f ->
                f.signatures[path] = replacement
                if (timing == "before probe") f.loop.observed(listOf(native))
                f.deferSamples = timing == "during probe"
                f.advance()
                f.deferSamples = false
                if (timing != "before probe") f.loop.observed(listOf(native))
                if (timing == "during probe") f.samples.removeFirst()()
                assertTrue(f.holds.last(), timing)
                f.finish()
                assertEquals(listOf(native), f.events, timing)
                assertFalse(f.holds.last(), timing)
                repeat(3) { f.advance() }
                assertEquals(listOf(native), f.events, "The settled replacement must remain quiet for $timing")
            }
        }
    }

    @Test
    fun `native replacement coverage waits for acknowledgement before releasing the hold`() {
        Fixture().use { f ->
            f.signatures[path] = replacement
            f.advance()
            f.deferDelivery = true
            f.loop.observed(listOf(native))
            f.finish()
            assertEquals(listOf(native), f.events)
            assertTrue(f.holds.last())
            f.deferDelivery = false
            f.acknowledgements.removeFirst()(true)
            assertEquals(listOf(native), f.events)
            assertFalse(f.holds.last())
            f.advance()
            assertEquals(listOf(native), f.events)
        }
    }

    @Test
    fun `a later uncovered write still delivers before the replacement baseline settles`() {
        val changes = listOf(replacement.copy(mtime = 4L), replacement.copy(ctime = 4L),
            replacement.copy(size = 11), replacement.copy(identity = "later"))
        for (later in changes) {
            Fixture().use { f ->
                f.signatures[path] = replacement
                f.loop.observed(listOf(native))
                f.signatures[path] = later
                f.advance()
                f.finish()
                assertEquals(listOf(native, FileWatchEvent("create", path.toString())), f.events, later.toString())
                assertFalse(f.holds.last())
                repeat(3) { f.advance() }
                assertEquals(2, f.events.size)
            }
        }
    }

    @Test
    fun `a later uncovered write delivers after the covered replacement settles`() {
        Fixture().use { f ->
            f.signatures[path] = replacement
            f.advance()
            f.loop.observed(listOf(native))
            f.finish()
            assertEquals(listOf(native), f.events)
            f.signatures[path] = replacement.copy(ctime = 4L)
            f.advance()
            f.finish()
            assertEquals(listOf(native, FileWatchEvent("change", path.toString())), f.events)
            assertFalse(f.holds.last())
        }
    }

    @Test
    fun `a native delivery for another entry does not cover the replacement`() {
        Fixture().use { f ->
            f.signatures[path] = replacement
            f.advance()
            val unrelated = FileWatchEvent("change", other.toString())
            f.loop.observed(listOf(unrelated))
            f.finish()
            assertEquals(listOf(unrelated, FileWatchEvent("create", path.toString())), f.events)
            assertFalse(f.holds.last())
        }
    }
}
