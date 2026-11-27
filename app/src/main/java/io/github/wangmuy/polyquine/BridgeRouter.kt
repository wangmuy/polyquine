package io.github.wangmuy.polyquine

import android.util.Log
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * One unix-socket listener that every bridged CLI talks to, routed by app name.
 *
 * ## Why one listener rather than one per app
 *
 * Each CLI needs to reach a capability that lives in an app process. Until now each capability that wanted a
 * privilege-free route published **its own** abstract socket — `polyquine-clipboard`, `polyquine-webviews`,
 * `polyquine-virtdisp` — which means the number of listening sockets grows with the number of capabilities, and
 * every new one needs a name, a serve loop and a place in `polyquine-clis`.
 *
 * Routing by a field the request already carries costs one switch: the provider path has always passed
 * `--extra app:s:<name>`, so the socket path can send the same `app` in its JSON line. One listener, one name,
 * one place to look when something is wrong.
 *
 * ## Why Kotlin and not the app's own JS
 *
 * A socket server has to outlive the Rhino scope, which is why `Virtdisp.js` already parks its `bridgeServer` in
 * [SingletonRegistry]. If each app started its own server the "one listener" property would be violated by
 * construction. So the socket lives here, and apps register a JS handler with it.
 *
 * ## The wire format
 *
 * One JSON line in, one JSON line out — the same shape the existing sockets already use, so a client does not
 * need to know which one it is talking to.
 *
 *     -> {"app":"apkmodifier","method":"info","arg":{...}}
 *     <- {"ok":true,...}          the handler's own reply, passed through untouched
 *     <- {"ok":false,"reason":"unknown-app","message":"..."}
 *
 * A reply carrying `ok:false` is the *handler's* answer and is passed through as-is; the router only invents a
 * reply when it cannot find a handler. That distinction matters: "the app is not registered" is a transport
 * fact, and a caller that reads it as "the capability failed" would look in the wrong place.
 */
class BridgeRouter private constructor() {

    /** A registered capability: takes the request's `arg` (already a JSON string or null), returns a JSON string. */
    fun interface Handler {
        fun handle(method: String, arg: String?): String
    }

    /**
     * One lock for every handler call, process-wide.
     *
     * Rhino scopes are not thread-safe and the failure is **silent**: measured elsewhere in this project, two
     * threads appending to one scope lost 6174 of 40000 writes with no exception. The router's accept thread and
     * whatever thread registered the handler can both reach the same scope, so every call is serialised here —
     * `ScriptExecutor.callFunction` does the same for its own paths, and this is the equivalent for handlers
     * registered from any scope.
     */
    private val handlerLock = Any()

    /**
     * Register a handler that is a Rhino function.
     *
     * Separate from [register] because a JS function needs three things the plain interface does not: a
     * `Context` entered on the calling thread, a `Scriptable` scope, and the lock above.
     *
     * **The scope is captured at registration, not looked up later.** It used to go through
     * `ScriptExecutor.callFunction`, which reads the executor's own `scope` field — and a provider's executor is
     * closed when its script finishes loading, so that field was null by the time a CLI called. Measured:
     * `apkmodifier info` answered `{"ok":false,"message":"handler returned nothing"}` while the app logged
     * `bridge registered from provider: true` — the registration worked and every call returned null.
     */
    fun registerJs(
        app: String,
        scope: org.mozilla.javascript.Scriptable,
        contextProvider: () -> org.mozilla.javascript.Context,
        fn: org.mozilla.javascript.Function,
    ) {
        register(app) { method, arg ->
            synchronized(handlerLock) {
                val c = contextProvider()
                try {
                    val wrapped = arrayOf<Any?>(
                        org.mozilla.javascript.Context.javaToJS(method, scope),
                        org.mozilla.javascript.Context.javaToJS(arg, scope),
                    )
                    val result = fn.call(c, scope, scope, wrapped)
                    when (result) {
                        null -> "{\"ok\":false,\"message\":\"handler returned nothing\"}"
                        is org.mozilla.javascript.Undefined ->
                            "{\"ok\":false,\"message\":\"handler returned nothing\"}"
                        else -> org.mozilla.javascript.Context.toString(result)
                    }
                } catch (e: Throwable) {
                    Log.e(TAG, "handler for '$app' threw", e)
                    "{\"ok\":false,\"reason\":\"handler-threw\",\"message\":\"$app.$method raised: $e\"}"
                } finally {
                    org.mozilla.javascript.Context.exit()
                }
            }
        }
    }

    private val handlers = ConcurrentHashMap<String, Handler>()
    private val running = AtomicBoolean(false)

    /**
     * The bound server, held as `Any` and driven through reflection.
     *
     * `android.net.LocalServerSocket` is **not** in the public SDK, so naming the type does not compile even
     * though it exists at runtime — `Virtdisp.js` reaches it through `Packages.*`, which is the same class.
     * Reflection keeps this source compilable without adding a `compileOnly` stub for a hidden type.
     */
    @Volatile
    private var server: Any? = null

    private val serverClass: Class<*> = Class.forName("android.net.LocalServerSocket")
    private val acceptMethod = serverClass.getMethod("accept")
    private val closeMethod = serverClass.getMethod("close")

    @Volatile
    private var acceptThread: Thread? = null

    /** Register (or replace) the handler for [app]. Called when an app's script loads. */
    fun register(app: String, handler: Handler) {
        handlers[app] = handler
        Log.i(TAG, "registered bridge handler: $app (total ${handlers.size})")
        ensureServing()
    }

    fun unregister(app: String) {
        handlers.remove(app)
        Log.i(TAG, "unregistered bridge handler: $app")
    }

    /** The apps that currently have a handler, for diagnosis. */
    fun registered(): List<String> = handlers.keys.sorted()

    /**
     * Start accepting, once.
     *
     * Called on registration rather than on first request, because the socket must exist before a CLI looks for
     * it — a lazy bind would make the first call after every app start report "nobody is listening", which is
     * precisely the confusion this router removes.
     */
    private fun ensureServing() {
        if (!running.compareAndSet(false, true)) return
        try {
            val s = serverClass.getConstructor(String::class.java).newInstance(ABSTRACT_NAME)
            server = s
            val t = Thread({
                while (running.get()) {
                    var conn: Any? = null
                    try {
                        conn = acceptMethod.invoke(s)
                        handleConnection(conn)
                    } catch (e: Throwable) {
                        if (!running.get()) break
                        Log.w(TAG, "accept failed: $e")
                    } finally {
                        try { conn?.let { it.javaClass.getMethod("close").invoke(it) } } catch (_: Throwable) { }
                    }
                }
            }, "polyquine-bridge-router")
            t.isDaemon = true
            acceptThread = t
            t.start()
            Log.i(TAG, "bridge router listening on $ABSTRACT_NAME")
        } catch (e: Throwable) {
            running.set(false)
            Log.e(TAG, "bridge router could not bind $ABSTRACT_NAME: $e")
        }
    }

    /**
     * Serve one request.
     *
     * `conn` is an `android.net.LocalSocket`, **not** a `java.net.Socket` — the two are unrelated types, and
     * casting the first to the second throws `ClassCastException` on every accept (measured: the client connected
     * fine and then timed out, because the server had thrown before reading). Its streams therefore come from
     * reflection, the same way `Virtdisp.js` reaches the class.
     */
    private fun handleConnection(conn: Any) {
        var reader: BufferedReader? = null
        var out: OutputStream? = null
        try {
            val connClass = conn.javaClass
            val input = connClass.getMethod("getInputStream").invoke(conn) as java.io.InputStream
            val output = connClass.getMethod("getOutputStream").invoke(conn) as OutputStream
            reader = BufferedReader(InputStreamReader(input, Charsets.UTF_8))
            val line = reader.readLine() ?: return
            val reply = dispatch(line)
            out = output
            out.write((reply + "\n").toByteArray(Charsets.UTF_8))
            out.flush()
        } catch (e: Throwable) {
            Log.w(TAG, "connection failed: $e")
        } finally {
            try { reader?.close() } catch (_: Throwable) { }
            try { out?.close() } catch (_: Throwable) { }
        }
    }

    /**
     * Route one request line.
     *
     * Kept free of I/O so it can be reasoned about (and tested) on its own: parse, find the handler, call it,
     * pass its answer through.
     */
    fun dispatch(requestLine: String): String {
        val req = try {
            org.json.JSONObject(requestLine)
        } catch (e: Throwable) {
            return error("bad-request", "not a JSON object: $e")
        }

        val app = req.optString("app", "")
        if (app.isEmpty()) return error("bad-request", "the request must name an app")

        val handler = handlers[app]
            ?: return error(
                "unknown-app",
                "no handler registered for '$app'; registered: ${registered().ifEmpty { listOf("none") }.joinToString(", ")}",
            )

        val method = req.optString("method", "")
        if (method.isEmpty()) return error("bad-request", "the request must name a method for '$app'")

        // `arg` is passed through as text, not parsed: the handler owns its own argument shape, and re-encoding a
        // nested object here would be a second serialisation of the same fact.
        val arg: String? = when {
            !req.has("arg") -> null
            req.isNull("arg") -> null
            else -> req.opt("arg")?.toString()
        }

        return try {
            handler.handle(method, arg)
        } catch (e: Throwable) {
            // A throw in a handler is the app's problem, and saying so is more useful than a generic failure: the
            // caller can tell "the capability raised" from "the transport did not reach it".
            error("handler-threw", "$app.$method raised: $e")
        }
    }

    private fun error(reason: String, message: String): String =
        org.json.JSONObject().put("ok", false).put("reason", reason).put("message", message).toString()

    private fun shutdown() {
        running.set(false)
        try { server?.let { closeMethod.invoke(it) } } catch (_: Throwable) { }
        server = null
        acceptThread = null
    }

    companion object {
        private const val TAG = "PolyquineBridge"

        /** The one abstract name. `LocalServerSocket(String)` binds in the abstract namespace, so no file node. */
        const val ABSTRACT_NAME = "polyquine-bridge"

        private const val KEY = "polyquine-bridge-router"

        /** The process-wide router. Created on first use; the socket outlives every Rhino scope. */
        @JvmStatic
        fun instance(): BridgeRouter = SingletonRegistry.getOrPut(KEY) { BridgeRouter() }

        /** For tests: drop the router and its socket. */
        @JvmStatic
        fun resetForTest() {
            SingletonRegistry.get<BridgeRouter>(KEY)?.shutdown()
            SingletonRegistry.remove(KEY)
        }
    }
}
