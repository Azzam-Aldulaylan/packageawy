package io.github.azzamaldulaylan.packageawy.ide

import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.attribute.BasicFileAttributes

internal data class EntrySignature(
    val exists: Boolean,
    val type: String? = null,
    val size: Long? = null,
    val mtime: Any? = null,
    val ctime: Any? = null,
    val identity: Any? = null,
    val target: Path? = null,
    val uncertain: Boolean = false,
)

private fun directoryMetadataOnly(before: EntrySignature?, after: EntrySignature): Boolean =
    !after.uncertain && before?.uncertain == false && before.exists && after.exists &&
        before.type == "directory" && after.type == "directory" &&
        before.identity != null && before.identity == after.identity

/** Metadata only. A missing provider field never counts as evidence of no change. */
internal fun statEntry(path: Path): EntrySignature = try {
    val basic = Files.readAttributes(path, BasicFileAttributes::class.java, NOFOLLOW_LINKS)
    val unix = if (path.fileSystem.supportedFileAttributeViews().contains("unix"))
        Files.readAttributes(path, "unix:ctime,ino,dev", NOFOLLOW_LINKS) else emptyMap()
    val windows = if (unix.isEmpty()) windowsEntryMetadata(path) else null
    val changeTime = unix["ctime"] ?: windows?.changeTime
    val identity = if (unix["ino"] != null && unix["dev"] != null) Pair(unix["dev"], unix["ino"])
        else windows?.identity ?: basic.fileKey()
    EntrySignature(true, when {
        basic.isSymbolicLink -> "symlink"
        basic.isDirectory -> "directory"
        basic.isRegularFile -> "file"
        else -> "other"
    }, basic.size(), basic.lastModifiedTime(), changeTime, identity,
        if (basic.isSymbolicLink) path.parent.resolve(Files.readSymbolicLink(path)).normalize() else null,
        changeTime == null || identity == null)
} catch (_: NoSuchFileException) {
    EntrySignature(false)
} catch (_: Exception) {
    EntrySignature(false, uncertain = true)
}

internal data class ProbeObservation(
    val signatures: Map<Path, EntrySignature>,
    val previous: Map<Path, EntrySignature>,
    val origins: Map<Path, Set<Path>>,
    val parents: Set<Path>,
) {
    fun events(uncertainParents: Set<Path> = emptySet()): List<FileWatchEvent> {
        val events = linkedSetOf<FileWatchEvent>()
        for ((path, after) in signatures) {
            val before = previous[path]
            val uncached = path.parent in uncertainParents
            val uncertain = after.uncertain || uncached
            if (!uncached && (before == null || before == after)) continue
            // Directory metadata alone also changes when an unrelated child changes.
            if (!uncertain && directoryMetadataOnly(before, after)) continue
            val kind = when {
                !after.exists && !after.uncertain -> "delete"
                before?.exists == false && !before.uncertain -> "create"
                uncertain || before?.type != after.type || before?.identity != after.identity || before?.target != after.target -> "create"
                else -> "change"
            }
            for (origin in origins[path].orEmpty()) {
                events.add(FileWatchEvent(kind, origin.toString()))
            }
        }
        return coalesceExactEvents(events)
    }
}

/** Keep one exact invalidation per spelling, retaining structural information. */
internal fun coalesceExactEvents(events: Iterable<FileWatchEvent>): List<FileWatchEvent> {
    val coalesced = linkedMapOf<String, FileWatchEvent>()
    for (event in events) {
        val previous = coalesced[event.path]
        if (previous == null || event.structural || !previous.structural) coalesced[event.path] = event
    }
    return coalesced.values.toList()
}

internal class ExactEntryProbe(private val stat: (Path) -> EntrySignature = ::statEntry) {
    /** Immutable input and output keep abandoned workers away from observation ownership. */
    fun sample(entries: Set<Path>, previous: Map<Path, EntrySignature>, catchUp: Boolean): ProbeObservation {
        val current = linkedMapOf<Path, EntrySignature>()
        val origins = mutableMapOf<Path, MutableSet<Path>>()
        fun inspect(path: Path, origin: Path, visiting: Set<Path> = emptySet()) {
            origins.getOrPut(path) { linkedSetOf() }.add(origin)
            if (path in visiting || visiting.size >= 40) {
                current[path] = (current[path] ?: EntrySignature(false)).copy(uncertain = true)
                return
            }
            val signature = current.getOrPut(path) {
                try { stat(path) } catch (_: Exception) { EntrySignature(false, uncertain = true) }
            }
            signature.target?.let { inspect(it, origin, visiting + setOf(path)) }
        }
        entries.forEach { inspect(it, it) }
        val changed = current.filter { (path, signature) ->
            catchUp || signature.uncertain ||
                previous[path] != signature && !directoryMetadataOnly(previous[path], signature)
        }.keys
        val parents = (changed + (previous.keys - current.keys)).mapNotNull { it.parent }.toSet()
        return ProbeObservation(current, previous, origins, parents)
    }

}
