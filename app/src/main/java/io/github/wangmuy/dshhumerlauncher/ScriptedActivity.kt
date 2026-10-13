package io.github.wangmuy.dshhumerlauncher

import android.os.Bundle
import android.util.Log
import androidx.appcompat.app.AppCompatActivity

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
            if (!appName.isNullOrEmpty()) {
                // Look for the script inside the app. Callers that pass
                // EXTRA_SCRIPT_DIR name the sub-directory explicitly; otherwise
                // try the app root and the conventional `js/` directory, so a
                // re-arranged app does not silently fall back to the asset copy
                // (which would lose its `dependencies` libraries).
                val candidates = if (explicitDir != null) {
                    listOf(if (explicitDir.isEmpty()) "$name.js" else "$explicitDir/$name.js")
                } else {
                    listOf("$name.js", "js/$name.js")
                }
                val appDir = java.io.File(filesDir, "hummerapps/$appName")
                val file = candidates.map { java.io.File(appDir, it) }.firstOrNull { it.isFile }
                if (file != null) {
                    // Dependency-aware load: pulls in the lib/ of every app this
                    // one declares, so e.g. dsh can call the proot app's runtime.
                    executor.loadAppScript(applicationContext, appName, file, file.absolutePath)
                } else {
                    Log.w(TAG, "script $name not found in app '$appName' ($candidates); " +
                            "falling back to assets (app dependencies are NOT loaded)")
                    executor.load(name)
                }
            } else {
                executor.load(name)
            }
        } catch (e: Exception) {
            Log.e(TAG, "failed to load script $name", e)
            finish()
            return
        }
        // Activity-specific host objects.
        executor.put("activity", this)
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

    override fun onPause() {
        executor.call("onPause", this)
        super.onPause()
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
