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

function onCreate(provider) {
    Packages.android.util.Log.i("screenops-provider", "provider ready");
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
    var opts = {};
    if (arg != null && s(arg).length > 0) {
        try {
            opts = JSON.parse(s(arg));
        } catch (eParse) {
            return reply({
                ok: false, reason: "bad-arg",
                message: "bad JSON argument: " + describe(eParse),
            });
        }
    }

    var ctx = provider.getContext();
    var m = s(method);

    try {
        if (m === "tree") {
            // `ScreenOps.tree` is the same function the app's own UI calls, so there is one implementation
            // of "read a display" — delegation to `virtdisp`, accessibility, and `uiautomator` all live in
            // there. It takes a display id, not an options object.
            return reply(ScreenOps.tree(ctx, opts.display != null ? opts.display : opts.id));
        }
        if (m === "displays") {
            return reply({ ok: true, displays: ScreenOps.displays() });
        }
        if (m === "privileged") {
            // Whether a privileged reader is available at all, so a caller can decide before asking for a
            // tree. Cheap: it probes, it does not create anything.
            return reply({
                ok: true,
                privileged: ScreenOps.privilegedAvailable(),
                virtdisp: ScreenOps.virtdispReachable(ctx),
            });
        }
        return reply({
            ok: false, reason: "unknown-method",
            message: "unknown method '" + m + "'; expected tree, displays or privileged",
        });
    } catch (e) {
        return reply({ ok: false, reason: "threw", message: describe(e) });
    }
}

// No `query`/`insert`/`update`/`delete`/`getType` stubs.
//
// `ScriptedProvider` looks each one up by name and treats "not defined" as "this provider does not serve
// it", which is the same thing a `return null` stub would say — so the stubs only added code. And
// `delete` cannot be spelled as a function name at all: it is a reserved word, and Rhino rejects the file
// with `在函数参数前面缺少 "("` pointing at that line. (Measured; that message names a position, not a
// reason, so it took a moment to see.)

function onDestroy(provider) { }
