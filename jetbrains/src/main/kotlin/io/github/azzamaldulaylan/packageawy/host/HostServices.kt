package io.github.azzamaldulaylan.packageawy.host

import com.google.gson.JsonElement
import io.github.azzamaldulaylan.packageawy.files.ExactWatch
import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import io.github.azzamaldulaylan.packageawy.files.FileWatchRegistration
import io.github.azzamaldulaylan.packageawy.rpc.CancelSignal
import java.util.concurrent.CompletableFuture

enum class Severity { INFO, WARNING, ERROR }

data class QuickPickEntry(val label: String, val description: String?, val detail: String?)

data class QuickPickSettings(
    val title: String,
    val placeholder: String,
    val matchOnDescription: Boolean,
    val matchOnDetail: Boolean,
)

data class ProcessStart(
    val executable: String,
    val args: List<String>,
    val cwd: String,
    val title: String,
    val scope: String,
)

/** Optional console cleanup after the engine has recorded a successful exit. */
interface SuccessfulProcess : AutoCloseable {
    fun reveal(): CompletableFuture<Boolean> = CompletableFuture.completedFuture(false)
    fun closeAfterSuccess()
    /** Notifies when console ownership is lost, including disposal or replacement. */
    fun onConsoleDisposed(listener: () -> Unit): AutoCloseable = AutoCloseable {}
}

/** The IDE side of every client handler. The plugin implements it on the IntelliJ Platform. Tests use fakes. */
interface HostServices {
    fun retryObservation() {}
    fun releaseObservation(generation: Long): java.util.concurrent.CompletableFuture<Boolean> =
        java.util.concurrent.CompletableFuture.completedFuture(false)
    fun showMessage(severity: Severity, message: String)

    /** Completes with the chosen action, or null when dismissed. */
    fun showModal(message: String, detail: String, actions: List<String>): CompletableFuture<String?>

    /** Completes with the chosen index, or null when dismissed or cancelled. */
    fun showQuickPick(items: List<QuickPickEntry>, settings: QuickPickSettings, cancel: CancelSignal, onOpened: () -> Unit): CompletableFuture<Int?>

    /** The stop handle serves explicit termination. Sidecar teardown releases ownership without stopping an ongoing install. */
    fun startProcess(request: ProcessStart, onExit: (exitCode: Int?) -> Unit): AutoCloseable

    /** One-based line and column. */
    fun openFile(path: String, line: Int?, column: Int?)
    fun openExternal(url: String)
    fun openSettings(key: String)

    /** Stores [names] as the project's verification scripts. Throws when the project is not trusted. */
    fun rememberVerificationScripts(names: List<String>)

    fun startProgress(id: String, title: String, onCancel: () -> Unit)
    fun reportProgress(id: String, message: String?, increment: Double?)
    fun endProgress(id: String)

    fun postToWebview(message: JsonElement)
    fun revealWebview()

    fun watchFiles(
        baseDir: String, glob: String, exact: ExactWatch?, onChange: (FileWatchEvent) -> Unit,
    ): FileWatchRegistration

    /** Null when HEAD cannot be observed for the project. */
    fun watchGitHead(projectPath: String, onChange: () -> Unit): AutoCloseable?
}
