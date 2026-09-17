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

    /** Long-lived DeepSeek Harness launcher (proot + Linux + dsh). */
    private var mDshRuntime: DshRuntime? = null

    /** Hummer context of the current page, used to push DSH completion to JS. */
    private var mHummerContext: HummerContext? = null

    /** True once the home app has already fallen back to its assets copy (guards against a fallback loop). */
    private var mHomeFellBackToAssets = false

    /** Set when launched via the "Start DSH" shortcut; triggers startDsh() once the home page renders. */
    private var mPendingStartDsh = false

    /** Relative path (to filesDir) of the file being exported via SAF. */
    private var mPendingExportPath: String? = null

    /** Content of a SAF-picked file awaiting an import destination directory. */
    private var mPendingImportBytes: ByteArray? = null

    /** Original name of a SAF-picked file awaiting import. */
    private var mPendingImportName: String? = null

    /**
     * App-specific bridge registrations, keyed by app root path. Each entry
     * registers only the bridges that are meaningful for that app; the generic
     * bridges are applied to every page separately.
     */
    private val appBridges: Map<String, (HummerContext) -> Unit> = mapOf(
        "home" to ::registerHomeBridges,
        "filemanager" to ::registerFileManagerBridges,
    )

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

        // App-specific bridges, looked up by the current page's app root.
        val root = appRoot(page?.url)
        appBridges[root]?.invoke(context)
    }

    /** Generic bridges available to every page. */
    private fun registerGenericBridges(context: HummerContext) {
        // Native.openWeb(url) -> opens the given URL in a native WebView page.
        context.registerJSFunction("Native.openWeb") { params ->
            if (params != null && params.isNotEmpty() && params[0] != null) {
                openWeb(params[0].toString())
            }
            null
        }

        // Native.listFiles(relDir) -> [{name, path, isDir}, ...] or null on failure.
        context.registerJSFunction("Native.listFiles") { params ->
            if (params != null && params.isNotEmpty() && params[0] != null) {
                FileBridge.listFiles(this, params[0].toString())
            } else {
                FileBridge.listFiles(this, "")
            }
        }

        // Native.readFile(relPath) -> file content string or null on failure.
        context.registerJSFunction("Native.readFile") { params ->
            if (params != null && params.isNotEmpty() && params[0] != null) {
                FileBridge.readFile(this, params[0].toString())
            } else {
                null
            }
        }

        // Native.writeFile(relPath, content) -> true on success.
        context.registerJSFunction("Native.writeFile") { params ->
            if (params != null && params.size >= 2 && params[0] != null && params[1] != null) {
                FileBridge.writeFile(this, params[0].toString(), params[1].toString())
            } else {
                false
            }
        }
    }

    /** Home app's app-specific bridges. */
    private fun registerHomeBridges(context: HummerContext) {
        // Native.getSubApps() -> returns the list of app directory names (a JS array).
        context.registerJSFunction("Native.getSubApps") {
            HummerAppLoader.listApps(this)
        }

        // Native.loadSubApp("filemanager") -> opens the given app in a new activity instance.
        context.registerJSFunction("Native.loadSubApp") { params ->
            if (params != null && params.isNotEmpty() && params[0] != null) {
                launchApp(params[0].toString())
            }
            null
        }

        // Native.startDsh() -> boots DeepSeek Harness inside proot+Linux, then opens
        // its web UI at http://127.0.0.1:3080 once the server is listening.
        context.registerJSFunction("Native.startDsh") {
            startDsh()
            null
        }

        // Native.isDshRunning() -> whether the dsh launcher shell is currently alive.
        context.registerJSFunction("Native.isDshRunning") {
            mDshRuntime?.isRunning() == true
        }

        // Native.extractDsh() -> stages the proot + rootfs sandbox without booting
        // dsh, so the user can pre-extract the large assets ahead of time.
        context.registerJSFunction("Native.extractDsh") {
            extractDsh()
            null
        }
    }

    /** File manager app's app-specific bridges. */
    private fun registerFileManagerBridges(context: HummerContext) {
        // Native.isTextFile(relPath) -> whether the file is editable text (content sniffing).
        context.registerJSFunction("Native.isTextFile") { params ->
            if (params != null && params.isNotEmpty() && params[0] != null) {
                isTextFile(this, params[0].toString())
            } else {
                false
            }
        }

        // Native.exportFile(relPath) -> SAF save dialog, then write the file to the chosen Uri.
        context.registerJSFunction("Native.exportFile") { params ->
            if (params != null && params.isNotEmpty() && params[0] != null) {
                startExport(params[0].toString())
            }
            null
        }

        // Native.importFile() -> SAF open dialog; the picked file's content is
        // staged, then the JS side picks a destination directory.
        context.registerJSFunction("Native.importFile") {
            startImport()
            null
        }

        // Native.importFileTo(dirRelPath) -> write the staged import into a directory.
        context.registerJSFunction("Native.importFileTo") { params ->
            if (params != null && params.isNotEmpty() && params[0] != null) {
                importTo(params[0].toString())
            }
            null
        }
    }

    /**
     * Content sniffing: is the file editable text (as opposed to binary)?
     * Reads the first 512 bytes and treats it as binary if a NUL byte is
     * present. An empty file is considered text (editable).
     */
    private fun isTextFile(context: Context, relPath: String): Boolean {
        val file = FileBridge.resolveFile(context, relPath) ?: return false
        if (!file.isFile) return false
        return try {
            val buffer = ByteArray(512)
            val n = file.inputStream().use { it.read(buffer) }
            if (n <= 0) return true // empty file -> editable
            !buffer.copyOf(n).any { it.toInt() == 0 } // NUL byte -> binary
        } catch (e: Exception) {
            Log.w(TAG, "isTextFile failed: ${e.message}")
            false
        }
    }

    private fun startExport(relPath: String) {
        val file = FileBridge.resolveFile(this, relPath)
        if (file == null || !file.isFile) {
            Toast.makeText(this, "File not found: $relPath", Toast.LENGTH_SHORT).show()
            return
        }
        mPendingExportPath = relPath
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "text/plain"
            putExtra(Intent.EXTRA_TITLE, file.name)
        }
        try {
            startActivityForResult(intent, REQ_SAF_EXPORT)
        } catch (e: Exception) {
            Toast.makeText(this, "No document picker available", Toast.LENGTH_SHORT).show()
            mPendingExportPath = null
        }
    }

    private fun startImport() {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
        }
        try {
            startActivityForResult(intent, REQ_SAF_IMPORT)
        } catch (e: Exception) {
            Toast.makeText(this, "No document picker available", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (resultCode != Activity.RESULT_OK || data == null) return
        when (requestCode) {
            REQ_SAF_EXPORT -> handleExportResult(data.data)
            REQ_SAF_IMPORT -> handleImportResult(data.data)
        }
    }

    private fun handleExportResult(uri: Uri?) {
        val relPath = mPendingExportPath
        mPendingExportPath = null
        if (uri == null || relPath == null) return
        val source = FileBridge.resolveFile(this, relPath) ?: return
        if (!source.isFile) return
        try {
            val bytes = source.readBytes()
            contentResolver.openOutputStream(uri)?.use { out ->
                out.write(bytes)
            }
            Toast.makeText(this, "Exported: $relPath", Toast.LENGTH_SHORT).show()
        } catch (e: Exception) {
            Log.e(TAG, "export failed", e)
            Toast.makeText(this, "Export failed: ${e.message}", Toast.LENGTH_LONG).show()
        }
    }

    private fun handleImportResult(uri: Uri?) {
        if (uri == null) return
        val name = queryDisplayName(uri) ?: "imported.txt"
        try {
            val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() }
            if (bytes == null) {
                Toast.makeText(this, "Import failed: cannot read file", Toast.LENGTH_LONG).show()
                return
            }
            mPendingImportBytes = bytes
            mPendingImportName = name
            // Notify the JS side to let the user pick a destination directory.
            runOnUiThread {
                try {
                    mHummerContext?.getJsContext()?.callFunction("onImportPicked", name)
                } catch (e: Exception) {
                    Log.w(TAG, "onImportPicked failed: ${e.message}")
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "import failed", e)
            Toast.makeText(this, "Import failed: ${e.message}", Toast.LENGTH_LONG).show()
        }
    }

    /** Write the staged import into the given directory (relative to filesDir). */
    private fun importTo(dirRelPath: String) {
        val bytes = mPendingImportBytes
        val name = mPendingImportName
        if (bytes == null || name == null) {
            Toast.makeText(this, "No pending import", Toast.LENGTH_SHORT).show()
            return
        }
        val dir = FileBridge.resolveFile(this, dirRelPath)
        if (dir == null || !dir.isDirectory) {
            Toast.makeText(this, "Invalid destination directory", Toast.LENGTH_SHORT).show()
            return
        }
        val dest = File(dir, name)
        try {
            dest.writeBytes(bytes)
            Toast.makeText(this, "Imported: ${dest.absolutePath}", Toast.LENGTH_SHORT).show()
        } catch (e: Exception) {
            Log.e(TAG, "importTo failed", e)
            Toast.makeText(this, "Import failed: ${e.message}", Toast.LENGTH_LONG).show()
        } finally {
            mPendingImportBytes = null
            mPendingImportName = null
        }
    }

    private fun queryDisplayName(uri: Uri): String? {
        return try {
            contentResolver.query(uri, null, null, null, null)?.use { cursor ->
                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0 && cursor.moveToFirst()) cursor.getString(idx) else null
            }
        } catch (e: Exception) {
            null
        }
    }

    private fun extractDsh() {
        Log.i(TAG, "extractDsh: staging DeepSeek Harness sandbox")
        if (PRootLoader.isFullyStaged(this)) {
            Toast.makeText(this, "DeepSeek Harness sandbox already extracted", Toast.LENGTH_SHORT).show()
            notifyProgressDone("dshExtract", true, "DeepSeek Harness sandbox already extracted")
            return
        }
        notifyProgressStart("dshExtract", "Extracting DeepSeek Harness sandbox…")
        Thread({
            PRootLoader.ensureStaged(this)
            runOnUiThread {
                if (PRootLoader.isFullyStaged(this)) {
                    Toast.makeText(this, "DeepSeek Harness sandbox extracted", Toast.LENGTH_SHORT).show()
                    notifyProgressDone("dshExtract", true, "DeepSeek Harness sandbox extracted")
                } else {
                    Toast.makeText(this, "DeepSeek Harness extraction failed", Toast.LENGTH_LONG).show()
                    notifyProgressDone("dshExtract", false, "DeepSeek Harness extraction failed")
                }
            }
        }, "dsh-extract").start()
    }

    /**
     * Push a completion event to the JS side (the global `onProgressDone`
     * function) for the given slot. The home page hides the loading overlay
     * registered under that slot. No-op when the page has no Hummer context or
     * the JS function is absent.
     */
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

    private fun startDsh() {
        val runtime = mDshRuntime
        if (runtime != null && runtime.isRunning()) {
            Log.i(TAG, "startDsh: already running, reopening web UI")
            Toast.makeText(this, "DeepSeek Harness is already running", Toast.LENGTH_SHORT).show()
            openWeb("http://127.0.0.1:3080")
            return
        }
        Log.i(TAG, "startDsh: launching DeepSeek Harness sandbox")
        Toast.makeText(this, "Starting DeepSeek Harness (first run installs Node, may take a while)…", Toast.LENGTH_LONG).show()
        notifyProgressStart("dshStart", "Starting DeepSeek Harness…")
        mDshRuntime = DshRuntime(this, object : DshRuntime.Listener {
            override fun onLog(line: String) {
                // Sandbox output already lands in logcat under the LinuxOut tag;
                // keep a d-level echo keyed to this activity for correlated traces.
                Log.d(TAG, "[dsh] $line")
                // Stream the line into the "Start DSH" loading panel.
                notifyProgressLog("dshStart", line)
            }

            override fun onDshRunning(url: String) {
                Log.i(TAG, "onDshRunning: $url")
                runOnUiThread {
                    Toast.makeText(this@HummerPageActivity, "DeepSeek Harness is running at $url", Toast.LENGTH_SHORT).show()
                    notifyProgressDone("dshStart", true, "DeepSeek Harness is running")
                    openWeb(url)
                }
            }

            override fun onExit(code: Int) {
                Log.i(TAG, "onExit: dsh sandbox exited with code $code")
                runOnUiThread {
                    if (code != 0) {
                        Toast.makeText(this@HummerPageActivity, "DeepSeek Harness exited (code $code)", Toast.LENGTH_LONG).show()
                        notifyProgressDone("dshStart", false, "DeepSeek Harness exited (code $code)")
                    }
                }
            }
        }).also { it.start() }
    }

    private fun openWeb(url: String) {
        Log.d(TAG, "openWeb: $url")
        if (url.contains("127.0.0.1:3080")) {
            // The dsh web UI is rendered by a scripted component: ScriptedActivity
            // loads assets/dsh/DshWebViewActivity.js and drives the WebView from it.
            val intent = Intent(this, ScriptedActivity::class.java)
            intent.putExtra(ScriptedActivity.EXTRA_SCRIPT, "DshWebViewActivity")
            intent.putExtra(ScriptedActivity.EXTRA_URL, url)
            startActivity(intent)
            return
        }
        val intent = Intent(this, WebViewActivity::class.java)
        intent.putExtra(WebViewActivity.EXTRA_URL, url)
        startActivity(intent)
    }

    private fun launchApp(name: String) {
        Log.d(TAG, "launchApp: $name")
        val indexJs = File(HummerAppLoader.getAppDir(this, name), "index.js")
        if (!indexJs.isFile) {
            Log.e(TAG, "App index.js not found: ${indexJs.absolutePath}")
            Toast.makeText(this, "App not found: $name", Toast.LENGTH_SHORT).show()
            return
        }
        // Describe the app by its absolute entry path (a NavPage), the same
        // mechanism the built-in Navigator uses.
        val page = NavPage(indexJs.absolutePath)
        val intent = Intent(this, HummerPageActivity::class.java)
        intent.putExtra(DefaultNavigatorAdapter.EXTRA_PAGE_MODEL, page)
        startActivity(intent)
    }

    override fun onPageRenderSucceed(hmContext: HummerContext, jsPage: JSValue) {
        Log.d(TAG, "onPageRenderSucceed, url=${page?.url}")

        // Launched via the "Start DSH" shortcut: auto-start DeepSeek Harness
        // once the home page is ready (equivalent to tapping "Start DSH").
        if (mPendingStartDsh) {
            mPendingStartDsh = false
            startDsh()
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
