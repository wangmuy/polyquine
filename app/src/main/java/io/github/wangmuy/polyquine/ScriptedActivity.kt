package io.github.wangmuy.polyquine

import android.os.Bundle
import android.util.Log
import androidx.appcompat.app.AppCompatActivity
import java.io.File

/**
 * A proxy [AppCompatActivity] whose behavior is defined by a Rhino JavaScript
 * script bundled under `assets/dsh/<name>.js`. The Android system instantiates
 * this concrete class (declared in AndroidManifest); it loads the script named
 * by the `extra_script` intent extra and, for each lifecycle event, invokes the
 * matching top-level function in the script, passing `this` (the activity) as
 * the first argument:
 *
 * ```
 * function onCreate(activity, savedInstanceState) { ... }
 * function onStart(activity) { ... }
 * function onResume(activity) { ... }
 * function onPause(activity) { ... }
 * function onStop(activity) { ... }
 * function onDestroy(activity) { ... }
 * function onBackPressed(activity) { return true; }  // true = handled
 * ```
 *
 * This is the "Java proxy hosts the component, the script only implements the
 * callbacks" pattern: the four Android components cannot be instantiated by a
 * script, but their behavior can, because each callback body runs inside Rhino
 * with full access to the injected host objects ([PRootLoader],
 * [SingletonRegistry], the Android context, and `Packages.*`).
 *
 * The proxy injects only generic host objects; anything WebView- or
 * business-specific lives in the script (see the `lib` directory of JS helpers,
 * evaluated into the scope before the component script).
 */
class ScriptedActivity : AppCompatActivity() {

    companion object {
        private const val TAG = "ScriptedActivity"
        const val EXTRA_SCRIPT = "extra_script"
        const val EXTRA_URL = "extra_url"
        const val EXTRA_SCRIPT_DIR = "extra_script_dir"
        const val EXTRA_APP_NAME = "extra_app_name"
    }

    private lateinit var executor: ScriptExecutor

    /** The script this instance is bound to; guards callbacks that arrive after a failed load. */
    private var currentScript: String? = null

    /** False until onCreate has a loaded script, so late callbacks do not hit a dead scope. */
    private var loaded = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        executor = ScriptExecutor(applicationContext)
        // Extra first, then action (see ComponentScript): an action lets one declared
        // <activity> serve many scripts, which a manifest meta-data could not.
        val name = ComponentScript.resolve(this, TAG, intent)
        if (name.isNullOrEmpty()) {
            Log.e(TAG, "no script named by $EXTRA_SCRIPT or an action")
            finish()
            return
        }
        currentScript = name
        try {
            val appName = intent.getStringExtra(EXTRA_APP_NAME)
            val explicitDir = intent.getStringExtra(EXTRA_SCRIPT_DIR)
            // Resolving the owning app matters: only the app-directory load path
            // evaluates the app's `lib/` and its `dependencies`, so guessing wrong
            // (or falling back to assets) silently loses libraries a script needs.
            val located = locateScript(appName, explicitDir, name)
            if (located != null) {
                val (owner, file) = located
                executor.loadAppScript(applicationContext, owner, file, file.absolutePath)
            } else {
                Log.w(TAG, "script $name not found in any app; falling back to assets " +
                        "(app dependencies are NOT loaded)")
                executor.load(name)
            }
        } catch (e: Exception) {
            Log.e(TAG, "failed to load script $name", e)
            finish()
            return
        }
        // Activity-specific host objects.
        executor.put("activity", this)
        // Host classes by reference, so a script never spells out the application id.
        executor.put("HostRefs", HostRefs)
        loaded = true
        executor.call("onCreate", this, savedInstanceState)
    }

    override fun onStart() {
        super.onStart()
        if (loaded) executor.call("onStart", this)
    }

    override fun onResume() {
        super.onResume()
        if (loaded) executor.call("onResume", this)
    }

    /**
     * Find the script named [name], returning `(owning app, file)`.
     *
     * The explicit `EXTRA_APP_NAME` is honoured first, then every extracted app is
     * searched. The search exists because requiring callers to pass the app name
     * makes a missed extra silently degrade to the assets fallback, which does not
     * evaluate app libraries — a scripted component that depends on another app's
     * `lib/` then fails at runtime with an undefined global.
     *
     * Candidates per app: the app root, then the conventional `js/` directory. An
     * explicit `EXTRA_SCRIPT_DIR` pins it to that one path.
     */
    private fun locateScript(
        appName: String?,
        explicitDir: String?,
        name: String,
    ): Pair<String, File>? {
        val candidates = if (explicitDir != null) {
            listOf(if (explicitDir.isEmpty()) "$name.js" else "$explicitDir/$name.js")
        } else {
            listOf("$name.js", "js/$name.js")
        }
        val appsRoot = java.io.File(filesDir, HummerAppLoader.APPS_DIR)
        val apps = if (!appName.isNullOrEmpty()) {
            listOfNotNull(HummerAppLoader.getAppDir(this, appName))
        } else {
            // Search extracted apps. Sorted for determinism when two apps happen
            // to define the same script name.
            (appsRoot.listFiles() ?: emptyArray()).filter { it.isDirectory }.sortedBy { it.name }
        }
        for (appDir in apps) {
            for (candidate in candidates) {
                val f = java.io.File(appDir, candidate)
                if (f.isFile) return appDir.name to f
            }
        }
        return null
    }

    override fun onPause() {
        if (loaded) executor.call("onPause", this)
        super.onPause()
    }

    /**
     * Forward a child-activity result to script as `onActivityResult(activity, requestCode, resultCode, data)`.
     *
     * Generic plumbing, deliberately not app-specific: a script that calls
     * `activity.startActivityForResult(...)` — the Storage Access Framework picker
     * in `apkmodifier`, for instance — otherwise has no way to learn the outcome,
     * because the proxy Activity owns `onActivityResult` and the script cannot
     * override it. Without this the picker appears to do nothing at all.
     *
     * `data` is passed through as the raw `Intent`; scripts read extras from it.
     */
    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: android.content.Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (loaded) executor.call("onActivityResult", this, requestCode, resultCode, data)
    }

    override fun onStop() {
        if (loaded) executor.call("onStop", this)
        super.onStop()
    }

    override fun onDestroy() {
        if (loaded) executor.call("onDestroy", this)
        executor.close()
        loaded = false
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val handled = if (loaded) executor.callReturns("onBackPressed", this) else null
        if (handled != true) {
            super.onBackPressed()
        }
    }
    /**
     * A second Intent delivered to an existing instance.
     *
     * Only `singleTop`/`singleTask`/`singleInstance` activities receive this instead of a new
     * instance, and it is the *only* callback that carries the new Intent. Without forwarding it, a
     * scripted activity launched twice silently ignores the second launch — the caller sees no
     * error, the screen just shows the first Intent's content.
     */
    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        // Reflect the new Intent, so a script reading `activity.intent` sees what arrived.
        setIntent(intent)
        if (loaded) executor.call("onNewIntent", this, intent)
    }

    /** State saving; forwarded so a script can persist across process death. */
    override fun onSaveInstanceState(outState: Bundle) {
        if (loaded) executor.call("onSaveInstanceState", this, outState)
        super.onSaveInstanceState(outState)
    }

    override fun onRestoreInstanceState(savedInstanceState: Bundle) {
        super.onRestoreInstanceState(savedInstanceState)
        if (loaded) executor.call("onRestoreInstanceState", this, savedInstanceState)
    }

    override fun onPostCreate(savedInstanceState: Bundle?) {
        super.onPostCreate(savedInstanceState)
        if (loaded) executor.call("onPostCreate", this, savedInstanceState)
    }

    override fun onRestart() {
        super.onRestart()
        if (loaded) executor.call("onRestart", this)
    }

    /**
     * Permission results.
     *
     * Without this a script that calls `requestPermissions` never learns the outcome, and the only
     * recovery is to request again — which the system suppresses as already-answered.
     */
    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (loaded) executor.call(
            "onRequestPermissionsResult", this, requestCode, permissions, grantResults,
        )
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        if (loaded) executor.call("onConfigurationChanged", this, newConfig)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (loaded) executor.call("onWindowFocusChanged", this, hasFocus)
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        if (loaded) executor.call("onAttachedToWindow", this)
    }

    override fun onDetachedFromWindow() {
        if (loaded) executor.call("onDetachedFromWindow", this)
        super.onDetachedFromWindow()
    }

    override fun onLowMemory() {
        if (loaded) executor.call("onLowMemory", this)
        super.onLowMemory()
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (loaded) executor.call("onTrimMemory", this, level)
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (loaded) executor.call("onUserLeaveHint", this)
    }
}