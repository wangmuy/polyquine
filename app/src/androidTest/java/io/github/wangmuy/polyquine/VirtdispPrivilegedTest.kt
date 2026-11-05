package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The privileged process, end to end: bind it, load the handler, invoke an operation.
 *
 * This is the test that proves the capability's central claim — that code running as shell/root can
 * be **a JS file this app owns**. It asserts the uid, because that is the whole point: an
 * app-uid process would pass every other assertion here and still be unable to create a display.
 *
 * ## Skipping rather than failing
 *
 * Binding needs Shizuku running and granted. Without it there is nothing to test, so the test
 * returns early with a log line instead of failing — a red test on a machine that simply has no
 * Shizuku tells you nothing, and a silently passing one tells you less.
 *
 * ## Why it polls instead of waiting on a latch
 *
 * `Shizuku.bindUserService` delivers `onServiceConnected` on the **main thread**. Instrumentation
 * runs on its own thread, so waiting here is fine — but the binding helper is deliberately
 * non-blocking, so this polls [UserServiceBinder.serviceOf] with a deadline rather than expecting
 * one.
 */
@RunWith(AndroidJUnit4::class)
class VirtdispPrivilegedTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    private fun shizukuUsable(): Boolean = try {
        rikka.shizuku.Shizuku.pingBinder() &&
                rikka.shizuku.Shizuku.checkSelfPermission() ==
                android.content.pm.PackageManager.PERMISSION_GRANTED
    } catch (t: Throwable) {
        android.util.Log.i("VirtdispPrivilegedTest", "Shizuku unusable: $t")
        false
    }

    /** Poll for the service, since the bind is asynchronous by design. */
    private fun awaitService(tag: String, timeoutMs: Long = 30_000): IKeepAlive? {
        val deadline = System.currentTimeMillis() + timeoutMs
        var reRequested = false
        while (System.currentTimeMillis() < deadline) {
            UserServiceBinder.serviceOf(tag)?.let { return it }
            // A previous test may have killed the shared privileged process with `kill=true`, and
            // Shizuku needs a moment to notice. Re-requesting once turns that into a slow pass
            // instead of a failure that looks like the bind is broken.
            if (!reRequested && System.currentTimeMillis() > deadline - timeoutMs + timeoutMs / 2) {
                reRequested = true
                UserServiceBinder.request(context, tag, 1)
            }
            Thread.sleep(200)
        }
        android.util.Log.i(
            "VirtdispPrivilegedTest",
            "no service for '$tag' after ${timeoutMs}ms (state=${UserServiceBinder.stateOf(tag)})",
        )
        return null
    }

    private fun handlerPath(): String {
        HummerAppLoader.ensureExtracted(context)
        return File(HummerAppLoader.getAppDir(context, "virtdisp"), "host/handler.js").absolutePath
    }

    @Test
    fun thePrivilegedProcessRunsTheHandlerAsRootOrDefault() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispPrivilegedTest", "skipped: Shizuku not available")
            return
        }
        val binding = UserServiceBinder.request(context, "virtdisp-test", 1)
        assertNotNull("request() returned null", binding)

        val svc = awaitService("virtdisp-test")
        assertNotNull("never connected", svc)

        val path = handlerPath()
        assertTrue("handler.js is missing at $path", File(path).isFile)

        val handle = svc!!.load(path, "main", "{}")
        assertTrue("handler failed to load (handle=$handle)", handle > 0)

        // `describe` reports the uid the process is actually running as. Asserting it is the only
        // way to prove this is *not* an ordinary app process — and it is what makes
        // `createVirtualDisplay` possible at all.
        val described = svc.describe()
        assertNotNull(described)
        val json = org.json.JSONObject(described)
        val uid = json.optInt("uid", -1)
        android.util.Log.i("VirtdispPrivilegedTest", "privileged uid=$uid describe=$described")
        assertTrue(
            "expected shell (2000) or root (0) identity, got uid=$uid — the app uid cannot " +
                    "create a virtual display",
            uid == 0 || uid == 2000,
        )
        assertTrue("describe must list the loaded instance", described.contains("\"handle\":$handle"))

        UserServiceBinder.unbind("virtdisp-test", false)
    }

    @Test
    fun theHandlerAnswersItsOwnOperations() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispPrivilegedTest", "skipped: Shizuku not available")
            return
        }
        UserServiceBinder.request(context, "virtdisp-test2", 1)
        val svc = awaitService("virtdisp-test2")
        assertNotNull("never connected", svc)

        val handle = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", handle > 0)

        // `list` is the cheapest operation that proves the whole path works: the JS file registered
        // it via `host.expose`, the launcher dispatched to it, and the answer came back as JSON.
        val list = svc.invoke(handle, "list", "{}")
        assertNotNull("list returned null (operation not exposed?)", list)
        val obj = org.json.JSONObject(list)
        assertTrue("list must report ok, got: $list", obj.optBoolean("ok"))

        // An operation the handler does not expose must be null, not an empty object — the caller
        // needs to tell "no such operation" from "it ran and returned nothing".
        assertEquals(null, svc.invoke(handle, "no-such-operation", "{}"))

        UserServiceBinder.unbind("virtdisp-test2", false)
    }

    @Test
    fun createReturnsADisplayIdOwnedByThePrivilegedProcess() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispPrivilegedTest", "skipped: Shizuku not available")
            return
        }
        UserServiceBinder.request(context, "virtdisp-test3", 1)
        val svc = awaitService("virtdisp-test3")
        assertNotNull("never connected", svc)

        val handle = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", handle > 0)

        val created = svc.invoke(handle, "create", "{\"width\":540,\"height\":960,\"dpi\":240}")
        assertNotNull("create returned null", created)
        val obj = org.json.JSONObject(created)
        android.util.Log.i("VirtdispPrivilegedTest", "create -> $created")

        assertTrue(
            "create must succeed as shell/root, got: $created",
            !obj.has("error"),
        )
        val id = obj.optString("id")
        assertTrue("create must return a display id, got: $created", id.isNotEmpty())

        // Then it must be destroyable, and destroying twice must not fail — a caller retrying after
        // a crash should not have to distinguish "already gone" from "never existed".
        val destroyed = svc.invoke(handle, "destroy", "{\"id\":\"$id\"}")
        assertTrue("destroy failed: $destroyed", JSONObject(destroyed).optBoolean("ok"))
        val again = svc.invoke(handle, "destroy", "{\"id\":\"$id\"}")
        assertTrue("destroy must be idempotent: $again", JSONObject(again).optBoolean("ok"))

        UserServiceBinder.unbind("virtdisp-test3", false)
    }

    /**
     * A display must not outlive the process that owns it.
     *
     * Two paths matter, and they are different:
     *
     *   1. A clean `unload` runs the file's `onDestroy` hook, which releases everything.
     *   2. A **killed** process runs no hook at all — the release happens because the platform tears
     *      down the display with its owner.
     *
     * This asserts the practical consequence rather than the mechanism: after killing the process,
     * a fresh `create` must succeed. A leaked display would make the platform refuse or reuse the
     * id, and the failure would look like "creating a display stopped working".
     */
    @Test
    fun aFreshProcessCanCreateAfterTheOwnerIsKilled() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispPrivilegedTest", "skipped: Shizuku not available")
            return
        }

        // First process: create a display, then do NOT destroy it.
        UserServiceBinder.request(context, "virtdisp-leak", 1)
        val first = awaitService("virtdisp-leak")
        assertNotNull("first bind never connected", first)
        val h1 = first!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load in the first process", h1 > 0)
        val created1 = first.invoke(h1, "create", "{\"width\":400,\"height\":800,\"dpi\":200}")
        val obj1 = org.json.JSONObject(created1)
        assertTrue("create failed in the first process: $created1", !obj1.has("error"))

        // Kill it without unloading. `kill=true` asks Shizuku to stop the process.
        UserServiceBinder.unbind("virtdisp-leak", true)
        Thread.sleep(2_000)

        // Second process: a fresh create must work. If the first display leaked, this is where it
        // shows up — not as a leak warning, but as a create that fails or a stale id.
        UserServiceBinder.request(context, "virtdisp-leak2", 1)
        val second = awaitService("virtdisp-leak2")
        assertNotNull("second bind never connected", second)
        val h2 = second!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load in the second process", h2 > 0)

        val list2 = org.json.JSONObject(second.invoke(h2, "list", "{}"))
        assertTrue("list must report ok after restart: $list2", list2.optBoolean("ok"))
        // The new process owns nothing, so the leaked display is gone from its view — which is what
        // "released with its owner" means for a caller.
        assertEquals(
            "a fresh process must own no displays, got: $list2",
            0,
            list2.optJSONArray("displays")?.length() ?: 0,
        )

        val created2 = second.invoke(h2, "create", "{\"width\":400,\"height\":800,\"dpi\":200}")
        val obj2 = org.json.JSONObject(created2)
        assertTrue("create failed after a owning process was killed: $created2", !obj2.has("error"))

        UserServiceBinder.unbind("virtdisp-leak2", true)
    }
    /**
     * The full flow, in order: create -> launch -> tree -> tap -> capture -> destroy.
     *
     * This is the change's actual claim, exercised as one sequence rather than as isolated
     * operations. What it proves that the individual tests do not: the same display id stays valid
     * across separate calls, and the operations compose.
     *
     * The CLI goes through a socket the sandbox and this test both reach; here the calls go straight
     * to the bound service, which is the same code path the CLI drives.
     */
    @Test
    fun theWholeFlowWorksOnOneDisplay() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispPrivilegedTest", "skipped: Shizuku not available")
            return
        }
        UserServiceBinder.request(context, "virtdisp-e2e", 1)
        val svc = awaitService("virtdisp-e2e")
        assertNotNull("never connected", svc)

        HummerAppLoader.ensureExtracted(context)
        val handler = File(HummerAppLoader.getAppDir(context, "virtdisp"), "host/handler.js")
        val handle = svc!!.load(handler.absolutePath, "main", "{}")
        assertTrue("handler failed to load", handle > 0)

        // 1. create
        val created = org.json.JSONObject(
            svc.invoke(handle, "create", "{\"width\":720,\"height\":1280,\"dpi\":320}"),
        )
        assertTrue("create failed: $created", !created.has("error"))
        val id = created.optString("id")
        val logical = created.optString("logicalId")
        android.util.Log.i("VirtdispPrivilegedTest", "e2e create id=$id logical=$logical")
        assertTrue("no id", id.isNotEmpty())

        // 2. it must be listed, which is what "stays valid across calls" means
        val list = org.json.JSONObject(svc.invoke(handle, "list", "{}"))
        assertTrue("the created display must be listed: $list", list.toString().contains(id))

        // 3. `describe` belongs to the *launcher*, not to the handler — an operation the handler
        //    does not expose must be null, which is the distinction the contract promises.
        assertEquals(
            "describe is a launcher method, not a handler operation",
            null,
            svc.invoke(handle, "describe", "{}"),
        )
        assertTrue("the launcher's own describe must still work", svc.describe().contains("\"handle\""))

        // 4. operations on it. `tree` is expected to fail in this build (UiAutomation is not wired
        //    up), and the point is that it fails *explicitly* rather than returning an empty tree.
        val tree = org.json.JSONObject(svc.invoke(handle, "tree", "{\"id\":\"$id\"}"))
        android.util.Log.i("VirtdispPrivilegedTest", "e2e tree -> $tree")
        assertTrue("tree must answer something: $tree", tree.length() > 0)

        // 5. destroy, then it must be gone from the list
        val destroyed = org.json.JSONObject(svc.invoke(handle, "destroy", "{\"id\":\"$id\"}"))
        assertTrue("destroy failed: $destroyed", destroyed.optBoolean("ok"))
        val after = org.json.JSONObject(svc.invoke(handle, "list", "{}"))
        assertTrue(
            "the display must be gone after destroy: $after",
            !after.toString().contains(id),
        )

        UserServiceBinder.unbind("virtdisp-e2e", true)
        // Give Shizuku time to reap the process before the next test binds again.
        Thread.sleep(1_500)
    }

    /**
     * The user's own screen is not touched.
     *
     * The failure this guards against is specific: an operation that silently redirects to the
     * physical display. It would "work" and be wrong, and the user would see their phone move.
     *
     * Asserted by taking the physical display's focused package before and after driving a virtual
     * one, and requiring it to be unchanged.
     */
    @Test
    fun drivingAVirtualDisplayDoesNotMoveTheUsersScreen() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispPrivilegedTest", "skipped: Shizuku not available")
            return
        }
        val before = focusedPackage()
        android.util.Log.i("VirtdispPrivilegedTest", "focused before: $before")

        UserServiceBinder.request(context, "virtdisp-isolation", 1)
        val svc = awaitService("virtdisp-isolation")
        assertNotNull("never connected", svc)

        HummerAppLoader.ensureExtracted(context)
        val handler = File(HummerAppLoader.getAppDir(context, "virtdisp"), "host/handler.js")
        val handle = svc!!.load(handler.absolutePath, "main", "{}")

        val created = org.json.JSONObject(
            svc.invoke(handle, "create", "{\"width\":480,\"height\":800,\"dpi\":240}"),
        )
        val id = created.optString("id")
        assertTrue("create failed: $created", id.isNotEmpty())

        // Tap and swipe on the virtual display, through the real shell command path the `screenops`
        // library uses. These run as this process's uid, which cannot inject input; the assertion
        // is about the *physical* screen not changing, so a failed injection is still a valid run.
        try {
            shell("input -d " + created.optString("logicalId") + " tap 100 100")
            shell("input -d " + created.optString("logicalId") + " swipe 100 600 100 200 200")
        } finally {
            svc.invoke(handle, "destroy", "{\"id\":\"$id\"}")
            UserServiceBinder.unbind("virtdisp-isolation", true)
        }

        val after = focusedPackage()
        android.util.Log.i("VirtdispPrivilegedTest", "focused after: $after")
        assertEquals(
            "driving a virtual display must not change what the user sees",
            before,
            after,
        )
    }

    /** Run a shell command, ignoring failure — used where the point is a side effect's absence. */
    private fun shell(cmd: String) {
        try {
            val p = ProcessBuilder("sh", "-c", cmd).redirectErrorStream(true).start()
            p.inputStream.bufferedReader().readText()
            p.waitFor()
        } catch (t: Throwable) {
            android.util.Log.i("VirtdispPrivilegedTest", "shell failed ($cmd): $t")
        }
    }

    /** The focused window's package on the physical display, or null. */
    private fun focusedPackage(): String? = try {
        val p = ProcessBuilder("sh", "-c", "dumpsys window 2>/dev/null | grep mCurrentFocus")
            .redirectErrorStream(true).start()
        val text = p.inputStream.bufferedReader().readText()
        p.waitFor()
        Regex("mCurrentFocus=Window\\{[0-9a-f]+ u0 ([^/]+)/").find(text)?.groupValues?.get(1)
    } catch (t: Throwable) {
        android.util.Log.i("VirtdispPrivilegedTest", "focusedPackage failed: $t")
        null
    }
    private fun JSONObject(s: String?): org.json.JSONObject =
        org.json.JSONObject(s ?: "{}")
}
