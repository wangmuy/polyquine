// rhinoapp-src/privileged/host/handler.js
//
// The UserService side: expose "start an activity with the shell identity" to any app that binds it.
//
// ## Why one app, and why self-contained
//
// Two apps need the same thing. `virtdisp` starts an activity **onto a virtual display**; `android` starts one on
// whatever display is current. The mechanism is identical and the only difference is the `launchDisplayId` argument,
// so writing it twice would be the "one fact, two copies" shape this project has had to correct repeatedly.
//
// It is a **single self-contained file**, not a `lib/` plus a thin entry point, because of how the privileged side is
// loaded:
//
//     KeepAliveService.load(path, entry, args)
//       val source = file.readText(Charsets.UTF_8)
//       cx.evaluateString(scope, source, file.name, 1, null)   // this one file, nothing else
//
// There is no `lib/` mechanism here — unlike the app side, where `loadAppScript` merges the app's own `lib/` and
// every dependency's. That is why `virtdisp/host/handler.js` is 143 KB and `logging/host/capture.js` is 25 KB, both
// self-contained. This file follows them.
//
// ## How both callers use one file
//
// `UserServiceBinder.request(ctx, tag, version)` binds with `processNameSuffix(tag)`, and `KeepAliveService` then
// loads this file **into that process**. Two apps using different tags therefore get different processes, each
// evaluating this same file. "Shared implementation" means one source and one process per caller — not a shared
// process, which the suffix makes impossible by design.
//
// ## Why `callingPackage = "com.android.shell"` is not a trick
//
// It is what `am` presents when it can reach the service, and uid 0 is allowed to present it. The platform refuses a
// launch that claims another identity without the privilege behind it — measured: `am start --display` throws
// `SecurityException ... at SafeActivityOptions.checkPermissions` even as root, while this reflected call succeeds
// from the same uid. The privilege is real and declared: a UserService only has uid 0 because the user granted it in
// Shizuku.
//
// ## The one way to get `expose` wrong
//
// Operations must be registered with `host.expose(name, fn)`. **The return value of `main` is ignored** — measured in
// this project when a handler returned an object instead: the bind succeeded (`handle=1`) and every `invoke`
// answered null, which reads as "no such operation" rather than "you wired it up wrong".

var privileged = (function () {

    function s(v) { return v == null ? "" : String(v); }

    function log(msg) {
        try { Packages.android.util.Log.i("privileged-host", s(msg)); } catch (e) { }
    }

    /** `USER_CURRENT`, so a launch lands in whichever user is in front rather than assuming user 0. */
    var USER_CURRENT = -2;

    // ------------------------------------------------------------------ reflection

    /**
     * The `IActivityTaskManager` proxy, or null.
     *
     * `ActivityTaskManager.getService()` is `@hide` static; `Class.forName` reaches it because the class exists at
     * runtime even though the SDK stub does not export it. Cached: the proxy does not change, and a lookup per launch
     * would add a reflection walk to every call.
     */
    var cachedService = null;

    function taskService() {
        if (cachedService != null) return cachedService;
        try {
            var ATM = java.lang.Class.forName("android.app.ActivityTaskManager");
            cachedService = ATM.getMethod("getService", null).invoke(null, null);
            return cachedService;
        } catch (e) {
            log("taskService failed: " + s(e));
            return null;
        }
    }

    /**
     * The twelve-argument `startActivityAsUser`, or null.
     *
     * Found by **arity**, not by name alone: the same interface carries several overloads, and picking the wrong one
     * fails with an argument-type error that reads like a platform change rather than a wrong pick.
     */
    var cachedMethod = null;

    function startMethod(taskManager) {
        if (cachedMethod != null) return cachedMethod;
        try {
            var ms = taskManager.getClass().getMethods();
            for (var i = 0; i < ms.length; i++) {
                // `Number(...)` on the arity, and `==` rather than `===`: `getParameterTypes()` returns a Java
                // array, and its `.length` arrives from Rhino as a boxed value, so a strict compare against the
                // literal `12` is false even when the arity is 12. Measured: the candidate list printed
                // `startActivityAsUser/12` while this loop reported "not found", which is the confusing pair that
                // made the real cause visible.
                // **`s(...)` on the name is required, not defensive.** `getName()` returns a Java `String`, which
                // Rhino hands over as an `object`, so `getName() === "startActivityAsUser"` is `false` even for the
                // method we want. Measured: the candidate list printed `startActivityAsUser/12` while this very
                // loop reported "not found" — the confusing pair that identified the cause.
                if (s(ms[i].getName()) === "startActivityAsUser"
                    && Number(ms[i].getParameterTypes().length) === 12) {
                    cachedMethod = ms[i];
                    return cachedMethod;
                }
            }
            // The names, not just the count: "not found among 187 methods" says the route is missing but not
            // *which* route is there instead, and the answer decides whether the arity or the name changed.
            var seen = [];
            for (var j = 0; j < ms.length; j++) {
                var n = ms[j].getName();
                if (n.indexOf("startActivity") >= 0) {
                    seen.push(n + "/" + ms[j].getParameterTypes().length);
                }
            }
            log("startActivityAsUser(12) not found among " + ms.length + " methods; candidates: "
                + seen.join(", "));
            log("class=" + ms.length + ": " + taskManager.getClass().getName());
            return null;
        } catch (e) {
            log("startMethod failed: " + s(e));
            return null;
        }
    }

    /** Whether the reflected route exists here — cheap, and lets a caller decide before trying. */
    function available() {
        var svc = taskService();
        if (svc == null) return false;
        return startMethod(svc) != null;
    }

    // ------------------------------------------------------------------ argument shape

    function parse(text) {
        if (text == null) return {};
        if (typeof text === "object") return text;
        try { return JSON.parse(String(text)); } catch (e) { return {}; }
    }

    /**
     * Rebuild an `Intent` from the serialised form.
     *
     * Only what a launch needs: component, action, data, type, package, categories, flags and three typed extra maps.
     * Anything beyond that (profiler settings, result handling) exists for `am`'s shell use and has no meaning for a
     * launch issued from here.
     */
    function buildIntent(opts) {
        var i = new Packages.android.content.Intent();

        if (opts.action != null) i.setAction(s(opts.action));
        if (opts.data != null) i.setData(Packages.android.net.Uri.parse(s(opts.data)));
        if (opts.type != null) i.setType(s(opts.type));
        if (opts.package != null) i.setPackage(s(opts.package));

        if (opts.categories != null) {
            for (var c = 0; c < opts.categories.length; c++) i.addCategory(s(opts.categories[c]));
        }

        if (opts.component != null) {
            var comp = s(opts.component);
            var slash = comp.indexOf("/");
            if (slash > 0) {
                var pkg = comp.substring(0, slash);
                var cls = comp.substring(slash + 1);
                if (cls.charAt(0) === ".") cls = pkg + cls;
                i.setClassName(pkg, cls);
            }
        }

        if (opts.flags != null) i.addFlags(Number(opts.flags));
        // A launch from a non-Activity context needs this; without it the platform throws instead of launching.
        i.addFlags(Packages.android.content.Intent.FLAG_ACTIVITY_NEW_TASK);

        if (opts.stringExtras != null) {
            for (var k in opts.stringExtras) {
                if (opts.stringExtras.hasOwnProperty(k)) i.putExtra(s(k), s(opts.stringExtras[k]));
            }
        }
        if (opts.intExtras != null) {
            for (var k2 in opts.intExtras) {
                if (opts.intExtras.hasOwnProperty(k2)) i.putExtra(s(k2), Number(opts.intExtras[k2]));
            }
        }
        if (opts.boolExtras != null) {
            for (var k3 in opts.boolExtras) {
                if (opts.boolExtras.hasOwnProperty(k3)) i.putExtra(s(k3), opts.boolExtras[k3] === true);
            }
        }
        return i;
    }

    // ------------------------------------------------------------------ errors

    /**
     * The Java exception class inside a Rhino-wrapped throwable, or "".
     *
     * `getClass()` on what Rhino hands over reports `WrappedException`, not the Java type, so the useful name has to
     * come from the wrapped object. Measured in the `android` app: without this every failure classified as
     * `failed`, which tells a caller nothing about what to do next.
     */
    function exceptionClass(e) {
        try {
            if (e == null) return "";
            try {
                if (e.getWrappedException != null) {
                    var inner = e.getWrappedException();
                    if (inner != null && inner.getClass != null) return s(inner.getClass().getName());
                }
            } catch (e1) { }
            try {
                if (e.getClass != null) return s(e.getClass().getName());
            } catch (e2) { }
            return "";
        } catch (e3) {
            return "";
        }
    }

    function describe(e) {
        try {
            if (e == null) return "unknown error";
            var cls = exceptionClass(e);
            var msg = e.getMessage != null ? s(e.getMessage()) : s(e);
            return cls.length > 0 ? cls + ": " + msg : msg;
        } catch (e2) {
            return "unprintable error";
        }
    }

    // ------------------------------------------------------------------ operations

    /**
     * Start an activity as the shell identity.
     *
     * `displayId` is the whole reason this is shared: absent or null launches on the current display (what `android`
     * wants), a number targets that display (what `virtdisp` wants). `null` rather than a sentinel because
     * `setLaunchDisplayId` is then simply not called, which is what makes the launch behave like an ordinary one.
     *
     * Returns `{ ok, via: "user-service", code }` or `{ ok: false, reason, message }`. Never throws: the caller is a
     * script across a binder, and an exception there reads as "the capability is broken" rather than "this platform
     * does not have the method".
     */
    function startActivityImpl(argsJson) {
        var opts = parse(argsJson);

        var intent;
        try {
            intent = buildIntent(opts);
        } catch (e) {
            return { ok: false, reason: "bad-request", via: "user-service", message: describe(e) };
        }

        var svc = taskService();
        if (svc == null) {
            return {
                ok: false, reason: "no-service", via: "user-service",
                message: "ActivityTaskManager.getService() is not reachable; reflection is blocked on this platform",
            };
        }
        var m = startMethod(svc);
        if (m == null) {
            return {
                ok: false, reason: "unsupported", via: "user-service",
                message: "startActivityAsUser/12 is not present; this platform's signature differs",
            };
        }

        try {
            var options = Packages.android.app.ActivityOptions.makeBasic();
            var displayId = opts.displayId == null ? null : Number(opts.displayId);
            if (displayId != null) options.setLaunchDisplayId(displayId);

            // (caller, callingPackage, callingFeatureId, intent, resolvedType, resultTo, resultWho,
            //  requestCode, flags, profilerInfo, options, userId)
            // **Every primitive must be a Java primitive, not a JS number.** Rhino widens a JS number to
            // `java.lang.Double`, and the proxy rejects it: measured,
            //   "argument 8 has type int, got java.lang.Double"
            // which is `requestCode`/`flags` here. `Integer.valueOf` gives a real `int` for the boxed slots, and
            // `java.lang.Integer.valueOf` is used rather than a cast because `arguments` are matched by runtime
            // type, not by the declared parameter list.
            var intZero = java.lang.Integer.valueOf(0);
            var userId = java.lang.Integer.valueOf(USER_CURRENT);
            var result = m.invoke(
                svc,
                null,
                java.lang.String.valueOf("com.android.shell"),  // the identity the platform trusts
                null,
                intent,
                null,
                null, null,
                intZero,                                        // requestCode (int)
                intZero,                                        // flags (int)
                null,
                options.toBundle(),
                userId);                                        // userId (int)
            var code = Number(result);
            // A refused launch returns a negative code rather than throwing, so the value has to be checked —
            // "did not throw" is not "launched".
            if (code < 0) {
                return {
                    ok: false, reason: "refused", via: "user-service", code: code,
                    displayId: displayId,
                    message: "startActivityAsUser returned " + code,
                };
            }
            return { ok: true, via: "user-service", code: code, displayId: displayId };
        } catch (e2) {
            return { ok: false, reason: "invoke-failed", via: "user-service", message: describe(e2) };
        }
    }

    return {
        startActivity: startActivityImpl,
        available: available,
        describe: describe,
        exceptionClass: exceptionClass,
    };
})();

/**
 * Entry point named by `KeepAliveService.load`.
 *
 * `host.expose` is the contract; the return value is ignored. See the header.
 */
function main(host, argsJson) {
    host.expose("start-activity", function (argJson) {
        try {
            return JSON.stringify(privileged.startActivity(argJson));
        } catch (e) {
            return JSON.stringify({
                ok: false, reason: "bad-request", via: "user-service", message: privileged.describe(e),
            });
        }
    });
    host.expose("available", function (argJson) {
        try {
            return JSON.stringify({ ok: true, via: "user-service", available: privileged.available() });
        } catch (e) {
            return JSON.stringify({
                ok: false, via: "user-service", available: false, message: privileged.describe(e),
            });
        }
    });
    try { Packages.android.util.Log.i("privileged-host", "handler ready"); } catch (e) { }
}
