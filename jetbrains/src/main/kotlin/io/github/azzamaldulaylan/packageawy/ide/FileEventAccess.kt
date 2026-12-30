package io.github.azzamaldulaylan.packageawy.ide

import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFileManager
import com.intellij.openapi.vfs.newvfs.BulkFileListener
import com.intellij.openapi.vfs.newvfs.events.VFileEvent
import io.github.azzamaldulaylan.packageawy.files.FileWatchRegistration
import java.nio.file.Path
import java.util.concurrent.Executor

/** Native boundaries kept separate from serialized event ownership. */
internal interface FileEventAccess {
    fun listen(parent: Disposable, after: (List<VFileEvent>) -> Unit): AutoCloseable
    fun background(action: () -> Unit)
    fun root(path: Path, recursive: Boolean): AutoCloseable
    fun prepare(registration: FileWatchRegistration, directories: List<Path>)
    fun refresh(worker: Executor, parents: Set<Path>, entries: Set<Path>, done: (Boolean) -> Unit): RefreshPass
    fun loadChildren(dir: Path)
}

internal class IdeFileEventAccess(private val project: Project) : FileEventAccess {
    override fun listen(parent: Disposable, after: (List<VFileEvent>) -> Unit): AutoCloseable {
        val callback = after
        val connection = project.messageBus.connect(parent)
        connection.subscribe(VirtualFileManager.VFS_CHANGES, object : BulkFileListener {
            override fun after(events: List<VFileEvent>) = callback(events)
        })
        return AutoCloseable { connection.disconnect() }
    }

    override fun background(action: () -> Unit) { ApplicationManager.getApplication().executeOnPooledThread(action) }

    override fun root(path: Path, recursive: Boolean): AutoCloseable {
        val fs = LocalFileSystem.getInstance()
        val request = fs.addRootToWatch(path.toString(), recursive) ?: error("Watch root unavailable")
        return AutoCloseable { fs.removeWatchedRoot(request) }
    }

    override fun prepare(registration: FileWatchRegistration, directories: List<Path>) {
        val fs = LocalFileSystem.getInstance()
        prepareWatchDirectories(registration, directories,
            refresh = { dir ->
                val folder = fs.refreshAndFindFileByNioFile(dir) ?: error("Watch parent unavailable")
                folder.refresh(false, false)
                folder
            },
            read = { action ->
                ReadAction.nonBlocking<Unit> { action() }
                    .expireWith(project).expireWhen { registration.isClosed }.executeSynchronously()
            },
            valid = { it.isValid && it.isDirectory }, load = { it.getChildren() },
        )
    }

    override fun refresh(worker: Executor, parents: Set<Path>, entries: Set<Path>, done: (Boolean) -> Unit) =
        shallowVfsRefresh(project, worker, parents, entries, done)

    override fun loadChildren(dir: Path) = background {
        val folder = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(dir) ?: return@background
        ReadAction.nonBlocking<Unit> {
            if (folder.isValid && folder.isDirectory) folder.children
        }.expireWith(project).executeSynchronously()
    }
}
