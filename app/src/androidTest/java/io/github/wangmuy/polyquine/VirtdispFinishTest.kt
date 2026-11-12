package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * `finish` — release a display while keeping one app running.
 *
 * This exists because of a property of the display, not a wish for symmetry with Mika: every display
 * here is created with `FLAG_DESTROY_CONTENT_ON_REMOVAL`, so `destroy` **destroys everything on it**.
 * A caller that is done with a display but wants one of its apps to survive had no way to say so.
 *
 * The interesting assertion is not "the reply said ok" — it is that the kept app is still running on
 * the main display afterwards. A `finish` that released the display without moving the app would
 * report success and destroy the app, which is the failure this test is built to catch.
 */
@RunWith(AndroidJUnit4::class)
class VirtdispFinishTest {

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
            android.util.Log.i("VirtdispFinish", "destroyAll failed: $t")
        }
    }

    /**
     * The tasks the privileged process can see, as (package, displayId) pairs.
     *
     * **Measured the hard way**: an app-uid `getRunningTasks` returns only the caller's own tasks
     * since Android 5, so asking from the test reported "settings is gone" for an app that `pidof`
     * showed alive. The privileged process sees all of them, which is the only honest vantage point
     * for "did the task move".
     */
    private fun tasksOf(svc: IKeepAlive, handle: Int): List<Pair<String, Int>> {
        val json = org.json.JSONObject(invoke(svc, handle, "tasks", "{}"))
        val array = json.optJSONArray("tasks") ?: return emptyList()
        return (0 until array.length()).mapNotNull { i ->
            val one = array.optJSONObject(i) ?: return@mapNotNull null
            val pkg = one.optString("package")
            if (pkg.isEmpty()) null else pkg to one.optInt("displayId", -1)
        }
    }

    @Test
    fun finishMovesTheKeptAppToTheMainDisplayBeforeReleasing() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispFinish", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-fin")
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

            val before = org.json.JSONObject(invoke(svc, handle, "observe", "{\"id\":\"$id\",\"waitMs\":8000}"))
            android.util.Log.i("VirtdispFinish", "before finish -> $before")
            assertEquals("the app must be on the virtual display to begin with",
                "com.android.settings", before.optString("topPackage"))

            val finished = org.json.JSONObject(
                invoke(svc, handle, "finish", "{\"id\":\"$id\",\"keep\":[\"com.android.settings\"]}"),
            )
            android.util.Log.i("VirtdispFinish", "finish -> $finished")
            assertTrue(
                "finish must succeed rather than release the display and destroy the app: $finished",
                finished.optBoolean("ok"),
            )
            assertTrue("the moved list must name the app",
                (finished.optJSONArray("moved")?.length() ?: 0) >= 1)

            // The display is gone.
            val listed = org.json.JSONObject(invoke(svc, handle, "list", "{}"))
            val ids = listed.optJSONArray("displays")
            val stillThere = if (ids == null) false else (0 until ids.length()).any {
                ids.optJSONObject(it)?.optString("id") == id
            }
            assertTrue("the display must be released", !stillThere)

            // And the app survived. Two separate facts, and both matter: the process is still
            // there (releasing a display with DESTROY_CONTENT_ON_REMOVAL would have killed it), and
            // its task now belongs to a different display than the one that was released.
            Thread.sleep(1_500)
            val after = tasksOf(svc, handle)
            val settingsTask = after.firstOrNull { it.first == "com.android.settings" }
            android.util.Log.i("VirtdispFinish", "after finish: settings task=$settingsTask (was on $logical)")
            assertNotNull(
                "the kept app must still have a task; releasing a display with " +
                    "FLAG_DESTROY_CONTENT_ON_REMOVAL would have destroyed it",
                settingsTask,
            )
            assertTrue(
                "the kept app's task must have left the released display; it was on $logical and " +
                    "the move reported via activity-task-manager",
                settingsTask!!.second.toString() != logical,
            )
        } finally {
            destroyAll(svc, handle)
            UserServiceBinder.unbind("vd-fin", false)
        }
    }

    /**
     * Naming a package that is not there must refuse, not release.
     *
     * Releasing would destroy whatever the caller was trying to keep, and the reply would look like
     * success — the same class of mistake as a tree read that returns the wrong display.
     */
    @Test
    fun finishRefusesWhenTheKeptAppIsNotOnTheDisplay() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispFinish", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-fin2")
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
            Thread.sleep(3_000)

            val finished = org.json.JSONObject(
                invoke(svc, handle, "finish", "{\"id\":\"$id\",\"keep\":[\"com.example.not.running\"]}"),
            )
            android.util.Log.i("VirtdispFinish", "finish with a missing package -> $finished")
            assertTrue("must be refused", finished.has("error"))
            assertTrue("the error must name the package: ${finished.optString("error")}",
                finished.optString("error").contains("com.example.not.running"))

            // The display must still be there: refusing means not releasing.
            val listed = org.json.JSONObject(invoke(svc, handle, "list", "{}"))
            val ids = listed.optJSONArray("displays")
            val stillThere = if (ids == null) false else (0 until ids.length()).any {
                ids.optJSONObject(it)?.optString("id") == id
            }
            assertTrue("a refused finish must not release the display", stillThere)
        } finally {
            destroyAll(svc, handle)
            UserServiceBinder.unbind("vd-fin2", false)
        }
    }
}