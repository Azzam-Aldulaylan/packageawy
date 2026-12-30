package io.github.azzamaldulaylan.packageawy.ide

import io.github.azzamaldulaylan.packageawy.testPath
import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.nio.file.Path

class ExactEventReceiptTest {
    private val path = Path.of(testPath("/work/package.json"))
    private val present = EntrySignature(true, "file", 1, 2L, 3L, "identity")
    private val absent = EntrySignature(false)

    private inner class Fixture : AutoCloseable {
        var revision = 0L
        var signature = present
        var previous = absent
        var acknowledge: ((Boolean) -> Unit)? = null
        var delay = false
        var metadataAvailable = true
        val clock = ObservationTestClock()
        var now: Long
            get() = clock.now
            set(value) { clock.advanceTo(value) }
        var deferSample = false
        var cancelled = 0
        val samples = ArrayDeque<() -> Unit>()
        val events = mutableListOf<FileWatchEvent>()
        val rereads = mutableListOf<EntrySignature>()
        val deliveredAt = mutableListOf<Long>()
        val probe = ExactEntryProbe { signature }
        val delivery = ExactEventDelivery(
            deadline = clock::deadline,
            sample = { sample, done ->
                val handle = object : RefreshPass {
                    override var stopped = false
                    override fun close() { cancelled++ }
                }
                val run = { handle.stopped = true; done(if (metadataAvailable) sample() else null) }
                if (deferSample) samples.add(run) else run()
                handle
            },
            snapshot = { revision to setOf(path) }, probe = probe,
            deliver = { targets, done ->
                val next = targets.values.flatten()
                events.addAll(next)
                if (next.isNotEmpty()) { rereads.add(signature); deliveredAt.add(now) }
                if (delay) acknowledge = done else done(true)
            },
            now = { now }, failed = { fail<Unit>("Unexpected delivery failure") },
        )
        fun native(event: FileWatchEvent) = delivery.observed(listOf(event))
        fun fallback(event: FileWatchEvent) = delivery.fallback(listOf(event),
            probe.sample(setOf(path), mapOf(path to previous), false)) { assertTrue(it) }
        fun revise() { revision++; delivery.revisionChanged() }
        override fun close() = delivery.close()
    }

    @Test
    fun `native and sampled path spellings share a receipt`() {
        Fixture().use { f ->
            val nativePath = path.parent.resolve(".").resolve(path.fileName).toString().replace('\\', '/')
            val native = FileWatchEvent("change", nativePath)
            val sampled = FileWatchEvent("change", path.toString())
            f.native(native)
            f.fallback(sampled)
            assertEquals(listOf(native), f.events)

            f.signature = present.copy(ctime = 4L)
            f.fallback(sampled)
            assertEquals(listOf(native, sampled), f.events)
        }
    }

    @Test
    fun `a late sample after native A rereads cannot receipt an unnotified write B`() {
        Fixture().use { f ->
            val event = FileWatchEvent("change", path.toString())
            f.deferSample = true
            f.native(event)
            assertTrue(f.events.isEmpty())
            f.now = ExactEventDelivery.RECEIPT_LIMIT_MS
            f.delivery.tick()
            assertEquals(listOf(event), f.events)
            assertEquals(listOf(present), f.rereads, "Native A's reread saw only A")
            f.signature = present.copy(ctime = 4L)
            f.samples.removeFirst()() // The old race sampled B after A's delivery and suppressed B.
            assertEquals(listOf(event), f.events, "Late completion must not redeliver A")
            f.fallback(event)
            assertEquals(listOf(event, event), f.events, "Unnotified B must be delivered")
            assertEquals(listOf(present, f.signature), f.rereads)
            repeat(3) { f.fallback(event) }
            assertEquals(listOf(event, event), f.events)
        }
    }

    @Test
    fun `on time sampling suppresses only the covered signature and every later write delivers`() {
        Fixture().use { f ->
            val event = FileWatchEvent("change", path.toString())
            f.deferSample = true
            f.native(event)
            f.now = ExactEventDelivery.RECEIPT_LIMIT_MS - 1
            f.samples.removeFirst()()
            assertEquals(listOf(event), f.events)
            repeat(3) { f.fallback(event) }
            assertEquals(listOf(event), f.events)
            for (ctime in 4L..6L) {
                f.signature = present.copy(ctime = ctime)
                f.fallback(event)
                assertEquals(ctime.toInt() - 2, f.events.size, "Later write $ctime must deliver")
                f.fallback(event)
                assertEquals(ctime.toInt() - 2, f.events.size)
            }
        }
    }

    @Test
    fun `each native delivery expires at 200 ms without a periodic tick and cancels its deadline`() {
        Fixture().use { f ->
            val event = FileWatchEvent("change", path.toString())
            f.deferSample = true
            f.native(event)
            f.now = 50
            f.native(event)
            assertEquals(2, f.clock.pending)
            f.now = 199
            assertTrue(f.events.isEmpty())
            f.now = 200
            assertEquals(listOf(200L), f.deliveredAt)
            assertEquals(1, f.cancelled)
            f.now = 249
            assertEquals(1, f.events.size)
            f.now = 250
            assertEquals(listOf(200L, 250L), f.deliveredAt)
            assertEquals(2, f.cancelled)
            assertEquals(0, f.clock.pending)
            while (f.samples.isNotEmpty()) f.samples.removeFirst()()
            repeat(3) { f.fallback(event) }
            assertEquals(listOf(event, event, event), f.events, "Expired samples cannot seed receipts")
        }
    }

    @Test
    fun `completion failure and disposal cancel native deadlines and never resend`() {
        for (mode in listOf("success", "failure", "dispose")) {
            Fixture().use { f ->
                val event = FileWatchEvent("change", path.toString())
                f.deferSample = true
                f.native(event)
                assertEquals(1, f.clock.pending)
                f.now = 199
                if (mode == "dispose") f.delivery.close()
                else { f.metadataAvailable = mode == "success"; f.samples.removeFirst()() }
                assertEquals(0, f.clock.pending, mode)
                val before = f.events.toList()
                f.now = 2_000
                assertEquals(before, f.events, mode)
                assertEquals(if (mode == "dispose") emptyList<Long>() else listOf(199L), f.deliveredAt)
            }
        }
    }

    @Test
    fun `both structural cycles survive every combination of native and fallback delivery across revisions`() {
        val modes = listOf("native", "fallback", "native first", "fallback first")
        for (cycle in listOf(listOf("delete", "create", "delete"), listOf("create", "delete", "create"))) {
            for (first in modes) for (second in modes) for (third in modes) {
                for (revisionAfter in listOf(-1, 0, 1)) {
                    Fixture().use { f ->
                        f.signature = if (cycle.first() == "delete") present else absent
                        val mix = listOf(first, second, third)
                        val expected = mutableListOf<FileWatchEvent>()
                        for ((index, kind) in cycle.withIndex()) {
                            f.previous = f.signature
                            f.signature = if (kind == "delete") absent else present
                            val event = FileWatchEvent(kind, path.toString())
                            expected.add(event)
                            when (mix[index]) {
                                "native" -> f.native(event)
                                "fallback" -> f.fallback(event)
                                "native first" -> { f.native(event); f.fallback(event) }
                                else -> {
                                    f.fallback(event)
                                    assertEquals(expected, f.events, "Fallback must deliver before the late native event")
                                    f.native(event)
                                    expected.add(event)
                                }
                            }
                            assertEquals(expected, f.events,
                                "$cycle $mix revision after $revisionAfter at $index")
                            if (mix[index].endsWith("first")) {
                                f.fallback(event)
                                assertEquals(expected, f.events, "Repeated fallback must not add another notification")
                            }
                            if (index == revisionAfter) f.revise()
                        }
                    }
                }
            }
        }
    }

    @Test
    fun `revision changes drop receipts even for unchanged entries`() {
        for (nativeFirst in listOf(false, true)) {
            Fixture().use { f ->
                val event = FileWatchEvent("create", path.toString())
                if (nativeFirst) f.native(event) else f.fallback(event)
                f.revise()
                if (nativeFirst) f.fallback(event) else f.native(event)
                assertEquals(listOf(event, event), f.events)
            }
        }
    }

    @Test
    fun `an old revision acknowledgement cannot seed the new revision receipt`() {
        Fixture().use { f ->
            val event = FileWatchEvent("create", path.toString())
            f.delay = true
            f.native(event)
            f.revise()
            f.delay = false
            checkNotNull(f.acknowledge)(true)
            f.fallback(event)
            assertEquals(listOf(event, event), f.events)
        }
    }
    @Test
    fun `native delivery without metadata invalidates any earlier signature receipt`() {
        for (nativeFirst in listOf(false, true)) {
            Fixture().use { f ->
                val deleted = FileWatchEvent("delete", path.toString())
                f.signature = absent
                f.previous = present
                if (nativeFirst) f.native(deleted) else f.fallback(deleted)
                f.metadataAvailable = false
                val created = FileWatchEvent("create", path.toString())
                f.native(created)
                f.metadataAvailable = true
                f.fallback(deleted)
                assertEquals(listOf(deleted, created, deleted), f.events)
            }
        }
    }
}
