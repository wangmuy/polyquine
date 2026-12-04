// rhinoapp-src/android/lib/PrivilegedPath.js
//
// The privileged half of the `android` CLI: bind the `privileged` UserService and ask it to launch with the shell
// identity.
//
// ## What this adds over `AndroidApi`
//
// `AndroidApi` runs in the app's own process, where the operations are limited to what the app's permissions cover.
// Measured: `startActivity` to another app works there, but a protected broadcast, a provider that declares a
// permission this app lacks, and another app's unexported activity all fail — and failing is the correct outcome for
// a plain app. This file reaches the same operations with uid 0.
//
// ## Why a bound UserService and not `rish`
//
// `rish` reaches uid 0 too, but through a broadcast fallback that a frozen manager eats. Measured during this
// change: four consecutive wake attempts all answered `Request timeout` /
// `Shizuku 界面进程被系统冻结，广播被丢弃，命令没有执行。` A bound UserService is the same identity without that hop,
// and it fails by not connecting — a state a caller can see and report — rather than by eating a command.
//
// ## Why privilege is not a superset
//
// Measured in this project (`clipboard`): uid 0 could **write** the clipboard but not read it back, because AMS has
// no process record for an `app_process` service. So `via` is carried through every reply: "ok" from the app and "ok"
// from the UserService mean different things about the device, and a caller debugging one needs to know which.

var PrivilegedPath = (function () {

    /** Binding tag. Distinct per app so two callers do not share a process — `processNameSuffix` keys off this. */
    var TAG = "android-privileged";

    /** Bump when `privileged/host/handler.js` changes in a way a live instance must not keep serving. */
    var VERSION = 1;

    var binding_ = null;
    var svc = null;
    var handle = -1;

    function s(v) { return v == null ? "" : String(v); }

    function log(msg) {
        try { Packages.android.util.Log.i("AndroidPriv", s(msg)); } catch (e) { }
    }

    /** Where the handler lives, in this app's extracted tree. */
    function handlerPath(ctx) {
        var dir = new java.io.File(new java.io.File(ctx.getFilesDir(), "polyapps/privileged"), "host");
        return new java.io.File(dir, "handler.js").getAbsolutePath();
    }

    function bindState() {
        try {
            return s(Packages.io.github.wangmuy.polyquine.UserServiceBinder.INSTANCE.stateOf(TAG));
        } catch (e) {
            return "(stateOf failed: " + s(e) + ")";
        }
    }

    /**
     * Whether the privileged path could answer right now, without trying an operation.
     *
     * Three distinct answers, because they call for different next steps:
     *   `{ ok: true }`                    bound and the handler reports the route exists
     *   `{ ok: false, reason: "not-authorized" }`  Shizuku is running but this app is not allowed
     *   `{ ok: false, reason: "not-running" }`     Shizuku itself is not answering
     */
    function probe(ctx) {
        var state = shizukuState();
        if (state !== "granted") {
            return { ok: false, reason: state === "no-binder" ? "not-running" : "not-authorized", state: state };
        }
        var bound = ensureBound(ctx);
        if (bound == null) {
            return { ok: false, reason: "not-bound", state: bindState() };
        }
        try {
            var raw = bound.invoke(handle, "available", "{}");
            if (raw == null) {
                return { ok: false, reason: "no-answer", state: bindState() };
            }
            var r = JSON.parse(s(raw));
            if (r.available !== true) {
                return {
                    ok: false, reason: "unsupported",
                    message: r.message == null ? "the platform lacks the reflected route" : s(r.message),
                    state: bindState(),
                };
            }
            return { ok: true, state: bindState() };
        } catch (e) {
            return { ok: false, reason: "invoke-failed", message: s(e), state: bindState() };
        }
    }

    /** Shizuku's own state, which is what a refusal should quote rather than paraphrasing. */
    function shizukuState() {
        try {
            var st = ShizukuHelper.permissionState();
            if (st == null) return "unknown";
            return s(st.state);
        } catch (e) {
            return "unavailable";
        }
    }

    /**
     * Bind once and load the handler.
     *
     * The binding is asynchronous: `request` returns immediately and the stub appears later, so a null here is
     * "not yet" as often as "no". The caller retries rather than reporting a refusal — measured in the `logging` app,
     * where treating the first attempt as a refusal made the feature look broken once and fine afterwards.
     */
    /**
     * How long to wait for the binding, and how often to look.
     *
     * The bind is asynchronous and the stub appears on a callback: measured, `bindUserService` was issued at
     * 14:29:55.911 and `onServiceConnected` arrived at 14:29:56.537 — 626 ms later. A single check therefore reports
     * "not bound" on a device that is about to be bound, which reads as "this device cannot do it" and is the worst
     * possible wrong answer.
     *
     * Bounded rather than a loop with no ceiling: a frozen Shizuku would otherwise make the caller hang, and a hang
     * is indistinguishable from a crash to an agent.
     */
    var BIND_WAIT_MS = 4000;
    var BIND_POLL_MS = 200;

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

            // Poll for the stub instead of checking once. See BIND_WAIT_MS for the measured reason.
            var stub = binding.service.get();
            var waited = 0;
            while (stub == null && waited < BIND_WAIT_MS) {
                try {
                    java.lang.Thread.sleep(BIND_POLL_MS);
                } catch (eSleep) {
                    break;
                }
                waited += BIND_POLL_MS;
                stub = binding.service.get();
            }
            if (stub == null) {
                log("still binding after " + waited + "ms (state=" + bindState() + ")");
                return null;
            }
            log("stub ready after " + waited + "ms");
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
     * Launch through the UserService.
     *
     * `displayId` is passed through when given: `android` leaves it null (current display), `virtdisp` sets it. The
     * handler has one operation for both.
     */
    function startActivity(ctx, opts) {
        var bound = ensureBound(ctx);
        if (bound == null) {
            return {
                ok: false, reason: "not-bound", via: "user-service",
                state: bindState(),
                message: "the privileged service is not bound; Shizuku may be starting or frozen",
            };
        }
        var payload = {
            component: opts.component == null ? null : s(opts.component),
            action: opts.action == null ? null : s(opts.action),
            data: opts.data == null ? null : s(opts.data),
            type: opts.type == null ? null : s(opts.type),
            package: opts.package == null ? null : s(opts.package),
            categories: opts.categories == null ? null : opts.categories,
            flags: opts.flags == null ? null : Number(opts.flags),
            stringExtras: opts.stringExtras == null ? null : opts.stringExtras,
            intExtras: opts.intExtras == null ? null : opts.intExtras,
            boolExtras: opts.boolExtras == null ? null : opts.boolExtras,
            displayId: opts.displayId == null ? null : Number(opts.displayId),
        };
        try {
            var raw = bound.invoke(handle, "start-activity", JSON.stringify(payload));
            if (raw == null) {
                return { ok: false, reason: "no-answer", via: "user-service", state: bindState() };
            }
            var r = JSON.parse(s(raw));
            // The handler already reports `via`; if it somehow did not, this path is the answer.
            if (r.via == null) r.via = "user-service";
            return r;
        } catch (e) {
            return { ok: false, reason: "invoke-failed", via: "user-service", message: s(e), state: bindState() };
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

    return {
        probe: probe,
        startActivity: startActivity,
        release: release,
        bindState: bindState,
        shizukuState: shizukuState,
        TAG: TAG,
    };
})();
