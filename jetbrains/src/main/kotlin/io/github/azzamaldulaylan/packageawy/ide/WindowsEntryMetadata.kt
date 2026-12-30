package io.github.azzamaldulaylan.packageawy.ide

import com.sun.jna.Memory
import com.sun.jna.Native
import com.sun.jna.Pointer
import com.sun.jna.WString
import com.sun.jna.win32.StdCallLibrary
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Path

internal data class WindowsEntryMetadata(val changeTime: Long, val identity: List<Long>)

internal interface WindowsAttributeHandle : AutoCloseable {
    fun read(kind: Int, size: Int): ByteArray
}

/** JBR's basic and DOS views omit change time and file identity. Use metadata-only Win32 handles. */
internal fun readWindowsMetadata(
    path: Path, open: (Path) -> WindowsAttributeHandle,
): WindowsEntryMetadata = open(path).use { handle ->
    fun attributes(kind: Int, size: Int) = ByteBuffer.wrap(handle.read(kind, size)).order(ByteOrder.LITTLE_ENDIAN)
    val basic = attributes(0, 40) // FILE_BASIC_INFO
    val id = attributes(18, 24) // FILE_ID_INFO
    val changeTime = basic.getLong(24)
    require(changeTime != 0L) { "Change time unavailable" }
    WindowsEntryMetadata(changeTime, listOf(id.getLong(0), id.getLong(8), id.getLong(16)))
}

internal interface WindowsMetadataApi : StdCallLibrary {
    fun CreateFileW(path: WString, access: Int, share: Int, security: Pointer?, disposition: Int, flags: Int, template: Pointer?): Pointer?
    fun GetFileInformationByHandleEx(handle: Pointer, kind: Int, data: Pointer, size: Int): Boolean
    fun CloseHandle(handle: Pointer): Boolean
}

internal class WindowsMetadataBoundary(
    private val osName: String = System.getProperty("os.name"),
    load: () -> WindowsMetadataApi = { Native.load("kernel32", WindowsMetadataApi::class.java) },
) {
    private val api by lazy(load)

    fun read(path: Path): WindowsEntryMetadata? {
        if (!osName.startsWith("Windows")) return null
        return runCatching { readWindowsMetadata(path) { openWindowsAttributes(it, api) } }.getOrNull()
    }
}

private val windowsMetadata = WindowsMetadataBoundary()
internal fun windowsEntryMetadata(path: Path) = windowsMetadata.read(path)

internal fun openWindowsAttributes(path: Path, api: WindowsMetadataApi): WindowsAttributeHandle {
    // FILE_READ_ATTRIBUTES, all share modes, OPEN_EXISTING, BACKUP_SEMANTICS and OPEN_REPARSE_POINT.
    val handle = api.CreateFileW(WString(path.toAbsolutePath().toString()), 0x80, 7, null, 3, 0x02200000, null)
    check(handle != null && Pointer.nativeValue(handle) != -1L) { "File attributes unavailable" }
    return object : WindowsAttributeHandle {
        override fun read(kind: Int, size: Int): ByteArray = Memory(size.toLong()).use { buffer ->
            check(api.GetFileInformationByHandleEx(handle, kind, buffer, size)) { "File metadata unavailable" }
            buffer.getByteArray(0, size)
        }
        override fun close() { api.CloseHandle(handle) }
    }
}
