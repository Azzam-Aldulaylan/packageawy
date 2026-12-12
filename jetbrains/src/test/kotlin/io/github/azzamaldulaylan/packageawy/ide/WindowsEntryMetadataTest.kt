package io.github.azzamaldulaylan.packageawy.ide

import com.sun.jna.Pointer
import com.sun.jna.WString
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Path

class WindowsEntryMetadataTest {
    private class Handle : WindowsAttributeHandle {
        var closed = false
        var change = 123456789012345L
        var fail = false
        val calls = mutableListOf<Pair<Int, Int>>()
        override fun read(kind: Int, size: Int): ByteArray {
            calls.add(kind to size)
            if (fail) error("Metadata unavailable")
            val buffer = ByteBuffer.allocate(size).order(ByteOrder.LITTLE_ENDIAN)
            if (kind == 0) { buffer.putLong(0, 999L); buffer.putLong(24, change) }
            else { buffer.putLong(0, 42L); buffer.putLong(8, Long.MIN_VALUE); buffer.putLong(16, -1L) }
            return buffer.array()
        }
        override fun close() { closed = true }
    }

    @Test
    fun `maps change time and full volume plus file identity without substituting creation time`() {
        val handle = Handle()
        val mapped = readWindowsMetadata(Path.of("entry")) { handle }
        assertEquals(handle.change, mapped.changeTime)
        assertEquals(listOf(42L, Long.MIN_VALUE, -1L), mapped.identity)
        assertEquals(listOf(0 to 40, 18 to 24), handle.calls)
        assertTrue(handle.closed)
    }

    @Test
    fun `missing change time and native errors close the handle and remain unsupported`() {
        for (handle in listOf(Handle().apply { change = 0 }, Handle().apply { fail = true })) {
            assertThrows(Exception::class.java) { readWindowsMetadata(Path.of("entry")) { handle } }
            assertTrue(handle.closed)
        }
    }

    @Test
    fun `certain Windows metadata makes quiet probes quiet and detects change time or identity changes`() {
        val path = Path.of("entry").toAbsolutePath()
        var metadata = readWindowsMetadata(path) { Handle() }
        val probe = ExactEntryProbe { EntrySignature(true, "file", 5, 1L, metadata.changeTime, metadata.identity) }
        var previous = probe.sample(setOf(path), emptyMap(), true).signatures
        repeat(3) { assertTrue(probe.sample(setOf(path), previous, false).parents.isEmpty()) }
        metadata = metadata.copy(changeTime = metadata.changeTime + 1)
        val changed = probe.sample(setOf(path), previous, false)
        assertEquals("change", changed.events().single().kind)
        previous = changed.signatures
        metadata = metadata.copy(identity = listOf(42L, 2L, -1L))
        assertEquals("create", probe.sample(setOf(path), previous, false).events().single().kind)
    }
    private class Api : WindowsMetadataApi {
        var handle: Pointer? = Pointer(42)
        var opened = 0
        var reads = 0
        var closed = 0
        var missingExport = false
        override fun CreateFileW(path: WString, access: Int, share: Int, security: Pointer?,
            disposition: Int, flags: Int, template: Pointer?): Pointer? {
            opened++
            assertEquals(0x80, access)
            assertEquals(7, share)
            assertEquals(3, disposition)
            assertEquals(0x02200000, flags)
            assertNull(security)
            assertNull(template)
            return handle
        }
        override fun GetFileInformationByHandleEx(handle: Pointer, kind: Int, data: Pointer, size: Int): Boolean {
            reads++
            if (missingExport) throw UnsatisfiedLinkError("Missing metadata export")
            data.clear(size.toLong())
            if (kind == 0) data.setLong(24, 5L)
            else { data.setLong(0, 1L); data.setLong(8, 2L); data.setLong(16, 3L) }
            return true
        }
        override fun CloseHandle(handle: Pointer): Boolean { closed++; return true }
    }

    @Test
    fun `invalid native handles are never read or closed`() {
        for (invalid in listOf(null, Pointer(-1L))) {
            val api = Api().apply { handle = invalid }
            assertNull(WindowsMetadataBoundary("Windows 11") { api }.read(Path.of("entry")))
            assertEquals(1, api.opened)
            assertEquals(0, api.reads)
            assertEquals(0, api.closed)
        }
    }

    @Test
    fun `missing native exports remain unsupported and an opened handle is closed`() {
        val api = Api().apply { missingExport = true }
        assertNull(WindowsMetadataBoundary("Windows 11") { api }.read(Path.of("entry")))
        assertEquals(1, api.closed)
        val missingLibrary = WindowsMetadataBoundary("Windows 11") { throw UnsatisfiedLinkError("Missing library") }
        assertNull(missingLibrary.read(Path.of("entry")))
    }

    @Test
    fun `native loading is lazy and gated to Windows without touching macOS or Linux`() {
        for (platform in listOf("Mac OS X", "Linux", "Windows 11")) {
            var loads = 0
            val api = Api()
            val boundary = WindowsMetadataBoundary(platform) { loads++; api }
            assertEquals(0, loads)
            repeat(2) {
                val metadata = boundary.read(Path.of("entry"))
                if (platform == "Windows 11") {
                    assertEquals(WindowsEntryMetadata(5L, listOf(1L, 2L, 3L)), metadata)
                    assertEquals(1, loads)
                } else { assertNull(metadata); assertEquals(0, loads); assertEquals(0, api.opened) }
            }
        }
    }

}
