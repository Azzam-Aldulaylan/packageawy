package io.github.azzamaldulaylan.packageawy.ide

import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFileManager
import com.intellij.openapi.vfs.newvfs.BulkFileListener
import com.intellij.openapi.vfs.newvfs.events.VFileCopyEvent
import com.intellij.openapi.vfs.newvfs.events.VFileCreateEvent
import com.intellij.openapi.vfs.newvfs.events.VFileDeleteEvent
import com.intellij.openapi.vfs.newvfs.events.VFileEvent
import com.intellij.openapi.vfs.newvfs.events.VFileMoveEvent
import com.intellij.openapi.vfs.newvfs.events.VFilePropertyChangeEvent
import io.github.azzamaldulaylan.packageawy.files.ExactWatch
import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import io.github.azzamaldulaylan.packageawy.files.FileWatchRegistration
import io.github.azzamaldulaylan.packageawy.files.WatchMatcher
import io.github.azzamaldulaylan.packageawy.git.GitHeadState
import io.github.azzamaldulaylan.packageawy.git.GitHeadWatcher
import java.nio.file.Path
import java.util.concurrent.CopyOnWriteArrayList

/** `files/watch` and `git/watchHead` on one VFS listener per project. */
class FileEvents(private val project: Project, parent: Disposable) {
    private class FileWatch(val matcher: WatchMatcher, val listener: (FileWatchEvent) -> Unit)

    private val fileWatches = CopyOnWriteArrayList<FileWatch>()
    private val headWatches = CopyOnWriteArrayList<GitHeadWatcher>()

    init {
        project.messageBus.connect(parent).subscribe(VirtualFileManager.VFS_CHANGES, object : BulkFileListener {
            override fun after(events: List<VFileEvent>) {
                if (fileWatches.isEmpty() && headWatches.isEmpty()) return
                val paths = events.mapNotNull { runCatching { normalize(it) }.getOrNull() }.distinct()
                if (paths.isEmpty()) return
                ApplicationManager.getApplication().executeOnPooledThread { dispatch(paths) }
            }
        })
    }

    fun watchFiles(
        baseDir: String, glob: String, exact: ExactWatch?, listener: (FileWatchEvent) -> Unit,
    ): FileWatchRegistration {
        val shallow = exact != null
        val registration = FileWatchRegistration()
        ApplicationManager.getApplication().executeOnPooledThread {
            try {
                val watch = FileWatch(WatchMatcher(baseDir, glob, shallow, exact), listener)
                val fs = LocalFileSystem.getInstance()
                val requests = mutableListOf<LocalFileSystem.WatchRequest>()
                registration.attach(AutoCloseable {
                    fileWatches.remove(watch)
                    requests.forEach(fs::removeWatchedRoot)
                })
                // Install first, then refresh and load on this worker. No UI thread waits.
                // Synchronize setup with disposal so no root can be added after cleanup.
                synchronized(registration) {
                    if (registration.isClosed) return@executeOnPooledThread
                    requests.add(fs.addRootToWatch(baseDir, !shallow) ?: error("Watch root unavailable"))
                    if (shallow) watch.matcher.base.parent?.takeIf { it != it.root }?.let { parent ->
                        requests.add(fs.addRootToWatch(parent.toString(), false) ?: error("Watch parent root unavailable"))
                    }
                    fileWatches.add(watch)
                }
                val parents = if (shallow) listOfNotNull(watch.matcher.base.parent?.takeIf { it != it.root }, watch.matcher.base) else listOf(watch.matcher.base)
                prepareWatchDirectories(registration, parents,
                    refresh = { dir ->
                        val folder = fs.refreshAndFindFileByNioFile(dir) ?: error("Watch parent unavailable")
                        folder.refresh(false, false)
                        folder
                    },
                    read = { action ->
                        ReadAction.nonBlocking<Unit> { action() }
                            .expireWith(project).expireWhen { registration.isClosed }.executeSynchronously()
                    },
                    valid = { it.isValid && it.isDirectory },
                    load = { it.getChildren() },
                )
            } catch (error: Exception) {
                registration.failed(error)
            }
        }
        return registration
    }

    fun watchGitHead(projectPath: String, onChange: () -> Unit): AutoCloseable? {
        val location = GitHeadState.locate(Path.of(projectPath)) ?: return null
        if (GitHeadState.identity(location) == null) return null
        val watcher = GitHeadWatcher(location, onChange)
        val requests = setOf(location.gitDir, location.commonDir).mapNotNull {
            LocalFileSystem.getInstance().addRootToWatch(it.toString(), true)
        }
        loadChildren(location.gitDir)
        loadChildren(location.commonDir)
        loadChildren(location.commonDir.resolve("refs").resolve("heads"))
        headWatches.add(watcher)
        return AutoCloseable {
            headWatches.remove(watcher)
            requests.forEach { LocalFileSystem.getInstance().removeWatchedRoot(it) }
        }
    }

    private fun dispatch(paths: List<FileWatchEvent>) {
        for (watch in fileWatches) {
            for (path in paths) if (watch.matcher.matches(path)) watch.listener(path)
        }
        if (headWatches.isNotEmpty()) {
            val nioPaths = paths.flatMap { it.paths }.distinct().mapNotNull { runCatching { Path.of(it) }.getOrNull() }
            for (watcher in headWatches) watcher.onPathsChanged(nioPaths)
        }
    }

    /** VFS only reports changes under directories whose children it has loaded. */
    private fun loadChildren(dir: Path) {
        ApplicationManager.getApplication().executeOnPooledThread {
            val folder = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(dir) ?: return@executeOnPooledThread
            ReadAction.nonBlocking<Unit> {
                if (folder.isValid && folder.isDirectory) folder.children
            }.expireWith(project).executeSynchronously()
        }
    }

    private fun normalize(event: VFileEvent): FileWatchEvent = when (event) {
        is VFileMoveEvent -> FileWatchEvent("move", event.path, event.oldPath)
        is VFilePropertyChangeEvent -> if (event.isRename) FileWatchEvent("rename", event.path, event.oldPath)
            else FileWatchEvent("change", event.path)
        is VFileCopyEvent -> FileWatchEvent("create", event.path)
        is VFileCreateEvent -> FileWatchEvent("create", event.path)
        is VFileDeleteEvent -> FileWatchEvent("delete", event.path)
        else -> FileWatchEvent("change", event.path)
    }
}
