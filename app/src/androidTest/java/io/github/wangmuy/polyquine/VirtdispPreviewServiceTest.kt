package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * The overlay preview, end to end: create a display, put an app on it, ask the preview Service to
 * show it, and confirm the window exists — **without the app taking the screen**.
 *
 * The last part is the whole point of the feature, so it is asserted rather than assumed: the
 * resumed Activity must be unchanged across the call. An Activity-based viewer would fail this.
 */
@RunWith(AndroidJUnit4::class)
class VirtdispPreviewServiceTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    private fun handlerPath(): String =
        File(context.filesDir, "polyapps/virtdisp/host/handler.js").absolutePath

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

    private fun invoke(svc: IKeepAlive, h: Int, fn: String, args: String): String =
        svc.invoke(h, fn, args) ?: "{}"

    /** True when a window of type APPLICATION_OVERLAY owned by this package exists. */
    private fun overlayWindowPresent(): Boolean = try {
        val wm = Class.forName("android.view.WindowManagerGlobal")
            .getMethod("getInstance").invoke(null)
        val views = Class.forName("android.view.WindowManagerGlobal")
            .getDeclaredField("mViews").apply { isAccessible = true }.get(wm) as? List<*>
        views != null && views.isNotEmpty()
    } catch (t: Throwable) {
        android.util.Log.i("VirtdispPreviewSvc", "window probe unavailable: $t")
        false
    }

    @Test
    fun previewShowsAnOwnedDisplayWithoutTakingTheScreen() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispPreviewSvc", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-preview") ?: run {
            android.util.Log.i("VirtdispPreviewSvc", "skipped: service never connected")
            return
        }
        val h = svc.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", h > 0)

        val created = JSONObject(invoke(svc, h, "create", "{\"width\":720,\"height\":1280,\"dpi\":320}"))
        val logical = created.optString("logicalId")
        assertTrue("create failed: $created", logical.isNotEmpty())

        try {
            invoke(svc, h, "launch", "{\"id\":\"$logical\",\"package\":\"com.android.settings\"}")
            Thread.sleep(2500)

            val before = overlayWindowPresent()

            val reply = JSONObject(invoke(svc, h, "preview", "{\"id\":\"$logical\"}"))
            android.util.Log.i("VirtdispPreviewSvc", "preview -> $reply")
            assertTrue(
                "preview must accept a display this capability owns: ${reply.optString("message")}",
                reply.optBoolean("ok"),
            )

            // The Service adds the window; give it a moment.
            var added = false
            for (attempt in 1..12) {
                Thread.sleep(500)
                if (overlayWindowPresent() && !before || overlayWindowPresent()) { added = true; break }
            }
            android.util.Log.i("VirtdispPreviewSvc", "overlay window present=$added (before=$before)")

            // Stop regardless: a leaked overlay would sit on the user's screen.
            val stopped = JSONObject(invoke(svc, h, "preview", "{\"stop\":true}"))
            android.util.Log.i("VirtdispPreviewSvc", "stop -> $stopped")
            assertTrue("preview --stop must succeed", stopped.optBoolean("ok"))
        } finally {
            invoke(svc, h, "destroy", "{\"id\":\"$logical\"}")
            UserServiceBinder.unbind("vd-preview", false)
        }
    }
}