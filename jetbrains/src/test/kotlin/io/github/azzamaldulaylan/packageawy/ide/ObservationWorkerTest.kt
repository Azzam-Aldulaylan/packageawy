package io.github.azzamaldulaylan.packageawy.ide

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.concurrent.*
import java.util.concurrent.atomic.AtomicInteger

class ObservationWorkerTest {
    private val observation = ProbeObservation(emptyMap(), emptyMap(), emptyMap(), emptySet())

    @Test
    fun `cancellation before start acknowledges termination and never samples`() {
        lateinit var task: Runnable
        val calls = AtomicInteger()
        val pass = runObservationProbe(Executor { task = it }, { it() },
            { calls.incrementAndGet(); observation }, { fail<Unit>("Cancelled task reported a result") })
        assertFalse(pass.stopped)
        pass.close()
        assertTrue(pass.stopped)
        task.run()
        assertTrue(pass.stopped)
        assertEquals(0, calls.get())
    }

    @Test
    fun `cancellation during a run acknowledges only actual return even before callback delivery`() {
        val workers = observationWorkers()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val reports = LinkedBlockingQueue<() -> Unit>()
        val completed = AtomicInteger()
        try {
            val pass = runObservationProbe(workers, { reports.add(it) }, {
                entered.countDown()
                while (release.count > 0) {
                    try { release.await() } catch (_: InterruptedException) { /* OS call still running. */ }
                }
                observation
            }, { completed.incrementAndGet() })
            assertTrue(entered.await(2, TimeUnit.SECONDS))
            pass.close()
            assertFalse(pass.stopped)
            assertFalse(workers.awaitStopped(0, TimeUnit.SECONDS))
            release.countDown()
            assertTrue(workers.awaitStopped(2, TimeUnit.SECONDS))
            assertTrue(pass.stopped)
            assertEquals(0, completed.get())
            checkNotNull(reports.poll(2, TimeUnit.SECONDS))()
            assertEquals(1, completed.get())
            pass.close()
            assertTrue(pass.stopped)
        } finally { release.countDown(); workers.close(); assertTrue(workers.awaitStopped(2, TimeUnit.SECONDS)) }
    }

    @Test
    fun `cancellation after return preserves termination and reports once`() {
        val reports = AtomicInteger()
        val pass = runObservationProbe(Executor { it.run() }, { it() }, { observation }, { reports.incrementAndGet() })
        assertTrue(pass.stopped)
        pass.close(); pass.close()
        assertTrue(pass.stopped)
        assertEquals(1, reports.get())
    }

    @Test
    fun `a probe cancelled before start allows the refresh owner to retry`() {
        lateinit var task: Runnable
        lateinit var tick: () -> Unit
        var now = 0L
        var defer = true
        var refreshes = 0
        val pending = mutableListOf<Boolean>()
        val loop = ExactWatchRefresh(
            deadline = { _, _ -> error("No native sample in this test") },
            schedule = { _, action -> tick = action; AutoCloseable {} },
            refresh = { _, _, done ->
                refreshes++; done(true)
                object : RefreshPass { override val stopped = true; override fun close() {} }
            }, pending = { value, _ -> pending.add(value) }, now = { now },
            work = { sample, done ->
                runObservationProbe(Executor { if (defer) task = it else it.run() }, { it() }, sample, done)
            },
        )
        try {
            loop.publish("watch", setOf(java.nio.file.Path.of("/work/package.json")))
            loop.visibility(true)
            now = ExactWatchRefresh.TIMEOUT_MS
            tick()
            task.run()
            defer = false
            tick()
            assertEquals(1, refreshes)
            assertFalse(pending.last())
        } finally { loop.close() }
    }
}
