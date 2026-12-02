package io.github.wangmuy.polyquine

import android.app.Activity
import android.content.Intent
import android.util.Log
import com.didi.hummer.context.HummerContext
import org.mozilla.javascript.Function
import org.mozilla.javascript.Scriptable
import org.mozilla.javascript.ScriptableObject
import java.io.File

/**
 * Loads one Hummer app's `page.js` and exposes its `native_*` functions to the
 * page as `Native.*`.
 *
 * An app's page script is just another Rhino script, so loading goes through
 * [ScriptExecutor.loadAppScript] — the same path the scripted components use.
 * That means a page gets its app's `lib/` **and** the `lib/` of every app it
 * declares in `polyapp.json`, with no extra machinery here.
 *
 * Bridge discovery is by convention rather than configuration: any top-level
 * function named `native_foo` is registered as `Native.foo`. That is why there is
 * no per-app bridge list in Kotlin — adding a bridge is a page-side change only.
 */
class RhinoHummerPageComponent(
    private val activity: Activity,
    private val appName: String,
) {
    companion object {
        private const val TAG = "RhinoPageComponent"
        private const val BRIDGE_PREFIX = "native_"
    }

    private val executor = ScriptExecutor(activity.applicationContext)
    private var bridge: RhinoPageBridge? = null

    val isLoaded: Boolean get() = bridge != null && executor.isLoaded

    fun load() {
        val appDir = HummerAppLoader.getAppDir(activity, appName)
        val file = File(appDir, "page.js")
        Log.i(TAG, "load app=$appName file=${file.absolutePath} exists=${file.isFile}")
        if (!file.isFile) return

        // Page scripts address the host as `activity` / `pageActivity`.
        executor.put("activity", activity)
        executor.put("pageActivity", activity)
        executor.put("HummerAppLoader", HummerAppLoader)
        // Host classes by reference, so `page.js` never spells out the application id.
        executor.put("HostRefs", HostRefs)
        // A callable bridge back into the Hummer page.
        //
        // Handing the `HummerContext` itself to the script does not work: it is a
        // `NAPIHummerContext` (a QuickJS object), and Rhino cannot operate on it —
        // `hummerContext.getJsContext()` fails with "JavaScript 值无效". This indirection keeps
        // the cross-engine call on the Kotlin side, where both engines' objects are usable.
        executor.put("HummerPage", PageCallbacks(this))

        executor.loadAppScript(activity.applicationContext, appName, file, "$appName/page.js")
        bridge = RhinoPageBridge(executor, activity)
    }

    /**
     * Call [name] on the Hummer page, from script, on the UI thread.
     *
     * This is the only supported way for `page.js` to notify its own page. It exists because
     * the two halves of a Hummer app run in **different engines** (the page in QuickJS, `page.js`
     * in Rhino) and neither can touch the other's objects directly.
     *
     * Always posted: the caller is typically an `onActivityResult` or a worker thread, and
     * Hummer's page functions touch views.
     */
    fun callPage(name: String, arg: Any?) {
        val ctx = hummerContext
        if (ctx == null) {
            Log.w(TAG, "callPage $name: no HummerContext yet")
            return
        }
        val runnable = Runnable {
            try {
                ctx.jsContext?.callFunction(name, arg)
            } catch (e: Throwable) {
                Log.w(TAG, "callPage $name failed", e)
            }
        }
        activity.runOnUiThread(runnable)
    }

    /** The Hummer context, kept from [register] so script can call back into the page. */
    private var hummerContext: HummerContext? = null

    fun put(name: String, value: Any?) = executor.put(name, value)

    /**
     * Register every `native_*` function found in the page scope with Hummer, so
     * page JavaScript can call them as `Native.*`.
     */
    fun register(context: HummerContext) {
        val b = bridge ?: return
        val scope = executor.scriptScope ?: return
        b.put("hummerContext", context)
        // Kept so [callPage] can reach the page; the script never sees this object directly.
        hummerContext = context

        // Walk the prototype chain: a page may inherit its functions.
        val names = LinkedHashSet<String>()
        var current: Scriptable? = scope
        while (current != null) {
            for (id in current.ids) {
                if (id is String && id.startsWith(BRIDGE_PREFIX) && id.length > BRIDGE_PREFIX.length) {
                    names.add(id)
                }
            }
            current = current.prototype
        }

        for (propertyName in names) {
            val fn = ScriptableObject.getProperty(scope, propertyName)
            if (fn is Function) {
                b.register(context, "Native." + propertyName.substring(BRIDGE_PREFIX.length), fn)
            }
        }
    }

    /**
     * Forward a `startActivityForResult` result to the page's `onActivityResult`.
     *
     * The Activity is passed as the **first** argument, matching every other hook here
     * (`onCreate`, `onActivityResult` in `ScriptedActivity`) and matching what the page
     * scripts read. It was previously omitted, so a page written against the obvious
     * `(activity, requestCode, resultCode, data)` signature received the request code where it
     * expected the Activity — the handler ran and silently did the wrong thing.
     *
     * Returns true when the page had a handler.
     */
    fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?): Boolean {
        val scope = executor.scriptScope ?: return false
        val fn = ScriptableObject.getProperty(scope, "onActivityResult")
        if (fn !is Function) return false
        bridge?.call(fn, activity, requestCode, resultCode, data)
        return true
    }

    /**
     * Call an optional page-level hook (e.g. `onLaunchAction`), returning true
     * when the page defined it.
     *
     * This is how the Activity stays free of app-specific behaviour: instead of
     * hardcoding which script an action should open, it asks the page.
     */
    fun invokePageFunction(name: String, vararg args: Any?): Boolean {
        val fn = ScriptableObject.getProperty(executor.scriptScope, name)
        if (fn !is Function) return false
        bridge?.call(fn, *args)
        return true
    }

    fun close() = executor.close()
}

/**
 * The object a `page.js` sees as `HummerPage`, letting it call **into** its own Hummer page.
 *
 * It exists because a Hummer app is split across two script engines: the page itself runs in
 * Hummer's QuickJS, `page.js` runs in Rhino. Neither can touch the other's objects — passing the
 * `NAPIHummerContext` to Rhino fails with "JavaScript 值无效" — so the call has to cross over in
 * Kotlin, which is what this does.
 *
 * Only the methods used from script are exposed; the naming is `call` + the target function, so
 * `HummerPage.callImportPicked(x)` invokes `onImportPicked(x)` on the page.
 */
class PageCallbacks(private val component: RhinoHummerPageComponent) {
    fun callImportPicked(label: String?) = component.callPage("onImportPicked", label)
    fun callImportFinished(message: String?) = component.callPage("onImportFinished", message)
    fun callImportCancelled() = component.callPage("onImportCancelled", null)
    fun callExportFinished(path: String?) = component.callPage("onExportFinished", path)

    /**
     * Report a long operation's progress to the page.
     *
     * Added for `proot`, whose staging step downloads two files (a 114 KB binary, then a 27 MB rootfs) and
     * extracts the rootfs. `ProotRuntime` has always emitted per-percent lines through an `onLine` callback,
     * but the Rhino page had no way to hand them to the Hummer page that draws the log — the two halves run in
     * different engines, so the call has to cross over in Kotlin, exactly like the import hooks above.
     *
     * Without this the button said "extracting..." and then nothing for the several minutes a first run takes.
     */
    fun callProgress(message: String?) = component.callPage("onExtractProgress", message)

    /**
     * Tell the page it is visible again.
     *
     * The Activity cannot call the page directly: a Hummer page runs in QuickJS and this object is what Rhino
     * (`page.js`) sees, so the hop has to happen here — same reason the import and progress hooks exist.
     *
     * A page that does not define `onHomeResumed` is normal, and `callPage` logs at debug level for it.
     */
    fun callHomeResumed() = component.callPage("onHomeResumed", null)
}
