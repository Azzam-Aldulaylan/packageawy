package io.github.azzamaldulaylan.packageawy.ide

import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.FutureTask
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** One running call per project leaves capacity for other projects. Stuck calls retain their slots. */
internal class ObservationScheduler(capacity: Int = 4) {
    internal val lock = ReentrantLock()
    private val pool = Executors.newFixedThreadPool(capacity) { task ->
        Thread(task, "Packageawy observation worker").apply { isDaemon = true }
    }
    private val cancellations = Executors.newSingleThreadExecutor { task ->
        Thread(task, "Packageawy observation cancellation").apply { isDaemon = true }
    }
    private val waiting = linkedSetOf<ObservationWorkers>()
    private var available = capacity

    internal fun ready(session: ObservationWorkers) {
        if (!session.active && session.pending.isNotEmpty()) waiting.add(session)
        dispatch()
    }

    private fun dispatch() {
        while (available > 0 && waiting.isNotEmpty()) {
            val session = waiting.first()
            waiting.remove(session)
            val key = session.pending.keys.first()
            val task = checkNotNull(session.pending.remove(key))
            session.active = true
            available--
            pool.execute {
                try { task.command.run() } finally {
                    lock.withLock {
                        session.active = false
                        session.outstanding--
                        session.returned.signalAll()
                        available++
                        ready(session)
                    }
                }
            }
        }
    }

    internal fun cancel(session: ObservationWorkers, command: Runnable) = lock.withLock {
        session.outstanding++
        cancellations.execute {
            try { command.run() } finally {
                lock.withLock { session.outstanding--; session.returned.signalAll() }
            }
        }
    }

    internal fun retire(session: ObservationWorkers) { waiting.remove(session) }
}

/** Pending samples replace older samples. Refresh and watch preparation each have a bounded pending slot. */
internal class ObservationWorkers(private val scheduler: ObservationScheduler = sharedScheduler) : Executor, AutoCloseable {
    internal class Task(val command: Runnable, val discarded: () -> Unit)
    internal val pending = linkedMapOf<String, Task>()
    internal val returned = scheduler.lock.newCondition()
    internal var outstanding = 0
    internal var active = false
    private var closed = false

    override fun execute(command: Runnable) = submit("refresh", command, null)

    fun seed(command: Runnable) = submit("seed", command, null)

    fun sample(command: Runnable, discarded: () -> Unit) = submit("sample", command, discarded)

    private fun submit(key: String, command: Runnable, discarded: (() -> Unit)?) {
        val previous = scheduler.lock.withLock {
            if (closed) throw RejectedExecutionException("Observation session closed")
            if (key in pending && discarded == null) throw RejectedExecutionException("Observation refresh already pending")
            val old = pending.remove(key)
            if (old == null) outstanding++
            pending[key] = Task(command, discarded ?: {})
            scheduler.ready(this)
            old
        }
        previous?.discarded?.invoke()
    }

    fun cancel(command: Runnable) = scheduler.cancel(this, command)

    override fun close() {
        val discarded = scheduler.lock.withLock {
            closed = true
            val tasks = pending.values.toList()
            outstanding -= tasks.size
            pending.clear()
            scheduler.retire(this)
            returned.signalAll()
            tasks
        }
        discarded.forEach { it.discarded() }
    }

    fun awaitStopped(timeout: Long, unit: TimeUnit): Boolean = scheduler.lock.withLock {
        val deadline = System.nanoTime() + unit.toNanos(timeout)
        while (outstanding > 0) {
            val remaining = deadline - System.nanoTime()
            if (remaining <= 0) return false
            returned.awaitNanos(remaining)
        }
        true
    }

    private companion object {
        val sharedScheduler = ObservationScheduler()
    }
}

internal fun observationWorkers() = ObservationWorkers()

/** Spread periodic subscriptions across the interval without delaying visibility catch-up. */
internal class ObservationPollOffsets {
    private val next = AtomicInteger()
    fun next(interval: Long): Long = Math.floorMod(next.getAndIncrement().toLong() * 137L, interval)
}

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
    if (worker is ObservationWorkers) worker.sample(pass.task) {
        pass.close()
        report { completed(null) }
    } else worker.execute(pass.task)
    return pass
}
