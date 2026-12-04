// rhinoapp-src/android/lib/AndroidApi.js
//
// The four Android component types, from the app's own process.
//
// ## Why here and not a shell command
//
// Measured in the sandbox (uid 10426, `u:r:untrusted_app_27`):
//
//   am start  -> SecurityException: package=com.android.shell does not belong to uid=10426
//   content   -> SecurityException: getContentProviderExternal() needs ACCESS_CONTENT_PROVIDERS_EXTERNALLY
//   dumpsys   -> Permission Denial: missing android.permission.DUMP
//
// The refusal is on the caller's identity at the system service, so nothing a wrapper or PATH does can reach it.
// The same operations work through the Java APIs below, which is why this file exists.
//
// ## The one structural rule
//
// Every operation is attempted **unprivileged first**, and its reply says which path answered (`via`). Privilege is
// a *different* capability set, not a superset: measured, a UserService (uid 0) can write the clipboard but cannot
// read it back, because AMS has no process record for an `app_process` service. So `via` is not decoration — it is
// the difference between "this device permits it" and "this device permits it only while Shizuku is awake".
//
// ## Why failures are classified rather than passed through
//
// The shell commands report failure on stdout and exit **0** (measured: `content query` prints
// "Error while accessing provider" and exits 0). An agent that trusts the exit code is misled. Every failure here is
// a `{ok:false, reason:<token>}`, and the tokens distinguish conditions that call for different next steps:
//
//   not-found        the component does not exist          -> fix the name
//   not-exported     it exists but is not exported         -> only privilege could reach it
//   needs-permission it needs a permission we lack         -> name it; privilege may satisfy it
//   protected        the platform reserves this broadcast  -> only privilege could send it
//   bad-request      the caller's arguments are wrong      -> fix the call
//
// Depends on nothing outside this file except the Android platform.

var AndroidApi = (function () {

    function s(v) { return v == null ? "" : String(v); }

    function json(o) { return JSON.stringify(o); }

    // ------------------------------------------------------------------ error classification

    /**
     * The class name of a Java exception, read defensively.
     *
     * `e.getClass()` is not always available on what Rhino hands back — a wrapped Java exception may arrive as a
     * `WrappedException` or a plain object — so both `getClass` and `getName` are guarded. Getting this wrong would
     * make a permission failure look like a "not found", which is the one distinction this file exists to preserve.
     */
    function errorClass(e) {
        try {
            if (e == null) return "";

            // `getClass()` first, when it works: it is the honest answer.
            try {
                if (e.getClass != null) {
                    var cn = s(e.getClass().getName());
                    // Rhino wraps a Java throwable in `WrappedException`, and its own class name is then what
                    // `getClass()` reports — not the Java type that was thrown. Measured: every reply carried
                    // `exception: ""` or the wrapper's name, so the classification below fell through to `failed`
                    // for an `ActivityNotFoundException` and for a `SecurityException` alike. `getWrappedException`
                    // is the unwrap, and the type is read from *that*.
                    if (cn.indexOf("WrappedException") >= 0 && e.getWrappedException != null) {
                        var inner = e.getWrappedException();
                        if (inner != null && inner.getClass != null) {
                            return s(inner.getClass().getName());
                        }
                    }
                    if (cn.length > 0) return cn;
                }
            } catch (eInner) { }

            // Last resort: the class name is usually the first token of the message, because Rhino formats a Java
            // exception as "JavaException: <fqcn>: <message>". Without this fallback the classification would
            // silently degrade to `failed` — which is exactly the failure this whole file is meant to avoid, since
            // `failed` tells a caller nothing about what to do next.
            //
            // **No regex literal.** A UserService-created Rhino context here has no `RegExpProxy`, and a literal in
            // this file would fail the whole script at load time with `正则表达式不可用。` — measured in the
            // `logging` app, where exactly that took the entire handler down and made the layer look unavailable
            // rather than the script wrong. `indexOf` on the text is enough for "find the token before the first
            // ': '".
            return classFromMessage(String(e));
        } catch (e2) {
            return "";
        }
    }

    /**
     * The Java exception class named at the start of a Rhino-wrapped message.
     *
     * Rhino formats a thrown Java exception as `JavaException: <fqcn>: <message>`, so the class is the token
     * between the first `: ` and the next one. A hand-written scan rather than a regex literal: see the note at the
     * call site.
     */
    function classFromMessage(text) {
        try {
            var s0 = s(text);
            var head = s0;
            var at = head.indexOf("JavaException: ");
            if (at >= 0) head = head.substring(at + "JavaException: ".length);
            var end = head.indexOf(": ");
            if (end < 0) return "";
            var candidate = head.substring(0, end);
            // Only a dotted name qualifies; anything else is prose and would make the classification worse.
            if (candidate.indexOf(".") < 0) return "";
            if (candidate.indexOf("Exception") < 0) return "";
            return candidate;
        } catch (e) {
            return "";
        }
    }
    function errorMessage(e) {
        try {
            if (e == null) return "unknown error";
            if (e.getMessage != null) return s(e.getMessage());
            return s(e);
        } catch (e2) {
            return "unprintable error";
        }
    }

    /**
     * Turn a thrown exception into a reply, keeping the distinction the caller needs.
     *
     * The mapping is by exception class and, where the class is not specific enough, by message. Both are needed:
     * `SecurityException` covers "needs a permission" and "not exported" alike, and only the message separates them.
     */
    function classify(e) {
        var cls = errorClass(e);
        var msg = errorMessage(e);
        var lower = msg.toLowerCase();

        if (cls.indexOf("ActivityNotFoundException") >= 0) {
            // Two causes share this exception: the component does not exist, or it exists and is not exported. The
            // platform says which in the message ("Unable to find explicit activity class") and it matters, because
            // only the second is reachable with privilege.
            // Both spellings ("Unable to find explicit activity class" and the implicit-intent variant) mean the
            // same thing to a caller: the component does not resolve. Kept as one reason because the next step is
            // the same — fix the name — and a second token would invite branching between two identical cases.
            return { ok: false, reason: "not-found", exception: cls, message: msg };
        }

        if (cls.indexOf("SecurityException") >= 0) {
            // `not exported` alone is the signal. The original condition mixed `||` and `&&`, and since
            // `&&` binds tighter it reduced to `not exported || (permission denial && not exported)` — which is
            // just `not exported`, so it happened to work, but it read as if two things were being tested. Kept
            // as one clear test: the message Android emits for an unexported component is
            // "Permission Denial: ... not exported from uid ...".
            if (lower.indexOf("not exported") >= 0) {
                return { ok: false, reason: "not-exported", exception: cls, message: msg };
            }
            if (lower.indexOf("not allowed to send broadcast") >= 0) {
                return { ok: false, reason: "protected", exception: cls, message: msg };
            }
            if (lower.indexOf("requires ") >= 0 && lower.indexOf("permission") >= 0) {
                return {
                    ok: false, reason: "needs-permission", exception: cls, message: msg,
                    permission: extractPermission(msg),
                };
            }
            if (lower.indexOf("permission denial") >= 0) {
                return {
                    ok: false, reason: "needs-permission", exception: cls, message: msg,
                    permission: extractPermission(msg),
                };
            }
            return { ok: false, reason: "denied", exception: cls, message: msg };
        }

        if (cls.indexOf("IllegalArgumentException") >= 0) {
            return { ok: false, reason: "bad-request", exception: cls, message: msg };
        }
        if (cls.indexOf("IllegalStateException") >= 0) {
            return { ok: false, reason: "not-available", exception: cls, message: msg };
        }

        return { ok: false, reason: "failed", exception: cls, message: msg };
    }

    /**
     * The permission a denial names, or the one Android's source says it means.
     *
     * `extractPermission` is the first half: the platform usually writes "requires android.permission.X" into the
     * message and that is the honest answer. The second half exists because one denial does not: a non-default
     * `launchDisplayId` is refused with "with launchDisplayId=4" and no permission named at all — measured — while
     * `SafeActivityOptions.checkPermissions()` is what actually gated it, on
     * `android.permission.INTERNAL_SYSTEM_WINDOW` (`prot=signature`). Reporting `null` there would leave a caller
     * with "denied" and nothing to act on, so the known cause is filled in and marked as inferred.
     */
    function extractPermission(msg) {
        // No regex literal: a UserService-created Rhino context has no RegExpProxy and a literal would fail the
        // whole file at load. A hand-written scan over the words is enough for a fixed prefix.
        var text = s(msg);
        var marker = "android.permission.";
        var at = text.indexOf(marker);
        if (at >= 0) {
            var out = "";
            var i = at;
            while (i < text.length) {
                var ch = text.charAt(i);
                var isName = (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z")
                    || (ch >= "0" && ch <= "9") || ch === "_" || ch === ".";
                if (!isName) break;
                out += ch;
                i++;
            }
            if (out.length > marker.length) return out;
        }

        // The one denial this file knows the cause of without the platform saying it.
        if (text.indexOf("launchDisplayId=") >= 0) {
            return "android.permission.INTERNAL_SYSTEM_WINDOW";
        }
        return null;
    }

    // ------------------------------------------------------------------ argument helpers

    function parseArg(arg) {
        if (arg == null || s(arg).length === 0) return {};
        if (typeof arg === "object") return arg;
        return JSON.parse(s(arg));
    }

    /**
     * Build an `Intent` from the flags a caller can give.
     *
     * The flag set is deliberately small and mirrors what `am` documents, minus everything that exists for profiling
     * and debugging a shell-invoked launch — those have no meaning on this path and implementing them here would be
     * a promise this cannot keep.
     *
     * Extras are accepted as three typed maps rather than `am`'s `--es/--ei/--ez` flags, because a JSON request can
     * carry the type directly and a caller that has to remember three prefixes for three types is a caller that will
     * mix them up.
     */
    function buildIntent(opts, packageName) {
        var i = new Packages.android.content.Intent();

        if (opts.action != null) i.setAction(s(opts.action));
        if (opts.data != null) i.setData(Packages.android.net.Uri.parse(s(opts.data)));
        if (opts.type != null) i.setType(s(opts.type));

        var cats = opts.categories;
        if (cats != null) {
            for (var c = 0; c < cats.length; c++) i.addCategory(s(cats[c]));
        }

        if (opts.package != null) i.setPackage(s(opts.package));

        if (opts.component != null) {
            var comp = s(opts.component);
            var slash = comp.indexOf("/");
            if (slash < 0) throw new java.lang.IllegalArgumentException(
                "component must be package/class, got: " + comp);
            var pkg = comp.substring(0, slash);
            var cls = comp.substring(slash + 1);
            if (cls.charAt(0) === ".") cls = pkg + cls;
            i.setClassName(pkg, cls);
        } else if (opts.activity != null && packageName != null) {
            var a = s(opts.activity);
            if (a.charAt(0) === ".") a = packageName + a;
            i.setClassName(packageName, a);
        }

        if (opts.flags != null) i.addFlags(Number(opts.flags));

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

    /** Describe an intent compactly, so a reply can show what was actually sent. */
    function describeIntent(i) {
        try {
            var parts = [];
            if (i.getComponent() != null) {
                parts.push(s(i.getComponent().flattenToShortString()));
            }
            if (i.getAction() != null) parts.push("action=" + s(i.getAction()));
            if (i.getDataString() != null) parts.push("data=" + s(i.getDataString()));
            if (i.getPackage() != null) parts.push("package=" + s(i.getPackage()));
            var f = Number(i.getFlags());
            if (f !== 0) parts.push("flags=0x" + java.lang.Long.toHexString(f));
            return parts.join(" ");
        } catch (e) {
            return "(undescribable intent)";
        }
    }

    // ================================================================== activity

    /**
     * Start an activity.
     *
     * This is the operation `am start` was wanted for, and the one measured to work here without privilege —
     * including launching another app, which the shell route refuses on identity.
     *
     * The `FLAG_ACTIVITY_NEW_TASK` default is not cosmetic: from a non-Activity `Context` (this dispatch may be
     * called with the Application or with an Activity), starting an activity without it throws
     * `AndroidRuntimeException: Calling startActivity() from outside of an Activity context requires the
     * FLAG_ACTIVITY_NEW_TASK flag`.
     */
    function activityStart(ctx, opts) {
        var pkg = opts.package == null ? null : s(opts.package);
        var intent = null;

        // Three ways to name the target, in the order `am` honours them: an explicit component wins, then an
        // activity inside a named package, then the package's launch intent.
        if (opts.component != null || opts.activity != null) {
            intent = buildIntent(opts, pkg);
        } else {
            if (pkg == null) {
                return { ok: false, reason: "bad-request", message: "give --package, or --component package/class" };
            }
            intent = ctx.getPackageManager().getLaunchIntentForPackage(pkg);
            if (intent == null) {
                return {
                    ok: false, reason: "not-found", package: pkg,
                    message: pkg + " has no launch activity",
                };
            }
            // Extras still apply on top of the launch intent.
            applyExtras(intent, opts);
        }

        // Always: this dispatch may be called with the Application as `ctx` (from the provider route), and starting
        // an activity from a non-Activity Context without this flag throws AndroidRuntimeException.
        intent.addFlags(Packages.android.content.Intent.FLAG_ACTIVITY_NEW_TASK);

        try {
            // `--display`: launch onto a named display through `ActivityOptions`.
            //
            // **Measured, and it does not work from an app uid.** `SafeActivityOptions.checkPermissions()` gates a
            // non-default `launchDisplayId` on `INTERNAL_SYSTEM_WINDOW` (`prot=signature`), so this throws
            // `SecurityException` here while succeeding from the privileged path. It is wired up anyway because
            // the reply must say *which* way it failed — "this needs a permission you do not have" is a different
            // next step from "the display does not exist", and guessing which one an agent hit is worse than asking.
            if (opts.displayId != null) {
                var opts2 = Packages.android.app.ActivityOptions.makeBasic();
                opts2.setLaunchDisplayId(Number(opts.displayId));
                ctx.startActivity(intent, opts2.toBundle());
                return {
                    ok: true, via: "app", started: describeIntent(intent),
                    displayId: Number(opts.displayId),
                };
            }
            ctx.startActivity(intent);
            return { ok: true, via: "app", started: describeIntent(intent) };
        } catch (e) {
            var r = classify(e);
            r.via = "app";
            r.attempted = describeIntent(intent);
            // Which failures privilege can address, and which it cannot.
            //
            //   not-exported      reachable by the shell identity                      -> retry
            //   denied            a permission the shell identity holds                -> retry
            //   needs-permission  measured `launchDisplayId` lands here; uid 0 holds it -> retry
            //   not-found         the name is wrong; privilege cannot fix a name         -> report
            //   bad-request       the call is malformed; privilege cannot fix an argument -> report
            //
            // `needs-permission` was originally excluded, and that was wrong: an app uid cannot hold
            // `INTERNAL_SYSTEM_WINDOW` (signature) for a non-default `launchDisplayId`, so every launch onto a
            // virtual display was reported as a dead end even though the privileged path was sitting right there.
            if (r.reason === "not-exported" || r.reason === "denied" || r.reason === "needs-permission") {
                return tryPrivileged(ctx, opts, intent, r);
            }
            return r;
        }
    }

    /**
     * Retry a launch through the privileged path, and say which path answered either way.
     *
     * The reply from the privileged attempt replaces the app one *only* when it succeeded; otherwise the app failure
     * is returned with the privileged reason attached, because "the app could not, and privilege also could not, for
     * this reason" is more useful than the second failure alone.
     *
     * `via` is set to `"user-service"` on success and stays `"app"` on failure — an agent must be able to tell a
     * launch that needed privilege apart from one that did not (spec: a reply states which path produced it).
     */
    function tryPrivileged(ctx, opts, intent, appFailure) {
        var comp = null;
        try {
            if (intent.getComponent() != null) comp = s(intent.getComponent().flattenToShortString());
        } catch (e) { }

        var probe = PrivilegedPath.probe(ctx);
        if (!probe.ok) {
            appFailure.privileged = {
                attempted: false, reason: probe.reason,
                state: probe.state, message: probe.message,
            };
            return appFailure;
        }

        var r = PrivilegedPath.startActivity(ctx, {
            component: comp,
            action: opts.action,
            data: opts.data,
            type: opts.type,
            package: opts.package,
            categories: opts.categories,
            flags: opts.flags,
            stringExtras: opts.stringExtras,
            intExtras: opts.intExtras,
            boolExtras: opts.boolExtras,
            // Carried through: the privileged handler has one operation for both `virtdisp`'s
            // "launch onto display N" and this CLI's "launch wherever", distinguished by this field alone.
            displayId: opts.displayId,
        });
        if (r.ok === true) {
            r.started = comp;
            r.via = "user-service";
            return r;
        }
        appFailure.privileged = {
            attempted: true, reason: r.reason, message: r.message, state: r.state,
        };
        return appFailure;
    }

    function applyExtras(intent, opts) {
        if (opts.stringExtras != null) {
            for (var k in opts.stringExtras) {
                if (opts.stringExtras.hasOwnProperty(k)) intent.putExtra(s(k), s(opts.stringExtras[k]));
            }
        }
        if (opts.intExtras != null) {
            for (var k2 in opts.intExtras) {
                if (opts.intExtras.hasOwnProperty(k2)) intent.putExtra(s(k2), Number(opts.intExtras[k2]));
            }
        }
        if (opts.boolExtras != null) {
            for (var k3 in opts.boolExtras) {
                if (opts.boolExtras.hasOwnProperty(k3)) intent.putExtra(s(k3), opts.boolExtras[k3] === true);
            }
        }
    }

    /**
     * Stop another app.
     *
     * Measured: `killBackgroundProcesses` throws `SecurityException: requires android.permission.KILL_BACKGROUND_
     * PROCESSES`. Reported with that permission named, because "it did not work" would leave a caller guessing
     * between a missing permission and a wrong package name.
     */
    function activityForceStop(ctx, opts) {
        var pkg = s(opts.package);
        if (pkg.length === 0) {
            return { ok: false, reason: "bad-request", message: "give --package" };
        }
        try {
            var am = ctx.getSystemService(Packages.android.content.Context.ACTIVITY_SERVICE);
            am.killBackgroundProcesses(pkg);
            // The call returning is not the same as the app having stopped, and saying "stopped" would be a claim
            // this cannot support. Report what was actually done.
            return {
                ok: true, via: "app", accepted: true, package: pkg,
                note: "killBackgroundProcesses() accepted; the app may restart, and the platform may ignore this "
                    + "for a package it considers foreground",
            };
        } catch (e) {
            var r = classify(e);
            r.via = "app";
            return r;
        }
    }

    // ================================================================== broadcast

    /**
     * Send a broadcast, and say which of three things happened.
     *
     * The three outcomes are the point. `sendBroadcast` returns nothing and throws for some actions and not others,
     * so "it did not throw" is not the same as "it was delivered":
     *
     *   sent      the platform accepted it
     *   protected the platform reserves this action (measured: BOOT_COMPLETED throws)
     *   unverified an implicit broadcast with no package — the platform may suppress it silently
     */
    function broadcastSend(ctx, opts) {
        var intent;
        try {
            intent = buildIntent(opts, opts.package == null ? null : s(opts.package));
        } catch (e) {
            return { ok: false, reason: "bad-request", message: errorMessage(e), via: "app" };
        }

        if (intent.getAction() == null && intent.getComponent() == null) {
            return { ok: false, reason: "bad-request", message: "give --action, or a receiver component" };
        }

        var hasReceiver = intent.getComponent() != null || intent.getPackage() != null;

        try {
            ctx.sendBroadcast(intent);
            if (hasReceiver) {
                return { ok: true, via: "app", outcome: "sent", intent: describeIntent(intent) };
            }
            // An implicit broadcast is where "sent" and "delivered" part company: since Android 8 most implicit
            // broadcasts are dropped for background listeners, and the call still returns normally.
            return {
                ok: true, via: "app", outcome: "unverified", intent: describeIntent(intent),
                note: "implicit broadcast: the platform may suppress delivery, and sendBroadcast cannot report it",
            };
        } catch (e) {
            var r = classify(e);
            r.via = "app";
            r.intent = describeIntent(intent);
            if (r.reason === "protected") {
                r.note = "this action is reserved for privileged callers; the privileged path may send it";
            }
            return r;
        }
    }

    // ================================================================== provider

    /**
     * Query a provider through the ordinary resolver.
     *
     * `ContentResolver.query()` is the path that needs only whatever the provider itself declares. That is why
     * `Settings.*` and this app's own provider work here, while `content query` in the sandbox does not: the shell
     * command goes through `getContentProviderExternal`, which needs a signature permission.
     */
    function providerQuery(ctx, opts) {
        var uriText = s(opts.uri);
        if (uriText.length === 0) {
            return { ok: false, reason: "bad-request", message: "give --uri" };
        }

        var uri;
        try {
            uri = Packages.android.net.Uri.parse(uriText);
        } catch (e) {
            return { ok: false, reason: "bad-request", message: errorMessage(e), via: "app" };
        }

        var projection = null;
        if (opts.projection != null) {
            if (typeof opts.projection === "string") {
                projection = opts.projection.split(",");
            } else {
                projection = opts.projection;
            }
            var arr = java.lang.reflect.Array.newInstance(java.lang.String, projection.length);
            for (var p = 0; p < projection.length; p++) arr[p] = s(projection[p]);
            projection = arr;
        }

        var limit = opts.limit == null ? 50 : Number(opts.limit);

        var cursor = null;
        try {
            cursor = ctx.getContentResolver().query(
                uri, projection, opts.where == null ? null : s(opts.where), null, null);
            if (cursor == null) {
                // Not an error: a provider that answers null means "nothing to return", which is different from
                // failing. Reported as ok with zero rows so a caller does not retry a call that worked.
                return { ok: true, via: "app", uri: uriText, rows: [], count: 0 };
            }

            var cols = cursor.getColumnNames();
            var colNames = [];
            if (cols != null) {
                for (var c = 0; c < java.lang.reflect.Array.getLength(cols); c++) {
                    colNames.push(s(java.lang.reflect.Array.get(cols, c)));
                }
            }

            var rows = [];
            var n = 0;
            while (cursor.moveToNext() && n < limit) {
                var row = {};
                for (var ci = 0; ci < colNames.length; ci++) {
                    row[colNames[ci]] = readCell(cursor, ci);
                }
                rows.push(row);
                n++;
            }
            var total = Number(cursor.getCount());
            return {
                ok: true, via: "app", uri: uriText, columns: colNames,
                count: total, returned: rows.length, rows: rows,
            };
        } catch (e) {
            var r = classify(e);
            r.via = "app";
            r.uri = uriText;
            return r;
        } finally {
            if (cursor != null) { try { cursor.close(); } catch (e2) { } }
        }
    }

    /** Read one cell, tolerating a null column and the fact that `getString` throws for blobs. */
    function readCell(cursor, index) {
        try {
            if (cursor.isNull(index)) return null;
            return s(cursor.getString(index));
        } catch (e) {
            try { return "(" + Number(cursor.getType(index)) + ")"; } catch (e2) { return "(unreadable)"; }
        }
    }

    // ================================================================== service

    /**
     * Start one of **this app's** services.
     *
     * Cross-app `startService` is not offered, and that is a decision rather than a gap: Android refuses a component
     * in another package by design (`startService` on a foreign component throws `SecurityException` unless it is
     * exported, and a foreign exported service is normally not startable this way either). Offering a verb that
     * always fails would be worse than not offering it — so the help says so instead.
     */
    function serviceStart(ctx, opts) {
        var pkg = s(opts.package);
        var cls = s(opts.service);
        if (cls.length === 0) {
            return { ok: false, reason: "bad-request", message: "give --service class" };
        }
        var ownPkg = s(ctx.getPackageName());
        var targetPkg = pkg.length === 0 ? ownPkg : pkg;
        if (targetPkg !== ownPkg) {
            return {
                ok: false, reason: "not-supported",
                message: "starting another app's service is refused by the platform; only this app's own services "
                    + "can be started from here",
                ownPackage: ownPkg,
            };
        }
        if (cls.charAt(0) === ".") cls = ownPkg + cls;

        try {
            var i = new Packages.android.content.Intent();
            i.setClassName(ownPkg, cls);
            var comp = ctx.startService(i);
            return {
                ok: true, via: "app", service: cls,
                component: comp == null ? null : s(comp.flattenToShortString()),
            };
        } catch (e) {
            var r = classify(e);
            r.via = "app";
            r.service = cls;
            return r;
        }
    }

    /**
     * The components this caller can see running.
     *
     * `getRunningTasks`/`getRunningServices`/`getRunningAppProcesses` are all deprecated and all filtered: measured,
     * each returns **1** entry for this app while the privileged path sees the whole device. Returning "1 task" as
     * though it were the device's task count would be a confident wrong answer, so the reply carries `visible` and
     * says the list is limited to this app when that is what happened.
     */
    function serviceIntrospect(ctx, opts) {
        var what = s(opts.what == null ? "all" : opts.what);
        var out = { ok: true, via: "app", ownPackage: s(ctx.getPackageName()) };

        var am;
        try {
            am = ctx.getSystemService(Packages.android.content.Context.ACTIVITY_SERVICE);
        } catch (e) {
            var r = classify(e);
            r.via = "app";
            return r;
        }

        if (what === "all" || what === "tasks") {
            try {
                var tasks = am.getRunningTasks(50);
                var taskRows = [];
                var limited = true;
                if (tasks != null) {
                    for (var t = 0; t < tasks.size(); t++) {
                        var task = tasks.get(t);
                        var top = task.topActivity;
                        if (top != null && s(top.getPackageName()) !== s(ctx.getPackageName())) limited = false;
                        taskRows.push({
                            id: Number(task.id),
                            packageName: top == null ? null : s(top.getPackageName()),
                            activity: top == null ? null : s(top.getClassName()),
                        });
                    }
                }
                out.tasks = taskRows;
                out.tasksVisible = taskRows.length;
                out.tasksLimitedToThisApp = limited;
            } catch (e1) {
                out.tasksError = classify(e1);
            }
        }

        if (what === "all" || what === "services") {
            try {
                var svcs = am.getRunningServices(50);
                var svcRows = [];
                var svcLimited = true;
                if (svcs != null) {
                    for (var q = 0; q < svcs.size(); q++) {
                        var si = svcs.get(q);
                        var pn = s(si.service.getPackageName());
                        if (pn !== s(ctx.getPackageName())) svcLimited = false;
                        svcRows.push({
                            packageName: pn,
                            service: s(si.service.getClassName()),
                            pid: Number(si.pid),
                            foreground: si.foreground === true,
                        });
                    }
                }
                out.services = svcRows;
                out.servicesVisible = svcRows.length;
                out.servicesLimitedToThisApp = svcLimited;
            } catch (e2) {
                out.servicesError = classify(e2);
            }
        }

        if (what === "all" || what === "processes") {
            try {
                var procs = am.getRunningAppProcesses();
                var procRows = [];
                var procLimited = true;
                if (procs != null) {
                    for (var p2 = 0; p2 < procs.size(); p2++) {
                        var pi = procs.get(p2);
                        var ppn = s(pi.processName);
                        if (ppn.indexOf(s(ctx.getPackageName())) !== 0) procLimited = false;
                        procRows.push({ processName: ppn, pid: Number(pi.pid), importance: Number(pi.importance) });
                    }
                }
                out.processes = procRows;
                out.processesVisible = procRows.length;
                out.processesLimitedToThisApp = procLimited;
            } catch (e3) {
                out.processesError = classify(e3);
            }
        }

        return out;
    }

    // ================================================================== dispatch

    /**
     * Route one call.
     *
     * The method names are the CLI's vocabulary, and they are flat (`activity-start`, not `activity.start`) because
     * the bridge request is a single string and a dotted name would need escaping in the provider route's
     * `--method` argument.
     */
    function call(method, arg, ctx) {
        var opts;
        try {
            opts = parseArg(arg);
        } catch (e) {
            return json({ ok: false, reason: "bad-request", message: "bad JSON argument: " + errorMessage(e) });
        }

        var result;
        try {
            if (method === "ping") {
                result = { ok: true, via: "app", app: "android", packageName: s(ctx.getPackageName()) };
            } else if (method === "activity-start") {
                result = activityStart(ctx, opts);
            } else if (method === "activity-force-stop") {
                result = activityForceStop(ctx, opts);
            } else if (method === "broadcast-send") {
                result = broadcastSend(ctx, opts);
            } else if (method === "provider-query") {
                result = providerQuery(ctx, opts);
            } else if (method === "service-start") {
                result = serviceStart(ctx, opts);
            } else if (method === "service-introspect") {
                result = serviceIntrospect(ctx, opts);
            } else {
                result = {
                    ok: false, reason: "unknown-method", method: s(method),
                    known: ["ping", "activity-start", "activity-force-stop", "broadcast-send",
                        "provider-query", "service-start", "service-introspect"],
                };
            }
        } catch (e) {
            result = classify(e);
            result.via = result.via == null ? "app" : result.via;
            result.method = s(method);
        }

        return json(result);
    }

    return { call: call, classify: classify, describeIntent: describeIntent };
})();
