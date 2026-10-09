package io.github.wangmuy.dshhumerlauncher

import com.didi.hummer.adapter.navigator.NavPage
import android.app.Activity
import android.content.Intent
import com.didi.hummer.context.HummerContext
import org.mozilla.javascript.Function
import org.mozilla.javascript.ScriptableObject
import org.mozilla.javascript.Scriptable
import android.util.Log
import java.io.File

/** Loads one Hummer app's page.js and exposes its Native callbacks. */
class RhinoHummerPageComponent(
    private val activity: Activity,
    private val appName: String,
) {
    companion object { private const val TAG = "RhinoPageComponent" }
    private val executor = ScriptExecutor(activity.applicationContext)
    private var bridge: RhinoPageBridge? = null

    val isLoaded: Boolean
        get() = bridge != null && executor.isLoaded

    fun load() {
        val file = File(activity.filesDir, "hummerapps/$appName/page.js")
        Log.i(TAG, "load app=$appName file=${file.absolutePath} exists=${file.isFile} size=${file.length()}")
        if (!file.isFile) return
        executor.put("activity", activity)
        executor.put("FileBridge", FileBridge)
        executor.put("pageActivity", activity)
        executor.put("HummerAppLoader", HummerAppLoader)
        executor.loadFile(file, "$appName/page.js")
        Log.i(TAG, "evaluated app=$appName, scope=${executor.scriptScope?.javaClass?.name}")
        bridge = RhinoPageBridge(executor, activity)
    }

    fun put(name: String, value: Any?) = executor.put(name, value)

    fun register(context: HummerContext) {
        Log.i(TAG, "register begin app=$appName")
        bridge?.put("hummerContext", context)
        val b = bridge ?: return
        val scope = executor.scriptScope ?: return
        // Discover the page's public bridge surface from its top-level Rhino
        // properties. A page function named native_foo becomes Native.foo;
        // app-specific bridge lists are therefore unnecessary.
        val names = LinkedHashSet<String>()
        var current: Scriptable? = scope
        while (current != null) {
            for (name in current.ids) {
                if (name is String && name.startsWith("native_") && name.length > 7) {
                    names.add(name)
                }
            }
            current = current.prototype
        }
        for (propertyName in names) {
            val fn = ScriptableObject.getProperty(scope, propertyName)
            if (fn is Function) {
                Log.i(TAG, "discover/register property=$propertyName type=${fn.javaClass.name}")
                b.register(context, "Native." + propertyName.substring(7), fn)
            }
        }
    }

    fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        val fn = ScriptableObject.getProperty(executor.scriptScope, "onActivityResult")
        if (fn is Function) bridge?.call(fn, requestCode, resultCode, data)
    }

    fun close() = executor.close()
}
