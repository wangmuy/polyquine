// provider.js — virtdisp over `content call`.
//
// An RPC shim: one method call in, one JSON string out. `content call` renders the reply as
// `Result: Bundle[{value=<json>}]`, so the caller strips a fixed prefix and a fixed two-character suffix — that is
// the whole protocol.
//
// The app supplies this file because `ScriptedProvider` loads `<app>/provider.js` from the app named in the request,
// so `Virtdisp` and its `dependencies` are available here exactly as in `index.js`.
//
// NOTE: this is **not** the primary transport. The CLI uses the app's own bridge socket, because `content` is a
// shell script that calls `app_process` relatively and therefore needs `/system/bin` on PATH — which only happens
// when the sandbox's "Android commands" switch is on. This file exists for callers outside the sandbox
// (`adb shell`, another app) where that constraint does not apply.

/**
 * Called when the system first needs this provider — which a `content call` triggers, and which `BridgePrewarm`
 * does once at startup for every app that has a `provider.js`.
 *
 * Registers the operations on the **shared** router as well, so a CLI on a cold device can reach them without the
 * app having been opened. The app keeps its own socket too: a display outlives the call that created it, so that
 * socket is load-bearing and is not replaced by this.
 *
 * Two registrations are safe: the router keeps one handler per app, so the later one replaces the earlier.
 */
function onCreate(provider) {
    android.util.Log.i("virtdisp-provider", "provider ready");
    try {
        var ctx = null;
        try { ctx = provider.getContext(); } catch (eCtx) { ctx = null; }
        if (typeof registerBridgeHandler === "function" && ctx != null) {
            var ok = registerBridgeHandler("virtdisp", function (method, arg) {
                return VirtdispApi.dispatch(ctx, method, arg, null);
            });
            android.util.Log.i("virtdisp-provider", "bridge registered: " + ok);
        }
    } catch (eBridge) {
        android.util.Log.w("virtdisp-provider", "bridge registration failed: " + eBridge);
    }
    return true;
}

/**
 * Dispatch one operation.
 *
 * The operations live in `lib/VirtdispApi.js` so the bridge socket and the provider run the same code. This wraps
 * the returned string in the Bundle that `content call` renders.
 */
function call(provider, method, arg, extras) {
    var ctx = null;
    try {
        ctx = provider.getContext();
    } catch (eCtx) {
        ctx = null;
    }
    return reply(VirtdispApi.dispatch(ctx, method, arg, extras));
}

/** Wrap a JSON string as the single `value` entry a caller strips back off. */
function reply(jsonText) {
    var out = new Packages.android.os.Bundle();
    // One key, always `value`: the caller's strip rule depends on that and on nothing else.
    out.putString("value", jsonText);
    return out;
}
