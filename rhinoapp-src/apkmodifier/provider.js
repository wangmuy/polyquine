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

function onCreate(provider) {
    Packages.android.util.Log.i("apkmodifier-provider", "provider ready");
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
