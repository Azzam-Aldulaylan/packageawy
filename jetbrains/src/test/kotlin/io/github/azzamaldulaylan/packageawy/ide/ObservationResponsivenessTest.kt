package io.github.azzamaldulaylan.packageawy.ide

import io.github.azzamaldulaylan.packageawy.testPath
import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.nio.file.Path
import java.util.concurrent.*
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class ObservationResponsivenessTest {
    private val path = Path.of(testPath("/work/app/package.json"))
    private val initial = EntrySignature(true, "file", 1, 2L, 3L, "file")

    private inner class Fixture : AutoCloseable {
        val owner = Executors.newSingleThreadScheduledExecutor()
        val workers = observationWorkers()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val reported = CountDownLatch(1)
        val nativeEntered = CountDownLatch(1)
        val actionable = CountDownLatch(1)
        var blockEveryRead = false
        val reads = AtomicInteger()
        val now = AtomicLong()
        val delivered = LinkedBlockingQueue<FileWatchEvent>()
        val pending = mutableListOf<Boolean>()
        val terminal = mutableListOf<Long>()
        var refreshes = 0
        val refreshedEntries = mutableListOf<Set<Path>>()
        lateinit var tick: () -> Unit
        val loop = ExactWatchRefresh(
            deadline = { delay, action ->
                val timer = owner.schedule(action, delay, TimeUnit.MILLISECONDS)
                AutoCloseable { timer.cancel(false) }
            },
            schedule = { _, action -> tick = action; AutoCloseable {} },
            refresh = { _, entries, done ->
                refreshes++
                refreshedEntries.add(entries)
                done(true)
                object : RefreshPass { override val stopped = true; override fun close() {} }
            },
            pending = { value, _ -> pending.add(value); if (!value) actionable.countDown() },
            terminal = { terminal.add(it) },
            now = now::get,
            probe = ExactEntryProbe {
                assertFalse(javax.swing.SwingUtilities.isEventDispatchThread())
                val read = reads.incrementAndGet()
                if (read > 1) nativeEntered.countDown()
                if (read == 1 || blockEveryRead) {
                    entered.countDown()
                    // Simulate an OS call that ignores cancellation until the test releases it.
                    while (release.count > 0) {
                        try { release.await() } catch (_: InterruptedException) { /* Still blocked. */ }
                    }
                    initial
                } else initial.copy(ctime = 4L)
            },
            work = { sample, done ->
                runObservationProbe(workers, { action ->
                    try { owner.execute(action) } catch (_: RejectedExecutionException) { /* Owner closed. */ }
                    reported.countDown()
                }, sample, done)
            },
            deliver = { events, done -> delivered.addAll(events); done(true) },
        )
        fun control(action: () -> Unit) { owner.submit(action).get(2, TimeUnit.SECONDS) }
        fun start() {
            control { loop.publish("watch", setOf(path)); loop.visibility(true) }
            assertTrue(entered.await(2, TimeUnit.SECONDS))
        }
        override fun close() {
            control { loop.close() }
            owner.shutdown()
            workers.close()
            assertTrue(owner.awaitTermination(2, TimeUnit.SECONDS))
        }
    }

    @Test
    fun `a stuck metadata call cannot block native delivery watchdog or terminal recovery`() {
        val f = Fixture()
        try {
            f.start()
            f.control { f.loop.observed(listOf(FileWatchEvent("change", path.toString()))) }
            assertEquals(path.toString(), f.delivered.poll(2, TimeUnit.SECONDS)?.path)
            f.control { f.now.set(5_000); f.tick() }
            f.control { assertTrue(f.pending.last()); assertTrue(f.terminal.isEmpty()) }
            f.control { f.now.set(10_000); f.tick() }
            f.control {
                assertEquals(1, f.terminal.size)
                assertTrue(f.pending.all { it })
                assertEquals(0, f.refreshes)
            }
            val reads = f.reads.get()
            f.control { f.loop.retry() }
            assertEquals(reads, f.reads.get(), "A stuck worker cannot create overlapping retries")
            f.release.countDown()
            assertTrue(f.workers.awaitQuiescence())
            f.control {
                assertEquals(0, f.refreshes, "A late probe must not start VFS work")
                assertTrue(f.pending.all { it }, "Only a covering observation or validated reread can release")
            }
            f.control { f.loop.retry() }
            assertTrue(f.actionable.await(2, TimeUnit.SECONDS))
            f.control { assertEquals(1, f.refreshes); assertFalse(f.pending.last()) }
        } finally { f.release.countDown(); f.close() }
    }

    @Test
    fun `teardown finishes while a metadata worker ignores interruption and rejects its late result`() {
        val f = Fixture()
        try {
            f.start()
            f.close()
            assertEquals(1L, f.release.count)
            val updates = f.pending.toList()
            f.release.countDown()
            assertTrue(f.reported.await(2, TimeUnit.SECONDS))
            assertTrue(f.workers.awaitStopped(2, TimeUnit.SECONDS))
            assertEquals(updates, f.pending)
            assertEquals(0, f.refreshes)
        } finally { f.release.countDown(); if (!f.owner.isShutdown) f.close() }
    }

    @Test
    fun `a native notification still dispatches when its metadata sample waits behind a stuck call`() {
        val f = Fixture().apply { blockEveryRead = true }
        try {
            f.start()
            f.control { f.loop.observed(listOf(FileWatchEvent("change", path.toString()))) }
            assertEquals(1L, f.nativeEntered.count, "A project cannot start a second blocked sample")
            f.control { assertTrue(f.pending.all { it }); assertTrue(f.delivered.isEmpty()) }
            f.control { f.now.set(ExactEventDelivery.RECEIPT_LIMIT_MS); f.tick() }
            assertEquals(path.toString(), f.delivered.poll(1, TimeUnit.SECONDS)?.path)
            f.control { f.now.set(5_000); f.tick() }
            assertNull(f.delivered.poll(), "Receipt timeout must not resend native delivery")
            f.control { assertTrue(f.pending.all { it }); assertTrue(f.terminal.isEmpty()) }
            f.close()
            assertEquals(1L, f.release.count)
        } finally { f.release.countDown(); if (!f.owner.isShutdown) f.close() }
    }

    @Test
    fun `replacement rejects an older metadata result before starting VFS work`() {
        val f = Fixture()
        val next = Path.of(testPath("/outside/.npmrc"))
        try {
            f.start()
            f.control { f.loop.publish("watch", setOf(next), 1) }
            f.release.countDown()
            // The first completion schedules a second worker. Waiting for the worker count
            // alone can return in the gap before that covering probe starts.
            assertTrue(f.actionable.await(2, TimeUnit.SECONDS))
            f.control {
                assertEquals(listOf(setOf(next)), f.refreshedEntries)
                assertFalse(f.pending.last())
            }
        } finally { f.release.countDown(); f.close() }
    }

    @Test
    fun `blocked calls retain a fixed shared bound across project sessions`() {
        val scheduler = ObservationScheduler()
        val sessions = List(5) { ObservationWorkers(scheduler) }
        val entered = CountDownLatch(4)
        val release = CountDownLatch(1)
        val extra = CountDownLatch(1)
        try {
            sessions.take(4).forEach { it.execute { entered.countDown(); release.await() } }
            assertTrue(entered.await(2, TimeUnit.SECONDS))
            sessions.last().execute { extra.countDown() }
            assertEquals(1L, extra.count)
            assertFalse(sessions.first().awaitStopped(0, TimeUnit.SECONDS))
            sessions.last().close()
            release.countDown()
            sessions.forEach { assertTrue(it.awaitStopped(2, TimeUnit.SECONDS)) }
            assertEquals(1L, extra.count)
        } finally {
            release.countDown()
            sessions.forEach { it.close(); assertTrue(it.awaitStopped(2, TimeUnit.SECONDS)) }
        }
    }

    private fun ObservationWorkers.awaitQuiescence() = awaitStopped(2, TimeUnit.SECONDS)
}
