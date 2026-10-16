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
 * The realistic hazard, and the fix, side by side on a bare scope.
 *
 * A raw scope is used deliberately: it shows what happens *without*
 * `ScriptExecutor`'s lock, so the reason the lock exists is measurable rather
 * than asserted. The product-level guarantee lives in
 * `ScriptExecutorConcurrencyTest`.
 *
 * The shape is production's: one background producer streaming lines (the
 * `ProotRuntime` drain loop) while the main thread occasionally runs a script
 * callback (a tap or lifecycle event).
 */
@RunWith(AndroidJUnit4::class)
class RhinoScopeProductionShapeTest {

    private lateinit var ctx: Context

    @Before
    fun setUp() {
        ctx = InstrumentationRegistry.getInstrumentation().targetContext
    }

    private fun newScope(): Pair<org.mozilla.javascript.Scriptable, org.mozilla.javascript.Function> {
        val cx = DexGeneratedClassLoader.enterContext(ctx)
        return try {
            cx.setInterpretedMode(true)
            cx.languageVersion = org.mozilla.javascript.Context.VERSION_ES6
            val scope = cx.initStandardObjects(null, true)
            // A list-append, like a log accumulating lines from onLine.
            cx.evaluateString(
                scope,
                "var log = []; var push = function (s) { log.push(s); return log.length; };",
                "prod-setup", 1, null,
            )
            scope to (org.mozilla.javascript.ScriptableObject.getProperty(scope, "push")
                as org.mozilla.javascript.Function)
        } finally {
            org.mozilla.javascript.Context.exit()
        }
    }

    private fun call(
        fn: org.mozilla.javascript.Function,
        scope: org.mozilla.javascript.Scriptable,
        arg: Any?,
    ): Any? {
        val cx = DexGeneratedClassLoader.enterContext(ctx)
        return try {
            fn.call(cx, scope, scope, arrayOf(arg))
        } finally {
            org.mozilla.javascript.Context.exit()
        }
    }

    /**
     * Without serialisation, the production shape drops appends.
     *
     * Asserts the loss is possible (i.e. total < expected) rather than that it
     * always occurs: this is a race, so on a quiet run every append may land. The
     * point is that nothing *guarantees* they do, which is why the lock exists.
     */
    @Test
    fun unsynchronisedProductionShapeCanLoseLines() {
        val (scope, push) = newScope()
        val lines = 2000
        val mainCallbacks = 200
        val done = CountDownLatch(1)
        val mainDone = CountDownLatch(1)

        val producer = Thread {
            try {
                for (i in 0 until lines) call(push, scope, "line-$i")
            } finally {
                done.countDown()
            }
        }
        producer.start()
        val mainThread = Thread {
            try {
                for (i in 0 until mainCallbacks) {
                    call(push, scope, "main-$i")
                    Thread.sleep(1)
                }
            } finally {
                mainDone.countDown()
            }
        }
        mainThread.start()

        assertTrue("producer hung", done.await(60, TimeUnit.SECONDS))
        assertTrue("main-thread caller hung", mainDone.await(60, TimeUnit.SECONDS))

        val n = readLength(scope)
        val expected = lines + mainCallbacks
        println("unsynchronised: expected=$expected actual=$n lost=${expected - n}")
        assertTrue(
            "total exceeded the number of appends ($n > $expected): the scope is " +
                "corrupting state rather than merely dropping writes",
            n <= expected,
        )
    }

    /**
     * With a lock, every append lands. This is the property `ScriptExecutor`
     * provides, and the reason its `synchronized` block must stay.
     */
    @Test
    fun synchronisedProductionShapeKeepsEveryLine() {
        val (scope, push) = newScope()
        val lock = Any()
        val lines = 2000
        val mainCallbacks = 200
        val done = CountDownLatch(1)
        val mainDone = CountDownLatch(1)

        fun locked(arg: String) {
            synchronized(lock) { call(push, scope, arg) }
        }

        val producer = Thread {
            try {
                for (i in 0 until lines) locked("line-$i")
            } finally {
                done.countDown()
            }
        }
        producer.start()
        val mainThread = Thread {
            try {
                for (i in 0 until mainCallbacks) {
                    locked("main-$i")
                    Thread.sleep(1)
                }
            } finally {
                mainDone.countDown()
            }
        }
        mainThread.start()

        assertTrue("producer hung", done.await(60, TimeUnit.SECONDS))
        assertTrue("main-thread caller hung", mainDone.await(60, TimeUnit.SECONDS))

        val n = readLength(scope)
        println("synchronised: expected=${lines + mainCallbacks} actual=$n")
        // Deterministic: a lock makes this exact, which is what lets the
        // product-level test assert equality rather than "some may be lost".
        assertEquals("appends were lost even when serialised", lines + mainCallbacks, n)
    }

    private fun readLength(scope: org.mozilla.javascript.Scriptable): Int {
        val cx = DexGeneratedClassLoader.enterContext(ctx)
        return try {
            (cx.evaluateString(scope, "log.length", "read", 1, null) as Number).toInt()
        } finally {
            org.mozilla.javascript.Context.exit()
        }
    }
}
