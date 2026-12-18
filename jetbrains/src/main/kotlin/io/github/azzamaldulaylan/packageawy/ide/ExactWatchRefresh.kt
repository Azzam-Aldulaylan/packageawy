package io.github.azzamaldulaylan.packageawy.ide

import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import java.nio.file.Path
import java.util.concurrent.RejectedExecutionException

/** Cancellation requests do not prove that the underlying VFS work has stopped. */
internal interface RefreshPass : AutoCloseable {
    val stopped: Boolean
    val uncertainParents: Set<Path> get() = emptySet()
}

/** The observation executor owns identities, revisions, holds, receipts and settlement. */
internal class ExactWatchRefresh(
    schedule: (Long, () -> Unit) -> AutoCloseable,
    deadline: (Long, () -> Unit) -> AutoCloseable,
    private val refresh: (Set<Path>, Set<Path>, (Boolean) -> Unit) -> RefreshPass,
    private val pending: (Boolean, Long) -> Unit,
    private val probe: ExactEntryProbe = ExactEntryProbe(),
    private val now: () -> Long = { System.nanoTime() / 1_000_000 },
    deliver: (List<FileWatchEvent>, (Boolean) -> Unit) -> Unit = { _, done -> done(true) },
    private val terminal: (Long) -> Unit = {},
    private val work: (() -> ProbeObservation, (ProbeObservation?) -> Unit) -> RefreshPass,
    recipients: (FileWatchEvent) -> Set<Any> = { setOf(Unit) },
    deliverTo: (Map<Any, List<FileWatchEvent>>, (Boolean) -> Unit) -> Unit = { targets, done ->
        deliver(targets.values.flatten().distinct(), done)
    },
) : AutoCloseable {
    private val identities = mutableMapOf<Any, Pair<Set<Path>, Long>>()
    private var baseline = emptyMap<Path, EntrySignature>()
    private var visible: Boolean? = null
    private var closed = false
    private var catchUp = false
    private var held = false
    private var revision = 0L
    private var generation = 0L
    private var passRevision = 0L
    private var running: Any? = null
    private var cancellation: RefreshPass? = null
    private var abandoned: RefreshPass? = null
    private var observation: ProbeObservation? = null
    private var probeUnavailable = false
    private var undelivered = emptyList<FileWatchEvent>()
    private var started = 0L
    private var timedOut = false
    private var delivering = false
    private var failures = 0
    private var failed = false
    private var nativeDeliveries = 0
    private var nativeStarted = 0L
    private var nativeEpoch = 0L
    private val delivery = ExactEventDelivery(work, { revision to entries() }, probe, deliverTo, now, ::failTerminal, deadline, recipients)
    private val timer = schedule(INTERVAL_MS, ::tick)

    fun unseeded(paths: Set<Path>): Set<Path> = paths - baseline.keys

    fun publish(owner: Any, paths: Set<Path>, version: Long = 0, seed: Map<Path, EntrySignature> = emptyMap()) {
        if (closed) return
        // Retain older signatures so readiness for another watch cannot hide a pending change.
        baseline = seed + baseline
        identities[owner] = paths.toSet() to version
        changed()
    }

    fun retire(owner: Any) { if (!closed && identities.remove(owner) != null) changed() }

    private fun entries() = identities.values.flatMap { it.first }.toSet()

    private fun hold() {
        if (!held) generation++
        held = true
        pending(true, generation)
    }

    private fun changed() {
        revision++
        delivery.revisionChanged()
        catchUp = true
        failures = 0
        failed = false
        if (held) generation++
        hold()
    }

    /** Only Kotlin releases the hold. The host supplies evidence for this exact terminal generation. */
    fun releaseValidated(expectedGeneration: Long): Boolean {
        if (closed || !failed || generation != expectedGeneration) return false
        if (!held) return true
        // Invalidate unfinished work so a late failure cannot reinstate the released generation.
        revision++
        delivery.revisionChanged()
        nativeEpoch++
        nativeDeliveries = 0
        running = null
        cancellation?.let {
            abandoned = it
            try { it.close() } catch (_: Exception) { /* Cancellation does not settle ownership. */ }
        }
        cancellation = null
        held = false
        pending(false, generation)
        return true
    }

    fun retry() { if (!closed) { changed(); tick() } }

    fun visibility(showing: Boolean) {
        if (closed || visible == showing) return
        visible = showing
        changed()
        if (showing) tick()
    }

    fun observed(events: List<FileWatchEvent>) {
        if (closed || events.isEmpty()) return
        if (!held || failed) {
            failures = 0
            failed = false
            if (held) generation++
            hold()
        }
        catchUp = true
        if (nativeDeliveries++ == 0) nativeStarted = now()
        val epoch = nativeEpoch
        delivery.observed(events) { success ->
            if (epoch != nativeEpoch) return@observed
            nativeDeliveries--
            if (!success) failTerminal() else release()
        }
    }

    private fun release() {
        if (held && nativeDeliveries == 0 && !catchUp && visible == true && !failed) {
            held = false
            pending(false, generation)
        }
    }

    private fun tick() {
        if (closed) return
        delivery.tick()
        if (nativeDeliveries > 0 && now() - nativeStarted >= TIMEOUT_MS) failTerminal()
        if (running != null) {
            if (now() - started >= TIMEOUT_MS && !timedOut) {
                timedOut = true
                hold()
                try { cancellation?.close() } catch (_: Exception) { /* Cancellation does not settle ownership. */ }
            }
            if (timedOut && (cancellation?.stopped == true || delivering)) settle(false)
            else if (timedOut && now() - started >= TIMEOUT_MS + TERMINATION_MS) {
                abandoned = cancellation
                running = null
                cancellation = null
                failTerminal()
            }
            return
        }
        if (visible != true || failed) return
        if (abandoned?.stopped == false) { failTerminal(); return }
        abandoned = null
        val owner = Any()
        running = owner
        passRevision = revision
        started = now()
        timedOut = false
        delivering = false
        observation = null
        probeUnavailable = false
        val paths = entries()
        val previous = baseline
        val catchingUp = catchUp
        try {
            val handle = work({ probe.sample(paths, previous, catchingUp) }) { next ->
                if (!closed && running === owner) {
                    cancellation = null
                    if (passRevision != revision) { running = null; tick() }
                    else if (next == null || timedOut) settle(false)
                    else probed(next, owner)
                }
            }
            if (running === owner && observation == null) cancellation = handle
        } catch (_: RejectedExecutionException) {
            // Capacity remains occupied by abandoned calls. Refresh conservatively without sampling.
            probeUnavailable = true
            val conservative = ExactEntryProbe { (previous[it] ?: EntrySignature(false)).copy(uncertain = true) }
            probed(conservative.sample(paths, previous, true), owner)
        } catch (_: Exception) { settle(false) }
    }

    private fun probed(next: ProbeObservation, owner: Any) {
        observation = next
        if (next.parents.isEmpty()) { settle(true); return }
        if (!catchUp) hold()
        undelivered = coalesceExactEvents(undelivered + next.events())
        try {
            val handle = refresh(next.parents, next.signatures.keys) { success ->
                if (!closed && running === owner) finishNative(success, owner)
            }
            if (running === owner) cancellation = handle else handle.close()
        } catch (_: Exception) { settle(false) }
    }

    private fun finishNative(success: Boolean, owner: Any) {
        if (!success || timedOut) { settle(false); return }
        if (passRevision != revision) { running = null; cancellation = null; tick(); return }
        val next = checkNotNull(observation)
        val uncertainParents = cancellation?.uncertainParents.orEmpty() + if (probeUnavailable) next.parents else emptySet()
        undelivered = coalesceExactEvents(undelivered + next.events(uncertainParents))
        delivering = true
        delivery.fallback(undelivered, next) { delivered ->
            if (!closed && running === owner) settle(delivered && !probeUnavailable)
        }
    }

    private fun settle(success: Boolean) {
        running = null
        cancellation = null
        if (!success || timedOut) {
            failures++
            catchUp = true
            hold()
            if (failures >= MAX_FAILURES) failTerminal()
        } else {
            failures = 0
            if (passRevision == revision) {
                baseline = checkNotNull(observation).signatures
                undelivered = emptyList()
                if (visible == true && !failed) {
                    catchUp = false
                    release()
                }
            } else if (visible == true) tick()
        }
    }

    private fun failTerminal() {
        if (failed) return
        failed = true
        catchUp = true
        hold()
        terminal(generation)
    }

    override fun close() {
        if (closed) return
        closed = true
        timer.close()
        delivery.close()
        try { cancellation?.close() } catch (_: Exception) { /* Cancellation does not settle ownership. */ }
        cancellation = null
        running = null
        identities.clear()
    }

    companion object {
        const val INTERVAL_MS = 1_000L
        const val TIMEOUT_MS = 5_000L
        const val TERMINATION_MS = 5_000L
        const val MAX_FAILURES = 3
    }
}
