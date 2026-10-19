package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.mozilla.javascript.Context as RhinoContext
import java.io.File

/**
 * Regression tests for the crash when re-entering opencode's web view.
 *
 * ## The bug
 *
 * Load opencode, tap "Open OpenCode", press Back, tap it again -> the process died:
 *
 *     FATAL EXCEPTION: main
 *     java.lang.UnsupportedOperationException: can't load this type of class file
 *       at org.mozilla.javascript.DefiningClassLoader.defineClass
 *       at org.mozilla.javascript.JavaAdapter.loadAdapterClass
 *       at org.mozilla.javascript.JavaAdapter.js_createAdapter
 *       at org.mozilla.javascript.JavaAdapter.callMethod(JavaAdapter.java:553)
 *       at adapter1.onPageFinished
 *
 * ## The cause
 *
 * `DefiningClassLoader` is Rhino's **default** loader, used only when the context
 * running the frame has no `SecurityController`. The stack contains **no
 * `ScriptExecutor` frame**, which is the clue: the adapter was *created* in a
 * context we had set up, but it is *invoked* by Chromium, and
 * `JavaAdapter.callMethod` then enters a context through Rhino's own
 * `ContextFactory`. That path never ran [DexGeneratedClassLoader.install], so the
 * `new JavaAdapter(Runnable, ...)` inside `onPageFinished` fell back to
 * `DefiningClassLoader` and ART rejected the JVM bytecode.
 *
 * Installing per entry could never fix this, because Rhino enters contexts we do
 * not drive. The fix is [DexGeneratedClassLoader.installOnEveryContext], a global
 * `ContextFactory` whose `onContextCreated` installs the controller on every
 * context Rhino makes.
 *
 * Both tests below failed before the fix and pass after it. They deliberately do
 * **not** go through `ScriptExecutor` when calling the adapter: calling it as
 * plain Java is the whole point, since that is what makes Rhino create a context
 * on its own.
 */
@RunWith(AndroidJUnit4::class)
class RhinoCallbackContextTest {

    private lateinit var appContext: Context

    @Before
    fun setUp() {
        appContext = InstrumentationRegistry.getInstrumentation().targetContext
    }

    private fun controllerOf(cx: RhinoContext): Any? = try {
        RhinoContext::class.java.getDeclaredMethod("getSecurityController")
            .apply { isAccessible = true }
            .invoke(cx)
    } catch (t: Throwable) {
        null
    }

    private fun log(msg: String) = android.util.Log.i("RhinoCallbackTest", msg)

    /**
     * A context Rhino creates on its own must already carry the controller.
     *
     * Uses a bare `Context.enter()` — *not* `enterContext` — because that is
     * exactly what `JavaAdapter.callMethod` does internally. If this passes, no
     * Java -> JS callback can land on an unprotected context.
     */
    @Test
    fun contextCreatedByRhinoItselfHasTheController() {
        // A bare enter, deliberately: this is the path the crash came through.
        val cx = RhinoContext.enter()
        val controller = try {
            controllerOf(cx)
        } finally {
            RhinoContext.exit()
        }
        log("bare Context.enter() -> controller=$controller")
        assertNotNull(
            "a context Rhino created on its own has no SecurityController, so any " +
                "JavaAdapter built inside a Java -> JS callback will fall back to " +
                "DefiningClassLoader and fail on ART",
            controller,
        )
    }

    /**
     * The exact shape of the crash: an adapter is created inside a context we set
     * up, then invoked as plain Java (the way Chromium invokes it), and the JS that
     * runs on invocation builds a second adapter.
     */
    @Test
    fun adapterBuiltInsideJavaInvokedCallback() {
        val executor = ScriptExecutor(appContext)
        executor.put("sink", HashMap<String, Any>())

        val src = File(appContext.cacheDir, "rhino-cb-regression.js").apply {
            writeText(
                """
                // Created while ScriptExecutor's context is current, like
                // WebViewHelper.setClient building the WebViewClient adapter.
                var cb = new JavaAdapter(java.lang.Runnable, {
                    run: function() {
                        // Runs when JAVA invokes the adapter -- Chromium's path.
                        // Before the fix this threw
                        // UnsupportedOperationException: can't load this type of class file
                        var inner = new JavaAdapter(java.util.concurrent.Callable, {
                            call: function() { return 'inner-ok'; }
                        });
                        sink.put('inner', inner.call());
                    }
                });
                sink.put('cb', cb);
                """.trimIndent(),
                Charsets.UTF_8,
            )
            deleteOnExit()
        }
        executor.loadFile(src, "cb-regression.js")

        val sink = org.mozilla.javascript.ScriptableObject.getProperty(
            executor.scriptScope!!, "sink"
        ) as Map<String, Any>
        val cb = sink["cb"]
        assertNotNull("adapter not created", cb)

        // Invoked as Java, not through ScriptExecutor: that is what makes Rhino
        // enter a context through its ContextFactory.
        var failure: Throwable? = null
        try {
            (cb as Runnable).run()
        } catch (t: Throwable) {
            failure = t
        }
        log("adapter invoked from Java: failure=$failure inner=${sink["inner"]}")

        assertNull(
            "building a JavaAdapter inside a Java-invoked callback failed; this is " +
                "the opencode re-entry crash",
            failure,
        )
        assertEquals("inner-ok", sink["inner"])
    }

    /**
     * Repeated enter/exit must keep working.
     *
     * `setSecurityController` **refuses to overwrite** an existing controller
     * (`SecurityException: Can not overwrite existing SecurityController object`).
     * With the global factory installing on every context, `install` now runs on
     * contexts that already have one, so it must treat "already installed" as
     * success. A throw here would be invisible in production because
     * `ScriptExecutor.callFunction` swallows exceptions — it would just silently
     * stop working.
     */
    @Test
    fun repeatedEnterDoesNotThrowOrLoseTheController() {
        val ids = mutableSetOf<Int>()
        repeat(3) { round ->
            val cx = DexGeneratedClassLoader.enterContext(appContext)
            ids.add(System.identityHashCode(cx))
            log("enter round $round controller=${controllerOf(cx)}")
            assertNotNull("round $round lost the controller", controllerOf(cx))
            RhinoContext.exit()
        }
        log("distinct contexts across 3 enters: ${ids.size}")
    }
}
