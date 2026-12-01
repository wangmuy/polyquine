package io.github.wangmuy.polyquine

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.util.Log
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The four operations an agent needs, without `INJECT_EVENTS` and without a shell.
 *
 * ## Why this exists
 *
 * `screenops` could list displays on a device with no Shizuku and nothing else: `input` and `screencap` are shell
 * commands whose whole job needs `INJECT_EVENTS` and shell identity, and `uiautomator dump` needs an accessibility
 * connection. Measured on an unprivileged OPPO (Android 17):
 *
 *     input tap 540 1200 -> SecurityException: ... requires the INJECT_EVENTS permission
 *     screencap -p       -> Failed to take screenshot
 *
 * An `AccessibilityService` can do all four — capture, gesture, hierarchy, set-text — with no such permission.
 * Three independent projects reach these the same way (`nanoMuse`, `Mika`, `dsh-Go`), and `Mika`'s
 * `GestureDescription.Builder().setDisplayId(...)` is the piece that makes it work on a display that is not the
 * default.
 *
 * ## What it cannot do
 *
 * **Arbitrary key codes.** `dispatchGesture` sends a touch path, not a `KeyEvent`, so only the global actions
 * (`performGlobalAction`) are available. `KEYCODE_BACK` via `input keyevent` and `GLOBAL_ACTION_BACK` are not
 * identical for an app that distinguishes them, and that difference is reported rather than papered over.
 *
 * **Read a virtual display's hierarchy.** That needs a `UiAutomation` bound to a display this app does not own,
 * which is what `virtdisp` does from uid 0. `screenops tree` keeps delegating there.
 *
 * ## Why it is worth the trust cost
 *
 * An accessibility service can read every screen, and there is no narrower grant to ask for. That is why this
 * service is **opt-in**, reports its own state before being asked, and refuses with a nameable reason rather than
 * failing silently. The alternative was "tap and capture do not work at all without Shizuku".
 */
class PolyquineAccessibilityService : AccessibilityService() {

    override fun onServiceConnected() {
        instance = this
        Log.i(TAG, "connected (canCapture=${canCapture()})")
        // Register with the bridge router so the CLI reaches this over the socket it already speaks.
        registerWithRouter()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        // Deliberately empty: this service is a *command* endpoint, not a screen reader. Reacting to events would
        // wake the process for every window change on the device, which is a battery cost nobody asked for.
    }

    override fun onInterrupt() {
        // Nothing to interrupt: every operation here is a single request with its own timeout.
    }

    override fun onDestroy() {
        Log.i(TAG, "destroyed")
        if (instance === this) instance = null
        BridgeRouter.instance().unregister(APP)
        super.onDestroy()
    }

    // ---------------------------------------------------------------- operations

    /**
     * One request from the router: `method` plus a JSON `arg`. Returns a JSON string.
     *
     * **Public because `ScreenOps.js` calls it directly.** The app-side `tree` used to call `dumpTreeOn(id)`, a
     * method that does not exist on this class — so it threw and every app-side hierarchy read failed while the CLI
     * (which goes through the router) succeeded. Going through this method instead means both readers run the same
     * code and cannot disagree.
     */
    fun dispatch(method: String, arg: String?): String {
        val opts = try {
            if (arg.isNullOrBlank()) JSONObject() else JSONObject(arg)
        } catch (e: Throwable) {
            return err("bad-arg", "bad JSON argument: $e").toString()
        }
        return try {
            when (method) {
                "status" -> ok().put("enabled", true).put("canCapture", canCapture()).put("apiLevel", Build.VERSION.SDK_INT).toString()
                "capture" -> capture(opts)
                "gesture" -> gesture(opts)
                "global-action" -> globalAction(opts)
                "displays" -> displays()
                "tree" -> tree(opts)
                "set-text" -> setText(opts)
                else -> err("unknown-method", "unknown method '$method'").toString()
            }
        } catch (e: Throwable) {
            Log.e(TAG, "$method failed", e)
            err("threw", e.toString()).toString()
        }
    }

    /**
     * Pixels of [displayId], or a named refusal.
     *
     * API 30+ only: `takeScreenshot` does not exist earlier. That is reported as such rather than as a generic
     * failure, because `minSdk` here is 26 and the distinction is actionable.
     */
    private fun capture(opts: JSONObject): String {
        if (!canCapture()) {
            return err("unsupported", "takeScreenshot needs API 30; this device is API ${Build.VERSION.SDK_INT}")
                .put("needAccessibility", false)
                .toString()
        }
        val displayId = opts.optInt("display", 0)
        val latch = CountDownLatch(1)
        var result: String? = null

        takeScreenshot(
            displayId,
            mainExecutor,
            object : TakeScreenshotCallback {
                override fun onSuccess(screenshot: ScreenshotResult) {
                    try {
                        val buffer = screenshot.hardwareBuffer
                        val colorSpace = screenshot.colorSpace
                        val hardware = Bitmap.wrapHardwareBuffer(buffer, colorSpace)
                        // Copy before releasing: a hardware bitmap is backed by the buffer, and reading it after
                        // `close()` is undefined.
                        val software = hardware?.copy(Bitmap.Config.ARGB_8888, false)
                        buffer.close()
                        if (software == null) {
                            result = err("capture-failed", "the platform produced no bitmap").toString()
                            return
                        }
                        // A protected window comes back black rather than as an error on older builds, and the
                        // tell is the same in either case: an image nobody can see. Reported explicitly so a
                        // caller never mistakes it for a genuinely black screen.
                        val secure = isMostlyBlack(software)

                        // **Written to a file, not shipped as base64 in the reply.**
                        //
                        // A 1080x2376 PNG is ~850 KB, and base64 makes it 1.1 MB on one line. Measured: carrying
                        // that through a shell variable and `sed` lost bytes — the extraction returned 865274
                        // characters on one run and 865128 on the next, and `base64 -d` then refused the input
                        // ("invalid input") after writing 80 bytes. `MIME::Base64` is not in `perl-base` either.
                        //
                        // Writing the file here also puts the bytes where the caller can already see them: the
                        // path is given in the request and translated by the CLI to the app's own view.
                        val outPath = opts.optString("out", "")
                        var written: String? = null
                        if (outPath.isNotEmpty()) {
                            val bytes = java.io.ByteArrayOutputStream()
                            software.compress(Bitmap.CompressFormat.PNG, 100, bytes)
                            val target = java.io.File(outPath)
                            // **A write failure must not reach the caller as success.**
                            //
                            // This ran inside `onSuccess`'s `try`, so an exception here was caught by the outer
                            // `catch` and turned into `err("capture-failed", …)` — but only *after* the reply had
                            // already been built in some paths, and the observed symptom was worse than that:
                            // measured, `capture` answered `{"ok":true,"out":"…/one.png"}` while the file did not
                            // exist at all. Checking the write and the resulting size makes the answer match
                            // reality, which is the one thing this endpoint has to get right.
                            try {
                                target.parentFile?.mkdirs()
                                java.io.FileOutputStream(target).use { it.write(bytes.toByteArray()) }
                            } catch (eWrite: Throwable) {
                                result = err("write-failed", "could not write $outPath: $eWrite")
                                    .put("display", displayId).toString()
                                latch.countDown()
                                return
                            }
                            if (!target.isFile || target.length() <= 0L) {
                                result = err("write-failed", "$outPath was not written (exists=${target.isFile}, size=${target.length()})")
                                    .put("display", displayId).toString()
                                latch.countDown()
                                return
                            }
                            written = target.absolutePath
                        }
                        val w = software.width
                        val h = software.height
                        software.recycle()
                        result = ok()
                            .put("display", displayId)
                            .put("width", w)
                            .put("height", h)
                            .put("secure", secure)
                            .put("source", "accessibility")
                            .put("out", written ?: "")
                            .toString()
                    } catch (e: Throwable) {
                        result = err("capture-failed", e.toString()).toString()
                    } finally {
                        latch.countDown()
                    }
                }

                override fun onFailure(errorCode: Int) {
                    // Error codes, so the answer says which one it was instead of a number a caller cannot act on:
                    //   1 ERROR_TAKE_SCREENSHOT_INTERNAL_ERROR
                    //   2 ERROR_TAKE_SCREENSHOT_NO_ACCESSIBILITY_ACCESS
                    //   3 ERROR_TAKE_SCREENSHOT_SECURE_WINDOW   <- a real answer, not a failure
                    //   4 ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT
                    //   5 ERROR_TAKE_SCREENSHOT_INVALID_DISPLAY <- the display does not exist
                    //
                    // `ok` used to be `!secure`, which made every non-secure failure — including an invalid
                    // display — report success with a `message` saying it had failed. Measured on display 99:
                    // `{"ok":true,"display":99,"message":"screenshot failed (code 4)"}`. A caller that reads only
                    // `ok` sees a screenshot that does not exist.
                    val reason = when (errorCode) {
                        1 -> "internal"
                        2 -> "no-access"
                        3 -> "secure"
                        4 -> "rate-limited"
                        5 -> "invalid-display"
                        else -> "unknown"
                    }
                    result = when (reason) {
                        // A protected window is an answer: the service worked, the content is not visible.
                        "secure" -> ok()
                            .put("display", displayId)
                            .put("secure", true)
                            .put("source", "accessibility")
                            .put("message", "the window is protected")
                            .toString()
                        else -> err(
                            reason,
                            when (reason) {
                                "invalid-display" -> "display $displayId does not exist, so there is nothing to capture"
                                "no-access" -> "the service lost its accessibility access"
                                "rate-limited" -> "another screenshot was taken too recently; retry in a moment"
                                "internal" -> "the platform reported an internal screenshot error"
                                else -> "screenshot failed (code $errorCode)"
                            },
                        ).put("display", displayId).toString()
                    }
                    latch.countDown()
                }
            },
        )
        latch.await(10, TimeUnit.SECONDS)
        return result ?: err("timeout", "the screenshot callback did not fire within 10s").toString()
    }

    /**
     * Tap, long-press or swipe on [displayId].
     *
     * `setDisplayId` is **not optional**: without it the gesture is delivered to the default display, which is the
     * same trap `virtdisp` documents for `MotionEvent.setDisplayId` — the overlay's gesture opened the app under it
     * on the physical screen while reporting success.
     */
    private fun gesture(opts: JSONObject): String {
        val displayId = opts.optInt("display", 0)
        val kind = opts.optString("action", "tap")
        val latch = CountDownLatch(1)
        val completed = AtomicBoolean(false)

        // `setDisplayId` is **API 30+**. Calling it on API 29 throws `NoSuchMethodError` — not a link error at
        // build time, because the method resolves at runtime — and that kills the whole gesture before a single
        // point is dispatched. Measured on a HUAWEI EML-AL00 (Android 10, API 29):
        //
        //     java.lang.NoSuchMethodError: No virtual method
        //       setDisplayId(I)Landroid/accessibilityservice/GestureDescription$Builder;
        //
        // Below 30 there is no way to aim a gesture at a specific display, so the honest answer is a named
        // refusal rather than a gesture that lands on the default display — the same rule the fallback path
        // already follows ("never redirect to another display").
        //
        // The `Build.VERSION` guard also fixes a second problem: without it a capability question ("can this
        // device do gestures?") was answered by an exception, which the CLI then reported as "the accessibility
        // service is not enabled" — a wrong diagnosis for a working service.
        if (displayId != 0 && Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            return err(
                "unsupported-display",
                "aiming a gesture at display $displayId needs API 30+ (this device is API ${Build.VERSION.SDK_INT});" +
                    " only the default display can be driven here",
            ).put("display", displayId).toString()
        }
        val builder = GestureDescription.Builder()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            builder.setDisplayId(displayId)
        }
        val durationMs = opts.optLong("durationMs", 0L)
        val path = Path()
        val start: Long
        val length: Long

        when (kind) {
            "swipe" -> {
                path.moveTo(opts.optDouble("x1").toFloat(), opts.optDouble("y1").toFloat())
                path.lineTo(opts.optDouble("x2").toFloat(), opts.optDouble("y2").toFloat())
                start = 0L
                length = if (durationMs > 0) durationMs else 300L
            }
            "long-press" -> {
                path.moveTo(opts.optDouble("x").toFloat(), opts.optDouble("y").toFloat())
                start = 0L
                length = if (durationMs > 0) durationMs else 700L
            }
            "tap" -> {
                // A zero-length path is rejected, and so is a duration of 0. A 1 ms hold with a sub-pixel line is
                // what the reference implementations settled on as the smallest gesture a tap can be.
                val x = opts.optDouble("x").toFloat()
                val y = opts.optDouble("y").toFloat()
                path.moveTo(x, y)
                path.lineTo(x + 0.5f, y)
                start = 0L
                length = 1L
            }
            else -> return err("bad-arg", "unknown action '$kind'; expected tap, long-press or swipe").toString()
        }

        builder.addStroke(GestureDescription.StrokeDescription(path, start, length))
        val dispatched = dispatchGesture(
            builder.build(),
            object : GestureResultCallback() {
                override fun onCompleted(description: GestureDescription?) {
                    completed.set(true)
                    latch.countDown()
                }

                override fun onCancelled(description: GestureDescription?) {
                    latch.countDown()
                }
            },
            null,
        )
        if (!dispatched) {
            // Not a timeout: the platform refused to even queue it, which is a different problem (the service lost
            // its connection) and worth separating.
            return err("rejected", "the platform refused to dispatch the gesture").toString()
        }
        val done = latch.await(5, TimeUnit.SECONDS)
        // **`completed` decides success, not `dispatchGesture`'s return value.**
        //
        // Measured: a tap addressed to display 99 — which does not exist — returned `true` from dispatchGesture and
        // then `onCancelled` fired, so the reply said `ok:true, completed:false`. A caller reading only `ok` would
        // believe the tap landed, which is the failure this endpoint exists to avoid: reporting success for a
        // gesture the platform dropped.
        if (!completed.get()) {
            return err(
                "not-delivered",
                if (!done) "the gesture was dispatched to display $displayId but never completed within 5s"
                else "the platform cancelled the gesture on display $displayId (no such display, or nothing to receive it)",
            ).put("display", displayId).toString()
        }
        return ok()
            .put("action", kind)
            .put("display", displayId)
            .put("source", "accessibility")
            .put("completed", true)
            .put("waited", done)
            .toString()
    }

    /**
     * The global actions, and only those.
     *
     * `dispatchGesture` sends a touch path, so an arbitrary key code cannot be expressed. Returning that limit is
     * the honest answer; pretending the key was sent would leave a caller waiting for an effect that will not come.
     */
    private fun globalAction(opts: JSONObject): String {
        val name = opts.optString("action", "")
        val code = when (name) {
            "back" -> GLOBAL_ACTION_BACK
            "home" -> GLOBAL_ACTION_HOME
            "recents" -> GLOBAL_ACTION_RECENTS
            "notifications" -> GLOBAL_ACTION_NOTIFICATIONS
            "quick-settings" -> GLOBAL_ACTION_QUICK_SETTINGS
            else -> return err(
                "unsupported",
                "'$name' has no global-action equivalent; an accessibility service cannot send arbitrary key codes " +
                    "(that needs `input keyevent`, so `rish`)",
            ).toString()
        }
        val performed = performGlobalAction(code)
        return ok().put("action", name).put("performed", performed).put("source", "accessibility").toString()
    }

    /**
     * The displays this service can see, and which one is the default.
     *
     * Exists because `screenops displays` derived the default display by parsing `screencap -h`, which is a shell
     * command the app cannot run without `Android system commands` and `/system_ext`. Measured on the OPPO with
     * the accessibility service enabled and `rish` unavailable:
     *
     *     {"ok":false,"message":"cannot determine the default display, and no backend answered: needs either the
     *      accessibility service (...) or rish (...)"}
     *
     * The service already knows the answer — it is bound to a display and can enumerate windows — so asking it is
     * both cheaper and more accurate than parsing a help string.
     */
    private fun displays(): String {
        val windows = try {
            windows
        } catch (e: Throwable) {
            null
        }
        val seen = LinkedHashMap<Int, String>()
        // The default display first: a caller that only ever uses display 0 should not have to read a list to
        // learn that display 0 exists.
        seen[0] = "default"
        try {
            if (windows != null) {
                for (w in windows) {
                    seen.putIfAbsent(w.displayId, "observed")
                }
            }
        } catch (_: Throwable) {
        }
        val arr = JSONArray()
        for ((id, role) in seen) {
            arr.put(JSONObject().put("logical", id).put("role", role))
        }
        return ok()
            .put("displays", arr)
            .put("default", JSONObject().put("logical", 0))
            .put("source", "accessibility")
            .toString()
    }

    /** The active window's nodes, flattened. */
    /**
     * The hierarchy of [displayId], or a named refusal.
     *
     * **`rootInActiveWindow` does not honour a display.** Measured on the vivo with a 600x1000 virtual display
     * showing Settings: the answer came back with nodes bounded `[0,0,1080,2400]` — the **physical** screen's
     * geometry. The service *can* read the virtual display (its `capture` returned `width:600`, its `gesture`
     * completed on it), so the tree was the one operation reading the wrong screen and reporting it as the right
     * one.
     *
     * The fix is to select the window by `displayId` from [getWindows] before taking its root. `windows` requires
     * `flagRetrieveInteractiveWindows`, which `accessibility_service_config.xml` sets for exactly this reason.
     */
    private fun tree(opts: JSONObject): String {
        val displayId = opts.optInt("display", 0)
        var usedDisplay = displayId
        var root: AccessibilityNodeInfo? = null

        // **The default display uses `rootInActiveWindow`, and that is deliberate.**
        //
        // This used to take the first entry from `windows` whose `displayId` matched, for every display including
        // 0. On HarmonyOS 4.2 (HUAWEI NOP-AN00, API 31) that returned the **navigation bar**: `tree --display 0`
        // answered `count=1` with bounds `[0,2632,1344,2772]` on a 1344x2772 screen, while `uiautomator` from the
        // same device reported 73 nodes for the real activity. `getWindows()` is not ordered active-first — it has
        // the gesture-nav and system-ui windows ahead of the activity — so "first window on this display" is not
        // "the window the user is looking at".
        //
        // `rootInActiveWindow` is the platform's answer to exactly that question, and it was correct before this
        // loop was added. It is used first for display 0; the enumeration stays for a non-default display, where
        // `rootInActiveWindow` cannot help because it takes no display argument.
        if (displayId == 0) {
            root = rootInActiveWindow
        }

        // A non-default display has no active-window API, so the window must be found by enumeration. Windows are
        // ordered back-to-front here, so take the **last** readable one on that display rather than the first.
        if (root == null) {
            try {
                val all = windows
                if (all != null) {
                    for (w in all) {
                        if (w.displayId != displayId) continue
                        val r = w.root ?: continue
                        root = r
                        usedDisplay = w.displayId
                    }
                }
            } catch (_: Throwable) {
                // `windows` throws when the service has no interactive-window flag; the caller reports no-window.
            }
        }
        val actual = root
            ?: return err(
                "no-window",
                if (displayId == 0) "no active window; the service may not be able to retrieve window content"
                else "no window on display $displayId that the service can read (is anything running on it?)",
            ).put("display", displayId).toString()

        val nodes = JSONArray()
        try {
            collect(actual, nodes, 0)
        } finally {
            @Suppress("DEPRECATION")
            try { actual.recycle() } catch (_: Throwable) { }
        }
        // An empty tree is a failure, not an empty success: it means the service could not see anything, and a
        // caller that treated it as "the screen has no nodes" would draw the wrong conclusion.
        if (nodes.length() == 0) {
            return err("empty-tree", "display $usedDisplay returned a root with no nodes")
                .put("display", usedDisplay).toString()
        }
        return ok()
            .put("nodes", nodes)
            .put("count", nodes.length())
            .put("display", usedDisplay)
            .put("source", "accessibility")
            .toString()
    }

    private fun collect(node: AccessibilityNodeInfo, out: JSONArray, depth: Int) {
        if (depth > 40) return
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        out.put(
            JSONObject()
                .put("class", node.className?.toString() ?: "")
                .put("text", node.text?.toString() ?: "")
                .put("desc", node.contentDescription?.toString() ?: "")
                .put("id", node.viewIdResourceName ?: "")
                .put("editable", node.isEditable)
                .put("clickable", node.isClickable)
                .put("focused", node.isFocused)
                .put("bounds", JSONArray(listOf(bounds.left, bounds.top, bounds.right, bounds.bottom))),
        )
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                collect(child, out, depth + 1)
            } finally {
                @Suppress("DEPRECATION")
                try { child.recycle() } catch (_: Throwable) { }
            }
        }
    }

    /** `ACTION_SET_TEXT` on the focused editable node. */
    private fun setText(opts: JSONObject): String {
        val text = opts.optString("text", "")
        val root = rootInActiveWindow ?: return err("no-window", "no active window").toString()
        try {
            val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
                ?: return err("no-focus", "no field has input focus; tap the field first, then type").toString()
            if (!focused.isEditable) {
                return err("not-editable", "the focused node is not editable (class ${focused.className})").toString()
            }
            val args = android.os.Bundle()
            args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
            val done = focused.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            @Suppress("DEPRECATION")
            try { focused.recycle() } catch (_: Throwable) { }
            return ok().put("set", done).put("length", text.length).put("source", "accessibility").toString()
        } finally {
            @Suppress("DEPRECATION")
            try { root.recycle() } catch (_: Throwable) { }
        }
    }

    // ---------------------------------------------------------------- helpers

    private fun canCapture(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R

    /**
     * Whether an image is "almost entirely black".
     *
     * Sampled rather than exhaustive: a 1080x2376 frame is 2.5M pixels and this runs inside a screenshot callback,
     * where spending 50 ms to answer a yes/no question is the wrong trade. The threshold (98% of samples below
     * brightness 12) matches what the reference implementations landed on.
     */
    private fun isMostlyBlack(bitmap: Bitmap): Boolean {
        val stepX = maxOf(1, bitmap.width / 32)
        val stepY = maxOf(1, bitmap.height / 32)
        var dark = 0
        var total = 0
        var y = 0
        while (y < bitmap.height) {
            var x = 0
            while (x < bitmap.width) {
                val pixel = bitmap.getPixel(x, y)
                val r = (pixel shr 16) and 0xFF
                val g = (pixel shr 8) and 0xFF
                val b = pixel and 0xFF
                if (r + g + b < 36) dark++
                total++
                x += stepX
            }
            y += stepY
        }
        return total > 0 && dark.toDouble() / total >= 0.98
    }

    private fun ok(): JSONObject = JSONObject().put("ok", true)

    private fun err(reason: String, message: String): JSONObject =
        JSONObject().put("ok", false).put("reason", reason).put("message", message)

    private fun registerWithRouter() {
        try {
            BridgeRouter.instance().register(APP) { method, arg -> dispatch(method, arg) }
            Log.i(TAG, "registered on the bridge router as '$APP'")
        } catch (e: Throwable) {
            Log.e(TAG, "router registration failed", e)
        }
    }

    companion object {
        private const val TAG = "PolyquineA11y"

        /** The `app` name the router routes on. `screenops` sends this literal. */
        const val APP = "accessibility"

        /**
         * The running service, or null when it is not enabled.
         *
         * `@JvmStatic` is required, not decoration: `ScreenOps.js` reaches this through `HostRefs` and calls
         * `cls.isEnabled()` / `cls.instance` as **static** members on the `Class`. Without the annotation those
         * live on `PolyquineAccessibilityService$Companion`, and the script gets
         * `TypeError: 找不到函数 isEnabled` — the same class of failure as the wrong-class-name bug this
         * replaced, which is why it is worth stating.
         */
        @JvmStatic
        @Volatile
        var instance: PolyquineAccessibilityService? = null
            private set

        /** Whether the user has enabled this service in Settings — the one thing that cannot be done in code. */
        @JvmStatic
        fun isEnabled(): Boolean = instance != null
    }
}
