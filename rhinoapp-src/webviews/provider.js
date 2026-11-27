// The scripted provider: the app's control surface for the CLI.
//
// ## Why a provider rather than a resident bridge (for now)
//
// The CLI needs the app to create, list and destroy WebViews. Two transports exist in this project:
// `content call` against this provider (`apkmodifier`'s approach) and a unix-socket bridge served by
// the app process (`virtdisp`'s). `content call` needs no resident process on the app side, so it is
// the right first step. It does require the sandbox to have "Android commands" enabled, which is why a
// bridge is also planned; the CLI chooses at runtime.
//
// ## What the provider honestly cannot do
//
// It cannot report a CDP **target id**. Reading one means querying the devtools socket, and this
// process cannot connect to its own socket — measured: `connect` succeeds and the peer closes
// immediately, `read` returns -1 with zero bytes. So `list` reports name, url, title and size, and the
// caller correlates those with the endpoint's target list by name.
//
// ## Why a WebView created here gets a window
//
// A WebView with no window has no renderer and therefore no CDP target. `Webviews.create` adds each
// one to a `TYPE_APPLICATION_OVERLAY` window, which is what keeps the target alive while this provider
// has no Activity of its own. The provider's `Context` is enough to obtain the WindowManager.
//
// ## Failure shape
//
// Every method answers `{ok:true,...}` or `{ok:false,reason,message}`. `reason` is a stable token a
// caller can branch on; `message` is for a human. Nothing throws across the binder.

/**
 * Called once when the provider is created.
 *
 * The WebViews live in a process-level table, so nothing has to be set up here beyond making sure the
 * debug switch is on before any WebView exists — `Webviews` does that when it is loaded, and this call
 * is a cheap assertion that it happened.
 */
/**
 * See the note in `screenops/provider.js`: the bridge is registered here as well as in `index.js` because the
 * provider is instantiated by a `content call` — which `BridgePrewarm` issues once at startup — while the Activity
 * only runs when a person opens the app.
 */
function onCreate(provider) {
    Webviews.ensureDebugging();
    Packages.android.util.Log.i("webviews-provider", "provider ready");
    try {
        var ctx = null;
        try { ctx = provider.getContext(); } catch (eCtx) { ctx = null; }
        if (typeof registerBridgeHandler === "function" && ctx != null) {
            var ok = registerBridgeHandler("webviews", function (method, arg) {
                return WebviewsBridge.dispatchFor(ctx, method, arg);
            });
            Packages.android.util.Log.i("webviews-provider", "bridge registered: " + ok);
        }
    } catch (eBridge) {
        Packages.android.util.Log.w("webviews-provider", "bridge registration failed: " + eBridge);
    }
    return true;
}

/** One JSON string in a Bundle, which is the whole provider protocol. */
function reply(obj) {
    var b = new android.os.Bundle();
    b.putString("value", JSON.stringify(obj));
    return b;
}

/** Dispatch one operation. `arg` is the JSON payload; `extras` carries the app name. */
function call(provider, method, arg, extras) {
    var opts = {};
    if (arg != null && String(arg).length > 0) {
        try {
            opts = JSON.parse(String(arg));
        } catch (eParse) {
            // A malformed payload is a caller bug; say so rather than acting as if nothing was passed.
            return reply({ ok: false, reason: "bad-arg",
                message: "bad JSON argument: " + describe(eParse) });
        }
    }
    var ctx = provider.getContext();
    var m = s(method);

    try {
        if (m === "create") {
            return reply(Webviews.create(ctx, opts.name, opts.url));
        }
        if (m === "list") {
            return reply({ ok: true, webviews: Webviews.list() });
        }
        if (m === "destroy") {
            return reply(Webviews.destroy(ctx, opts.name));
        }
        if (m === "app-pid") {
            // The devtools socket is named after this pid, so it is the one fact an outside process
            // cannot work out for itself.
            return reply({ ok: true, pid: Packages.android.os.Process.myPid() });
        }
        if (m === "status") {
            return reply({ ok: true, count: Webviews.count(), sidePx: Webviews.SIDE_PX });
        }
        // The bridge is started on demand rather than at provider creation: a caller that only uses
        // `content call` should not leave a listener behind, and a caller that needs the bridge asks
        // for it explicitly (or the CLI starts the app, which starts it — see `onCreate` in index.js).
        if (m === "bridge-start") {
            return reply(WebviewsBridge.start(ctx));
        }
        if (m === "bridge-stop") {
            WebviewsBridge.stop();
            return reply({ ok: true, stopped: true });
        }

        return reply({ ok: false, reason: "unknown-method",
            message: "unknown method '" + m
                + "'; expected create, list, destroy, app-pid or status" });
    } catch (e) {
        Packages.android.util.Log.e("webviews-provider",
            "method " + m + " failed: " + describe(e));
        return reply({ ok: false, reason: "threw", message: describe(e) });
    }
}

/** Turn a thrown value into one readable line without assuming a Java Throwable. */
function describe(t) {
    if (t == null) return "null";
    try {
        if (t.getMessage != null) return String(t.getClass().getName()) + ": " + String(t.getMessage());
    } catch (e) { }
    return String(t);
}

function s(v) {
    return v == null ? "" : String(v);
}
