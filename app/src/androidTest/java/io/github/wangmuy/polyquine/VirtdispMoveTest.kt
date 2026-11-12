package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Can a task be moved between **two virtual displays**, not just to the main one?
 *
 * `finish` only ever moves to a display id the caller names, which so far has been 0. If `move` is
 * going to be a first-class operation — so that "move an app, keep the display" is expressible at
 * all — then moving virtual-to-virtual has to work. That is the question this settles.
 */
@RunWith(AndroidJUnit4::class)
class VirtdispMoveTest {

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
            android.util.Log.i("VirtdispMove", "destroyAll failed: $t")
        }
    }

    private fun tasksOf(svc: IKeepAlive, handle: Int): List<Triple<String, Int, Int>> {
        val json = org.json.JSONObject(invoke(svc, handle, "tasks", "{}"))
        val array = json.optJSONArray("tasks") ?: return emptyList()
        return (0 until array.length()).mapNotNull { i ->
            val one = array.optJSONObject(i) ?: return@mapNotNull null
            val pkg = one.optString("package")
            if (pkg.isEmpty()) null
            else Triple(pkg, one.optInt("taskId", -1), one.optInt("displayId", -1))
        }
    }

    /**
     * An app launched onto display A, then moved to display B — and both displays are ours.
     *
     * This is the case `finish` never exercised: it only moves to the main display, so a bug that
     * only appears when the destination is another virtual display would have gone unnoticed.
     */
    @Test
    fun aTaskMovesFromOneVirtualDisplayToAnother() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispMove", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-move")
        assertNotNull("never connected", svc)
        val handle = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", handle > 0)
        destroyAll(svc, handle)

        val a = org.json.JSONObject(invoke(svc, handle, "create", "{\"width\":720,\"height\":1280,\"dpi\":320}"))
        val b = org.json.JSONObject(invoke(svc, handle, "create", "{\"width\":720,\"height\":1280,\"dpi\":320}"))
        val idA = a.optString("id")
        val idB = b.optString("id")
        assertTrue("create A failed: $a", idA.isNotEmpty())
        assertTrue("create B failed: $b", idB.isNotEmpty())
        val logicalA = a.optString("logicalId")
        val logicalB = b.optString("logicalId")

        try {
            invoke(svc, handle, "launch", "{\"id\":\"$idA\",\"package\":\"com.android.settings\"}")
            Thread.sleep(3_500)

            val before = tasksOf(svc, handle).firstOrNull { it.first == "com.android.settings" }
            android.util.Log.i("VirtdispMove", "before: $before (A=$logicalA B=$logicalB)")
            assertNotNull("the app must be running to move it", before)
            assertEquals("the app must start on display A", logicalA, before!!.third.toString())

            // The whole question: does moving to another *virtual* display work?
            val moved = org.json.JSONObject(
                invoke(svc, handle, "move", "{\"taskId\":${before.second},\"to\":${logicalB.toInt()}}"),
            )
            android.util.Log.i("VirtdispMove", "move -> $moved")
            assertTrue("move refused: ${moved.optString("error")}", moved.optBoolean("ok"))

            // And it sticks. `moveRootTaskToDisplay` is asynchronous, so poll rather than assume.
            var after: Triple<String, Int, Int>? = null
            val deadline = System.currentTimeMillis() + 8_000
            while (System.currentTimeMillis() < deadline) {
                after = tasksOf(svc, handle).firstOrNull { it.first == "com.android.settings" }
                if (after?.third?.toString() == logicalB) break
                Thread.sleep(200)
            }
            android.util.Log.i("VirtdispMove", "after: $after")
            assertNotNull("the task must still exist after moving", after)
            assertEquals(
                "the task must now live on display B; moving between two virtual displays is the " +
                    "case that decides whether `move` can be an operation at all",
                logicalB,
                after!!.third.toString(),
            )

            // Both displays must still exist: `move` moves a task, it does not release anything.
            val listed = org.json.JSONObject(invoke(svc, handle, "list", "{}"))
            val ids = listed.optJSONArray("displays")
            val surviving = if (ids == null) 0 else (0 until ids.length()).count {
                val id = ids.optJSONObject(it)?.optString("id")
                id == idA || id == idB
            }
            assertEquals("both displays must survive a move (only finish/destroy releases)", 2, surviving)
        } finally {
            destroyAll(svc, handle)
            UserServiceBinder.unbind("vd-move", false)
        }
    }
}
