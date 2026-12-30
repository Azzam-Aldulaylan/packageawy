package io.github.azzamaldulaylan.packageawy.ide

import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.progress.ProgressManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.newvfs.NewVirtualFile
import com.intellij.openapi.vfs.newvfs.RefreshQueue
import java.nio.file.Path
import java.util.concurrent.Executor

internal interface SelectedRefresh : AutoCloseable {
    val uncertainParents: Set<Path> get() = emptySet()
    fun launch()
}

/** A finished worker is the termination acknowledgement, even if callback delivery is lost. */
internal fun runShallowRefresh(
    worker: Executor, select: (() -> Boolean) -> SelectedRefresh, completed: (Boolean) -> Unit,
): RefreshPass {
    val pass = object : RefreshPass {
        @Volatile override var stopped = false
        override val uncertainParents: Set<Path> get() = selected?.uncertainParents.orEmpty()
        @Volatile var cancelled = false
        @Volatile var selected: SelectedRefresh? = null
        override fun close() { cancelled = true; selected?.close() }
    }
    worker.execute {
        var success = false
        try {
            if (!pass.cancelled) {
                val selected = select { pass.cancelled }
                pass.selected = selected
                if (pass.cancelled) selected.close() else selected.launch()
                success = !pass.cancelled
            }
        } catch (_: Exception) {
            // The serialized owner retains its fence and bounded retry policy.
        } finally {
            pass.stopped = true
            completed(success)
        }
    }
    return pass
}

/** Selection is cancellable and short. Refresh runs on its own worker, outside the read action. */
internal fun shallowVfsRefresh(
    project: Project, worker: Executor, parents: Set<Path>, entries: Set<Path>, completed: (Boolean) -> Unit,
): RefreshPass = runShallowRefresh(worker, { cancelled ->
    val fs = LocalFileSystem.getInstance()
    // Populate uncached parents on the worker, outside a read action.
    val missing = parents.filter { parent ->
        ProgressManager.checkCanceled()
        !cancelled() && fs.refreshAndFindFileByNioFile(parent) == null
    }.toMutableSet()
    val folders = ReadAction.nonBlocking<List<NewVirtualFile>> {
        val children = entries.groupBy { it.parent }
        parents.mapNotNull { parent ->
            ProgressManager.checkCanceled()
            val folder = (fs.findFileByNioFile(parent) as? NewVirtualFile)?.takeIf { it.isValid && it.isDirectory }
            if (folder == null) missing.add(parent)
            else {
                folder.markDirty()
                children[parent].orEmpty().forEach { entry ->
                    ProgressManager.checkCanceled()
                    folder.findChildIfCached(entry.fileName.toString())?.markDirty()
                }
            }
            folder
        }.distinct()
    }.expireWith(project).expireWhen(cancelled).executeSynchronously()
    val session = RefreshQueue.getInstance().createSession(false, false, null)
    session.addAllFiles(folders)
    object : SelectedRefresh {
        override val uncertainParents = missing.toSet()
        override fun launch() = session.launch()
        override fun close() = session.cancel()
    }
}, completed)
