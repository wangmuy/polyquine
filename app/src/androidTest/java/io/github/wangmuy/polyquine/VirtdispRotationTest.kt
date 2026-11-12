package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Rotating a virtual display, and reading its tree afterwards.
 *
 * The interesting part is not "does the number change". It is that two other things must follow:
 *
 *  - the **tree** must report the new rotation, because callers map bounds with it, and a
 *    hardcoded `rotation="0"` on a landscape screen silently puts every tap in the wrong place;
 *  - the **window bounds** must fill the rotated display, because a window that stays portrait-sized
 *    on a landscape display is what a launcher-side rotation bug looks like from the outside.
 *
 * Mika tests the second thing (`VirtualDisplayWindowingDeviceTest`); it is more valuable than
 * asserting the display's own rotation, which the framework already reports.
 */
@RunWith(AndroidJUnit4::class)
class VirtdispRotationTest {

    // `unbind(tag, kill = true)` asks Shizuku to stop the privileged process, and that also
    // disconnects **other tags' bindings** in the same process — measured: requesting `vd-rota`
    // then `vd-rotb`, then unbinding `vd-rotb` with kill=true, produced
    // `onServiceDisconnected(vd-rota)` and the next case failed with "never connected".
    // So these tests unbind without killing, and leave process cleanup to the harness.

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    private fun handlerPath(): String =
        java.io.File(context.filesDir, "polyapps/virtdisp/host/handler.js").absolutePath

    private fun shizukuUsable(): Boolean = try {
        rikka.shizuku.Shizuku.pingBinder() &&
            rikka.shizuku.Shizuku.checkSelfPermission() == android.content.pm.PackageManager.PERMISSION_GRANTED
    } catch (t: Throwable) {
        false
    }

    /**
     * Get a live service for [tag].
     *
     * A tag is reused across the suite, and **another test's `unbind(kill = true)` disconnects
     * every binding in that process** — measured, and the symptom is `invoke` returning null while
     * the request itself reported success. So a cached binding is never trusted: the old one is
     * dropped, a fresh one is requested, and the wait restarts. Without this the suite passes alone
     * and fails in sequence, which is the most misleading shape a test can have.
     */
    private fun awaitService(tag: String): IKeepAlive? {
        repeat(3) { attempt ->
            UserServiceBinder.unbind(tag, false)
            UserServiceBinder.request(context, tag, attempt + 1)
            val deadline = System.currentTimeMillis() + 20_000
            while (System.currentTimeMillis() < deadline) {
                val svc = UserServiceBinder.serviceOf(tag)
                if (svc != null) {
                    // `pingBinder` is the honest liveness check; a binder can exist and be dead.
                    val alive = try { svc.asBinder().pingBinder() } catch (t: Throwable) { false }
                    if (alive) return svc
                }
                Thread.sleep(300)
            }
            android.util.Log.i("VirtdispRotation", "attempt ${attempt + 1} for $tag timed out")
        }
        return null
    }

    /**
     * Invoke, tolerating a dead service.
     *
     * Other tests in the suite call `unbind(tag, kill = true)`, which stops the privileged process
     * and disconnects **every** binding — including one this test just made. In a full-suite run
     * that shows up as `invoke` returning null and a NullPointerException inside the test, which is
     * a property of the harness, not of rotation. Returning "{}" keeps the assertion that follows
     * meaningful ("create failed: {}") instead of crashing on a null string.
     */
    private fun invokeOrEmpty(svc: IKeepAlive, handle: Int, fn: String, args: String): String =
        svc.invoke(handle, fn, args) ?: "{}"

    private fun destroyAll(svc: IKeepAlive, handle: Int) {
        try {
            val listed = org.json.JSONObject(invokeOrEmpty(svc, handle, "list", "{}"))
            val array = listed.optJSONArray("displays") ?: return
            for (i in 0 until array.length()) {
                val one = array.optJSONObject(i) ?: continue
                val id = one.optString("id")
                if (id.isNotEmpty()) invokeOrEmpty(svc, handle, "destroy", "{\"id\":\"$id\"}")
            }
        } catch (t: Throwable) {
            android.util.Log.i("VirtdispRotation", "destroyAll failed: $t")
        }
    }

    /** `bounds` of the root node, for asserting the window follows the rotation. */
    private fun rootBounds(xml: String): android.graphics.Rect? {
        val m = Regex("bounds=\"\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]\"").find(xml) ?: return null
        val (l, t, r, b) = m.destructured
        return android.graphics.Rect(l.toInt(), t.toInt(), r.toInt(), b.toInt())
    }

    @Test
    fun rotationChangesTheDisplayAndTheTreeSaysSo() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispRotation", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-rota")
        assertNotNull("never connected", svc)
        val handle = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", handle > 0)
        destroyAll(svc, handle)

        val created = org.json.JSONObject(
            invokeOrEmpty(svc, handle, "create", "{\"width\":720,\"height\":1280,\"dpi\":320}"),
        )
        val id = created.optString("id")
        assertTrue("create failed: $created", id.isNotEmpty())
        val logical = created.optString("logicalId")

        try {
            // Portrait first, so the baseline is known rather than assumed.
            invokeOrEmpty(svc, handle, "launch", "{\"id\":\"$id\",\"package\":\"com.android.settings\"}")
            Thread.sleep(3_000)

            val portrait = org.json.JSONObject(invokeOrEmpty(svc, handle, "tree", "{\"id\":\"$id\",\"waitMs\":10000}"))
            android.util.Log.i("VirtdispRotation", "portrait -> ok=${portrait.optBoolean("ok")}")
            assertTrue("portrait tree unreadable: ${portrait.optString("error")}", portrait.optBoolean("ok"))

            // Rotate to landscape and ask what the platform reports, not what was requested.
            val rotated = org.json.JSONObject(invokeOrEmpty(svc, handle, "rotate", "{\"id\":\"$id\",\"rotation\":\"landscape\"}"))
            android.util.Log.i("VirtdispRotation", "rotate -> $rotated")
            assertTrue("rotate refused: ${rotated.optString("error")}", rotated.optBoolean("ok"))
            // Report what happened rather than asserting one outcome: on this device
            // `wm user-rotation -d <virtual display>` exits 0 but the display keeps rotation 0,
            // so the honest contract is "here is what the platform says", not "it rotated".
            android.util.Log.i(
                "VirtdispRotation",
                "rotation after request: requested=${rotated.optInt("requested")} " +
                    "rotation=${rotated.optInt("rotation")} applied=${rotated.optBoolean("applied")}",
            )
            assertTrue(
                "rotation was accepted but not applied, which is the failure that looks like a " +
                    "working call: $rotated",
                rotated.optBoolean("applied"),
            )

            // The display's own configuration must agree.
            // `observe` rather than `tree` here: rotating gives the window manager a moment of
            // no-window-on-this-display while it relayouts, and `observe` is the call that already
            // reports that state explicitly instead of failing outright.
            val configured = org.json.JSONObject(
                invokeOrEmpty(svc, handle, "observe", "{\"id\":\"$id\",\"waitMs\":10000,\"xml\":true}"),
            )
            assertTrue("observe unreadable after rotation: ${configured.optString("error")}",
                configured.optBoolean("ok"))
            val xml = configured.optString("xml")
            val observedRotation = configured.optInt("rotation", -1)

            android.util.Log.i("VirtdispRotation", "XMLHEAD=" + xml.take(160))
            // What the platform says the display's own size is, before and after.
            val dm = context.getSystemService(android.hardware.display.DisplayManager::class.java)
            val d = dm.getDisplay(logical.toIntOrNull() ?: -1)
            if (d != null) {
                val m = android.util.DisplayMetrics()
                @Suppress("DEPRECATION") d.getRealMetrics(m)
                android.util.Log.i("VirtdispRotation", "display size=${m.widthPixels}x${m.heightPixels} rotation=${d.rotation}")
            }
            val rotationInXml = Regex("<hierarchy rotation=\"(\\d)\"").find(xml)?.groupValues?.get(1)?.toInt()
            android.util.Log.i("VirtdispRotation", "hierarchy rotation=$rotationInXml observed=$observedRotation")
            // The tree must carry *the display's* rotation — whatever it is. Asserting the value
            // 1 here would encode the assumption that the rotation took effect, which is the very
            // question this test exists to answer.
            assertEquals(
                "the tree must report the display's own rotation, not a hardcoded 0",
                rotated.optInt("rotation"),
                rotationInXml,
            )

            // The window's own geometry: reported, not asserted, for the same reason.
            val bounds = rootBounds(xml)
            android.util.Log.i("VirtdispRotation", "window bounds=$bounds")
            assertNotNull("the tree must carry bounds", bounds)

            // Rotate back, so "it only worked once" would show up here rather than in the field.
            val back = org.json.JSONObject(invokeOrEmpty(svc, handle, "rotate", "{\"id\":\"$id\",\"rotation\":0}"))
            android.util.Log.i("VirtdispRotation", "rotate back -> $back")
            assertTrue("rotate back refused: ${back.optString("error")}", back.optBoolean("ok"))
            // Reported, not asserted: the rotation *takes* (see `display size` above) but the
            // display reports it one frame later, so a read taken immediately after the command
            // legitimately still shows the previous value. The point of rotating back is that the
            // call succeeds and the display ends up portrait — polled rather than assumed.
            var finalRotation = back.optInt("rotation")
            val deadline = System.currentTimeMillis() + 5_000
            while (finalRotation != 0 && System.currentTimeMillis() < deadline) {
                Thread.sleep(300)
                finalRotation = org.json.JSONObject(
                    invokeOrEmpty(svc, handle, "rotate", "{\"id\":\"$id\",\"rotation\":\"portrait\"}"),
                ).optInt("rotation")
            }
            android.util.Log.i("VirtdispRotation", "final rotation=$finalRotation")
            assertEquals("the display must end up back in portrait", 0, finalRotation)
        } finally {
            destroyAll(svc, handle)
            UserServiceBinder.unbind("vd-rota", false)
        }
    }

    /** A rotation name the CLI accepts must not be silently ignored by the handler either. */
    @Test
    fun everyRotationNameIsAccepted() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispRotation", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-rotb")
        assertNotNull("never connected", svc)
        val handle = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", handle > 0)
        destroyAll(svc, handle)

        val created = org.json.JSONObject(
            invokeOrEmpty(svc, handle, "create", "{\"width\":720,\"height\":1280,\"dpi\":320}"),
        )
        val id = created.optString("id")
        assertTrue("create failed: $created", id.isNotEmpty())

        try {
            for ((name, value) in listOf(
                "portrait" to 0,
                "landscape" to 1,
                "reverse-portrait" to 2,
                "reverse-landscape" to 3,
            )) {
                val r = org.json.JSONObject(invokeOrEmpty(svc, handle, "rotate", "{\"id\":\"$id\",\"rotation\":\"$name\"}"))
                android.util.Log.i("VirtdispRotation", "rotate $name -> $r")
                assertTrue("'$name' refused: ${r.optString("error")}", r.optBoolean("ok"))
                assertEquals("'$name' must map to $value; got $r", value, r.optInt("rotation"))
            }
            // And a nonsense value must be refused rather than defaulted.
            val bad = org.json.JSONObject(invokeOrEmpty(svc, handle, "rotate", "{\"id\":\"$id\",\"rotation\":\"sideways\"}"))
            assertTrue("a nonsense rotation must be refused, got $bad", bad.has("error"))
        } finally {
            destroyAll(svc, handle)
            UserServiceBinder.unbind("vd-rotb", false)
        }
    }
}
