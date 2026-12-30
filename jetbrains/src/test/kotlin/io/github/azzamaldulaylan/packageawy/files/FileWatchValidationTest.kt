package io.github.azzamaldulaylan.packageawy.files

import io.github.azzamaldulaylan.packageawy.testPath
import io.github.azzamaldulaylan.packageawy.ConnectedPair
import io.github.azzamaldulaylan.packageawy.host.FakeHost
import io.github.azzamaldulaylan.packageawy.rpc.ErrorCodes
import io.github.azzamaldulaylan.packageawy.rpc.JsonRpcConnection
import io.github.azzamaldulaylan.packageawy.rpc.ResponseError
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit

class FileWatchValidationTest {
    @Test
    fun `structured watch IDs are positive safe integers throughout the watch lifetime`() {
        val pair = ConnectedPair()
        val host = FakeHost()
        val errors = LinkedBlockingQueue<Throwable>()
        val connection = JsonRpcConnection(ByteArrayInputStream(byteArrayOf()), ByteArrayOutputStream()) { _, error ->
            if (error != null) errors.add(error)
        }
        val handlers = FileWatchHandlers(pair.a, host)
        val local = FileWatchHandlers(connection, host)
        handlers.register()
        local.register()
        val base = testPath("/work/app")
        val file = testPath("/work/app/package.json")
        val exact = mapOf("parent" to base, "pattern" to "*", "recursive" to false, "caseSensitivity" to "sensitive",
            "files" to listOf(file), "structuralPaths" to emptyList<String>())
        val watch = mapOf("baseDir" to base, "glob" to "*", "eventVersion" to 1, "exact" to exact)
        val messages = LinkedBlockingQueue<com.google.gson.JsonElement>()
        pair.b.onNotification("files/didChange") { messages.add(it!!) }
        pair.start()
        try {
            val id = 9007199254740991L
            pair.b.sendRequest("files/watch", watch + ("watchId" to id)).get(5, TimeUnit.SECONDS)
            for (invalid in listOf("9007199254740991", 0, -1, 1.5, 9007199254740992L)) {
                for ((method, params) in listOf("files/watch" to watch, "files/watchExact" to mapOf("exact" to exact))) {
                    val error = assertThrows(ExecutionException::class.java) {
                        pair.b.sendRequest(method, params + ("watchId" to invalid)).get(5, TimeUnit.SECONDS)
                    }
                    assertEquals(ErrorCodes.INVALID_PARAMS, (error.cause as ResponseError).code)
                }
                for ((method, params) in listOf("files/unwatch" to emptyMap(), "files/watchPaths" to mapOf("paths" to emptyList<String>(), "replace" to true))) {
                    connection.handleBody(JsonRpcConnection.GSON.toJson(mapOf("jsonrpc" to "2.0", "method" to method,
                        "params" to (params + ("watchId" to invalid)))))
                    assertEquals(ErrorCodes.INVALID_PARAMS, (errors.poll() as ResponseError).code)
                }
            }
            pair.b.sendRequest("files/watchExact", mapOf("watchId" to id, "exact" to exact)).get(5, TimeUnit.SECONDS)
            host.fileListeners.single()(FileWatchEvent("change", file))
            val echoed = messages.poll(5, TimeUnit.SECONDS)!!.asJsonObject["watchId"].asJsonPrimitive
            assertTrue(echoed.isNumber)
            assertEquals(id, echoed.asLong)
        } finally {
            local.close()
            connection.close()
            handlers.close()
            pair.close()
        }
    }

    @Test
    fun `malformed cleanup RPCs preserve the existing watch and its evidence`() {
        val pair = ConnectedPair()
        val host = FakeHost()
        val handlers = FileWatchHandlers(pair.a, host)
        val received = LinkedBlockingQueue<com.google.gson.JsonElement>()
        handlers.register()
        pair.a.onRequest("test/barrier") { _, _ -> CompletableFuture.completedFuture(null) }
        pair.b.onNotification("files/didChange") { received.add(it!!) }
        pair.start()
        try {
            pair.b.sendRequest("files/watch", mapOf(
                "watchId" to 1, "baseDir" to testPath("/work/app"), "glob" to "**/*",
                "filter" to mapOf("include" to emptyList<String>(), "excludeDirectories" to listOf("vendor"),
                    "paths" to listOf(testPath("/work/app/vendor/asset"))),
            )).get(5, TimeUnit.SECONDS)
            val invalid = listOf(
                "files/unwatch" to mapOf("watchId" to 1, "extra" to true),
                "files/watchPaths" to mapOf("watchId" to 1, "paths" to emptyList<String>(), "replace" to true, "extra" to true),
                "files/watchPaths" to mapOf("watchId" to 1, "paths" to listOf(testPath("/work/app/valid"), "/bad\u0000path"), "replace" to true),
                "files/watchPaths" to mapOf("watchId" to 1, "paths" to listOf(testPath("/work/app/valid"), "relative"), "replace" to true),
            )
            for ((method, params) in invalid) {
                pair.b.sendNotification(method, params)
                pair.b.sendRequest("test/barrier", emptyMap<String, Any>()).get(5, TimeUnit.SECONDS)
                assertEquals(1, host.fileListeners.size)
                host.fileListeners.single()(FileWatchEvent("change", testPath("/work/app/vendor/asset")))
                val message = received.poll(5, TimeUnit.SECONDS)
                assertNotNull(message, "$method $params retired evidence")
                assertEquals(testPath("/work/app/vendor/asset"), message!!.asJsonObject["paths"].asJsonArray.single().asString)
            }
        } finally { handlers.close(); pair.close() }
    }

    @Test
    fun `cleanup rejects unknown fields and validates paths even for unknown watch ids`() {
        val errors = LinkedBlockingQueue<Throwable>()
        val host = FakeHost()
        val connection = JsonRpcConnection(ByteArrayInputStream(byteArrayOf()), ByteArrayOutputStream()) { _, error ->
            if (error != null) errors.add(error)
        }
        val handlers = FileWatchHandlers(connection, host)
        handlers.register()
        fun notify(method: String, params: Map<String, Any>) = connection.handleBody(JsonRpcConnection.GSON.toJson(mapOf(
            "jsonrpc" to "2.0", "method" to method, "params" to params,
        )))
        try {
            connection.handleBody(JsonRpcConnection.GSON.toJson(mapOf(
                "jsonrpc" to "2.0", "id" to 1, "method" to "files/watch", "params" to mapOf(
                    "watchId" to 1, "baseDir" to testPath("/work/app"), "glob" to "package.json",
                ),
            )))
            val invalid = listOf(
                "files/unwatch" to mapOf("watchId" to 1, "extra" to true),
                "files/unwatch" to mapOf("watchId" to 999, "extra" to true),
                "files/watchPaths" to mapOf("watchId" to 1, "paths" to emptyList<String>(), "replace" to true, "extra" to true),
                "files/watchPaths" to mapOf("watchId" to 999, "paths" to 5, "replace" to true),
                "files/watchPaths" to mapOf("watchId" to 999, "paths" to listOf("relative"), "replace" to true),
                "files/watchPaths" to mapOf("watchId" to 999, "paths" to listOf("/bad\u0000path"), "replace" to true),
                "files/watchPaths" to mapOf("watchId" to 999, "paths" to emptyList<String>(), "replace" to "true"),
            )
            for ((method, params) in invalid) {
                notify(method, params)
                val error = errors.poll()
                assertInstanceOf(ResponseError::class.java, error, "$method $params")
                assertEquals(ErrorCodes.INVALID_PARAMS, (error as ResponseError).code)
                assertEquals(listOf("${testPath("/work/app")}|package.json"), host.openWatches.toList())
            }
            // A fully valid update or cleanup for a missing id remains harmless.
            notify("files/watchPaths", mapOf("watchId" to 999, "paths" to listOf(testPath("/work/app/file")), "replace" to true))
            notify("files/unwatch", mapOf("watchId" to 999))
            assertTrue(errors.isEmpty())
            notify("files/unwatch", mapOf("watchId" to 1))
            assertTrue(host.openWatches.isEmpty())
        } finally { handlers.close(); connection.close() }
    }
}
