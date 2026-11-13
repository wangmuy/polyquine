// lib/Clipboard.js
// Write, verify and paste — entirely inside the app's own process.
//
// ## Why there is no privileged process here
//
// The first version put the work in a Shizuku `UserService` (uid 0) and it could not *verify*:
// `setPrimaryClip` succeeded but `getPrimaryClip` was refused with
//
//   SecurityException: Unable to find app for caller ... (pid=...) when getting primary clip
//
// Measured root cause: AMS has no record of that pid — `dumpsys activity processes` mentioned it 0
// times while mentioning the app's own process 8 times. ClipboardService resolves the calling pid to
// an application before returning content, so a `app_process` service can never read the clipboard
// regardless of uid or SELinux context (its context is `u:r:su:s0`, the same as `rish`).
//
// Entering the process table needs `attachApplication(IApplicationThread)`, and that Binder handle is
// created by a zygote-forked app process; it cannot be synthesised.
//
// So the work moved here. This file runs in the app's own process, which **is** registered, and both
// halves work:
//
//   read: OK (items=1 hasText=true)     this process
//   writable: yes / verified: no        the old privileged path, for contrast
//
// The result is simpler (no handler, no UserService, no binding) and safer (content never crosses a
// process boundary). The cost is that the app must be alive; a background app gets frozen and cannot
// answer, which is why the CLI treats "no reply" as "open the app once".
//
// ## The rule that does not bend
//
// **Nothing here returns clipboard content.** Not to a caller, not to a log, not in an error. A caller
// is an agent; handing it whatever the user copied would mean handing it passwords and OTPs. Replies
// carry success, counts and a fingerprint.

var Clipboard = (function () {
    /**
     * Abstract socket the CLI connects to.
     *
     * An agent inside the sandbox is a shell user — `rish -c` runs commands, it cannot call a Binder
     * method — so a socket is the only route from there. Fixed name rather than path-derived:
     * abstract names are global to the device, so two installs would otherwise collide.
     */
    var BRIDGE_ABS_NAME = "polyquine-clipboard";

    var bridgeServer = null;
    var bridgeThread = null;

    /**
     * Paste keys.
     *
     * `KEYCODE_PASTE` is API 24+ and is the dedicated key; `CTRL+V` is the fallback for editors that
     * only implement the shortcut. `KEYCODE_A` is for replace-vs-append.
     */
    var KEYCODE_CTRL_LEFT = 113;
    var KEYCODE_A = 29;
    var KEYCODE_V = 50;
    var KEYCODE_PASTE = 279;

    /** `setPrimaryClip` is asynchronous w.r.t. `getPrimaryClip`; a shorter window yields false negatives. */
    var VERIFY_TIMEOUT_MS = 400;
    var VERIFY_POLL_MS = 25;

    function s(x) {
        if (x === null || x === undefined) return "";
        return String(x);
    }

    function log(msg) {
        try { android.util.Log.i("clipboard", "[clipboard] " + s(msg)); } catch (e) { }
    }

    function cm(ctx) {
        return ctx.getSystemService(Packages.android.content.Context.CLIPBOARD_SERVICE);
    }

    /**
     * A short, non-reversible fingerprint.
     *
     * Its whole purpose is to compare "what I wrote" against "what I read back" **without putting the
     * content into any reply or log**. Length plus a hash catches a failed write, a truncated write,
     * and a write another app overwrote in between.
     */
    function fingerprint(text) {
        var t = s(text);
        var h = 0;
        for (var i = 0; i < t.length; i++) {
            h = (h * 31 + t.charCodeAt(i)) | 0;
        }
        var hex = (h >>> 0).toString(16);
        while (hex.length < 8) hex = "0" + hex;
        return hex + ":" + t.length;
    }

    /**
     * Whether this app currently has window focus.
     *
     * This gates reading, and it is not a nicety: since Android 10 the system refuses clipboard reads
     * to an app that is not in focus, with
     *
     *   Denying clipboard access to <pkg>, application is not in focus
     *
     * Measured on this device: the app's own process reads the clipboard fine while its Activity is
     * resumed, and is denied the moment it is not. Checking first turns a confusing "read failed" into
     * an accurate "needs focus".
     */
    function hasFocus(ctx) {
        try {
            if (ctx == null) return false;
            // No `instanceof`: under Rhino's interpreted mode a Java-object type test is a round trip
            // through the host and can throw rather than return false. Duck-typing the one method we
            // need is both cheaper and safer — and a Context without `hasWindowFocus` is by definition
            // not an Activity with a window.
            var fn = ctx.hasWindowFocus;
            if (fn == null) return false;
            return ctx.hasWindowFocus();
        } catch (e) {
            return false;
        }
    }

    /** Current clipboard text, or null. Never leaves this module. */
    function readText(ctx) {
        try {
            var c = cm(ctx);
            if (c == null) return null;
            var clip = c.getPrimaryClip();
            if (clip == null || clip.getItemCount() === 0) return null;
            var item = clip.getItemAt(0);
            if (item == null) return null;
            var cs = item.getText();
            return cs == null ? null : s(cs);
        } catch (e) {
            log("read failed: " + s(e));
            return null;
        }
    }

    /**
     * Write [text] and confirm it landed.
     *
     * Polls because the write is asynchronous. Returns `{wrote, confirmed, fingerprint}` — the two
     * booleans are separate on purpose: "wrote but could not check" and "did not write" send a caller
     * to completely different next actions.
     */
    function putVerified(ctx, text, timeoutMs) {
        var t = s(text);
        var want = fingerprint(t);
        var c = cm(ctx);
        if (c == null) return { wrote: false, confirmed: false, fingerprint: null, message: "CLIPBOARD_SERVICE unavailable" };

        var wrote = false;
        try {
            c.setPrimaryClip(Packages.android.content.ClipData.newPlainText("polyquine", t));
            wrote = true;
        } catch (e) {
            // Not fatal: let the read-back decide. A throw can coexist with a write that landed.
            log("setPrimaryClip threw: " + s(e));
        }

        // Verification needs focus; the write does not. Say which one failed rather than reporting a
        // bare `confirmed:false`, because "needs the app in front" is actionable and "did not verify"
        // is not.
        if (!hasFocus(ctx)) {
            return {
                wrote: wrote,
                confirmed: false,
                fingerprint: null,
                needsFocus: true,
                message: "written but not verified: this app needs window focus to read the clipboard",
            };
        }

        var deadline = new java.util.Date().getTime() + Math.max(0, timeoutMs == null ? VERIFY_TIMEOUT_MS : timeoutMs);
        while (new java.util.Date().getTime() <= deadline) {
            var got = readText(ctx);
            if (got != null && fingerprint(got) === want) {
                return { wrote: true, confirmed: true, fingerprint: want };
            }
            try { java.lang.Thread.sleep(VERIFY_POLL_MS); } catch (eSleep) { break; }
        }
        return { wrote: wrote, confirmed: false, fingerprint: null };
    }

    /**
     * Send a key event.
     *
     * `Instrumentation.sendKeySync` would be cleaner but needs an instrumentation this process does
     * not have, so this shells out to `input`. That runs as this app's uid, which is enough for a
     * paste into the app's own focused window.
     *
     * Returns true when the command exits 0. Weak evidence — `input` exits 0 for events the system
     * discards — so callers that need certainty read the tree.
     */
    function sendKey(code) {
        try {
            var p = java.lang.Runtime.getRuntime().exec(["input", "keyevent", String(code)]);
            try { p.getInputStream().close(); } catch (eIn) { }
            try { p.getErrorStream().close(); } catch (eErr) { }
            return p.waitFor() === 0;
        } catch (e) {
            log("sendKey failed: " + s(e));
            return false;
        }
    }

    function sendCombo(a, b) {
        try {
            var p = java.lang.Runtime.getRuntime().exec(
                ["input", "keycombination", "-t", "50", String(a), String(b)]);
            try { p.getInputStream().close(); } catch (eIn) { }
            try { p.getErrorStream().close(); } catch (eErr) { }
            return p.waitFor() === 0;
        } catch (e) {
            log("sendCombo failed: " + s(e));
            return false;
        }
    }

    // ---------------------------------------------------------------- operations

    function status(ctx) {
        var out = { ok: true };
        try {
            out.service = cm(ctx) != null;
        } catch (e) {
            out.service = false;
            out.error = s(e);
        }
        var probe = "polyquine-probe-" + new java.util.Date().getTime();
        var r = putVerified(ctx, probe, VERIFY_TIMEOUT_MS);
        out.writable = r.wrote;
        out.verified = r.confirmed;
        out.needsFocus = r.needsFocus === true;
        if (r.confirmed) out.fingerprint = r.fingerprint;
        if (r.needsFocus) out.note = "bring this app to the front to verify: Android denies clipboard reads to an unfocused app";
        return out;
    }

    function put(ctx, text, opts) {
        if (text === null || text === undefined) {
            return { ok: false, message: "put needs text" };
        }
        var a = opts || {};
        var r = putVerified(ctx, text, a.timeoutMs);
        if (r.confirmed) {
            return { ok: true, wrote: true, confirmed: true, fingerprint: r.fingerprint };
        }
        if (r.wrote) {
            return {
                ok: true, wrote: true, confirmed: false,
                needsFocus: r.needsFocus === true,
                message: r.message ||
                    "write issued but not verifiable: the clipboard did not read back as the written text",
            };
        }
        return { ok: false, wrote: false, message: r.message || "write failed" };
    }

    function paste(ctx, opts) {
        var a = opts || {};
        var ok = false;
        var method = "paste_key";
        if (a.method !== "ctrlv") ok = sendKey(KEYCODE_PASTE);
        if (!ok) {
            method = "ctrl_v";
            ok = sendCombo(KEYCODE_CTRL_LEFT, KEYCODE_V);
        }
        return { ok: ok, pasted: ok, method: method };
    }

    function putPaste(ctx, text, opts) {
        var written = put(ctx, text, opts);
        if (!written.ok) return written;
        var pasted = paste(ctx, opts);
        return {
            ok: pasted.ok,
            wrote: written.wrote,
            confirmed: written.confirmed,
            fingerprint: written.fingerprint,
            pasted: pasted.pasted,
            method: pasted.method,
        };
    }

    function replace(ctx, text, opts) {
        var selected = sendCombo(KEYCODE_CTRL_LEFT, KEYCODE_A);
        var r = putPaste(ctx, text, opts);
        r.selected = selected;
        return r;
    }

    // ---------------------------------------------------------------- bridge

    /**
     * Start the CLI-facing socket.
     *
     * `LocalServerSocket(String)` binds in the **abstract** namespace on Android and creates no file
     * node — measured for virtdisp: the directory stayed empty while "listening" was logged. The
     * CLI therefore connects with `"\0" + name`.
     *
     * Every dispatch happens on the bridge thread; Android's clipboard API is safe to call from a
     * background thread as long as the Context is the application one.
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
            // `optString` yields a **Java** String; `javaString === "status"` is false in Rhino, so
            // without this coercion every op would fall through to "unknown op".
            var op = s(req.optString("op"));
            var text = req.has("text") ? req.optString("text") : null;
            var opts = {};
            if (req.has("timeoutMs")) opts.timeoutMs = req.optInt("timeoutMs", VERIFY_TIMEOUT_MS);
            if (req.has("method")) opts.method = req.optString("method");

            var reply;
            if (op === "status") reply = status(ctx);
            else if (op === "put") reply = put(ctx, text, opts);
            else if (op === "paste") reply = paste(ctx, opts);
            else if (op === "putPaste") reply = putPaste(ctx, text, opts);
            else if (op === "replace") reply = replace(ctx, text, opts);
            else reply = { ok: false, message: "unknown op: " + op };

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
        startBridge: startBridge,
        stopBridge: stopBridge,
        status: status,
        put: put,
        paste: paste,
        putPaste: putPaste,
        replace: replace,
        fingerprint: fingerprint,
        /** Abstract socket name, for diagnostics and the CLI's own default. */
        BRIDGE_ABS_NAME: BRIDGE_ABS_NAME,
    };
})();
