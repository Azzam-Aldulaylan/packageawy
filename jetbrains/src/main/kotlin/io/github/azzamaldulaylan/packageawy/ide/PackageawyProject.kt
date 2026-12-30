package io.github.azzamaldulaylan.packageawy.ide

import com.google.gson.JsonElement
import com.intellij.ide.plugins.cl.PluginAwareClassLoader
import com.intellij.ide.trustedProjects.TrustedProjects
import com.intellij.ide.trustedProjects.TrustedProjectsListener
import com.intellij.ide.ui.LafManagerListener
import com.intellij.notification.NotificationAction
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.editor.colors.EditorColorsListener
import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ModuleRootEvent
import com.intellij.openapi.roots.ModuleRootListener
import com.intellij.openapi.roots.ProjectRootManager
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.wm.ToolWindowManager
import com.intellij.ui.components.JBLabel
import com.intellij.ui.jcef.JBCefApp
import com.intellij.util.EnvironmentUtil
import com.intellij.util.concurrency.AppExecutorUtil
import io.github.azzamaldulaylan.packageawy.host.ClientHandlers
import io.github.azzamaldulaylan.packageawy.settings.PackageawyProjectSettings
import io.github.azzamaldulaylan.packageawy.settings.PackageawySettings
import io.github.azzamaldulaylan.packageawy.settings.ProjectSettingsListener
import io.github.azzamaldulaylan.packageawy.settings.SettingsListener
import io.github.azzamaldulaylan.packageawy.settings.SettingsState
import io.github.azzamaldulaylan.packageawy.sidecar.Initialize
import io.github.azzamaldulaylan.packageawy.sidecar.NodeLocator
import io.github.azzamaldulaylan.packageawy.sidecar.NodeVersion
import io.github.azzamaldulaylan.packageawy.rpc.RestartHandshake
import io.github.azzamaldulaylan.packageawy.sidecar.SidecarProcess
import io.github.azzamaldulaylan.packageawy.sidecar.WorkspaceFolder
import io.github.azzamaldulaylan.packageawy.webview.IdeTheme
import io.github.azzamaldulaylan.packageawy.webview.ThemeVariables
import io.github.azzamaldulaylan.packageawy.webview.WebviewPanel
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.atomic.AtomicBoolean
import javax.swing.JComponent
import javax.swing.SwingConstants

/** Owns the tool window's webview and the sidecar behind it for one project. */
@Service(Service.Level.PROJECT)
class PackageawyProject(private val project: Project) : Disposable {
    private class Session(val sidecar: SidecarProcess, val handlers: ClientHandlers, val host: IdeHostServices, val scope: Disposable, lock: Any) {
        val cleaned = AtomicBoolean(false)
        val folders = SessionWorkspaceFolders(lock)
        @Volatile var ready = false
        @Volatile var stopping = false
        val pending = ArrayList<JsonElement?>()
    }

    private val lock = Any()
    private val workspaceState = StatePaths.open(StatePaths.workspace(project.locationHash))
    private var panel: WebviewPanel? = null
    private var dashboardShowing = false
    private var observationHost: IdeHostServices? = null
    private val startup = SidecarStartup<Session>(lock, ::cleanUp)
    private val session: Session? get() = startup.session
    private var restartPending = false
    private val earlyMessages = ArrayList<JsonElement?>()
    /** A package.json to open once the sidecar is ready. */
    private var requestedManifest: String? = null

    fun createComponent(contentScope: Disposable): JComponent {
        if (!JBCefApp.isSupported()) {
            return JBLabel("Packageawy needs JCEF, which this IDE runtime does not provide.", SwingConstants.CENTER)
        }
        val webview = WebviewPanel(contentScope, ::fromWebview, { showing ->
            ApplicationManager.getApplication().invokeLater {
                dashboardShowing = showing
                observationHost?.visibility(showing)
            }
        }) { startSidecar() }
        panel = webview
        val bus = ApplicationManager.getApplication().messageBus.connect(contentScope)
        bus.subscribe(LafManagerListener.TOPIC, LafManagerListener { applyTheme() })
        bus.subscribe(EditorColorsManager.TOPIC, EditorColorsListener { applyTheme() })
        Disposer.register(contentScope) {
            stopSidecar()
            panel = null
        }
        loadPage(webview)
        return webview.component
    }

    /** Restart only after the engine has closed admission and acknowledged commit. */
    fun restart() {
        val current = synchronized(lock) {
            if (restartPending) return
            if (startup.starting) { notifyFailure(RestartHandshake.REFUSAL); return }
            val active = session
            if (active == null) { panel?.let(::loadPage); return }
            if (!active.ready) { notifyFailure(RestartHandshake.REFUSAL); return }
            restartPending = true
            active
        }
        RestartHandshake(current.sidecar.connection).prepareAndCommit().thenAccept { accepted ->
            ApplicationManager.getApplication().invokeLater {
                synchronized(lock) {
                    restartPending = false
                    if (!accepted || session !== current || current.sidecar.connection.isClosed) {
                        if (!project.isDisposed) notifyFailure(RestartHandshake.REFUSAL)
                    } else {
                        stopSidecar()
                        panel?.let(::loadPage)
                    }
                }
            }
        }
    }

    fun refresh() {
        if (panel != null) sendDashboardMessage(null)
    }

    fun openDevTools() = panel?.openDevTools()

    /** "Open in Packageawy": shows the tool window and selects the project that owns [manifestPath]. */
    fun openManifest(manifestPath: String) {
        val current = synchronized(lock) {
            val s = session
            if (s == null || !s.ready) {
                // Showing the tool window starts the sidecar. The request goes out after initialize.
                requestedManifest = manifestPath
                null
            } else {
                s
            }
        }
        current?.sidecar?.connection?.sendNotification("dashboard/openManifest", mapOf("path" to manifestPath))
        ApplicationManager.getApplication().invokeLater {
            if (!project.isDisposed) ToolWindowManager.getInstance(project).getToolWindow(IdeHostServices.TOOL_WINDOW_ID)?.activate(null)
        }
    }

    override fun dispose() {
        stopSidecar()
        workspaceState.flush()
    }

    private fun loadPage(webview: WebviewPanel) {
        val palette = IdeTheme.palette()
        val css = ThemeVariables.rootRule(ThemeVariables.from(palette), palette.dark)
        webview.load(css, palette.dark, PackageawySettings.getInstance().state.debugPerformance)
    }

    private fun applyTheme() {
        val palette = IdeTheme.palette()
        panel?.applyTheme(ThemeVariables.from(palette), palette.dark)
    }

    private fun fromWebview(message: JsonElement) = sendDashboardMessage(message)

    private fun sendDashboardMessage(message: JsonElement?) {
        val current = synchronized(lock) {
            val s = session
            if (s == null || !s.ready) {
                // The page says `ready` before the sidecar is up. Keep it for after initialize.
                (s?.pending ?: earlyMessages).add(message)
                return
            }
            s
        }
        deliver(current, message)
    }

    private fun deliver(current: Session, message: JsonElement?) {
        if (message == null) current.sidecar.connection.sendNotification("dashboard/refresh", null)
        else current.sidecar.connection.sendNotification("webview/didReceiveMessage", mapOf("message" to message))
    }

    private fun startSidecar() {
        val token = startup.begin() ?: return
        ApplicationManager.getApplication().executeOnPooledThread { launch(token) }
    }

    private fun launch(token: Long) = startup.launch(
        token = token,
        spawn = {
            val script = bundledSidecar() ?: throw IllegalStateException("The bundled Packageawy engine is missing.")
            val node = NodeLocator.find(project)
                ?: throw IllegalStateException("Node.js was not found. Configure a Node.js interpreter or add node to PATH.")
            NodeVersion.probe(node)?.let { version -> NodeVersion.unsupportedMessage(version)?.let { throw IllegalStateException(it) } }
            SidecarProcess.start(node, script.toFile(), EnvironmentUtil.getEnvironmentMap(), LOG::warn) {
                LOG.info("sidecar: $it")
            }
        },
        prepare = { sidecar ->
            val scope = Disposer.newDisposable(this, "Packageawy sidecar")
            var host: IdeHostServices? = null
            try {
                lateinit var handlers: ClientHandlers
                val services = IdeHostServices(project, scope, { pending -> handlers.observationPending(pending) }, { handlers.observationBarrier() }) { message -> panel?.postMessage(message) }
                host = services
                handlers = ClientHandlers(
                    sidecar.connection, services, workspaceState, GlobalState.getInstance().file,
                    AppExecutorUtil.getAppExecutorService(), LOG::warn,
                )
                Session(sidecar, handlers, services, scope, lock)
            } catch (e: Exception) {
                host?.endAllProgress()
                ApplicationManager.getApplication().invokeLater { Disposer.dispose(scope) }
                throw e
            }
        },
        initialize = { current ->
            val sidecar = current.sidecar
            current.handlers.register()
            synchronized(lock) {
                if (session === current) {
                    current.pending.addAll(earlyMessages)
                    earlyMessages.clear()
                }
            }
            sidecar.connection.onClose { onClosed(current) }
            subscribe(current)
            sidecar.connection.start()

            val folders = current.folders.initialize(workspaceFolders())
            val params = Initialize.params(
                folders,
                TrustedProjects.isProjectTrusted(project),
                settingsSnapshot(PackageawySettings.getInstance().state),
                workspaceState.snapshot(),
                GlobalState.getInstance().file.snapshot(),
                StatePaths.root.resolve("cache"),
            )
            sidecar.connection.sendRequest("initialize", params)
        },
        ready = { current ->
            current.ready = true
            ApplicationManager.getApplication().invokeLater {
                if (!current.cleaned.get() && !project.isDisposed) {
                    observationHost = current.host
                    current.host.visibility(dashboardShowing)
                }
            }
            val manifest = requestedManifest
            requestedManifest = null
            val queued = ArrayList(current.pending).also { current.pending.clear() }
            // Before the page's queued `ready`, so the first load selects this project.
            manifest?.let { current.sidecar.connection.sendNotification("dashboard/openManifest", mapOf("path" to it)) }
            for (message in queued) {
                deliver(current, message)
            }
        },
        failure = { error, initializing ->
            if (initializing) {
                LOG.warn("initialize failed", error)
                notifyFailure("The Packageawy engine did not start: ${error.message}")
            } else {
                LOG.warn("Could not start the Packageawy sidecar", error)
                notifyFailure(error.message ?: "Could not start the Packageawy engine.")
            }
        },
        stopProcess = { sidecar -> AppExecutorUtil.getAppExecutorService().execute { sidecar.close() } },
    )

    private fun subscribe(current: Session) {
        val connection = current.sidecar.connection
        val app = ApplicationManager.getApplication().messageBus.connect(current.scope)
        app.subscribe(SettingsListener.TOPIC, SettingsListener { state ->
            connection.sendNotification("settings/didChange", mapOf("settings" to settingsSnapshot(state)))
        })
        app.subscribe(TrustedProjectsListener.TOPIC, object : TrustedProjectsListener {
            override fun onProjectTrusted(project: Project) = trustChanged(project, true)
            override fun onProjectUntrusted(project: Project) = trustChanged(project, false)

            private fun trustChanged(changed: Project, trusted: Boolean) {
                if (changed == this@PackageawyProject.project) {
                    connection.sendNotification("workspace/didChangeTrust", mapOf("isWorkspaceTrusted" to trusted))
                }
            }
        })
        project.messageBus.connect(current.scope).subscribe(ProjectSettingsListener.TOPIC, ProjectSettingsListener {
            connection.sendNotification("settings/didChange", mapOf("settings" to settingsSnapshot(PackageawySettings.getInstance().state)))
        })
        project.messageBus.connect(current.scope).subscribe(ModuleRootListener.TOPIC, object : ModuleRootListener {
            override fun rootsChanged(event: ModuleRootEvent) {
                ApplicationManager.getApplication().executeOnPooledThread {
                    val next = workspaceFolders()
                    current.folders.update(next, { session === current }) { folders ->
                        connection.sendNotification("workspace/didChangeFolders", mapOf("workspaceFolders" to WorkspaceFolder.toJson(folders)))
                    }
                }
            }
        })
    }

    private fun onClosed(closed: Session) {
        val wasCurrent = startup.release(closed)
        val unexpected = !closed.stopping
        cleanUp(closed)
        if (wasCurrent && unexpected && !project.isDisposed) {
            notifyFailure("The Packageawy engine stopped.")
        }
    }

    private fun stopSidecar() {
        val current = synchronized(lock) {
            earlyMessages.clear()
            startup.invalidate()
        } ?: return
        current.stopping = true
        try {
            current.sidecar.connection.sendNotification("webview/didDispose", emptyMap<String, Any>())
        } finally {
            cleanUp(current)
        }
    }

    private fun cleanUp(closed: Session) {
        if (!closed.cleaned.compareAndSet(false, true)) return
        closed.stopping = true
        try {
            closed.host.stopObservation()
            ApplicationManager.getApplication().invokeLater {
                if (observationHost === closed.host) observationHost = null
            }
            closed.handlers.close()
            closed.host.endAllProgress()
        } finally {
            try {
                ApplicationManager.getApplication().invokeLater { Disposer.dispose(closed.scope) }
            } finally {
                AppExecutorUtil.getAppExecutorService().execute { closed.sidecar.close() }
            }
        }
    }

    private fun notifyFailure(message: String) {
        NotificationGroupManager.getInstance().getNotificationGroup("Packageawy")
            .createNotification(message, NotificationType.ERROR)
            .addAction(NotificationAction.createSimpleExpiring("Restart") { restart() })
            .notify(project)
    }

    /** The IDE-wide settings with this project's overrides applied. */
    private fun settingsSnapshot(app: SettingsState): Map<String, Any> {
        val projectState = PackageawyProjectSettings.getInstance(project).state
        return app.snapshot(projectState.verificationScriptsOverride(), projectState.publicAdvisoryCheck)
    }

    private fun workspaceFolders(): List<WorkspaceFolder> {
        val roots = ReadAction.computeBlocking<List<Path>, RuntimeException> {
            ProjectRootManager.getInstance(project).contentRoots
                .filter { it.isInLocalFileSystem }
                .map { it.toNioPath() }
        }
        val top = roots.filter { root -> roots.none { other -> other != root && root.startsWith(other) } }.distinct()
        val paths = top.ifEmpty { listOfNotNull(project.basePath?.let { Path.of(it) }) }
        return paths.map(WorkspaceFolder::of)
    }

    companion object {
        private val LOG = logger<PackageawyProject>()

        fun getInstance(project: Project): PackageawyProject = project.getService(PackageawyProject::class.java)

        private fun bundledSidecar(): Path? {
            val plugin = (PackageawyProject::class.java.classLoader as? PluginAwareClassLoader)?.pluginDescriptor ?: return null
            return plugin.pluginPath.resolve("sidecar").resolve("sidecar.js").takeIf { Files.isRegularFile(it) }
        }
    }
}
