package io.github.wangmuy.polyquine

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.accessibilityservice.GestureDescription
import android.graphics.Bitmap
import android.graphics.Path
import android.os.Build
import android.util.Log
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/**
 * The **unprivileged** path for [ScreenOps]: read the tree, capture, inject gestures.
 *
 * ## Why it exists at all
 *
 * The privileged path (shell commands through Shizuku) is faster and reaches any display, but needs
 * Shizuku running and granted. This path needs only the user enabling the service in Settings, which
 * makes it the fallback that works when everything else does not — the case it exists for.
 *
 * ## What it cannot do, stated up front
 *
 * It reaches **only the physical display**. `AccessibilityService` has no way to select a display for
 * window content, and `uiautomator dump` has no `-d`, so reading a *virtual* display's tree from here
 * is impossible rather than merely unimplemented. A request for a non-physical display must fail with
 * that reason, not silently act on the physical one.
 *
 * ## Why this class is thin
 *
 * It holds no policy: which display, which retry, what counts as success all live in
 * `ScreenOps.js`. This class exposes what the platform gives and nothing more, so the JS side can be
 * the single place a capability is described.
 */
class ScreenOpsAccessibilityService : AccessibilityService() {

    companion object {
        private const val TAG = "ScreenOpsA11y"

        /**
         * The live instance, or null.
         *
         * A service instance is created by the system, so a script cannot construct one to test
         * with. Publishing it here is what lets [ScreenOpsJsTest] assert on the *routing* logic even
         * when the service cannot be enabled — the routing is the part this change adds.
         */
        @Volatile
        @JvmStatic
        var instance: ScreenOpsAccessibilityService? = null
            private set

        @JvmStatic
        fun isEnabled(): Boolean = instance != null
    }

    override fun onServiceConnected() {
        // Re-apply the flags that matter, in case the system kept an older configuration for this
        // component (it caches `AccessibilityServiceInfo` per bound service). Mika does exactly this
        // and says why: "配置文件里已声明, 这里再按运行时补一次, 防止系统沿用旧的服务配置".
        //
        // `FLAG_INCLUDE_NOT_IMPORTANT_VIEWS` is the one that changes results in practice: many apps
        // mark the views that display a result as not important for accessibility, and without it the
        // tree is present but empty where the text should be.
        serviceInfo?.let { info ->
            var changed = false
            if (info.flags and AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS == 0) {
                info.flags = info.flags or AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
                changed = true
            }
            if (changed) {
                serviceInfo = info
                Log.i(TAG, "onServiceConnected: added FLAG_INCLUDE_NOT_IMPORTANT_VIEWS")
            }
        }
        instance = this
        // `canPerformGestures()` and `canTakeScreenshot()` are **not** public on AccessibilityServiceInfo
        // (they are @hide), so only the two public getters can be read back here. The other two are
        // declared in the XML and observable through behaviour: a gesture either dispatches or not.
        Log.i(TAG, "connected: canRetrieveWindowContent=${
            serviceInfo?.let { it.getCanRetrieveWindowContent() } ?: false
        } eventTypes=0x${Integer.toHexString(serviceInfo?.eventTypes ?: 0)} " +
                "flags=0x${Integer.toHexString(serviceInfo?.flags ?: 0)}")
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        // Deliberately silent. Reading the tree on every event would be a battery cost with no
        // benefit: a caller asks for the tree when it wants it, and this service is not the caller.
    }

    override fun onInterrupt() {}

    override fun onDestroy() {
        instance = null
        super.onDestroy()
    }

    /**
     * The window list for one display, or empty when it has none.
     *
     * `windowsOnAllDisplays` is an **`AccessibilityService` member** (API 30+), not a `UiAutomation`
     * one. That distinction is the whole reason this works: measured, `UiAutomation` obtained through
     * `UiAutomationConnection` reports **zero windows on every display** — including the physical one,
     * where windows certainly exist — while the same device's `uiautomator` (also running as uid 0)
     * reads the physical display fine. An `AccessibilityService` bound by the system, by contrast,
     * sees every display's windows, which is what the reference implementation (Mika) relies on:
     *
     *     fun windowsOn(displayId: Int) = instance?.windowsOnAllDisplays?.get(displayId).orEmpty()
     */
    fun windowsOn(displayId: Int): List<android.view.accessibility.AccessibilityWindowInfo> {
        if (Build.VERSION.SDK_INT < 30) return emptyList()
        return try {
            windowsOnAllDisplays?.get(displayId) ?: emptyList()
        } catch (t: Throwable) {
            Log.w(TAG, "windowsOnAllDisplays[$displayId] failed", t)
            emptyList()
        }
    }

    /** True when this display has at least one window — the honest "is anything on it" test. */
    fun hasWindowOn(displayId: Int): Boolean = windowsOn(displayId).isNotEmpty()

    /**
     * The hierarchy of a **specific** display, serialized like `uiautomator` does.
     *
     * This is the operation nothing else in the project can do: `uiautomator dump` has no `-d`, and
     * `UiAutomation` cannot see a display's windows. An `AccessibilityService` can, through
     * `windowsOnAllDisplays` and `getRootInActiveWindowInDisplay(displayId)`.
     *
     * Returns null when the display has no window, and the caller must distinguish that from "the
     * reader is unavailable" — an empty hierarchy and an unreadable one must not look the same.
     */
    fun dumpTreeOn(displayId: Int): String? {
        if (Build.VERSION.SDK_INT < 30) return null

        // `getRootInActiveWindowInDisplay(int)` exists on the class (reflection confirms it) but is
        // **@hide**, so it cannot be called directly. `windowsOnAllDisplays` is public and already
        // keyed by display, so the same answer comes from the window list — which is what the
        // reference implementation does:
        //
        //     fun windowsOn(displayId) = instance?.windowsOnAllDisplays?.get(displayId).orEmpty()
        //
        // Each window carries `getDisplayId()`, so filtering here also guards against a platform
        // build that returns windows it should not.
        val root = windowsOn(displayId)
            .firstOrNull { w ->
                try { w.displayId == displayId } catch (t: Throwable) { true }
            }
            ?.let { w ->
                try { w.root } catch (t: Throwable) {
                    Log.w(TAG, "window.root for display $displayId failed", t)
                    null
                }
            }
            ?: return null

        val sb = StringBuilder()
        sb.append("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>\n")
        sb.append("<hierarchy rotation=\"0\">\n")
        try {
            walk(root, sb, 1)
        } finally {
            @Suppress("DEPRECATION")
            try { root.recycle() } catch (t: Throwable) { /* already recycled */ }
        }
        sb.append("</hierarchy>\n")
        return sb.toString()
    }

    // ------------------------------------------------------------------ operations

    /**
     * The physical display's view hierarchy, as the platform's XML-ish text form.
     *
     * `AccessibilityNodeInfo` has no serializer, so this walks the tree and emits the same shape
     * `uiautomator` uses — that way a caller sees one format regardless of which path served it,
     * and does not have to parse two dialects.
     */
    fun dumpTree(): String? {
        val root = rootInActiveWindow ?: return null
        val sb = StringBuilder()
        sb.append("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>\n")
        sb.append("<hierarchy rotation=\"0\">\n")
        try {
            walk(root, sb, 0)
        } finally {
            // `recycle()` is deprecated on newer APIs and a no-op there, but on 26..32 it is the
            // documented way to release the native handle.
            @Suppress("DEPRECATION")
            try { root.recycle() } catch (t: Throwable) { /* already recycled */ }
        }
        sb.append("</hierarchy>\n")
        return sb.toString()
    }

    /**
     * Depth-capped on purpose.
     *
     * A pathological tree (a deep list inside a deep list) would otherwise recurse until the stack
     * runs out, and a stack overflow inside a callback takes the process down.
     */
    private fun walk(node: AccessibilityNodeInfo, sb: StringBuilder, depth: Int) {
        if (depth > 80) return
        val bounds = android.graphics.Rect()
        node.getBoundsInScreen(bounds)
        sb.append("  ".repeat(depth + 1)).append("<node")
        sb.append(" class=\"").append(esc(node.className?.toString())).append('"')
        val text = node.text?.toString()
        if (!text.isNullOrEmpty()) sb.append(" text=\"").append(esc(text)).append('"')
        val desc = node.contentDescription?.toString()
        if (!desc.isNullOrEmpty()) sb.append(" content-desc=\"").append(esc(desc)).append('"')
        sb.append(" clickable=\"").append(node.isClickable).append('"')
        sb.append(" scrollable=\"").append(node.isScrollable).append('"')
        sb.append(" enabled=\"").append(node.isEnabled).append('"')
        sb.append(" bounds=\"[").append(bounds.left).append(',').append(bounds.top)
            .append("][").append(bounds.right).append(',').append(bounds.bottom).append("]\"")
        val kids = node.childCount
        if (kids == 0) {
            sb.append(" />\n")
            return
        }
        sb.append(">\n")
        for (i in 0 until kids) {
            val child = node.getChild(i) ?: continue
            try {
                walk(child, sb, depth + 1)
            } finally {
                @Suppress("DEPRECATION")
                try { child.recycle() } catch (t: Throwable) { /* already recycled */ }
            }
        }
        sb.append("  ".repeat(depth + 1)).append("</node>\n")
    }

    private fun esc(s: String?): String = (s ?: "")
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")

    /**
     * Tap at a point, through a gesture rather than a node action.
     *
     * A node action needs the node, and the caller has a coordinate; looking a node up from a
     * coordinate would be a guess about which node the caller meant.
     */
    fun tap(x: Float, y: Float): Boolean = dispatchGesture(
        GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(Path().apply { moveTo(x, y) }, 0, 60))
            .build(),
        null,
        null,
    )

    /** Swipe from one point to another over [durationMs]. */
    fun swipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long): Boolean =
        dispatchGesture(
            GestureDescription.Builder()
                .addStroke(
                    GestureDescription.StrokeDescription(
                        Path().apply { moveTo(x1, y1); lineTo(x2, y2) }, 0, durationMs,
                    ),
                )
                .build(),
            null,
            null,
        )

    /**
     * Inject an arbitrary multi-point gesture.
     *
     * `paths` is a list of strokes, each a list of points plus a duration — the shape the JS side
     * documents. This is the operation the privileged path **cannot** do at all: `input` has no
     * multi-touch command, so a caller that needs one has to come through here.
     */
    fun gesture(
        strokes: List<Pair<List<Pair<Float, Float>>, Long>>,
    ): Boolean {
        if (strokes.isEmpty()) return false
        val builder = GestureDescription.Builder()
        for ((points, duration) in strokes) {
            if (points.isEmpty()) continue
            val path = Path()
            path.moveTo(points[0].first, points[0].second)
            for (i in 1 until points.size) path.lineTo(points[i].first, points[i].second)
            builder.addStroke(GestureDescription.StrokeDescription(path, 0, duration))
        }
        return dispatchGesture(builder.build(), null, null)
    }
}
