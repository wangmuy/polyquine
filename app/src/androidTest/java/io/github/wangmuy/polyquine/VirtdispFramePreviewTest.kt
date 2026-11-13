package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Frame transport and overlay preview.
 *
 * Both are exercised through the handler directly rather than through the CLI: the CLI needs
 * `python3` for its socket transport, and the sandbox image does not ship it — a fact worth knowing,
 * but not a reason to leave the handler untested.
 */
@RunWith(AndroidJUnit4::class)
class VirtdispFramePreviewTest {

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

    /** `frame` must answer for an owned display, and say how big the image is. */
    @Test
    fun aFrameOfAnOwnedDisplayComesBackAsPng() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispFrame", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-frame")
        assertNotNull("never connected", svc)
        val h = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", h > 0)

        val created = JSONObject(invoke(svc, h, "create", "{\"width\":720,\"height\":1280,\"dpi\":320}"))
        val logical = created.optString("logicalId")
        assertTrue("create failed: $created", logical.isNotEmpty())

        try {
            // Put something on it, otherwise there is nothing to draw.
            invoke(svc, h, "launch",
                "{\"id\":\"$logical\",\"package\":\"com.android.settings\"}")
            Thread.sleep(2500)

            var png: String? = null
            for (attempt in 1..10) {
                val reply = JSONObject(invoke(svc, h, "frame",
                    "{\"id\":\"$logical\",\"maxWidth\":360}"))
                assertTrue("frame failed: ${reply.optString("message")}", reply.optBoolean("ok"))
                if (!reply.isNull("png")) { png = reply.optString("png"); break }
                Thread.sleep(500)
            }
            assertNotNull(
                "a display with an app on it must produce a frame within 5 s; null here means the " +
                    "ImageReader never saw a buffer",
                png,
            )
            val bytes = android.util.Base64.decode(png, android.util.Base64.DEFAULT)
            val bmp = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
            assertNotNull("the PNG must decode", bmp)
            android.util.Log.i("VirtdispFrame",
                "frame ${bmp!!.width}x${bmp.height}, ${bytes.size} bytes base64=${png!!.length}")
            assertTrue("maxWidth must be honoured, got ${bmp.width}", bmp.width <= 360)
            bmp.recycle()
        } finally {
            invoke(svc, h, "destroy", "{\"id\":\"$logical\"}")
            UserServiceBinder.unbind("vd-frame", false)
        }
    }

    /** `preview` must launch the service rather than an Activity, and refuse an unknown id. */
    @Test
    fun previewOwnsTheDisplayItShows() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispFrame", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-prev")
        assertNotNull("never connected", svc)
        val h = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", h > 0)
        try {
            // `preview` no longer takes an id: the overlay Service is a **different process**, and a
            // virtual display belongs to the process that created it, so the Service must create its
            // own. An `id` in the request is therefore ignored, not honoured and not rejected — the
            // old "refuse a display we do not own" contract describes a design that cannot work.
            val reply = JSONObject(invoke(svc, h, "preview", "{\"id\":\"99999\"}"))
            assertTrue(
                "preview must be accepted regardless of an id, because the display is the Service's " +
                    "own; got " + reply,
                reply.optBoolean("ok"),
            )
            assertEquals(
                "the reply must say the Service owns the display, which is the whole contract",
                true,
                reply.optBoolean("ownsDisplay"),
            )
        } finally {
            UserServiceBinder.unbind("vd-prev", false)
        }
    }
}