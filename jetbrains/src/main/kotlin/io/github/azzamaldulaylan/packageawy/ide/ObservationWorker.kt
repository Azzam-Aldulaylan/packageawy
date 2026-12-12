package io.github.azzamaldulaylan.packageawy.ide

import java.util.concurrent.Executor
import java.util.concurrent.FutureTask
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** Session handles share one process lifetime pool. Closing a handle never replaces stuck workers. */
internal class ObservationWorkers : Executor, AutoCloseable {
    private val lock = ReentrantLock()
    private val returned = lock.newCondition()
    private var closed = false
    private var outstanding = 0

    override fun execute(command: Runnable) = lock.withLock {
        if (closed) throw RejectedExecutionException("Observation session closed")
        outstanding++
        try {
            pool.execute {
                try { command.run() } finally {
                    lock.withLock { outstanding--; returned.signalAll() }
                }
            }
        } catch (error: RejectedExecutionException) {
            outstanding--
            throw error
        }
    }

    override fun close() { lock.withLock { closed = true } }

    fun awaitStopped(timeout: Long, unit: TimeUnit): Boolean = lock.withLock {
        val deadline = System.nanoTime() + unit.toNanos(timeout)
        while (outstanding > 0) {
            val remaining = deadline - System.nanoTime()
            if (remaining <= 0) return false
            returned.awaitNanos(remaining)
        }
        true
    }

    private companion object {
        // No queued work and no replacement threads for calls that ignore interruption.
        val pool = ThreadPoolExecutor(4, 4, 0, TimeUnit.MILLISECONDS, SynchronousQueue()) { task ->
            Thread(task, "Packageawy observation worker").apply { isDaemon = true }
        }
    }
}

internal fun observationWorkers() = ObservationWorkers()

internal fun runObservationProbe(
    worker: Executor, report: (() -> Unit) -> Unit,
    sample: () -> ProbeObservation, completed: (ProbeObservation?) -> Unit,
): RefreshPass {
    // The callable and cancellation compete for pending. Only the callable can stop running work.
    val pending = 0
    val running = 1
    val stoppedState = 2
    val state = AtomicInteger(pending)
    val pass = object : RefreshPass {
        override val stopped get() = state.get() == stoppedState
        lateinit var task: FutureTask<Unit>
        override fun close() {
            state.compareAndSet(pending, stoppedState)
            task.cancel(true)
        }
    }
    pass.task = FutureTask {
        if (state.compareAndSet(pending, running)) {
            val result = try { sample() } catch (_: Exception) { null }
            finally { state.set(stoppedState) }
            report { completed(result) }
        }
    }
    worker.execute(pass.task)
    return pass
}
