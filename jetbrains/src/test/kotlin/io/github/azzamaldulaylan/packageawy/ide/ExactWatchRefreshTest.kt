package io.github.azzamaldulaylan.packageawy.ide

import io.github.azzamaldulaylan.packageawy.testPath
import io.github.azzamaldulaylan.packageawy.testPathJson
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.nio.file.Path

class ExactWatchRefreshTest {
    private val a = Path.of(testPath("/work/app/package.json"))
    private val b = Path.of(testPath("/home/user/.npmrc"))
    private val initial = EntrySignature(true, "file", 10, 1L, 2L, Pair(3L, 4L))

    private inner class Fixture {
        val clock = ObservationTestClock()
        var now: Long
            get() = clock.now
            set(value) { clock.advanceTo(value) }
        var tick: (() -> Unit)? = null
        var cancelled = 0
        var cancellationFails = false
        var reads = 0
        var rejectWork = false
        var deferWork = false
        var failWork = false
        val samples = ArrayDeque<() -> Unit>()
        val stats = mutableMapOf(a to initial, b to initial)
        val pending = mutableListOf<Boolean>()
        val updates = mutableListOf<Pair<Boolean, Long>>()
        val passes = mutableListOf<Set<Path>>()
        val completions = ArrayDeque<(Boolean) -> Unit>()
        val handles = mutableListOf<Handle>()
        val terminal = mutableListOf<Long>()
        val delivered = mutableListOf<io.github.azzamaldulaylan.packageawy.files.FileWatchEvent>()
        var delivery: ((Boolean) -> Unit)? = null
        var blockDelivery = false
        inner class Handle : RefreshPass {
            override var stopped = false
            var uncertain = emptySet<Path>()
            override val uncertainParents get() = uncertain
            override fun close() { cancelled++; if (cancellationFails) error("Cancellation failed") }
        }
        val loop = ExactWatchRefresh(
            deadline = clock::deadline,
            schedule = { delay, action ->
                assertEquals(1_000L, delay)
                tick = action
                AutoCloseable { tick = null }
            },
            refresh = { parents, _, done ->
                assertTrue(handles.all { it.stopped }, "Refresh passes cannot overlap")
                passes.add(parents)
                completions.add(done)
                Handle().also { handles.add(it) }
            },
            work = { sample, done ->
                if (rejectWork) throw java.util.concurrent.RejectedExecutionException("Capacity exhausted")
                if (deferWork) {
                    val handle = object : RefreshPass { override var stopped = false; override fun close() {} }
                    samples.add { handle.stopped = true; done(sample()) }
                    handle
                } else {
                    done(if (failWork) null else sample())
                    object : RefreshPass { override val stopped = true; override fun close() {} }
                }
            },
            pending = { value, generation -> pending.add(value); updates.add(value to generation) },
            probe = ExactEntryProbe { reads++; stats[it] ?: EntrySignature(false) },
            now = { now },
            terminal = { terminal.add(it) },
            deliver = { events, done ->
                if (events.isNotEmpty()) assertTrue(pending.last(), "Changes must be fenced before dispatch")
                delivered.addAll(events); if (blockDelivery) delivery = done else done(true)
            },
        )
        fun advance(ticks: Int = 1) { repeat(ticks) { now += 1_000; tick?.invoke() } }
        fun finish(success: Boolean = true) {
            handles.last().stopped = true
            completions.removeFirst()(success)
        }
        fun watch(owner: Any = "a", paths: Set<Path> = setOf(a, b)) = loop.publish(owner, paths)
        fun ready() { watch(); loop.visibility(true); finish() }
    }

    @Test
    fun `quiet probes never start a session or notify the host`() {
        val f = Fixture(); f.ready()
        val notifications = f.pending.size
        f.advance(60)
        assertEquals(1, f.passes.size)
        assertEquals(notifications, f.pending.size)
        assertEquals(122, f.reads)
        f.loop.close()
    }

    @Test
    fun `native changes fence immediately and deliver after bounded sampling from an actionable baseline`() {
        for (mode in listOf("stalled", "slow", "failing", "rejected")) {
            val f = Fixture(); f.ready()
            assertFalse(f.pending.last(), "$mode starts actionable")
            val event = io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", a.toString())
            f.stats[a] = initial.copy(ctime = 8L)
            f.deferWork = mode == "stalled" || mode == "slow"
            f.failWork = mode == "failing"
            f.rejectWork = mode == "rejected"
            f.loop.observed(listOf(event))
            assertTrue(f.pending.last(), "$mode must fence without a tick")
            if (mode == "stalled" || mode == "slow") assertTrue(f.delivered.isEmpty())
            else assertEquals(listOf(event), f.delivered, "$mode must deliver when sampling fails")
            if (mode == "slow") {
                f.now += ExactEventDelivery.RECEIPT_LIMIT_MS - 1
                f.samples.removeFirst()()
                assertEquals(listOf(event), f.delivered, "On-time sample must precede delivery")
            }
            f.deferWork = false; f.failWork = false; f.rejectWork = false
            f.advance(); f.finish()
            if (mode == "slow") {
                assertEquals(listOf(event), f.delivered, "Successful sampling suppresses fallback")
            } else if (mode == "stalled") {
                f.advance(4)
                assertEquals(listOf(event, event), f.delivered, "Only one conservative fallback may be added")
                f.samples.removeFirst()()
                assertEquals(2, f.delivered.size, "Late sampling must not resend the native event")
            } else assertEquals(listOf(event, event), f.delivered)
            assertFalse(f.pending.last())
            val deliveries = f.delivered.size
            f.stats[a] = initial.copy(ctime = 9L)
            f.loop.observed(listOf(event))
            assertTrue(f.pending.last())
            assertEquals(deliveries + 1, f.delivered.size, "$mode must deliver a second write immediately")
            f.advance(); f.finish()
            assertFalse(f.pending.last())
            assertEquals(deliveries + 1, f.delivered.size, "Successful second sampling must suppress fallback")
            f.loop.close()
        }
    }

    @Test
    fun `native fencing survives revalidation until transport acknowledgement`() {
        val f = Fixture(); f.ready()
        f.blockDelivery = true
        f.loop.observed(listOf(io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", a.toString())))
        val nativeAcknowledgement = checkNotNull(f.delivery)
        assertTrue(f.pending.last())
        assertEquals(1, f.delivered.size)
        f.advance(); f.finish()
        assertTrue(f.pending.last(), "A finished refresh cannot release an unacknowledged native delivery")
        f.blockDelivery = false
        nativeAcknowledgement(true)
        assertFalse(f.pending.last())
        f.loop.close()
    }

    @Test
    fun `a second native write has its own deadline despite an older stalled sample`() {
        val f = Fixture(); f.ready()
        val event = io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", a.toString())
        f.deferWork = true
        f.stats[a] = initial.copy(ctime = 8L)
        f.loop.observed(listOf(event))
        f.stats[a] = initial.copy(ctime = 9L)
        f.loop.observed(listOf(event))
        assertTrue(f.pending.last())
        assertTrue(f.delivered.isEmpty())
        f.deferWork = false
        f.advance(); f.finish()
        assertEquals(listOf(event, event, event), f.delivered, "Both native events and one conservative fallback")
        f.advance(4)
        assertFalse(f.pending.last())
        assertEquals(listOf(event, event, event), f.delivered)
        f.samples.removeFirst()()
        f.samples.removeFirst()()
        assertEquals(listOf(event, event, event), f.delivered, "Late samples cannot seed receipts or resend")
        f.loop.close()
    }

    @Test
    fun `late native receipt cannot advance the baseline past an unnotified later write`() {
        val f = Fixture(); f.ready()
        val event = io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", a.toString())
        f.stats[a] = initial.copy(ctime = 8L)
        f.deferWork = true
        f.loop.observed(listOf(event))
        assertTrue(f.pending.last(), "A must fence before sampling")
        f.now += ExactEventDelivery.RECEIPT_LIMIT_MS
        f.deferWork = false
        f.tick!!()
        assertEquals(listOf(event), f.delivered, "A delivers at the deadline")
        f.finish()
        assertEquals(listOf(event, event), f.delivered, "A may have one receipt-free fallback")
        assertFalse(f.pending.last())
        f.stats[a] = initial.copy(ctime = 9L) // B has no native event, after A triggered its reread.
        f.samples.removeFirst()() // Delayed A sample sees B, but must be ignored.
        f.advance(); f.finish()
        assertEquals(listOf(event, event, event), f.delivered, "B must reach the host before baseline release")
        assertFalse(f.pending.last())
        f.advance(3)
        assertEquals(listOf(event, event, event), f.delivered, "Repeated fallback must stay quiet")
        f.loop.close()
    }

    @Test
    fun `a later native write cannot be swallowed by an earlier fallback receipt`() {
        val f = Fixture(); f.ready()
        val event = io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", a.toString())
        f.stats[a] = initial.copy(ctime = 8L)
        f.advance(); f.finish()
        assertEquals(listOf(event), f.delivered)
        assertFalse(f.pending.last())
        f.stats[a] = initial.copy(ctime = 9L)
        f.loop.observed(listOf(event))
        assertTrue(f.pending.last())
        assertEquals(listOf(event, event), f.delivered)
        f.advance(); f.finish()
        assertEquals(2, f.delivered.size)
        assertFalse(f.pending.last())
        f.loop.close()
    }

    @Test
    fun `every signature field refreshes only its affected parent`() {
        val changes = listOf(initial.copy(exists = false), initial.copy(type = "directory"),
            initial.copy(size = 11), initial.copy(mtime = 3L), initial.copy(ctime = 4L),
            initial.copy(identity = Pair(3L, 5L)))
        for (changed in changes) {
            val f = Fixture(); f.ready()
            f.stats[a] = changed
            f.advance()
            assertEquals(listOf(setOf(a.parent, b.parent), setOf(a.parent)), f.passes, changed.toString())
            f.finish(); f.advance(); assertEquals(2, f.passes.size)
            f.loop.close()
        }
    }

    @Test
    fun `delete create and parent rename refresh the selected parents`() {
        val parent = a.parent
        val f = Fixture()
        f.stats[parent] = initial.copy(type = "directory")
        f.watch(paths = setOf(a, parent, b)); f.loop.visibility(true); f.finish()
        f.stats[a] = EntrySignature(false); f.advance()
        assertEquals(setOf(parent), f.passes.last()); f.finish()
        f.stats[a] = initial; f.advance()
        assertEquals(setOf(parent), f.passes.last()); f.finish()
        f.stats[a] = EntrySignature(false); f.stats[parent] = EntrySignature(false); f.advance()
        assertEquals(setOf(parent, parent.parent), f.passes.last()); f.finish()
        f.loop.close()
    }

    @Test
    fun `symlink retarget and target edits probe both entries without reading content`() {
        val old = Path.of(testPath("/targets/old"))
        val next = Path.of(testPath("/elsewhere/new"))
        val f = Fixture()
        f.stats[a] = initial.copy(type = "symlink", target = old)
        f.stats[old] = initial; f.stats[next] = initial
        f.ready()
        f.stats[old] = initial.copy(ctime = 7L); f.advance()
        assertEquals(setOf(old.parent), f.passes.last()); f.finish()
        f.stats[a] = f.stats[a]!!.copy(target = next); f.advance()
        assertEquals(setOf(a.parent, old.parent, next.parent), f.passes.last()); f.finish()
        f.loop.close()
    }

    @Test
    fun `uncertainty always refreshes and successful unchanged probes become quiet`() {
        val f = Fixture(); f.ready()
        f.stats[a] = initial.copy(uncertain = true)
        repeat(3) { f.advance(); assertEquals(setOf(a.parent), f.passes.last()); f.finish() }
        f.stats[a] = initial; f.advance(); f.finish()
        val passes = f.passes.size; f.advance(); assertEquals(passes, f.passes.size)
        f.loop.close()
    }

    @Test
    fun `watch replacement and showing record baselines and hidden ticks do no IO`() {
        val f = Fixture(); f.ready()
        f.loop.visibility(false)
        val reads = f.reads; f.advance(30); assertEquals(reads, f.reads)
        f.loop.visibility(true); assertEquals(setOf(a.parent, b.parent), f.passes.last()); f.finish()
        f.watch(paths = setOf(b)); f.advance()
        assertEquals(setOf(a.parent, b.parent), f.passes.last()); f.finish()
        f.advance(); assertEquals(3, f.passes.size)
        f.loop.retire("a"); f.advance(); f.finish(); assertFalse(f.pending.last())
        f.loop.close()
    }

    @Test
    fun `showing during a pass needs another baseline before releasing its fence`() {
        val f = Fixture(); f.watch(); f.loop.visibility(true)
        f.loop.visibility(false); f.loop.visibility(true); f.advance(3)
        assertEquals(1, f.passes.size)
        f.finish(); assertEquals(2, f.passes.size); assertTrue(f.pending.last())
        f.finish(); assertFalse(f.pending.last()); f.loop.close()
    }

    @Test
    fun `omitted completion cancels and waits for proof of termination before bounded retries`() {
        val f = Fixture(); f.watch(); f.loop.visibility(true)
        f.advance(5); assertEquals(1, f.cancelled); assertTrue(f.pending.last())
        f.advance(2); assertEquals(1, f.passes.size)
        f.handles.last().stopped = true
        f.advance(); f.advance(); assertEquals(2, f.passes.size)
        f.completions.removeFirst()(true)
        assertTrue(f.pending.last(), "A late callback cannot release the new pass")
        f.finish(); assertFalse(f.pending.last()); f.loop.close()
    }

    @Test
    fun `a cancellation error keeps the timer alive and never overlaps a running session`() {
        val f = Fixture(); f.watch(); f.loop.visibility(true)
        f.cancellationFails = true
        f.advance(5)
        assertEquals(1, f.passes.size); assertTrue(f.pending.last())
        f.handles.last().stopped = true
        f.advance(); f.advance()
        assertEquals(2, f.passes.size)
        f.completions.removeFirst()(true)
        f.finish(); assertFalse(f.pending.last())
        f.loop.close(); assertNull(f.tick)
    }

    @Test
    fun `repeated failure stops after three attempts with the dirty data fence kept`() {
        val f = Fixture(); f.watch(); f.loop.visibility(true)
        repeat(3) { f.finish(false); f.advance() }
        f.advance(60); assertEquals(3, f.passes.size); assertTrue(f.pending.last())
        f.loop.visibility(false); f.loop.visibility(true)
        f.finish(); assertFalse(f.pending.last()); f.loop.close()
    }

    @Test
    fun `dispose cancels the active pass and timer and ignores late callbacks`() {
        val f = Fixture(); f.watch(); f.loop.visibility(true)
        val notifications = f.pending.size
        f.loop.close(); f.loop.close(); f.advance(60)
        f.finish(); f.watch(); f.loop.visibility(true)
        assertEquals(1, f.passes.size); assertEquals(1, f.cancelled)
        assertNull(f.tick); assertEquals(notifications, f.pending.size)
    }
    @Test
    fun `additions and exact replacements during a pass retain the fence through a covering pass`() {
        for (replace in listOf(false, true)) {
            val f = Fixture()
            var paths = setOf(a)
            var version = 0L
            f.loop.publish("a", paths, version)
            f.loop.visibility(true)
            if (replace) { paths = setOf(b); version++; f.loop.publish("a", paths, version) }
            else f.watch("b", setOf(b))
            f.finish()
            assertEquals(2, f.passes.size)
            assertTrue(f.pending.last())
            assertTrue(b.parent in f.passes.last())
            f.finish()
            assertFalse(f.pending.last())
            f.loop.close()
        }
    }

    @Test
    fun `detected changes remain fenced until delivery acknowledges and failed delivery is retried`() {
        val f = Fixture(); f.ready()
        f.stats[a] = initial.copy(ctime = 8L)
        f.blockDelivery = true
        f.advance(); f.finish()
        assertEquals("change", f.delivered.single().kind)
        assertTrue(f.pending.last())
        f.delivery!!(false)
        f.advance(); f.finish()
        assertEquals(2, f.delivered.size)
        f.delivery!!(true)
        assertFalse(f.pending.last())
        f.advance(); assertEquals(3, f.passes.size)
        f.loop.close()
    }

    @Test
    fun `equivalent native events suppress fallback and unrelated events do not`() {
        val f = Fixture(); f.ready()
        f.stats[a] = initial.copy(ctime = 8L)
        f.advance()
        f.loop.observed(listOf(io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", a.toString())))
        f.finish(); assertEquals(1, f.delivered.size)
        f.stats[a] = initial.copy(ctime = 9L)
        f.advance()
        f.loop.observed(listOf(io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", b.toString())))
        f.finish(); assertEquals(a.toString(), f.delivered.last().path)
        f.loop.close()
    }

    @Test
    fun `unacknowledged termination becomes terminal without overlapping retries or stale release`() {
        val f = Fixture(); f.watch(); f.loop.visibility(true)
        f.advance(10)
        assertEquals(1, f.terminal.size)
        assertTrue(f.pending.last())
        f.loop.retry()
        assertEquals(2, f.terminal.size)
        assertEquals(1, f.passes.size)
        f.completions.removeFirst()(true)
        assertTrue(f.pending.last())
        f.handles.last().stopped = true
        f.loop.retry(); assertEquals(2, f.passes.size)
        f.finish(); assertFalse(f.pending.last())
        f.loop.close()
    }

    @Test
    fun `validated terminal release rejects old ownership and the next native event creates a working generation`() {
        val f = Fixture(); f.ready()
        assertFalse(f.loop.releaseValidated(f.updates.last().second), "Ordinary holds cannot be released by recovery")
        f.failWork = true
        f.loop.retry(); f.advance(2)
        val generation = f.terminal.single()
        assertFalse(f.loop.releaseValidated(generation - 1))
        assertTrue(f.pending.last())
        assertTrue(f.loop.releaseValidated(generation))
        assertEquals(false to generation, f.updates.last())
        val released = f.updates.size
        assertTrue(f.loop.releaseValidated(generation))
        assertEquals(released, f.updates.size)
        f.failWork = false
        f.deferWork = true
        val event = io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", a.toString())
        val notifications = f.updates.size
        f.loop.observed(listOf(event))
        assertEquals(notifications + 1, f.updates.size)
        assertTrue(f.pending.last())
        assertTrue(f.updates.last().second > generation)
        assertFalse(f.loop.releaseValidated(generation))
        assertTrue(f.delivered.isEmpty())
        f.now += 199
        assertTrue(f.delivered.isEmpty())
        f.now++
        assertEquals(listOf(event), f.delivered, "The deadline fires without a periodic tick")
        f.samples.removeFirst()()
        f.deferWork = false
        f.advance(); f.finish()
        assertFalse(f.pending.last(), "Native observation must recover from terminal failure")
        f.loop.close()
        assertFalse(f.loop.releaseValidated(generation))
    }

    @Test
    fun `a native event during terminal recovery invalidates the older read generation immediately`() {
        val f = Fixture(); f.ready()
        f.failWork = true
        f.loop.retry(); f.advance(2)
        val generation = f.terminal.single()
        f.failWork = false
        f.deferWork = true
        val event = io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", a.toString())
        f.loop.observed(listOf(event))
        assertTrue(f.pending.last())
        assertTrue(f.updates.last().second > generation)
        assertFalse(f.loop.releaseValidated(generation), "The in-progress recovery read cannot release this native event")
        assertTrue(f.delivered.isEmpty())
        f.now += ExactEventDelivery.RECEIPT_LIMIT_MS
        assertEquals(listOf(event), f.delivered)
        f.samples.removeFirst()()
        f.deferWork = false
        f.advance(); f.finish()
        assertFalse(f.pending.last())
        f.loop.close()
    }

    @Test
    fun `late native acknowledgement and refresh completion cannot reinstate a validated release`() {
        val f = Fixture(); f.ready()
        f.blockDelivery = true
        f.loop.observed(listOf(io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", a.toString())))
        val acknowledge = checkNotNull(f.delivery)
        f.advance(5)
        val generation = f.terminal.single()
        assertTrue(f.loop.releaseValidated(generation))
        val updates = f.updates.toList()
        acknowledge(false)
        f.finish(false)
        f.advance(10)
        assertEquals(updates, f.updates, "Old callbacks cannot refence a released generation")
        f.loop.close()
    }

    @Test
    fun `exhausted failures recover after identical publication or explicit retry`() {
        for (publish in listOf(false, true)) {
            val f = Fixture(); f.watch(); f.loop.visibility(true)
            repeat(3) { f.finish(false); f.advance() }
            assertEquals(1, f.terminal.size)
            if (publish) f.watch() else f.loop.retry()
            f.advance(); f.finish()
            assertFalse(f.pending.last())
            f.loop.close()
        }
    }

    @Test
    fun `real exact identity replacement with unchanged paths still needs another pass`() {
        fun exact(structural: Boolean) = io.github.azzamaldulaylan.packageawy.files.ExactWatch.parse(
            io.github.azzamaldulaylan.packageawy.rpc.Params.of(com.google.gson.JsonParser.parseString("""
                {"parent":${testPathJson("/work/app")},"pattern":"*","recursive":false,"caseSensitivity":"sensitive",
                 "files":${if (structural) "[]" else "[${testPathJson("/work/app/package.json")}]"},
                 "structuralPaths":${if (structural) "[${testPathJson("/work/app/package.json")}]" else "[]"}}
            """)))
        val watch = exact(false)
        val f = Fixture()
        f.loop.publish(watch, watch.refreshPaths, watch.revision)
        f.loop.visibility(true)
        val paths = watch.refreshPaths
        watch.replace(exact(true))
        f.loop.publish(watch, watch.refreshPaths, watch.revision)
        assertEquals(paths, watch.refreshPaths)
        f.finish()
        assertTrue(f.pending.last())
        assertEquals(2, f.passes.size)
        f.finish(); assertFalse(f.pending.last())
        f.loop.close()
    }

    @Test
    fun `uncached refresh parents produce conservative exact delivery before release`() {
        val f = Fixture(); f.ready()
        f.loop.visibility(false); f.loop.visibility(true)
        f.handles.last().uncertain = setOf(a.parent)
        f.finish()
        assertEquals(a.toString(), f.delivered.single().path)
        assertEquals("create", f.delivered.single().kind)
        assertFalse(f.pending.last())
        f.loop.close()
    }

    @Test
    fun `a detected identity remains pending even if its signature returns before delivery`() {
        val f = Fixture(); f.ready()
        f.stats[a] = initial.copy(ctime = 5L)
        f.advance(); f.finish(false)
        f.stats[a] = initial
        f.advance(); f.finish()
        assertEquals(a.toString(), f.delivered.single().path)
        assertEquals("change", f.delivered.single().kind)
        assertFalse(f.pending.last())
        f.loop.close()
    }

    @Test
    fun `an earlier failed pass native event cannot acknowledge a later signature change`() {
        val f = Fixture(); f.ready()
        f.stats[a] = initial.copy(ctime = 5L)
        f.advance()
        f.loop.observed(listOf(io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", a.toString())))
        f.finish(false)
        f.stats[a] = initial.copy(ctime = 6L)
        f.advance(); f.finish()
        assertEquals(listOf(a.toString(), a.toString()), f.delivered.map { it.path })
        assertFalse(f.pending.last())
        f.loop.close()
    }

    @Test
    fun `native first coalesces fallback and fallback first allows one extra notification per write`() {
        for (timing in listOf("before", "during", "after")) {
            val f = Fixture(); f.ready()
            val event = io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", a.toString())
            val expected = mutableListOf<io.github.azzamaldulaylan.packageawy.files.FileWatchEvent>()
            repeat(2) { write ->
                val context = "$timing write $write"
                f.stats[a] = initial.copy(ctime = 8L + write)
                if (timing == "before") f.loop.observed(listOf(event))
                f.advance()
                if (timing == "during") f.loop.observed(listOf(event))
                if (timing != "after") {
                    expected.add(event)
                    assertEquals(expected, f.delivered, "$context must deliver native immediately")
                }
                f.finish()
                if (timing == "after") {
                    expected.add(event)
                    assertEquals(expected, f.delivered, "$context must deliver fallback before native")
                    assertFalse(f.pending.last())
                    f.loop.observed(listOf(event))
                    expected.add(event)
                }
                assertEquals(expected, f.delivered, "$context allows an extra notification only for fallback first")
                if (timing == "after") {
                    assertTrue(f.pending.last(), "Late native delivery must fence its revalidation")
                    f.advance(); f.finish()
                    assertEquals(expected, f.delivered, "$context revalidation must stay coalesced")
                }
                f.advance()
                assertEquals(expected, f.delivered, "$context must not resend fallback")
                assertFalse(f.pending.last())
            }
            f.loop.close()
        }
    }

    @Test
    fun `a late native event adds one notification after fallback and a later save with unchanged metadata still delivers`() {
        val f = Fixture(); f.ready()
        val event = io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", a.toString())
        f.stats[a] = initial.copy(ctime = 8L)
        f.advance(); f.finish()
        assertEquals(listOf(event), f.delivered)
        f.loop.observed(listOf(event))
        assertEquals(listOf(event, event), f.delivered, "Late native delivery is immediate")
        f.advance(); f.finish()
        assertEquals(listOf(event, event), f.delivered, "Revalidation must not add a third notification")
        assertFalse(f.pending.last())
        f.loop.observed(listOf(event))
        assertEquals(listOf(event, event, event), f.delivered, "A later save must deliver despite unchanged metadata")
        f.advance(); f.finish()
        assertEquals(listOf(event, event, event), f.delivered, "The later save's fallback must stay coalesced")
        assertFalse(f.pending.last())
        f.loop.close()
    }

    @Test
    fun `a suppressed fallback does not consume a later native save`() {
        val f = Fixture(); f.ready()
        val event = io.github.azzamaldulaylan.packageawy.files.FileWatchEvent("change", a.toString())
        f.stats[a] = initial.copy(ctime = 8L)
        f.loop.observed(listOf(event))
        f.advance(); f.finish()
        assertEquals(1, f.delivered.size)
        f.loop.observed(listOf(event))
        assertEquals(2, f.delivered.size)
        f.loop.close()
    }

    @Test
    fun `exhausted probe capacity refreshes conservatively and keeps the fence through terminal failure`() {
        for (ready in listOf(false, true)) {
            val f = Fixture()
            if (ready) f.ready() else f.watch()
            f.rejectWork = true
            if (ready) f.advance() else f.loop.visibility(true)
            repeat(3) { attempt ->
                assertEquals(setOf(a.parent, b.parent), f.passes.last())
                f.finish()
                assertTrue(f.pending.last(), "Refresh without metadata cannot establish a baseline")
                if (attempt < 2) f.advance()
            }
            assertEquals(1, f.terminal.size)
            assertTrue(f.delivered.any { it.path == a.toString() })
            assertTrue(f.delivered.any { it.path == b.toString() })
            val passes = f.passes.size
            f.advance(10)
            assertEquals(passes, f.passes.size)
            f.rejectWork = false
            f.loop.retry(); f.finish()
            assertFalse(f.pending.last())
            f.loop.close()
        }
    }
    @Test
    fun `structural cycles never lose a later transition when delivery paths and revisions change`() {
        val timings = listOf("fallback", "before", "during", "after")
        for (cycle in listOf(listOf("delete", "create", "delete"), listOf("create", "delete", "create"))) {
            for (first in timings) for (second in timings) for (third in timings) {
                for (reviseAfter in listOf(-1, 0, 1)) {
                    val f = Fixture()
                    if (cycle.first() == "create") f.stats[a] = EntrySignature(false)
                    f.ready()
                    val mix = listOf(first, second, third)
                    val expected = mutableListOf<io.github.azzamaldulaylan.packageawy.files.FileWatchEvent>()
                    for ((index, kind) in cycle.withIndex()) {
                        f.stats[a] = if (kind == "delete") EntrySignature(false) else initial
                        val event = io.github.azzamaldulaylan.packageawy.files.FileWatchEvent(kind, a.toString())
                        if (mix[index] == "before") f.loop.observed(listOf(event))
                        f.advance()
                        if (mix[index] == "during") f.loop.observed(listOf(event))
                        f.finish()
                        expected.add(event)
                        if (mix[index] == "after") {
                            assertEquals(expected, f.delivered, "Fallback must deliver before the late native event")
                            assertFalse(f.pending.last())
                            f.loop.observed(listOf(event))
                            expected.add(event)
                        }
                        assertEquals(expected, f.delivered,
                            "$cycle $mix revision after $reviseAfter at $index")
                        if (mix[index] == "after") {
                            assertTrue(f.pending.last(), "Late native delivery must fence its revalidation")
                            f.advance(); f.finish()
                            assertEquals(expected, f.delivered, "Late native revalidation must stay coalesced")
                        }
                        assertFalse(f.pending.last())
                        f.advance()
                        assertEquals(expected, f.delivered, "Revalidation must not add another notification")
                        if (index == reviseAfter) f.watch()
                    }
                    f.loop.close()
                }
            }
        }
    }
    @Test
    fun `unrelated sibling churn causes no fence refresh or delivery`() {
        val f = Fixture()
        val home = b.parent
        val directory = EntrySignature(true, "directory", 10, 1L, 2L, "home")
        f.stats[home] = directory
        f.watch(paths = setOf(b, home))
        f.loop.visibility(true)
        f.finish()
        val notifications = f.updates.toList()
        val passes = f.passes.toList()
        repeat(3) { index ->
            f.stats[home] = directory.copy(size = 20L + index, mtime = 10L + index, ctime = 20L + index)
            f.advance()
            assertEquals(notifications, f.updates)
            assertEquals(passes, f.passes)
            assertTrue(f.delivered.isEmpty())
        }
        f.stats[home] = directory.copy(identity = "replacement")
        f.advance()
        assertTrue(f.pending.last())
        f.finish()
        assertEquals(home.toString(), f.delivered.single().path)
        f.loop.close()
    }

    @Test
    fun `home link retargeting fences and delivers its lexical identity`() {
        val f = Fixture()
        val home = Path.of(testPath("/users/me"))
        val first = Path.of(testPath("/homes/first"))
        val second = Path.of(testPath("/homes/second"))
        val directory = EntrySignature(true, "directory", 1, 1L, 2L, "first")
        f.stats[first] = directory
        f.stats[second] = directory.copy(identity = "second")
        f.stats[home] = directory.copy(type = "symlink", identity = "link", target = first)
        f.watch(paths = setOf(home, b))
        f.loop.visibility(true)
        f.finish()
        f.stats[home] = f.stats.getValue(home).copy(target = second)
        f.advance()
        assertTrue(f.pending.last())
        f.finish()
        assertEquals(home.toString(), f.delivered.single().path)
        assertEquals("create", f.delivered.single().kind)
        assertFalse(f.pending.last())
        f.loop.close()
    }

}
