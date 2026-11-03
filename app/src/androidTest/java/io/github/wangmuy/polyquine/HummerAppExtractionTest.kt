package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Regression test for stale files left behind by app extraction.
 *
 * ## The bug
 *
 * `ensureExtracted` re-extracts an app when the packaged zip's hash changes, but
 * `extractZip` only ever **wrote** entries -- it never removed anything. So a file
 * that disappeared from the zip (renamed, split up, deleted) stayed on disk
 * indefinitely, and because scripts are loaded from that directory **by name**, a
 * stale `SomeOldScript.js` remained reachable.
 *
 * It was found in the wild rather than theorised: opencode was restructured from a
 * Hummer page (`index.js` + `page.js` + `OpenCodeWebViewActivity.js`) into a rhino
 * app whose `index.js` *is* the WebView host. On a device that had already run the
 * previous build, the two now-deleted scripts were still sitting in
 * `files/polyapps/opencode/` after reinstalling, while a freshly reset device
 * looked correct -- exactly the kind of difference that makes a bug look like
 * "works on my machine".
 *
 * ## What this pins
 *
 * That the **extracted tree is a faithful copy of the zip**, not a union of every
 * version ever shipped. The test plants a file that is not in the zip, forces the
 * staging check to fail, and asserts the file is gone afterwards.
 */
@RunWith(AndroidJUnit4::class)
class HummerAppExtractionTest {

    private val appContext get() = InstrumentationRegistry.getInstrumentation().targetContext

    /**
     * Pick an app that is actually **launchable**, i.e. one whose zip ships an
     * `index.js`.
     *
     * Not `dsh`: it deliberately has no `index.js` (it is reached from a pinned row
     * on the home page), so `isAppStaged` is false for it by design and asserting on
     * it would fail for an unrelated reason. This distinction cost a test run --
     * `assets.list()` returns apps in an unpredictable order, so the first entry is
     * not a safe pick.
     */
    private fun launchablePackagedApp(): String? {
        val zips = appContext.assets.list(HummerAppLoader.ASSETS_DIR) ?: return null
        for (zip in zips.filter { it.endsWith(".zip") }.sorted()) {
            val name = zip.removeSuffix(".zip")
            if (HummerAppLoader.isLibraryOnly(appContext, name)) continue
            val hasIndex = java.util.zip.ZipInputStream(
                appContext.assets.open("${HummerAppLoader.ASSETS_DIR}/$zip")
            ).use { zis ->
                generateSequence { zis.nextEntry }.any { it.name == "index.js" }
            }
            if (hasIndex) return name
        }
        return null
    }

    @Test
    fun reExtractionRemovesFilesThatLeftTheZip() {
        val app = launchablePackagedApp()
        if (app == null) {
            println("no launchable packaged apps; skipping")
            return
        }
        println("exercising app: $app")

        // A file that is deliberately NOT part of the zip, standing in for a script
        // that was renamed or deleted in a later version.
        val staleName = "stale-from-an-older-build.js"
        val appDir = HummerAppLoader.getAppDir(appContext, app)
        val stale = File(appDir, staleName)
        stale.writeText("// left over from an older build\n", Charsets.UTF_8)
        assertTrue("precondition: the stale file should exist", stale.isFile)

        // Drop **both** markers so `ensureExtracted` treats this as a first install and
        // re-extracts rather than skipping. This mirrors the case the test is named for:
        // clearing files that an older build left behind.
        //
        // Both, because either marker means "this tree was recorded", and a recorded tree
        // that now contains an unexpected file reads as *edited* — which `ensureExtracted`
        // deliberately leaves alone so the home page can offer backup/overwrite. That
        // behaviour has its own test (`anEditedAppIsNotOverwrittenByARebuild`).
        File(appDir, ".staged").takeIf { it.isFile }?.delete()
        File(appDir, ".content").takeIf { it.isFile }?.delete()

        HummerAppLoader.ensureExtracted(appContext)

        println("after re-extraction: stale=$stale exists=${stale.exists()}")
        assertFalse(
            "re-extraction must not leave files that are absent from the zip: " +
                "$staleName survived, so a renamed/deleted script stays loadable by " +
                "name from the extracted app directory",
            stale.exists(),
        )

        // And the app must still be intact afterwards, since delete-then-extract
        // would otherwise be a way to lose an app entirely.
        assertTrue(
            "$app was not staged after re-extraction",
            HummerAppLoader.isAppStaged(appContext, app),
        )
        assertTrue(
            "$app lost its entry script during re-extraction",
            File(appDir, "index.js").isFile,
        )
    }

    /**
     * The other half of the same rule: an **edited** tree must survive a version bump.
     *
     * This pins the behaviour that replaced the silent overwrite. Without it, the only thing
     * stopping a regression is the absence of a test — and the failure mode is invisible in
     * normal use, because the app simply keeps launching, just from code the user did not write
     * and did not get back.
     */
    @Test
    fun anEditedAppIsNotOverwrittenByARebuild() {
        val app = launchablePackagedApp()
        if (app == null) {
            println("no launchable packaged apps; skipping")
            return
        }
        val appDir = HummerAppLoader.getAppDir(appContext, app)
        val editName = "agent-edit-marker.js"
        val edit = File(appDir, editName)
        edit.writeText("// written by an agent\n", Charsets.UTF_8)

        // Only the staging marker goes: the content marker stays, so the tree reads as edited
        // while the zip reads as changed — exactly the situation the Update button is for.
        File(appDir, ".staged").takeIf { it.isFile }?.delete()

        HummerAppLoader.ensureExtracted(appContext)

        assertTrue(
            "an edited app was silently overwritten by ensureExtracted; the edit to " +
                "$editName is gone, so the user's (or agent's) work was destroyed",
            edit.isFile,
        )
        val pending = HummerAppLoader.listUpdates(appContext).any { it.name == app }
        assertTrue(
            "the app should be reported as having a pending update so the home page can " +
                "offer backup/overwrite; listUpdates returned none for '$app'",
            pending,
        )
    }
}
