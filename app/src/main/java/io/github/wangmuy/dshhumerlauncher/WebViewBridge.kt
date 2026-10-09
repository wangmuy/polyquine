package io.github.wangmuy.dshhumerlauncher

import android.app.Activity
import android.util.Log
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import org.mozilla.javascript.Context as RhinoContext
import org.mozilla.javascript.Function
import org.mozilla.javascript.Scriptable
import org.mozilla.javascript.ScriptableObject
import java.io.File

/**
 * Host-side bridge that lets a scripted component use [WebView] despite Rhino's
 * interpreted mode lacking `JavaAdapter` (so a script cannot `implements
 * WebViewClient` directly). It:
 *
 *   - builds a configured [WebView];
 *   - installs a Kotlin [WebViewClient]/[WebChromeClient] whose callbacks are
 *     forwarded to the script's own JS functions (an object passed to
 *     [setClient]);
 *   - evaluates JS/CSS into the page ([injectJs]);
 *   - reads the mobile-UI fix assets, preferring the staged copies under
 *     `files/dsh/mobileuifix/` and falling back to the bundled assets.
 */
class WebViewBridge(
    private val cx: RhinoContext,
    private val scope: Scriptable,
    private val activity: Activity,
) {

    companion object {
        private const val TAG = "WebViewBridge"
        private val MOBILE_UI_ASSETS = listOf("mobile.css", "inject.js", "early-polyfill.js")
    }

    /** Build a [WebView] configured for the dsh web UI. */
    fun newWebView(): WebView {
        val wv = WebView(activity)
        val settings = wv.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.setSupportZoom(true)
        settings.builtInZoomControls = true
        settings.displayZoomControls = false
        return wv
    }

    /**
     * Install Kotlin-implemented [WebViewClient]/[WebChromeClient] whose
     * callbacks forward to the matching JS functions in [callbacks]:
     * `onPageStarted(view, url)`, `onPageFinished(view, url)`,
     * `shouldOverrideUrlLoading(view, url) -> Boolean`,
     * `onProgressChanged(view, progress)`, `onReceivedTitle(view, title)`.
     */
    fun setClient(wv: WebView, callbacks: Scriptable) {
        wv.webViewClient = object : WebViewClient() {
            @Suppress("DEPRECATION")
            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean {
                val handled = callJs(callbacks, "shouldOverrideUrlLoading", view, url)
                return handled == true
            }

            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                callJs(callbacks, "onPageStarted", view, url)
            }

            override fun onPageFinished(view: WebView, url: String) {
                callJs(callbacks, "onPageFinished", view, url)
            }
        }
        wv.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                callJs(callbacks, "onProgressChanged", view, newProgress)
            }

            override fun onReceivedTitle(view: WebView, title: String) {
                callJs(callbacks, "onReceivedTitle", view, title)
            }
        }
    }

    /** Evaluate a JS snippet in the web page. */
    fun injectJs(wv: WebView, js: String) {
        wv.evaluateJavascript(js, null)
    }

    /** Read a mobile-UI fix file (staged copy first, then bundled asset). */
    fun readMobileUiFile(name: String): String? {
        val staged = File(stagedMobileUiDir(), name)
        if (staged.isFile) {
            return try {
                staged.readText(Charsets.UTF_8)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to read staged mobile UI file '$name': ${e.message}")
                null
            }
        }
        return try {
            activity.assets.open(name).use { it.readBytes().toString(Charsets.UTF_8) }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to read mobile UI asset '$name': ${e.message}")
            null
        }
    }

    /** Stage the mobile-UI fix assets into files/dsh/mobileuifix (idempotent). */
    fun ensureMobileUiStaged() {
        val dir = stagedMobileUiDir()
        if (!dir.exists() && !dir.mkdirs()) {
            Log.e(TAG, "Cannot create mobile UI dir: $dir")
            return
        }
        val marker = File(dir, ".staged")
        val allPresent = MOBILE_UI_ASSETS.all { File(dir, it).isFile }
        if (marker.isFile && allPresent) return
        for (name in MOBILE_UI_ASSETS) {
            try {
                activity.assets.open(name).use { input ->
                    java.io.FileOutputStream(File(dir, name)).use { out ->
                        input.copyTo(out)
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "Failed to copy mobile UI asset '$name': ${e.message}")
            }
        }
        try {
            marker.writeText("staged\n")
        } catch (e: Exception) {
            Log.w(TAG, "Failed to write mobile UI marker: ${e.message}")
        }
    }

    private fun stagedMobileUiDir(): File =
        File(File(activity.filesDir, "dsh"), "mobileuifix")

    private fun callJs(obj: Scriptable, name: String, vararg args: Any?): Any? {
        return try {
            val context = RhinoContext.enter()
            try {
                val fn = ScriptableObject.getProperty(obj, name)
                if (fn !is Function) return null
                val wrapped = args.map { RhinoContext.javaToJS(it, scope) }.toTypedArray()
                fn.call(context, scope, obj, wrapped)
            } finally {
                RhinoContext.exit()
            }
        } catch (e: Exception) {
            Log.e(TAG, "script callback $name failed", e)
            null
        }
    }
}
