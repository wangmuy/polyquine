package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.Callable
import java.util.function.Predicate

/**
 * Verifies `JavaAdapter` works through the **production** wiring ([ScriptExecutor] /
 * [RhinoEngine]), not just through the test's own hand-rolled context setup.
 *
 * This is what actually matters: if [ScriptExecutor.loadSource] or
 * [RhinoEngine.eval] forgot to install the dx-backed controller, the adapter
 * tests would still pass while real scripts kept failing.
 */
@RunWith(AndroidJUnit4::class)
class JavaAdapterProductionPathTest {

    private lateinit var appContext: Context

    @Before
    fun setUp() {
        appContext = InstrumentationRegistry.getInstrumentation().targetContext
    }

    /**
     * Load script text through [ScriptExecutor]'s public `loadFile` path — the same
     * entry point the app uses for scripts on disk. Deliberately does NOT reach for
     * a test-only setter: the point of this suite is that the real production
     * wiring (host bridge + interpreted mode + the dx-backed class loader) is what
     * makes `JavaAdapter` work.
     */
    private fun loadScript(executor: ScriptExecutor, source: String, name: String) {
        val file = File(appContext.cacheDir, "rhino-test-$name").apply {
            writeText(source.trimIndent(), Charsets.UTF_8)
            deleteOnExit()
        }
        executor.loadFile(file, name)
    }

    @Test
    fun scriptExecutorExposesJavaAdapter() {
        val executor = ScriptExecutor(appContext)
        // Inject a host object the script can implement an interface against, then
        // build an adapter and store it where the host can read it back.
        executor.put("sink", HashMap<String, Any>())
        loadScript(
            executor,
            """
            var cb = new JavaAdapter(java.util.concurrent.Callable, {
                call: function() { return 'from-script'; }
            });
            sink.put('cb', cb);
            var pred = new JavaAdapter(java.util.function.Predicate, {
                test: function(o) { return String(o) === 'yes'; }
            });
            sink.put('pred', pred);
            """,
            "production-path.js",
        )

        @Suppress("UNCHECKED_CAST")
        val sink = executor.scriptScope!!.let {
            org.mozilla.javascript.ScriptableObject.getProperty(it, "sink") as Map<String, Any>
        }
        val cb = sink["cb"]
        assertNotNull("Callable adapter missing", cb)
        assertTrue("not a Callable: ${cb!!.javaClass}", cb is Callable<*>)
        assertEquals("from-script", (cb as Callable<*>).call())

        val pred = sink["pred"]
        assertNotNull("Predicate adapter missing", pred)
        assertTrue("not a Predicate: ${pred!!.javaClass}", pred is Predicate<*>)
    }

    @Test
    fun rhinoEngineExposesJavaAdapter() {
        // A superclass defined in this test, subclassed from script via RhinoEngine.
        val result = RhinoEngine.eval(
            """
            var r = new JavaAdapter(Packages.io.github.wangmuy.dshhumerlauncher.ScriptedCounter, {
                increment: function() { return 5; },
                base: function() { return this.super${'$'}base() + 100; }
            });
            r.increment() + '|' + r.base() + '|' + r.plain();
            """.trimIndent(),
            "rhino-engine-path.js",
            appContext,
        ) { _, _ -> }
        assertEquals("5|101|plain", result.toString())
    }

    @Test
    fun recursiveScriptedPageStyleUsage() {
        // Mirrors how the real scripts use callbacks: a Java API that accepts an
        // interface, driven with a script-provided implementation.
        val executor = ScriptExecutor(appContext)
        executor.put("sink", HashMap<String, Any>())
        loadScript(
            executor,
            """
            // A Java method that takes a functional interface, called with a JS impl.
            var list = new java.util.ArrayList();
            list.add('a');
            list.add('b');
            var joined = new java.util.concurrent.Callable({
                call: function() { return 'x' + list.size(); }
            });
            sink.put('joined', joined.call());
            """,
            "callable-sugar.js",
        )
        val sink = org.mozilla.javascript.ScriptableObject.getProperty(
            executor.scriptScope!!, "sink"
        ) as Map<String, Any>
        assertEquals("x2", sink["joined"])
    }
}
