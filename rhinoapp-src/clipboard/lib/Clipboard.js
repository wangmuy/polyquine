// lib/Clipboard.js
// Write-and-paste clipboard access, from a privileged process.
//
// ## Why this is a client library
//
// The work happens in `host/handler.js`, which runs inside a Shizuku `UserService` (uid 0). Reading
// the clipboard back needs that identity: since Android 10 a background app cannot verify its own
// write, and verification is the entire point here.
//
// ## The contract this library refuses to break
//
// **No method returns clipboard content.** Replies carry success, size, and a fingerprint — never the
// text. That is not caution, it is the design: a caller is an agent, and handing it whatever the user
// copied would mean handing it passwords and OTPs. There is deliberately no `get`.
//
// ## Binding
//
// Same shape as `Virtdisp.js`, for the same reason documented there: `Shizuku.bindUserService`
// delivers its callback on the **main thread**, so waiting for the binder on that thread deadlocks.
// `ensureBound` therefore never waits — a first call is expected to report "not ready yet".

var Clipboard = (function () {
    /** Where the handler lives, relative to this app's directory. */
    var HANDLER_REL = "host/handler.js";
    /** Tag used by UserServiceBinder; must be stable across calls so the service is reused. */
    var TAG = "clipboard";

    var svc = null;
    var handle = -1;
    var binding_ = null;

    /**
     * Abstract socket name the CLI connects to.
     *
     * An agent inside the sandbox is a *shell* user: `rish -c` runs commands, it cannot call a Binder
     * method. So the only transport that reaches this app from there is a socket, which is the same
     * reason `virtdisp` has one. Fixed name rather than path-derived: abstract names are global to
     * the device, so a per-path name would let two installs bind different names and confuse each
     * other.
     */
    var BRIDGE_ABS_NAME = "polyquine-clipboard";
    var bridgeServer = null;
    var bridgeThread = null;

    function s(x) {
        if (x === null || x === undefined) return "";
        return String(x);
    }

    function log(msg) {
        try { host.log("[clipboard] " + s(msg)); } catch (e) { }
    }

    function appDir(ctx) {
        var f = new java.io.File(ctx.getFilesDir(), "polyapps/clipboard");
        return f;
    }

    function handlerPath(ctx) {
        return new java.io.File(appDir(ctx), HANDLER_REL).getAbsolutePath();
    }

    function shizukuReady() {
        try {
            return Packages.rikka.shizuku.Shizuku.pingBinder() &&
                Packages.rikka.shizuku.Shizuku.checkSelfPermission() ===
                    Packages.android.content.pm.PackageManager.PERMISSION_GRANTED;
        } catch (e) {
            return false;
        }
    }

    /**
     * Start binding (or return the service if already connected), without blocking.
     *
     * Never waits — see the header. Returns null when the binder has not arrived yet, which a caller
     * should report as "not ready" rather than as a failure.
     */
    function ensureBound(ctx) {
        if (svc != null && handle >= 0) return svc;
        if (!shizukuReady()) {
            log("ensureBound: Shizuku is not granted");
            return null;
        }
        try {
            var keeper = Packages.io.github.wangmuy.polyquine.UserServiceBinder;
            var binding = keeper.INSTANCE.request(ctx, TAG, 1);
            if (binding == null) {
                log("ensureBound: UserServiceBinder.request returned null");
                return null;
            }
            binding_ = binding;
            var stub = binding.service.get();
            if (stub == null) {
                // Still binding. Not an error: the callback has not run yet.
                return null;
            }
            var h = Number(stub.load(handlerPath(ctx), "main", "{}"));
            if (h < 0) {
                log("ensureBound: handler failed to load at " + handlerPath(ctx));
                keeper.INSTANCE.unbind(TAG, false);
                binding_ = null;
                return null;
            }
            svc = stub;
            handle = h;
            log("ensureBound: handle=" + handle);
            return svc;
        } catch (e) {
            log("ensureBound failed: " + s(e));
            return null;
        }
    }

    /** Transport state of the binding, for error messages. */
    function bindState() {
        try {
            return s(Packages.io.github.wangmuy.polyquine.UserServiceBinder.INSTANCE.stateOf(TAG));
        } catch (e) {
            return "unknown";
        }
    }

    function invoke(ctx, fn, args) {
        var service = ensureBound(ctx);
        if (service == null) {
            return { ok: false, message: "clipboard service not ready (" + bindState() + ")" };
        }
        try {
            var raw = service.invoke(handle, fn, JSON.stringify(args || {}));
            if (raw === null || raw === undefined) {
                return { ok: false, message: "no reply from the clipboard service" };
            }
            return JSON.parse(String(raw));
        } catch (e) {
            return { ok: false, message: s(e) };
        }
    }

    /**
     * Start the CLI-facing socket bridge.
     *
     * `LocalServerSocket(String)` binds in the **abstract** namespace on Android and creates no file
     * node — measured for virtdisp: the directory stayed empty while "listening" was logged. The
     * descriptor file therefore names the abstract socket, and the CLI connects with `"\0" + name`.
     */
    function startBridge(ctx) {
        if (bridgeServer != null) return { ok: true, alreadyRunning: true };
        try {
            bridgeServer = new Packages.android.net.LocalServerSocket(BRIDGE_ABS_NAME);
            log("bridge listening (abstract) on " + BRIDGE_ABS_NAME);
        } catch (e) {
            log("startBridge failed: " + s(e));
            bridgeServer = null;
            return { ok: false, message: s(e) };
        }
        var server = bridgeServer;
        bridgeThread = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                while (true) {
                    var conn = null;
                    try {
                        conn = server.accept();
                        handleBridgeConnection(ctx, conn);
                    } catch (e2) {
                        if (server.isClosed()) break;
                        log("bridge accept failed: " + s(e2));
                    } finally {
                        if (conn != null) { try { conn.close(); } catch (e3) { } }
                    }
                }
            },
        }));
        bridgeThread.setName("clipboard-bridge");
        bridgeThread.setDaemon(true);
        bridgeThread.start();
        return { ok: true, abstract: BRIDGE_ABS_NAME };
    }

    /** Read one JSON line, dispatch it, write one JSON line back. */
    function handleBridgeConnection(ctx, conn) {
        var reader = null;
        var out = null;
        try {
            reader = new java.io.BufferedReader(
                new java.io.InputStreamReader(conn.getInputStream(), "UTF-8"));
            var line = reader.readLine();
            if (line == null) return;
            var req = new org.json.JSONObject(s(line));
            var op = req.optString("op");
            var reply;
            // Reply shape mirrors the synchronous API, so the CLI and an in-app caller cannot drift.
            var args = {};
            if (req.has("text")) args.text = req.optString("text");
            if (req.has("timeoutMs")) args.timeoutMs = req.optInt("timeoutMs", 400);
            if (req.has("method")) args.method = req.optString("method");
            if (op === "status") {
                reply = JSON.parse(status({}));
            } else if (op === "put") {
                reply = JSON.parse(put(args));
            } else if (op === "paste") {
                reply = JSON.parse(paste(args));
            } else if (op === "putPaste") {
                reply = JSON.parse(putPaste(args));
            } else if (op === "replace") {
                reply = JSON.parse(replace(args));
            } else {
                reply = { ok: false, message: "unknown op: " + op };
            }
            out = conn.getOutputStream();
            out.write(new java.lang.String(JSON.stringify(reply) + "\n").getBytes("UTF-8"));
            out.flush();
        } catch (e) {
            log("handleBridgeConnection failed: " + s(e));
        } finally {
            if (reader != null) { try { reader.close(); } catch (e4) { } }
            if (out != null) { try { out.close(); } catch (e5) { } }
        }
    }

    function stopBridge() {
        try { if (bridgeServer != null) bridgeServer.close(); } catch (e) { }
        bridgeServer = null;
        bridgeThread = null;
    }

    return {
        /** Absolute path of the handler, for diagnostics. */
        handlerPath: handlerPath,
        bindState: bindState,
        /** Start binding without waiting. Returns the service, or null when it has not arrived. */
        ensureBound: ensureBound,
        /** Start the CLI-facing socket bridge. */
        startBridge: startBridge,
        stopBridge: stopBridge,

        /**
         * Whether the clipboard is writable and verifiable right now.
         *
         * Writes a harmless probe token and reads it back. Does not report the token.
         */
        status: function (ctx) {
            return invoke(ctx, "status", {});
        },

        /**
         * Write `text` and confirm it landed.
         *
         * The reply has `confirmed` and a `fingerprint`; the text itself is not echoed back.
         */
        put: function (ctx, text, opts) {
            var a = opts || {};
            a.text = text;
            return invoke(ctx, "put", a);
        },

        /**
         * Paste the current clipboard into the focused editor.
         *
         * `method` reports `paste_key` or `ctrl_v`. A caller that needs to know an editor consumed it
         * must read the tree — key acceptance is not the same as consumption.
         */
        paste: function (ctx, opts) {
            return invoke(ctx, "paste", opts || {});
        },

        /**
         * Write then paste. Preferred over two calls: the window for the user to copy something else
         * in between is smaller.
         */
        putPaste: function (ctx, text, opts) {
            var a = opts || {};
            a.text = text;
            return invoke(ctx, "putPaste", a);
        },

        /**
         * Select-all then paste — replace the editor's content rather than append to it.
         */
        replace: function (ctx, text, opts) {
            var a = opts || {};
            a.text = text;
            return invoke(ctx, "replace", a);
        },
    };
})();
