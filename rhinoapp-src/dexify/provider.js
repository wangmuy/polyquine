// provider.js — dexify over `content call`.
//
// The transport. **Everything it dispatches moved to `lib/DexifyApi.js`**, because the same operations are now
// reachable a second way (the bridge socket) and two copies of them would drift.
//
// ## Why a provider at all, when the CLI now prefers the socket
//
// `content call` needs no resident process — the app does not have to be running with a serve loop up — so it is
// the route that works when only the app process exists. It needs `rish` from inside the sandbox
// (`ACCESS_CONTENT_PROVIDERS_EXTERNALLY` is `prot=signature`), which is why it is the CLI's *fallback* rather
// than its primary path.
//
// ## Reply shape
//
//   { ok: true, ... }            the operation ran (fields carry the result)
//   { ok: false, reason, ... }   it failed; `reason` is a stable token, `message` is for a human
//
// Nothing throws across the binder.

/**
 * Called when the system first needs this provider — **earlier and more reliably** than the Activity, because a
 * CLI never has to open a window to make it happen.
 *
 * Same reasoning as `apkmodifier`: with only the Activity registration, `dexify list` answered
 * `{"ok":false,"reason":"unknown-app",…}` on a device where the app had not been opened since boot. The CLI
 * then tells the user to open an app that is not needed for anything this JSON does.
 *
 * Two registrations are safe: the router keeps one handler per app, so the later one replaces the earlier.
 */
function onCreate(provider) {
    Packages.android.util.Log.i("dexify-provider", "provider ready");
    try {
        var ctx = null;
        try { ctx = provider.getContext(); } catch (eCtx) { ctx = null; }
        if (typeof registerBridgeHandler === "function" && ctx != null) {
            var ok = registerBridgeHandler("dexify", function (method, arg) {
                return DexifyApi.dispatch(ctx, method, arg, null);
            });
            Packages.android.util.Log.i("dexify-provider", "bridge registered from provider: " + ok);
        }
    } catch (eBridge) {
        Packages.android.util.Log.w("dexify-provider", "bridge registration failed: " + eBridge);
    }
    return true;
}

/** One JSON string in a Bundle, which is the whole provider protocol. */
function reply(jsonText) {
    var b = new android.os.Bundle();
    b.putString("value", jsonText);
    return b;
}

/**
 * Dispatch one operation. `arg` is the JSON payload; `extras` carries the app name.
 *
 * The shared implementation returns a string (the socket has no Bundle), so this wraps it — one answer shape,
 * two envelopes.
 */
function call(provider, method, arg, extras) {
    var ctx = null;
    try {
        ctx = provider.getContext();
    } catch (eNoProvider) {
        ctx = null;
    }
    return reply(DexifyApi.dispatch(ctx, method, arg, extras));
}
