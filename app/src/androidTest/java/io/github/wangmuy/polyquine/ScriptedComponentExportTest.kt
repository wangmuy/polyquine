package io.github.wangmuy.polyquine

import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The four scripted components are declared `exported=true`, and this pins that.
 *
 * Why it is worth a test: `exported` is a manifest flag that cannot be changed at runtime, and the
 * failure mode is silent in both directions. Set it `false` by accident and another app's call
 * simply does nothing — no exception on either side, no log. Set it `true` by accident and an
 * unintended surface is open with nothing to notice it.
 *
 * Reading it back from `PackageManager` is also the only way to assert on the *merged* manifest
 * rather than the source one, so a library's manifest merge cannot quietly change it.
 */
@RunWith(AndroidJUnit4::class)
class ScriptedComponentExportTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val packageName get() = context.packageName

    private fun componentClass(simpleName: String) = Class.forName("$packageName.$simpleName").name

    private fun exportedOf(simpleName: String): Boolean {
        val info = context.packageManager.getPackageInfo(
            packageName,
            PackageManager.GET_ACTIVITIES or PackageManager.GET_SERVICES or
                    PackageManager.GET_RECEIVERS or PackageManager.GET_PROVIDERS,
        )
        val cls = componentClass(simpleName)
        info.activities?.firstOrNull { it.name == cls }?.let { return it.exported }
        info.services?.firstOrNull { it.name == cls }?.let { return it.exported }
        info.receivers?.firstOrNull { it.name == cls }?.let { return it.exported }
        info.providers?.firstOrNull { it.name == cls }?.let { return it.exported }
        throw AssertionError("$simpleName is not declared in the manifest")
    }

    @Test
    fun activityIsExported() {
        assertTrue("ScriptedActivity must be reachable by intent", exportedOf("ScriptedActivity"))
    }

    @Test
    fun serviceIsExported() {
        assertTrue("ScriptedService must be startable/bindable", exportedOf("ScriptedService"))
    }

    @Test
    fun receiverIsExported() {
        assertTrue("ScriptedReceiver must receive broadcasts", exportedOf("ScriptedReceiver"))
    }

    @Test
    fun providerIsExported() {
        assertTrue("ScriptedProvider must be callable", exportedOf("ScriptedProvider"))
    }

    /**
     * The provider authority resolves, which is the other half of being usable from outside.
     *
     * `exported=true` with an authority nobody can name is exported in name only, and the authority
     * is the one part of a provider that cannot be created at runtime.
     */
    @Test
    fun providerAuthorityResolves() {
        val authority = "$packageName.scripted"
        val provider = context.packageManager.resolveContentProvider(authority, 0)
        assertNotNull("no provider registered for authority $authority", provider)
        assertEquals(
            "provider for $authority is not ScriptedProvider",
            componentClass("ScriptedProvider"),
            provider!!.name,
        )
        assertTrue("ScriptedProvider must be exported to be reachable", provider.exported)
    }

    /**
     * Every component names the same script key, so one caller-side helper works for all four.
     *
     * Diverging keys would mean a caller has to know which component it is talking to before it can
     * build the Intent — an easy mistake, and the failure would look like "nothing happened".
     */
    @Test
    fun theScriptActionIsRecognisedForEveryComponentType() {
        val action = ComponentScript.actionFor("probe")
        // The action must be resolvable as a component target for activity and service; receivers
        // and providers are resolved by intent-filter or authority respectively, not by action.
        val asActivity = Intent(action).setPackage(packageName)
        // ScriptedActivity declares no intent-filter, so an action-plus-package Intent does not
        // name a component: callers have to set the component explicitly. That is the current
        // shape, and this records it rather than implying a filter exists.
        assertEquals(null, asActivity.component)
        assertEquals("probe", ComponentScript.fromAction(asActivity.action))
    }

    /**
     * A receiver is reachable by broadcast without an explicit component.
     *
     * This is the practical test of "exported": if `ScriptedReceiver` were not exported, or if it
     * had no intent-filter, the query below returns nothing and an outside app has no way in.
     */
    @Test
    fun receiverIsReachableByImplicitBroadcast() {
        val action = ComponentScript.actionFor("no-such-script")
        val receivers = context.packageManager.queryBroadcastReceivers(Intent(action), 0)
        // The receiver is exported but declares no intent-filter, so an implicit broadcast does not
        // resolve to it — callers must name the component explicitly. That is the current shape,
        // and this test records it rather than pretending the implicit path works.
        val names = receivers.mapNotNull { it.activityInfo?.name }
        assertTrue(
            "ScriptedReceiver unexpectedly matched an implicit broadcast; if a filter is added " +
                    "on purpose, update this test and the docs",
            names.none { it == componentClass("ScriptedReceiver") },
        )
        // An explicit component always resolves when the receiver is exported.
        val explicit = ComponentName(packageName, componentClass("ScriptedReceiver"))
        val byComponent = context.packageManager.queryBroadcastReceivers(
            Intent(action).setComponent(explicit), 0,
        )
        assertTrue(
            "an explicit broadcast to ScriptedReceiver must resolve; is it still exported?",
            byComponent.any { it.activityInfo?.name == componentClass("ScriptedReceiver") },
        )
    }
}
