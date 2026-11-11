package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * `observe` — one call that answers "what is on this display right now".
 *
 * Both references converge on this shape: dsh-Go's `observe` returns foreground package,
 * orientation and tree together; Mika exposes `topTaskId` / `topActivity` as separate calls. The
 * reason to prefer the combined form is that the pieces are read at **one instant** — four separate
 * calls can straddle an activity transition and disagree, and then the caller has to guess which
 * answer was right.
 */
@RunWith(AndroidJUnit4::class)
class VirtdispObserveTest {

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
     * A live service, never a cached one: another test's `unbind(kill = true)` disconnects every
     * binding in the process, and the cached reference then answers null.
     */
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
            android.util.Log.i("VirtdispObserve", "destroyAll failed: $t")
        }
    }

    @Test
    fun observeReportsTheForegroundAppAndTheDisplayShapeInOneCall() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispObserve", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-obs")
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
            invoke(svc, handle, "launch", "{\"id\":\"$id\",\"package\":\"com.android.settings\"}")
            Thread.sleep(3_500)

            val obs = org.json.JSONObject(invoke(svc, handle, "observe", "{\"id\":\"$id\",\"waitMs\":8000}"))
            android.util.Log.i("VirtdispObserve", "observe -> $obs")
            assertTrue("observe failed: ${obs.optString("error")}", obs.optBoolean("ok"))

            // Orientation and size, from the display.
            assertEquals("portrait width", 720, obs.optInt("width"))
            assertEquals("portrait height", 1280, obs.optInt("height"))
            assertEquals("rotation", 0, obs.optInt("rotation"))
            assertTrue("portrait must be reported as such", obs.optBoolean("portrait"))

            // The foreground app, read from the task stack rather than the accessibility tree.
            assertEquals(
                "the foreground package must be the app that was launched; a task-stack read is " +
                    "independent of whether the accessibility tree is ready",
                "com.android.settings",
                obs.optString("topPackage"),
            )
            assertTrue("the top activity must be reported", obs.optString("topActivity").isNotEmpty())
            assertTrue("a task id must be reported", obs.optInt("taskId") > 0)

            // And the tree's own view, so "one app" and "two apps" need no second call.
            assertEquals("the tree must agree on which package it read",
                "com.android.settings", obs.optString("package"))
            assertTrue("the window list must be present",
                (obs.optJSONArray("windows")?.length() ?: 0) >= 1)

            // Rotating must be visible in a single observe call: that is the whole point of
            // combining the fields — the caller does not have to correlate two reads.
            invoke(svc, handle, "rotate", "{\"id\":\"$id\",\"rotation\":1}")
            Thread.sleep(1_500)
            val rotated = org.json.JSONObject(invoke(svc, handle, "observe", "{\"id\":\"$id\",\"waitMs\":8000}"))
            android.util.Log.i("VirtdispObserve", "after rotate -> $rotated")
            assertEquals("rotation after rotating", 1, rotated.optInt("rotation"))
            assertEquals("width after rotating", 1280, rotated.optInt("width"))
            assertEquals("height after rotating", 720, rotated.optInt("height"))
            assertTrue("landscape must be reported as such", !rotated.optBoolean("portrait"))
        } finally {
            destroyAll(svc, handle)
            UserServiceBinder.unbind("vd-obs", false)
        }
    }

    /** An empty display must report the display facts and say the tree is missing, not fail whole. */
    @Test
    fun observeOnAnEmptyDisplayStillReportsTheDisplay() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispObserve", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-obs2")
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
            val obs = org.json.JSONObject(invoke(svc, handle, "observe", "{\"id\":\"$id\",\"waitMs\":0}"))
            android.util.Log.i("VirtdispObserve", "empty -> $obs")
            assertTrue("observing an empty display is not an error: $obs", obs.optBoolean("ok"))
            assertEquals("the display is knowable even with nothing on it", 720, obs.optInt("width"))
            assertTrue("and the missing tree is reported, not thrown",
                obs.has("treeError") || obs.has("package"))
        } finally {
            destroyAll(svc, handle)
            UserServiceBinder.unbind("vd-obs2", false)
        }
    }
}
