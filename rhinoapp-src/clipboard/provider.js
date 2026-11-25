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

function onCreate(provider) {
    Packages.android.util.Log.i("clipboard-provider", "provider ready");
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
 * Dispatch one operation.
 *
 * The names match the socket protocol exactly (`status`, `put`, `paste`, `putPaste`, `replace`) so the two
 * transports cannot drift into different vocabularies.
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
    var text = opts.text != null ? s(opts.text) : null;

    try {
        if (m === "status") {
            return reply(Clipboard.status(ctx));
        }
        if (m === "put") {
            if (text === null) {
                return reply({ ok: false, reason: "missing-text", message: "put needs text" });
            }
            return reply(Clipboard.put(ctx, text, opts));
        }
        if (m === "paste") {
            return reply(Clipboard.paste(ctx, opts));
        }
        if (m === "putPaste") {
            if (text === null) {
                return reply({ ok: false, reason: "missing-text", message: "putPaste needs text" });
            }
            return reply(Clipboard.putPaste(ctx, text, opts));
        }
        if (m === "replace") {
            if (text === null) {
                return reply({ ok: false, reason: "missing-text", message: "replace needs text" });
            }
            return reply(Clipboard.replace(ctx, text, opts));
        }
        return reply({
            ok: false, reason: "unknown-method",
            message: "unknown method '" + m +
                "'; expected status, put, paste, putPaste or replace",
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
