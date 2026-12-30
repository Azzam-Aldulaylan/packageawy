package io.github.azzamaldulaylan.packageawy.ide

import io.github.azzamaldulaylan.packageawy.testPath
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.nio.file.AccessDeniedException
import java.nio.file.Path

class ExactEntryProbeTest {
    private val baselines = mutableMapOf<ExactEntryProbe, Map<Path, EntrySignature>>()
    private fun parents(probe: ExactEntryProbe, entries: Set<Path>, catchUp: Boolean): Set<Path> {
        val observation = probe.sample(entries, baselines[probe].orEmpty(), catchUp)
        baselines[probe] = observation.signatures
        return observation.parents
    }

    @Test
    fun `permission and unsupported attribute errors conservatively refresh only their parent`() {
        val blocked = Path.of(testPath("/home/user/.npmrc"))
        val readable = Path.of(testPath("/work/package.json"))
        for (error in listOf(AccessDeniedException(blocked.toString()), UnsupportedOperationException("ctime"))) {
            val probe = ExactEntryProbe { path ->
                if (path == blocked) throw error
                EntrySignature(true, "file", 1, 2L, 3L, "identity")
            }
            assertEquals(setOf(blocked.parent, readable.parent), parents(probe, setOf(blocked, readable), true))
            repeat(3) { assertEquals(setOf(blocked.parent), parents(probe, setOf(blocked, readable), false)) }
        }
    }

    @Test
    fun `missing segments becoming present move the refresh to the affected entry parents`() {
        val segment = Path.of(testPath("/work/missing"))
        val file = segment.resolve(".npmrc")
        val signatures = mutableMapOf<Path, EntrySignature>()
        val probe = ExactEntryProbe { signatures[it] ?: EntrySignature(false) }
        parents(probe, setOf(segment, file), true)
        assertTrue(parents(probe, setOf(segment, file), false).isEmpty())
        signatures[segment] = EntrySignature(true, "directory", 1, 2L, 3L, "directory")
        assertEquals(setOf(segment.parent), parents(probe, setOf(segment, file), false))
        signatures[file] = EntrySignature(true, "file", 1, 2L, 3L, "file")
        assertEquals(setOf(segment), parents(probe, setOf(segment, file), false))
    }

    @Test
    fun `cyclic symlinks are bounded and uncertain`() {
        val a = Path.of(testPath("/links/a"))
        val b = Path.of(testPath("/links/b"))
        val probe = ExactEntryProbe { path -> EntrySignature(true, "symlink", 1, 2L, 3L, "link", if (path == a) b else a) }
        assertEquals(setOf(a.parent), parents(probe, setOf(a), true))
        assertEquals(setOf(a.parent), parents(probe, setOf(a), false))
    }
    @Test
    fun `immutable previous signatures classify replacements and removals without advancing them`() {
        val path = Path.of(testPath("/work/.npmrc"))
        val initial = EntrySignature(true, "file", 4, 1L, 2L, "id")
        var signature = initial
        val probe = ExactEntryProbe { signature }
        var previous = probe.sample(setOf(path), emptyMap(), true).signatures
        for ((next, kind) in listOf(initial.copy(ctime = 3L) to "change", EntrySignature(false) to "delete",
            initial to "create", initial.copy(identity = "new") to "create")) {
            signature = next
            val observation = probe.sample(setOf(path), previous, false)
            assertEquals(kind, observation.events().single().kind)
            assertEquals(observation.events(), probe.sample(setOf(path), previous, false).events())
            previous = observation.signatures
            assertTrue(probe.sample(setOf(path), previous, false).events().isEmpty())
        }
    }

    @Test
    fun `parent metadata churn skips refresh and uncached parents deliver conservatively`() {
        val parent = Path.of(testPath("/work"))
        val file = parent.resolve(".npmrc")
        val stats = mutableMapOf(parent to EntrySignature(true, "directory", 1, 1L, 1L, "dir"),
            file to EntrySignature(true, "file", 1, 1L, 1L, "file"))
        val probe = ExactEntryProbe { stats.getValue(it) }
        val previous = probe.sample(stats.keys, emptyMap(), true).signatures
        stats[parent] = stats.getValue(parent).copy(ctime = 2L)
        val observation = probe.sample(stats.keys, previous, false)
        assertTrue(observation.parents.isEmpty())
        assertTrue(observation.events().isEmpty())
        assertEquals(file.toString(), observation.events(setOf(parent)).single().path)
    }

    @Test
    fun `symlink target events retain the watched lexical provenance and structural kind`() {
        val link = Path.of(testPath("/work/link"))
        val target = Path.of(testPath("/outside/target"))
        var targetSignature = EntrySignature(true, "file", 4, 1L, 2L, "file")
        val probe = ExactEntryProbe { if (it == link) EntrySignature(true, "symlink", 6, 1L, 2L, "link", target)
            else targetSignature }
        var previous = probe.sample(setOf(link), emptyMap(), true).signatures
        targetSignature = targetSignature.copy(ctime = 3L)
        var observation = probe.sample(setOf(link), previous, false)
        assertEquals(link.toString(), observation.events().single().path)
        assertEquals("change", observation.events().single().kind)
        previous = observation.signatures
        targetSignature = EntrySignature(false)
        observation = probe.sample(setOf(link), previous, false)
        assertEquals(link.toString(), observation.events().single().path)
        assertEquals("delete", observation.events().single().kind)
    }

    @Test
    fun `simultaneous link and target changes coalesce each watched identity with structural provenance`() {
        val link = Path.of(testPath("/work/link"))
        val old = Path.of(testPath("/outside/old"))
        val target = Path.of(testPath("/outside/target"))
        val file = EntrySignature(true, "file", 4, 1L, 2L, "file")
        val signatures = mutableMapOf(link to file.copy(type = "symlink", target = old), old to file, target to file)
        val probe = ExactEntryProbe { signatures.getValue(it) }
        val previous = probe.sample(setOf(link, target), emptyMap(), true).signatures
        signatures[link] = signatures.getValue(link).copy(target = target)
        signatures[target] = file.copy(ctime = 3L)
        val events = probe.sample(setOf(link, target), previous, false).events()
        assertEquals(2, events.size)
        assertEquals("create", events.single { it.path == link.toString() }.kind)
        assertEquals("change", events.single { it.path == target.toString() }.kind)
    }

    @Test
    fun `unchanged unsupported metadata refreshes without inventing signature changes`() {
        val path = Path.of(testPath("/work/config"))
        val probe = ExactEntryProbe { EntrySignature(true, "file", 4, 1L, uncertain = true) }
        val initial = probe.sample(setOf(path), emptyMap(), true)
        assertTrue(initial.events().isEmpty())
        val previous = initial.signatures
        val next = probe.sample(setOf(path), previous, false)
        assertEquals(setOf(path.parent), next.parents)
        assertTrue(next.events().isEmpty())
        assertEquals("create", next.events(setOf(path.parent)).single().kind)
    }

}
