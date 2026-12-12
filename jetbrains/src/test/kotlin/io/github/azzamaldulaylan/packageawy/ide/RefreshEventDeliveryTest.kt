package io.github.azzamaldulaylan.packageawy.ide

import com.google.gson.JsonParser
import com.intellij.openapi.Disposable
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.vfs.VirtualFileSystem
import com.intellij.openapi.vfs.newvfs.events.*
import io.github.azzamaldulaylan.packageawy.ConnectedPair
import io.github.azzamaldulaylan.packageawy.files.ExactWatch
import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import io.github.azzamaldulaylan.packageawy.files.FileWatchHandlers
import io.github.azzamaldulaylan.packageawy.files.FileWatchRegistration
import io.github.azzamaldulaylan.packageawy.host.FakeHost
import io.github.azzamaldulaylan.packageawy.host.HostServices
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.lang.reflect.Proxy
import java.nio.file.Path
import java.util.concurrent.*
import java.util.concurrent.atomic.AtomicInteger

class RefreshEventDeliveryTest {
    private class File(private val path: String) : VirtualFile() {
        override fun getPath() = path
        override fun getName() = Path.of(path).fileName.toString()
        override fun getParent() = Path.of(path).parent?.let { File(it.toString()) }
        override fun getFileSystem(): VirtualFileSystem = error("No file system access in event normalization")
        override fun isDirectory() = false
        override fun isWritable() = true
        override fun isValid() = true
        override fun getChildren() = emptyArray<VirtualFile>()
        override fun getTimeStamp() = 0L
        override fun getLength() = 0L
        override fun getInputStream(): java.io.InputStream = error("No content reads")
        override fun contentsToByteArray(): ByteArray = error("No content reads")
        override fun getOutputStream(requestor: Any?, stamp: Long, time: Long): java.io.OutputStream = error("No writes")
        override fun refresh(asynchronous: Boolean, recursive: Boolean, postRunnable: Runnable?) = error("Use refresh adapter")
    }

    private class Access : FileEventAccess {
        var listener: ((List<VFileEvent>) -> Unit)? = null
        var discovered = emptyList<VFileEvent>()
        val roots = AtomicInteger()
        val passes = AtomicInteger()
        val launched = LinkedBlockingQueue<Int>()
        val prepared = CountDownLatch(1)
        val entered = CountDownLatch(1)
        var blocked: CountDownLatch? = null
        var failRefresh = false
        val cancelled = AtomicInteger()
        override fun listen(parent: Disposable, after: (List<VFileEvent>) -> Unit): AutoCloseable {
            listener = after
            return AutoCloseable { listener = null }
        }
        override fun background(action: () -> Unit) = action()
        override fun root(path: Path, recursive: Boolean): AutoCloseable {
            roots.incrementAndGet()
            return AutoCloseable { roots.decrementAndGet() }
        }
        override fun prepare(registration: FileWatchRegistration, directories: List<Path>) {
            registration.installed(); prepared.countDown()
        }
        override fun loadChildren(dir: Path) {}
        override fun refresh(worker: Executor, parents: Set<Path>, entries: Set<Path>, done: (Boolean) -> Unit) =
            runShallowRefresh(worker, {
                assertFalse(javax.swing.SwingUtilities.isEventDispatchThread())
                assertTrue(Path.of("/work/app/package.json") in entries)
                object : SelectedRefresh {
                    override fun launch() {
                        launched.add(passes.incrementAndGet())
                        entered.countDown()
                        blocked?.let { check(it.await(5, TimeUnit.SECONDS)) }
                        listener?.invoke(discovered)
                    }
                    override fun close() { cancelled.incrementAndGet(); blocked?.countDown() }
                }
            }, { done(it && !failRefresh) })
    }

    private fun project(): Project = Proxy.newProxyInstance(Project::class.java.classLoader, arrayOf(Project::class.java)) {
        proxy, method, args -> when (method.name) {
            "isDisposed" -> false
            "toString" -> "File event test project"
            "hashCode" -> System.identityHashCode(proxy)
            "equals" -> proxy === args?.firstOrNull()
            else -> error("Unexpected project access: ${method.name}")
        }
    } as Project

    @Test
    fun `native events fence before sampling and cross the real RPC path within the sample deadline`() {
        for (mode in listOf("stalled", "slow", "failing")) {
            val pair = ConnectedPair()
            val parent = Disposer.newDisposable()
            val access = Access()
            val block = java.util.concurrent.atomic.AtomicBoolean()
            val release = CountDownLatch(1)
            val sampling = CountDownLatch(1)
            val signature = java.util.concurrent.atomic.AtomicReference(EntrySignature(true, "file", 1, 1L, 1L, "id"))
            lateinit var handlers: FileWatchHandlers
            val files = FileEvents(project(), parent, { handlers.observationPending(it) }, access,
                ExactEntryProbe {
                    if (block.get()) {
                        sampling.countDown()
                        if (mode == "failing") error("Metadata unavailable")
                        while (release.count > 0) {
                            try { release.await() } catch (_: InterruptedException) { /* OS call still blocked. */ }
                        }
                    }
                    signature.get()
                }, barrier = { handlers.observationBarrier() })
            val host = object : HostServices by FakeHost() {
                override fun watchFiles(baseDir: String, glob: String, exact: ExactWatch?, onChange: (FileWatchEvent) -> Unit) =
                    files.watchFiles(baseDir, glob, exact, onChange)
            }
            handlers = FileWatchHandlers(pair.a, host)
            handlers.register()
            val messages = LinkedBlockingQueue<Pair<String, com.google.gson.JsonObject>>()
            pair.b.onNotification("files/didChange") { messages.add("events" to it!!.asJsonObject) }
            pair.b.onNotification("files/observationPending") { messages.add("pending" to it!!.asJsonObject) }
            pair.start()
            fun next() = checkNotNull(messages.poll(2, TimeUnit.SECONDS)) { "$mode missed the delivery budget" }
            try {
                val exact = JsonParser.parseString("""
                    {"parent":"/work/app","pattern":"*","recursive":false,"caseSensitivity":"sensitive",
                     "files":["/work/app/package.json"],"structuralPaths":[]}
                """)
                pair.b.sendRequest("files/watch", mapOf("watchId" to 1, "baseDir" to "/work/app", "glob" to "*",
                    "eventVersion" to 1, "exact" to exact)).get(5, TimeUnit.SECONDS)
                files.visibility(true)
                while (true) {
                    val message = next()
                    assertEquals("pending", message.first)
                    if (!message.second["pending"].asBoolean) break
                }
                signature.set(signature.get().copy(ctime = 2L))
                block.set(true)
                val native = listOf(VFileContentChangeEvent(null, File("/work/app/package.json"), 1, 2))
                val written = System.nanoTime()
                access.listener!!(native)
                val hold = next()
                assertEquals("pending", hold.first)
                assertTrue(hold.second["pending"].asBoolean)
                assertTrue(sampling.await(1, TimeUnit.SECONDS))
                if (mode == "slow") {
                    // Complete the worker sample within its budget, before native dispatch.
                    block.set(false)
                    release.countDown()
                }
                val change = next()
                // Allow only transport/scheduler overhead, never another observation tick.
                val budget = ExactEventDelivery.RECEIPT_LIMIT_MS + 100L
                assertTrue(System.nanoTime() - written <= TimeUnit.MILLISECONDS.toNanos(budget),
                    "$mode native delivery exceeded the sample deadline and 100 ms transport allowance")
                assertEquals("events", change.first)
                assertEquals("change", change.second["events"].asJsonArray.single().asJsonObject["kind"].asString)
                if (mode == "stalled") {
                    assertEquals(1L, release.count, "Native RPC delivery must precede metadata completion")
                    signature.set(signature.get().copy(ctime = 3L))
                    access.listener!!(native)
                    assertEquals("events", next().first, "A second write must bypass the stalled receipt")
                }
                block.set(false)
                release.countDown()
                if (mode == "slow") {
                    while (true) {
                        val message = checkNotNull(messages.poll(5, TimeUnit.SECONDS)) { "Missing revalidation settlement" }
                        assertEquals("pending", message.first, "Successful receipts must suppress duplicate RPC reloads")
                        if (!message.second["pending"].asBoolean) break
                    }
                }
            } finally {
                release.countDown()
                Disposer.dispose(parent)
                assertTrue(files.awaitClosed(5))
                assertTrue(files.awaitWorkersStopped(5))
                handlers.close(); pair.close()
            }
        }
    }

    @Test
    fun `terminal recovery through paired RPC releases Kotlin before a deferred native event installs a fresh fence`() {
        val pair = ConnectedPair()
        val parent = Disposer.newDisposable()
        val access = Access().apply { failRefresh = true }
        val block = java.util.concurrent.atomic.AtomicBoolean()
        val sampling = CountDownLatch(1)
        val release = CountDownLatch(1)
        lateinit var handlers: FileWatchHandlers
        val files = FileEvents(project(), parent, { handlers.observationPending(it) }, access,
            ExactEntryProbe {
                if (block.get()) {
                    sampling.countDown()
                    while (release.count > 0) {
                        try { release.await() } catch (_: InterruptedException) { /* Metadata still blocked. */ }
                    }
                }
                EntrySignature(true, "file", 1, 1L, 1L, "id")
            }, barrier = { handlers.observationBarrier() })
        val host = object : HostServices by FakeHost() {
            override fun watchFiles(baseDir: String, glob: String, exact: ExactWatch?, onChange: (FileWatchEvent) -> Unit) =
                files.watchFiles(baseDir, glob, exact, onChange)
            override fun releaseObservation(generation: Long) = files.releaseObservation(generation)
        }
        handlers = FileWatchHandlers(pair.a, host)
        handlers.register()
        val messages = LinkedBlockingQueue<Pair<String, com.google.gson.JsonObject>>()
        pair.b.onNotification("files/didChange") { messages.add("events" to it!!.asJsonObject) }
        pair.b.onNotification("files/observationPending") { messages.add("pending" to it!!.asJsonObject) }
        pair.start()
        fun next() = checkNotNull(messages.poll(5, TimeUnit.SECONDS)) { "Missing RPC notification" }
        try {
            val exact = JsonParser.parseString("""
                {"parent":"/work/app","pattern":"*","recursive":false,"caseSensitivity":"sensitive",
                 "files":["/work/app/package.json"],"structuralPaths":[]}
            """)
            pair.b.sendRequest("files/watch", mapOf("watchId" to 1, "baseDir" to "/work/app", "glob" to "*",
                "eventVersion" to 1, "exact" to exact)).get(5, TimeUnit.SECONDS)
            files.visibility(true)
            var terminal: com.google.gson.JsonObject
            while (true) {
                val message = next()
                if (message.first == "pending" && message.second["terminal"].asBoolean) {
                    terminal = message.second; break
                }
            }
            val generation = terminal["generation"].asLong
            assertTrue(terminal["pending"].asBoolean)
            assertFalse(pair.b.sendRequest("files/releaseObservation", mapOf("generation" to generation - 1))
                .get(5, TimeUnit.SECONDS)!!.asBoolean, "An older validated read cannot release this hold")
            // The host has completed its current validated recovery read; acknowledge that exact hold.
            assertTrue(pair.b.sendRequest("files/releaseObservation", mapOf("generation" to generation))
                .get(5, TimeUnit.SECONDS)!!.asBoolean)
            val recovered = next()
            assertEquals("pending", recovered.first)
            assertFalse(recovered.second["pending"].asBoolean)
            assertEquals(generation, recovered.second["generation"].asLong)
            assertFalse(pair.b.sendRequest("files/releaseObservation", mapOf("generation" to generation))
                .get(5, TimeUnit.SECONDS)!!.asBoolean, "A duplicate release is inert")
            block.set(true)
            access.failRefresh = false
            val written = System.nanoTime()
            access.listener!!(listOf(VFileContentChangeEvent(null, File("/work/app/package.json"), 1, 2)))
            val fence = next()
            assertEquals("pending", fence.first)
            assertTrue(fence.second["pending"].asBoolean)
            assertTrue(fence.second["generation"].asLong > generation)
            assertTrue(sampling.await(1, TimeUnit.SECONDS))
            assertEquals("events", next().first)
            assertTrue(System.nanoTime() - written <= TimeUnit.MILLISECONDS.toNanos(300),
                "Recovery cannot skip fencing or defer native delivery to the 1 s tick")
            assertEquals(1L, release.count, "Delivery must precede the deferred sample")
            assertFalse(pair.b.sendRequest("files/releaseObservation", mapOf("generation" to generation))
                .get(5, TimeUnit.SECONDS)!!.asBoolean, "Old recovery cannot release the new native fence")
        } finally {
            release.countDown()
            Disposer.dispose(parent)
            assertTrue(files.awaitClosed(5))
            assertTrue(files.awaitWorkersStopped(5))
            handlers.close(); pair.close()
        }
    }

    @Test
    fun `native event kinds pass through FileEvents and the real transport barrier before release`() {
        val pair = ConnectedPair()
        val parent = Disposer.newDisposable()
        val access = Access()
        lateinit var handlers: FileWatchHandlers
        val signatures = ConcurrentHashMap<Path, EntrySignature>()
        val initial = EntrySignature(true, "file", 1, 1L, 1L, "id")
        val files = FileEvents(project(), parent, { handlers.observationPending(it) }, access,
            ExactEntryProbe { signatures[it] ?: initial }, barrier = { handlers.observationBarrier() })
        val host = object : HostServices by FakeHost() {
            override fun watchFiles(baseDir: String, glob: String, exact: ExactWatch?, onChange: (FileWatchEvent) -> Unit) =
                files.watchFiles(baseDir, glob, exact, onChange)
        }
        handlers = FileWatchHandlers(pair.a, host)
        handlers.register()
        val delivered = LinkedBlockingQueue<Pair<String, com.google.gson.JsonObject>>()
        pair.b.onNotification("files/didChange") { delivered.add("events" to it!!.asJsonObject) }
        pair.b.onNotification("files/observationPending") { delivered.add("pending" to it!!.asJsonObject) }
        pair.start()
        fun released(): List<Pair<String, com.google.gson.JsonObject>> {
            val messages = mutableListOf<Pair<String, com.google.gson.JsonObject>>()
            while (true) {
                val message = checkNotNull(delivered.poll(5, TimeUnit.SECONDS)) { "Missing refresh settlement" }
                messages.add(message)
                if (message.first == "pending" && !message.second["pending"].asBoolean) return messages
            }
        }
        try {
            val exact = JsonParser.parseString("""
                {"parent":"/work/app","pattern":"*","recursive":false,"caseSensitivity":"sensitive",
                 "files":["/work/app/package.json"],"structuralPaths":["/work/app"]}
            """)
            pair.b.sendRequest("files/watch", mapOf("watchId" to 1, "baseDir" to "/work/app", "glob" to "*",
                "eventVersion" to 1, "exact" to exact)).get(5, TimeUnit.SECONDS)
            assertTrue(access.prepared.await(5, TimeUnit.SECONDS))
            files.visibility(true)
            assertTrue(released().none { it.first == "events" })
            val file = File("/work/app/package.json")
            val directory = File("/work/app")
            val nativeEvents = listOf(
                "change" to VFileContentChangeEvent(null, file, 1, 2),
                "create" to VFileCopyEvent(null, File("/source/package.json"), directory, "package.json"),
                "delete" to VFileDeleteEvent(null, file),
                "move" to VFileMoveEvent(null, file, File("/work/other")),
                "rename" to VFilePropertyChangeEvent(null, file, VirtualFile.PROP_NAME, "package.json", "renamed.json"),
            )
            for ((kind, event) in nativeEvents) {
                access.discovered = listOf(VFileContentChangeEvent(null, File("/work/app/unrelated"), 1, 2), event)
                files.visibility(false); files.visibility(true)
                val messages = released()
                assertEquals(listOf("pending", "pending", "events", "pending"), messages.map { it.first })
                val events = messages.single { it.first == "events" }.second["events"].asJsonArray
                assertEquals(1, events.size())
                val normalized = events.single().asJsonObject
                assertEquals(kind, normalized["kind"].asString)
                if (kind == "move" || kind == "rename") {
                    assertEquals("/work/app/package.json", normalized["oldPath"].asString)
                    assertEquals(if (kind == "move") "/work/other/package.json" else "/work/app/renamed.json", normalized["path"].asString)
                } else assertEquals("/work/app/package.json", normalized["path"].asString)
            }
            // No native event for timestamp-preserving edits still crosses the same RPC path.
            access.discovered = emptyList()
            val watched = Path.of("/work/app/package.json")
            signatures[watched] = initial.copy(ctime = 2L)
            files.visibility(false); files.visibility(true)
            var messages = released()
            assertEquals("events", messages[messages.lastIndex - 1].first)
            assertEquals("change", messages.single { it.first == "events" }.second["events"].asJsonArray.single().asJsonObject["kind"].asString)
            signatures[watched] = initial.copy(ctime = 3L)
            access.discovered = listOf(VFileContentChangeEvent(null, file, 1, 2))
            files.visibility(false); files.visibility(true)
            messages = released()
            assertEquals(1, messages.filter { it.first == "events" }.sumOf { it.second["events"].asJsonArray.size() })
            signatures[watched] = EntrySignature(false)
            access.discovered = emptyList()
            files.visibility(false); files.visibility(true)
            messages = released()
            assertEquals("delete", messages.single { it.first == "events" }.second["events"].asJsonArray.single().asJsonObject["kind"].asString)

        } finally {
            Disposer.dispose(parent)
            assertTrue(files.awaitClosed(5), "The control executor must terminate")
            assertTrue(files.awaitWorkersStopped(5))
            assertNull(access.listener)
            assertEquals(0, access.roots.get())
            handlers.close(); pair.close()
        }
    }

    @Test
    fun `disposing the listener owner cancels a running session and waits for its work`() {
        val parent = Disposer.newDisposable()
        val access = Access().apply { blocked = CountDownLatch(1) }
        val files = FileEvents(project(), parent, {}, access,
            ExactEntryProbe { EntrySignature(true, "file", 1, 2L, 3L, "identity") })
        try {
            val exact = ExactWatch.parse(io.github.azzamaldulaylan.packageawy.rpc.Params.of(JsonParser.parseString("""
                {"parent":"/work/app","pattern":"*","recursive":false,"caseSensitivity":"sensitive",
                 "files":["/work/app/package.json"],"structuralPaths":["/work/app"]}
            """)))
            files.watchFiles(exact.parent, "*", exact) {}.ready.get(5, TimeUnit.SECONDS)
            files.visibility(true)
            assertTrue(access.entered.await(5, TimeUnit.SECONDS))
            Disposer.dispose(parent)
            assertTrue(files.awaitClosed(5))
            assertTrue(files.awaitWorkersStopped(5))
            assertEquals(1, access.cancelled.get())
            assertNull(access.listener)
            assertEquals(0, access.roots.get())
        } finally { access.blocked?.countDown(); Disposer.dispose(parent) }
    }

    @Test
    fun `closing FileEvents directly removes its listener roots and real executors`() {
        val parent = Disposer.newDisposable()
        val access = Access()
        val files = FileEvents(project(), parent, {}, access)
        try {
            files.watchFiles("/work/app", "*", null) {}.ready.get(5, TimeUnit.SECONDS)
            assertTrue(access.roots.get() > 0)
            files.close(); files.close()
            assertTrue(files.awaitClosed(5))
            assertTrue(files.awaitWorkersStopped(5))
            assertNull(access.listener)
            assertEquals(0, access.roots.get())
            assertTrue(files.watchFiles("/late", "*", null) {}.isClosed)
        } finally { Disposer.dispose(parent) }
    }
    @Test
    fun `a disconnected transport cannot acknowledge event delivery`() {
        val pair = ConnectedPair()
        val handlers = FileWatchHandlers(pair.a, FakeHost())
        handlers.register()
        pair.a.close()
        try {
            assertThrows(ExecutionException::class.java) { handlers.observationBarrier().get(5, TimeUnit.SECONDS) }
        } finally { handlers.close(); pair.close() }
    }

    @Test
    fun `a concurrently advanced replacement installs its hold before acknowledgement and old settlement`() {
        val parent = Disposer.newDisposable()
        val oldRefresh = CountDownLatch(1)
        val coveringRefresh = CountDownLatch(1)
        val holdEntered = CountDownLatch(1)
        val installHold = CountDownLatch(1)
        val updates = LinkedBlockingQueue<ObservationUpdate>()
        val access = Access().apply { blocked = oldRefresh }
        fun exact(structural: Boolean) = ExactWatch.parse(io.github.azzamaldulaylan.packageawy.rpc.Params.of(
            JsonParser.parseString("""
                {"parent":"/work/app","pattern":"*","recursive":false,"caseSensitivity":"sensitive",
                 "files":${if (structural) "[]" else "[\"/work/app/package.json\"]"},
                 "structuralPaths":${if (structural) "[\"/work/app/package.json\"]" else "[]"}}
            """)))
        val watch = exact(false)
        val files = FileEvents(project(), parent, { update ->
            if (watch.revision == 1L && update.pending) {
                holdEntered.countDown()
                check(installHold.await(5, TimeUnit.SECONDS))
            }
            updates.add(update)
        }, access, ExactEntryProbe { EntrySignature(true, "file", 1, 2L, 3L, "identity") })
        try {
            files.watchFiles(watch.parent, "*", watch) {}.ready.get(5, TimeUnit.SECONDS)
            files.visibility(true)
            assertEquals(1, access.launched.poll(5, TimeUnit.SECONDS))
            updates.clear()
            val replacement = watch.replace(exact(true))
            assertTrue(holdEntered.await(5, TimeUnit.SECONDS))
            assertEquals(1L, watch.revision)
            assertFalse(replacement.isDone)
            access.blocked = coveringRefresh
            oldRefresh.countDown()
            installHold.countDown()
            replacement.get(5, TimeUnit.SECONDS)
            assertEquals(2, access.launched.poll(5, TimeUnit.SECONDS))
            assertTrue(updates.isNotEmpty())
            assertTrue(updates.all { it.pending }, "Old settlement cannot release an advanced revision")
            coveringRefresh.countDown()
            while (checkNotNull(updates.poll(5, TimeUnit.SECONDS)).pending) { /* Wait for the covering pass. */ }
        } finally {
            installHold.countDown(); oldRefresh.countDown(); coveringRefresh.countDown()
            Disposer.dispose(parent)
            assertTrue(files.awaitClosed(5))
            assertTrue(files.awaitWorkersStopped(5))
        }
    }

    @Test
    fun `FileEvents closes its control owner without waiting for a blocked metadata call`() {
        val parent = Disposer.newDisposable()
        val access = Access()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val updates = CopyOnWriteArrayList<ObservationUpdate>()
        val files = FileEvents(project(), parent, { updates.add(it) }, access, ExactEntryProbe {
            entered.countDown()
            while (release.count > 0) {
                try { release.await() } catch (_: InterruptedException) { /* Native call is still blocked. */ }
            }
            EntrySignature(true, "file", 1, 2L, 3L, "identity")
        })
        try {
            val exact = ExactWatch.parse(io.github.azzamaldulaylan.packageawy.rpc.Params.of(JsonParser.parseString("""
                {"parent":"/work/app","pattern":"*","recursive":false,"caseSensitivity":"sensitive",
                 "files":["/work/app/package.json"],"structuralPaths":["/work/app"]}
            """)))
            files.watchFiles(exact.parent, "*", exact) {}.ready.get(5, TimeUnit.SECONDS)
            files.visibility(true)
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            files.close()
            assertTrue(files.awaitClosed(2))
            assertEquals(1L, release.count)
            assertNull(access.listener)
            assertEquals(0, access.roots.get())
            val before = updates.toList()
            release.countDown()
            assertTrue(files.awaitWorkersStopped(5))
            assertEquals(before, updates)
            assertEquals(0, access.passes.get())
        } finally { release.countDown(); Disposer.dispose(parent) }
    }

    @Test
    fun `retirement and shutdown reject replacement acknowledgements with an unfinished transport barrier`() {
        for (retire in listOf(false, true)) {
            val parent = Disposer.newDisposable()
            val barrier = CompletableFuture<Unit>()
            val hold = CountDownLatch(1)
            val exact = ExactWatch.parse(io.github.azzamaldulaylan.packageawy.rpc.Params.of(JsonParser.parseString("""
                {"parent":"/work/app","pattern":"*","recursive":false,"caseSensitivity":"sensitive",
                 "files":["/work/app/package.json"],"structuralPaths":["/work/app"]}
            """)))
            val files = FileEvents(project(), parent, {
                if (exact.revision == 1L) hold.countDown()
            }, Access(), barrier = { barrier })
            try {
                val registration = files.watchFiles(exact.parent, "*", exact) {}
                registration.ready.get(5, TimeUnit.SECONDS)
                val replacement = exact.replace(exact)
                assertTrue(hold.await(5, TimeUnit.SECONDS))
                assertFalse(replacement.isDone)
                if (retire) registration.close() else files.close()
                assertThrows(CancellationException::class.java) { replacement.get(5, TimeUnit.SECONDS) }
                assertFalse(barrier.isDone)
            } finally {
                files.close()
                assertTrue(files.awaitClosed(5))
                assertTrue(files.awaitWorkersStopped(5))
                barrier.complete(Unit)
                Disposer.dispose(parent)
            }
        }
    }

    @Test
    fun `repeated sidecar sessions retain occupied capacity until stuck metadata calls return`() {
        val release = CountDownLatch(1)
        val threads = ConcurrentHashMap.newKeySet<Thread>()
        val sessions = mutableListOf<FileEvents>()
        val parents = mutableListOf<Disposable>()
        val exact = ExactWatch.parse(io.github.azzamaldulaylan.packageawy.rpc.Params.of(JsonParser.parseString("""
            {"parent":"/work/app","pattern":"*","recursive":false,"caseSensitivity":"sensitive",
             "files":["/work/app/package.json"],"structuralPaths":[]}
        """)))
        try {
            repeat(8) { index ->
                val parent = Disposer.newDisposable().also { parents.add(it) }
                val entered = CountDownLatch(1)
                val terminal = CountDownLatch(1)
                val updates = CopyOnWriteArrayList<ObservationUpdate>()
                val access = Access()
                val files = FileEvents(project(), parent, {
                    updates.add(it)
                    if (it.terminal) terminal.countDown()
                }, access, ExactEntryProbe {
                    threads.add(Thread.currentThread())
                    entered.countDown()
                    while (release.count > 0) {
                        try { release.await() } catch (_: InterruptedException) { /* Still occupies capacity. */ }
                    }
                    EntrySignature(true, "file", 1, 2L, 3L, "identity")
                }).also { sessions.add(it) }
                files.watchFiles(exact.parent, "*", exact) {}.ready.get(5, TimeUnit.SECONDS)
                files.visibility(true)
                if (index < 4) assertTrue(entered.await(5, TimeUnit.SECONDS))
                else {
                    assertTrue(terminal.await(5, TimeUnit.SECONDS), "Exhausted capacity must reach terminal recovery")
                    assertEquals(1L, entered.count, "Restarts cannot create another metadata worker")
                }
                Disposer.dispose(parent)
                assertTrue(files.awaitClosed(2))
                assertEquals(index >= 4, files.awaitWorkersStopped(0))
                assertTrue(updates.all { it.pending })
                assertEquals(0, access.passes.get())
            }
            assertEquals(4, threads.size)
            release.countDown()
            sessions.forEach { assertTrue(it.awaitWorkersStopped(5)) }
            // Capacity becomes available to another session only after the abandoned calls return.
            val parent = Disposer.newDisposable().also { parents.add(it) }
            val access = Access()
            val files = FileEvents(project(), parent, {}, access,
                ExactEntryProbe { EntrySignature(true, "file", 1, 2L, 3L, "identity") }).also { sessions.add(it) }
            files.watchFiles(exact.parent, "*", exact) {}.ready.get(5, TimeUnit.SECONDS)
            files.visibility(true)
            assertEquals(1, access.launched.poll(5, TimeUnit.SECONDS))
        } finally {
            release.countDown()
            parents.forEach { Disposer.dispose(it) }
            sessions.forEach { assertTrue(it.awaitClosed(5)); assertTrue(it.awaitWorkersStopped(5)) }
        }
    }
}
