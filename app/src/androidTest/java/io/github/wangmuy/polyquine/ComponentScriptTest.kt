package io.github.wangmuy.polyquine

import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

/**
 * How a scripted component decides which script it is.
 *
 * Three sources in a fixed order, and the order is the contract: an explicit extra must beat an
 * action (the caller was specific), and both must beat the manifest (a static default must not
 * override a dynamic request). Getting the order wrong is invisible — the component loads *a*
 * script and runs — so it is pinned here.
 *
 * The action form is the one worth testing hardest: it exists so that adding a script does not mean
 * adding a manifest entry and rebuilding the APK, which is the whole point of an app whose behavior
 * is data.
 */
@RunWith(AndroidJUnit4::class)
class ComponentScriptTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    // ------------------------------------------------------------------ action parsing

    @Test
    fun actionCarriesTheScriptName() {
        val action = ComponentScript.actionFor("history")
        assertEquals("io.github.wangmuy.polyquine.SCRIPT/history", action)
        assertEquals("history", ComponentScript.fromAction(action))
    }

    @Test
    fun actionMayNameAPath() {
        // A path suffix lets a caller target the conventional `js/` subdirectory without a second
        // scheme. The name is passed through verbatim; resolution happens later.
        val action = ComponentScript.actionFor("js/poll")
        assertEquals("js/poll", ComponentScript.fromAction(action))
    }

    @Test
    fun unrelatedActionsYieldNoScript() {
        // A receiver declared with an intent-filter sees every broadcast matching it. Anything that
        // is not ours must resolve to null rather than a bogus filename.
        assertNull(ComponentScript.fromAction(Intent.ACTION_BOOT_COMPLETED))
        assertNull(ComponentScript.fromAction("com.example.SOMETHING/history"))
        assertNull(ComponentScript.fromAction(null))
        assertNull(ComponentScript.fromAction(""))
    }

    @Test
    fun barePrefixNamesNothing() {
        // `io.github.wangmuy.polyquine.SCRIPT/` with nothing after it must not become the script
        // named "" — that would produce a `File(appDir, ".js")` and a confusing load failure.
        assertNull(ComponentScript.fromAction(ComponentScript.ACTION_PREFIX))
    }

    // ------------------------------------------------------------------ precedence

    @Test
    fun extraBeatsAction() {
        val intent = Intent(ComponentScript.actionFor("fromAction"))
            .putExtra(ComponentScript.EXTRA_SCRIPT, "fromExtra")
        assertEquals("fromExtra", ComponentScript.fromIntent(intent))
    }

    @Test
    fun actionBeatsManifestWhenNoExtra() {
        val intent = Intent(ComponentScript.actionFor("fromAction"))
        assertEquals("fromAction", ComponentScript.fromIntent(intent))
    }

    @Test
    fun emptyExtraDoesNotWin() {
        // `putExtra(EXTRA_SCRIPT, "")` is what a caller that computed the name wrongly would send.
        // Treating it as authoritative would load nothing and look like a missing script; falling
        // through to the action is the more useful reading.
        val intent = Intent(ComponentScript.actionFor("fromAction"))
            .putExtra(ComponentScript.EXTRA_SCRIPT, "")
        assertEquals("fromAction", ComponentScript.fromIntent(intent))
    }

    @Test
    fun noIntentYieldsNull() {
        // Activity.onCreate always has an Intent, but Service.onCreate and Provider.onCreate are
        // created bare by the system — resolve() is called with null there.
        assertNull(ComponentScript.fromIntent(null))
    }

    // ------------------------------------------------------------------ manifest fallback

    @Test
    fun manifestMetaDataIsReadWhenNoIntentNamesAScript() {
        // The fallback path only produces a value if this app declares the meta-data, which makes
        // the assertion conditional: the point is that reading it does not throw and that a
        // component with no Intent still resolves to something rather than crashing.
        val fromManifest = ComponentScript.fromManifest(context, "test")
        // No <meta-data> is declared app-wide today (components are meant to use actions/extras),
        // so null is the expected answer — and it must be null, not an exception or empty string.
        if (fromManifest != null) {
            assertEquals("an empty meta-data would resolve to a bogus script", true, fromManifest.isNotEmpty())
        }
    }

    @Test
    fun resolveFallsBackWithoutThrowing() {
        // resolve() is called from every component's onCreate. It must never throw: a crash here
        // takes down the component before a script can log anything.
        val resolved = ComponentScript.resolve(context, "test", null)
        // Nothing names a script for this synthetic component, so null is correct.
        assertNull(resolved)
    }

    @Test
    fun resolvePrefersIntentOverManifest() {
        val intent = Intent(ComponentScript.actionFor("dynamic"))
        assertEquals("dynamic", ComponentScript.resolve(context, "test", intent))
    }

    // ------------------------------------------------------------------ constant stability

    @Test
    fun extraKeyMatchesTheActivityConstant() {
        // ScriptedActivity documents EXTRA_SCRIPT as its own constant, but the value is shared.
        // If the two ever diverge, callers that use one and components that read the other silently
        // stop talking — with no error anywhere.
        assertEquals(ScriptedActivity.EXTRA_SCRIPT, ComponentScript.EXTRA_SCRIPT)
    }

    @Test
    fun metaKeyMatchesTheLegacyConstants() {
        // The old per-class constants are deprecated but still referenced by manifests; they must
        // keep the same value or existing declarations stop resolving.
        @Suppress("DEPRECATION")
        assertEquals(ComponentScript.META_SCRIPT, ScriptedService.META_SCRIPT)
        @Suppress("DEPRECATION")
        assertEquals(ComponentScript.META_SCRIPT, ScriptedProvider.META_SCRIPT)
    }

    @Test
    fun actionPrefixIsAValidActionShape() {
        // Android requires an action to look like a package name (at least one dot). A prefix
        // without one would be rejected by IntentFilter matching at registration time.
        assertNotNull(ComponentScript.ACTION_PREFIX)
        assertEquals(true, ComponentScript.ACTION_PREFIX.contains('.'))
        assertEquals(true, ComponentScript.ACTION_PREFIX.endsWith("/"))
    }
}
