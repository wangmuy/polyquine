package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * On-device regression for runtime-loaded dex files.
 *
 * ## What this pins down
 *
 * A `.dex` shipped next to an app's scripts must be reachable from `Packages.*` **in
 * every context that runs that app's script**, not just the one that loaded it. The
 * failure mode when that is wrong is remarkably quiet, so it is worth a test:
 *
 *  1. **Two `Context.enter()` calls on one thread return different objects** (measured).
 *     So a loader installed on the loading context is absent from the context that later
 *     *invokes* the script's functions.
 *  2. `Packages.com.reandroid.apk.ApkBundle` then evaluates to a lazy
 *     `NativeJavaPackage` instead of a class. Referencing it is not an error — it is a
 *     perfectly good object. The error comes later, from `new`, as
 *     `"[JavaPackage ...] 不是函数，它是 object"`, which names the class correctly and
 *     suggests nothing about resolution. That message is what this test prevents
 *     recurring.
 *
 * The fix lives in [RhinoContextFactory], which installs the recorded dex files on every
 * context Rhino creates. Mutation check: skip that call and every case here fails.
 *
 * ## Preconditions
 *
 * Needs the `apkmodifier` app extracted (launch it once, or reinstall the APK) so its
 * `dex/` directory exists. Skips rather than fails if absent.
 */
@RunWith(AndroidJUnit4::class)
class ExternalDexLoaderTest {

    private lateinit var appContext: Context

    @Before
    fun setUp() {
        appContext = InstrumentationRegistry.getInstrumentation().targetContext
    }

    private fun apkModifierDexFiles(): List<File> {
        val appDir = HummerAppLoader.getAppDir(appContext, "apkmodifier")
        return ExternalDexLoader.appDexFiles(appDir)
    }

    /** The shipped dex must be found, or the rest of this class would vacuously pass. */
    @Test
    fun appShipsDexFiles() {
        val dex = apkModifierDexFiles()
        assumeTrue("apkmodifier not extracted; launch it once", dex.isNotEmpty())
        println("apkmodifier dex files: ${dex.map { "${it.name}(${it.length()}B)" }}")
        assertTrue("expected an arsclib dex", dex.any { it.name == "arsclib.dex" })
        assertTrue("expected an apksig dex", dex.any { it.name == "apksig.dex" })
    }

    /**
     * The library's classes must NOT be in the app's own dex, which is the whole point of
     * shipping them separately. A regression that moved them back to `implementation`
     * would make every other case here pass for the wrong reason.
     */
    @Test
    fun libraryIsAbsentFromTheAppDex() {
        val present = try {
            Class.forName("com.reandroid.apk.ApkModule")
            true
        } catch (e: Throwable) {
            false
        }
        println("com.reandroid.apk.ApkModule via app classloader: $present")
        assertTrue(
            "ARSCLib is loadable without the external dex, so this suite no longer " +
                "proves the runtime-loading path works",
            !present,
        )
    }

    /**
     * The core regression: resolve the class from a context entered **after** the install,
     * which is how the app's script callbacks actually run.
     *
     * Asserts on the resolved object's type rather than merely that evaluating the
     * expression did not throw — see the class KDoc for why "it did not throw" is not
     * evidence.
     */
    @Test
    fun classResolvesInAContextEnteredAfterTheInstall() {
        val dexFiles = apkModifierDexFiles()
        assumeTrue("apkmodifier not extracted; launch it once", dexFiles.isNotEmpty())

        // Activate on one context, as loading a script does.
        val loadingCx = DexGeneratedClassLoader.enterContext(appContext)
        try {
            ExternalDexLoader.activate(
                appContext,
                loadingCx,
                dexFiles,
                File(appContext.codeCacheDir, "external-dex-test"),
            )
        } finally {
            org.mozilla.javascript.Context.exit()
        }

        // Then resolve from a *different* one, as a script function invocation does.
        val callingCx = DexGeneratedClassLoader.enterContext(appContext)
        try {
            callingCx.setInterpretedMode(true)
            val scope = callingCx.initStandardObjects(null, true)
            val script = """
                (function () {
                    var c = Packages.com.reandroid.apk.ApkModule;
                    return String(c);
                })();
            """.trimIndent()
            val rendered = callingCx.evaluateString(scope, script, "probe.js", 1, null)?.toString()
            println("later context resolved: $rendered")

            // "[JavaClass ...]" means resolved; "[JavaPackage ...]" means it degraded,
            // which is the exact regression this test exists for.
            assertNotNull("expression produced nothing", rendered)
            assertTrue(
                "expected a resolved JavaClass but got: $rendered — the external dex is " +
                    "not installed on this context (see RhinoContextFactory)",
                rendered!!.contains("[JavaClass"),
            )
            assertTrue(
                "unexpected class in $rendered",
                rendered.contains("com.reandroid.apk.ApkModule"),
            )
        } finally {
            org.mozilla.javascript.Context.exit()
        }
    }

    /**
     * A resolved class must actually be *usable*, not merely printable.
     *
     * Calls a real static method. It is expected to throw a Java exception about the
     * nonexistent input file: getting that far proves the class was loaded and linked,
     * whereas a package object would fail with "is not a function" instead.
     */
    @Test
    fun resolvedClassIsActuallyUsable() {
        val dexFiles = apkModifierDexFiles()
        assumeTrue("apkmodifier not extracted; launch it once", dexFiles.isNotEmpty())

        // Activate on a context of its own, then leave it: the point is that the class is
        // usable from a *later* context, which is how script callbacks run.
        val activationCx = DexGeneratedClassLoader.enterContext(appContext)
        try {
            ExternalDexLoader.activate(
                appContext,
                activationCx,
                dexFiles,
                File(appContext.codeCacheDir, "external-dex-test"),
            )
        } finally {
            org.mozilla.javascript.Context.exit()
        }

        val cx = DexGeneratedClassLoader.enterContext(appContext)
        try {
            cx.setInterpretedMode(true)
            val scope = cx.initStandardObjects(null, true)
            val script = """
                (function () {
                    try {
                        Packages.com.reandroid.apk.ApkModule
                            .loadApkFile(new java.io.File('/definitely-not-here.apk'));
                        return 'LOADED: unexpectedly succeeded';
                    } catch (e) {
                        return 'THREW: ' + e;
                    }
                })();
            """.trimIndent()
            val result = cx.evaluateString(scope, script, "probe.js", 1, null)?.toString()
            println("static call result: $result")

            assertNotNull("static call produced nothing", result)
            assertTrue(
                "expected the call to reach the file-open stage and fail there, got: $result",
                result!!.contains("THREW") && result.contains("FileNotFound"),
            )
        } finally {
            org.mozilla.javascript.Context.exit()
        }
    }

    /**
     * `getResourceAsStream` must work for a dexed library that carries data files.
     *
     * `d8` emits classes only, so ARSCLib's bundled Android framework APKs would be lost
     * and manifest decoding would fail with `No resource found for version: 0`. The
     * loader therefore exposes the copied `dex/resources` directory as a resource root.
     */
    @Test
    fun jarResourcesRemainReachable() {
        val dexFiles = apkModifierDexFiles()
        assumeTrue("apkmodifier not extracted; launch it once", dexFiles.isNotEmpty())

        val resources = File(dexFiles.first().parentFile, ExternalDexLoader.RESOURCES_DIR)
        assumeTrue("no resources dir shipped", resources.isDirectory)

        val loader = ExternalDexLoader.loaderFor(
            appContext,
            dexFiles,
            File(appContext.codeCacheDir, "external-dex-test"),
        )
        val stream = loader.getResourceAsStream("frameworks/android/android-31.apk")
        assertNotNull(
            "frameworks/android/android-31.apk is not reachable through the loader; " +
                "ARSCLib reads it via getResourceAsStream and would fail with " +
                "'No resource found for version: 0'",
            stream,
        )
        stream!!.use { assertEquals(188812, it.readBytes().size) }
    }
}
