package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Regression test for the silent lost-write bug in `ScriptExecutor`.
 *
 * Rhino scopes are not thread-safe, and concurrent access drops writes with **no
 * exception** — measured at 33826 of 40000 on this device before the fix. The
 * runtime relies on exactly that pattern: `ProotRuntime` delivers its progress
 * callbacks from a thread it creates while the main thread independently calls
 * script callbacks for taps and lifecycle events.
 *
 * Every entry point in `ScriptExecutor` now takes a lock, so this drives those
 * entry points from two threads the way production does and requires that no
 * update is lost.
 */
@RunWith(AndroidJUnit4::class)
class ScriptExecutorConcurrencyTest {

    private lateinit var ctx: Context

    @Before
    fun setUp() {
        ctx = InstrumentationRegistry.getInstrumentation().targetContext
    }

    /**
     * A real [ScriptExecutor] with a counting script loaded through the public
     * `loadFile` entry point, so this exercises the same code path production
     * uses rather than a hand-built scope.
     */
    private fun newExecutor(): ScriptExecutor {
        val script = java.io.File(ctx.cacheDir, "concurrency-probe.js")
        script.writeText(
            """
            var seen = 0;
            function record(tag) { seen = seen + 1; return seen; }
            function count() { return seen; }
            """.trimIndent(),
        )
        val executor = ScriptExecutor(ctx)
        executor.loadFile(script, "concurrency-probe.js")
        return executor
    }

    /**
     * Two threads calling `callReturns` on one executor.
     *
     * Production shape: a background drain loop plus the main thread.
     */
    @Test
    fun concurrentCallbacksDoNotLoseUpdates() {
        val executor = newExecutor()
        val perThread = 3000
        val threads = 4
        val go = CountDownLatch(1)
        val done = CountDownLatch(threads)
        val errors = AtomicInteger()

        repeat(threads) { index ->
            Thread {
                try {
                    go.await()
                    for (i in 0 until perThread) {
                        executor.callReturns("record", "t$index-$i")
                    }
                } catch (t: Throwable) {
                    errors.incrementAndGet()
                } finally {
                    done.countDown()
                }
            }.start()
        }
        go.countDown()
        assertTrue("workers did not finish", done.await(120, TimeUnit.SECONDS))

        val total = (executor.callReturns("count") as? Number)?.toInt()
        println(
            "executor concurrency: expected=${perThread * threads} actual=$total " +
                "errors=${errors.get()}"
        )
        assertEquals("an exception escaped", 0, errors.get())
        assertEquals(
            "concurrent script callbacks lost updates",
            perThread * threads,
            total,
        )
    }

    /** Sequential calls must still work (guards against a lock that deadlocks). */
    @Test
    fun sequentialCallbacksStillWork() {
        val executor = newExecutor()
        repeat(50) { executor.callReturns("record", "seq-$it") }
        assertEquals(50, (executor.callReturns("count") as? Number)?.toInt())
    }
}
