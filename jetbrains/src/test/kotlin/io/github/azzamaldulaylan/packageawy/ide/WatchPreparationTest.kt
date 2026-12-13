package io.github.azzamaldulaylan.packageawy.ide

import io.github.azzamaldulaylan.packageawy.testPath
import io.github.azzamaldulaylan.packageawy.files.FileWatchRegistration
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.nio.file.Path
import java.util.concurrent.CancellationException

class WatchPreparationTest {
    private class Folder(var valid: Boolean = true)

    @Test
    fun `refresh runs outside read action and readiness follows protected child loading`() {
        val registration = FileWatchRegistration()
        var reading = false
        val calls = mutableListOf<String>()
        registration.ready.thenRun {
            assertFalse(reading)
            assertFalse(Thread.holdsLock(registration))
            calls.add("ready")
        }
        val paths = listOf(Path.of(testPath("/work")), Path.of(testPath("/work/app")))
        prepareWatchDirectories(registration, paths,
            refresh = { assertFalse(reading); calls.add("refresh:$it"); Folder() },
            read = { action -> reading = true; try { action() } finally { reading = false } },
            valid = { assertTrue(reading); it.valid },
            load = { assertTrue(reading); assertFalse(registration.ready.isDone); calls.add("load") },
        )
        assertEquals(listOf("refresh:${testPath("/work")}", "load", "refresh:${testPath("/work/app")}", "load", "ready"), calls)
        assertFalse(registration.ready.isCompletedExceptionally)
    }

    @Test
    fun `invalidation between refresh and read action cannot acknowledge readiness`() {
        val registration = FileWatchRegistration()
        val folder = Folder()
        var cleaned = false
        var loaded = false
        registration.attach(AutoCloseable { cleaned = true })
        val error = assertThrows(IllegalStateException::class.java) {
            prepareWatchDirectories(registration, listOf(Path.of(testPath("/work/app"))),
                refresh = { folder },
                read = { action -> folder.valid = false; action() },
                valid = { it.valid }, load = { loaded = true },
            )
        }
        registration.failed(error)
        assertFalse(loaded)
        assertTrue(cleaned)
        assertTrue(registration.ready.isCompletedExceptionally)
    }

    @Test
    fun `disposal while waiting for read action skips child loading and readiness`() {
        val registration = FileWatchRegistration()
        var loaded = false
        assertThrows(CancellationException::class.java) {
            prepareWatchDirectories(registration, listOf(Path.of(testPath("/work/app"))),
                refresh = { Folder() }, read = { action -> registration.close(); action() },
                valid = { it.valid }, load = { loaded = true },
            )
        }
        assertFalse(loaded)
        assertTrue(registration.ready.isCompletedExceptionally)
    }
}
