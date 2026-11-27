// provider.js — screenops over `content call`.
//
// ## What is actually served here, and what is not
//
// Most of `screenops` needs no app at all: `tap`, `swipe`, `key` and `capture` are `input -d` and
// `screencap -d` run directly from the shell, so they work in the sandbox with no bridge of any kind.
// Only **`tree`** has something the shell cannot do on its own — reading a hierarchy needs a
// `UiAutomation` bound to a display, which is a privileged object — and even that is normally delegated
// to the `virtdisp` app's own bridge.
//
// So this provider exists for one reason: to give `tree` a route that does not depend on the `virtdisp`
// app having its bridge up. It does **not** try to reimplement tap/swipe/capture, because adding a
// transport to commands that already work would only create a second way to fail.
//
// ## Why `content call` rather than a socket
//
// `tree` is request/response: ask for a hierarchy, get one back, keep nothing. There is no resident state
// and no process to keep alive, so a socket would need an app-side serve loop for no benefit — the same
// reasoning `dexify` and `apkmodifier` use, and the opposite of `virtdisp`, whose displays outlive the
// call that created them.
//
// ## This route needs `rish`
//
// `content call` from inside the sandbox runs as the app uid, and
// `IActivityManager.getContentProviderExternal()` requires
// `android.permission.ACCESS_CONTENT_PROVIDERS_EXTERNALLY` (`prot=signature`) — measured, the app's own
// uid is refused even for its own provider. The CLI therefore reaches this provider as
//
//     rish -c 'content call --uri content://…/screenops/call --method tree --arg …'
//
// which runs as uid 0 and is allowed. Without `rish` (or without its authorization) this provider is
// unreachable from the sandbox, and the CLI falls back to delegating to `virtdisp`.
//
// ## Reply shape
//
//   { ok: true, ... }            the operation ran
//   { ok: false, reason, ... }   it failed; `reason` is a stable token, `message` is for a human
//
// Nothing throws across the binder.

/**
 * Called when the system first needs this provider — which a `content call` triggers, and which the app's
 * `BridgePrewarm` does once at startup for every app that has a `provider.js`.
 *
 * The bridge is registered **here as well as** in `index.js`, because the two happen under different conditions:
 * the Activity only when a person opens the app, this whenever anything touches the provider. Measured: with only
 * the Activity registration, a CLI on a device where the app had not been opened answered
 * `{"ok":false,"reason":"unknown-app","message":"no handler registered for … registered: accessibility"}`.
 *
 * Two registrations are safe: the router keeps one handler per app, so the later one replaces the earlier.
 */
function onCreate(provider) {
    Packages.android.util.Log.i("screenops-provider", "provider ready");
    try {
        var ctx = null;
        try { ctx = provider.getContext(); } catch (eCtx) { ctx = null; }
        if (typeof registerBridgeHandler === "function" && ctx != null) {
            var ok = registerBridgeHandler("screenops", function (method, arg) {
                return ScreenOpsApi.dispatch(ctx, method, arg);
            });
            Packages.android.util.Log.i("screenops-provider", "bridge registered: " + ok);
        }
    } catch (eBridge) {
        Packages.android.util.Log.w("screenops-provider", "bridge registration failed: " + eBridge);
    }
    return true;
}

/** One JSON string in a Bundle, which is the whole provider protocol. */
function reply(obj) {
    var b = new Packages.android.os.Bundle();
    b.putString("value", JSON.stringify(obj));
    return b;
}

function s(v) { return String(v); }

function describe(e) {
    try {
        if (e == null) return "unknown error";
        if (e.message != null) return s(e.message);
        return s(e);
    } catch (e2) {
        return "unprintable error";
    }
}

/**
 * Dispatch one operation. `arg` is the JSON payload; `extras` carries the app name.
 *
 * The reply is deliberately the **same JSON shape** the `virtdisp` bridge returns for `tree`, so a caller
 * can treat "delegated", "served by this provider" and "asked virtdisp directly" as one answer shape and
 * not branch on which route it took.
 */
function call(provider, method, arg, extras) {
    var ctx = null;
    try {
        ctx = provider.getContext();
    } catch (eCtx) {
        ctx = null;
    }
    // The operations live in `lib/ScreenOpsApi.js` so the bridge socket runs the same code. `reply` wraps the
    // string in a Bundle, which is the only thing this file adds.
    return reply(ScreenOpsApi.dispatch(ctx, method, arg, extras));
}

// No `query`/`insert`/`update`/`delete`/`getType` stubs.
//
// `ScriptedProvider` looks each one up by name and treats "not defined" as "this provider does not serve
// it", which is the same thing a `return null` stub would say — so the stubs only added code. And
// `delete` cannot be spelled as a function name at all: it is a reserved word, and Rhino rejects the file
// with `在函数参数前面缺少 "("` pointing at that line. (Measured; that message names a position, not a
// reason, so it took a moment to see.)

function onDestroy(provider) { }
