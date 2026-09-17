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
 * with full access to the injected host objects ([PRootLoader], [PRootRuntime],
 * [ProotBridge], [WebViewBridge], the Android context, and `Packages.*`).
 */
class ScriptedActivity : AppCompatActivity() {

    companion object {
        private const val TAG = "ScriptedActivity"
        /** Intent extra naming the script under `assets/dsh/` (without `.js`). */
        const val EXTRA_SCRIPT = "extra_script"

        /** Intent extra carrying the URL a scripted WebView component should load. */
        const val EXTRA_URL = "extra_url"
    }

    private val executor = ScriptExecutor(applicationContext)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val name = intent.getStringExtra(EXTRA_SCRIPT)
        if (name.isNullOrEmpty()) {
            Log.e(TAG, "no script name in intent ($EXTRA_SCRIPT)")
            finish()
            return
        }
        try {
            executor.load(name)
        } catch (e: Exception) {
            Log.e(TAG, "failed to load script $name", e)
            finish()
            return
        }
        // Activity-specific host objects.
        executor.put("activity", this)
        executor.put("WebViewBridge", WebViewBridge(executor.rhinoContext!!, executor.scriptScope!!, this))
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
