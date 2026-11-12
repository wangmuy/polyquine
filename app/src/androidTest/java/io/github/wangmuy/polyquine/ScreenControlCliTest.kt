package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * The two shell CLIs: their help text, and the conventions the help is allowed to promise.
 *
 * These are shell scripts, so they cannot be executed here — they need `/system/bin/sh`, `python3`
 * from the Debian rootfs, `rish`, and a running privileged process. What *can* be checked
 * mechanically is the part that rots silently:
 *
 *  - a CRLF line ending makes the shebang `/system/bin/sh\r` and the script refuses to start with
 *    "bad interpreter", which reads as "the CLI is missing" rather than "the file has the wrong
 *    line endings". That happened while editing these very files.
 *  - help text that omits a subcommand or an option is worse than no help, because the reader
 *    concludes the feature does not exist.
 *  - `usage` must be reachable, and explicitly requested help must reach stdout.
 *
 * The assertions are about the *text*, not about behaviour: behaviour depends on the device, and a
 * test that needs a live virtual display would be skipped most of the time.
 */
@RunWith(AndroidJUnit4::class)
class ScreenControlCliTest {

    private val DOLLAR = "$"

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    /**
     * Locate an extracted CLI.
     *
     * The apps are extracted to `files/polyapps/<name>/assets/<cli>` once they have been launched.
     * A device that never opened them has nothing there, and the APK's own assets do not contain
     * the unpacked script (the zip does). So a missing file skips with a message naming the path
     * rather than failing: "not extracted yet" is not a defect in the script.
     */
    private fun cliFile(app: String, name: String): File? {
        val file = File(context.filesDir, "polyapps/$app/assets/$name")
        if (file.isFile) return file
        android.util.Log.i("ScreenControlCli", "skipped: $name not extracted at ${file.absolutePath}")
        return null
    }

    /**
     * A shell script whose first line ends in CR cannot run.
     *
     * The kernel takes the whole first line as the interpreter path, so the failure reads
     * `bad interpreter: No such file or directory` — which points at the interpreter, not at the
     * line ending. The check itself is a byte scan.
     */
    /**
     * Help must say, per command, which id form the platform call underneath wants.
     *
     * The two forms are resolved internally, so a caller only needs to know it can pass either —
     * but the table also documents *why* `tree` is special (no `-d` on `uiautomator dump`) and why
     * `capture` alone needs the token. Without that, the next person re-derives it from the bugs
     * this round fixed.
     */
    @Test
    fun bothClisDocumentWhichIdEachCommandNeeds() {
        val so = cliFile(app = "screenops", name = "screenops") ?: return
        val soText = so.readText()
        // Anchored on the per-command table itself. Several of these strings also appear in the
        // prose sections, so assering them alone let a mutation that deleted the whole table pass.
        assertTrue(
            "screenops help must carry a per-command id table (heading is the anchor)",
            soText.contains("## which id each command needs"),
        )
        assertTrue(
            "the table must say what each command passes to the platform",
            soText.contains("platform call gets"),
        )
        assertTrue(
            "the table must name capture as the one command needing the token",
            soText.contains("capture    logical|unique  **unique**"),
        )
        assertTrue(
            "the table must show that tap/swipe/text/key take the logical id",
            soText.contains("input -d <logical> tap"),
        )
        assertTrue(
            "screenops help must state that --display accepts either id form",
            soText.contains("accepts **either** form everywhere"),
        )
        assertTrue(
            "screenops help must explain why tree cannot address a non-main display by itself",
            soText.contains("uiautomator dump") && soText.contains("no `-d`"),
        )
        assertTrue(
            "screenops help must show both id forms in the displays reply",
            soText.contains("\"logical\":0") && soText.contains("\"unique\":\""),
        )

        val vd = cliFile(app = "virtdisp", name = "virtdisp") ?: return
        val vdText = vd.readText()
        assertTrue(
            "virtdisp help must state that every command takes either form",
            vdText.contains("accepts either"),
        )
        assertTrue(
            "virtdisp help must say create returns both id and logicalId",
            vdText.contains("logicalId"),
        )
        assertTrue(
            "virtdisp help must say it only addresses displays it created",
            vdText.contains("Only displays this capability created"),
        )
    }

    /**
     * The CLI must not conflate the two display id spaces.
     *
     * This is a static-text assertion on purpose: the failure it guards against is a *code* shape
     * (`screencap -d` being fed the logical id, or `screencap -h` stderr being discarded), and
     * catching it here costs nothing while catching it on device needs a live Shizuku.
     */
    @Test
    fun screenopsKeepsLogicalAndUniqueIdsApart() {
        val cli = cliFile(app = "screenops", name = "screenops") ?: return
        val text = cli.readText()

        assertTrue(
            "`screencap -d` takes the 19-digit token, never the logical id; the capture path must " +
                "use the token. Feeding it the logical id is what made capture never produce a file.",
            text.contains("screencap -d " + DOLLAR + "UNIQUE"),
        )
        assertFalse(
            "capture must not pass the logical id to screencap",
            text.contains("screencap -d " + DOLLAR + "LOGICAL"),
        )
        assertTrue(
            "`input -d` takes the logical id",
            text.contains("input -d " + DOLLAR + "LOGICAL"),
        )
        // `screencap -h` writes its usage to stderr. Discarding stderr makes the default-display
        // token unreadable, which is what made `displays` fail without privilege.
        assertFalse(
            "`screencap -h` prints to stderr, so 2>/dev/null throws the answer away",
            text.contains("screencap -h 2>/dev/null"),
        )
        assertTrue(
            "every screencap -h read must merge stderr",
            text.contains("screencap -h 2>&1"),
        )
        // `displays` must report both id forms, or a caller cannot address a screen by the one it has.
        assertTrue("displays must report the logical id", text.contains("\"logical\":"))
        assertTrue("displays must report the unique id", text.contains("\"unique\":"))
    }

    @Test
    fun cliScriptsUseUnixLineEndings() {
        for ((app, name) in listOf("screenops" to "screenops", "virtdisp" to "virtdisp")) {
            val file = cliFile(app, name) ?: continue
            val bytes = file.readBytes()
            val cr = bytes.indexOf('\r'.code.toByte())
            assertEquals(
                "$name contains a CR at byte $cr; the shebang becomes '/system/bin/sh\\r' and the " +
                    "script fails with 'bad interpreter'",
                -1,
                cr,
            )
            assertTrue(
                "$name must start with the Android shell shebang",
                String(bytes, 0, minOf(20, bytes.size), Charsets.UTF_8).startsWith("#!/system/bin/sh"),
            )
        }
    }

    @Test
    fun virtdispHelpNamesEverySubcommandAndTheWindowingModes() {
        val file = cliFile("virtdisp", "virtdisp") ?: return
        val text = file.readText(Charsets.UTF_8)

        for (sub in listOf("create", "destroy", "list", "status", "launch", "tree")) {
            assertTrue("virtdisp help must mention 'virtdisp $sub'", text.contains("virtdisp  $sub") ||
                text.contains("virtdisp $sub"))
        }
        // The option exists because of a measured platform fact, so the help has to carry it.
        assertTrue("help must document --windowing-mode", text.contains("--windowing-mode"))
        for (mode in listOf("fullscreen", "freeform", "split")) {
            assertTrue("help must name the '$mode' mode", text.contains(mode))
        }
        assertTrue(
            "help must say freeform needs the global setting, or a caller wonders why mode 5 " +
                "behaves like fullscreen",
            text.contains("enable_freeform_support"),
        )
        assertTrue("help must mention --package for tree", text.contains("--package"))
        assertTrue("help must mention --wait for tree", text.contains("--wait"))
        assertTrue(
            "help must say a tree reply names the windows it found, since that is how a caller " +
                "detects a wrong selection",
            text.contains("\"windows\""),
        )
    }

    @Test
    fun screenopsHelpNamesEverySubcommandAndTheDelegation() {
        val file = cliFile("screenops", "screenops") ?: return
        val text = file.readText(Charsets.UTF_8)

        for (sub in listOf("displays", "tree", "capture", "tap", "swipe", "text", "key")) {
            assertTrue(
                "screenops help must mention 'screenops $sub'",
                text.contains("screenops $sub") || text.contains("screenops  $sub"),
            )
        }
        // `tree` on a virtual display delegates; a caller who does not know that reads the exit-127
        // message as "unsupported" instead of "start the other app".
        assertTrue("help must explain tree delegation", text.contains("delegat"))
        assertTrue("help must name virtdisp as the delegation target", text.contains("virtdisp"))
        assertTrue(
            "help must say the id space is logical, because screencap takes the 19-digit token",
            text.contains("token"),
        )
    }

    @Test
    fun bothClisAnswerDashHAndSendRequestedHelpToStdout() {
        for ((app, name) in listOf("screenops" to "screenops", "virtdisp" to "virtdisp")) {
            val file = cliFile(app, name) ?: continue
            val text = file.readText(Charsets.UTF_8)
            assertTrue("$name must accept -h and --help", text.contains("-h|--help)"))
            assertTrue(
                "$name must send explicitly requested help to stdout, so `$name --help | less` " +
                    "shows something instead of nothing",
                text.contains("usage stdout"),
            )
        }
    }
}
