package io.github.azzamaldulaylan.packageawy.files

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

class RpcFileWatchTest {
    @Test
    fun `directory membership includes descendants and ancestors until evidence is retired`() {
        val scheduler = Executors.newSingleThreadScheduledExecutor()
        val gate = CountDownLatch(1)
        scheduler.execute { gate.await() }
        val batches = LinkedBlockingQueue<List<String>>()
        val watch = RpcFileWatch("/work/app", listOf(Glob("**/*.ts")), setOf("vendor"),
            emptyList(), scheduler) { batches.add(it) }
        try {
            watch.updatePaths(listOf("/work/app/vendor/locales.ts"), false)
            val relevant = listOf("/work/app/vendor/locales.ts/nested/new.txt", "/work/app/vendor")
            relevant.forEach(watch::onPath)
            gate.countDown()
            assertEquals(relevant, batches.poll(5, TimeUnit.SECONDS))
            watch.updatePaths(emptyList(), true)
            watch.onPath("/work/app/vendor/locales.ts/nested/new.txt")
            watch.onPath("/work/app/vendor/locales.ts-other/new.txt")
            watch.onPath("/work/app/after.ts")
            assertEquals(listOf("/work/app/after.ts"), batches.poll(5, TimeUnit.SECONDS))
            assertTrue(batches.isEmpty())
        } finally {
            gate.countDown()
            watch.close()
            scheduler.shutdownNow()
        }
    }

    @Test
    fun `folder move and rename paths survive filename globs without filesystem lookups`() {
        val scheduler = Executors.newSingleThreadScheduledExecutor()
        val gate = CountDownLatch(1)
        scheduler.execute { gate.await() }
        val batches = LinkedBlockingQueue<List<String>>()
        val watch = RpcFileWatch("/work/app", listOf(Glob("**/*.ts")), setOf("vendor"),
            listOf("/work/app/vendor/pkg/asset.svg"), scheduler) { batches.add(it) }
        try {
            val relevant = listOf("/work/app/src", "/work/app/moved/src", "/work/app/src.v2",
                "/work/app/assets.json/nested", "/work/app/vendor/pkg", "/work/app")
            relevant.forEach(watch::onPath)
            watch.onPath("/work/outside")
            gate.countDown()
            assertEquals(relevant, batches.poll(5, TimeUnit.SECONDS))
        } finally {
            gate.countDown()
            watch.close()
            scheduler.shutdownNow()
        }
    }

    @Test
    fun `filter source output before RPC and retain only current tracked misses`() {
        val scheduler = Executors.newSingleThreadScheduledExecutor()
        val gate = CountDownLatch(1)
        scheduler.execute { gate.await() }
        val batches = LinkedBlockingQueue<List<String>>()
        val watch = RpcFileWatch("/work/app", listOf(Glob("**/*.ts"), Glob(".babelrc")),
            setOf("node_modules", "vendor", "dist"), listOf("/work/app/vendor/asset.svg"), scheduler) { batches.add(it) }
        try {
            repeat(1000) {
                listOf("dist/debug.log", "dist/README.md", "dist/generated/output.json", "node_modules/pkg/index.ts",
                    "src/main.ts", ".babelrc", "vendor/asset.svg").forEach { watch.onPath("/work/app/$it") }
            }
            watch.updatePaths(listOf("/work/app/vendor/missing"), false)
            watch.onPath("/work/app/vendor/missing")
            watch.onPath("/outside/main.ts")
            gate.countDown()
            assertEquals(listOf("/work/app/src/main.ts", "/work/app/.babelrc", "/work/app/vendor/asset.svg",
                "/work/app/vendor/missing"), batches.poll(5, TimeUnit.SECONDS))
            watch.updatePaths(emptyList(), true)
            watch.onPath("/work/app/vendor/missing")
            watch.onPath("/work/app/vendor/asset.svg")
            watch.onPath("/work/app/src/after.ts")
            assertEquals(listOf("/work/app/src/after.ts"), batches.poll(5, TimeUnit.SECONDS))
            assertTrue(batches.isEmpty())
        } finally {
            gate.countDown()
            watch.close()
            scheduler.shutdownNow()
        }
    }

    @Test
    fun `large event batches are bounded and unwatch cancels queued delivery`() {
        val scheduler = Executors.newSingleThreadScheduledExecutor()
        val gate = CountDownLatch(1)
        scheduler.execute { gate.await() }
        val batches = LinkedBlockingQueue<List<String>>()
        val watch = RpcFileWatch("/work/app", null, emptySet(), emptyList(), scheduler) { batches.add(it) }
        try {
            repeat(600) { watch.onPath("/work/app/$it.ts") }
            gate.countDown()
            val received = (1..3).map { batches.poll(5, TimeUnit.SECONDS)!! }
            assertEquals(listOf(256, 256, 88), received.map { it.size })
            assertEquals(600, received.flatten().distinct().size)
            val blocked = CountDownLatch(1)
            scheduler.execute { blocked.await() }
            var closed = false
            watch.attach(AutoCloseable { closed = true })
            watch.onPath("/work/app/late.ts")
            watch.close()
            watch.onPath("/work/app/after-close.ts")
            blocked.countDown()
            scheduler.submit {}.get(5, TimeUnit.SECONDS)
            assertTrue(closed)
            assertTrue(batches.isEmpty())
        } finally {
            gate.countDown()
            watch.close()
            scheduler.shutdownNow()
        }
    }
}
