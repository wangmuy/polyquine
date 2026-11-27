package io.github.wangmuy.polyquine

import android.content.Context
import android.util.Log
import org.mozilla.javascript.Context as RhinoContext
import org.mozilla.javascript.Function
import org.mozilla.javascript.Scriptable
import org.mozilla.javascript.ScriptableObject
import java.io.File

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

        /**
         * Default assets directory for the *fallback* script path, i.e. when the
         * app that owns the script has not been extracted. It is the dsh app's
         * own asset folder, matching `syncDshAssets` in build.gradle.
         */
        const val DEFAULT_SCRIPTS_ASSET_DIR = "dsh"

        /**
         * Sub-directory (next to a component script, or under the asset dir)
         * whose `*.js` files are evaluated into the scope before the script runs.
         */
        const val LIBRARY_DIR_NAME = "lib"
    }

    private var cx: RhinoContext? = null
    private var scope: Scriptable? = null
    private val pendingBindings = LinkedHashMap<String, Any?>()

    val isLoaded: Boolean get() = cx != null && scope != null

    /** The active Rhino context (non-null after [load]). */
    val rhinoContext: RhinoContext? get() = cx

    /** The active script scope (non-null after [load]). */
    val scriptScope: Scriptable? get() = scope

    /**
     * Load a component script from **assets**, the fallback used when the app
     * that owns it has not been extracted (or was never shipped as one).
     *
     * [assetDir] names the assets sub-directory; it defaults to the dsh app's
     * folder because that is where the scripted components live today. Prefer
     * [loadAppScript] when the owning app is known — only that path pulls in the
     * app's libraries and `dependencies`.
     */
    @JvmOverloads
    fun load(scriptName: String, assetDir: String = DEFAULT_SCRIPTS_ASSET_DIR) {
        val source = appContext.assets.open("$assetDir/$scriptName.js").use {
            it.readBytes().toString(Charsets.UTF_8)
        }
        val libs = assetsLibrarySources(assetDir)
        loadSource(source, scriptName, libraries = libs)
    }

    fun loadFile(file: java.io.File, sourceName: String = file.name) {
        // Scripts unpacked from a Hummer app carry their libraries in a sibling
        // `lib/` directory.
        val libs = fileLibrarySources(file.parentFile?.let { File(it, LIBRARY_DIR_NAME) })
        loadSource(file.readText(Charsets.UTF_8), sourceName, libraries = libs)
    }

    /**
     * Load a script that belongs to a Hummer app, evaluating its own `lib/`
     * directory **and** the `lib/` of every app it declares in
     * `polyapp.json`'s `dependencies`, in dependency-first order.
     *
     * This is how one app's script reaches another app's code. The sandbox is the
     * motivating case: `proot` owns the proot runtime (`lib/ProotRuntime.js` +
     * `lib/TarHelper.js`) and `dsh` declares `"dependencies": ["proot"]`, so the
     * dsh component script can call `ProotRuntime` exactly as if the library were
     * its own.
     *
     * All libraries share the one Rhino scope, which is intentional: there is no
     * module system, so a library defines globals for whoever declared it.
     * Later definitions win, so a dependent app can override a dependency's helper
     * by shipping a library of the same global name.
     */
    fun loadAppScript(context: Context, appName: String, file: File, sourceName: String = file.name) {
        // The load order comes from the resolver; the DFS is the fallback.
        //
        // Two shapes are involved: the resolver thinks in apps, loading needs files. `resolveOrder`
        // returns app names in load order (or null when resolution is unavailable), and the library
        // list is then built by walking that order. Falling back rather than failing matters: a
        // resolver that cannot work must not be able to make an app unlaunchable.
        val order = resolveOrder(context, appName)
        val libs = ArrayList<Pair<String, String>>()
        if (order != null) {
            for (app in order) {
                if (app == appName) continue
                val appRoot = File(HummerAppLoader.getAppsDir(context), app)
                for ((name, src) in fileLibrarySources(File(appRoot, LIBRARY_DIR_NAME))) {
                    libs.add("$app/$name" to src)
                }
            }
        } else {
            val seen = LinkedHashSet<String>()
            collectDependencyLibraries(context, appName, libs, seen)
        }
        // The script's own libraries come last so they see, and can override,
        // everything they depend on.
        libs.addAll(fileLibrarySources(file.parentFile?.let { File(it, LIBRARY_DIR_NAME) }))

        // Any `.dex` the app ships alongside its scripts becomes reachable from
        // `Packages.*`. Most apps have none (their Java dependencies are ordinary Gradle
        // ones already in the APK's dex) and an absent directory is a no-op; see
        // [ExternalDexLoader] for why this is installed per-context rather than globally.
        val appDir = file.parentFile ?: HummerAppLoader.getAppDir(context, appName)
        val dexFiles = ExternalDexLoader.appDexFiles(appDir)

        loadSource(file.readText(Charsets.UTF_8), sourceName, libraries = libs, dexFiles = dexFiles)
    }

    /**
     * The dependency order to load in, or null when the resolver cannot provide one.
     *
     * The returned list is app names, dependencies first, excluding [appName] itself. Diagnostics
     * from the resolver are logged here rather than returned: they describe the graph, not whether
     * this launch can proceed, and a missing service is already visible as an undefined global at
     * the point of use.
     */
    private fun resolveOrder(context: Context, appName: String): List<String>? {
        val result = try {
            DependencyResolver(context).resolve(appName)
        } catch (e: Exception) {
            Log.w(TAG, "resolve('$appName') threw; falling back to the DFS order", e)
            return null
        }
        if (result == null) {
            Log.w(TAG, "resolve('$appName') unavailable; falling back to the DFS order")
            return null
        }
        if (!result.isClean) {
            Log.w(TAG, "resolve('$appName'): pending=${result.pending} missing=${result.missing} " +
                    "conflicts=${result.conflicts}")
        }
        return result.order.filter { it != appName }
    }

    /**
     * Depth-first walk of [appName]'s `dependencies`, appending each app's `lib`
     * sources in post-order (leaf dependencies first). [visited] guards against a
     * dependency cycle, which would otherwise recurse forever.
     */
    private fun collectDependencyLibraries(
        context: Context,
        appName: String,
        out: MutableList<Pair<String, String>>,
        visited: MutableSet<String>,
    ) {
        if (!visited.add(appName)) {
            Log.w(TAG, "ignoring cyclic Hummer app dependency at '$appName'")
            return
        }
        val appDir = HummerAppLoader.getAppDir(context, appName)
        for (dep in readDependencies(appDir)) {
            collectDependencyLibraries(context, dep, out, visited)
            val depLibDir = File(File(appDir.parentFile, dep), LIBRARY_DIR_NAME)
            for ((name, src) in fileLibrarySources(depLibDir)) {
                out.add("$dep/$name" to src)
            }
        }
    }

    /**
     * The `dependencies` array from an app's manifest, or empty.
     *
     * Delegates to [AppManifest] so there is exactly one parser for `polyapp.json` in the process.
     * That matters more than it looks: this function swallows every failure and returns an empty
     * list, so a second, drifting parser would not throw — an app would simply lose its
     * `dependencies` and fail later with "some global is not defined".
     */
    private fun readDependencies(appDir: File): List<String> =
        AppManifest.read(appDir)?.dependencies ?: emptyList()

    /** `(name, source)` pairs for every `*.js` directly under `assets/<dir>/lib/`. */
    private fun assetsLibrarySources(assetDir: String): List<Pair<String, String>> {
        val dir = "$assetDir/$LIBRARY_DIR_NAME"
        val names = try {
            appContext.assets.list(dir)?.filter { it.endsWith(".js") }?.sorted()
        } catch (e: Exception) {
            Log.w(TAG, "cannot list asset script libraries under $dir", e)
            null
        }
        if (names.isNullOrEmpty()) return emptyList()
        return names.mapNotNull { name ->
            try {
                appContext.assets.open("$dir/$name").use {
                    name to it.readBytes().toString(Charsets.UTF_8)
                }
            } catch (e: Exception) {
                Log.e(TAG, "failed to read asset script library $name", e)
                null
            }
        }
    }

    /** `(name, source)` pairs for every `*.js` in [dir] (A-Z), or empty. */
    private fun fileLibrarySources(dir: File?): List<Pair<String, String>> {
        val files = if (dir != null && dir.isDirectory) {
            dir.listFiles { f -> f.isFile && f.name.endsWith(".js") }
        } else {
            null
        }
        if (files.isNullOrEmpty()) return emptyList()
        return files.sortedBy { it.name }.mapNotNull { f ->
            try {
                f.name to f.readText(Charsets.UTF_8)
            } catch (e: Exception) {
                Log.e(TAG, "failed to read script library ${f.name}", e)
                null
            }
        }
    }

    fun putContext(name: String, value: Any?) = put(name, value)

    private fun loadSource(
        source: String,
        sourceName: String,
        libraries: List<Pair<String, String>> = emptyList(),
        dexFiles: List<File> = emptyList(),
    ) {
        // enterContext installs the dx-backed SecurityController that lets
        // JavaAdapter (and `new SomeInterface({...})` / subclassing a Java class)
        // work on ART, where ClassLoader.defineClass cannot load JVM class files.
        val c = DexGeneratedClassLoader.enterContext(appContext)
        cx = c
        c.setInterpretedMode(true)
        c.languageVersion = RhinoContext.VERSION_ES6

        // Must happen on THIS context. Two `Context.enter()` calls on one thread return
        // different objects (measured), so installing the external-dex classloader on a
        // separately-entered context would leave the one actually evaluating the script
        // unable to see the dex — and `Packages.com.foo.Bar` would silently resolve to a
        // lazy package object instead of the class, failing later with a confusing
        // "is not a function". `activate` also registers the dex process-wide so
        // RhinoContextFactory installs it on every later context, which is what makes
        // the script's *functions* work when they are invoked from another context.
        if (dexFiles.isNotEmpty()) {
            ExternalDexLoader.activate(
                appContext,
                c,
                dexFiles,
                File(appContext.codeCacheDir, "external-dex"),
            )
        }

        val sc = c.initStandardObjects(null, true)
        scope = sc
        pendingBindings.forEach { (name, value) -> ScriptableObject.putProperty(sc, name, value) }
        pendingBindings.clear()

        // Common host bridge (component-specific objects are injected by each
        // proxy after load()). Deliberately minimal: anything achievable by
        // calling Android APIs from script belongs in the script (see lib/*.js),
        // not here. In particular there is no proot helper: the sandbox lives in
        // the `proot` Hummer app and is reached through its own libraries.
        put("AndroidBridge", RhinoEngine.AndroidBridge(appContext))
        put("appContext", appContext)
        put("SingletonRegistry", SingletonRegistry)

        // The bridge router, so any app can publish a privilege-free route to its capability for the CLIs.
        //
        // Injected here rather than per-component because it is not component-specific: `apkmodifier`,
        // `dexify`, `clipboard`, `webviews` and `virtdisp` all speak the same protocol, and the router owns
        // the socket and the routing while each app owns only what its methods mean.
        //
        // `registerBridgeHandler(app, fn)` — `fn(method, arg)` gets the method name and its argument as text
        // (or null) and returns a JSON string.
        put("registerBridgeHandler", BridgeRegistrarFunction(this, appContext))

        try {
            // Script libraries first: they define the globals the component
            // script builds on. Pure JS, so business logic stays out of Kotlin.
            for ((name, libSource) in libraries) {
                try {
                    c.evaluateString(sc, libSource, name, 1, null)
                    Log.i(TAG, "loaded script library $name for $sourceName")
                } catch (e: Exception) {
                    // A broken library must not take the whole component down
                    // silently: surface it, then let the component script fail on
                    // its own if it depended on the missing global.
                    Log.e(TAG, "failed to load script library $name", e)
                }
            }
            c.evaluateString(sc, source, sourceName, 1, null)
            Log.i(TAG, "loaded script $sourceName")
        } finally {
            // Do not leave Rhino's thread-local context installed while Hummer's
            // native JS engine renders the page. Re-enter it around callbacks.
            RhinoContext.exit()
        }
    }

    /** Inject an additional host object into the script scope. */
    fun put(name: String, value: Any?) {
        val sc = scope ?: run { pendingBindings[name] = value; return }
        ScriptableObject.putProperty(sc, name, value)
    }

    /**
     * Serialises every entry into [scope].
     *
     * **Rhino scopes are not thread-safe, and the failure is silent.** Measured on
     * device with two threads appending to one script array: 33826 of 40000
     * writes landed, with no exception and no other symptom. A milder, realistic
     * shape — a background drain loop streaming lines while the main thread runs
     * an occasional lifecycle callback — lost 1 of 2200 appends. Both became
     * exact once callers were serialised.
     *
     * This matters because the runtime deliberately has two threads in one scope:
     * `ProotRuntime` delivers `onLine`/`onBytes`/`onExit` from the thread it
     * creates, while the main thread independently calls script callbacks for
     * taps and lifecycle events. Losing an append there means a dropped log line
     * or a missed state update with nothing in logcat to explain it.
     *
     * A lock rather than a redesign: an earlier note claimed cross-context calls
     * were the problem, but measurement showed a function created under one
     * context is callable under another on the same thread (and through
     * `ContextFactory`, verified). Only *concurrent* access breaks, so
     * serialising access is both sufficient and the smallest correct fix.
     */
    private val scopeLock = Any()

    /** Invoke a top-level script function named [name], if defined. */
    fun call(name: String, vararg args: Any?) {
        callReturns(name, *args)
    }

    fun callFunction(function: Function, args: Array<out Any?>): Any? {
        val sc = scope ?: return null
        synchronized(scopeLock) {
            // enterContext (not a bare Context.enter) so JavaAdapter works inside
            // callbacks: a fresh thread-local Context has no SecurityController.
            val c = DexGeneratedClassLoader.enterContext(appContext)
            return try {
                val wrapped = args.map { RhinoContext.javaToJS(it, sc) }.toTypedArray()
                normalizeResult(function.call(c, sc, sc, wrapped))
            } catch (e: Exception) {
                Log.e(TAG, "script callback failed", e); null
            } finally {
                RhinoContext.exit()
            }
        }
    }

    /**
     * Convert a script return value into something the Hummer side can hand back
     * to its own JS engine. Java collections are matched by their **Java** types
     * deliberately: the values arriving here come from `Packages.*` calls in
     * script, so they are `java.util.List`/`Map`, not Kotlin collections.
     */
    @Suppress("PLATFORM_CLASS_MAPPED_TO_KOTLIN")
    /**
     * Convert a Rhino value into something a Kotlin caller can use.
     *
     * The trailing `else` used to be `value.toString()`, which silently stringified anything that
     * was not a primitive or collection. That is wrong for every non-primitive Java object a script
     * returns: an `IBinder` from `new JavaAdapter(Binder, {...})` arrives as a `NativeJavaObject`
     * wrapper, so `ScriptedService.onBind`'s `as? IBinder` never matched and a scripted service
     * could not bind at all — with no error, just a null binder. Measured: the adapter object
     * reached the proxy as the string "org.mozilla.javascript.NativeJavaObject@...".
     *
     * So: unwrap (recursively, since `Wrapper` may nest), then pass the Java object through
     * unchanged. `toString()` is now only the fallback for values that are genuinely neither, which
     * in practice means a Rhino internal nobody asked to return.
     */
    private fun normalizeResult(value: Any?): Any? = when (value) {
        null, is String, is Boolean, is Number -> value
        is org.mozilla.javascript.Undefined -> null
        is org.mozilla.javascript.NativeArray ->
            (0 until value.length.toInt()).map { index -> normalizeResult(value.get(index, value)) }
        is java.util.List<*> -> value.map { item -> normalizeResult(item) }
        is java.util.Map<*, *> ->
            value.entrySet().associate { entry -> entry.key.toString() to normalizeResult(entry.value) }
        // Unwrap and recurse: a Wrapper may hold another Wrapper, and the object inside is what the
        // caller wants (an IBinder, a Cursor, a ParcelFileDescriptor, ...).
        is org.mozilla.javascript.Wrapper -> normalizeResult(value.unwrap())
        // Anything else is a Java object the script produced (a JavaAdapter instance, a
        // Packages-constructed object). Pass it through unchanged — stringifying it is exactly the
        // bug this branch used to cause.
        else -> value
    }

    /** Invoke a top-level script function and return its value (null if absent). */
    fun callReturns(name: String, vararg args: Any?): Any? {
        val sc = scope ?: return null
        // Reading the function and calling it happen under the same lock: the
        // property lookup is itself a scope access, and Rhino's global object is
        // not safe to read while another thread writes it.
        synchronized(scopeLock) {
            val fn = ScriptableObject.getProperty(sc, name)
            if (fn !is Function) return null
            val c = DexGeneratedClassLoader.enterContext(appContext)
            val wrapped = args.map { RhinoContext.javaToJS(it, sc) }.toTypedArray()
            return try {
                fn.call(c, sc, sc, wrapped)
            } catch (e: Exception) {
                Log.e(TAG, "script callback $name failed", e)
                null
            } finally {
                RhinoContext.exit()
            }
        }
    }

    /**
     * Invoke a script function and return the Java object behind Rhino's wrapper, if any.
     *
     * Needed because `callReturns` hands back the raw Rhino value: a `JavaAdapter` instance arrives
     * as a **doubly** wrapped `NativeJavaObject`, so a plain `as? IBinder` in a component proxy
     * matches nothing and the binder is silently dropped. Measured on device:
     *
     *     raw      = NativeJavaObject
     *     unwrap() = NativeJavaObject
     *     unwrap() = adapter1          <- the generated subclass; this is the IBinder
     *
     * Components use this rather than `callReturns` wherever the return value must be a real
     * framework object (`onBind`'s IBinder, `openFile`'s ParcelFileDescriptor, `query`'s Cursor).
     * Callbacks that return primitives are unaffected — unwrapping a primitive is a no-op.
     */
    fun callReturnsUnwrapped(name: String, vararg args: Any?): Any? {
        var v = callReturns(name, *args)
        var guard = 0
        while (v is org.mozilla.javascript.Wrapper && guard++ < 8) {
            val next = v.unwrap()
            if (next === v) break
            v = next
        }
        return v
    }
    /**
     * Drop the scope so the next [load] starts clean.
     *
     * No `RhinoContext.exit()` here: the context is thread-local and Rhino
     * reclaims it, and every entry/exit pair in this class is already balanced
     * around its own work.
     */
    fun close() {
        cx = null
        scope = null
    }
}

/**
 * `registerBridgeHandler(app, fn)` — the script-facing door to [BridgeRouter].
 *
 * A named class rather than an anonymous `object : BaseFunction()` inside `run()`: the anonymous form made Kotlin
 * report "a 'return' expression required" at the override's closing brace, which reads as a signature mismatch
 * and is not one — the override is correct, the nesting is what confused the parser. Naming it also gives the
 * four-line `call` a place to be read on its own.
 */
private class BridgeRegistrarFunction(
    private val executor: ScriptExecutor,
    private val appContext: android.content.Context,
) : org.mozilla.javascript.BaseFunction() {
    override fun call(
        cx: org.mozilla.javascript.Context?,
        scopeIn: org.mozilla.javascript.Scriptable?,
        thisObj: org.mozilla.javascript.Scriptable?,
        args: Array<out Any?>?,
    ): Any? {
        val app = args?.getOrNull(0)?.let { org.mozilla.javascript.Context.toString(it) }
        val fn = args?.getOrNull(1) as? org.mozilla.javascript.Function
        if (app.isNullOrEmpty() || fn == null) return java.lang.Boolean.FALSE

        // **The scope has to be captured here, not looked up at call time.**
        //
        // This used `executor.callFunction`, which reads the executor's own `scope` field. A Provider's executor is
        // closed once its script finishes loading, so that field was null by the time a CLI called — measured:
        // `apkmodifier info` answered `{"ok":false,"message":"handler returned nothing"}` while the app logged
        // `bridge registered from provider: true`. The registration succeeded and every call returned null.
        //
        // `registerJs` captures the scope the function was defined in and enters a Context on the calling thread
        // (the router's accept thread has none), under one process-wide lock — which is also required, because
        // Rhino scopes lose writes silently when two threads share one.
        val registeredScope = scopeIn
        if (registeredScope != null) {
            BridgeRouter.instance().registerJs(
                app,
                registeredScope,
                { DexGeneratedClassLoader.enterContext(appContext) },
                fn,
            )
        } else {
            BridgeRouter.instance().register(app) { method, arg ->
                val result = executor.callFunction(fn, arrayOf<Any?>(method, arg))
                result?.toString() ?: "{\"ok\":false,\"message\":\"handler returned nothing\"}"
            }
        }
        return java.lang.Boolean.TRUE
    }
}