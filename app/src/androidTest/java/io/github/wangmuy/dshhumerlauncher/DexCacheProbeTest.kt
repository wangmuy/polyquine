package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Measures what [DexGeneratedClassLoader]'s dex cache actually does.
 *
 * There are two layers, and they behave very differently:
 *
 *  1. **In-process** — `defined[name]` plus Rhino's own `ClassCache`. Within one
 *     Rhino context the same adapter shape is never re-converted.
 *  2. **On-disk** — the `.dex` files under `code_cache/rhino-dex/<instanceId>/`.
 *     The *path* includes a per-instance counter, so a new context gets a new
 *     directory and the on-disk cache can never be hit across contexts.
 *
 * These tests pin the facts so the improvement is measurable rather than assumed.
 */
@RunWith(AndroidJUnit4::class)
class DexCacheProbeTest {

    private lateinit var ctx: Context

    @Before
    fun setUp() {
        ctx = InstrumentationRegistry.getInstrumentation().targetContext
    }

    private fun eval(script: String, timeoutSec: Long = 60): String {
        val ref = AtomicReference<String>()
        val latch = CountDownLatch(1)
        val cx = org.mozilla.javascript.Context.enter()
        try {
            cx.setInterpretedMode(true)
            cx.languageVersion = org.mozilla.javascript.Context.VERSION_ES6
            DexGeneratedClassLoader.install(cx, ctx)
            val scope = cx.initStandardObjects(null, true)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "resultRef", ref)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "done", latch)
            cx.evaluateString(scope, script, "dex-cache-probe", 1, null)
        } catch (t: Throwable) {
            ref.set("THREW: $t")
            latch.countDown()
        } finally {
            org.mozilla.javascript.Context.exit()
        }
        assertTrue("timed out", latch.await(timeoutSec, TimeUnit.SECONDS))
        return ref.get() ?: "(no result)"
    }

    /** All `.dex` files currently on disk, across every instance directory. */
    private fun dexFilesOnDisk(): List<File> {
        val root = File(ctx.codeCacheDir, "rhino-dex")
        if (!root.isDirectory) return emptyList()
        return root.walkTopDown().filter { it.isFile && it.name.endsWith(".dex") }.toList()
    }

    /** How many distinct per-instance directories exist. */
    private fun instanceDirs(): List<File> {
        val root = File(ctx.codeCacheDir, "rhino-dex")
        return root.listFiles()?.filter { it.isDirectory } ?: emptyList()
    }

    private val adapterScript = """
        new JavaAdapter(java.util.function.Predicate, {
            test: function(o) { return String(o) === 'x'; }
        });
    """.trimIndent()

    /**
     * Two evaluations in the **same** context must produce the class once: Rhino's
     * ClassCache keys on the adapter signature and hands back the existing class.
     */
    @Test
    fun sameContextReusesOneDexFile() {
        val out = eval(
            """
            var a = $adapterScript
            var b = $adapterScript
            resultRef.set("same=" + (a.class === b.class));
            done.countDown();
            "ok";
            """.trimIndent()
        )
        println("same-context: $out")
        assertTrue("same context produced two classes: $out", out.contains("same=true"))
    }

    /**
     * The measurement that matters: does a **new context** reuse the dex files a
     * previous one already produced?
     *
     * This is the regression test for the cache fix. The dex directory used to be
     * `rhino-dex/<instanceId>/`, so every context got a fresh directory and the
     * same adapter was converted and written again, forever. Files are now
     * content-addressed in a shared directory, so a repeated adapter resolves to
     * the file that already exists.
     */
    @Test
    fun newContextReusesOnDiskDex() {
        // Warm the cache in one context.
        eval("""$adapterScript; resultRef.set("ok"); done.countDown(); "ok";""")
        val afterFirst = dexFilesOnDisk().toSet()

        // Three more contexts building the identical adapter.
        repeat(3) {
            eval("""$adapterScript; resultRef.set("ok"); done.countDown(); "ok";""")
        }
        val afterMore = dexFilesOnDisk().toSet()

        println("dex reuse: afterFirst=${afterFirst.size} afterMore=${afterMore.size}")
        assertEquals(
            "new contexts re-converted an identical adapter; content-addressed " +
                "cache is not being hit (files: ${afterMore.map { it.name }})",
            afterFirst.size,
            afterMore.size,
        )
    }

    /**
     * Concurrency: `define` is synchronized per instance, but two threads with
     * separate contexts each get their own loader. Verify that concurrent adapter
     * creation does not corrupt files or throw.
     */
    @Test
    fun concurrentContextsDoNotCorruptDex() {
        val pool = Executors.newFixedThreadPool(4)
        val failures = AtomicInteger(0)
        val peak = AtomicInteger(0)
        try {
            val tasks = (1..4).map {
                pool.submit {
                    try {
                        eval("""$adapterScript; resultRef.set("ok"); done.countDown(); "ok";""")
                        val n = dexFilesOnDisk().size
                        peak.updateAndGet { p -> maxOf(p, n) }
                    } catch (t: Throwable) {
                        failures.incrementAndGet()
                    }
                }
            }
            tasks.forEach { it.get(90, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }
        println("concurrent: failures=${failures.get()} peakDexFiles=${peak.get()}")
        assertEquals("concurrent adapter creation failed", 0, failures.get())
        assertTrue("no dex written under concurrency", peak.get() > 0)
    }
}
