package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * The `screenops` library loads and behaves predictably whether or not the privileged path exists.
 *
 * A library that fails to evaluate takes its whole app down with it — `ScriptedActivity` finishes
 * before drawing anything, which reads as "the app is broken" rather than "one line ran before a
 * global existed". So this loads the file the way `loadAppScript` does and then calls it.
 *
 * ## Why the probes are a fixture file, not inline strings
 *
 * `ScriptExecutor.callReturns` resolves a **top-level function by name** and calls it; it has no
 * eval entry point. So a probe like `typeof ScreenOps.displays` cannot be passed as a string. Each
 * probe is instead written into a small fixture script that is loaded after the library, and called
 * by name. That also keeps probe code out of the library under test.
 *
 * The assertions are about **shape and refusal**, not about what this device can do: asserting "the
 * privileged path works" would fail on any machine without Shizuku, and the point is that the
 * library behaves correctly either way.
 */
@RunWith(AndroidJUnit4::class)
class ScreenOpsJsTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    /**
     * Probes, one function per question.
     *
     * Loaded after `ScreenOps.js` so `ScreenOps` is in scope. Return values are `String` because
     * that crosses the engine boundary without any wrapping ambiguity.
     */
    private val probes = """
        function probeExports() {
            var names = ['displays','physicalDisplayId','capture','tap','swipe','text','key',
                         'gesture','tree','privilegedAvailable','virtdispReachable','virtdispCall'];
            var missing = [];
            for (var i = 0; i < names.length; i++) {
                if (typeof ScreenOps[names[i]] !== 'function') missing.push(names[i]);
            }
            return missing.join(',');
        }
        function probePrivileged() {
            return String(ScreenOps.privilegedAvailable());
        }
        function probeTap() {
            return JSON.stringify(ScreenOps.tap(0, 10, 20));
        }
        function probeBadDisplay() {
            return JSON.stringify(ScreenOps.capture('not-a-number'));
        }
        function probeVirtDisp() {
            return String(ScreenOps.virtdispReachable(null));
        }
        function probeTreeNonPhysical() {
            return JSON.stringify(ScreenOps.tree(null, 999999));
        }
        function probeGesture() {
            return JSON.stringify(ScreenOps.gesture(0, [{points:[{x:1,y:1}],durationMs:100}]));
        }
        function probeDisplaysShape() {
            return JSON.stringify(ScreenOps.displays());
        }
    """.trimIndent()

    private fun appDir(): File {
        HummerAppLoader.ensureExtracted(context)
        val dir = HummerAppLoader.getAppDir(context, "screenops")
        assertTrue("screenops app is not extracted at ${dir.absolutePath}", dir.isDirectory)
        return dir
    }

    /**
     * Load the library and the probes into one scope.
     *
     * `ShizukuHelper` is deliberately **absent**: in the real app the dependency resolver injects
     * it, and leaving it out here is what proves the library degrades with a structured answer
     * rather than throwing.
     */
    private fun loadWithProbes(): ScriptExecutor {
        val dir = appDir()
        val lib = File(dir, "lib/ScreenOps.js")
        assertTrue("ScreenOps.js is missing", lib.isFile)

        // One file, one load. `ScriptExecutor.loadSource` replaces the scope on every call
        // (`initStandardObjects`), so a second `loadFile` would discard the first one' — the
        // library and its probes therefore go in together, with the probes placed after so
        // `ScreenOps` is already defined.
        val combined = File(context.filesDir, "screenops-with-probes.js")
        combined.writeText(lib.readText(Charsets.UTF_8) + "\n\n" + probes, Charsets.UTF_8)

        val executor = ScriptExecutor(context)
        executor.put("HostRefs", HostRefs)
        executor.loadFile(combined, "screenops-with-probes.js")
        return executor
    }

    private fun call(executor: ScriptExecutor, probe: String): String =
        executor.callReturns(probe)?.toString() ?: ""

    @Test
    fun libraryEvaluatesAndExportsItsSurface() {
        val executor = loadWithProbes()
        try {
            val missing = call(executor, "probeExports")
            assertTrue(
                "ScreenOps is missing these functions: $missing",
                missing.isEmpty(),
            )
        } finally {
            executor.close()
        }
    }

    @Test
    fun privilegedPathReportsUnavailableWithoutShizuku() {
        val executor = loadWithProbes()
        try {
            // A throw here would take down index.js before it could draw, so "false" is the answer,
            // not an exception.
            val ok = call(executor, "probePrivileged")
            assertTrue("expected false without Shizuku, got '$ok'", ok == "false")
        } finally {
            executor.close()
        }
    }

    @Test
    fun anOperationWithoutPrivilegeReturnsStructuredFailure() {
        val executor = loadWithProbes()
        try {
            val text = call(executor, "probeTap")
            assertTrue("tap() must return ok:false, got: $text", text.contains("\"ok\":false"))
            assertTrue("tap() failure must carry a message, got: $text", text.contains("message"))
        } finally {
            executor.close()
        }
    }

    @Test
    fun displayIdMustBeNumeric() {
        val executor = loadWithProbes()
        try {
            // Nothing may fall back to display 0: acting on the wrong screen is worse than failing.
            val text = call(executor, "probeBadDisplay")
            assertTrue("a non-numeric display id must be rejected, got: $text",
                text.contains("\"ok\":false"))
        } finally {
            executor.close()
        }
    }

    @Test
    fun virtdispProbeIsFalseAndSideEffectFreeWhenNoDescriptorExists() {
        val executor = loadWithProbes()
        try {
            // The probe reads a descriptor the virtual-display capability writes when it starts.
            // No capability, no descriptor, so false — and false proves nothing was started,
            // because starting it is what would create the descriptor.
            val reachable = call(executor, "probeVirtDisp")
            assertTrue("probe must be false with no descriptor, got '$reachable'",
                reachable == "false")
        } finally {
            executor.close()
        }
    }

    @Test
    fun treeOnANonPhysicalDisplayExplainsWhatIsMissing() {
        val executor = loadWithProbes()
        try {
            // `uiautomator dump` has no `-d`, so a virtual display's tree needs UiAutomation from
            // the privileged capability. Without it, say so — an empty tree would read as "the
            // screen is blank".
            val text = call(executor, "probeTreeNonPhysical")
            assertTrue("tree() on an unreachable display must fail, got: $text",
                text.contains("\"ok\":false"))
            // It must name *what* is missing, not just fail. With no privileged path and no
            // accessibility service, those are the two things the message has to mention.
            assertTrue(
                "the failure must name what is missing, got: $text",
                text.contains("virtdisp") || text.contains("privileged") ||
                        text.contains("accessibility") || text.contains("shell privilege"),
            )
        } finally {
            executor.close()
        }
    }

    @Test
    fun gestureReportsThatNoPathServesIt() {
        val executor = loadWithProbes()
        try {
            // No shell command exists for a multi-point gesture, and this app does not implement
            // the accessibility path. Reporting that is the contract; a "success" would be a lie.
            val text = call(executor, "probeGesture")
            assertTrue("gesture() must fail without a path, got: $text",
                text.contains("\"ok\":false"))
        } finally {
            executor.close()
        }
    }

    @Test
    fun displaysReturnsAWellFormedAnswerEitherWay() {
        val executor = loadWithProbes()
        try {
            // With no privilege the answer is `ok:false` with a message; with privilege it is a
            // list. Both are JSON objects — never null, never a bare string — so a caller can
            // parse it without a special case.
            val text = call(executor, "probeDisplaysShape")
            assertTrue("displays() must return a JSON object, got: $text", text.startsWith("{"))
            assertTrue("displays() must report ok, got: $text", text.contains("\"ok\":"))
        } finally {
            executor.close()
        }
    }
}
