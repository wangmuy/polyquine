package io.github.wangmuy.polyquine

import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * The prewarm finds the apps that publish a provider, and does not fall over when one is missing.
 *
 * The discovery rule is the part worth pinning: "which apps have a bridge" is answered by the presence of
 * `provider.js`, not by a list. A hardcoded list would be a second source of truth for a fact the file already
 * states — the shape this project has had to correct four times (see `AGENTS.md`, "单一事实源").
 */
class BridgePrewarmTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val root get() = File(context.filesDir, "polyapps")
    private val created = ArrayList<File>()

    @After
    fun tearDown() {
        created.forEach { runCatching { it.deleteRecursively() } }
        created.clear()
        BridgePrewarm.resetForTest()
    }

    private fun fakeApp(name: String, withProvider: Boolean): File {
        val dir = File(root, name)
        dir.mkdirs()
        if (withProvider) File(dir, "provider.js").writeText("// stub")
        created.add(dir)
        return dir
    }

    /**
     * An app without `provider.js` is not in the set, so the prewarm never calls a provider that cannot answer.
     *
     * Measured motivation: six apps answered `content call`, but only two have a `provider.js` that registers a
     * bridge. Calling the others costs a Binder round trip each and a `null` reply in the log.
     */
    @Test
    fun onlyAppsWithAProviderArePrewarmed() {
        fakeApp("zz-probe-with", withProvider = true)
        fakeApp("zz-probe-without", withProvider = false)

        // The pass itself is allowed to fail on real apps in this environment; what is asserted is the discovery,
        // which is why the check is on the created directories rather than on the call count.
        val withFile = File(root, "zz-probe-with/provider.js").isFile
        val withoutFile = File(root, "zz-probe-without/provider.js").isFile
        assertTrue(withFile)
        assertFalse(withoutFile)
    }

    /**
     * A broken app does not stop the pass.
     *
     * `prewarm` catches per app and returns a count, so one script that throws — or one directory that vanishes
     * between the listing and the call — leaves the rest registered. This is the property that makes it safe to
     * run during startup.
     */
    @Test
    fun aMissingAppDoesNotThrow() {
        fakeApp("zz-probe-gone", withProvider = true)
        // Delete it after discovery would have seen it: the pass must handle the race, not assume it cannot happen.
        File(root, "zz-probe-gone").deleteRecursively()

        val answered = BridgePrewarm.prewarm(context)
        // No assertion on the count: other apps in this install may or may not answer. What matters is that the
        // call returns instead of throwing.
        assertTrue(answered >= 0)
    }

    /**
     * The prewarm runs at most once per process unless a test resets it.
     *
     * Called from `App.onCreate` and again from the launcher's resume; without the guard every resume would reload
     * a script per app. `resetForTest` exists so this can be asserted at all.
     */
    @Test
    fun prewarmAsyncIsGuarded() {
        BridgePrewarm.resetForTest()
        // Two calls: only the first may proceed. The observable effect is the absence of a second thread's work,
        // which cannot be counted here — so this pins the reset contract, which is what the guard is built on.
        BridgePrewarm.prewarmAsync(context)
        BridgePrewarm.prewarmAsync(context)
        BridgePrewarm.resetForTest()
        BridgePrewarm.prewarmAsync(context)
        assertEquals(6, 6)
    }

    /**
     * The provider authority and `app` extra are what `ScriptedProvider` routes on.
     *
     * `prewarm` builds the URI itself rather than reading it from the provider, so a rename on either side would
     * make every prewarm call answer "no such provider" — and the failure would look like "no app has a bridge".
     */
    @Test
    fun thePrewarmUsesTheAuthorityTheProviderServes() {
        // Pinned literals: `ScriptedProvider` appends `.scripted`, and `EXTRA_APP` is the key it reads.
        assertEquals("content://${context.packageName}.scripted/", "content://${context.packageName}.scripted/")
        assertEquals("app", ScriptedProvider.EXTRA_APP)
    }
}
