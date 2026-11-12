// host/handler.js — clipboard, from a privileged process.
//
// ## Why this runs privileged
//
// `ClipboardManager.setPrimaryClip` works from any app, but **reading it back** does not: since
// Android 10 a background app gets null or a denial, so the verification half of this capability
// needs the privileged identity. The whole point here is not writing — an app could do that — it is
// writing and then *proving* the write landed before telling a caller to paste.
//
// ## The one rule
//
// **Nothing in this file returns clipboard content.** Not in a reply, not in a log line, not in an
// error message. A caller only ever learns success, size, and a fingerprint. Reading the clipboard
// would hand an agent whatever the user happened to copy — a password, an OTP — and that is the
// opposite of the property that makes this capability worth having.
//
// So `put` writes and verifies, `paste` sends the key and confirms consumption, and there is
// deliberately no `get`.

var TAG = "[clipboard] ";

function s(x) {
    if (x === null || x === undefined) return "";
    return String(x);
}

/**
 * Unwrap the reflection exception Rhino wraps around whatever we threw.
 *
 * `e.toString()` on a caught `InvocationTargetException` throws its own ClassCastException here (the
 * same trap documented in virtdisp's handler), so every diagnostic goes through this.
 */
function describeError(e) {
    try {
        // Name the class first: `unprintable error` is useless, and this fires on the very path
        // (clipboard read-back) whose failure mode we most need to see.
        var cls0 = s(e.getClass().getName());
        var cur = e;
        for (var depth = 0; depth < 5 && cur != null; depth++) {
            var n = s(cur.getClass().getName());
            if (n.indexOf("InvocationTargetException") < 0 && n.indexOf("UndeclaredThrowable") < 0) break;
            var cause = cur.getCause();
            if (cause == null) break;
            cur = cause;
        }
        var msg = cur.getMessage();
        return msg == null ? s(cur.getClass().getName()) : s(msg);
    } catch (e2) {
        return "unprintable (" + s(e) + ")";
    }
}

function log(msg) {
    try { host.log(TAG + s(msg)); } catch (e) { /* logging must never fail a call */ }
}

// ---------------------------------------------------------------- context

var _ctx = null;

/**
 * The application context of this privileged process.
 *
 * There is no Activity here (`app_process` started us), so `ActivityThread.currentApplication()` is
 * the way in — the same route virtdisp uses for `setDisplayImePolicy`.
 */
function ctx() {
    if (_ctx != null) return _ctx;
    var at = java.lang.Class.forName("android.app.ActivityThread");
    var app = at.getMethod("currentApplication", null).invoke(null, null);
    if (app == null) throw new Error("no application in this process");
    _ctx = app;
    return _ctx;
}

function clipboardManager() {
    return ctx().getSystemService(Packages.android.content.Context.CLIPBOARD_SERVICE);
}

// ---------------------------------------------------------------- fingerprint

/**
 * A short, non-reversible fingerprint of the text.
 *
 * Purpose is to compare "what I wrote" against "what I read back" **without putting the content into
 * any reply or log**. Length plus a hash is enough to catch a failed write, a truncated write, and a
 * write that another app overwrote in between.
 */
function fingerprint(text) {
    var t = s(text);
    var h = 0;
    for (var i = 0; i < t.length; i++) {
        h = (h * 31 + t.charCodeAt(i)) | 0;
    }
    // Unsigned hex, so the value is stable across platforms rather than carrying a sign.
    var hex = (h >>> 0).toString(16);
    while (hex.length < 8) hex = "0" + hex;
    return hex + ":" + t.length;
}

/**
 * Read the clipboard back.
 *
 * **Measured on this platform (vivo V2329A / API 36): this fails, and it is not fixable from here.**
 *
 *     SecurityException: Unable to find app for caller
 *       android.app.IApplicationThread$Stub$Proxy@... (pid=...) when getting primary clip
 *
 * `setPrimaryClip` succeeds (`wrote=true`), but `getPrimaryClip` needs the caller to be a **registered
 * app process** so the system can attribute the read to a uid showing an activity. A `app_process`
 * UserService is not one: it has a Context and a Binder, but no `ActivityThread` registration in
 * AMS, so the read is refused regardless of uid 0.
 *
 * Consequences, which the reply shape reflects rather than hides:
 *   - `put` reports `confirmed:false, wrote:true` — the write was issued, verification was impossible
 *   - `status.writable` reflects the write only, `status.verified` stays false
 *
 * Do not "fix" this by catching harder or retrying: the denial is deterministic. If verification is
 * ever required, the read has to happen in the **app's own process** (which is registered) — meaning
 * the data would have to cross a process boundary, and that is a different design with a different
 * threat model.
 */
function readPrimaryText() {
    try {
        var cm = clipboardManager();
        if (cm == null) return null;
        var clip = cm.getPrimaryClip();
        if (clip == null || clip.getItemCount() === 0) return null;
        var item = clip.getItemAt(0);
        if (item == null) return null;
        var cs = item.getText();
        return cs == null ? null : s(cs);
    } catch (e) {
        // Not fatal: `setPrimaryClip` may still have landed. The caller learns `wrote` and
        // `confirmed` separately so it can tell "did not write" from "could not check".
        log("read-back unavailable: " + describeError(e));
        return null;
    }
}

/**
 * Write [text], then poll until the clipboard reads back as that text.
 *
 * Polling is not politeness: `setPrimaryClip` is asynchronous with respect to `getPrimaryClip`, so an
 * immediate read returns the **previous** value. Measured on this platform, ~350 ms is the handoff;
 * a shorter window produces false "write failed" verdicts.
 *
 * Returns the fingerprint on success, or null.
 */
function putVerified(text, timeoutMs) {
    var t = s(text);
    var want = fingerprint(t);
    var cm = clipboardManager();
    if (cm == null) throw new Error("CLIPBOARD_SERVICE unavailable");

    var wrote = false;
    try {
        cm.setPrimaryClip(Packages.android.content.ClipData.newPlainText("polyquine", t));
        wrote = true;
    } catch (eWrite) {
        // Deliberately not fatal: let the read-back decide. A throw here can coexist with a write
        // that actually landed, and a silent old value will fail the comparison below anyway.
        log("setPrimaryClip threw: " + describeError(eWrite));
    }

    var deadline = new java.util.Date().getTime() + Math.max(0, timeoutMs || 400);
    while (new java.util.Date().getTime() <= deadline) {
        var got = readPrimaryText();
        if (got != null && fingerprint(got) === want) return { wrote: true, confirmed: true, fingerprint: want };
        try { java.lang.Thread.sleep(25); } catch (eSleep) { break; }
    }
    // `wrote` and `confirmed` are reported separately on purpose: on this platform the write works
    // and the verification does not, and collapsing them into one boolean would misreport which.
    log("write issued but not confirmed (wrote=" + wrote + ")");
    return { wrote: wrote, confirmed: false, fingerprint: null };
}

// ---------------------------------------------------------------- key injection

var KEYCODE_PASTE = 279;   // API 24+
var KEYCODE_CTRL_LEFT = 113;
var KEYCODE_A = 29;
var KEYCODE_V = 50;

/**
 * Run a shell command and return its exit code, or -1 when it could not run at all.
 *
 * `Runtime.exec(String[])` with an explicit argv array, not a single string: the string form splits
 * on whitespace itself and would mangle anything quoted. Streams are drained **before** `waitFor` —
 * a child that fills its output pipe blocks forever otherwise, and that is the classic way this
 * deadlocks.
 *
 * There is no `host.runCommand`; the host object only carries `log` and `expose`. So the process API
 * goes through `Runtime`, the same route virtdisp's handler takes for `wm`.
 */
function runCmd(argv) {
    try {
        var p = java.lang.Runtime.getRuntime().exec(argv);
        // Drain: closing without reading is enough for our children (input/wm print little), and it
        // avoids holding a buffer while waiting.
        try { p.getInputStream().close(); } catch (eIn) { }
        try { p.getErrorStream().close(); } catch (eErr) { }
        return p.waitFor();
    } catch (e) {
        log("runCmd failed: " + describeError(e));
        return -1;
    }
}

/**
 * Send a key event to the focused window.
 *
 * `input keyevent` rather than `Instrumentation.sendKeySync`: the latter needs an instrumentation,
 * which a `app_process` service does not have. `input` inherits this process's uid (0) and lands on
 * the focused window.
 *
 * Returns true when the command exits 0. That is weak evidence — `input` exits 0 for events the
 * system discards (measured: `input keyevent 999999` also returns 0) — so a caller that needs
 * certainty reads the tree afterwards.
 */
function sendKey(code) {
    return runCmd(["input", "keyevent", String(code)]) === 0;
}

function sendCombo(a, b) {
    return runCmd(["input", "keycombination", "-t", "50", String(a), String(b)]) === 0;
}

// ---------------------------------------------------------------- operations

/**
 * Check whether this process can write and verify the clipboard.
 *
 * Writes a harmless one-off token and reads it back. Reports **whether** it worked and the size, never
 * the content.
 */
function status(args) {
    var out = { ok: true };
    try {
        var cm = clipboardManager();
        out.service = cm != null;
    } catch (e) {
        out.service = false;
        out.error = describeError(e);
    }
    var probe = "polyquine-probe-" + new java.util.Date().getTime();
    var r = putVerified(probe, 400);
    out.writable = r.wrote;
    out.verified = r.confirmed;
    if (r.confirmed) out.fingerprint = r.fingerprint;
    if (r.wrote && !r.confirmed) {
        // Say why, because "verified: no" alone reads like the write failed.
        out.note = "write issued; read-back is refused by the platform " +
            "(SecurityException: no registered app for this pid)";
    }
    // The probe is left in the clipboard rather than restored: restoring would need a read of the
    // previous value, which this file does not do. Callers that care call `put` right after.
    return JSON.stringify(out);
}

/**
 * Write text and verify it landed. Does not paste.
 *
 * Reply carries the fingerprint and byte length only — never the text, and never a read-back value.
 */
function put(args) {
    var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
    var text = opts.text;
    if (text === null || text === undefined) {
        return JSON.stringify({ ok: false, message: "put needs text" });
    }
    var timeout = opts.timeoutMs == null ? 400 : Number(opts.timeoutMs);
    try {
        var r = putVerified(text, timeout);
        if (r.confirmed) {
            return JSON.stringify({ ok: true, wrote: true, confirmed: true, fingerprint: r.fingerprint });
        }
        if (r.wrote) {
            // The write landed but could not be verified. `ok` follows `wrote`, because for a caller
            // that only wants to paste next, a written clipboard is what matters; `confirmed:false`
            // tells it not to assume the content survived.
            return JSON.stringify({
                ok: true,
                wrote: true,
                confirmed: false,
                fingerprint: null,
                message: "write issued but not verified: read-back refused by the platform",
            });
        }
        return JSON.stringify({ ok: false, wrote: false, message: "write failed" });
    } catch (e) {
        return JSON.stringify({ ok: false, message: describeError(e) });
    }
}

/**
 * Paste the current clipboard into the focused editor.
 *
 * Prefers KEYCODE_PASTE and falls back to CTRL+V. `method` on the reply says which was used, because
 * "pasted" with an unverified method is weaker evidence than with the dedicated key.
 *
 * What this can confirm: the key event was accepted. What it **cannot** confirm: that an editor
 * consumed it. There is no read-back for that; a caller that needs certainty reads the tree.
 */
function paste(args) {
    var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
    var useKey = opts.method !== "ctrlv";
    var ok = false;
    var method = "paste_key";
    if (useKey) {
        ok = sendKey(KEYCODE_PASTE);
    }
    if (!ok) {
        method = "ctrl_v";
        ok = sendCombo(KEYCODE_CTRL_LEFT, KEYCODE_V);
    }
    return JSON.stringify({ ok: ok, pasted: ok, method: method });
}

/**
 * Write then paste — the common case, and the one with the smallest window for the user to interfere.
 */
function putPaste(args) {
    var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
    var written;
    try {
        written = JSON.parse(put(opts));
    } catch (e) {
        return JSON.stringify({ ok: false, message: describeError(e) });
    }
    // `ok` means the write was *issued*; `confirmed` says whether it could be verified. Paste
    // proceeds on `ok` because an unverified write is still the best available clipboard content,
    // and refusing to paste there would make the capability useless on builds that cannot verify.
    if (!written.ok) return JSON.stringify(written);
    var pasted;
    try {
        pasted = JSON.parse(paste(opts));
    } catch (e2) {
        return JSON.stringify({ ok: false, message: describeError(e2), confirmed: true });
    }
    return JSON.stringify({
        ok: pasted.ok,
        confirmed: written.confirmed === true,
        fingerprint: written.fingerprint,
        pasted: pasted.pasted,
        method: pasted.method,
    });
}

/**
 * Select everything in the focused editor, then paste — replace rather than append.
 *
 * `selected` reports whether CTRL+A was accepted, not whether the editor honoured it. Same limitation
 * as `paste`.
 */
function replace(args) {
    var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
    var selected = sendCombo(KEYCODE_CTRL_LEFT, KEYCODE_A);
    var result = JSON.parse(putPaste(opts));
    result.selected = selected;
    return JSON.stringify(result);
}

// ---------------------------------------------------------------- entry

/**
 * Register the operations. Mirrors virtdisp's handler so the Kotlin side needs no changes: it calls
 * `main(host, argsJson)` and reads `host.expose`.
 */
function main(h, argsJson) {
    host = h;
    h.expose("status", status);
    h.expose("put", put);
    h.expose("paste", paste);
    h.expose("putPaste", putPaste);
    h.expose("replace", replace);
    // Identity, for diagnosing platform refusals. `getSelinuxContext` is not public API, so read it
    // the way /proc does: the process's own attr file. Best effort — a missing answer is fine, this
    // is diagnostic only.
    var selinux = "?";
    try {
        var f = new java.io.File("/proc/self/attr/current");
        if (f.exists()) {
            var is = new java.io.FileInputStream(f);
            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 128);
            var n = is.read(buf);
            is.close();
            var bytes = new java.lang.String(buf, 0, n < 0 ? 0 : n).getBytes("UTF-8");
            selinux = s(new java.lang.String(bytes, "UTF-8")).replace("\u0000", "").trim();
        }
    } catch (eS) { selinux = "unreadable: " + describeError(eS); }
    log("ready (uid=" + Packages.android.os.Process.myUid() + " pid=" + Packages.android.os.Process.myPid() +
        " selinux=" + selinux + ")");
}

var host = null;
