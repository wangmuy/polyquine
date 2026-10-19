package io.github.wangmuy.dshhumerlauncher

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Regression test for the pi app's installer contract.
 *
 * `rhinoapp-src/pi` is a Rhino app whose `lib/PiInstaller.js` encodes two
 * behaviours that are invisible from Kotlin and that were each a bug found only by
 * running on device:
 *
 *  1. **The install runs once.** Guarded by `/root/.pi_installed` in the persistent
 *     HOME, which records the installed package spec. The marker is only written
 *     after the `pi` binary is verified, so an interrupted install retries instead
 *     of being permanently half-done.
 *
 *  2. **A failed install must be recoverable.** `npm install -g` creates
 *     `/root/node/bin/pi` as a symlink owned by **root** (the sandbox runs as fake
 *     root). If an install is interrupted, that symlink survives while the package
 *     does not, and npm then refuses to overwrite it:
 *
 *         npm error code EEXIST: file already exists
 *
 *     Worse, the host *cannot* delete it — unlinking from the app's uid gives
 *     "Permission denied", because the file belongs to root. Only proot (fake root
 *     inside) can remove it, so the recovery command has to live in the install
 *     script itself.
 *
 * The generated file is asserted rather than the JS source, matching the approach
 * used for the proot wrapper: the risk is in what actually lands on disk.
 *
 * Skips when the app has not been extracted yet, which is device state rather than
 * something this test should force.
 */
@RunWith(AndroidJUnit4::class)
class PiAppJsTest {

    private val appDir: File
        get() = File(
            InstrumentationRegistry.getInstrumentation().targetContext.filesDir,
            "hummerapps/pi",
        )

    private fun libSource(name: String): String {
        val extracted = File(appDir, "lib/$name")
        if (extracted.isFile) return extracted.readText(Charsets.UTF_8)
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        val found = java.util.concurrent.atomic.AtomicReference<String>()
        ctx.assets.open("hummerapps/pi.zip").use { input ->
            java.util.zip.ZipInputStream(input).use { zis ->
                var e = zis.nextEntry
                while (e != null) {
                    if (e.name == "lib/$name") {
                        found.set(zis.readBytes().toString(Charsets.UTF_8))
                        break
                    }
                    e = zis.nextEntry
                }
            }
        }
        return found.get() ?: error("lib/$name not found")
    }

    @Test
    fun installerIsIdempotentAndSelfHealing() {
        val src = libSource("PiInstaller.js")
        println("PiInstaller.js:\n$src")

        // Idempotence: a marker drives the skip, and it is compared against the
        // pinned spec so changing the pin reinstalls.
        assertTrue("must guard installation with a marker", src.contains(".pi_installed"))
        assertTrue("marker must record the package spec", src.contains("PACKAGE"))
        assertTrue("must expose an idempotent entry point", src.contains("function ensure("))

        // Self-healing: the dangling root-owned symlink has to be removed from
        // *inside* the sandbox before npm runs.
        assertTrue(
            "must remove a stale /root/node/bin/pi before installing, or an " +
                "interrupted install fails permanently with EEXIST",
            src.contains("rm -f /root/node/bin/pi"),
        )

        // The install must not be blocked by, or disturb, a running DSH sandbox:
        // ProotRuntime.start() is a singleton that ignores a second caller.
        //
        // Checked against executable lines only. The header comment explains *why*
        // `start()` is wrong and therefore names it, so a naive substring test over
        // the whole file fails on the documentation rather than on the code.
        val code = src.lineSequence()
            .map { it.trim() }
            .filterNot { it.startsWith("//") || it.startsWith("*") || it.startsWith("/*") }
            .joinToString("\n")
        assertTrue("must use runOnce (non-singleton)", code.contains("ProotRuntime.runOnce"))
        assertTrue(
            "must not call the singleton start() at runtime (start() silently " +
                "ignores the call while another sandbox is running)",
            !code.contains("ProotRuntime.start("),
        )

        // Verification before the marker, so a broken install is retried.
        val verifyIdx = src.indexOf("node/bin/pi")
        val markerIdx = src.indexOf("new java.io.FileWriter(markerFile())")
        assertTrue("must verify the binary exists", verifyIdx > 0)
        assertTrue("must write the marker only after verifying", markerIdx > verifyIdx)
    }

    @Test
    fun appDeclaresThePiConventions() {
        val manifest = File(appDir, "hummerapp.json")
        if (!manifest.isFile) {
            println("pi app not extracted yet; skipping")
            return
        }
        val text = manifest.readText(Charsets.UTF_8)
        println("pi hummerapp.json: $text")
        // Rhino, because the app builds native Android views for its loading UI.
        assertTrue("must render with rhino: $text", text.contains("\"rhino\""))
        // proot (sandbox + NodeBootstrap), and deliberately NOT dsh: pi has nothing
        // to do with DeepSeek Harness, and depending on it would couple two
        // unrelated tools through one shared Node install.
        assertTrue("must depend on proot: $text", text.contains("\"proot\""))
        assertTrue("must not depend on dsh: $text", !text.contains("\"dsh\""))
        assertTrue("must have an index.js entry", File(appDir, "index.js").isFile)
    }

    /**
     * The setup screen must not survive the handoff to the TUI.
     *
     * The pi app exists to *reach* the terminal, not as a destination. Because
     * `startActivity` pushes the TUI **on top** of it, the setup Activity used to
     * remain in the back stack: leaving the TUI landed on "Starting pi…", and a
     * second Back was needed to reach home. Measured before the fix, the stack from
     * home was three deep (home / pi setup / TUI); after it, two (home / TUI).
     *
     * Both behaviours are asserted, because "always finish" and "never show a
     * screen" are each wrong on their own:
     *   - the fast path must skip the screen entirely when everything is ready
     *     (otherwise every launch flickers through it), and
     *   - the setup path must still show it on a real first run (it is the only
     *     feedback during a multi-minute install).
     */
    @Test
    fun handoffReplacesTheSetupScreenRatherThanStackingOnIt() {
        val src = libsOf("index.js")
        val code = src.lineSequence()
            .map { it.trim() }
            .filterNot { it.startsWith("//") || it.startsWith("*") || it.startsWith("/*") }
            .joinToString("\n")

        assertTrue(
            "the launcher must finish() after starting the TUI, or Back from the " +
                "TUI returns to the setup screen instead of home",
            code.contains("a.finish()") || code.contains("finish()"),
        )
        assertTrue(
            "the handoff must be shared so both the fast path and the setup path " +
                "close the Activity",
            code.contains("launchTuiAndFinish"),
        )
        assertTrue(
            "there must be a readiness check to skip the setup screen when pi is " +
                "already installed",
            code.contains("isFullyPrepared"),
        )
        // The fast path must not build the view before deciding: that is what makes
        // it fast, and it is why appendLine has to tolerate a null view.
        val fastPath = code.substringAfter("if (!mBusy && isFullyPrepared())")
            .substringBefore("a.setContentView(buildLayout(a))")
        assertTrue(
            "the fast path must not set a content view before launching",
            !fastPath.contains("setContentView"),
        )
        // appendLine is called on the fast path (a launch failure), where mLog is
        // null because no view was built. Without this guard that path throws.
        assertTrue(
            "appendLine must tolerate a null view (the fast path never builds one)",
            code.contains("if (mLog == null) return;"),
        )
    }

    /** The pi app's own script source, by file name. */
    private fun libsOf(name: String): String {
        val file = File(appDir, name)
        if (file.isFile) return file.readText(Charsets.UTF_8)
        return libSource(name)
    }
}
