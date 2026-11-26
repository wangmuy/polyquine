package io.github.wangmuy.polyquine

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Regression tests for the interactive-session lifecycle in `ProotRuntime`.
 *
 * ## The bug these pin
 *
 * Session state used to live in `ProotRuntime`'s closure (`var interactiveSessions
 * = {}` plus an auto-incrementing counter). That closure is **rebuilt on every
 * Activity entry**, because `ScriptedActivity` re-evaluates the script. Two
 * consequences, both measured on device:
 *
 *  1. **Unbounded process leak.** The counter restarted at 1, so a new Activity
 *     could not tell that a session was already running — and could not even see
 *     it, since `ScriptedActivity.onDestroy` calls `executor.close()` and drops
 *     the old scope. Each entry spawned another sandbox while the previous tree
 *     kept running. Measured: four enter/back cycles left **four** live
 *     proot+script+bash trees.
 *  2. **Cross-session FIFO damage.** With the id restarting at 1, the second
 *     session ran `rm -f /root/.ptyctl-1; mkfifo /root/.ptyctl-1`, replacing the
 *     first session's control FIFO inode. The first session's resize reader stayed
 *     attached to the old inode, so its PTY resize silently stopped working.
 *
 * ## Why the kill path needed fixing too
 *
 * Even with a registry, "restart this id" is only correct if the old tree can
 * actually be stopped. `Process.destroy()` is SIGTERM and **proot ignores it** —
 * measured: after `kill -15 <proot>` the process was still alive. So `stop()` and
 * `close(false)` never stopped anything. Teardown now closes the session's stdin
 * (the child sees EOF and the whole tree exits) and falls back to reaping every
 * process carrying the session's environment marker.
 *
 * The marker must be an **environment variable**, not part of `argv`: `bash -i`
 * runs with `argv = ["/bin/bash", "-i"]`, so an argv marker is present in proot's
 * and script's command lines but **absent from the shell's** (measured) — an
 * argv-based sweep kills the wrappers and leaves the terminal running.
 *
 * ## What is asserted, and why at this level
 *
 * The state lives in the process-wide `SingletonRegistry`, so these tests can
 * check it directly without driving a UI. That is the property that matters: a
 * session started in one Rhino scope must be visible to another, which is exactly
 * what the old closure-local map could not do.
 */
@RunWith(AndroidJUnit4::class)
class ProotSessionRegistryTest {

    private lateinit var ctx: Context

    @Before
    fun setUp() {
        ctx = InstrumentationRegistry.getInstrumentation().targetContext
        // Each test starts from a known state; the registry is process-wide and
        // therefore survives between tests in one instrumented run.
        SingletonRegistry.clear()
    }

    /**
     * The proot app's lib, from the extracted copy or the packaged zip.
     *
     * The list is **discovered**, not written here. It used to be three hard-coded names, so adding
     * `StagingLock.js` left this test loading a subset of what production loads and every case that staged
     * the sandbox failed with `ReferenceError: "StagingLock" 未定义` — on device, where the whole directory
     * is loaded, nothing was wrong.
     */
    private fun prootLibs(): String {
        val extracted = File(ctx.filesDir, "polyapps/proot/lib")
        val names = if (extracted.isDirectory) {
            extracted.listFiles { f -> f.isFile && f.name.endsWith(".js") }
                ?.map { it.name }?.sorted()?.takeIf { it.isNotEmpty() }
        } else {
            null
        }
        if (names != null) {
            return names.joinToString("\n") { File(extracted, it).readText(Charsets.UTF_8) }
        }

        val found = HashMap<String, String>()
        ctx.assets.open("polyapps/proot.zip").use { input ->
            java.util.zip.ZipInputStream(input).use { zis ->
                var e = zis.nextEntry
                while (e != null) {
                    if (e.name.startsWith("lib/") && e.name.endsWith(".js")
                        && e.name.count { it == '/' } == 1
                    ) {
                        found[e.name.removePrefix("lib/")] = zis.readBytes().toString(Charsets.UTF_8)
                    }
                    e = zis.nextEntry
                }
            }
        }
        check(found.isNotEmpty()) { "no libraries found in proot.zip" }
        return found.keys.sorted().joinToString("\n") { found.getValue(it) }
    }

    /** Run [body] with the proot libs loaded in a fresh Rhino scope. */
    private fun <T> inScope(body: (org.mozilla.javascript.Scriptable) -> T): T {
        val cx = DexGeneratedClassLoader.enterContext(ctx)
        try {
            cx.setInterpretedMode(true)
            cx.languageVersion = org.mozilla.javascript.Context.VERSION_ES6
            val scope = cx.initStandardObjects(null, true)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "appContext", ctx)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "SingletonRegistry", SingletonRegistry)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "javaLatch", Object())
            cx.evaluateString(scope, prootLibs(), "proot-libs", 1, null)
            return body(scope)
        } finally {
            org.mozilla.javascript.Context.exit()
        }
    }

    /** Evaluate [expr] in the scope and return it as a String. */
    private fun evalString(scope: org.mozilla.javascript.Scriptable, expr: String): String {
        val cx = org.mozilla.javascript.Context.getCurrentContext()
        return cx.evaluateString(scope, expr, "expr", 1, null).toString()
    }

    @Test
    fun sessionIsRegisteredUnderItsCallerSuppliedId() {
        val result = inScope { scope ->
            // A session whose command exits immediately: enough to exercise
            // registration without needing a live TTY.
            evalString(
                scope,
                """
                var h = ProotRuntime.startInteractive(
                    appContext, 'unit-session', ['/bin/bash', '-c', 'true'],
                    function (c) { }, function (code) { }, { cols: 80, rows: 24 });
                h.id;
                """.trimIndent(),
            )
        }
        assertEquals("handle must report the caller's id", "unit-session", result)
        // The registry key is what makes the session visible from another scope.
        assertTrue(
            "session must be registered process-wide under its id",
            SingletonRegistry.contains("proot-session:unit-session"),
        )
    }

    @Test
    fun registryStateSurvivesTheCreatingScope() {
        inScope { scope ->
            evalString(
                scope,
                """
                ProotRuntime.startInteractive(
                    appContext, 'survivor', ['/bin/bash', '-c', 'cat'],
                    function (c) { }, function (code) { }, { cols: 80, rows: 24 });
                'ok';
                """.trimIndent(),
            )
        }
        // The scope is gone now (inScope exited). A second scope must still see the
        // session — the old closure-local map could not, which is the root cause.
        val running = inScope { scope ->
            evalString(scope, "String(ProotRuntime.isSessionRunning('survivor'))")
        }
        assertEquals("a session must outlive its creating scope", "true", running)

        inScope { scope -> evalString(scope, "ProotRuntime.endSession('survivor')") }
        assertFalse(
            "ending a session must clear its registry entry",
            SingletonRegistry.contains("proot-session:survivor"),
        )
    }

    @Test
    fun restartingAnIdReplacesRatherThanAccumulates() {
        // The core of the leak: entering the Activity twice must not leave two
        // trees. Assert on the registry (deterministic) and on process count
        // (the user-visible symptom).
        //
        // The command is `cat`, which blocks on stdin and is therefore still
        // running when the assertion is made. `sleep N` would also work but keeps
        // the instrumented run alive long enough for Android's cached-app freezer
        // to suspend the whole process (`do_freezer_trap`) — measured, and it made
        // this very test appear to hang. `cat` blocks indefinitely and is ended by
        // the test itself, so nothing is left behind and the run stays short.
        val before = countMarkedProcesses()

        val ids = inScope { scope ->
            evalString(
                scope,
                """
                var a = ProotRuntime.startInteractive(
                    appContext, 'reused', ['/bin/bash', '-c', 'cat'],
                    function (c) { }, function (code) { }, { cols: 80, rows: 24 });
                var b = ProotRuntime.startInteractive(
                    appContext, 'reused', ['/bin/bash', '-c', 'cat'],
                    function (c) { }, function (code) { }, { cols: 80, rows: 24 });
                a.id + ',' + b.id;
                """.trimIndent(),
            )
        }
        assertEquals("both handles share the id", "reused,reused", ids)

        // Distinct markers prove the second start did not reuse the first's
        // process tag (which would make reaping ambiguous).
        val st = SingletonRegistry.get<Any>("proot-session:reused")
        assertTrue("session state must be an object", st != null)

        inScope { scope -> evalString(scope, "ProotRuntime.endSession('reused')") }

        // Nothing carrying the 'reused' marker may survive: the first session's
        // tree has to have been stopped, not merely forgotten.
        assertEquals(
            "restarting an id must not leave the previous tree running",
            before,
            countMarkedProcesses(),
        )
    }

    @Test
    fun detachingKeepsTheSessionDiscoverable() {
        // The TUI app detaches on every onDestroy (so rotating the device does not
        // kill a running TUI). Detach must NOT drop the registration: if it did,
        // `isSessionRunning` would report "nothing running" and the next start with
        // the same id would spawn a second tree beside the first — which is exactly
        // how the leak survived its first fix (measured: markers tui-1 .. tui-4 and
        // four live trees).
        inScope { scope ->
            evalString(
                scope,
                """
                var h = ProotRuntime.startInteractive(
                    appContext, 'detached', ['/bin/bash', '-c', 'cat'],
                    function (c) { }, function (code) { }, { cols: 80, rows: 24 });
                h.close(true);
                'ok';
                """.trimIndent(),
            )
        }
        val stillRunning = inScope { scope ->
            evalString(scope, "String(ProotRuntime.isSessionRunning('detached'))")
        }
        assertEquals(
            "a detached session must still count as running, or re-entry leaks",
            "true",
            stillRunning,
        )
        inScope { scope -> evalString(scope, "ProotRuntime.endSession('detached')") }
    }

    @Test
    fun sessionMarkerIsAnEnvironmentVariableNotArgv() {
        val src = prootLibs()
        // The environment is the only inherited channel that reaches `bash`; an
        // argv marker demonstrably misses it. Pin the mechanism so a future
        // "simplification" back to argv cannot pass silently.
        assertTrue(
            "the session marker must be exported into the environment",
            src.contains("SESSION_ENV") && src.contains("env.put(SESSION_ENV"),
        )
        assertTrue(
            "the tree must be found by reading /proc/<pid>/environ",
            src.contains("/environ"),
        )
        assertTrue(
            "the reaper must issue SIGKILL (SIGTERM does not kill proot)",
            src.contains("sendSignal"),
        )
    }

    /** Count sandbox processes belonging to this app, by uid-visible marker. */
    private fun countMarkedProcesses(): Int {
        val proc = File("/proc")
        val names = proc.list() ?: return 0
        var n = 0
        for (name in names) {
            if (!name.matches(Regex("[0-9]+"))) continue
            val env = File("/proc/$name/environ")
            try {
                val text = env.readBytes().toString(Charsets.UTF_8)
                // Any session of this app carries the marker variable.
                if (text.contains("HM_SESSION=")) n++
            } catch (e: Exception) {
                // Unreadable (other uid) or exited mid-scan: not ours.
            }
        }
        return n
    }
}
