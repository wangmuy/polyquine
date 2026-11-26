// lib/Virtdisp.js
// Create and own a virtual Android display, from a privileged process.
//
// ## Where the work happens
//
// Not here. `DisplayManager.createVirtualDisplay` needs signature-level permissions
// (`CAPTURE_VIDEO_OUTPUT` `prot=signature`, `ADD_TRUSTED_DISPLAY` `prot=signature|role` — measured),
// which an app uid cannot hold. So this library is a **client**: it asks a privileged process to
// load `host/handler.js` and forwards calls to it.
//
// That process is a Shizuku `UserService` running `KeepAliveService`, which hosts the handler in a
// Rhino scope. The handler is the code an agent can rewrite; this file and the Kotlin launcher are
// the parts it cannot.
//
// ## Why the handler is not inlined here
//
// The handler must run in the privileged process, in its own Rhino scope, and survive across many
// calls from here. Inlining it would mean shipping it to that process on every call, which is the
// same thing with more moving parts — except the file could not be edited independently.
//
// ## Degrading
//
// Every entry point returns `{ok:false, message}` when the privileged process is not reachable,
// rather than throwing. A missing capability must not break a caller that only wanted to know
// whether it exists.

var Virtdisp = (function () {

    var TAG = "Virtdisp";

    /** Where the handler lives, relative to this app's directory. */
    var HANDLER_REL = "host/handler.js";

    /** Abstract-namespace name the CLI connects to. Must match `SOCK_ABS` in assets/virtdisp. */
    var BRIDGE_ABS_NAME = "polyquine-virtdisp";

    /** Bounded because the privileged process may be starting up or gone. */
    var BIND_TIMEOUT_MS = 6000;

    /**
     * The bound service, cached.
     *
     * Cleared by [reset] when a call fails: a stale binder must not make every later call fail with
     * the same message, and re-binding is cheap compared to being wrong.
     */
    var svc = null;
    var handle = -1;

    function s(v) { return String(v); }

    function log(msg) {
        Packages.android.util.Log.i(TAG, s(msg));
    }

    function appDir(ctx) {
        return new java.io.File(new java.io.File(ctx.getFilesDir(), "polyapps"), "virtdisp");
    }

    /** Absolute path of the handler file inside this app's extracted directory. */
    function handlerPath(ctx) {
        return new java.io.File(appDir(ctx), HANDLER_REL).getAbsolutePath();
    }

    /**
     * Whether Shizuku is usable at all, so a caller can distinguish the reasons.
     *
     * `ShizukuHelper.permissionState()` returns an **object** (`{state: "granted"}`, or
     * `"no-binder"` / `"denied"` / `"denied-permanent"`), not a string. Comparing it to `"granted"`
     * is always false — measured: the page reported "Shizuku granted: no" while `dumpsys package`
     * showed `API_V23: granted=true`.
     */
    function shizukuReady() {
        if (typeof ShizukuHelper === "undefined" || !ShizukuHelper) return false;
        try {
            var st = ShizukuHelper.permissionState();
            return (st && st.state) === "granted";
        } catch (e) {
            return false;
        }
    }

    /**
     * Start binding (or return the service if already connected), without blocking.
     *
     * The bind is **Kotlin** (`UserServiceBinder`): `Shizuku.bindUserService` delivers its callback
     * on the **main thread**, which is also the thread this runs on, so waiting for it here would
     * time out every time. Measured: the privileged process started as root and
     * `send binder to moe.shizuku.privileged.api` appeared in the log, then a 15 s timeout with no
     * binder — because the thread the callback needed was the one blocked waiting.
     *
     * So this never waits. It issues the request, and if the binder has already arrived it loads the
     * handler; otherwise it returns null and the caller retries later. A first call is expected to
     * report "not ready yet" — that is the honest answer, not an error.
     */
    function ensureBound(ctx) {
        // Liveness first: a cached stub can outlive the process behind it. `pingBinder()` is the
        // honest check — a dead binder still exists as an object, so `svc != null` alone would keep
        // returning a corpse and every call would fail with a remote exception instead of rebinding.
        if (svc != null && handle >= 0) {
            var alive = false;
            try { alive = svc.asBinder().pingBinder(); } catch (ePing) { alive = false; }
            if (alive) return svc;
            log("ensureBound: cached stub is dead, rebinding");
            svc = null;
            handle = -1;
            try { Packages.io.github.wangmuy.polyquine.UserServiceBinder.INSTANCE.unbind("virtdisp", false); } catch (eUn) { }
        }
        if (!shizukuReady()) {
            log("ensureBound: Shizuku is not granted");
            return null;
        }
        try {
            var keeper = Packages.io.github.wangmuy.polyquine.UserServiceBinder;
            var binding = keeper.INSTANCE.request(ctx, "virtdisp", 1);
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
                keeper.INSTANCE.unbind("virtdisp", false);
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
            return s(Packages.io.github.wangmuy.polyquine.UserServiceBinder.INSTANCE.stateOf("virtdisp"));
        } catch (e) {
            return "unknown";
        }
    }

    function reset() {
        try {
            Packages.io.github.wangmuy.polyquine.UserServiceBinder.INSTANCE.unbind("virtdisp", false);
        } catch (e) { log("reset: unbind failed: " + s(e)); }
        binding_ = null;
        svc = null;
        handle = -1;
    }
    function reset() {
        svc = null;
        handle = -1;
    }

    /** Whether the privileged process can be reached right now. */
    function available(ctx) {
        if (!shizukuReady()) return false;
        return ensureBound(ctx) != null;
    }

    /**
     * One request/response exchange with the handler.
     * Returns the parsed JSON object, or `{ok:false, message}`.
     *
     * The bind is asynchronous, so a **first** call legitimately reports "not ready yet" while the
     * privileged process starts. That is reported as `retry: true` rather than as a failure, so a
     * caller knows waiting is the right response — and it never waits here, because the thread that
     * would wait is the one `onServiceConnected` needs.
     *
     * The retry loop covers a different case: a process that connected and then died. The second
     * attempt re-requests the binding; a second failure is reported rather than looped.
     */
    /** True when the caller is the UI thread, where blocking would starve the bind callback. */
    function onMainThread() {
        try {
            return java.lang.Thread.currentThread() ===
                android.os.Looper.getMainLooper().getThread();
        } catch (e) {
            // Cannot tell: assume the worst, because waiting wrongly is what hangs the UI.
            return true;
        }
    }

    function call(ctx, method, payload) {
        var body = JSON.stringify(payload || {});
        for (var attempt = 0; attempt < 2; attempt++) {
            var service = ensureBound(ctx);
            if (service == null && shizukuReady() && !onMainThread()) {
                // Wait out the bind — but **only off the main thread**.
                //
                // `onServiceConnected` is delivered on the main thread, so sleeping there does not
                // release anything: it blocks the very callback the wait is for, and the Activity
                // gets no frame for 10+ seconds. Measured: `onCreate` called `list` and then `tasks`,
                // each waiting 6 s, and the system killed the process with
                //
                //     Collecting stacks for pid N into temp_anr_...   -> signal 9 (Killed)
                //
                // which the user sees as "black screen, then it disappears".
                //
                // A background caller can afford to wait because the main thread stays free to run
                // the callback. A main-thread caller gets `retry: true` and must re-ask later — the
                // page does that from a posted runnable, never from `onCreate`.
                var waitUntil = new java.util.Date().getTime() + 6000;
                while (service == null && new java.util.Date().getTime() < waitUntil) {
                    if (bindState() !== "binding") break;
                    try { java.lang.Thread.sleep(150); } catch (eSleep) { break; }
                    service = ensureBound(ctx);
                }
            }
            if (service == null) {
                if (!shizukuReady()) {
                    return { ok: false, message: "Shizuku permission is not granted" };
                }
                var state = bindState();
                if (state === "binding") {
                    // Still starting up after the wait: the caller should retry shortly.
                    return {
                        ok: false, retry: true, state: state,
                        message: "privileged process is starting; retry in a moment"
                    };
                }
                return {
                    ok: false, state: state,
                    message: "privileged process unavailable (" + state + ")"
                };
            }
            try {
                var raw = service.invoke(handle, method, body);
                if (raw == null) {
                    return { ok: false, message: "handler does not implement this operation: " + method };
                }
                var text = s(raw);
                log("raw type=" + (typeof raw) + " text[0..60]=" + text.substring(0, Math.min(60, text.length)));
                // The handler returns `JSON.stringify(...)`, so `invoke` hands back a JSON
                // **string**. If that string was itself JSON-encoded once more it arrives as
                // `"{\"id\":...}"`; a naive `JSONObject(text)` then yields a String, not an
                // object — measured. Unwrap one level when it is quoted.
                if (text.length >= 2 && text.charAt(0) === '"' && text.charAt(text.length - 1) === '"') {
                    try { text = s(new org.json.JSONTokener(text).nextValue()); } catch (eUnwrap) {}
                }
                var parsed = new org.json.JSONObject(text);
                if (parsed.has("error")) {
                    return { ok: false, message: parsed.optString("error") };
                }
                // **Return a plain JS object, not the JSONObject.** An `org.json.JSONObject`
                // that crosses a JS function boundary arrives at the caller as a *string* —
                // measured: `JSON.stringify(made)` printed `"{\"id\":...}"`, so every
                // `made.ok` test was false and create looked like it always failed.
                // `JSON.parse` yields an ordinary JS object, which is what the calling code
                // already assumes.
                return JSON.parse(text);
            } catch (e) {
                log("call(" + method + ") attempt " + attempt + " failed: " + s(e));
                reset();
            }
        }
        return { ok: false, message: "privileged call failed twice: " + method };
    }

    // ------------------------------------------------------------------ operations

    /**
     * Create a virtual display. Returns `{ok, id, logicalId, width, height}` or a failure.
     *
     * `call` already parses the handler's JSON reply, so a successful create arrives with `id` set
     * and no `ok` field — the handler does not add one. That shape is normalised to `ok: true` here
     * so callers have a single thing to test.
     */
    function create(ctx, opts) {
        var r = call(ctx, "create", opts || {});
        if (r == null) return { ok: false, message: "no reply from the privileged process" };
        // `r` is now a **plain JS object** (see `call`), so ordinary property access works.
        if (r.error) return { ok: false, message: s(r.error) };
        if (r.id != null && s(r.id).length > 0) {
            return {
                ok: true, id: s(r.id), logicalId: s(r.logicalId),
                width: Number(r.width), height: Number(r.height),
            };
        }
        return r;
    }

    /** Destroy a display. Idempotent: destroying a gone display reports success. */
    function destroy(ctx, id) {
        return call(ctx, "destroy", { id: s(id) });
    }

    /** The displays this capability owns. */
    function list(ctx) {
        return call(ctx, "list", {});
    }

    /** Launch an app onto a display. */
    function launch(ctx, id, pkg, activity, opts) {
        var req = { id: s(id), package: s(pkg), activity: activity ? s(activity) : null };
        if (opts && opts.windowingMode != null) req.windowingMode = Number(opts.windowingMode);
        if (opts && opts.settleMs != null) req.settleMs = Number(opts.settleMs);
        return call(ctx, "launch", req);
    }

    /** The view hierarchy of a display owned by this capability. */
    /**
     * The hierarchy of one of our displays.
     *
     * `opts.package` selects an application window by package name. A display can hold more than one
     * (a dialog over a page, split screen), and the tree a caller wants is the one for the app it
     * launched. Without it the first application window with a root is read.
     *
     * The selection is strict: naming a package that is not there is an error, never a silent
     * fallback, because a fallback returns a well-formed tree of the wrong screen.
     */
    /**
     * Rotate one of our displays.
     *
     * `rotation` is 0-3 or a name (portrait / landscape / reverse-portrait / reverse-landscape).
     * The reply reports the rotation the platform actually reports back, plus `applied` — an
     * accepted-but-ignored rotation is the failure worth catching, and it is invisible otherwise.
     */
    /**
     * Everything about a display, in one call: rotation, size, foreground app, and the windows.
     *
     * Reads at one instant, which the separate calls cannot: `tree`, `rotate` and a task query
     * issued back to back can straddle an activity transition and disagree.
     */
    /**
     * Release a display, moving `keep` packages to `to` (default: the main display) first.
     *
     * Needed because every display here carries `FLAG_DESTROY_CONTENT_ON_REMOVAL`: `destroy`
     * destroys everything on it, so there was no way to finish with a display and let one of its
     * apps survive.
     */
    /**
     * Move one task to another display.
     *
     * Distinct from `finish`: this changes where a task lives and releases nothing. A caller
     * rearranging apps across displays it owns should not have to destroy a display to do it.
     */
    function move(ctx, taskId, to) {
        return call(ctx, "move", { taskId: Number(taskId), to: Number(to) });
    }

    function finish(ctx, id, keep, opts) {
        var req = { id: s(id) };
        if (keep != null) {
            req.keep = [];
            if (typeof keep === "string") req.keep.push(s(keep));
            else for (var i = 0; i < keep.length; i++) req.keep.push(s(keep[i]));
        }
        if (opts && opts.to != null) req.to = Number(opts.to);
        return call(ctx, "finish", req);
    }

    /** Every running task with the display it lives on. The privileged process sees all of them. */
    function tasks(ctx) {
        return call(ctx, "tasks", {});
    }

    function observe(ctx, id, opts) {
        var req = { id: s(id) };
        if (opts && opts.waitMs != null) req.waitMs = Number(opts.waitMs);
        return call(ctx, "observe", req);
    }

    /**
     * Show a display in a floating overlay, or stop showing it.
     *
     * `opts.id` names an existing display; without it the service creates one and shows that.
     *
     * The window is owned by a foreground Service, not by an Activity, so the user's current app
     * keeps the screen — that is the whole point of this operation rather than a viewer page.
     */
    function preview(ctx, opts) {
        var a = opts || {};
        var args = {};
        if (a.stop) {
            args.stop = true;
        } else {
            // `id` names an existing display to show. Omitted → the service creates one, which is what this
            // op always did; the id used to be dropped here, so `preview <id>` showed a look-alike.
            if (a.id != null) args.id = s(a.id);
            if (a.width != null) args.width = Number(a.width);
            if (a.height != null) args.height = Number(a.height);
            if (a.dpi != null) args.dpi = Number(a.dpi);
            if (a.package) args.package = s(a.package);
            if (a.activity) args.activity = s(a.activity);
            if (a.scale != null) args.scale = Number(a.scale);
            if (a.maxWidth != null) args.maxWidth = Number(a.maxWidth);
            if (a.maxHeight != null) args.maxHeight = Number(a.maxHeight);
            if (a.orientation) args.orientation = s(a.orientation);
        }
        return call(ctx, "preview", args);
    }

    /**
     * One frame of [id] as `{ok, png, width, height}`, or `{ok:true, png:null}` when nothing has
     * drawn yet.
     *
     * `opts.maxWidth` caps the width and preserves aspect ratio. A preview overlay is a few hundred
     * pixels wide, so the full buffer would be ~4.6 MB of PNG for detail no one can see.
     */
    function frame(ctx, id, opts) {
        var a = opts || {};
        var args = { id: s(id) };
        if (a.maxWidth != null) args.maxWidth = Number(a.maxWidth);
        return call(ctx, "frame", args);
    }

    /**
     * Inject a touch gesture into a display this capability owns.
     *
     * Used by the preview overlay so the picture is live, not a screenshot: a tap on the window is
     * translated to the display's coordinates and injected there.
     *
     * [opts] is `{x, y}` for `tap`, or `{x1, y1, x2, y2, steps, durationMs}` for `swipe`.
     */
    function inject(ctx, id, action, opts) {
        var a = opts || {};
        var args = { id: s(id), action: s(action) };
        if (action === "tap") {
            args.x = Number(a.x);
            args.y = Number(a.y);
        } else if (action === "swipe") {
            args.x1 = Number(a.x1);
            args.y1 = Number(a.y1);
            args.x2 = Number(a.x2);
            args.y2 = Number(a.y2);
            if (a.steps != null) args.steps = Number(a.steps);
            if (a.durationMs != null) args.durationMs = Number(a.durationMs);
        }
        return call(ctx, "inject", args);
    }

    /** Diagnostic: why the frame reader stays dry, and whether re-attaching the surface fixes it. */
    function probe(ctx, id) {
        return call(ctx, "probe", { id: s(id) });
    }

    function rotate(ctx, id, rotation) {
        return call(ctx, "rotate", { id: s(id), rotation: s(rotation) });
    }

    function tree(ctx, id, opts) {
        var req = { id: s(id) };
        if (opts) {
            if (opts.package) req.package = s(opts.package);
            if (opts.waitMs != null) req.waitMs = opts.waitMs;
        }
        return call(ctx, "tree", req);
    }

    /**
     * A cheap, side-effect-free reachability probe.
     *
     * Reads a descriptor the privileged side writes when it is up, rather than binding: a caller
     * checking "is this available" must not start a privileged process as a side effect.
     */
    function reachable(ctx) {
        try {
            var home = new java.io.File(ctx.getFilesDir(), "proot_home");
            var f = new java.io.File(home, "virtdisp/bridge.json");
            return f.isFile();
        } catch (e) {
            return false;
        }
    }

    // ------------------------------------------------------------------ bridge socket
    //
    // The CLI runs in the proot sandbox and cannot call Java, so it talks to this library over a
    // socket. This side is the **server**, because it outlives any single CLI call — the reverse of
    // `rish-bridge`, where the app is the client that connects and exits.
    //
    // `LocalServerSocket` rather than a TCP port: the sandbox shares the app's filesystem, and a
    // port would be reachable by anything on the device. The path sits under `proot_home/bridge/`
    // so the sandbox sees it as `/root/bridge/virtdisp.sock` — the same arrangement `rish.sock`
    // already proves works across the proot boundary.

    var bridgeServer = null;
    var bridgeThread = null;

    /** Where the CLI looks for the socket. */
    function bridgeSocketPath(ctx) {
        var dir = new java.io.File(new java.io.File(ctx.getFilesDir(), "proot_home"), "bridge");
        if (!dir.isDirectory()) dir.mkdirs();
        return new java.io.File(dir, "virtdisp.sock").getAbsolutePath();
    }

    /**
     * Start listening, once.
     *
     * One request/response per connection, in a loop, on a daemon thread. Idempotent: a second call
     * reports that it is already running rather than failing to bind a second time.
     */
    function startBridge(ctx) {
        // Process-wide, not scope-wide.
        //
        // A Rhino scope lives and dies with one `ScriptExecutor`, and every `onCreate` builds a new
        // one — so a `bridgeServer` held only in this scope is `null` on the second launch while the
        // *socket* is still bound by the first. The bind then fails with `Address already in use`,
        // which reads like a bug in the socket code rather than a lost reference.
        //
        // `SingletonRegistry` is a Kotlin object, so the reference survives Activity recreation.
        var HANDLE_KEY = "virtdisp-bridge-server";
        var existing = null;
        try { existing = SingletonRegistry.get(HANDLE_KEY); } catch (e) { existing = null; }
        if (existing != null) {
            bridgeServer = existing;
            return { ok: true, alreadyRunning: true };
        }
        if (bridgeServer != null) return { ok: true, alreadyRunning: true };

        // `LocalServerSocket(String)` binds in the **abstract** namespace on Android, so it creates
        // no file node — measured: the directory stayed empty while `bridge listening` was logged.
        // That is why the CLI's filesystem transport never finds a socket and the abstract one is
        // the primary, not the fallback.
        //
        // The name is fixed rather than path-derived: abstract names are global to the device, so a
        // per-path name would let two app copies bind different names and confuse each other.
        var path = BRIDGE_ABS_NAME;
        try {
            bridgeServer = new Packages.android.net.LocalServerSocket(path);
            try { SingletonRegistry.put(HANDLE_KEY, bridgeServer); } catch (eReg) { }
            log("bridge listening (abstract) on " + path);
        } catch (e) {
            // `Address already in use` means a previous instance still holds it. That is not fatal:
            // the socket is already serving, which is exactly what a caller wants.
            var msg = s(e);
            if (msg.indexOf("Address already in use") >= 0) {
                log("bridge already bound by an earlier instance; reusing it");
                return { ok: true, alreadyRunning: true };
            }
            log("startBridge failed: " + msg);
            bridgeServer = null;
            return { ok: false, message: msg };
        }

        // Publish a descriptor so `screenops` can probe reachability **without** starting anything.
        // The probe must be side-effect free: reading a `tree` on the physical screen must never
        // spawn a privileged process as a side effect.
        //
        // The descriptor names the abstract socket rather than a path, because that is what
        // `LocalServerSocket` actually bound (measured: no file node appears).
        try {
            var dir = new java.io.File(new java.io.File(ctx.getFilesDir(), "proot_home"), "virtdisp");
            if (!dir.isDirectory()) dir.mkdirs();
            var desc = new java.io.File(dir, "bridge.json");
            var obj = new org.json.JSONObject();
            obj.put("abstract", BRIDGE_ABS_NAME);
            obj.put("path", bridgeSocketPath(ctx));
            obj.put("pid", android.os.Process.myPid());
            var w = new java.io.FileWriter(desc);
            w.write(obj.toString());
            w.close();
            log("descriptor written: " + desc.getAbsolutePath());
        } catch (e) {
            log("descriptor write failed: " + s(e));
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
                        // A closed server is the normal shutdown path, not something to log on
                        // every loop iteration.
                        if (server.isClosed()) break;
                        log("bridge accept failed: " + s(e2));
                    } finally {
                        if (conn != null) {
                            try { conn.close(); } catch (e3) {}
                        }
                    }
                }
            },
        }));
        bridgeThread.setName("virtdisp-bridge");
        bridgeThread.setDaemon(true);
        bridgeThread.start();
        return { ok: true, path: path };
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
            // `optString` returns a **Java** String, and `javaString === "list"` is false in Rhino
            // (the two are different object types). Without this coercion every op fell through to
            // "unknown op", which is what the CLI reported even though the socket worked.
            var op = s(req.optString("op"));

            // **Forward the request as-is.** This used to be a hand-written if-chain covering five ops
            // (list/create/destroy/launch/tree), so everything else answered `unknown op` — measured, the CLI
            // could not reach `rotate`, `frame`, `preview`, `tasks`, `move`, `finish` or `observe` at all,
            // while the same ops worked from the panel because that path calls `service.invoke` directly.
            //
            // Two lists of "what the handler can do" is the same defect as two lists of anything: the
            // authoritative one is `host.expose` in the handler. Passing the whole request through means a
            // new op works over the bridge the moment it is exposed, with no second place to update.
            //
            // The five former branches sent *shaped* payloads (`req.optInt("width", 720)` and friends). Every
            // handler op takes a JSON object and applies those defaults itself, so the raw body is what it
            // wants. `status` is answered by the CLI from a socket probe and never reaches here.
            //
            // Routed through `call`, not `service.invoke`: `call` binds the privileged process, retries once
            // and unwraps the reply. A direct invoke skips all three and fails on the first request after a
            // restart. `call` also stringifies its payload, so it needs a plain JS object — an
            // `org.json.JSONObject` would stringify to its own debug form, not its contents.
            var payload = {};
            try { payload = JSON.parse(s(req.toString())); } catch (eParse) { payload = {}; }
            var reply = call(ctx, op, payload);
            if (reply == null) {
                reply = { ok: false, message: "no reply from the privileged process for '" + op + "'" };
            }
            out = conn.getOutputStream();
            out.write(new java.lang.String(JSON.stringify(reply) + "\n").getBytes("UTF-8"));
            out.flush();
        } catch (e) {
            log("handleBridgeConnection failed: " + s(e));
        } finally {
            if (reader != null) { try { reader.close(); } catch (e4) {} }
            if (out != null) { try { out.close(); } catch (e5) {} }
        }
    }

    function stopBridge() {
        try {
            if (bridgeServer != null) bridgeServer.close();
        } catch (e) {}
        bridgeServer = null;
        bridgeThread = null;
    }


    return {
        // lifecycle
        available: available,
        // bridge
        startBridge: startBridge,
        stopBridge: stopBridge,
        bridgeSocketPath: bridgeSocketPath,
        reset: reset,
        reachable: reachable,
        shizukuReady: shizukuReady,
        handlerPath: handlerPath,
        // operations
        create: create,
        destroy: destroy,
        list: list,
        launch: launch,
        move: move,
        finish: finish,
        tasks: tasks,
        observe: observe,
        rotate: rotate,
        inject: inject,
        probe: probe,
        tree: tree,
        frame: frame,
        preview: preview,
    };
})();