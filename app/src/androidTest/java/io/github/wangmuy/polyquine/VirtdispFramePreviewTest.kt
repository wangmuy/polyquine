package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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

    /**
     * `preview` must **refuse a display it does not own**, and never substitute one.
     *
     * This replaces a test that asserted the opposite. That one was written when the panel and the overlay
     * were believed to be separate privileged processes, so an `id` was said to be unhonourable and was
     * therefore ignored. Measured since: both use the same UserService tag, so there is one privileged
     * process, and `owned` lives in `SingletonRegistry` — an id **is** honourable now.
     *
     * What still matters is the refusal. A window that quietly shows something other than what was asked
     * for is worse than one that reports the problem, so an unknown id must fail **and** must not leave a
     * display behind.
     */
    @Test
    fun previewRefusesAnUnknownDisplayAndCreatesNothing() {
        if (!shizukuUsable()) {
            android.util.Log.i("VirtdispFrame", "skipped: Shizuku not available")
            return
        }
        val svc = awaitService("vd-prev")
        assertNotNull("never connected", svc)
        val h = svc!!.load(handlerPath(), "main", "{}")
        assertTrue("handler failed to load", h > 0)
        try {
            val before = JSONObject(invoke(svc, h, "list", "{}")).optJSONArray("displays")?.length() ?: 0

            val reply = JSONObject(invoke(svc, h, "preview", "{\"id\":\"99999\"}"))
            assertFalse(
                "an id naming no owned display must be refused rather than replaced; got $reply",
                reply.optBoolean("ok", false),
            )
            assertTrue(
                "the refusal must name the display it could not find; got $reply",
                reply.optString("message").contains("99999"),
            )

            // Refusing must not have created anything on the way out.
            val after = JSONObject(invoke(svc, h, "list", "{}")).optJSONArray("displays")?.length() ?: 0
            assertEquals("a refused preview must not create a display", before, after)
        } finally {
            UserServiceBinder.unbind("vd-prev", false)
        }
    }
}