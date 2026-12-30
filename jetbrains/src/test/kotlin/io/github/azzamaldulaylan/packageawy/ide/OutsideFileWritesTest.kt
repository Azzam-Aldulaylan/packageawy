package io.github.azzamaldulaylan.packageawy.ide

import com.google.gson.JsonObject
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.newvfs.events.VFileEvent
import com.intellij.openapi.vfs.newvfs.events.VFileMoveEvent
import com.intellij.openapi.vfs.newvfs.events.VFilePropertyChangeEvent
import com.intellij.testFramework.EdtTestUtil
import com.intellij.testFramework.fixtures.IdeaProjectTestFixture
import com.intellij.testFramework.fixtures.IdeaTestFixtureFactory
import org.junit.jupiter.api.Assertions.*
import io.github.azzamaldulaylan.packageawy.ConnectedPair
import io.github.azzamaldulaylan.packageawy.files.ExactWatch
import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import io.github.azzamaldulaylan.packageawy.files.FileWatchHandlers
import io.github.azzamaldulaylan.packageawy.host.FakeHost
import io.github.azzamaldulaylan.packageawy.host.HostServices
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/** Disk writes cross the production VFS adapter, receipt ledger and RPC transport. */
class OutsideFileWritesTest {
    private lateinit var fixture: IdeaProjectTestFixture
    @BeforeEach
    fun setUp() {
        fixture = IdeaTestFixtureFactory.getFixtureFactory().createLightFixtureBuilder("outsideFiles").fixture
        EdtTestUtil.runInEdtAndWait<Throwable> { fixture.setUp() }
    }

    @AfterEach
    fun tearDown() = EdtTestUtil.runInEdtAndWait<Throwable> { fixture.tearDown() }

    private fun poll(description: String, timeoutMs: Long = 15_000, condition: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        while (!condition()) {
            check(System.nanoTime() < deadline) { "Timed out waiting for $description" }
            ApplicationManager.getApplication().invokeAndWait {}
            java.util.concurrent.locks.LockSupport.parkNanos(TimeUnit.MILLISECONDS.toNanos(10))
        }
    }

    private inner class DiskWatch(val file: Path) : AutoCloseable {
        private val scope = Disposer.newDisposable("outside files")
        private val pair = ConnectedPair()
        val messages = CopyOnWriteArrayList<JsonObject>()
        private val pending = AtomicBoolean(true)
        private val samples = AtomicInteger()
        private val nativeSignals = AtomicInteger()
        private val nativePaths = CopyOnWriteArrayList<String>()
        private val deliveries = CopyOnWriteArrayList<Int>()
        private lateinit var handlers: FileWatchHandlers
        private lateinit var events: FileEvents

        init {
            try {
                val realAccess = IdeFileEventAccess(fixture.project)
                val access = object : FileEventAccess by realAccess {
                    override fun listen(parent: Disposable, after: (List<VFileEvent>) -> Unit) =
                        realAccess.listen(parent) { batch ->
                            val paths = batch.flatMap { event -> when (event) {
                                is VFileMoveEvent -> listOf(event.newPath, event.oldPath)
                                is VFilePropertyChangeEvent -> if (event.isRename) listOf(event.newPath, event.oldPath) else listOf(event.path)
                                else -> listOf(event.path)
                            } }
                            if (paths.any { Path.of(it) == file }) {
                                nativePaths.addAll(paths)
                                nativeSignals.incrementAndGet()
                            }
                            after(batch)
                        }
                }
                events = FileEvents(fixture.project, scope, { update ->
                    pending.set(update.pending)
                    check(!update.terminal) { "Real file observation became terminal" }
                }, access, ExactEntryProbe { entry ->
                    statEntry(entry).also { if (entry == file) samples.incrementAndGet() }
                }, { handlers.observationBarrier() })
                register()
            } catch (error: Throwable) {
                try { close() } catch (cleanup: Throwable) { error.addSuppressed(cleanup) }
                throw error
            }
        }

        private fun register() {
            val host = object : HostServices by FakeHost() {
                override fun watchFiles(baseDir: String, glob: String, exact: ExactWatch?,
                    onChange: (FileWatchEvent) -> Unit) = events.watchFiles(baseDir, glob, exact) { event ->
                        deliveries.add(nativeSignals.get())
                        onChange(event)
                    }
            }
            handlers = FileWatchHandlers(pair.a, host)
            handlers.register()
            pair.b.onNotification("files/didChange") {
                messages.add(it!!.asJsonObject)
            }
            pair.b.onRequest("outside/barrier") { _, _ -> java.util.concurrent.CompletableFuture.completedFuture(null) }
            pair.start()
            val parent = file.parent.toString()
            val reply = pair.b.sendRequest("files/watch", mapOf(
                "watchId" to 1, "baseDir" to parent, "glob" to "*", "eventVersion" to 1,
                "exact" to mapOf("parent" to parent, "pattern" to "*", "recursive" to false,
                    "caseSensitivity" to if (System.getProperty("os.name").startsWith("Windows")) "insensitive" else "sensitive",
                    "files" to listOf(file.toString()), "structuralPaths" to emptyList<String>()),
            ))
            poll("watch registration") { reply.isDone }
            assertTrue(reply.get(1, TimeUnit.SECONDS)!!.asJsonObject["ready"].asBoolean)
            events.visibility(true)
            settle()
            messages.clear()
        }

        private fun drain() {
            handlers.observationBarrier().get(5, TimeUnit.SECONDS)
            // The reply proves the receiving RPC reader consumed every earlier notification.
            pair.a.sendRequest("outside/barrier", null).get(5, TimeUnit.SECONDS)
        }

        fun settle() {
            poll("completed VFS observation") { !pending.get() }
            drain()
        }

        private fun pass() {
            val before = samples.get()
            poll("two more real disk observations") { samples.get() >= before + 2 && !pending.get() }
            drain()
        }

        fun change(description: String, write: () -> Unit) {
            settle()
            messages.clear()
            deliveries.clear()
            nativeSignals.set(0)
            nativePaths.clear()
            val started = System.nanoTime()
            write()
            poll(description) { messages.isNotEmpty() }
            settle()
            repeat(2) { pass() }
            val received = messages.flatMap { it["events"].asJsonArray.map { item -> item.asJsonObject } }
            assertTrue(messages.size in 1..2, "$description sent ${messages.size} RPC notifications: $received")
            assertTrue(messages.all { it["events"].asJsonArray.size() > 0 }, "$description sent an empty notification")
            if (messages.size == 2) {
                // No matching native callback had arrived when the first delivery left FileEvents.
                assertEquals(0, deliveries.first(), "$description duplicated a native-first delivery: $nativePaths, $received")
                assertTrue(deliveries.drop(1).any { it > 0 }, "$description has no late native callback")
            }
            assertTrue(received.all { item ->
                item["path"].asString == file.toString() || file.startsWith(Path.of(item["path"].asString)) ||
                    item["oldPath"]?.asString?.let { file.startsWith(Path.of(it)) } == true
            })
            println("$description: ${TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)} ms, ${messages.size} notifications")
        }

        fun churn() {
            messages.clear()
            repeat(2000) { Files.writeString(file.parent.resolve("unrelated $it.txt"), "$it") }
            repeat(2) { pass() }
            assertEquals(0, messages.size, "Unrelated sibling writes reached RPC")
        }

        override fun close() {
            var failure: Throwable? = null
            fun clean(action: () -> Unit) {
                try { action() } catch (error: Throwable) {
                    if (failure == null) failure = error else failure!!.addSuppressed(error)
                }
            }
            try {
                if (::handlers.isInitialized) clean { handlers.close() }
                clean { Disposer.dispose(scope) }
                if (::events.isInitialized) {
                    clean { assertTrue(events.awaitClosed(5), "Observation executor did not stop") }
                    clean { assertTrue(events.awaitWorkersStopped(5), "Observation workers did not stop") }
                }
            } finally {
                clean { pair.close() }
            }
            failure?.let { throw it }
        }
    }

    private fun withFile(test: (Path) -> Unit) {
        val root = Files.createTempDirectory("packageawy outside ").toRealPath()
        try {
            val file = Files.createDirectories(root.resolve("outside [literal] {folder}")).resolve(".npmrc")
            Files.writeString(file, "registry=http://127.0.0.1:1/\n")
            test(file)
        } finally {
            Files.walk(root).use { paths -> paths.sorted(Comparator.reverseOrder()).forEach(Files::deleteIfExists) }
        }
    }

    @Test
    fun diskWritesReachRpc() = withFile { file ->
        DiskWatch(file).use { watch ->
            watch.change("in place write") { Files.writeString(file, "registry=http://127.0.0.1:2/\n") }
            watch.change("atomic replacement") {
                val temp = file.resolveSibling("replacement.tmp")
                Files.writeString(temp, "registry=http://127.0.0.1:3/\n")
                Files.move(temp, file, ATOMIC_MOVE, REPLACE_EXISTING)
            }
            watch.change("delete file") { Files.delete(file) }
            watch.change("create file") { Files.writeString(file, "registry=http://127.0.0.1:4/\n") }
            val away = file.parent.resolveSibling("renamed away")
            watch.change("rename parent away") { Files.move(file.parent, away) }
            watch.change("rename parent back") { Files.move(away, file.parent) }
            watch.churn()
        }
    }

    @Test
    fun unloadedFolderReachesRpc() = withFile { file ->
        assertNull(LocalFileSystem.getInstance().findFileByPathIfCached(file.parent.toString().replace('\\', '/')))
        DiskWatch(file).use { watch ->
            watch.change("write in initially unloaded folder") { Files.writeString(file, "strict-peer-deps=true\n") }
            watch.churn()
        }
    }
}
