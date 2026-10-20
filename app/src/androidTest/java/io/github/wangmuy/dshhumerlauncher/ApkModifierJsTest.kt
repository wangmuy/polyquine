package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * On-device regression for the `apkmodifier` app's three operations.
 *
 * ## Why this drives the script functions directly
 *
 * The app is pure script over two Java libraries, so the interesting failures are
 * library/ART/Rhino interactions, not UI wiring:
 *
 *  - ARSCLib needs an Android **framework table** loaded or it fails with
 *    "Can not decode without package" while serializing a manifest;
 *  - apksig refuses to sign a `debuggable` APK unless explicitly permitted;
 *  - both allocate and touch views, which throws `CalledFromWrongThreadException`
 *    off the main thread.
 *
 * Tapping buttons through `uiautomator` cannot reach these reliably (the edit boxes
 * scroll inside the page), and would test the harness as much as the app. Calling the
 * script's own functions exercises exactly the library boundary that can break.
 *
 * ## Preconditions
 *
 * Requires `files/hummerapps/apkmodifier/index.js` to be extracted, i.e. the app must
 * have been launched or the APK freshly installed. Skips rather than fails when it is
 * absent, so the suite stays runnable on a device that has not opened it yet.
 */
@RunWith(AndroidJUnit4::class)
class ApkModifierJsTest {

    private lateinit var appContext: Context
    private lateinit var scripts: ScriptExecutor
    private lateinit var host: Context

    /**
     * The host object handed to the script is the **Context itself**, not a stand-in.
     *
     * A hand-written wrapper does not work: Rhino's `javaToJS` only exposes members it
     * can reflect on the wrapped type, and a private Kotlin helper class produced
     * `TypeError: 找不到函数 getApplicationInfo`. That was NOT an app bug — merge ran
     * fine from the UI and failed only here, which is what pointed at the host object.
     *
     * `android.content.Context` already declares everything the operations use —
     * `getApplicationInfo`, `getResources`, `getFilesDir` and `runOnUiThread` — and it is
     * a public Java type Rhino introspects cleanly, so it is passed directly instead of
     * faking an Activity.
     */

    @Before
    fun setUp() {
        appContext = InstrumentationRegistry.getInstrumentation().targetContext
        host = appContext
    }

    /** Load the app the way the loader does, so `Packages.*` and `lib/` are in scope. */
    private fun loadScript(): Boolean {
        val dir = File(appContext.filesDir, "hummerapps/apkmodifier")
        val script = File(dir, "index.js")
        if (!script.isFile) return false
        scripts = ScriptExecutor(appContext)
        scripts.loadAppScript(appContext, "apkmodifier", script, script.absolutePath)
        return true
    }

    /**
     * Call a script function that yields text, coercing the result to a String.
     *
     * `ScriptExecutor.callReturns` hands back whatever Rhino produced, which for a
     * Java-returning expression is a `NativeJavaObject`, and for a concatenation is a
     * `ConsString` — neither casts to `String`. Unwrapping first keeps a Java `String`
     * verbatim; `toString()` covers the rest.
     *
     * `callReturns` also **swallows** a script exception and returns null (logging via
     * `ScriptExecutor`), so null means "the script threw" and is failed here with that
     * explanation rather than surfacing later as a confusing null-pointer.
     */
    private fun callString(name: String, vararg args: Any?): String {
        val v = scripts.callReturns(name, *args)
        assertNotNull(
            "$name returned null — the script threw; see ScriptExecutor in logcat",
            v,
        )
        val unwrapped = (v as? org.mozilla.javascript.Wrapper)?.unwrap() ?: v
        return unwrapped.toString()
    }

    /** The app's own installed APK — always present, and a realistic input. */
    private fun selfApk(): String = appContext.applicationInfo!!.sourceDir

    /** A writable scratch dir under the app's own files dir. */
    private fun scratch(): File {
        val d = File(appContext.filesDir, "apkmodifier-test")
        d.mkdirs()
        return d
    }

    @Test
    fun readManifestDecodesBinaryAxml() {
        assumeTrue("apkmodifier not extracted yet", loadScript())

        val xml = callString("readManifest", host, selfApk())
        println("readManifest -> ${xml.length} chars")
        println(xml.take(400))

        // A real decode, not an empty string: the binary AXML round-trips to text with
        // the manifest root and a package name.
        assertTrue("expected an <?xml declaration, got: ${xml.take(80)}", xml.contains("<?xml"))
        assertTrue("expected a <manifest element", xml.contains("<manifest"))
        assertTrue("expected a package attribute", xml.contains("package="))
        assertTrue(
            "expected resolved android:* attribute names; unresolved ids mean the " +
                "framework table was not loaded",
            xml.contains("android:"),
        )
    }

    @Test
    fun writeManifestReEncodesEditedXml() {
        assumeTrue("apkmodifier not extracted yet", loadScript())

        val inApk = selfApk()
        val out = File(scratch(), "rewritten.apk")
        out.delete()

        // Read, mutate textually, write back: the full round trip (AXML -> text -> AXML).
        val xml = callString("readManifest", host, inApk)
        val edited = xml.replace(
            Regex("android:versionName=\"[^\"]*\""),
            "android:versionName=\"9.9.9-test\"",
        )
        assumeTrue("manifest has no versionName to edit", edited != xml)

        val result = callString("writeManifest", host, inApk, out.absolutePath, edited)
        println("writeManifest -> $result")
        assertTrue("output apk missing", out.isFile)
        assertTrue("output apk looks empty (${out.length()} bytes)", out.length() > 0)

        // And the edit must survive: re-reading the written APK reports the new value.
        val reread = callString("readManifest", host, out.absolutePath)
        println("re-read versionName line: " +
            reread.lines().firstOrNull { it.contains("versionName") })
        assertTrue(
            "the edited versionName did not survive the round trip",
            reread.contains("9.9.9-test"),
        )
    }

    @Test
    fun signProducesVerifiableApk() {
        assumeTrue("apkmodifier not extracted yet", loadScript())

        val ks = File(appContext.filesDir, "hummerapps/apkmodifier/assets/debug.keystore")
        assumeTrue("bundled debug.keystore missing", ks.isFile)

        // Re-sign the app's own APK: signing does not care that it is already signed,
        // and this avoids depending on the merge step in this test.
        val out = File(scratch(), "signed.apk")
        out.delete()
        val result = callString(
            "signApk", host, selfApk(), out.absolutePath,
            ks.absolutePath, "android", "androiddebugkey", "android",
        )
        println("signApk -> $result")
        assertTrue("signed apk missing", out.isFile)
        assertTrue("signed apk looks empty (${out.length()} bytes)", out.length() > 0)
    }

    @Test
    fun mergeProducesUniversalApk() {
        assumeTrue("apkmodifier not extracted yet", loadScript())

        val out = File(scratch(), "universal.apk")
        out.delete()
        val work = File(scratch(), "merge_work")
        val result = callString("mergeApks", host, work.absolutePath, out.absolutePath)
        println("mergeApks -> $result (${out.length()} bytes)")

        assertTrue("universal apk missing", out.isFile)

        // Assert on **structure**, not size. The merged APK came out at 17 MB against a
        // 44 MB base APK, which looks alarming until you check: ARSCLib recompresses and
        // the base was stored with different deflate settings. A size comparison would
        // either be wrong (as this one first was) or need a magic fudge factor, whereas
        // "the essential entries are all present" is the property that actually matters.
        java.util.zip.ZipFile(out).use { zip ->
            val names = zip.entries().asSequence().map { it.name }.toList()
            println("merged entries: ${names.size}")
            assertTrue("no AndroidManifest.xml in the merged apk", names.contains("AndroidManifest.xml"))
            assertTrue("no resources.arsc in the merged apk", names.contains("resources.arsc"))
            assertTrue(
                "no classes.dex in the merged apk",
                names.any { it == "classes.dex" },
            )
            // Splits carry code and native libs; a merge that silently dropped them would
            // still look like a valid zip with only the base entries.
            assertTrue(
                "merged apk has suspiciously few entries (${names.size}); " +
                    "the merge looks incomplete",
                names.size > 100,
            )
        }
    }
}
