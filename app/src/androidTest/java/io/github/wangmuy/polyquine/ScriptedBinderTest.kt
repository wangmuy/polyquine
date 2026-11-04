package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Can a script produce an `IBinder` without a pre-declared AIDL interface?
 *
 * This decides whether the last piece of "expose an Android component from Rhino" needs generated
 * code. The claim: a script can subclass `android.os.Binder` with `JavaAdapter` and implement
 * `onTransact` in JavaScript, so `Service.onBind` has something real to return and no `.aidl` file
 * is required.
 *
 * Why it might not work, and what each test checks:
 *
 *  - `Binder` is a **class**, not an interface, so `JavaAdapter` must generate a subclass. That path
 *    is known to work on ART here (the dx bridge handles it), but it had only been exercised for
 *    plain classes, not one the framework then walks reflectively.
 *  - `onTransact` is `protected` and takes a `Parcel`. `JavaAdapter` overrides by name, so
 *    visibility is not the obstacle — but the script must write the reply `Parcel` itself, with no
 *    generated stub to help.
 *
 * A negative result would pin scripted cross-process calls to `ContentProvider` (`call()` /
 * `openFile()` need no binder). Workable, but much narrower.
 */
@RunWith(AndroidJUnit4::class)
class ScriptedBinderTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    /**
     * Load a script that leaves its binder in the global `binder`, and hand back the executor.
     *
     * `ScriptExecutor` has no raw-eval entry point, so the script assigns to a global and the test
     * reads it back through `callReturns` — the same mechanism a component script uses to return a
     * value to the proxy.
     */
    /**
     * Unwrap what the script returned into the Java object behind it.
     *
     * A `JavaAdapter` instance comes back wrapped **twice**. Measured on device:
     *
     *     raw      = NativeJavaObject
     *     unwrap() = NativeJavaObject
     *     unwrap() = adapter1          <- the generated subclass, which is the IBinder
     *
     * So unwrap to exhaustion rather than once. The guard bounds a pathological cycle; `next === v`
     * catches an unwrap that returns itself.
     *
     * This is the detail that decides whether `ScriptedService.onBind` can return a script-built
     * binder: the proxy does the same unwrapping, and a single-level unwrap silently yields null.
     */
    private fun unwrap(value: Any?): Any? {
        var v = value
        var guard = 0
        while (v is org.mozilla.javascript.Wrapper && guard++ < 8) {
            val next = v.unwrap()
            if (next === v) break
            v = next
        }
        return v
    }
    /** Load a script that leaves its binder in a getBinder()-visible global. */
    private fun loadBinderScript(name: String, body: String): ScriptExecutor {
        val dir = File(context.filesDir, "scripted-binder-test").apply { mkdirs() }
        val file = File(dir, "$name.js")
        file.writeText(
            """
            var binder = $body;
            function getBinder() { return binder; }
            """.trimIndent(),
            Charsets.UTF_8,
        )
        val executor = ScriptExecutor(context)
        executor.put("HostRefs", HostRefs)
        executor.loadFile(file)
        return executor
    }

    /**
     * `JavaAdapter(Binder)` yields an object the framework accepts as an `IBinder`.
     *
     * The assertion is about the type: if `onBind` can return this, a `ServiceConnection` can hold
     * it and `transact` will reach `onTransact`.
     */
    @Test
    fun scriptCanSubclassBinder() {
        val executor = loadBinderScript(
            "binder",
            """
            new JavaAdapter(Packages.android.os.Binder, {
                onTransact: function (code, data, reply, flags) { return true; }
            })
            """.trimIndent(),
        )
        try {
            val result = unwrap(executor.callReturns("getBinder"))
            assertNotNull("script produced no binder", result)
            assertTrue(
                "JavaAdapter(Binder) did not produce an IBinder, got ${result!!.javaClass.name}",
                result is android.os.IBinder,
            )
            // The framework calls this before any transaction; it must not throw.
            assertEquals(null, (result as android.os.IBinder).queryLocalInterface("any.descriptor"))
        } finally {
            executor.close()
        }
    }

    /**
     * A JS `onTransact` is reachable through `Binder.transact`, and can write the reply `Parcel`.
     *
     * `transact` invokes the (overridden) Java `onTransact` in-process — exactly the path a local
     * `Service.onBind` consumer takes. Writing into `reply` from JavaScript is the piece that would
     * otherwise require a generated stub, so that is what the assertion targets.
     */
    @Test
    fun scriptOnTransactRunsAndWritesTheReplyParcel() {
        val executor = loadBinderScript(
            "binder-transact",
            """
            new JavaAdapter(Packages.android.os.Binder, {
                onTransact: function (code, data, reply, flags) {
                    reply.writeString("from-js:" + code);
                    return true;
                }
            })
            """.trimIndent(),
        )
        try {
            val binder = unwrap(executor.callReturns("getBinder")) as? android.os.IBinder
            assertNotNull("script produced no binder", binder)
            binder!!

            val data = android.os.Parcel.obtain()
            val reply = android.os.Parcel.obtain()
            try {
                val handled = binder.transact(42, data, reply, 0)
                assertTrue("onTransact returned false; the JS body did not run", handled)
                reply.setDataPosition(0)
                assertEquals(
                    "the JS body did not write the reply Parcel",
                    "from-js:42",
                    reply.readString(),
                )
            } finally {
                data.recycle()
                reply.recycle()
            }
        } finally {
            executor.close()
        }
    }

    /**
     * A script that returns nothing must be distinguishable from one that returns a binder.
     *
     * `ScriptedService.onBind` casts the result to `IBinder?`; if a missing return produced some
     * truthy placeholder, a started-only service would look bindable and the first client would
     * fail on a null `onTransact`.
     */
    @Test
    fun aScriptWithoutABinderYieldsNull() {
        val executor = loadBinderScript("binder-none", "null")
        try {
            assertNull(executor.callReturns("getBinder"))
        } finally {
            executor.close()
        }
    }

    /**
     * `Binder` also accepts the descriptor/`IInterface` route, which needs no `onTransact` at all.
     *
     * Several framework APIs only want an opaque token (`bindService` with a null binder is legal;
     * some clients attach a `Binder` as a handle for callbacks). Confirming both routes work means a
     * script is not forced into implementing `onTransact` when it does not need to.
     */
    @Test
    fun plainBinderWithoutOnTransactIsAlsoUsable() {
        val executor = loadBinderScript(
            "binder-plain",
            "new JavaAdapter(Packages.android.os.Binder, {})",
        )
        try {
            val result = unwrap(executor.callReturns("getBinder"))
            assertTrue(
                "a Binder subclass with no overrides must still be an IBinder",
                result is android.os.IBinder,
            )
        } finally {
            executor.close()
        }
    }
}
