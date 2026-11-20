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

        return { ok: true, alreadyRunning: false, name: ABS_NAME };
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

    return { start: start, stop: stop, ABS_NAME: ABS_NAME };
})();
