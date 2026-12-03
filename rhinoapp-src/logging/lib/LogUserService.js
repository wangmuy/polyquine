// rhinoapp-src/logging/lib/LogUserService.js
//
// Bind Shizuku's UserService and call into the loaded capture handler (host/capture.js).
//
// This is the measurement the logging design depends on, run rather than reasoned about. It reuses the same
// mechanism `virtdisp` uses to reach a privileged shell (`UserServiceBinder` -> `KeepAliveService` -> a loaded JS
// file), with a different file and a different tag so the two capabilities do not share a binding.
//
// ## What is being measured, and why it is not obvious
//
// A UserService runs as `app_process` under Shizuku's identity, so its SELinux domain is **not**
// `untrusted_app_27` — the domain that makes `logcat` print zero bytes to an app (measured). Running a subprocess
// is known to work there (`virtdisp` runs `dumpsys`). Whether that domain may open `/dev/socket/logdr` is a
// separate decision, and it is the one this reports.
//
// Requires in scope: `ProotRuntime` for `getHomeDir`, and the `host/probe.js` file inside this app.

var LogUserService = (function () {

    /** Tag for this app's binding. Distinct from `virtdisp` so neither waits on the other's instance. */
    var TAG = "logging";

    /** KeepAliveService tears the process down when the version changes; bump to force a fresh delegate. */
    var VERSION = 1;

    var binding_ = null;
    var svc = null;
    var handle = -1;

    function s(v) {
        return String(v == null ? "" : v);
    }

    function log(msg) {
        Packages.android.util.Log.i("LoggingProbe", s(msg));
    }

    /**
     * Path to the capture handler inside this app's extracted tree.
     *
     * `capture.js`, not `probe.js`. `probe.js` is the one-off capability check — it exposes only `report` — and
     * loading it here made every capture call answer `'start' is not exposed by .../probe.js`, which reads like a
     * missing operation rather than the wrong file.
     */
    function handlerPath(ctx) {
        var dir = new java.io.File(new java.io.File(ctx.getFilesDir(), "polyapps/logging"), "host");
        return new java.io.File(dir, "capture.js").getAbsolutePath();
    }

    function bindState() {
        try {
            return s(Packages.io.github.wangmuy.polyquine.UserServiceBinder.INSTANCE.stateOf(TAG));
        } catch (e) {
            return "(stateOf failed: " + s(e) + ")";
        }
    }

    function ensureBound(ctx) {
        if (svc != null) return svc;
        try {
            var keeper = Packages.io.github.wangmuy.polyquine.UserServiceBinder;
            var binding = keeper.INSTANCE.request(ctx, TAG, VERSION);
            if (binding == null) {
                log("request returned null (state=" + bindState() + ")");
                return null;
            }
            binding_ = binding;
            var stub = binding.service.get();
            if (stub == null) {
                // Still binding; the callback has not run yet. Not an error.
                log("stub not ready yet (state=" + bindState() + ")");
                return null;
            }
            var h = Number(stub.load(handlerPath(ctx), "main", "{}"));
            if (h < 0) {
                log("handler failed to load at " + handlerPath(ctx));
                keeper.INSTANCE.unbind(TAG, false);
                binding_ = null;
                return null;
            }
            svc = stub;
            handle = h;
            log("bound, handle=" + handle);
            return svc;
        } catch (e) {
            log("ensureBound failed: " + s(e));
            return null;
        }
    }

    /**
     * Run the probe and return its report, or `{error}` explaining why it could not run.
     *
     * The `error` carries `state`, because "no Shizuku permission" and "still binding" both return null from
     * `ensureBound` and need different wording.
     */
    function run(ctx) {
        var bound = ensureBound(ctx);
        if (bound == null) {
            return { error: "not bound", state: bindState() };
        }
        try {
            var raw = bound.invoke(handle, "report", "{}");
            if (raw == null) return { error: "probe wrote no report" };
            var text = s(raw);
            log("report: " + text);
            return { report: text };
        } catch (e) {
            return { error: "invoke failed: " + s(e), state: bindState() };
        }
    }

    /**
     * Call an operation registered by `host.expose` in the loaded handler.
     *
     * Returns the parsed object when the handler produced JSON, or `{error}` describing why nothing came back.
     * Distinguishing "no such operation" from "not bound" matters: the first is a bug in this app, the second is a
     * transient state a retry fixes.
     */
    function invokeOp(ctx, method, args) {
        var bound = ensureBound(ctx);
        if (bound == null) {
            return { error: "not bound", state: bindState() };
        }
        try {
            var payload = args == null ? "{}" : JSON.stringify(args);
            var raw = bound.invoke(handle, method, payload);
            if (raw == null) {
                // `IKeepAlive.invoke` answers null when the operation name is not registered — measured: a handler
                // whose `main` returned an object instead of calling `host.expose` bound fine (`handle=1`) and
                // every invoke was null.
                return { error: "operation not registered: " + method, state: bindState() };
            }
            var text = s(raw);
            try { return JSON.parse(text); } catch (e) { return { text: text }; }
        } catch (e) {
            return { error: "invoke failed: " + s(e), state: bindState() };
        }
    }

    function release() {
        try {
            if (svc != null && handle >= 0) svc.unload(handle);
        } catch (e) { }
        try {
            Packages.io.github.wangmuy.polyquine.UserServiceBinder.INSTANCE.unbind(TAG, true);
        } catch (e) { }
        svc = null;
        handle = -1;
        binding_ = null;
    }

    return { run: run, invoke: invokeOp, release: release, bindState: bindState, TAG: TAG };
})();
