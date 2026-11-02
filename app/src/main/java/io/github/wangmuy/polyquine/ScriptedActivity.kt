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

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        executor = ScriptExecutor(applicationContext)
        val name = intent.getStringExtra(EXTRA_SCRIPT)
        if (name.isNullOrEmpty()) {
            Log.e(TAG, "no script name in intent ($EXTRA_SCRIPT)")
            finish()
            return
        }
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
        executor.call("onCreate", this, savedInstanceState)
    }

    override fun onStart() {
        super.onStart()
        executor.call("onStart", this)
    }

    override fun onResume() {
        super.onResume()
        executor.call("onResume", this)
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
        executor.call("onPause", this)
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
        executor.call("onActivityResult", this, requestCode, resultCode, data)
    }

    override fun onStop() {
        executor.call("onStop", this)
        super.onStop()
    }

    override fun onDestroy() {
        executor.call("onDestroy", this)
        executor.close()
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val handled = executor.callReturns("onBackPressed", this)
        if (handled != true) {
            super.onBackPressed()
        }
    }
}
