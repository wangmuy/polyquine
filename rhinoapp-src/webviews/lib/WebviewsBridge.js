// The unix-socket bridge: the second transport, for when `content call` is unavailable.
//
// ## Why a second transport at all
//
// `content` is a shell script that invokes `app_process` relatively, so it needs `/system/bin` on PATH.
// Inside the proot sandbox that is only true when the sandbox's "Android commands" switch is on. With
// it off, `content` is unreachable no matter which absolute path is used — and the manager has to keep
// working, because that switch exists precisely to make the sandbox more restricted.
//
// ## Why an abstract socket
//
// `LocalServerSocket(String)` binds in the **abstract** namespace on Android: no filesystem node
// appears, so a path-based client cannot find it. That is why the CLI's socket transport uses perl's
// `IO::Socket::UNIX` with a leading NUL in the name — nothing shipped in the rootfs can connect to an
// abstract socket any other way (`nc -U` takes a path).
//
// ## Why the name is fixed rather than per-install
//
// Abstract names are global to the device. A per-path or per-uid name would let two copies of the app
// bind different names and each think it is the only one.
//
// ## Why it lives in `SingletonRegistry`
//
// A Rhino scope dies with its `ScriptExecutor`, and every `onCreate` builds a new one. A server held
// only in this scope would read as `null` on the second launch while the *socket* was still bound by
// the first, and the re-bind would fail with `Address already in use` — which reads like a socket bug
// rather than a lost reference. `SingletonRegistry` is a Kotlin object, so the reference survives.

var WebviewsBridge = (function () {

    var TAG = "WebviewsBridge";

    /** The abstract name the CLI connects to. Kept in sync with `assets/webviews`. */
    var ABS_NAME = "polyquine-webviews";

    /** Where the registry keeps the server, so a second `onCreate` finds it. */
    var HANDLE_KEY = "webviews-bridge-server";

    /** The accept loop's thread, kept for the same reason as the server. */
    var THREAD_KEY = "webviews-bridge-thread";

    var mServer = null;
    var mThread = null;

    /**
     * The `Context` the router handler needs.
     *
     * `dispatch` takes one because `Webviews.create` needs it, and the router calls the handler from its own
     * accept thread with no context of its own. Cached from `start(ctx)`, which every caller already passes.
     */
    var APP_CTX = null;

    function log(msg) {
        Packages.android.util.Log.i(TAG, String(msg));
    }

    function s(v) {
        return v == null ? "" : String(v);
    }

    function describe(t) {
        if (t == null) return "null";
        try {
            if (t.getMessage != null) return String(t.getClass().getName()) + ": " + String(t.getMessage());
        } catch (e) { }
        return String(t);
    }

    /** Start the bridge, or report that it is already up. */
    function start(ctx) {
        APP_CTX = ctx;
        var existing = null;
        try { existing = SingletonRegistry.get(HANDLE_KEY); } catch (e) { existing = null; }
        if (existing != null) {
            mServer = existing;
            return { ok: true, alreadyRunning: true, name: ABS_NAME };
        }
        if (mServer != null) {
            return { ok: true, alreadyRunning: true, name: ABS_NAME };
        }

        try {
            mServer = new Packages.android.net.LocalServerSocket(ABS_NAME);
            try { SingletonRegistry.put(HANDLE_KEY, mServer); } catch (eReg) { }
            log("bridge listening (abstract) on " + ABS_NAME);
        } catch (e) {
            // Already bound means an earlier instance is serving, which is what a caller wants.
            var msg = describe(e);
            if (msg.indexOf("Address already in use") >= 0) {
                log("bridge already bound by an earlier instance; reusing it");
                return { ok: true, alreadyRunning: true, name: ABS_NAME };
            }
            log("start failed: " + msg);
            mServer = null;
            return { ok: false, reason: "bind-failed", message: msg };
        }

        // A descriptor next to the pid tells a caller *why* a socket call failed, without having to
        // guess between "not started" and "started but wedged".
        writeDescriptor(ctx);

        var server = mServer;
        mThread = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                while (true) {
                    var conn = null;
                    try {
                        conn = server.accept();
                        handle(ctx, conn);
                    } catch (eAccept) {
                        if (server.isClosed()) break;
                        log("accept failed: " + describe(eAccept));
                    } finally {
                        if (conn != null) { try { conn.close(); } catch (eC) { } }
                    }
                }
            }
        }));
        mThread.setDaemon(true);
        mThread.start();
        try { SingletonRegistry.put(THREAD_KEY, mThread); } catch (eT) { }

        // Join the shared router as well as keeping this app's own socket. Both doors reach the same `dispatch`,
        // so a WebView created over one is visible over the other — the point of sharing the table.
        //
        // Not `instead of`: `virtdisp`'s socket is load-bearing and the other capabilities are being moved one at
        // a time, so removing this one now would be a bigger change than the problem it solves.
        var onRouter = registerOnRouter();

        return { ok: true, alreadyRunning: false, name: ABS_NAME, onRouter: onRouter };
    }

    function stop() {
        var server = mServer;
        try { server = SingletonRegistry.get(HANDLE_KEY); } catch (e) { }
        if (server != null) { try { server.close(); } catch (eC) { } }
        mServer = null;
        mThread = null;
        try { SingletonRegistry.put(HANDLE_KEY, null); } catch (e1) { }
        try { SingletonRegistry.put(THREAD_KEY, null); } catch (e2) { }
        log("bridge stopped");
    }

    /** `/root/.webviews/bridge.json`, readable from inside the sandbox. */
    function writeDescriptor(ctx) {
        try {
            var dir = new java.io.File(new java.io.File(ctx.getFilesDir(), "proot_home"), ".webviews");
            if (!dir.isDirectory()) dir.mkdirs();
            var f = new java.io.File(dir, "bridge.json");
            var obj = new org.json.JSONObject();
            obj.put("abstract", ABS_NAME);
            obj.put("pid", android.os.Process.myPid());
            var w = new java.io.FileWriter(f);
            w.write(obj.toString());
            w.close();
            log("descriptor written: " + f.getAbsolutePath());
        } catch (e) {
            log("descriptor write failed: " + describe(e));
        }
    }

    /**
     * One request, one reply.
     *
     * The framing is deliberately trivial — `<method>\t<json>\n` in, `<json>\n` out — because both ends
     * are first-party and a richer protocol would only be more to get wrong. `content call` is a
     * method-name-plus-JSON-argument call, and this mirrors it so the two transports are
     * interchangeable from the CLI's point of view.
     */
    function handle(ctx, conn) {
        var reader = null;
        var out = null;
        try {
            reader = new java.io.BufferedReader(
                new java.io.InputStreamReader(conn.getInputStream(), "UTF-8"));
            var line = reader.readLine();
            if (line == null) return;

            var text = s(line);
            var tab = text.indexOf("\t");
            var method = tab >= 0 ? text.substring(0, tab) : text;
            var arg = tab >= 0 ? text.substring(tab + 1) : "";

            var reply = dispatch(ctx, method, arg);

            out = conn.getOutputStream();
            out.write(new java.lang.String(JSON.stringify(reply) + "\n").getBytes("UTF-8"));
            out.flush();
        } catch (e) {
            log("handle failed: " + describe(e));
        } finally {
            if (reader != null) { try { reader.close(); } catch (e4) { } }
            if (out != null) { try { out.close(); } catch (e5) { } }
        }
    }

    /**
     * Route a method to the same table the provider uses.
     *
     * Sharing that table is the point: a WebView created over one transport is visible over the other,
     * because both reach the one `Webviews` module.
     */
    function dispatch(ctx, method, arg) {
        var opts = {};
        if (s(arg).length > 0) {
            try {
                var parsed = JSON.parse(s(arg));
                opts = parsed == null ? {} : parsed;
            } catch (eParse) {
                return { ok: false, reason: "bad-arg",
                    message: "bad JSON argument: " + describe(eParse) };
            }
        }
        var m = s(method);
        try {
            if (m === "create") return Webviews.create(ctx, opts.name, opts.url);
            if (m === "list") return { ok: true, webviews: Webviews.list() };
            if (m === "destroy") return Webviews.destroy(ctx, opts.name);
            if (m === "app-pid") {
                return { ok: true, pid: Packages.android.os.Process.myPid() };
            }
            if (m === "status") {
                return { ok: true, count: Webviews.count(), sidePx: Webviews.SIDE_PX };
            }
            return { ok: false, reason: "unknown-method",
                message: "unknown method '" + m + "'" };
        } catch (e) {
            log("dispatch " + m + " threw: " + describe(e));
            return { ok: false, reason: "threw", message: describe(e) };
        }
    }

    /**
     * Publish `create` / `list` / `destroy` / `app-pid` / `status` on the shared bridge router.
     *
     * ## Why this replaces the app's own socket
     *
     * This file used to bind its own abstract socket, `polyquine-webviews`. That works, but it means the number of
     * listening sockets grows with the number of capabilities — `clipboard`, `virtdisp` and this one each had a
     * name, a serve loop and a place in `polyquine-clis`, and every new capability would add one more.
     *
     * `BridgeRouter` is one listener that routes by the `app` field, so this capability joins it instead of
     * adding a fourth. The request framing changes from `<method>\t<json>` to a JSON object carrying `app`; the
     * operations do not, which is why `dispatch` is shared between the two doors.
     *
     * The old socket is **not** removed by this change: `virtdisp`'s is load-bearing (a display outlives the
     * call), and migrating the remaining ones is a separate decision with no user-visible benefit yet.
     */
    function registerOnRouter() {
        try {
            if (typeof registerBridgeHandler !== "function") {
                log("router unavailable: host has no registerBridgeHandler");
                return false;
            }
            var ok = registerBridgeHandler("webviews", function (method, arg) {
                // The router hands `arg` over as text, which is exactly what `dispatch` already parses.
                try {
                    // `APP_CTX` is set by `start()`. When the router call arrives before any window has opened,
                    // it is null and `Webviews.create` would throw deep inside — measured as the reply
                    // `{"ok":false,"message":"handler returned nothing"}` because the throw was swallowed by the
                    // router's own guard. Naming the cause is the difference between "open the app once" and
                    // "this CLI is broken".
                    if (APP_CTX == null) {
                        return JSON.stringify({
                            ok: false,
                            reason: "no-context",
                            message: "the webviews app has not been opened yet; open it once so it can start its bridge",
                        });
                    }
                    return JSON.stringify(dispatch(APP_CTX, method, arg));
                } catch (eCall) {
                    // A throw here would reach the router as a generic "handler-threw"; naming the step is more
                    // useful, because a `dispatch` failure and a serialisation failure look identical from outside.
                    log("router call " + method + " failed: " + describe(eCall)
                        + " [ctx=" + (APP_CTX != null) + "]");
                    return JSON.stringify({ ok: false, reason: "threw", message: describe(eCall) });
                }
            });
            log("registered on the shared router: " + ok);
            return ok === true;
        } catch (e) {
            log("router registration failed: " + describe(e));
            return false;
        }
    }

    /**
     * The dispatch, exposed so `provider.js` can register the same handler the socket does.
     *
     * Without this, `webviews` was registered only from the Activity — so a CLI on a device where the app had not
     * been opened answered `no handler registered for 'webviews'`, and the launcher's prewarm had no way in
     * (it only knows about providers).
     */
    function dispatchFor(ctx, method, arg) {
        return JSON.stringify(dispatch(ctx, method, arg));
    }

    return {
        start: start,
        stop: stop,
        ABS_NAME: ABS_NAME,
        registerOnRouter: registerOnRouter,
        dispatchFor: dispatchFor,
    };
})();
