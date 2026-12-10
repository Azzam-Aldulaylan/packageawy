package io.github.azzamaldulaylan.packageawy.ide

import io.github.azzamaldulaylan.packageawy.files.FileWatchRegistration
import java.nio.file.Path
import java.util.concurrent.CancellationException

/** Refresh may perform IO; only validation and child loading belong in the read action. */
internal fun <T : Any> prepareWatchDirectories(
    registration: FileWatchRegistration,
    directories: List<Path>,
    refresh: (Path) -> T,
    read: (() -> Unit) -> Unit,
    valid: (T) -> Boolean,
    load: (T) -> Unit,
) {
    fun checkOpen() {
        if (registration.isClosed) throw CancellationException("Watch disposed during preparation")
    }
    for (directory in directories) {
        checkOpen()
        val folder = refresh(directory)
        read {
            checkOpen()
            check(valid(folder)) { "Watch parent invalidated during preparation" }
            load(folder)
        }
    }
    // Readiness callbacks can dispose the registration and must run outside the read action.
    checkOpen()
    registration.installed()
}
