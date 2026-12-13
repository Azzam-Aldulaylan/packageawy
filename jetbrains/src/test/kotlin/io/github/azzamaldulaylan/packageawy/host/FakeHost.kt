package io.github.azzamaldulaylan.packageawy.host

import com.google.gson.JsonElement
import io.github.azzamaldulaylan.packageawy.files.ExactWatch
import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import io.github.azzamaldulaylan.packageawy.files.FileWatchRegistration
import io.github.azzamaldulaylan.packageawy.rpc.CancelSignal
import io.github.azzamaldulaylan.packageawy.rpc.ErrorCodes
import io.github.azzamaldulaylan.packageawy.rpc.ResponseError
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue

/** Records every call. Dialogs answer with the configured values. */
class FakeHost : HostServices {
    val events = LinkedBlockingQueue<String>()
    val messages = LinkedBlockingQueue<Pair<Severity, String>>()
    val webview = CopyOnWriteArrayList<JsonElement>()
    val fileListeners = CopyOnWriteArrayList<(FileWatchEvent) -> Unit>()
    var modalAnswer: String? = null
    var pickAnswer: Int? = null
    var holdQuickPick = false
    var confirmQuickPick = true
    var quickPickOpened: (() -> Unit)? = null
    var failProcessStart = false
    var holdProcess = false
    var immediateProcessExit: Int? = null
    var hasRepository = true
    var trusted = true
    val openWatches = CopyOnWriteArrayList<String>()
    val consoleDisposals = CopyOnWriteArrayList<() -> Unit>()
    val processExits = CopyOnWriteArrayList<(Int?) -> Unit>()

    override fun showMessage(severity: Severity, message: String) {
        messages.add(severity to message)
    }

    override fun showModal(message: String, detail: String, actions: List<String>): CompletableFuture<String?> {
        events.add("modal:$message:${actions.joinToString("|")}")
        return CompletableFuture.completedFuture(modalAnswer)
    }

    override fun showQuickPick(items: List<QuickPickEntry>, settings: QuickPickSettings, cancel: CancelSignal, onOpened: () -> Unit): CompletableFuture<Int?> {
        events.add("pick:${items.joinToString("|") { it.label }}:${settings.title}")
        quickPickOpened = onOpened
        if (confirmQuickPick) onOpened()
        val result = CompletableFuture<Int?>()
        if (holdQuickPick) {
            cancel.onCancel { result.complete(null).also { events.add("pick-cancelled") } }
        } else {
            result.complete(pickAnswer)
        }
        return result
    }

    override fun startProcess(request: ProcessStart, onExit: (Int?) -> Unit): AutoCloseable {
        if (failProcessStart) throw IllegalStateException("no such executable")
        events.add("process:${request.executable}:${request.args.joinToString(" ")}:${request.scope}")
        processExits.add(onExit)
        immediateProcessExit?.let { code ->
            onExit(code)
            return processHandle(request.scope)
        }
        if (holdProcess) return processHandle(request.scope)
        val process = ProcessBuilder(listOf(request.executable) + request.args).start()
        Thread {
            val code = process.waitFor()
            onExit(code)
        }.start()
        return AutoCloseable { process.destroy() }
    }

    private fun processHandle(scope: String) = object : SuccessfulProcess {
        override fun reveal(): CompletableFuture<Boolean> { events.add("process-revealed:$scope"); return CompletableFuture.completedFuture(true) }
        override fun close() { events.add("process-stopped:$scope") }
        override fun closeAfterSuccess() { events.add("process-closed:$scope") }
        override fun onConsoleDisposed(listener: () -> Unit): AutoCloseable {
            consoleDisposals.add(listener)
            return AutoCloseable { consoleDisposals.remove(listener) }
        }
    }

    override fun openFile(path: String, line: Int?, column: Int?) {
        events.add("openFile:$path:$line:$column")
    }

    override fun openExternal(url: String) {
        events.add("openExternal:$url")
    }

    override fun openSettings(key: String) {
        events.add("openSettings:$key")
    }

    override fun rememberVerificationScripts(names: List<String>) {
        if (!trusted) throw ResponseError(ErrorCodes.INVALID_REQUEST, "untrusted")
        events.add("remember:${names.joinToString("|")}")
    }

    override fun startProgress(id: String, title: String, onCancel: () -> Unit) {
        events.add("progress-start:$id:$title")
    }

    override fun reportProgress(id: String, message: String?, increment: Double?) {
        events.add("progress-report:$id:$message:$increment")
    }

    override fun endProgress(id: String) {
        events.add("progress-end:$id")
    }

    override fun postToWebview(message: JsonElement) {
        webview.add(message)
        events.add("webview:$message")
    }

    override fun revealWebview() {
        events.add("reveal")
    }

    var fileWatchReady: CompletableFuture<Unit>? = null

    override fun watchFiles(baseDir: String, glob: String, exact: ExactWatch?,
        onChange: (FileWatchEvent) -> Unit
    ): FileWatchRegistration {
        openWatches.add("$baseDir|$glob")
        fileListeners.add(onChange)
        events.add("watch:$glob")
        val registration = FileWatchRegistration()
        registration.attach(AutoCloseable {
            openWatches.remove("$baseDir|$glob")
            fileListeners.remove(onChange)
            events.add("unwatch:$glob")
        })
        val pending = fileWatchReady
        if (pending == null) registration.installed()
        else pending.whenComplete { _, error ->
            if (error == null) registration.installed() else registration.failed(error)
        }
        return registration
    }

    override fun watchGitHead(projectPath: String, onChange: () -> Unit): AutoCloseable? {
        events.add("watchHead:$projectPath")
        return if (hasRepository) AutoCloseable { events.add("unwatchHead:$projectPath") } else null
    }
}
