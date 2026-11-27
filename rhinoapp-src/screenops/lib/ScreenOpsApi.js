// ScreenOpsApi — the provider's dispatch, reachable from the bridge socket as well.
//
// ## Why this file exists
//
// `provider.js` had the whole dispatch already: one method name in, one JSON string out, backed by
// `lib/ScreenOps.js`. What it did **not** have was a second door. The bridge socket needs the same dispatch, and
// both scripts are separate Rhino scopes, so `lib/*.js` — which is evaluated into **both** — is the only place
// the code can live.
//
// ## What `screenops` actually needs a bridge for
//
// Only `tree`. `tap`, `swipe`, `key` and `capture` are shell commands run straight from the sandbox, and `displays`
// is answered without any app at all; `tree` needs a `UiAutomation`, which is an object this app must own. Reading
// a hierarchy was previously reachable only through `virtdisp`'s bridge or through `content call` with `rish`.
//
// ## Why the reply shape matches `virtdisp`'s
//
// A caller should not have to branch on which route answered. `tree` returns the same JSON whether it came from
// this app, from `virtdisp`, or from the accessibility service — the `path` field says which, and nothing else
// differs.
//
// Depends on `ScreenOps` from `lib/ScreenOps.js`.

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
     * Dispatch one operation. `arg` is the JSON payload. Returns a JSON string.
     *
     * Same methods as `provider.js`, same replies — deliberately, because a caller that got one route to work
     * should not have to learn a second.
     */
    function dispatch(ctx, method, arg, extras) {
        var opts = {};
        if (arg != null && s(arg).length > 0) {
            // The bridge hands `arg` over as text, which may already be an object literal from the router's own
            // parse. Treating a non-string as an object rather than re-parsing it keeps both callers working.
            if (typeof arg === "object") {
                opts = arg;
            } else {
                try {
                    opts = JSON.parse(s(arg));
                } catch (eParse) {
                    return json({ ok: false, reason: "bad-arg", message: "bad JSON argument: " + describe(eParse) });
                }
            }
        }

        var m = s(method);
        try {
            if (m === "tree") {
                return json(ScreenOps.tree(ctx, opts.display != null ? opts.display : opts.id));
            }
            if (m === "displays") {
                return json({ ok: true, displays: ScreenOps.displays() });
            }
            if (m === "privileged") {
                return json({
                    ok: true,
                    privileged: ScreenOps.privilegedAvailable(),
                    virtdisp: ScreenOps.virtdispReachable(ctx),
                    // Naming the accessibility state here is what makes a failed `tree` diagnosable: without it a
                    // caller cannot tell "the service is off" from "the service is on but cannot see that
                    // display", and those need different fixes.
                    accessibility: ScreenOps.accessibilityAvailable(),
                });
            }
            return json({
                ok: false,
                reason: "unknown-method",
                message: "unknown method '" + m + "'; expected tree, displays or privileged",
            });
        } catch (e) {
            return json({ ok: false, reason: "threw", message: describe(e) });
        }
    }

    ScreenOpsApi = {
        dispatch: dispatch,
        describe: describe,
    };
})();
