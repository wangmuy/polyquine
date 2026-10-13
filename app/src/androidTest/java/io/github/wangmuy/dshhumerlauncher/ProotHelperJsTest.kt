package io.github.wangmuy.dshhumerlauncher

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
        val extracted = File(appContext.filesDir, "hummerapps/dsh/lib/ProotHelper.js")
        if (extracted.isFile) return extracted.readText(Charsets.UTF_8)
        return appContext.assets.open("dsh/lib/ProotHelper.js")
            .use { it.readBytes().toString(Charsets.UTF_8) }
    }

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
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "resultRef", ref)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "done", latch)
            cx.evaluateString(scope, helperSource(), "ProotHelper.js", 1, null)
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
     * The real question: can the script spawn a sandbox command and read its
     * output? Uses a trivial command so it does not depend on the dsh payload.
     * Skipped (passes trivially) when the sandbox assets are not staged, since
     * that needs the multi-hundred-MB rootfs.
     */
    @Test
    fun scriptCanSpawnAndReadSandboxOutput() {
        val staged = PRootLoader.isStaged(appContext)
        println("sandbox staged: $staged")
        if (!staged) {
            println("sandbox not staged; skipping spawn check")
            return
        }
        val out = eval(
            """
            // The argv is appended after "/bin/bash" inside the sandbox, so run a
            // shell builtin: `echo` needs no executable lookup.
            ProotHelper.start(["-c", "echo proot-helper-ok"],
                function(line, isError) {
                    if (!isError && line.indexOf("proot-helper-ok") >= 0) {
                        resultRef.set("line=" + line + " err=" + isError);
                    }
                },
                function(code) {
                    done.countDown();
                });
            "started";
            """.trimIndent(),
            90,
        )
        println("ProotHelper spawn: $out")
        assertTrue("no output from sandbox command: $out", out.contains("proot-helper-ok"))
    }
}
