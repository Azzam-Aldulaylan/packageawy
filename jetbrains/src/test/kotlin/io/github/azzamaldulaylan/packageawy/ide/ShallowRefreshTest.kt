package io.github.azzamaldulaylan.packageawy.ide

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.concurrent.*

class ShallowRefreshTest {
    @Test
    fun `selection finishes before launch and failure always settles on the real worker`() {
        val worker = Executors.newSingleThreadExecutor()
        try {
            for (failure in listOf("none", "selection", "launch")) {
                val order = CopyOnWriteArrayList<String>()
                val result = CompletableFuture<Boolean>()
                val pass = runShallowRefresh(worker, { cancelled ->
                    assertFalse(cancelled())
                    order.add("select")
                    if (failure == "selection") error("Selection unavailable")
                    object : SelectedRefresh {
                        override fun launch() {
                            order.add("launch")
                            if (failure == "launch") error("Refresh unavailable")
                        }
                        override fun close() { order.add("cancel") }
                    }
                }, { order.add("settle"); result.complete(it) })
                assertEquals(failure == "none", result.get(5, TimeUnit.SECONDS))
                assertTrue(pass.stopped)
                assertEquals(if (failure == "selection") listOf("select", "settle") else listOf("select", "launch", "settle"), order)
            }
        } finally { worker.shutdownNow(); assertTrue(worker.awaitTermination(5, TimeUnit.SECONDS)) }
    }

    @Test
    fun `active session cancellation waits for launch to return before acknowledging termination`() {
        val worker = Executors.newSingleThreadExecutor()
        val entered = CountDownLatch(1)
        val cancelled = CountDownLatch(1)
        val release = CountDownLatch(1)
        val result = CompletableFuture<Boolean>()
        try {
            val pass = runShallowRefresh(worker, {
                object : SelectedRefresh {
                    override fun launch() { entered.countDown(); check(release.await(5, TimeUnit.SECONDS)) }
                    override fun close() { cancelled.countDown() }
                }
            }, { result.complete(it) })
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            pass.close()
            assertTrue(cancelled.await(5, TimeUnit.SECONDS))
            assertFalse(pass.stopped)
            assertFalse(result.isDone)
            release.countDown()
            assertFalse(result.get(5, TimeUnit.SECONDS))
            assertTrue(pass.stopped)
        } finally { release.countDown(); worker.shutdownNow(); assertTrue(worker.awaitTermination(5, TimeUnit.SECONDS)) }
    }

    @Test
    fun `cancellation before dispatch skips selection and session creation`() {
        val queued = ArrayDeque<Runnable>()
        var selected = false
        val result = CompletableFuture<Boolean>()
        val pass = runShallowRefresh(Executor { queued.add(it) }, {
            selected = true
            error("Selection must not run")
        }, { result.complete(it) })
        pass.close()
        queued.removeFirst().run()
        assertFalse(selected)
        assertFalse(result.get())
        assertTrue(pass.stopped)
    }
}
