// provider.js — virtdisp over `content call`.
//
// An RPC shim: one method call in, one JSON string out. `content call` renders the reply as
// `Result: Bundle[{value=<json>}]`, so the caller strips a fixed prefix and a fixed two-character
// suffix — that is the whole protocol.
//
// The app supplies this file because `ScriptedProvider` loads `<app>/provider.js` from the app named
// in the request, so `Virtdisp` and its `dependencies` are available here exactly as in `index.js`.
//
// NOTE: this is **not** the primary transport. The CLI uses the bridge socket, because `content` is a
// shell script that calls `app_process` relatively and therefore needs `/system/bin` on PATH — which
// only happens when the sandbox's "Android commands" switch is on. This file exists for callers
// outside the sandbox (`adb shell`, another app) where that constraint does not apply.

function onCreate(provider) {
    android.util.Log.i("virtdisp-provider", "provider ready");
    return true;
}

/**
 * Dispatch one operation.
 *
 * `arg` is the JSON payload. Returns a Bundle with a single `value` key holding the reply as JSON.
 */
function call(provider, method, arg, extras) {
    var opts = {};
    if (arg != null && String(arg).length > 0) {
        try {
            opts = JSON.parse(String(arg));
        } catch (eParse) {
            return reply({ ok: false, message: "bad JSON argument: " + eParse });
        }
    }
    var ctx = provider.getContext();

    try {
        if (method === "list") {
            return reply(Virtdisp.list(ctx));
        }
        if (method === "create") {
            return reply(Virtdisp.create(ctx, opts));
        }
        if (method === "destroy") {
            return reply(Virtdisp.destroy(ctx, opts.id));
        }
        if (method === "launch") {
            return reply(Virtdisp.launch(ctx, opts.id, opts["package"], opts.activity, opts));
        }
        if (method === "tree") {
            return reply(Virtdisp.tree(ctx, opts.id, opts));
        }
        if (method === "tasks") {
            return reply(Virtdisp.tasks(ctx));
        }
        if (method === "move") {
            return reply(Virtdisp.move(ctx, opts.taskId, opts.to));
        }
        if (method === "finish") {
            return reply(Virtdisp.finish(ctx, opts.id, opts.keep, opts));
        }
        if (method === "observe") {
            return reply(Virtdisp.observe(ctx, opts.id, opts));
        }
        if (method === "rotate") {
            return reply(Virtdisp.rotate(ctx, opts.id, opts.rotation));
        }
        if (method === "frame") {
            return reply(Virtdisp.frame(ctx, opts.id, opts));
        }
        if (method === "probe") {
            return reply(Virtdisp.probe(ctx, opts.id));
        }
        if (method === "inject") {
            return reply(Virtdisp.inject(ctx, opts.id, opts.action, opts));
        }
        if (method === "preview") {
            return reply(Virtdisp.preview(ctx, opts));
        }
        return reply({ ok: false, message: "unknown method: " + String(method) });
    } catch (e) {
        return reply({ ok: false, message: String(e) });
    }
}

/** Wrap [obj] as the single `value` entry a caller strips back off. */
function reply(obj) {
    var text = JSON.stringify(obj == null ? { ok: false, message: "no reply" } : obj);
    var out = new Packages.android.os.Bundle();
    // One key, always `value`: the caller's strip rule depends on that and on nothing else.
    out.putString("value", text);
    return out;
}