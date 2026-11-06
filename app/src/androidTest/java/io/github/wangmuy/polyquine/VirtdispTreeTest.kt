package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * `virtdisp tree` reads a **virtual** display's hierarchy, through a display-scoped `UiAutomation`.
 *
 * ## The four things that had to be right
 *
 * Each of these was, on its own, the reason an earlier attempt answered zero windows on **every**
 * display — including the physical one, which is the signature of a client that never connected:
 *
 *  1. **The private `(int displayId, Looper, IUiAutomationConnection)` constructor.** The public
 *     `(Context, connection)` form routes through `getDisplayId(context)`, which returns
 *     `DEFAULT_DISPLAY` when `isVisibleBackgroundUsersSupported()` is false — measured true on this
 *     device. The log said `assumes DEFAULT_DISPLAY` and every read described the physical screen.
 *  2. **`connectWithTimeout(flags, 3000)`, not `connect()`.** The plain call leaves the client at
 *     `id=-1`; the timeout form produced `id=317, displayId=120, flags=1`.
 *  3. **`setServiceInfo` with `FLAG_RETRIEVE_INTERACTIVE_WINDOWS`.** Without it
 *     `getWindowsOnAllDisplays()` returns an **empty map** even though the client is bound to the
 *     right display.
 *  4. **A bounded retry.** An app launched onto the display needs a moment to draw: the identical
 *     call returned `[]` and then, 500 ms later, the Settings window at 720x1280.
 *
 * ## Why the platform `UiAutomationConnection` and not a dynamic proxy
 *
 * dsh-Go implements `IUiAutomationConnection` with `Proxy.newProxyInstance`. That needs a runtime
 * proxy class, which on ART means Rhino's `JavaAdapter` path — and
 * `new JavaAdapter(java.lang.reflect.InvocationHandler, ...)` **produces nothing here**: execution
 * stops between the log line before it and the one after, with no exception reaching the caller.
 * The platform class implements the interface already, so the private constructor accepts it.
 *
 * ## On the accessibility service
 *
 * `ScreenOpsAccessibilityService.windowsOnAllDisplays` does **not** see the virtual display on this
 * build. Measured with the service bound and `Display[120]` present in the system's own
 * `dumpsys accessibility` dump, the service-facing API still returned only display 0. That is why
 * the read goes through `UiAutomation` and not through the service.
 */
@RunWith(AndroidJUnit4::class)
class VirtdispTreeTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    private fun shizukuUsable(): Boolean = try {
        rikka.shizuku.Shizuku.pingBinder() &&
                rikka.shizuku.Shizuku.checkSelfPermission() ==
                android.content.pm.PackageManager.PERMISSION_GRANTED
    } catch (t: Throwable) {
        false
    }

    private fun awaitService(tag: String, timeoutMs: Long = 30_000): IKeepAlive? {
        val deadline = System.currentTimeMillis() + timeoutMs
        var reRequested = false
        while (System.currentTimeMillis() < deadline) {
            UserServiceBinder.serviceOf(tag)?.let { return it }
            if (!reRequested && System.currentTimeMillis() > deadline - timeoutMs / 2) {
                reRequested = true
                UserServiceBinder.request(context, tag, 1)
            }
            Thread.sleep(200)
        }
        return null
    }

    /**
     * Ask for a tree, tolerating the one failure that is not about this code.
     *
     * `UiAutomation` is a **device-wide exclusive** resource. If a previous test in the same run left
     * one registered, `connectWithTimeout` reports `UiAutomation not connected` and the read fails
     * for a reason that has nothing to do with the display. Retrying after a short wait lets the
     * earlier client be torn down; a second failure is reported, not retried again.
     */
    private fun readTree(svc: IKeepAlive, handle: Int, json: String): org.json.JSONObject {
        var last: org.json.JSONObject? = null
        for (attempt in 0 until 3) {
            val raw = svc.invoke(handle, "tree", json)
            last = org.json.JSONObject(raw ?: "{}")
            if (last.optBoolean("ok")) return last
            val err = last.optString("error")
            if (!err.contains("not connected") && !err.contains("has no window")) return last
            Thread.sleep(1_500)
        }
        return last!!
    }

    /**
     * Destroy every display this handler owns.
     *
     * Tests in this class create displays; a display left behind keeps a window from the previous
     * case alive, and the next case then reads *that* display's tree. Measured: the suite passes
     * individually and fails in sequence with "the tree's bounds must be the virtual display's
     * (720x1280)", because the read returned a leftover display's hierarchy.
     */
    private fun destroyAllDisplays(svc: IKeepAlive, handle: Int) {
        try {
            val listed = org.json.JSONObject(svc.invoke(handle, "list", "{}"))
            val array = listed.optJSONArray("displays") ?: return
            for (i in 0 until array.length()) {
                val one = array.optJSONObject(i) ?: continue
                val displayId = one.optString("id")
                if (displayId.isNotEmpty()) {
                    svc.invoke(handle, "destroy", "{\"id\":\"$displayId\"}")
                }
            }
        } catch (t: Throwable) {
            android.util.Log.i("VirtdispTree", "destroyAllDisplays failed: $t")
        }
    }

    private fun handlerPath(): String {
        HummerAppLoader.ensureExtracted(context)
        return File(HummerAppLoader.getAppDir(context, "virtdisp"), "host/handler.js").absolutePath
    }

    /**
     * The capability this change exists for: a virtual display's tree, with the app that was
     * launched onto it.
     *
     * The assertions are about **content**, because the failure worth catching is a tree of the
     * *wrong* display: it would be well-formed, non-empty, and describe the user's screen.
     */
    @Test
    fun aVirtualDisplaysHierarchyIsReadable() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispTree", "skipped: Shizuku not available")
            return
        }

        UserServiceBinder.request(context, "vd-tree-impl", 1)
        val svc = awaitService("vd-tree-impl")
        assertNotNull("never connected", svc)

        val handle = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load (handle=$handle)", handle > 0)

        val created = org.json.JSONObject(
            svc.invoke(handle, "create", "{\"width\":720,\"height\":1280,\"dpi\":320}"),
        )
        assertTrue("create failed: $created", !created.has("error"))
        val id = created.optString("id")
        val logical = created.optString("logicalId")

        val launched = org.json.JSONObject(
            svc.invoke(handle, "launch", "{\"id\":\"$id\",\"package\":\"com.android.settings\"}"),
        )
        android.util.Log.i("VirtdispTree", "launch -> $launched")
        assertTrue("launch failed: $launched", !launched.has("error"))

        // The retry is inside the handler, so a single call is enough; `waitMs` makes the budget
        // explicit rather than relying on the default.
        val tree = readTree(svc, handle, "{\"id\":\"$id\",\"waitMs\":12000}")
        android.util.Log.i("VirtdispTree", "tree keys=${tree.keys().asSequence().toList()}")
        assertTrue("tree failed: ${tree.optString("error")}", tree.optBoolean("ok"))

        val xml = tree.optString("xml")
        val nodes = xml.split("<node").size - 1
        android.util.Log.i("VirtdispTree", "xml length=${xml.length} nodes=$nodes")
        assertTrue("a read must contain nodes, got $nodes", nodes > 10)
        assertTrue("the tree must be a hierarchy", xml.contains("<hierarchy"))

        // The load-bearing assertion: the tree describes the display we asked about. 720x1280 is the
        // virtual display's size; the physical one is 1080x2400. A tree of the physical screen would
        // contain no 1280 bound and no Settings package.
        assertTrue(
            "the tree must describe the app launched onto the virtual display, got: ${xml.take(300)}",
            xml.contains("com.android.settings"),
        )
        assertTrue(
            "the tree's bounds must be the virtual display's (720x1280), got: ${xml.take(300)}",
            xml.contains("720") && xml.contains("1280"),
        )

        destroyAllDisplays(svc, handle)
        UserServiceBinder.unbind("vd-tree-impl", true)
    }

    /**
     * The failure mode that matters: a display with nothing on it must say so, not return an empty
     * hierarchy.
     *
     * A caller that receives `{}` cannot tell "the screen is blank" from "this build cannot read it";
     * the first is a normal screen and the second is a bug report.
     */
    @Test
    fun anEmptyDisplaySaysSoInsteadOfReturningBlankXml() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispTree", "skipped: Shizuku not available")
            return
        }

        UserServiceBinder.request(context, "vd-tree-empty2", 1)
        val svc = awaitService("vd-tree-empty2")
        assertNotNull("never connected", svc)

        val handle = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", handle > 0)

        val created = org.json.JSONObject(
            svc.invoke(handle, "create", "{\"width\":480,\"height\":800,\"dpi\":240}"),
        )
        val id = created.optString("id")
        assertTrue("create failed: $created", id.isNotEmpty())

        // Nothing launched onto it, and `waitMs:0` so the answer comes immediately.
        val tree = readTree(svc, handle, "{\"id\":\"$id\",\"waitMs\":2000}")
        android.util.Log.i("VirtdispTree", "empty display tree -> $tree")
        assertTrue("an empty display must not report ok", !tree.optBoolean("ok"))
        assertTrue(
            "the message must mention the display or the missing window, got: $tree",
            tree.optString("error").contains("has no window") ||
                    tree.optString("error").contains("display"),
        )
        assertTrue("an empty display must not return xml", !tree.has("xml"))

        destroyAllDisplays(svc, handle)
        UserServiceBinder.unbind("vd-tree-empty2", true)
    }

    /**
     * `package` selects which application window to read, and a missing package is an error.
     *
     * The second half is the one worth testing: a display carrying two app windows would otherwise
     * let a typo in the package name return a perfectly well-formed tree of the *other* app. That
     * is a wrong answer a caller cannot detect, so the selection refuses rather than falls back.
     */
    @Test
    fun packageSelectsTheWindowAndAMissingOneIsRefused() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispTree", "skipped: Shizuku not available")
            return
        }

        UserServiceBinder.request(context, "vd-tree-pkg", 1)
        val svc = awaitService("vd-tree-pkg")
        assertNotNull("never connected", svc)

        val handle = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", handle > 0)

        val created = org.json.JSONObject(
            svc.invoke(handle, "create", "{\"width\":720,\"height\":1280,\"dpi\":320}"),
        )
        val id = created.optString("id")
        assertTrue("create failed: $created", id.isNotEmpty())

        svc.invoke(handle, "launch", "{\"id\":\"$id\",\"package\":\"com.android.settings\"}")
        Thread.sleep(2_000)

        // 1. The right package reads, and the result says which package it actually read — the
        //    caller should not have to assume the filter was honoured.
        val hit = readTree(svc, handle,
            "{\"id\":\"$id\",\"package\":\"com.android.settings\",\"waitMs\":12000}")
        android.util.Log.i("VirtdispTree", "package hit -> ok=${hit.optBoolean("ok")} " +
                "package=${hit.optString("package")}")
        assertTrue("the launched package must be readable: ${hit.optString("error")}",
            hit.optBoolean("ok"))
        assertEquals("com.android.settings", hit.optString("package"))
        assertTrue("the tree must belong to that package",
            hit.optString("xml").contains("com.android.settings"))

        // 2. A package that is not there must be refused, naming what *is* there.
        //
        // `waitMs` is generous here on purpose. The refusal this checks is "the display has windows,
        // none of them is that package"; a `waitMs` of 0 would instead race the earlier window being
        // torn down and report "no window to read", which is a different answer and not the one under
        // test. The retry only continues while the display has *no* window, so a present-but-wrong
        // package returns immediately.
        val miss = readTree(svc, handle,
            "{\"id\":\"$id\",\"package\":\"com.example.not.running\",\"waitMs\":12000}")
        android.util.Log.i("VirtdispTree", "package miss -> ${miss.optString("error")}")
        assertTrue("a missing package must not report ok", !miss.optBoolean("ok"))
        assertTrue("a missing package must not return xml", !miss.has("xml"))
        val err = miss.optString("error")
        assertTrue("the error must name the requested package, got: $err",
            err.contains("com.example.not.running"))
        assertTrue("the error must name what is actually there, got: $err",
            err.contains("com.android.settings"))

        destroyAllDisplays(svc, handle)
        UserServiceBinder.unbind("vd-tree-pkg", true)
    }

    /**
     * A covered application window is **not** reachable, and this test pins that as a platform fact.
     *
     * Measured on the reference device (API 36), with A = `com.android.settings` launched first and
     * B = `com.bbk.calendar` launched on top:
     *
     *     A alone           -> window[0] type=1 root=com.android.settings   (1 window)
     *     after B launched  -> window[0] type=1 root=com.bbk.calendar       (1 window)
     *     ask for A         -> {"ok":false,"error":"... no application window for package
     *                           \"com.android.settings\" (application windows with a root:
     *                           com.bbk.calendar)"}
     *
     * `getWindowsOnAllDisplays()` reports **one** application window per display — the focused one.
     * A that is merely covered is gone from the list, so no amount of package selection reaches it.
     * dsh-Go does not reach it either: it reads the same list (`all.get(displayId)` filtered to
     * `TYPE_APPLICATION`) and its `roots` list is exactly as long as that list, so with one window
     * it has one candidate too. Its `clearCache()` makes no difference here — measured, the list is
     * still size 1 with it.
     *
     * This is why the selection is strict. If the platform does not offer A, then answering with
     * B's tree would be a well-formed lie; the honest answer is "not on this display", and it names
     * what *is* there so a caller can see it was not a typo.
     *
     * Reaching a covered app would need a different mechanism — the accessibility-node caches are
     * keyed per window id in system_server, which this client cannot enumerate. Recorded in
     * `design.md` §D7.6.
     */
    @Test
    fun aCoveredApplicationWindowIsNotReachable() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispTree", "skipped: Shizuku not available")
            return
        }

        UserServiceBinder.request(context, "vd-tree-two", 1)
        val svc = awaitService("vd-tree-two")
        assertNotNull("never connected", svc)

        val handle = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", handle > 0)

        val created = org.json.JSONObject(
            svc.invoke(handle, "create", "{\"width\":720,\"height\":1280,\"dpi\":320}"),
        )
        val id = created.optString("id")
        assertTrue("create failed: $created", id.isNotEmpty())

        // Both have a plain LAUNCHER activity, so neither resolves through a chooser. Measured:
        // `com.android.contacts` goes through `com.android.intentresolver` on this build, which puts
        // a third package in front and would make the test say nothing about A.
        val a = "com.android.settings"
        val b = "com.bbk.calendar"

        svc.invoke(handle, "launch", "{\"id\":\"$id\",\"package\":\"$a\"}")
        Thread.sleep(2_500)
        val alone = readTree(svc, handle, "{\"id\":\"$id\",\"package\":\"$a\",\"waitMs\":12000}")
        android.util.Log.i("VirtdispTree", "A alone -> ok=${alone.optBoolean("ok")} " +
                "package=${alone.optString("package")} err=${alone.optString("error")}")
        assertTrue("A must be readable while it is the only app: ${alone.optString("error")}",
            alone.optBoolean("ok"))
        assertEquals(a, alone.optString("package"))

        svc.invoke(handle, "launch", "{\"id\":\"$id\",\"package\":\"$b\"}")
        Thread.sleep(3_000)

        // B is in front, and the default read follows the front window. This half is a real
        // assertion: the display is not broken, it moved on to B.
        val front = readTree(svc, handle, "{\"id\":\"$id\",\"waitMs\":12000}")
        android.util.Log.i("VirtdispTree", "after B launched -> ok=${front.optBoolean("ok")} " +
                "package=${front.optString("package")}")
        assertEquals("the read follows the front window", b, front.optString("package"))

        // A is covered. The answer must be a refusal that names what is present — not B's tree,
        // and not a blank "no window" (there *is* a window, just not A's).
        val behind = readTree(svc, handle, "{\"id\":\"$id\",\"package\":\"$a\",\"waitMs\":12000}")
        val err = behind.optString("error")
        android.util.Log.i("VirtdispTree", "A behind B -> ok=${behind.optBoolean("ok")} err=$err")
        assertTrue("a covered window must not be silently substituted", !behind.optBoolean("ok"))
        assertTrue("a covered window must not return xml", !behind.has("xml"))
        assertTrue("the refusal must name the requested package, got: $err", err.contains(a))
        assertTrue("the refusal must name the window that is actually there, got: $err", err.contains(b))

        destroyAllDisplays(svc, handle)
        UserServiceBinder.unbind("vd-tree-two", true)
    }

    @Test
    fun anUnknownDisplayIsRefused() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispTree", "skipped: Shizuku not available")
            return
        }

        UserServiceBinder.request(context, "vd-tree-bogus2", 1)
        val svc = awaitService("vd-tree-bogus2")
        assertNotNull("never connected", svc)

        val handle = svc!!.load(handlerPath(), "main", "{}")
        val tree = readTree(svc, handle, "{\"id\":\"virtual:nope\"}")
        assertTrue("an unknown display must error", tree.has("error"))
        assertEquals(
            "the error must name the id",
            true,
            tree.optString("error").contains("virtual:nope"),
        )

        UserServiceBinder.unbind("vd-tree-bogus2", true)
    }
}
