// provider.js — apkmodifier over `content call`.
//
// An RPC shim: one method call in, one JSON string out. `content call` renders the reply as
// `Result: Bundle[{value=<json>}]`, so the caller strips a fixed prefix and a fixed two-character
// suffix — that is the whole protocol.
//
// ## Why a Provider and not just the Activity
//
// The Activity is the UI; a Provider has a `Context` but no views and can be reached without
// bringing anything to the foreground. That is what lets an agent drive APK edits from a shell.
//
// ## Why this is not the primary transport for the CLI
//
// Same reason as `virtdisp`: `content` is a shell script that invokes `app_process` relatively and
// therefore needs `/system/bin` on PATH, which is only true when the sandbox's "Android commands"
// switch is on. The CLI uses the bridge socket instead. This file is for callers outside the
// sandbox — `adb shell`, or another app — where that constraint does not apply.
//
// ## Reply shape
//
//   { ok: true, ... }        the operation ran (individual fields carry the result)
//   { ok: false, message }   it failed; `message` is one readable line
//
// Long-running work is CPU- and IO-heavy (ARSCLib re-encodes whole APKs, apksig hashes them), so
// the CLI's timeouts must be generous rather than this file pretending to be fast.

/**
 * Called when the system first needs this provider — **earlier and more reliably** than the Activity, because a
 * CLI never has to open a window to make it happen.
 *
 * Registering the bridge here as well as in `index.js` is what makes "works without Shizuku" actually true.
 * Measured: with only the Activity registration, `apkmodifier info` answered
 * `{"ok":false,"reason":"unknown-app","message":"no handler registered for 'apkmodifier'; registered:
 * accessibility, webviews"}` on a device where the app had not been opened since boot — so the CLI told the user
 * to open an app whose own UI is not needed for anything it does.
 *
 * Two registrations are safe: the router keeps one handler per app, so the later one replaces the earlier.
 */
function onCreate(provider) {
    Packages.android.util.Log.i("apkmodifier-provider", "provider ready");
    try {
        var ctx = null;
        try { ctx = provider.getContext(); } catch (eCtx) { ctx = null; }
        if (typeof registerBridgeHandler === "function" && ctx != null) {
            var ok = registerBridgeHandler("apkmodifier", function (method, arg) {
                try {
                    return ApkModifierApi.dispatch(ctx, method, arg, null);
                } catch (eCall) {
                    // A throw here would otherwise reach the router as a bare "handler returned nothing".
                    Packages.android.util.Log.e("apkmodifier-provider", "bridge " + method + " threw: " + eCall);
                    return JSON.stringify({ ok: false, reason: "threw", message: String(eCall) });
                }
            });
            Packages.android.util.Log.i("apkmodifier-provider", "bridge registered from provider: " + ok);
        }
    } catch (eBridge) {
        Packages.android.util.Log.w("apkmodifier-provider", "bridge registration failed: " + eBridge);
    }
    return true;
}

function reply(obj) {
    var b = new android.os.Bundle();
    b.putString("value", json(obj));
    return b;
}

/**
 * The same answer as a plain string.
 *
 * Both transports return the *same* JSON, and `dispatch` produces that string, so `reply` and the bridge cannot
 * drift into two slightly different reply shapes.
 */
function json(obj) {
    return JSON.stringify(obj);
}

/** Turn a thrown value into one readable line without assuming a Java Throwable. */
function describe(t) {
    return ApkModifier.describe(t);
}

/**
 * Dispatch one operation. `arg` is the JSON payload.
 *
 * `provider` may be null when the call arrives over the bridge socket rather than over `content call`; the only
 * thing it is used for is a `Context`, so [dispatch] takes that directly and both transports share one
 * implementation of every operation.
 */
function call(provider, method, arg, extras) {
    var ctx = null;
    try {
        ctx = provider.getContext();
    } catch (eNoProvider) {
        ctx = null;
    }
    var text = dispatch(ctx, method, arg, extras);
    var b = new android.os.Bundle();
    b.putString("value", text);
    return b;
}

/** The operations, independent of how the request arrived. */
/** Dispatch one operation. Delegates to the shared implementation so both transports run the same code. */
function dispatch(ctx, method, arg, extras) {
    return ApkModifierApi.dispatch(ctx, method, arg, extras);
}
