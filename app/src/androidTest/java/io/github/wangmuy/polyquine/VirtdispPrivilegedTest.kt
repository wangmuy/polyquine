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
    private fun awaitService(tag: String, timeoutMs: Long = 20_000): IKeepAlive? {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            UserServiceBinder.serviceOf(tag)?.let { return it }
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

    private fun JSONObject(s: String?): org.json.JSONObject =
        org.json.JSONObject(s ?: "{}")
}
