// rhinoapp-src/android/provider.js
//
// The `content call` door to the same capability the socket serves.
//
// ## Why a second door
//
// The socket (`polyquine-bridge`, served by `BridgeRouter`) is the primary route and the only one that needs no
// privilege. This provider adds a route for callers that already have `rish` working, where a request/response round
// trip is cheaper than making sure the app's serve loop is awake.
//
// ## This route needs `rish`
//
// `content call` from inside the sandbox runs as the app uid, and `IActivityManager.getContentProviderExternal()`
// requires `android.permission.ACCESS_CONTENT_PROVIDERS_EXTERNALLY` (`protectionLevel=signature`). Measured in this
// project already (`clipboard`): the app's own uid is refused even for its own provider. The CLI therefore reaches
// this provider as
//
//     rish -c 'content call --uri content://…/android/call --method <op> --arg <json>'
//
// which runs as uid 0 and is allowed. Without `rish` the CLI uses the socket, which needs nothing.
//
// ## Why the dispatch lives in `lib/`
//
// `provider.js` and `index.js` are separate Rhino scopes. `lib/*.js` is evaluated into both, so it is the only place
// the shared code can live — putting the operations here would mean the socket route could not see them. That
// mistake is on record in this project: `clipboard`'s provider had the whole dispatch at first, and the socket had
// to grow a second copy before the file was split.

/**
 * Called when the system first needs this provider — which a `content call` triggers, and which `BridgePrewarm` does
 * once at startup for every app that has a `provider.js`.
 *
 * The bridge is registered here as well as in `index.js` because the two happen under different conditions: the
 * Activity only when a person opens the app, this whenever anything touches the provider. Measured on `clipboard`:
 * with only the Activity registration, a CLI on a device where the app had not been opened answered
 * `{"ok":false,"reason":"unknown-app","message":"no handler registered for …"}`.
 */
function onCreate(provider) {
    Packages.android.util.Log.i("android-provider", "provider ready");
    try {
        var ctx = null;
        try { ctx = provider.getContext(); } catch (eCtx) { ctx = null; }
        if (typeof registerBridgeHandler === "function" && ctx != null) {
            var ok = registerBridgeHandler("android", function (method, arg) {
                return AndroidApi.call(String(method), arg == null ? "{}" : String(arg), ctx);
            });
            Packages.android.util.Log.i("android-provider", "bridge registered: " + ok);
        }
    } catch (eBridge) {
        Packages.android.util.Log.w("android-provider", "bridge registration failed: " + eBridge);
    }
    return true;
}

/**
 * One JSON string in a Bundle, which is the whole provider protocol.
 *
 * A `Bundle` rather than a bare `String` because that is what `ContentProvider.call` returns; the caller reads it as
 * `extras.getString("value")` from `content call`'s output.
 */
function reply(jsonText) {
    var b = new Packages.android.os.Bundle();
    b.putString("value", jsonText);
    return b;
}

/**
 * Dispatch one operation.
 *
 * The operations live in `lib/AndroidApi.js` so the socket route runs the same code; this file adds only the Bundle
 * wrapper and the argument plumbing.
 */
function call(provider, method, arg, extras) {
    var ctx = null;
    try { ctx = provider.getContext(); } catch (e) { ctx = null; }
    if (ctx == null) {
        return reply(JSON.stringify({
            ok: false, reason: "no-context",
            message: "the provider has no Context; nothing can be dispatched",
        }));
    }
    try {
        return reply(AndroidApi.call(String(method), arg == null ? "{}" : String(arg), ctx));
    } catch (e2) {
        return reply(JSON.stringify({
            ok: false, reason: "provider-dispatch-failed", message: String(e2),
        }));
    }
}

function onDestroy(provider) { }
