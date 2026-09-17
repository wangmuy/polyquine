package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import android.util.Log
import org.mozilla.javascript.Context as RhinoContext
import org.mozilla.javascript.Function
import org.mozilla.javascript.Scriptable
import org.mozilla.javascript.ScriptableObject

/**
 * Shared machinery for the scripted Android components (Activity, Service,
 * BroadcastReceiver, ContentProvider proxies): loads a Rhino script from
 * `assets/dsh/<name>.js`, injects the common host bridge, and dispatches named
 * callbacks to the script's top-level functions.
 *
 * A Rhino [RhinoContext] is thread-bound, so each executor owns one context +
 * scope for the lifetime of its component (Android delivers component lifecycle
 * events on the main thread). [close] exits the context when the component is
 * done.
 */
class ScriptExecutor(private val appContext: Context) {

    companion object {
        private const val TAG = "ScriptExecutor"
        /** Assets directory holding the component scripts. */
        const val SCRIPTS_ASSET_DIR = "dsh"
    }

    private var cx: RhinoContext? = null
    private var scope: Scriptable? = null

    val isLoaded: Boolean get() = cx != null && scope != null

    /** The active Rhino context (non-null after [load]). */
    val rhinoContext: RhinoContext? get() = cx

    /** The active script scope (non-null after [load]). */
    val scriptScope: Scriptable? get() = scope

    /**
     * Enter a fresh interpreted-mode Rhino context, build the scope, inject the
     * common host bridge ([PRootLoader], [AndroidBridge], [ProotBridge],
     * [SingletonRegistry], the app context), and evaluate the script so its
     * top-level functions are defined.
     */
    fun load(scriptName: String) {
        val c = RhinoContext.enter()
        cx = c
        c.setInterpretedMode(true)
        c.languageVersion = RhinoContext.VERSION_ES6

        val sc = c.initStandardObjects(null, true)
        scope = sc

        // Common host bridge (component-specific objects are injected by each
        // proxy after load()).
        put("PRootLoader", PRootLoader)
        put("AndroidBridge", RhinoEngine.AndroidBridge(appContext))
        put("appContext", appContext)
        put("SingletonRegistry", SingletonRegistry)
        put("ProotBridge", ProotBridge(appContext, c, sc))

        val source = appContext.assets.open("$SCRIPTS_ASSET_DIR/$scriptName.js").use {
            it.readBytes().toString(Charsets.UTF_8)
        }
        c.evaluateString(sc, source, scriptName, 1, null)
        Log.i(TAG, "loaded script $scriptName")
    }

    /** Inject an additional host object into the script scope. */
    fun put(name: String, value: Any?) {
        val sc = scope ?: return
        ScriptableObject.putProperty(sc, name, value)
    }

    /** Invoke a top-level script function named [name], if defined. */
    fun call(name: String, vararg args: Any?) {
        callReturns(name, *args)
    }

    /** Invoke a top-level script function and return its value (null if absent). */
    fun callReturns(name: String, vararg args: Any?): Any? {
        val c = cx ?: return null
        val sc = scope ?: return null
        val fn = ScriptableObject.getProperty(sc, name)
        if (fn !is Function) return null
        val wrapped = args.map { RhinoContext.javaToJS(it, sc) }.toTypedArray()
        return try {
            fn.call(c, sc, sc, wrapped)
        } catch (e: Exception) {
            Log.e(TAG, "script callback $name failed", e)
            null
        }
    }

    /** Exit the Rhino context and release the scope. */
    fun close() {
        if (cx != null) {
            RhinoContext.exit()
        }
        cx = null
        scope = null
    }
}
