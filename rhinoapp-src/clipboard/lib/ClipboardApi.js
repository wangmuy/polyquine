// ClipboardApi — the provider's dispatch, reachable from the bridge socket as well.
//
// ## Why this file exists
//
// `provider.js` had the whole dispatch: one method name in, one JSON string out, backed by `lib/Clipboard.js`.
// What it did not have was a **second door**. The bridge socket needs the same dispatch, and both scripts are
// separate Rhino scopes, so `lib/*.js` — evaluated into **both** — is the only place the code can live.
//
// ## Why `clipboard` needs a bridge at all
//
// It has published a socket of its own (`polyquine-clipboard`) since it was written, and the CLI prefers it. What
// it lacked was registration on the **shared** router, so a launcher-side prewarm had no way to bring it up: the
// socket only appears when the app is opened, which is the same "open an app to use a CLI" problem the other
// capabilities had.
//
// Depends on `Clipboard` from `lib/Clipboard.js`.

(function () {

    function s(v) { return v == null ? "" : String(v); }

    function describe(e) {
        try {
            if (e == null) return "unknown error";
            if (e.getMessage != null) return String(e.getMessage());
            return String(e);
        } catch (e2) {
            return "unprintable error";
        }
    }

    function json(obj) { return JSON.stringify(obj); }

    /**
     * Dispatch one operation. Returns a JSON string.
     *
     * The names match the socket protocol exactly (`status`, `put`, `paste`, `putPaste`, `replace`) so the two
     * transports cannot drift into different vocabularies — that was already `provider.js`'s rule, and it is why
     * this file is a move rather than a rewrite.
     */
    function dispatch(ctx, method, arg, extras) {
        var opts = {};
        if (arg != null) {
            if (typeof arg === "object") {
                opts = arg;
            } else if (s(arg).length > 0) {
                try {
                    opts = JSON.parse(s(arg));
                } catch (eParse) {
                    return json({ ok: false, reason: "bad-arg", message: "bad JSON argument: " + describe(eParse) });
                }
            }
        }

        var m = s(method);
        var text = opts.text != null ? s(opts.text) : null;

        try {
            if (m === "status") {
                return json(Clipboard.status(ctx));
            }
            if (m === "put") {
                if (text === null) {
                    return json({ ok: false, reason: "missing-text", message: "put needs text" });
                }
                return json(Clipboard.put(ctx, text, opts));
            }
            if (m === "paste") {
                return json(Clipboard.paste(ctx, opts));
            }
            if (m === "putPaste") {
                if (text === null) {
                    return json({ ok: false, reason: "missing-text", message: "putPaste needs text" });
                }
                return json(Clipboard.putPaste(ctx, text, opts));
            }
            if (m === "replace") {
                if (text === null) {
                    return json({ ok: false, reason: "missing-text", message: "replace needs text" });
                }
                return json(Clipboard.replace(ctx, text, opts));
            }
            return json({
                ok: false,
                reason: "unknown-method",
                message: "unknown method '" + m + "'; expected status, put, paste, putPaste or replace",
            });
        } catch (e) {
            return json({ ok: false, reason: "threw", message: describe(e) });
        }
    }

    ClipboardApi = {
        dispatch: dispatch,
        describe: describe,
    };
})();
