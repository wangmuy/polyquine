package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Is `finish` necessary, or is `move` (which already polls) plus `destroy` enough?
 *
 * The claim `finish` rests on is narrow and testable: `move` returns as soon as the transaction is
 * accepted, so a `destroy` issued immediately after can arrive while the task is mid-move, and then
 * `FLAG_DESTROY_CONTENT_ON_REMOVAL` destroys the app that was just moved.
 *
 * But `move` polls internally for up to 3 s before replying. If that poll is enough for the task to
 * really be gone from the source display, then `move` + `destroy` works and `finish` is redundant.
 * This measures it instead of arguing about it.
 */
@RunWith(AndroidJUnit4::class)
class VirtdispDestroyAfterMoveTest {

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
            android.util.Log.i("VirtdispMoveDestroy", "destroyAll failed: $t")
        }
    }

    private fun taskOf(svc: IKeepAlive, handle: Int, pkg: String): Triple<String, Int, Int>? {
        val json = org.json.JSONObject(invoke(svc, handle, "tasks", "{}"))
        val array = json.optJSONArray("tasks") ?: return null
        for (i in 0 until array.length()) {
            val one = array.optJSONObject(i) ?: continue
            if (one.optString("package") == pkg) {
                return Triple(pkg, one.optInt("taskId", -1), one.optInt("displayId", -1))
            }
        }
        return null
    }

    /**
     * `move` then `destroy` immediately: does the app survive?
     *
     * If this passes, `move`'s own poll already closes the window and `finish` is a convenience.
     * If it fails, `finish` is load-bearing and the reason is the one it documents.
     */
    @Test
    fun moveThenDestroyImmediatelyKeepsTheApp() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispMoveDestroy", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-md")
        assertNotNull("never connected", svc)
        val handle = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", handle > 0)
        destroyAll(svc, handle)

        val created = org.json.JSONObject(
            invoke(svc, handle, "create", "{\"width\":720,\"height\":1280,\"dpi\":320}"),
        )
        val id = created.optString("id")
        assertTrue("create failed: $created", id.isNotEmpty())
        val logical = created.optString("logicalId")

        try {
            invoke(svc, handle, "launch", "{\"id\":\"$id\",\"package\":\"com.android.settings\"}")
            Thread.sleep(3_500)

            val before = taskOf(svc, handle, "com.android.settings")
            assertNotNull("the app must be running", before)
            assertEquals("must start on the virtual display", logical, before!!.third.toString())

            // Move it away and ask `move` to wait until it reports the new display.
            val moved = org.json.JSONObject(
                invoke(svc, handle, "move", "{\"taskId\":${before.second},\"to\":0}"),
            )
            android.util.Log.i("VirtdispMoveDestroy", "move -> $moved")
            assertTrue("move refused: ${moved.optString("error")}", moved.optBoolean("ok"))
            assertTrue("move reported it did not apply: $moved", moved.optBoolean("applied"))

            // No extra wait: this is the whole question. `destroy` right after `move` returned.
            val destroyed = org.json.JSONObject(invoke(svc, handle, "destroy", "{\"id\":\"$id\"}"))
            android.util.Log.i("VirtdispMoveDestroy", "destroy -> $destroyed")

            Thread.sleep(2_000)
            val after = taskOf(svc, handle, "com.android.settings")
            android.util.Log.i("VirtdispMoveDestroy", "after -> $after (was on $logical)")
            assertNotNull(
                "the app must have survived move+destroy; if this fails, `finish` is load-bearing " +
                    "because a destroy issued right after move still arrives while the task is moving",
                after,
            )
            assertTrue(
                "and it must be somewhere other than the released display",
                after!!.third.toString() != logical,
            )
        } finally {
            destroyAll(svc, handle)
            UserServiceBinder.unbind("vd-md", false)
        }
    }
}
