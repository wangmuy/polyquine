package io.github.wangmuy.polyquine

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Drives the **real** `dsh/lib/ProotHelper.js` on device to find out where the
 * script-driven sandbox flow breaks, and to serve as its regression test.
 *
 * Loads the helper exactly as `ScriptExecutor` does (library pass, then script),
 * then asks it to run a *harmless* command inside the sandbox rather than
 * booting DSH, so it stays fast.
 */
@RunWith(AndroidJUnit4::class)
class ProotHelperJsTest {

    private lateinit var appContext: Context

    @Before
    fun setUp() {
        appContext = InstrumentationRegistry.getInstrumentation().targetContext
    }

    private fun helperSource(): String {
        val extracted = File(appContext.filesDir, "polyapps/dsh/lib/ProotHelper.js")
        if (extracted.isFile) return extracted.readText(Charsets.UTF_8)
        return appContext.assets.open("dsh/lib/ProotHelper.js")
            .use { it.readBytes().toString(Charsets.UTF_8) }
    }

    /** A proot-app library, read from the extracted app or the packaged zip. */
    /** The proot app's library names in `ScriptExecutor` order, read from the packaged zip. */
    private fun prootLibNames(): List<String> {
        val names = mutableListOf<String>()
        appContext.assets.open("polyapps/proot.zip").use { input ->
            java.util.zip.ZipInputStream(input).use { zis ->
                var entry = zis.nextEntry
                while (entry != null) {
                    val n = entry.name
                    if (n.startsWith("lib/") && n.endsWith(".js") && n.count { it == '/' } == 1) {
                        names.add(n.removePrefix("lib/"))
                    }
                    entry = zis.nextEntry
                }
            }
        }
        check(names.isNotEmpty()) { "no libraries found in proot.zip" }
        return names.sorted()
    }

    private fun prootLibSource(name: String): String {
        val extracted = File(appContext.filesDir, "polyapps/proot/lib/$name")
        if (extracted.isFile) return extracted.readText(Charsets.UTF_8)
        val found = AtomicReference<String>()
        appContext.assets.open("polyapps/proot.zip").use { input ->
            java.util.zip.ZipInputStream(input).use { zis ->
                var entry = zis.nextEntry
                while (entry != null) {
                    if (entry.name == "lib/$name") {
                        found.set(zis.readBytes().toString(Charsets.UTF_8))
                        break
                    }
                    entry = zis.nextEntry
                }
            }
        }
        return found.get() ?: throw AssertionError("lib/$name not found in proot.zip")
    }

    /**
     * Evaluate with the same libraries `ScriptExecutor.loadAppScript` provides
     * for a dsh script: the proot app's libs (via `dependencies`) followed by
     * dsh's own. That ordering is the contract under test, not an accident.
     */
    private fun eval(script: String, timeoutSec: Long = 60): String {
        val ref = AtomicReference<String>()
        val latch = CountDownLatch(1)
        val cx = org.mozilla.javascript.Context.enter()
        try {
            cx.setInterpretedMode(true)
            cx.languageVersion = org.mozilla.javascript.Context.VERSION_ES6
            DexGeneratedClassLoader.install(cx, appContext)
            val scope = cx.initStandardObjects(null, true)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "appContext", appContext)
            // `ProotRuntime` reaches the process registry through this helper, so no script has
            // to spell out the application id. Injected here because this scope is built by
            // hand; the real one gets it from `ScriptExecutor`.
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "HostRefs", HostRefs)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "resultRef", ref)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "done", latch)
            // Every proot library, alphabetical, as `ScriptExecutor` loads them. Enumerated rather than
            // listed so adding one cannot leave this test on a subset (that is how `StagingLock.js` broke
            // three tests while the device worked fine).
            for (name in prootLibNames()) {
                cx.evaluateString(scope, prootLibSource(name), "proot/$name", 1, null)
            }
            cx.evaluateString(scope, helperSource(), "dsh/ProotHelper.js", 1, null)
            cx.evaluateString(scope, script, "proot-helper-test", 1, null)
        } catch (t: Throwable) {
            ref.set("THREW: $t")
            latch.countDown()
        } finally {
            org.mozilla.javascript.Context.exit()
        }
        assertTrue("timed out", latch.await(timeoutSec, TimeUnit.SECONDS))
        return ref.get() ?: "(no result)"
    }

    @Test
    fun helperLoadsAndExposesApi() {
        val out = eval(
            """
            resultRef.set(typeof ProotHelper + "|" + typeof ProotHelper.start
                + "|" + typeof ProotHelper.isRunning + "|" + typeof ProotHelper.stop
                + "|" + typeof ProotHelper.ensureStartDshStaged);
            done.countDown();
            "ok";
            """.trimIndent(),
            20,
        )
        println("ProotHelper api: $out")
        assertTrue("helper API missing: $out", out.contains("object|function|function|function|function"))
    }

    @Test
    fun isRunningIsFalseBeforeStart() {
        val out = eval(
            """
            resultRef.set("running=" + ProotHelper.isRunning());
            done.countDown();
            "ok";
            """.trimIndent(),
            20,
        )
        println("ProotHelper isRunning: $out")
        assertTrue("expected running=false, got: $out", out.contains("running=false"))
    }

    /**
     * Sandbox smoke test: boot it and read output back through the script
     * callbacks. Uses a shell builtin so it does not depend on the dsh payload.
     *
     * Skipped when the sandbox is not staged, because staging extracts a ~28 MB
     * rootfs and belongs to [ProotRuntimeJsTest].
     */
    @Test
    fun scriptCanSpawnAndReadSandboxOutput() {
        val prootDir = File(appContext.filesDir, "proot")
        val bash = File(File(prootDir, "rootfs"), "bin/bash")
        val staged = File(prootDir, "proot").isFile && bash.isFile && bash.canExecute()
        println("sandbox staged: $staged")
        if (!staged) {
            println("sandbox not staged; skipping spawn check")
            return
        }
        // ProotHelper owns the dsh command; drive ProotRuntime directly here so
        // the test does not depend on startDsh.sh existing.
        val out = eval(
            """
            // argv is appended after "/bin/bash" inside the sandbox; use a builtin.
            ProotRuntime.start(appContext, ["-c", "echo proot-helper-ok"],
                function(line, isError) {
                    if (!isError && String(line).indexOf("proot-helper-ok") >= 0) {
                        resultRef.set("line=" + line + " err=" + isError);
                    }
                },
                function(code) {
                    done.countDown();
                });
            "started";
            """.trimIndent(),
            180,
        )
        println("sandbox run: $out")
        assertTrue("no output from sandbox command: $out", out.contains("proot-helper-ok"))
    }
}
