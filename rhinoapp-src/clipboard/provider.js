// provider.js — clipboard over `content call`.
//
// ## Why a provider, when the app already has a socket
//
// The socket (`polyquine-clipboard`, the abstract socket) is the transport the CLI uses today, and it stays: it is the one
// route that needs no privilege and no `rish`. This provider adds a second route for callers that already
// have `rish` working, where a request/response round trip is cheaper than waking a serve loop.
//
// The operations here are short-lived by design — write text, paste, confirm — so there is no state to
// keep between calls. That is the same reasoning `dexify` and `apkmodifier` use, and the opposite of
// `virtdisp`, whose displays outlive the call that created them.
//
// ## This route needs `rish`
//
// `content call` from inside the sandbox runs as the app uid, and
// `IActivityManager.getContentProviderExternal()` requires
// `android.permission.ACCESS_CONTENT_PROVIDERS_EXTERNALLY` (`prot=signature`) — measured, the app's own
// uid is refused even for its own provider. The CLI therefore reaches this provider as
//
//     rish -c 'content call --uri content://…/clipboard/call --method put --arg …'
//
// which runs as uid 0 and is allowed. Without `rish` the CLI uses the socket, which needs no privilege.
//
// ## What this deliberately cannot do
//
// It never returns clipboard content. There is no `get`. That is the capability's design, not an omission
// here: the caller is an agent, and handing it whatever the user copied means handing it passwords and
// one-time codes. `status` reports a fingerprint and a length, which is enough to know a write landed.
//
// ## Reply shape
//
//   { ok: true, ... }            the operation ran
//   { ok: false, reason, ... }   it failed; `reason` is a stable token, `message` is for a human
//
// Nothing throws across the binder.

/**
 * Called when the system first needs this provider — which a `content call` triggers, and which
 * `BridgePrewarm` does once at startup for every app that has a `provider.js`.
 *
 * The bridge is registered here as well as in `index.js` because the two happen under different conditions: the
 * Activity only when a person opens the app, this whenever anything touches the provider. Measured: with only
 * the Activity registration, a CLI on a device where the app had not been opened answered
 * `{"ok":false,"reason":"unknown-app","message":"no handler registered for … registered: accessibility"}`.
 *
 * Two registrations are safe: the router keeps one handler per app, so the later one replaces the earlier.
 */
function onCreate(provider) {
    Packages.android.util.Log.i("clipboard-provider", "provider ready");
    try {
        var ctx = null;
        try { ctx = provider.getContext(); } catch (eCtx) { ctx = null; }
        if (typeof registerBridgeHandler === "function" && ctx != null) {
            var ok = registerBridgeHandler("clipboard", function (method, arg) {
                return ClipboardApi.dispatch(ctx, method, arg, null);
            });
            Packages.android.util.Log.i("clipboard-provider", "bridge registered: " + ok);
        }
    } catch (eBridge) {
        Packages.android.util.Log.w("clipboard-provider", "bridge registration failed: " + eBridge);
    }
    return true;
}

/** One JSON string in a Bundle, which is the whole provider protocol. */
function reply(jsonText) {
    var b = new Packages.android.os.Bundle();
    b.putString("value", jsonText);
    return b;
}

/**
 * Dispatch one operation.
 *
 * The operations live in `lib/ClipboardApi.js` so the bridge socket runs the same code. `reply` wraps the
 * returned string in a Bundle, which is the only thing this file adds.
 */
function call(provider, method, arg, extras) {
    var ctx = null;
    try {
        ctx = provider.getContext();
    } catch (eCtx) {
        ctx = null;
    }
    return reply(ClipboardApi.dispatch(ctx, method, arg, extras));
}

// No `query`/`insert`/`update`/`delete`/`getType` stubs.
//
// `ScriptedProvider` looks each one up by name and treats "not defined" as "this provider does not serve
// it", which is the same thing a `return null` stub would say — so the stubs only added code. And
// `delete` cannot be spelled as a function name at all: it is a reserved word, and Rhino rejects the file
// with `在函数参数前面缺少 "("` pointing at that line. (Measured; that message names a position, not a
// reason, so it took a moment to see.)

function onDestroy(provider) { }
