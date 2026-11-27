package io.github.wangmuy.polyquine

import android.content.Intent
import android.os.IBinder
import android.os.RemoteCallbackList
import android.util.Log
import org.mozilla.javascript.Context
import org.mozilla.javascript.Function
import org.mozilla.javascript.Scriptable
import org.mozilla.javascript.ScriptableObject
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Hosts a JavaScript file in this process and exposes it over [IKeepAlive].
 *
 * This class knows nothing about screens. It loads a file, gives it a `host` object, keeps the
 * runtime alive, and forwards `invoke` and events. Everything a capability does lives in the file.
 *
 * ## Why this runs in a privileged process
 *
 * The screens capability needs `createVirtualDisplay`, whose permissions are all signature-level
 * (`CAPTURE_VIDEO_OUTPUT` `prot=signature`, `ADD_TRUSTED_DISPLAY` `prot=signature|role` — measured).
 * An app uid cannot hold them, so the class is instantiated as a Shizuku **UserService**, which
 * runs with the shell or root identity instead. The same class works in-process for tests.
 *
 * ## What "the file decides" means concretely
 *
 * The loaded file calls `host.expose(name, fn)` for each operation it offers, and `host.on(event,
 * fn)` for lifecycle hooks. Nothing here enumerates those names — `invoke` looks them up. That is
 * what keeps this launcher reusable for a capability that does not exist yet.
 *
 * ## Lifecycle
 *
 * `load` creates a runtime; `unload` destroys it. Handles are positive and never reused within a
 * process, so a stale handle fails loudly instead of addressing a newer instance. A file that fails
 * to evaluate yields a negative handle, and every later call on it is refused — answering with empty
 * results would look like "the capability is fine and there is nothing to report".
 */
class KeepAliveService : IKeepAlive.Stub() {

    companion object {
        private const val TAG = "KeepAliveService"

        /** Returned by [load] when the file could not be evaluated or had no entry function. */
        const val LOAD_FAILED = -1

        /** `action` a caller passes to [onBind] so the service knows which file to load. */
        const val EXTRA_JS_PATH = "keepalive.js_path"
        const val EXTRA_ENTRY = "keepalive.entry"
    }

    /** One loaded instance: its runtime, its scope, and the operations it registered. */
    private class Instance(
        val handle: Int,
        val jsPath: String,
        val context: Context,
        val scope: Scriptable,
        /** Operations registered via `host.expose(name, fn)`. */
        val operations: MutableMap<String, Function> = ConcurrentHashMap(),
        /** Lifecycle hooks registered via `host.on(event, fn)`. */
        val hooks: MutableMap<String, Function> = ConcurrentHashMap(),
        /** Subscribers per event name. */
        val subscribers: MutableMap<String, RemoteCallbackList<IKeepAliveCallback>> = ConcurrentHashMap(),
    )

    private val instances = ConcurrentHashMap<Int, Instance>()
    private val nextHandle = AtomicInteger(1)

    /**
     * Serializes every call into an instance's scope.
     *
     * `invoke` is a **Binder method**, so several Binder threads can enter it at once — the
     * `ConcurrentHashMap` above only makes the map itself safe, it says nothing about the scope
     * those threads then share. Two concurrent calls into one Rhino scope is the failure this
     * project already measured elsewhere: writes are **silently lost**, no exception, nothing in
     * the log. The measured rate was 2200 calls losing one.
     *
     * For the screen operations the consequences are worse than a lost write. `UiAutomation` is
     * exclusive for the whole device, so two overlapping `tree` calls fight over one automation
     * connection and the loser sees `not connected` — an error that points at nothing resembling
     * its cause.
     *
     * One lock for all instances rather than one per instance: the resources that actually
     * conflict (the automation connection, the displays map, the process's task list) are
     * process-wide, so per-instance locks would still let two instances collide over them.
     */
    private val scopeLock = Any()

    // ------------------------------------------------------------------ IKeepAlive

    /**
     * Evaluate [jsPath] and call [entryFn] with a `host` object.
     *
     * The runtime is **not** the app's main Rhino context: this may be a different process with no
     * activity, so it gets its own [Context] created here and kept for the instance's life.
     */
    override fun load(jsPath: String?, entryFn: String?, argsJson: String?): Int {
        val path = jsPath ?: return LOAD_FAILED
        val entry = if (entryFn.isNullOrEmpty()) "main" else entryFn
        val file = File(path)
        if (!file.isFile) {
            Log.e(TAG, "load: no such file: $path")
            return LOAD_FAILED
        }

        val handle = nextHandle.getAndIncrement()
        val cx = Context.enter()
        try {
            cx.optimizationLevel = -1
            val scope = cx.initStandardObjects(null, true)

            val instance = Instance(handle, path, cx, scope)
            // The host object is created before evaluating, so the file can call host.expose at
            // top level as well as inside its entry function.
            val host = buildHost(instance)
            ScriptableObject.putProperty(scope, "host", host)

            val source = file.readText(Charsets.UTF_8)
            cx.evaluateString(scope, source, file.name, 1, null)

            val fn = ScriptableObject.getProperty(scope, entry)
            if (fn !is Function) {
                Log.e(TAG, "load: $path does not define function '$entry'")
                return LOAD_FAILED
            }
            val args = parseArgs(argsJson)
            fn.call(cx, scope, scope, arrayOf(host, args))

            instances[handle] = instance
            Log.i(TAG, "load: handle=$handle path=$path entry=$entry " +
                    "operations=${instance.operations.keys}")
            return handle
        } catch (e: Throwable) {
            // Reported, not thrown: a caller cannot act on a binder exception from a script it
            // wrote, and `describe()` is where it will look.
            Log.e(TAG, "load: failed to evaluate $path", e)
            return LOAD_FAILED
        } finally {
            // The Context is thread-local; the scope survives it. Re-entering happens per call.
            Context.exit()
        }
    }

    override fun unload(handle: Int) {
        val instance = instances.remove(handle) ?: return
        runHook(instance, "onDestroy", "")
        for (list in instance.subscribers.values) {
            try {
                list.kill()
            } catch (e: Exception) {
                Log.w(TAG, "unload: killing subscriber list failed", e)
            }
        }
        Log.i(TAG, "unload: handle=$handle")
    }

    /**
     * Dispatch to an operation the loaded file registered.
     *
     * Returns null when the operation does not exist — distinct from an operation that failed,
     * which returns a JSON object with an `error` field. A caller must be able to tell "no such
     * operation" from "the operation ran and failed".
     */
    override fun invoke(handle: Int, method: String?, argsJson: String?): String? {
        // Everything below runs under [scopeLock]: resolving the operation, entering the Rhino
        // scope, calling into it, and stringifying the result. The lookup is inside the lock too
        // because a property read is itself a scope read.
        synchronized(scopeLock) {
            val instance = instances[handle] ?: run {
                Log.w(TAG, "invoke: no instance for handle=$handle")
                return errorJson("no instance for handle $handle")
            }
            val name = method ?: return errorJson("method is required")
            val fn = instance.operations[name] ?: run {
                Log.w(TAG, "invoke: '$name' is not exposed by ${instance.jsPath}")
                return null
            }

            val cx = Context.enter()
            try {
                cx.optimizationLevel = -1
                val arg = parseArgs(argsJson)
                val result = fn.call(cx, instance.scope, instance.scope, arrayOf(arg))
                // Null and Undefined both mean "the operation returned nothing"; JSON cannot carry
                // either, and "null" is the honest representation.
                //
                // **`Context.toString` is the wrong tool for a String result**: for a JS string it
                // returns the *quoted* form (`"{\"id\":...}"`), so a handler that returns
                // `JSON.stringify(x)` reaches the caller double-encoded — measured, and it made every
                // operation look like a string instead of an object. A CharSequence comes back as its
                // own text; anything else is stringified.
                val text = when (result) {
                    null -> "null"
                    is CharSequence -> result.toString()
                    else -> Context.toString(result)
                }
                return if (text == "undefined") "null" else text
            } catch (e: Throwable) {
                Log.e(TAG, "invoke: '$name' threw", e)
                return errorJson(e.toString())
            } finally {
                Context.exit()
            }
        }
    }

    override fun describe(): String {
        val arr = JSONArray()
        for (instance in instances.values) {
            arr.put(JSONObject().apply {
                put("handle", instance.handle)
                put("path", instance.jsPath)
                put("operations", JSONArray(instance.operations.keys.toList()))
            })
        }
        return JSONObject().apply {
            put("pid", android.os.Process.myPid())
            put("uid", android.os.Process.myUid())
            put("instances", arr)
        }.toString()
    }

    override fun subscribe(handle: Int, event: String?, callback: IKeepAliveCallback?) {
        val instance = instances[handle] ?: return
        val name = event ?: return
        val cb = callback ?: return
        val list = instance.subscribers.getOrPut(name) { RemoteCallbackList() }
        list.register(cb)
    }

    override fun unsubscribe(handle: Int, event: String?, callback: IKeepAliveCallback?) {
        val instance = instances[handle] ?: return
        val name = event ?: return
        val cb = callback ?: return
        instance.subscribers[name]?.unregister(cb)
    }

    /**
     * Tear down every instance and exit the process.
     *
     * Reserved transaction id `16777114`, used by the Shizuku server rather than by apps. Without
     * an implementation the server cannot ask this process to stop, so `unbindUserService(...,
     * kill = true)` leaves it running.
     *
     * `System.exit(0)` matches the upstream demo: this process exists only to host loaded files, so
     * once they are gone there is nothing to keep alive.
     */
    override fun destroy() {
        Log.i(TAG, "destroy: releasing ${instances.size} instance(s) and exiting")
        for (handle in instances.keys.toList()) {
            try { unload(handle) } catch (t: Throwable) { Log.w(TAG, "destroy: unload $handle failed", t) }
        }
        kotlin.system.exitProcess(0)
    }

    // ------------------------------------------------------------------ host object

    /**
     * The object a loaded file receives.
     *
     * Deliberately small: it offers registration (`expose`, `on`), event publication (`emit`), and
     * logging. Capability primitives are *not* here — the screens file gets those through
     * `HostRefs`/`Packages`, so this class stays free of them.
     */
    private fun buildHost(instance: Instance): ScriptableObject {
        val cx = Context.enter()
        try {
            cx.optimizationLevel = -1
            val host = cx.newObject(instance.scope) as ScriptableObject

            fun js(fn: (Array<out Any?>?) -> Any?) = object : org.mozilla.javascript.BaseFunction() {
                override fun call(
                    c: Context?, scope: Scriptable?, thisObj: Scriptable?, args: Array<out Any?>?,
                ): Any? = fn(args)
            }

            ScriptableObject.putProperty(host, "expose", js { args ->
                val name = args?.getOrNull(0)?.let { Context.toString(it) } ?: return@js false
                val fn = args.getOrNull(1)
                if (fn is Function) {
                    instance.operations[name] = fn
                    true
                } else false
            })
            ScriptableObject.putProperty(host, "on", js { args ->
                val name = args?.getOrNull(0)?.let { Context.toString(it) } ?: return@js false
                val fn = args.getOrNull(1)
                if (fn is Function) {
                    instance.hooks[name] = fn
                    true
                } else false
            })
            ScriptableObject.putProperty(host, "emit", js { args ->
                val name = args?.getOrNull(0)?.let { Context.toString(it) } ?: return@js false
                val payload = args.getOrNull(1)?.let { Context.toString(it) } ?: "{}"
                emit(instance, name, payload)
                true
            })
            ScriptableObject.putProperty(host, "log", js { args ->
                Log.i("KeepAlive/${File(instance.jsPath).name}", Context.toString(args?.getOrNull(0)))
                true
            })
            // The process-wide singleton registry, so a script running here can park state that must outlive
            // its own scope. Deliberately a host capability rather than a `Packages.<app id>.…` lookup: the
            // package name in a script is the failure mode `ProotRuntime` recorded — a rename compiles fine
            // and only breaks when that path runs.
            ScriptableObject.putProperty(host, "singletonRegistry", SingletonRegistry)


            ScriptableObject.putProperty(host, "handle", instance.handle)
            return host
        } finally {
            Context.exit()
        }
    }

    /**
     * Publish an event to whoever subscribed.
     *
     * One-way and counted: `RemoteCallbackList.beginBroadcast`/`finishBroadcast` must be paired even
     * when a callback throws, or the list refuses every later broadcast.
     */
    private fun emit(instance: Instance, event: String, payloadJson: String) {
        val list = instance.subscribers[event] ?: return
        val n = list.beginBroadcast()
        try {
            for (i in 0 until n) {
                try {
                    list.getBroadcastItem(i).onEvent(instance.handle, event, payloadJson)
                } catch (e: Exception) {
                    Log.w(TAG, "emit($event): a subscriber failed", e)
                }
            }
        } finally {
            list.finishBroadcast()
        }
    }

    private fun runHook(instance: Instance, name: String, payloadJson: String) {
        val fn = instance.hooks[name] ?: return
        val cx = Context.enter()
        try {
            cx.optimizationLevel = -1
            fn.call(cx, instance.scope, instance.scope, arrayOf(payloadJson))
        } catch (e: Throwable) {
            Log.w(TAG, "hook $name threw", e)
        } finally {
            Context.exit()
        }
    }

    private fun parseArgs(argsJson: String?): Any {
        if (argsJson.isNullOrEmpty()) return Context.getUndefinedValue()
        return try {
            // A JSON object becomes an ordinary string; the loaded file parses it. Handing a
            // script a live org.json object would tie the contract to that library.
            argsJson
        } catch (e: Exception) {
            Context.getUndefinedValue()
        }
    }

    private fun errorJson(message: String): String = JSONObject().apply {
        put("error", message)
    }.toString()
}
