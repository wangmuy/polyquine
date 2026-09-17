package io.github.wangmuy.dshhumerlauncher

import android.os.Bundle
import android.util.Log
import androidx.appcompat.app.AppCompatActivity
import org.mozilla.javascript.Context as RhinoContext
import org.mozilla.javascript.Function
import org.mozilla.javascript.Scriptable
import org.mozilla.javascript.ScriptableObject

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
 * the Android context, and `Packages.*`).
 */
class ScriptedActivity : AppCompatActivity() {

    companion object {
        private const val TAG = "ScriptedActivity"
        /** Intent extra naming the script under `assets/dsh/` (without `.js`). */
        const val EXTRA_SCRIPT = "extra_script"

        /** Intent extra carrying the URL a scripted WebView component should load. */
        const val EXTRA_URL = "extra_url"

        /** Assets directory holding the component scripts. */
        const val SCRIPTS_ASSET_DIR = "dsh"
    }

    private var rhinoContext: RhinoContext? = null
    private var scope: Scriptable? = null
    private var scriptName: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val name = intent.getStringExtra(EXTRA_SCRIPT)
        if (name.isNullOrEmpty()) {
            Log.e(TAG, "no script name in intent ($EXTRA_SCRIPT)")
            finish()
            return
        }
        scriptName = name
        try {
            loadScript(name)
        } catch (e: Exception) {
            Log.e(TAG, "failed to load script $name", e)
            finish()
            return
        }
        call("onCreate", this, savedInstanceState)
    }

    override fun onStart() {
        super.onStart()
        call("onStart", this)
    }

    override fun onResume() {
        super.onResume()
        call("onResume", this)
    }

    override fun onPause() {
        call("onPause", this)
        super.onPause()
    }

    override fun onStop() {
        call("onStop", this)
        super.onStop()
    }

    override fun onDestroy() {
        call("onDestroy", this)
        // Exit the thread-bound Rhino context (this activity's lifecycle always
        // runs on the main thread, so enter/exit are balanced there).
        RhinoContext.exit()
        rhinoContext = null
        scope = null
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val handled = callReturns("onBackPressed", this)
        if (handled != true) {
            super.onBackPressed()
        }
    }

    /**
     * Enter a fresh Rhino context (interpreted mode), build the scope, inject
     * the host bridge, and evaluate the script so its top-level functions are
     * defined. The context and scope are kept for the activity's lifetime.
     */
    private fun loadScript(name: String) {
        val cx = RhinoContext.enter()
        rhinoContext = cx
        cx.setInterpretedMode(true)
        cx.languageVersion = RhinoContext.VERSION_ES6

        val sc = cx.initStandardObjects(null, true)
        scope = sc

        // Host bridge: proot staging/runtime, a small Android helper, the app
        // context, this activity itself, the WebView bridge, and the proot launcher.
        ScriptableObject.putProperty(sc, "PRootLoader", PRootLoader)
        ScriptableObject.putProperty(sc, "AndroidBridge", RhinoEngine.AndroidBridge(applicationContext))
        ScriptableObject.putProperty(sc, "appContext", applicationContext)
        ScriptableObject.putProperty(sc, "activity", this)
        ScriptableObject.putProperty(sc, "WebViewBridge", WebViewBridge(cx, sc, this))
        ScriptableObject.putProperty(sc, "ProotBridge", ProotBridge(applicationContext, cx, sc))
        ScriptableObject.putProperty(sc, "SingletonRegistry", SingletonRegistry)

        val source = assets.open("$SCRIPTS_ASSET_DIR/$name.js").use {
            it.readBytes().toString(Charsets.UTF_8)
        }
        cx.evaluateString(sc, source, name, 1, null)
        Log.i(TAG, "loaded script $name")
    }

    /** Invoke a script function named [name], if defined, with [args]. */
    private fun call(name: String, vararg args: Any?) {
        callReturns(name, *args)
    }

    /** Invoke a script function and return its value (null if absent). */
    private fun callReturns(name: String, vararg args: Any?): Any? {
        val cx = rhinoContext ?: return null
        val sc = scope ?: return null
        val fn = ScriptableObject.getProperty(sc, name)
        if (fn !is Function) return null
        val wrapped = args.map { RhinoContext.javaToJS(it, sc) }.toTypedArray()
        return try {
            fn.call(cx, sc, sc, wrapped)
        } catch (e: Exception) {
            Log.e(TAG, "script callback $name failed", e)
            null
        }
    }
}
