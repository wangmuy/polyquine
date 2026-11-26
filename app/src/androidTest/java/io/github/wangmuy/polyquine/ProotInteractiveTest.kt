package io.github.wangmuy.polyquine

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Verifies `ProotRuntime.startInteractive`, the sandbox PTY used by the TUI app.
 *
 * ## Why the callbacks are JVM objects here, not JS functions
 *
 * The obvious test would pass JS callbacks and let the script wait for them. That
 * deadlocks: `evaluateString` does not return while the script runs, so the test
 * thread holds a Rhino context, and the session's worker thread then tries to
 * enter Rhino to invoke those JS callbacks. Two threads inside one interpreted
 * scope is not a supported arrangement, and it hangs rather than failing.
 *
 * The real app never does that: `startInteractive` is called from `onCreate` and
 * returns immediately, so the callbacks arrive with no JS on the stack. These
 * tests mirror that shape — the script starts the session and returns, then the
 * Kotlin side waits on a latch that the (JVM) callbacks count down. The JS
 * callback path itself is exercised by the DSH start path in production.
 */
@RunWith(AndroidJUnit4::class)
class ProotInteractiveTest {

    private lateinit var ctx: Context

    @Before
    fun setUp() {
        ctx = InstrumentationRegistry.getInstrumentation().targetContext
    }

    /** Collects raw session output and signals exit. Callable from any thread. */
    class Collector {
        val chunks: MutableList<String> = Collections.synchronizedList(ArrayList())
        val exitCode = AtomicReference<Int?>()
        val exited = CountDownLatch(1)

        @Suppress("unused") // invoked from script
        fun onBytes(chunk: String) {
            chunks.add(chunk)
        }

        @Suppress("unused") // invoked from script
        fun onExit(code: Int) {
            exitCode.set(code)
            exited.countDown()
        }

        fun text(): String = synchronized(chunks) { chunks.joinToString("") }
    }

    /**
     * Every proot library, alphabetical, as `ScriptExecutor` loads them.
     *
     * Concatenated from a **discovered** list rather than two hard-coded files: adding `StagingLock.js` left
     * this test loading a subset, and every case that staged the sandbox failed with
     * `ReferenceError: "StagingLock" 未定义` while the device was fine.
     */
    private fun prootLibraries(): String {
        val dir = HummerAppLoader.getAppDir(ctx, "proot")
        val libDir = File(dir, "lib")
        assertTrue("proot app not extracted; run the app once first", libDir.isDirectory)
        val files = libDir.listFiles { f -> f.isFile && f.name.endsWith(".js") }
        assertTrue("no libraries under ${libDir.absolutePath}", files != null && files.isNotEmpty())
        return files!!.sortedBy { it.name }.joinToString("\n") { it.readText(Charsets.UTF_8) }
    }

    /**
     * Run one script, giving it [timeoutSec] to return.
     *
     * The script itself must not block: it starts a session and returns, and the
     * waiting happens on the calling thread.
     */
    private fun eval(script: String, timeoutSec: Long = 120) {
        val cx = DexGeneratedClassLoader.enterContext(ctx)
        try {
            cx.setInterpretedMode(true)
            cx.languageVersion = org.mozilla.javascript.Context.VERSION_ES6
            val scope = cx.initStandardObjects(null, true)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "appContext", ctx)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "SingletonRegistry", SingletonRegistry)
            cx.evaluateString(scope, script, "interactive-probe", 1, null)
        } finally {
            org.mozilla.javascript.Context.exit()
        }
    }

    /** Stage the sandbox (first run extracts a ~28 MB rootfs). */
    @Test
    fun stageSandbox() {
        val libs = prootLibraries()
        eval(
            """
            $libs
            ProotRuntime.ensureStaged(appContext);
            'ok';
            """.trimIndent(),
            timeoutSec = 900,
        )
        val bash = File(HummerAppLoader.getAppDir(ctx, "proot"), "").let {
            File(ctx.filesDir, "proot/rootfs/bin/bash")
        }
        assertTrue("rootfs bash missing after staging", bash.isFile && bash.canExecute())
    }

    /**
     * The output half of the interactive contract: a TUI redraw has **no
     * newline**, and a progress repaint is a bare **CR**. Both must survive, and
     * a line-oriented reader destroys both (measured: `readLine()` returns
     * nothing for a 46-byte redraw, and strips the CR).
     *
     * What this test does NOT cover, and why: `write()` and `resize()`. Driving
     * those from here means invoking a JS function that was created in one Rhino
     * context while running under another, which does not reliably resolve — the
     * call silently does nothing and the test hangs. Production never does this
     * (`onCreate` calls `startInteractive` and returns, so there is no JS on the
     * stack when a callback arrives; and input arrives from a WebView callback
     * that has its own context entered by `ScriptExecutor`).
     *
     * Both are instead verified end-to-end against the real sandbox by
     * `tools/probe-interactive.sh`, which drives the same proot+script invocation
     * from a shell and checks a program's actual reply:
     *
     *     GOTREPLY=[PAYLOAD]                     stdin reaches a program
     *     root@localhost:/# echo RESULT_MARKER   an interactive bash runs it
     *     initial=10 20 -> final=30 90           mid-session resize
     */
    @Test
    fun interactiveOutputIsRawUnbufferedAndUnmodified() {
        val libs = prootLibraries()

        val c1 = Collector()
        runSession(
            libs,
            c1,
            """['/bin/bash','-c','printf "NO-NEWLINE"; printf "aaa\rbbb"; printf "\033[1;1HX"']""",
            initialCols = 80,
            initialRows = 24,
        )
        val text1 = c1.text()
        println(
            "io: exit=${c1.exitCode.get()} bytes=${text1.length} " +
                "text=${text1.replace("\u001b", "<ESC>").replace("\r", "<CR>")}"
        )
        assertTrue("session did not exit cleanly", c1.exitCode.get() == 0)
        assertTrue("newline-free output was buffered away", text1.contains("NO-NEWLINE"))
        assertTrue("CR did not survive (line-buffered reader)", text1.contains("aaa\rbbb"))
        assertTrue("escape sequence was stripped", text1.contains("\u001b[1;1H"))
    }

    /**
     * Start one session and wait for it to exit.
     *
     * The waiting happens in Kotlin, not in script: `evaluateString` does not
     * return while the script runs, and the session's worker thread needs to
     * enter Rhino to deliver `onBytes`/`onExit`. Blocking inside the script would
     * put two threads in one interpreted scope, which hangs rather than fails.
     */
    private fun runSession(
        libs: String,
        collector: Collector,
        commandExpr: String,
        initialCols: Int,
        initialRows: Int,
        sessionIdExpr: String = "'test-session'",
    ) {
        val cx = DexGeneratedClassLoader.enterContext(ctx)
        try {
            cx.setInterpretedMode(true)
            cx.languageVersion = org.mozilla.javascript.Context.VERSION_ES6
            val scope = cx.initStandardObjects(null, true)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "appContext", ctx)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "SingletonRegistry", SingletonRegistry)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "collector", collector)
            // The callbacks are wrapped in plain JS functions on purpose. Passing
            // `collector.onBytes` directly would hand Rhino a Java *method*
            // reference, and invoking it from the session thread then fails with
            // "cannot convert ... as 'this'" — Rhino wants a Collector receiver.
            // A JS wrapper has none, which is also the shape production uses.
            cx.evaluateString(
                scope,
                """
                $libs
                ProotRuntime.startInteractive(
                    appContext, $sessionIdExpr, $commandExpr,
                    function (chunk) { collector.onBytes(chunk); },
                    function (code) { collector.onExit(code); },
                    { cols: $initialCols, rows: $initialRows });
                'ok';
                """.trimIndent(),
                "session-start", 1, null,
            )
        } finally {
            org.mozilla.javascript.Context.exit()
        }

        assertTrue(
            "session did not exit within 90s (output so far: ${collector.text().take(300)})",
            collector.exited.await(90, TimeUnit.SECONDS),
        )
    }
}
