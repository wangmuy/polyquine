package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import android.util.Log
import org.mozilla.javascript.Context as RhinoContext
import org.mozilla.javascript.Scriptable
import org.mozilla.javascript.ScriptableObject

/**
 * Thin wrapper around the embedded Rhino JavaScript engine, configured for
 * Android's constraints:
 *
 *   - Optimization level `-1`: pure interpreted mode. Rhino *must* run
 *     interpreted on Android — compiled mode emits JVM bytecode via its own
 *     class generator, which ART cannot load. Interpreted mode needs no
 *     bytecode generation and is the mode Rhino's own Android integration
 *     tests enforce.
 *   - ES6 language version.
 *   - A standard (Java-capable) top-level scope so scripts can call into the
 *     host objects we inject, plus the usual `Packages`/`importClass` conveniences
 *     so LLM-generated "Java-like" code reads naturally.
 *
 * The engine does not hold a persistent [RhinoContext]: a Rhino [RhinoContext] is
 * thread-bound, so each entry/exit pair is scoped to the calling thread via
 * [eval] / [withContext]. Host objects are injected into the scope before each
 * evaluation.
 */
object RhinoEngine {

    private const val TAG = "RhinoEngine"

    /** Create a new top-level scope with the standard (Java-capable) objects. */
    @JvmStatic
    fun newScope(cx: RhinoContext): Scriptable = cx.initStandardObjects(null, true)

    /** Inject a host object as a top-level script variable. */
    @JvmStatic
    fun put(scope: Scriptable, name: String, value: Any?) {
        ScriptableObject.putProperty(scope, name, value)
    }

    /** Wrap a Java object for use inside Rhino (auto-unwraps primitives/strings). */
    @JvmStatic
    fun wrap(scope: Scriptable, value: Any?): Any? =
        RhinoContext.javaToJS(value, scope)

    /**
     * Evaluate [script] on the current thread with a fresh Rhino [RhinoContext]
     * configured for interpreted mode. [setup] receives the context and scope
     * before evaluation and may inject host objects; it must not be null.
     *
     * [androidContext] is used to install the dx-backed class loader that makes
     * `JavaAdapter` work on Android; pass null only in tests that never touch it.
     */
    @JvmStatic
    fun eval(
        script: String,
        sourceName: String,
        androidContext: Context?,
        setup: (RhinoContext, Scriptable) -> Unit,
    ): Any? {
        val cx = RhinoContext.enter()
        try {
            // Interpreted mode: Rhino must not generate JVM bytecode on Android
            // (ART can't load it). This is the mode Rhino's own Android
            // integration tests enforce. (setOptimizationLevel(-1) is the legacy
            // spelling; 1.9.x added the explicit setInterpretedMode(true).)
            cx.setInterpretedMode(true)
            cx.languageVersion = RhinoContext.VERSION_ES6
            // Interpreted mode still generates JVM bytecode for JavaAdapter and
            // `new SomeInterface({...})`; route it through the dx-backed loader.
            androidContext?.let { DexGeneratedClassLoader.install(cx, it) }
            val scope = newScope(cx)
            setup(cx, scope)
            return cx.evaluateString(scope, script, sourceName, 1, null)
        } catch (e: Exception) {
            Log.e(TAG, "eval failed in $sourceName", e)
            throw e
        } finally {
            RhinoContext.exit()
        }
    }

    /**
     * Evaluate [script] and inject the standard host objects for scripted
     * components: the Android [Context] and a small [AndroidBridge] helper.
     * Returns the script's value.
     *
     * Only generic objects are injected. Sandbox functionality lives in the
     * `proot` Hummer app and reaches scripts through the app `dependencies`
     * mechanism instead (see [ScriptExecutor.loadAppScript]).
     */
    @JvmStatic
    fun evalWithHostBridge(androidContext: Context, script: String, sourceName: String): Any? {
        return eval(script, sourceName, androidContext) { _, scope ->
            put(scope, "AndroidBridge", AndroidBridge(androidContext))
            put(scope, "appContext", androidContext)
        }
    }

    /** Small host-side helpers exposed to scripts as `AndroidBridge`. */
    class AndroidBridge(private val context: Context) {
        /** Read an asset file under `assets/` as text. */
        fun readAsset(name: String): String =
            context.assets.open(name).use { it.readBytes().toString(Charsets.UTF_8) }

        /** Resolve a file under the app's filesDir. */
        fun file(name: String): java.io.File = java.io.File(context.filesDir, name)

        fun log(tag: String, msg: String) = Log.d(tag, msg)
    }
}
