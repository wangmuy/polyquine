package io.github.wangmuy.dshhumerlauncher

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Regression tests for the opencode app's contracts.
 *
 * opencode is the second app to run a **server** in the sandbox, after DSH, and
 * that is what makes these contracts non-obvious:
 *
 *  1. **The ready line arrives on stderr.** dsh's detection requires
 *     `!isError && line.contains(marker)`, because dsh's line comes out on stdout.
 *     Measured on device, opencode writes its whole banner — including
 *     `Web interface: http://127.0.0.1:4096/` — to **stderr**, with stdout at 0
 *     bytes. A faithful copy of dsh's check would therefore never match and the app
 *     would sit on the loading screen forever while the server was actually up.
 *
 *  2. **The port must be pinned.** opencode defaults to a *random* free port
 *     (`--port` default 0), which would make the ready line unmatchable by a
 *     constant. dsh can rely on a fixed 3080; opencode cannot unless it is told.
 *
 *  3. **Managed servers need one slot each.** `ProotRuntime.start` used to key its
 *     process on a single global slot, so the second server's `start()` was
 *     **silently ignored** ("sandbox already running") and the app then loaded a URL
 *     where nothing listened. Slots fix that; measured on device, DSH and opencode
 *     now run side by side as two trees (`dsh-managed-dsh`, `dsh-managed-opencode`).
 *
 * As with the other JS tests, the generated file is asserted rather than the
 * repository source, since the risk is in what actually lands on the device.
 */
@RunWith(AndroidJUnit4::class)
class OpenCodeAppJsTest {

    private val appDir: File
        get() = File(
            InstrumentationRegistry.getInstrumentation().targetContext.filesDir,
            "hummerapps/opencode",
        )

    private fun source(name: String): String {
        val extracted = File(appDir, name)
        if (extracted.isFile) return extracted.readText(Charsets.UTF_8)
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        val found = java.util.concurrent.atomic.AtomicReference<String>()
        ctx.assets.open("hummerapps/opencode.zip").use { input ->
            java.util.zip.ZipInputStream(input).use { zis ->
                var e = zis.nextEntry
                while (e != null) {
                    if (e.name == name) {
                        found.set(zis.readBytes().toString(Charsets.UTF_8))
                        break
                    }
                    e = zis.nextEntry
                }
            }
        }
        return found.get() ?: error("$name not found")
    }

    @Test
    fun readyLineIsDetectedRegardlessOfStream() {
        val helper = source("lib/OpenCodeHelper.js")
        println("OpenCodeHelper.js:\n$helper")

        // The marker is the URL, and detection must NOT be gated on `isError`.
        assertTrue(
            "must define the pinned port (opencode defaults to a random one)",
            helper.contains("4096"),
        )
        assertTrue(
            "must have a ready-line extractor",
            helper.contains("function readyUrlFrom"),
        )

        // The crucial one: neither the helper NOR its call site may consult the
        // error flag. Both halves are checked because the gate is just as easy to
        // add at the call site (that is where dsh has it), and an earlier version of
        // this test only looked inside `readyUrlFrom` -- a mutation that moved the
        // gate to the caller then passed, which is the mutation this now catches.
        //
        // Checked on executable lines only: the comments explain the dsh behaviour
        // and therefore mention `isError`.
        val code = helper.lineSequence()
            .map { it.trim() }
            .filterNot { it.startsWith("//") || it.startsWith("*") || it.startsWith("/*") }
            .joinToString("\n")
        val body = code.substringAfter("function readyUrlFrom")
            .substringBefore("\n    }")
        assertTrue(
            "readyUrlFrom must not require stdout: opencode prints its banner to " +
                "stderr, so an isError check would never match and the app would " +
                "hang on the loading screen",
            !body.contains("isError"),
        )

        // The host script is `index.js`: opencode is a rhino app, so `Load` runs it
        // directly as the activity's script rather than going through a landing page.
        val activityCode = source("index.js").lineSequence()
            .map { it.trim() }
            .filterNot { it.startsWith("//") || it.startsWith("*") || it.startsWith("/*") }
            .joinToString("\n")
        assertTrue(
            "the activity must reach the ready line through the helper",
            activityCode.contains("OpenCodeHelper.readyUrlFrom"),
        )
        val callSite = activityCode.substringAfter("var url = OpenCodeHelper.readyUrlFrom")
            .substringBefore(";")
        assertTrue(
            "the ready-line CALL SITE must not gate on isError either: adding " +
                "`isError ? null : ...` there (copying dsh) silently hangs the app",
            !activityCode.contains("isError ? null : OpenCodeHelper.readyUrlFrom")
                && !callSite.contains("isError"),
        )
    }

    @Test
    fun startScriptInstallsOnceAndPinsThePort() {
        val sh = source("startOpencode.sh")
        println("startOpencode.sh:\n$sh")

        // Comments in this script explain *why* scripts stay enabled, so they name
        // the flag. Check executable lines only, or the assertion fires on its own
        // documentation -- a mistake that has already been made once in this repo.
        val code = sh.lineSequence()
            .map { it.trim() }
            .filterNot { it.startsWith("#") }
            .joinToString("\n")

        // Install-once marker, mirroring dsh's `.env_ready` and pi's marker.
        assertTrue("must guard the install with a marker", code.contains(".opencode_ready"))
        // Scripts must stay ENABLED here: opencode's postinstall is what wires up the
        // platform binary, so `--ignore-scripts` (correct for pi) yields no binary.
        assertTrue(
            "must not use --ignore-scripts: opencode's postinstall selects and " +
                "links the platform binary",
            !code.contains("--ignore-scripts"),
        )
        assertTrue("must pin the port so the ready line is a constant", code.contains("--port 4096"))
        // Best-effort pre-clean: with `set -e`, a failed `rm` would otherwise abort
        // the install that the clean exists to make recoverable.
        assertTrue(
            "the stale-symlink pre-clean must be best-effort (|| true)",
            code.contains("rm -f /root/node/bin/opencode || true"),
        )
        assertTrue(
            "must not mark ready before the binary exists",
            code.indexOf("! -x /root/node/bin/opencode") in 1..code.indexOf("touch ~/.opencode_ready"),
        )
    }

    @Test
    fun managedServersGetOneSlotEach() {
        // Both server-running apps must name their slot, or the second start() is
        // silently ignored and the app loads a dead URL.
        val dshSource = File(
            InstrumentationRegistry.getInstrumentation().targetContext.filesDir,
            "hummerapps/dsh/lib/ProotHelper.js",
        )
        if (dshSource.isFile) {
            assertTrue(
                "dsh must pass its slot to start()",
                dshSource.readText(Charsets.UTF_8).contains("SLOT"),
            )
        }
        val oc = source("lib/OpenCodeHelper.js")
        assertTrue("opencode must define its slot", oc.contains("SLOT"))
        assertTrue(
            "opencode's start() must pass the slot through",
            oc.contains(", SLOT)"),
        )
    }

    @Test
    fun appIsDiscoverableAndDeclaresItsDependencies() {
        val manifest = File(appDir, "hummerapp.json")
        if (!manifest.isFile) {
            println("opencode app not extracted yet; skipping")
            return
        }
        val text = manifest.readText(Charsets.UTF_8)
        println("opencode hummerapp.json: $text")
        // proot for the sandbox + NodeBootstrap; webkit for WebViewHelper.
        assertTrue("must depend on proot: $text", text.contains("\"proot\""))
        assertTrue("must depend on webkit: $text", text.contains("\"webkit\""))
        // Unlike dsh, this app ships an index.js. That is what makes `listApps`
        // include it, so opencode appears in the launcher with no Kotlin or
        // home-page change -- dsh needed a pinned row, which does not generalise.
        assertTrue(
            "must have an index.js so listApps discovers it",
            File(appDir, "index.js").isFile,
        )
        // `render: "rhino"` is what makes `Load` run `index.js` directly as the
        // activity's script. Without it the app is rendered as a *Hummer page*, which
        // means a landing page in between -- and that page is an extra back-stack
        // entry, so leaving opencode lands on it and home takes two Backs. This is
        // the bug that was fixed for the `pi` app, so it is worth pinning here.
        assertTrue(
            "must declare render=rhino so Load goes straight into the WebView: $text",
            text.contains("\"rhino\""),
        )
        // The desktop-ui fix files come from the *webkit* dependency, so there is no
        // separate host script any more: index.js is the only script.
        assertTrue(
            "opencode should have exactly one script (index.js), not a separate host",
            !File(appDir, "OpenCodeWebViewActivity.js").isFile,
        )
    }
}
