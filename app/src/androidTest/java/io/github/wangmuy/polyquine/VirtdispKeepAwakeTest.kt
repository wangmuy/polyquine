package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Keep-awake must never reach beyond the display it was asked to keep awake.
 *
 * Two facts are pinned here, both copied from Mika's `DisplayAwake` after getting them wrong:
 *
 *  1. The `userActivity` event is `USER_ACTIVITY_EVENT_TOUCH` (2), not `OTHER` (0). Which value the
 *     platform treats as real user activity is undocumented, so the reference implementation's
 *     measured value is the one to use rather than a guess.
 *
 *  2. A display is only poked when it is **its own display group**. Poking a display that shares
 *     the default group keeps the *user's main screen* awake too — a side effect nobody asked for.
 *     Mika guards this with `needed(flags, ownGroupFlag, groupId)`; this build cannot read
 *     `getDisplayGroupId` (measured: -1), so the creation flag is the deciding fact.
 *
 * The assertions are deliberately about what `create` **reports**, not about internal state: if a
 * future change stops requesting `FLAG_OWN_DISPLAY_GROUP`, `ownGroup` goes false and keep-awake
 * refuses, which is the behaviour these tests protect.
 */
@RunWith(AndroidJUnit4::class)
class VirtdispKeepAwakeTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    private fun handlerPath(): String =
        java.io.File(context.filesDir, "polyapps/virtdisp/host/handler.js").absolutePath

    private fun shizukuUsable(): Boolean = try {
        rikka.shizuku.Shizuku.pingBinder() &&
            rikka.shizuku.Shizuku.checkSelfPermission() == android.content.pm.PackageManager.PERMISSION_GRANTED
    } catch (t: Throwable) {
        false
    }

    private fun awaitService(tag: String): IKeepAlive? {
        repeat(3) { attempt ->
            UserServiceBinder.unbind(tag, false)
            UserServiceBinder.request(context, tag, attempt + 1)
            val deadline = System.currentTimeMillis() + 20_000
            while (System.currentTimeMillis() < deadline) {
                val svc = UserServiceBinder.serviceOf(tag)
                if (svc != null) {
                    val alive = try { svc.asBinder().pingBinder() } catch (t: Throwable) { false }
                    if (alive) return svc
                }
                Thread.sleep(300)
            }
        }
        return null
    }

    private fun invoke(svc: IKeepAlive, handle: Int, fn: String, args: String): String =
        svc.invoke(handle, fn, args) ?: "{}"

    private fun destroyAll(svc: IKeepAlive, handle: Int) {
        try {
            val listed = org.json.JSONObject(invoke(svc, handle, "list", "{}"))
            val array = listed.optJSONArray("displays") ?: return
            for (i in 0 until array.length()) {
                val one = array.optJSONObject(i) ?: continue
                val id = one.optString("id")
                if (id.isNotEmpty()) invoke(svc, handle, "destroy", "{\"id\":\"$id\"}")
            }
        } catch (t: Throwable) {
            android.util.Log.i("VirtdispKeepAwake", "destroyAll failed: $t")
        }
    }

    /**
     * A display we create reports `ownGroup = true`, which is what makes keep-awake safe.
     *
     * `displayGroupId` itself is -1 on this build, so the flag is the only evidence available — and
     * the reply must therefore expose both, or a caller cannot tell why keep-awake did or did not
     * engage.
     */
    @Test
    fun aCreatedDisplayIsItsOwnGroupSoKeepAwakeIsSafe() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispKeepAwake", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-awake")
        assertNotNull("never connected", svc)
        val handle = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", handle > 0)
        destroyAll(svc, handle)

        val created = org.json.JSONObject(
            invoke(svc, handle, "create", "{\"width\":720,\"height\":1280,\"dpi\":320}"),
        )
        android.util.Log.i("VirtdispKeepAwake", "create -> $created")
        val id = created.optString("id")
        assertTrue("create failed: $created", id.isNotEmpty())

        try {
            assertTrue(
                "a display built with FLAG_OWN_DISPLAY_GROUP must report ownGroup=true; if this " +
                    "goes false, keep-awake refuses to poke it — which is correct, because poking " +
                    "a display in the default group would keep the user's main screen awake",
                created.optBoolean("ownGroup"),
            )
            assertEquals(
                "displayGroupId is unreadable on this build (-1), and create must say so rather " +
                    "than omit the field: the fallback to the creation flag is the whole point",
                -1,
                created.optInt("displayGroupId", -999),
            )
        } finally {
            destroyAll(svc, handle)
            UserServiceBinder.unbind("vd-awake", false)
        }
    }

    /**
     * Keep-awake engages for such a display, and `observe` reports the poke.
     *
     * `poked` is the observable half of a fire-and-forget poke: without it there is no way to tell
     * "keep-awake is running" from "keep-awake silently did nothing".
     */
    @Test
    fun observeReportsThatItPokedAnOwnedDisplay() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispKeepAwake", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-awake2")
        assertNotNull("never connected", svc)
        val handle = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", handle > 0)
        destroyAll(svc, handle)

        val created = org.json.JSONObject(
            invoke(svc, handle, "create", "{\"width\":720,\"height\":1280,\"dpi\":320}"),
        )
        val id = created.optString("id")
        assertTrue("create failed: $created", id.isNotEmpty())

        try {
            // `create` already poked (that is the "primed" log line), so an observe issued straight
            // afterwards must NOT poke again — the timer is not due. Asserting `poked` here would
            // demand redundant pokes, which is the thing this design avoids.
            val first = org.json.JSONObject(invoke(svc, handle, "observe", "{\"id\":\"$id\",\"waitMs\":0}"))
            android.util.Log.i("VirtdispKeepAwake", "observe right after create -> $first")
            assertTrue("observe failed: ${first.optString("error")}", first.optBoolean("ok"))
            assertTrue(
                "create primes keep-awake, so the poke is not due yet and `poked` must be absent; " +
                    "an extra poke here would mean the timer is being ignored",
                !first.optBoolean("poked"),
            )
            assertEquals(
                "the caller needs the interval to know when to poll again",
                30000,
                first.optInt("pokeDueMs", -1),
            )

            // Once the window has passed, a poke does happen and says so. 31 s is the real interval;
            // the test waits it out because the alternative — trusting a timer we cannot observe —
            // is exactly the failure mode `poked` exists to avoid.
            Thread.sleep(31_000)
            val later = org.json.JSONObject(invoke(svc, handle, "observe", "{\"id\":\"$id\",\"waitMs\":0}"))
            android.util.Log.i("VirtdispKeepAwake", "observe after the interval -> $later")
            assertTrue("observe failed: ${later.optString("error")}", later.optBoolean("ok"))
            assertTrue(
                "after 30 s the poke is due and must be reported; without this the display would " +
                    "sleep with its own display group's timer and stop compositing",
                later.optBoolean("poked"),
            )
        } finally {
            destroyAll(svc, handle)
            UserServiceBinder.unbind("vd-awake2", false)
        }
    }
}
