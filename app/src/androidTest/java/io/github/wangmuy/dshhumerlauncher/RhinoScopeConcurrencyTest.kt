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
import java.util.concurrent.atomic.AtomicReference

/**
 * Documents *why* `ScriptExecutor` serialises access: raw Rhino scope semantics.
 *
 * These tests deliberately bypass `ScriptExecutor` and drive a bare scope, so the
 * lock there does not apply and the underlying hazard is visible. They assert the
 * hazard **exists**, which is unusual — a passing test here means "Rhino is still
 * not thread-safe", not "the product is broken". The product-level guarantee is
 * `ScriptExecutorConcurrencyTest`.
 *
 * Why keep them: the lock in `ScriptExecutor` is easy to delete as an
 * unnecessary-looking `synchronized`. These tests are the evidence that removing
 * it reintroduces silent data loss, and they pin the measurement.
 *
 * Measured on this device before the fix: 33826 of 40000 updates landed, with **no
 * exception** — the failure mode is a dropped write, not a crash.
 */
@RunWith(AndroidJUnit4::class)
class RhinoScopeConcurrencyTest {

    private lateinit var ctx: Context

    @Before
    fun setUp() {
        ctx = InstrumentationRegistry.getInstrumentation().targetContext
    }

    /**
     * Concurrent access to one scope loses updates. Asserts the loss so the
     * hazard is recorded rather than assumed.
     */
    @Test
    fun concurrentScopeAccessLosesUpdates() {
        val iterations = 20000
        val errors = AtomicInteger()
        val completed = AtomicInteger()

        var shared: org.mozilla.javascript.Scriptable? = null
        var inc: org.mozilla.javascript.Function? = null
        val setup = DexGeneratedClassLoader.enterContext(ctx)
        try {
            setup.setInterpretedMode(true)
            setup.languageVersion = org.mozilla.javascript.Context.VERSION_ES6
            val scope = setup.initStandardObjects(null, true)
            setup.evaluateString(
                scope,
                "var n = 0; var inc = function () { n = n + 1; return n; };",
                "concurrency-setup", 1, null,
            )
            shared = scope
            inc = org.mozilla.javascript.ScriptableObject.getProperty(scope, "inc")
                as org.mozilla.javascript.Function
        } finally {
            org.mozilla.javascript.Context.exit()
        }

        val scope = shared!!
        val fn = inc!!
        val go = CountDownLatch(1)
        val body = Runnable {
            val cx = DexGeneratedClassLoader.enterContext(ctx)
            try {
                cx.setInterpretedMode(true)
                cx.languageVersion = org.mozilla.javascript.Context.VERSION_ES6
                go.await()
                for (i in 0 until iterations) {
                    fn.call(cx, scope, scope, arrayOf<Any?>())
                    completed.incrementAndGet()
                }
            } catch (t: Throwable) {
                errors.incrementAndGet()
            } finally {
                org.mozilla.javascript.Context.exit()
            }
        }
        val t1 = Thread(body, "scope-a")
        val t2 = Thread(body, "scope-b")
        t1.start(); t2.start()
        go.countDown()
        t1.join(60_000); t2.join(60_000)

        val cx = DexGeneratedClassLoader.enterContext(ctx)
        val n = try {
            (cx.evaluateString(scope, "n", "read", 1, null) as Number).toInt()
        } finally {
            org.mozilla.javascript.Context.exit()
        }

        println(
            "raw scope concurrency: completed=${completed.get()}/${iterations * 2} " +
                "n=$n expected=${iterations * 2} errors=${errors.get()}"
        )
        assertTrue("threads did not finish", !t1.isAlive && !t2.isAlive)
        assertEquals("Rhino reported an error; the hazard is supposed to be silent", 0, errors.get())
        assertTrue(
            "Raw Rhino scope access was thread-safe this time (n=$n). " +
                "ScriptExecutor's lock is still correct, but this diagnostic no " +
                "longer reproduces the hazard it documents.",
            n < iterations * 2,
        )
    }

    /**
     * The positive half: a function created under one context **is** callable
     * under another on the same thread. This is what made serialisation the right
     * fix rather than rebuilding callbacks as Java objects — cross-context calls
     * were never the problem; concurrency was.
     */
    @Test
    fun functionIsCallableAcrossContextsOnOneThread() {
        var fn: org.mozilla.javascript.Function? = null
        var scope: org.mozilla.javascript.Scriptable? = null

        val a = DexGeneratedClassLoader.enterContext(ctx)
        try {
            a.setInterpretedMode(true)
            a.languageVersion = org.mozilla.javascript.Context.VERSION_ES6
            val s = a.initStandardObjects(null, true)
            a.evaluateString(
                s,
                "var hidden = 'closure'; var f = function (x) { return 'got:' + x + '/' + hidden; };",
                "cross-setup", 1, null,
            )
            scope = s
            fn = org.mozilla.javascript.ScriptableObject.getProperty(s, "f")
                as org.mozilla.javascript.Function
        } finally {
            org.mozilla.javascript.Context.exit()
        }

        val b = DexGeneratedClassLoader.enterContext(ctx)
        val result = try {
            fn!!.call(b, scope, scope, arrayOf<Any?>("hello")).toString()
        } finally {
            org.mozilla.javascript.Context.exit()
        }
        println("cross-context call: $result")
        assertEquals("got:hello/closure", result)
    }
}
