// VirtdispApi — the provider's dispatch, reachable from the bridge socket as well.
//
// ## Why this file exists
//
// `provider.js` had the whole dispatch: fourteen method names in, one JSON string out, backed by
// `lib/Virtdisp.js`. What it did not have was a second door on the **shared** router. The app publishes its own
// socket (`polyquine-virtdisp`, load-bearing because a display outlives the call that created it), but that socket
// only exists once the app has been opened — so a launcher-side prewarm had no way to bring it up, and a CLI on a
// cold device answered `unknown-app`.
//
// ## Why `virtdisp` does not move onto the router
//
// Its request shape is `{"op":…}` with no `app` field, its own serve loop parses that, and its state is a live
// process rather than a request/response. So the socket stays, and this file is what the router shares with it —
// the same operations, reachable both ways, without changing the socket's vocabulary.
//
// Depends on `Virtdisp` from `lib/Virtdisp.js`.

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
     * The method names are the ones the socket already uses, so a caller that knows one transport knows both.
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
                    return json({ ok: false, message: "bad JSON argument: " + describe(eParse) });
                }
            }
        }

        var m = s(method);
        try {
            if (m === "list") return json(Virtdisp.list(ctx));
            if (m === "create") return json(Virtdisp.create(ctx, opts));
            if (m === "destroy") return json(Virtdisp.destroy(ctx, opts.id));
            if (m === "launch") return json(Virtdisp.launch(ctx, opts.id, opts["package"], opts.activity, opts));
            if (m === "tree") return json(Virtdisp.tree(ctx, opts.id, opts));
            if (m === "tasks") return json(Virtdisp.tasks(ctx));
            if (m === "move") return json(Virtdisp.move(ctx, opts.taskId, opts.to));
            if (m === "finish") return json(Virtdisp.finish(ctx, opts.id, opts.keep, opts));
            if (m === "observe") return json(Virtdisp.observe(ctx, opts.id, opts));
            if (m === "rotate") return json(Virtdisp.rotate(ctx, opts.id, opts.rotation));
            if (m === "frame") return json(Virtdisp.frame(ctx, opts.id, opts));
            if (m === "probe") return json(Virtdisp.probe(ctx, opts.id));
            if (m === "inject") return json(Virtdisp.inject(ctx, opts.id, opts.action, opts));
            if (m === "preview") return json(Virtdisp.preview(ctx, opts));
            return json({ ok: false, message: "unknown method: " + m });
        } catch (e) {
            return json({ ok: false, message: describe(e) });
        }
    }

    VirtdispApi = {
        dispatch: dispatch,
        describe: describe,
    };
})();
