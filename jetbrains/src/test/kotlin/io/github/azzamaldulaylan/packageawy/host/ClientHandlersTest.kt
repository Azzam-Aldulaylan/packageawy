package io.github.azzamaldulaylan.packageawy.host

import io.github.azzamaldulaylan.packageawy.testPath
import com.google.gson.JsonElement
import com.google.gson.JsonPrimitive
import io.github.azzamaldulaylan.packageawy.ConnectedPair
import io.github.azzamaldulaylan.packageawy.files.FileWatchEvent
import io.github.azzamaldulaylan.packageawy.rpc.ErrorCodes
import io.github.azzamaldulaylan.packageawy.rpc.ResponseError
import io.github.azzamaldulaylan.packageawy.storage.StateFile
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.junit.jupiter.api.io.TempDir

class ClientHandlersTest {
    @TempDir
    lateinit var dir: Path

    private val pair = ConnectedPair()
    private val host = FakeHost()
    private val executor = Executors.newCachedThreadPool()
    private lateinit var workspace: StateFile
    private lateinit var global: StateFile
    private lateinit var handlers: ClientHandlers
    private val sidecar get() = pair.b
    private val notifications = LinkedBlockingQueue<Pair<String, JsonElement?>>()

    @BeforeEach
    fun setUp() {
        workspace = StateFile(dir.resolve("workspace.json"))
        global = StateFile(dir.resolve("global.json"))
        handlers = ClientHandlers(pair.a, host, workspace, global, executor)
        handlers.register()
        for (method in listOf("files/didChange", "git/didChangeHead", "progress/cancel", "process/didExit", "window/promptOpened")) {
            sidecar.onNotification(method) { notifications.add(method to it) }
        }
        pair.start()
    }

    @AfterEach
    fun tearDown() {
        handlers.close()
        pair.close()
        executor.shutdownNow()
    }

    private fun call(method: String, params: Any?): JsonElement? = sidecar.sendRequest(method, params).get(5, TimeUnit.SECONDS)

    private fun errorOf(method: String, params: Any?): Int {
        val error = assertThrows<ExecutionException> { call(method, params) }
        return (error.cause as ResponseError).code
    }

    private fun nextEvent(): String = host.events.poll(5, TimeUnit.SECONDS) ?: error("No event")

    @Test
    fun `storage update writes the right scope and deletes on null`() {
        call("storage/update", mapOf("scope" to "workspace", "key" to "k", "value" to mapOf("a" to 1)))
        call("storage/update", mapOf("scope" to "global", "key" to "g", "value" to true))
        assertEquals(1, workspace.get("k")!!.asJsonObject["a"].asInt)
        assertEquals(JsonPrimitive(true), global.get("g"))
        call("storage/update", mapOf("scope" to "workspace", "key" to "k", "value" to null))
        assertNull(workspace.get("k"))
        assertEquals(ErrorCodes.INVALID_PARAMS, errorOf("storage/update", mapOf("scope" to "machine", "key" to "k")))
    }

    @Test
    fun `settings update stores only validated verification scripts`() {
        assertNull(call("settings/update", mapOf("key" to "upgrade.verificationScripts", "value" to listOf("build", "test"))))
        assertEquals("remember:build|test", nextEvent())

        val invalid = listOf(
            mapOf("key" to "upgrade.ignoreScripts", "value" to false),
            mapOf("key" to "upgrade.verificationScripts", "value" to "build"),
            mapOf("key" to "upgrade.verificationScripts", "value" to listOf("--help")),
            mapOf("key" to "upgrade.verificationScripts", "value" to listOf("a b")),
            mapOf("key" to "upgrade.verificationScripts", "value" to listOf("build", "build")),
            mapOf("key" to "upgrade.verificationScripts", "value" to (1..9).map { "s$it" }),
            mapOf("key" to "upgrade.verificationScripts", "value" to listOf(1)),
            mapOf("value" to listOf("build")),
        )
        for (params in invalid) assertEquals(ErrorCodes.INVALID_PARAMS, errorOf("settings/update", params), params.toString())
        assertTrue(host.events.isEmpty())
    }

    @Test
    fun `settings update is refused for an untrusted project`() {
        host.trusted = false
        assertEquals(
            ErrorCodes.INVALID_REQUEST,
            errorOf("settings/update", mapOf("key" to "upgrade.verificationScripts", "value" to listOf("build"))),
        )
        assertTrue(host.events.isEmpty())
    }

    @Test
    fun `files find returns absolute paths`() {
        Files.writeString(dir.resolve("package.json"), "{}")
        val folder = mapOf("id" to dir.toUri().toString(), "name" to "x", "path" to dir.toString())
        val result = call("files/find", mapOf("folder" to folder, "dir" to "", "include" to "**/package.json", "exclude" to ""))!!
        assertEquals(listOf(dir.resolve("package.json").toString()), result.asJsonArray.map { it.asString })
    }

    @Test
    fun `relative paths are rejected`() {
        val folder = mapOf("id" to "x", "name" to "x", "path" to "relative/dir")
        assertEquals(
            ErrorCodes.INVALID_PARAMS,
            errorOf("files/find", mapOf("folder" to folder, "dir" to "", "include" to "**", "exclude" to "")),
        )
    }

    @Test
    fun `stat and read`() {
        val file = dir.resolve("a.txt")
        Files.writeString(file, "hello")
        assertEquals(5, call("files/stat", mapOf("path" to file.toString()))!!.asJsonObject["size"].asInt)
        val data = call("files/read", mapOf("path" to file.toString()))!!.asString
        assertEquals("hello", String(java.util.Base64.getDecoder().decode(data)))
    }

    @Test
    fun `file watch forwards changes with its id and unwatch disposes`() {
        call("files/watch", mapOf("watchId" to 7, "baseDir" to dir.toString(), "glob" to "*.json", "eventVersion" to 1))
        assertEquals("watch:*.json", nextEvent())
        host.fileListeners.single().invoke(FileWatchEvent("change", testPath("/x/package.json")))
        val (method, params) = notifications.poll(5, TimeUnit.SECONDS)!!
        assertEquals("files/didChange", method)
        assertEquals(7, params!!.asJsonObject["watchId"].asInt)
        assertEquals(1, params.asJsonObject["eventVersion"].asInt)
        assertEquals(testPath("/x/package.json"), params.asJsonObject["paths"].asJsonArray.single().asString)
        sidecar.sendNotification("files/unwatch", mapOf("watchId" to 7))
        assertEquals("unwatch:*.json", nextEvent())
    }

    @Test
    fun `integer ids are accepted and echoed as integers`() {
        call("files/watch", mapOf("watchId" to 12, "baseDir" to dir.toString(), "glob" to "*.json"))
        nextEvent()
        host.fileListeners.single().invoke(FileWatchEvent("change", testPath("/x/a.json")))
        val (_, params) = notifications.poll(5, TimeUnit.SECONDS)!!
        assertTrue(params!!.asJsonObject["watchId"].asJsonPrimitive.isNumber)
        assertEquals(12, params.asJsonObject["watchId"].asInt)
        sidecar.sendNotification("files/unwatch", mapOf("watchId" to 12))
        assertEquals("unwatch:*.json", nextEvent())
        sidecar.sendNotification("progress/start", mapOf("progressId" to 3, "title" to "Scan", "cancellable" to true))
        assertEquals("progress-start:3:Scan", nextEvent())
    }

    @Test
    fun `git head watch answers whether HEAD is observable`() {
        assertEquals(JsonPrimitive(true), call("git/watchHead", mapOf("watchId" to "g", "projectPath" to dir.toString())))
        host.hasRepository = false
        assertEquals(JsonPrimitive(false), call("git/watchHead", mapOf("watchId" to "h", "projectPath" to dir.toString())))
    }

    @Test
    fun `close disposes every watch`() {
        call("files/watch", mapOf("watchId" to 1, "baseDir" to dir.toString(), "glob" to "a"))
        call("files/watch", mapOf("watchId" to 2, "baseDir" to dir.toString(), "glob" to "b"))
        handlers.close()
        assertTrue(host.openWatches.isEmpty())
    }

    @Test
    fun `modal returns the chosen action or null`() {
        host.modalAnswer = "Upgrade"
        assertEquals("Upgrade", call("window/showModal", mapOf("message" to "Sure?", "detail" to "d", "actions" to listOf("Upgrade")))!!.asString)
        assertEquals("modal:Sure?:Upgrade", nextEvent())
        host.modalAnswer = null
        assertNull(call("window/showModal", mapOf("message" to "Sure?", "detail" to "", "actions" to listOf("Upgrade"))))
    }

    @Test
    fun `quick pick returns an index and drops out of range answers`() {
        val params = mapOf(
            "items" to listOf(mapOf("label" to "a"), mapOf("label" to "b", "description" to "second")),
            "options" to mapOf("title" to "Pick", "placeholder" to "", "matchOnDescription" to true, "matchOnDetail" to false),
        )
        host.pickAnswer = 1
        assertEquals(1, call("window/showQuickPick", params)!!.asInt)
        assertEquals("pick:a|b:Pick", nextEvent())
        host.pickAnswer = 7
        assertNull(call("window/showQuickPick", params))
    }

    @Test
    fun `quick pick announces its identity only after the IDE confirms it opened`() {
        host.holdQuickPick = true
        host.confirmQuickPick = false
        val params = mapOf("promptId" to "prompt", "items" to listOf(mapOf("label" to "a")), "options" to mapOf("title" to "", "placeholder" to ""))
        val future: CompletableFuture<JsonElement?> = sidecar.sendRequest("window/showQuickPick", params)
        nextEvent()
        assertNull(notifications.poll())
        host.quickPickOpened!!.invoke()
        val (method, value) = notifications.poll(5, TimeUnit.SECONDS)!!
        assertEquals("window/promptOpened", method)
        assertEquals("prompt", value!!.asJsonObject["promptId"].asString)
        sidecar.sendNotification("\$/cancelRequest", mapOf("id" to 1))
        assertNull(future.get(5, TimeUnit.SECONDS))
    }

    @Test
    fun `cancelling a quick pick closes it and answers null`() {
        host.holdQuickPick = true
        val params = mapOf("items" to listOf(mapOf("label" to "a")), "options" to mapOf("title" to "", "placeholder" to ""))
        val future: CompletableFuture<JsonElement?> = sidecar.sendRequest("window/showQuickPick", params)
        nextEvent()
        sidecar.sendNotification("\$/cancelRequest", mapOf("id" to 1))
        assertEquals("pick-cancelled", nextEvent())
        assertNull(future.get(5, TimeUnit.SECONDS))
    }

    @Test
    fun `process start reports the exit code`() {
        val java = ProcessHandle.current().info().command().orElseThrow()
        call(
            "process/start",
            mapOf(
                "processId" to 1, "executable" to java, "args" to listOf("-version"), "cwd" to dir.toString(),
                "title" to "t", "scope" to "s",
            ),
        )
        val (method, params) = notifications.poll(30, TimeUnit.SECONDS)!!
        assertEquals("process/didExit", method)
        assertEquals(1L, params!!.asJsonObject["processId"].asLong)
        assertEquals(0, params.asJsonObject["exitCode"].asInt)
    }

    @Test
    fun `only an acknowledged zero exit closes its console once`() {
        for (code in listOf(0, 1)) {
            host.immediateProcessExit = code
            call("process/start", mapOf("processId" to code + 1, "executable" to "npm", "args" to listOf("install"),
                "cwd" to dir.toString(), "title" to "t", "scope" to "p$code"))
            assertEquals("process:npm:install:p$code", nextEvent())
            assertEquals("process/didExit", notifications.poll(5, TimeUnit.SECONDS)?.first)
            assertTrue(host.events.isEmpty())
            repeat(2) { sidecar.sendNotification("process/succeeded", mapOf("processId" to code + 1)) }
            // A request is a barrier for the preceding notifications.
            call("files/stat", mapOf("path" to dir.toString()))
            if (code == 0) assertEquals("process-closed:p0", nextEvent())
            assertTrue(host.events.isEmpty())
        }
    }

    @Test
    fun `repeated verification releases completed handles without closing consoles`() {
        host.immediateProcessExit = 0
        repeat(25) { index ->
            val id = index + 1
            call("process/start", mapOf("processId" to id, "executable" to "npm", "args" to listOf("run", "test"),
                "cwd" to dir.toString(), "title" to "Verify test", "scope" to "test"))
            nextEvent()
            notifications.poll(5, TimeUnit.SECONDS)
            assertEquals(1, handlers.retainedProcessCount)
            repeat(2) { sidecar.sendNotification("process/release", mapOf("processId" to id)) }
            sidecar.sendNotification("process/succeeded", mapOf("processId" to id))
            call("files/stat", mapOf("path" to dir.toString()))
            assertEquals(0, handlers.retainedProcessCount)
            assertTrue(host.consoleDisposals.isEmpty())
            assertTrue(host.events.isEmpty(), "Releasing verification must keep its console open")
        }
    }

    @Test
    fun `manual console disposal releases completed handles before settlement`() {
        host.immediateProcessExit = 0
        call("process/start", mapOf("processId" to 1, "executable" to "npm", "args" to listOf("install"),
            "cwd" to dir.toString(), "title" to "t", "scope" to "s"))
        nextEvent()
        notifications.poll(5, TimeUnit.SECONDS)
        assertEquals(1, handlers.retainedProcessCount)
        host.consoleDisposals.single().invoke()
        assertEquals(0, handlers.retainedProcessCount)
        assertTrue(host.consoleDisposals.isEmpty())
        sidecar.sendNotification("process/succeeded", mapOf("processId" to 1))
        call("files/stat", mapOf("path" to dir.toString()))
        assertTrue(host.events.isEmpty())
    }

    @Test
    fun `console disposal during a run prevents retention when it later exits zero`() {
        host.holdProcess = true
        call("process/start", mapOf("processId" to 1, "executable" to "npm", "args" to listOf("install"),
            "cwd" to dir.toString(), "title" to "t", "scope" to "s"))
        nextEvent()
        host.consoleDisposals.single().invoke()
        assertTrue(host.consoleDisposals.isEmpty())
        assertTrue(host.events.isEmpty(), "Disposal cleanup must not stop the process")
        host.processExits.single().invoke(0)
        notifications.poll(5, TimeUnit.SECONDS)
        assertEquals(0, handlers.retainedProcessCount)
        sidecar.sendNotification("process/succeeded", mapOf("processId" to 1))
        call("files/stat", mapOf("path" to dir.toString()))
        assertTrue(host.events.isEmpty())
    }

    @Test
    fun `release during a run keeps its stop handle and prevents later retention`() {
        host.holdProcess = true
        call("process/start", mapOf("processId" to 1, "executable" to "npm", "args" to listOf("install"),
            "cwd" to dir.toString(), "title" to "t", "scope" to "s"))
        nextEvent()
        sidecar.sendNotification("process/release", mapOf("processId" to 1))
        sidecar.sendNotification("process/terminate", mapOf("processId" to 1))
        assertEquals("process-stopped:s", nextEvent())
        host.processExits.single().invoke(0)
        notifications.poll(5, TimeUnit.SECONDS)
        assertEquals(0, handlers.retainedProcessCount)
        sidecar.sendNotification("process/succeeded", mapOf("processId" to 1))
        call("files/stat", mapOf("path" to dir.toString()))
        assertTrue(host.events.isEmpty())
    }

    @Test
    fun `terminate and restart discard successful console identity`() {
        host.immediateProcessExit = 0
        for (id in listOf(1, 2)) {
            call("process/start", mapOf("processId" to id, "executable" to "npm", "args" to listOf("install"),
                "cwd" to dir.toString(), "title" to "t", "scope" to "p$id"))
            nextEvent()
            notifications.poll(5, TimeUnit.SECONDS)
        }
        sidecar.sendNotification("process/terminate", mapOf("processId" to 1))
        call("files/stat", mapOf("path" to dir.toString()))
        sidecar.sendNotification("process/succeeded", mapOf("processId" to 1))
        call("files/stat", mapOf("path" to dir.toString()))
        assertTrue(host.events.isEmpty())
        handlers.close()
        sidecar.sendNotification("process/succeeded", mapOf("processId" to 2))
        call("files/stat", mapOf("path" to dir.toString()))
        assertTrue(host.events.isEmpty())
    }

    @Test
    fun `terminate stops only the matching late process once`() {
        host.holdProcess = true
        for (id in listOf(1, 2)) {
            call("process/start", mapOf("processId" to id, "executable" to "npm", "args" to listOf("install"),
                "cwd" to dir.toString(), "title" to "t", "scope" to "p$id"))
            assertEquals("process:npm:install:p$id", nextEvent())
        }
        sidecar.sendNotification("process/terminate", mapOf("processId" to 1))
        assertEquals("process-stopped:p1", nextEvent())
        sidecar.sendNotification("process/terminate", mapOf("processId" to 1))
        sidecar.sendNotification("process/terminate", mapOf("processId" to 2))
        assertEquals("process-stopped:p2", nextEvent())
    }

    @Test
    fun `process ids reject coercion and duplicate active launches`() {
        host.holdProcess = true
        fun start(id: Any) = mapOf("processId" to id, "executable" to "npm", "args" to listOf("install"),
            "cwd" to dir.toString(), "title" to "t", "scope" to "p$id")
        call("process/start", start(1))
        assertEquals("process:npm:install:p1", nextEvent())
        for (id in listOf(1.9, "1", 0, -1, 9007199254740992L, true)) {
            assertEquals(ErrorCodes.INVALID_PARAMS, errorOf("process/start", start(id)), id.toString())
            sidecar.sendNotification("process/terminate", mapOf("processId" to id))
        }
        assertEquals(ErrorCodes.INVALID_PARAMS, errorOf("process/start", start(1)))
        // A request after the notifications is a barrier on the connection's reader.
        call("process/start", start(9007199254740991L))
        assertEquals("process:npm:install:p9007199254740991", nextEvent())
        assertTrue(host.events.isEmpty())
        sidecar.sendNotification("process/terminate", mapOf("processId" to 1))
        assertEquals("process-stopped:p1", nextEvent())
        call("process/start", start(1))
        assertEquals("process:npm:install:p1", nextEvent())
    }

    @Test
    fun `process start failure is an error response`() {
        host.failProcessStart = true
        val params = mapOf("processId" to 1, "executable" to "x", "args" to listOf<String>(), "cwd" to dir.toString(), "title" to "t", "scope" to "s")
        assertEquals(ErrorCodes.INTERNAL_ERROR, errorOf("process/start", params))
    }

    @Test
    fun `notifications reach the host`() {
        // This request needs a native absolute path on every OS.
        val file = dir.resolve("b.json").toString()
        sidecar.sendNotification("progress/start", mapOf("progressId" to "p", "title" to "Scanning"))
        sidecar.sendNotification("progress/report", mapOf("progressId" to "p", "message" to "half", "increment" to 50))
        sidecar.sendNotification("progress/end", mapOf("progressId" to "p"))
        sidecar.sendNotification("window/openFile", mapOf("path" to file, "position" to mapOf("line" to 3, "column" to 4)))
        sidecar.sendNotification("window/openSettings", mapOf("key" to "upgrade.ignoreScripts"))
        sidecar.sendNotification("webview/postMessage", mapOf("message" to mapOf("status" to "loading")))
        sidecar.sendNotification("webview/reveal", emptyMap<String, Any>())
        assertEquals("progress-start:p:Scanning", nextEvent())
        assertEquals("progress-report:p:half:50.0", nextEvent())
        assertEquals("progress-end:p", nextEvent())
        assertEquals("openFile:$file:3:4", nextEvent())
        assertEquals("openSettings:upgrade.ignoreScripts", nextEvent())
        assertEquals("""webview:{"status":"loading"}""", nextEvent())
        assertEquals("reveal", nextEvent())
    }

    @Test
    fun `messages map severities`() {
        sidecar.sendNotification("window/showMessage", mapOf("severity" to "warning", "message" to "careful"))
        sidecar.sendNotification("window/showMessage", mapOf("severity" to "loud", "message" to "ignored"))
        sidecar.sendNotification("window/showMessage", mapOf("severity" to "error", "message" to "bad"))
        assertEquals(Severity.WARNING to "careful", host.messages.poll(5, TimeUnit.SECONDS))
        assertEquals(Severity.ERROR to "bad", host.messages.poll(5, TimeUnit.SECONDS))
    }

    @Test
    fun `only web and mail links open externally`() {
        assertTrue(ClientHandlers.isAllowedExternalUrl("https://www.npmjs.com/package/react"))
        assertTrue(ClientHandlers.isAllowedExternalUrl("http://example.com"))
        assertFalse(ClientHandlers.isAllowedExternalUrl("file:///etc/passwd"))
        assertFalse(ClientHandlers.isAllowedExternalUrl("javascript:alert(1)"))
        assertFalse(ClientHandlers.isAllowedExternalUrl("not a url"))
        sidecar.sendNotification("window/openExternal", mapOf("url" to "file:///etc/passwd"))
        sidecar.sendNotification("window/openExternal", mapOf("url" to "https://example.com"))
        assertEquals("openExternal:https://example.com", nextEvent())
    }
    @Test
    fun `failed process reveal uses exact id and returns false after disposal or release`() {
        for (release in listOf(false, true)) {
            val id = if (release) 901 else 900
            host.immediateProcessExit = 7
            call("process/start", mapOf("processId" to id, "executable" to "npm", "args" to listOf("run", "test"),
                "cwd" to dir.toString(), "title" to "test", "scope" to "p$id"))
            assertEquals("process:npm:run test:p$id", nextEvent())
            assertEquals("process/didExit", notifications.poll(5, TimeUnit.SECONDS)?.first)
            assertTrue(call("process/reveal", mapOf("processId" to id))!!.asBoolean)
            assertEquals("process-revealed:p$id", nextEvent())
            if (release) sidecar.sendNotification("process/release", mapOf("processId" to id))
            else host.consoleDisposals.single().invoke()
            assertFalse(call("process/reveal", mapOf("processId" to id))!!.asBoolean)
            assertTrue(host.events.isEmpty())
            assertEquals(0, handlers.retainedProcessCount)
        }
        assertFalse(call("process/reveal", mapOf("processId" to 999))!!.asBoolean)
        assertThrows<ExecutionException> { call("process/reveal", mapOf("processId" to -1)) }
    }

}
