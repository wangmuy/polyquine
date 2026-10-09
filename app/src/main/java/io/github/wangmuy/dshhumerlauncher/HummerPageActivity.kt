package io.github.wangmuy.dshhumerlauncher

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.text.TextUtils
import android.util.Log
import android.widget.Toast
import com.didi.hummer.HummerActivity
import com.didi.hummer.adapter.navigator.NavPage
import com.didi.hummer.adapter.navigator.impl.DefaultNavigatorAdapter
import com.didi.hummer.context.HummerContext
import com.didi.hummer.core.engine.JSValue
import java.io.File

/**
 * A single Activity that renders a Hummer page. The page to render is always
 * described by a [NavPage], whose `url` drives how it is loaded:
 *
 * - `home/index.js` (assets-relative) -> `renderWithAssets`
 * - `/data/.../xxx.js` (absolute local file) -> `renderWithFile`
 *
 * There is no mode flag: the launcher opens the home page via a fallback when
 * the Intent carries no NavPage, while [launchApp] and Hummer's built-in
 * `Navigator` both pass an explicit NavPage through
 * [DefaultNavigatorAdapter.EXTRA_PAGE_MODEL].
 *
 * Native bridges are configured per app root via [appBridges]: a map from the
 * app root path to the set of app-specific bridge registrations. The generic
 * bridges ([registerGenericBridges]) are registered for every page.
 */
class HummerPageActivity : HummerActivity() {

    companion object {
        private const val TAG = "HummerPageActivityTAG"

        /** App root name of the home app (also the directory under files/hummerapps). */
        private const val HOME_APP = "home"

        /** Home entry path under assets/, used only as a fallback when the extracted home app is missing. */
        private const val HOME_ASSET_ENTRY = "home/index.js"

        /** Marker used to extract an app name from a files/ path. */
        private const val APPS_MARKER = "/hummerapps/"

        /** Intent extra carrying a launch action (used by app shortcuts). */
        const val EXTRA_ACTION = "extra_action"

        /** Action that auto-starts DeepSeek Harness, like tapping the "Start DSH" button. */
        const val ACTION_START_DSH = "startDsh"

        /** SAF request codes. */
        private const val REQ_SAF_EXPORT = 1001
        private const val REQ_SAF_IMPORT = 1002
    }

    /** Hummer context of the current page, used to push DSH completion to JS. */
    private var mHummerContext: HummerContext? = null

    /** True once the home app has already fallen back to its assets copy (guards against a fallback loop). */
    private var mHomeFellBackToAssets = false

    /** Set when launched via the "Start DSH" shortcut; triggers startDsh() once the home page renders. */
    private var mPendingStartDsh = false

    private var mRhinoPageComponent: RhinoHummerPageComponent? = null

    /**
     * App-specific bridge registrations, keyed by app root path. Each entry
     * registers only the bridges that are meaningful for that app; the generic
     * bridges are applied to every page separately.
     */
    private val appBridges: Map<String, (HummerContext) -> Unit> = emptyMap()

    /**
     * Resolve the app root name from a loaded page URL. Every app (home and
     * others) is loaded from `files/hummerapps/<name>/...`, so this simply
     * extracts the app name from that path.
     */
    private fun appRoot(url: String?): String {
        if (url == null) return ""
        val idx = url.indexOf(APPS_MARKER)
        if (idx >= 0) {
            val rest = url.substring(idx + APPS_MARKER.length)
            val slash = rest.indexOf('/')
            return if (slash >= 0) rest.substring(0, slash) else rest
        }
        // Assets fallback (home/index.js) resolves to the home app.
        if (url == HOME_ASSET_ENTRY) return HOME_APP
        return ""
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // App shortcut "Start DSH" carries extra_action=startDsh; auto-start
        // DeepSeek Harness once the home page has rendered.
        if (intent?.getStringExtra(EXTRA_ACTION) == ACTION_START_DSH) {
            mPendingStartDsh = true
        }
    }

    /**
     * Returns the NavPage to render:
     * - the NavPage passed via PAGE_MODEL (from launchApp or the Navigator),
     * - or the home app when no NavPage is present (plain launcher start).
     */
    override fun getPageInfo(): NavPage? {
        val appName = intent?.getStringExtra("extra_app_name")
        if (!appName.isNullOrEmpty()) {
            val index = File(HummerAppLoader.getAppDir(this, appName), "index.js")
            if (index.isFile) return NavPage(index.absolutePath)
        }
        val navPage = super.getPageInfo() // reads PAGE_MODEL
        if (navPage != null && !TextUtils.isEmpty(navPage.url)) {
            return navPage
        }
        return homePage()
    }

    /**
     * Builds the home app's NavPage. Prefers the extracted
     * `files/hummerapps/home/index.js`; falls back to the bundled
     * `assets/home/index.js` when extraction failed or the file is missing.
     */
    private fun homePage(): NavPage {
        val extracted = File(HummerAppLoader.getAppDir(this, HOME_APP), "index.js")
        return if (extracted.isFile) {
            NavPage(extracted.absolutePath) // renderWithFile
        } else {
            Log.w(TAG, "Extracted home app missing, falling back to assets/$HOME_ASSET_ENTRY")
            NavPage(HOME_ASSET_ENTRY) // renderWithAssets
        }
    }

    /**
     * Register Native bridges. This runs after the Hummer context is created
     * (HummerActivity.initHummer) and before rendering.
     */
    override fun initHummerRegister(context: HummerContext) {
        super.initHummerRegister(context)

        // Keep the context so DSH completion can be pushed to the JS side.
        mHummerContext = context

        // Bridges available to every page.
        registerGenericBridges(context)

        Log.i(TAG, "initHummerRegister: generic bridges registered, pageUrl=${page?.url}")
        val root = appRoot(page?.url)
        Log.i(TAG, "initHummerRegister: appRoot=$root")
        if (root.isNotEmpty()) {
            mRhinoPageComponent?.close()
            Log.i(TAG, "initHummerRegister: loading Rhino page bridge for $root")
            mRhinoPageComponent = RhinoHummerPageComponent(this, root).also {
                it.load()
                it.put("hummerContext", context)
                it.put("pageActivity", this)
                Log.i(TAG, "initHummerRegister: registering Rhino functions for $root")
                it.register(context)
                Log.i(TAG, "initHummerRegister: Rhino functions registered for $root, loaded=${it.isLoaded}")
            }
        }
        // App-specific Native functions are provided by the app-local Rhino page.js.
    }

    /** Generic bridges retained only for compatibility with legacy pages. */
    private fun registerGenericBridges(context: HummerContext) {
        /* Legacy app-specific registrations are intentionally bypassed. */
        return
    }


    private fun notifyProgressDone(slotName: String, isSuccess: Boolean, message: String) {
        runOnUiThread {
            try {
                mHummerContext?.getJsContext()?.callFunction("onProgressDone", slotName, isSuccess, message)
            } catch (e: Exception) {
                Log.w(TAG, "notifyProgressDone failed: ${e.message}")
            }
        }
    }

    /**
     * Push a start event to the JS side (the global `onProgressStart` function)
     * for the given slot, so the loading overlay shows even when the operation
     * is started from native (e.g. an app shortcut) rather than a JS button tap.
     */
    private fun notifyProgressStart(slotName: String, message: String) {
        runOnUiThread {
            try {
                mHummerContext?.getJsContext()?.callFunction("onProgressStart", slotName, message)
            } catch (e: Exception) {
                Log.w(TAG, "notifyProgressStart failed: ${e.message}")
            }
        }
    }

    /**
     * Stream a log line to the JS side (the global `onProgressLog` function) so
     * the loading panel can show live output (e.g. DSH sandbox logs).
     */
    private fun notifyProgressLog(slotName: String, line: String) {
        runOnUiThread {
            try {
                mHummerContext?.getJsContext()?.callFunction("onProgressLog", slotName, line)
            } catch (e: Exception) {
                Log.w(TAG, "notifyProgressLog failed: ${e.message}")
            }
        }
    }

    override fun onPageRenderSucceed(hmContext: HummerContext, jsPage: JSValue) {
        Log.d(TAG, "onPageRenderSucceed, url=${page?.url}")

        // Launched via the "Start DSH" shortcut: auto-start DeepSeek Harness
        // once the home page is ready (equivalent to tapping "Start DSH").
        if (mPendingStartDsh) {
            mPendingStartDsh = false
            val intent = Intent(this, ScriptedActivity::class.java)
            intent.putExtra(ScriptedActivity.EXTRA_SCRIPT, "DshWebViewActivity")
            intent.putExtra(ScriptedActivity.EXTRA_URL, "http://127.0.0.1:3080")
            startActivity(intent)
        }
    }

    override fun onPageRenderFailed(e: Exception) {
        Log.e(TAG, "onPageRenderFailed, url=${page?.url}", e)

        // The home app was edited (its files/ copy is broken): fall back to the
        // read-only, known-good copy bundled under assets/, once.
        if (appRoot(page?.url) == HOME_APP && isFromFiles(page?.url) && !mHomeFellBackToAssets) {
            mHomeFellBackToAssets = true
            Log.w(TAG, "Home app failed from files, falling back to assets/$HOME_ASSET_ENTRY")
            Toast.makeText(this, "Home app is broken, falling back to bundled copy", Toast.LENGTH_LONG).show()
            hmRender.renderWithAssets(HOME_ASSET_ENTRY)
            return
        }

        // The home app is the root: do not finish it on failure (even if both
        // copies failed). Other apps can finish to return to the home app.
        if (appRoot(page?.url) != HOME_APP) {
            Toast.makeText(this, "Failed to load page: ${page?.url}", Toast.LENGTH_SHORT).show()
            finish()
        }
    }

    /** Whether a page URL points at a files/ copy (absolute path) rather than assets. */
    private fun isFromFiles(url: String?): Boolean = url != null && url.startsWith("/")
}
