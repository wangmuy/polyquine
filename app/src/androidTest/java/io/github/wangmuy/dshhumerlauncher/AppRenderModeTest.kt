package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * The app-to-engine dispatch: which renderer an app declares, and which Activity
 * that maps to.
 *
 * These are conventions, not types — a `hummerapp.json` field and a directory
 * name — so nothing in the compiler catches them drifting. The tests pin the
 * three things that would otherwise fail silently:
 *
 *  1. a Rhino app is recognised from its manifest,
 *  2. an unknown/absent `render` falls back to Hummer (not to Rhino),
 *  3. the launch Intent targets the right Activity with the extras that Activity
 *     actually reads.
 */
@RunWith(AndroidJUnit4::class)
class AppRenderModeTest {

    private lateinit var ctx: Context

    @Before
    fun setUp() {
        ctx = InstrumentationRegistry.getInstrumentation().targetContext
    }

    /** Write an extracted-app directory with the given manifest body. */
    private fun stageApp(name: String, manifestJson: String?): File {
        val dir = HummerAppLoader.getAppDir(ctx, name)
        dir.mkdirs()
        // index.js is what makes an app "listable"; create it so the app is real.
        File(dir, "index.js").writeText("// test app\n")
        if (manifestJson != null) {
            File(dir, "hummerapp.json").writeText(manifestJson)
        } else {
            File(dir, "hummerapp.json").delete()
        }
        return dir
    }

    @Test
    fun rhinoAppIsRecognisedFromItsManifest() {
        stageApp("rendertest-rhino", """{"app":{"name":"x"},"render":"rhino"}""")
        assertEquals(
            HummerAppLoader.RENDER_RHINO,
            HummerAppLoader.renderMode(ctx, "rendertest-rhino"),
        )
    }

    @Test
    fun hummerIsTheDefaultWhenRenderIsAbsent() {
        stageApp("rendertest-default", """{"app":{"name":"x"}}""")
        assertEquals(
            HummerAppLoader.RENDER_HUMMER,
            HummerAppLoader.renderMode(ctx, "rendertest-default"),
        )
    }

    /**
     * An unrecognised value must not be treated as Rhino: guessing wrong there
     * hands a Hummer app to the Rhino host, which would fail to find its
     * `index.js` in the shape it expects and present as an empty screen.
     */
    @Test
    fun unknownRenderModeFallsBackToHummer() {
        stageApp("rendertest-bogus", """{"app":{"name":"x"},"render":"webview"}""")
        assertEquals(
            HummerAppLoader.RENDER_HUMMER,
            HummerAppLoader.renderMode(ctx, "rendertest-bogus"),
        )
    }

    /** A malformed manifest must not throw out of the launcher. */
    @Test
    fun malformedManifestFallsBackToHummer() {
        stageApp("rendertest-broken", "{ this is not json")
        assertEquals(
            HummerAppLoader.RENDER_HUMMER,
            HummerAppLoader.renderMode(ctx, "rendertest-broken"),
        )
    }

    @Test
    fun rhinoAppLaunchesScriptedActivity() {
        stageApp("rendertest-rhino2", """{"app":{"name":"x"},"render":"rhino"}""")
        val intent = HummerAppLoader.buildLaunchIntent(ctx, "rendertest-rhino2")

        assertEquals(
            "a rhino app must be run by ScriptedActivity",
            ScriptedActivity::class.java.name,
            intent.component?.className,
        )
        assertEquals("rendertest-rhino2", intent.getStringExtra(ScriptedActivity.EXTRA_APP_NAME))
        assertEquals("index", intent.getStringExtra(ScriptedActivity.EXTRA_SCRIPT))
        // Empty (not null) pins the lookup to the app root rather than `js/`.
        assertEquals("", intent.getStringExtra(ScriptedActivity.EXTRA_SCRIPT_DIR))
    }

    @Test
    fun hummerAppLaunchesHummerPageActivity() {
        stageApp("rendertest-hummer", """{"app":{"name":"x"},"render":"hummer"}""")
        val intent = HummerAppLoader.buildLaunchIntent(ctx, "rendertest-hummer")

        assertEquals(
            HummerPageActivity::class.java.name,
            intent.component?.className,
        )
        // HummerPageActivity reads this key as a bare string; there is no constant.
        assertEquals("rendertest-hummer", intent.getStringExtra("extra_app_name"))
    }

    /** The bundled Rhino app must actually declare itself as one. */
    @Test
    fun bundledNativeFileManagerDeclaresRhino() {
        val dir = HummerAppLoader.getAppDir(ctx, "nativefm")
        assertTrue(
            "nativefm was not extracted; install and run the app once first",
            dir.isDirectory,
        )
        assertEquals(
            "nativefm must declare render=rhino in its hummerapp.json",
            HummerAppLoader.RENDER_RHINO,
            HummerAppLoader.renderMode(ctx, "nativefm"),
        )
    }

    /**
     * Remove the synthetic apps.
     *
     * In `@After`, not a test: JUnit does not guarantee method order, so a
     * cleanup test could run before the tests whose fixtures it deletes.
     */
    @After
    fun cleanupSyntheticApps() {
        for (n in SYNTHETIC_APPS) {
            HummerAppLoader.getAppDir(ctx, n).deleteRecursively()
        }
    }

    private companion object {
        val SYNTHETIC_APPS = listOf(
            "rendertest-rhino", "rendertest-default", "rendertest-bogus",
            "rendertest-broken", "rendertest-rhino2", "rendertest-hummer",
        )
    }
}
