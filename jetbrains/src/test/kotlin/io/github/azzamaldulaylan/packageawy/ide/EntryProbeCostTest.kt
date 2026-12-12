package io.github.azzamaldulaylan.packageawy.ide

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path
import kotlin.system.measureNanoTime

class EntryProbeCostTest {
    @TempDir lateinit var directory: Path

    @Test
    fun `report metadata probe cost for fifteen entries without a timing assertion`() {
        val entries = (1..15).map { Files.writeString(directory.resolve("entry-$it"), "value") }.toSet()
        val probe = ExactEntryProbe()
        val previous = probe.sample(entries, emptyMap(), true).signatures
        var parents = emptySet<Path>()
        val elapsed = measureNanoTime { parents = probe.sample(entries, previous, false).parents }
        println("Metadata probe for 15 entries: ${elapsed / 1_000_000.0} ms on ${System.getProperty("os.name")}")
        if (entries.none { statEntry(it).uncertain }) assertTrue(parents.isEmpty())
    }

    @Test
    fun `native stat distinguishes missing entries directories links and replacement identity`() {
        val file = Files.writeString(directory.resolve("file"), "value")
        val initial = statEntry(file)
        assertTrue(initial.exists)
        assertEquals("file", initial.type)
        assertEquals("directory", statEntry(directory).type)
        assertFalse(statEntry(directory.resolve("missing")).exists)
        val replacement = Files.writeString(directory.resolve("replacement"), "other")
        Files.setLastModifiedTime(replacement, Files.getLastModifiedTime(file))
        Files.move(replacement, file, java.nio.file.StandardCopyOption.REPLACE_EXISTING)
        val replaced = statEntry(file)
        assertEquals(initial.mtime, replaced.mtime)
        assertEquals(initial.size, replaced.size)
        if (initial.identity != null) assertNotEquals(initial.identity, replaced.identity)
        if (directory.fileSystem.supportedFileAttributeViews().contains("unix")) {
            assertNotNull(initial.ctime)
            assertFalse(initial.uncertain)
            val link = Files.createSymbolicLink(directory.resolve("link"), Path.of("file"))
            assertEquals(file, statEntry(link).target)
            assertEquals("symlink", statEntry(link).type)
        } else if (initial.ctime == null) assertTrue(initial.uncertain)
    }
    @Test
    fun `metadata detects a same size edit with the modification timestamp restored`() {
        val file = Files.writeString(directory.resolve("config"), "before")
        val initial = statEntry(file)
        val probe = ExactEntryProbe()
        val previous = probe.sample(setOf(file), emptyMap(), true).signatures
        Files.writeString(file, "edited")
        Files.setLastModifiedTime(file, initial.mtime as java.nio.file.attribute.FileTime)
        val changed = statEntry(file)
        assertEquals(initial.size, changed.size)
        assertEquals(initial.mtime, changed.mtime)
        if (!initial.uncertain && !changed.uncertain) {
            assertNotEquals(initial.ctime, changed.ctime)
            assertEquals("change", probe.sample(setOf(file), previous, false).events().single().kind)
        }
    }

}
