package io.github.wangmuy.polyquine

import android.content.Intent
import android.os.Bundle
import android.util.Log
import android.widget.Toast
import com.didi.hummer.HummerActivity
import com.didi.hummer.adapter.navigator.NavPage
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
 * [com.didi.hummer.adapter.navigator.impl.DefaultNavigatorAdapter.EXTRA_PAGE_MODEL].
 *
 * Native bridges are **not** configured here. Each app's `page.js` declares
 * `native_*` functions and [RhinoHummerPageComponent] registers them as
 * `Native.*`, so adding a bridge is a script-side change with no Kotlin edit.
 */
class HummerPageActivity : HummerActivity() {

    companion object {
        private const val TAG = "HummerPageActivityTAG"

        /** App root name of the home app (also the directory under files/polyapps). */
        private const val HOME_APP = "home"

        /** Home entry path under assets/, used only as a fallback when the extracted home app is missing. */
        private const val HOME_ASSET_ENTRY = "home/index.js"

        /** Marker used to extract an app name from a files/ path. */
        private const val APPS_MARKER = "/polyapps/"

        /** Intent extra carrying a launch action (used by app shortcuts). */
        const val EXTRA_ACTION = "extra_action"

        /**
         * Action asking the page to start its primary target. The page supplies
         * the meaning via its `onLaunchAction` hook, so this Activity needs no
         * knowledge of which script or URL that involves.
         */
        const val ACTION_START = "start"
    }

    /** True once the home app has already fallen back to its assets copy (guards against a fallback loop). */
    private var mHomeFellBackToAssets = false

    /** Set when launched via the "Start DSH" shortcut; triggers startDsh() once the home page renders. */
    private var mPendingAction = false

    private var mRhinoPageComponent: RhinoHummerPageComponent? = null

    /**
     * Resolve the app root name from a loaded page URL. Every app (home and
     * others) is loaded from `files/polyapps/<name>/...`, so this simply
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

        // An app shortcut carries extra_action=<action>; the page decides what it means.
        // once the home page has rendered.
        if (intent?.getStringExtra(EXTRA_ACTION) == ACTION_START) {
            mPendingAction = true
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
        if (navPage != null && !navPage.url.isNullOrEmpty()) {
            return navPage
        }
        return homePage()
    }

    /**
     * Builds the home app's NavPage. Prefers the extracted
     * `files/polyapps/home/index.js`; falls back to the bundled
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

        Log.i(TAG, "initHummerRegister: pageUrl=${page?.url}")
        val root = appRoot(page?.url)
        if (root.isEmpty()) {
            Log.i(TAG, "initHummerRegister: no app root resolved; no page bridges")
            return
        }
        mRhinoPageComponent?.close()
        mRhinoPageComponent = RhinoHummerPageComponent(this, root).also {
            it.load()
            it.register(context)
            Log.i(TAG, "initHummerRegister: app=$root loaded=${it.isLoaded}")
        }
    }

    override fun onPageRenderSucceed(hmContext: HummerContext, jsPage: JSValue) {
        Log.d(TAG, "onPageRenderSucceed, url=${page?.url}")
        if (!mPendingAction) return

        // A launcher shortcut asked to start an app directly. The target is read
        // from the *page's* `native_launchAction` hook when it defines one, so
        // this Activity carries no app-specific knowledge: the app decides what
        // "start" means (for dsh: open DshWebViewActivity at the sandbox URL).
        mPendingAction = false
        val component = mRhinoPageComponent
        val handled = component?.invokePageFunction("onLaunchAction") == true
        if (!handled) {
            Log.w(TAG, "launch action requested but the page defines no onLaunchAction")
        }
    }

    /**
     * Tell the page it is visible again, so it can refresh anything it cached at render time.
     *
     * **Why this exists**: the home page renders once, in `onCreate`, and its app grid is built from
     * `Native.getSubApps()` — a live directory scan. The scan itself is not stale (`listApps` calls
     * `root.listFiles()` every time), but nothing asked it again, so an app directory created or
     * deleted while the launcher was alive stayed invisible until the Activity was destroyed.
     * Measured: created `/root/polyapps/resumetest`, returned from a child app with BACK — the pid was
     * unchanged and the grid still showed 14 apps; after `force-stop` + relaunch it showed 15.
     *
     * **What this is not**: it does not re-run the page script. Re-rendering would reset the grid's
     * scroll position and wipe the live loading panels (`onProgressStart`/`appendLog` state lives in
     * the page), and those are exactly the things a user notices on returning from a child app. The
     * page decides what "visible again" means; `home` rebuilds only the grid.
     *
     * Called on **every** resume, including the first one right after `onCreate` — the page is then
     * not yet rendered, `invokePageFunction` returns false, and nothing happens. That is cheaper and
     * simpler than tracking whether this is the first resume.
     */
    override fun onResume() {
        super.onResume()
        val component = mRhinoPageComponent ?: return
        // A page that does not define the hook is normal (only `home` does), so this is debug, not warn.
        if (component.invokePageFunction("onHomeResumed")) {
            Log.d(TAG, "onHomeResumed delivered")
        }
    }

    /**
     * Forward `startActivityForResult` results to the page's `onActivityResult`.
     *
     * **This override was missing**, and its absence made the whole SAF path silently
     * useless: a page could call `startActivityForResult` and the picker appeared, but the
     * result was never delivered, so `finishExport`/`finishImport` never ran. Measured
     * before the fix: exporting `note.txt` created a **0-byte** document in Downloads —
     * SAF had created the file, and the bytes were never written.
     *
     * [RhinoHummerPageComponent.onActivityResult] already existed for this; nothing called
     * it, so it was dead code.
     */
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        // Logged unconditionally: the whole point is that this override used to be absent, so
        // "did the result even arrive?" has to be answerable from logcat alone.
        Log.i(TAG, "onActivityResult req=$requestCode result=$resultCode hasData=${data != null}")
        super.onActivityResult(requestCode, resultCode, data)
        val handled = mRhinoPageComponent?.onActivityResult(requestCode, resultCode, data) == true
        if (!handled) {
            Log.w(TAG, "onActivityResult req=$requestCode but the page has no handler")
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
