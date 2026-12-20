package io.github.azzamaldulaylan.packageawy.ide

import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import java.nio.file.Path

/** All methods and callbacks run on the observation executor, including transport acknowledgement. */
internal class ExactEventDelivery(
    private val sample: (() -> ProbeObservation, (ProbeObservation?) -> Unit) -> RefreshPass,
    private val snapshot: () -> Pair<Long, Set<Path>>,
    private val probe: ExactEntryProbe,
    private val deliver: (Map<Any, List<FileWatchEvent>>, (Boolean) -> Unit) -> Unit,
    private val now: () -> Long,
    private val failed: () -> Unit,
    private val deadline: (Long, () -> Unit) -> AutoCloseable,
    private val recipients: (FileWatchEvent) -> Set<Any> = { setOf(Unit) },
) : AutoCloseable {
    private data class Receipt(val signature: Map<Path, EntrySignature>)
    private class Delivery(val events: List<FileWatchEvent>, val observation: ProbeObservation?, val revision: Long,
        val sequence: Long, val done: (Boolean) -> Unit, var acknowledged: Boolean? = true, val created: Long = 0L) {
        var receipt: ProbeObservation? = null
        var sampling: Any? = null
        var sampleHandle: RefreshPass? = null
        var deadline: AutoCloseable? = null
        var targets = emptyMap<Any, List<FileWatchEvent>>()
    }
    private val ledger = mutableMapOf<Pair<Any, Path>, Receipt>()
    private var receiptRevision = snapshot().first
    private val queue = ArrayDeque<Delivery>()
    private var active: Any? = null
    private var current: Delivery? = null
    private var started = 0L
    private var closed = false
    private var nativeSequence = 0L

    fun observed(events: List<FileWatchEvent>, done: (Boolean) -> Unit = {}) {
        if (closed || events.isEmpty()) return
        val revision = snapshot().first
        val sequence = ++nativeSequence
        // The caller fences immediately. Sample before dispatch so the triggered reread
        // covers the receipt, but never wait for an older sample or acknowledgement.
        ledger.clear()
        val receipt = Delivery(events, null, revision, sequence, done, acknowledged = null, created = now())
        // Reserve receipt order before transport acknowledgement can race a refresh completion.
        if (!enqueue(receipt, start = false)) { deliverNative(receipt); return }
        val token = Any()
        receipt.sampling = token
        receipt.deadline = deadline(RECEIPT_LIMIT_MS) {
            if (!closed && receipt.sampling === token) {
                receipt.sampling = null
                receipt.deadline = null
                try { receipt.sampleHandle?.close() } catch (_: Exception) { /* Receipt evidence is optional. */ }
                receipt.sampleHandle = null
                deliverNative(receipt)
            }
        }
        val entries = snapshot().second
        try {
            val pass = sample({ probe.sample(entries, emptyMap(), false) }) { observation ->
                if (closed || receipt.sampling !== token) return@sample
                receipt.sampling = null
                receipt.deadline?.close()
                receipt.deadline = null
                receipt.sampleHandle = null
                if (now() - receipt.created < RECEIPT_LIMIT_MS && snapshot().first == revision && sequence == nativeSequence)
                    receipt.receipt = observation
                deliverNative(receipt)
            }
            if (receipt.sampling === token) receipt.sampleHandle = pass
        } catch (_: Exception) {
            if (receipt.sampling === token) {
                receipt.sampling = null
                receipt.deadline?.close()
                receipt.deadline = null
                deliverNative(receipt)
            }
        }
    }

    private fun deliverNative(receipt: Delivery) {
        try {
            receipt.targets = targets(receipt.events)
            deliver(receipt.targets) { success ->
                if (closed || receipt.acknowledged != null) return@deliver
                receipt.acknowledged = success
                receipt.done(success)
                drain()
            }
        } catch (_: Exception) {
            if (receipt.acknowledged == null) { receipt.acknowledged = false; receipt.done(false) }
            drain()
        }
    }

    fun fallback(events: List<FileWatchEvent>, observation: ProbeObservation, done: (Boolean) -> Unit) =
        enqueue(Delivery(events, observation, snapshot().first, nativeSequence, done))

    fun revisionChanged() {
        receiptRevision = snapshot().first
        ledger.clear()
    }

    private fun enqueue(delivery: Delivery, start: Boolean = true): Boolean {
        if (closed) return false
        // Overflow remains a conservative invalidation, with no unbounded native sampling queue.
        if (queue.size >= 256) {
            ledger.clear()
            if (delivery.observation != null) {
                failed()
                deliver(targets(delivery.events)) { delivery.done(false) }
            }
            return false
        }
        queue.add(delivery)
        if (start) drain()
        return true
    }

    private fun drain() {
        if (closed || active != null || queue.isEmpty()) return
        if (queue.first().acknowledged == null) return
        val delivery = queue.removeFirst()
        if (delivery.acknowledged == false || delivery.revision != snapshot().first ||
            delivery.observation == null && delivery.sequence != nativeSequence) {
            if (delivery.observation != null) delivery.done(true)
            drain()
            return
        }
        current = delivery
        val token = Any()
        active = token
        started = now()
        send(delivery, delivery.observation ?: delivery.receipt, token)
    }

    private fun signature(observation: ProbeObservation, path: Path): Map<Path, EntrySignature> =
        observation.signatures.filterKeys { path in observation.origins[it].orEmpty() }

    // Each recipient's invalidation covers its sampled signature regardless of event kind.
    // VFS can report a content change where file identity makes the probe infer a create.
    private fun equivalent(receipt: Receipt?, signature: Map<Path, EntrySignature>): Boolean =
        receipt != null && signature.isNotEmpty() && signature.values.none { it.uncertain } &&
            receipt.signature == signature

    private fun targets(events: List<FileWatchEvent>): Map<Any, List<FileWatchEvent>> {
        val targets = linkedMapOf<Any, MutableList<FileWatchEvent>>()
        for (event in events) for (recipient in recipients(event)) {
            targets.getOrPut(recipient) { mutableListOf() }.add(event)
        }
        return targets
    }

    private fun send(delivery: Delivery, observation: ProbeObservation?, token: Any) {
        val isNative = delivery.observation == null
        val revision = snapshot().first
        val sequence = nativeSequence
        if (receiptRevision != revision) revisionChanged()
        val receipts = mutableMapOf<Pair<Any, Path>, Receipt>()
        val targets = if (isNative) delivery.targets else targets(delivery.events)
        val events = targets.mapValues { (recipient, changes) ->
            changes.filter { event ->
                val eventPaths = event.paths.map { Path.of(it).normalize() }.toSet()
                val paths = observation?.origins?.filterKeys { it in eventPaths }
                    ?.values?.flatten()?.toSet().orEmpty()
                val suppressed = !isNative && paths.isNotEmpty() && paths.all { path ->
                    equivalent(ledger[recipient to path], signature(checkNotNull(observation), path))
                }
                if (!suppressed) {
                    for (path in paths) receipts[recipient to path] = Receipt(signature(checkNotNull(observation), path))
                }
                !suppressed
            }
        }.filterValues { it.isNotEmpty() }
        val completed: (Boolean) -> Unit = completed@{ success ->
            if (closed || active !== token) return@completed
            if (success && snapshot().first == revision && sequence == nativeSequence) {
                // Every acknowledged signature supersedes the entry's earlier receipt.
                // Native delivery always invalidates receipts for earlier saves.
                if (observation == null) ledger.clear()
                ledger.putAll(receipts)
                val entries = snapshot().second
                ledger.keys.removeAll { it.second !in entries }
            }
            active = null
            current = null
            if (!isNative) delivery.done(success)
            drain()
        }
        try {
            // Native signatures were sampled before delivery, never after it.
            if (isNative) completed(true) else deliver(events, completed)
        } catch (_: Exception) {
            if (active === token) { active = null; if (!isNative) delivery.done(false); if (delivery.revision == snapshot().first) failed(); drain() }
        }
    }

    fun tick() {
        if (active == null) {
            val waiting = queue.firstOrNull()
            if (waiting != null && waiting.acknowledged == null && now() - waiting.created >= ExactWatchRefresh.TIMEOUT_MS) {
                queue.removeFirst()
                drain()
            }
            return
        }
        if (now() - started < ExactWatchRefresh.TIMEOUT_MS) return
        // Cancellation is only a request. Invalidate the token before accepting any late completion.
        active = null
        val waiting = current
        current = null
        ledger.clear()
        if (waiting?.observation != null) waiting.done(false)
        // A receipt timeout only loses coalescing evidence. Never resend a native event.
        if (waiting?.observation != null && waiting.revision == snapshot().first) failed()
        drain()
    }

    override fun close() {
        closed = true
        current = null
        active = null
        for (waiting in queue) {
            waiting.sampling = null
            waiting.deadline?.close()
            waiting.deadline = null
            try { waiting.sampleHandle?.close() } catch (_: Exception) { /* Receipt evidence is optional. */ }
        }
        queue.clear()
        ledger.clear()
    }

    companion object {
        // Each native sample has a cancellable deadline on the observation executor.
        const val RECEIPT_LIMIT_MS = 200L
    }
}
