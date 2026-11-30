// host/handler.js
// The code that runs **inside the privileged process**.
//
// This file is the whole point of the `virtdisp` app: it is loaded by `KeepAliveService` into a
// Rhino scope in a process running as shell or root, and everything it can do lives here rather
// than in the APK. An agent can rewrite this file; it cannot rewrite compiled Kotlin.
//
// ## What it may assume
//
// The host injects a `host` object with `expose(name, fn)`, `on(event, fn)`, `emit(event, json)` and
// `log(msg)`. Nothing else is guaranteed. `Packages.*` is available because this is Rhino, which is
// how the platform classes below are reached.
//
// ## Why display ids are strings
//
// A display token is 19 digits, past `Number.MAX_SAFE_INTEGER`. `Number("4630946650788219011")`
// becomes `4630946650788219000`, and every command then refuses it. Measured. So ids never pass
// through a JS number.
//
// ## Two Rhino traps this file has to avoid
//
//   1. **No regex literals.** `replace(/&/g, ...)` throws "正则表达式不可用" (regular expressions are
//      not available) — the launcher's context has no RegExpProxy. Measured, and it made the whole
//      file fail to evaluate. Use `split().join()`.
//   2. **`Packages.x.Y.getClass()` does not work.** A `Packages.*` class reference is a Java class
//      wrapper, not an instance, so `.getClass()` reports "no public instance field or method".
//      Use `Class.forName` when a `Class` object is needed (reflection constructors want one).
//
// ## What "create" actually does
//
// `DisplayManager.createVirtualDisplay` needs signature-level permissions
// (`CAPTURE_VIDEO_OUTPUT` `prot=signature`, `ADD_TRUSTED_DISPLAY` `prot=signature|role` — measured),
// which only a process running as shell/root holds. That is exactly why this file runs where it
// does, and why `screenops` cannot do it from the app.

var virtdisp = (function () {

    /**
     * Virtual displays the **process** owns: uniqueId -> {reader, vd, width, height, logicalId}.
     *
     * Process-wide, not scope-wide, and that distinction is the whole point. `main()` is called again for
     * every op, and each call gets a fresh Rhino scope — so a plain literal here meant the panel's displays
     * vanished the moment the preview service asked for one. Measured on device: the two already share one
     * privileged process (`:virtdisp`, one pid before and after both), so the only thing missing was a place
     * to keep this that outlives the scope.
     *
     * Only Java-side state is stored, which is the rule `ProotRuntime` established for this registry: the
     * entries hold `VirtualDisplay`, `ImageReader` and numbers, never a JS callback. A callback here would
     * belong to the scope that made it and be dead once that scope closed.
     */
    var owned = {};

    /** logical id -> uniqueId, so a caller can pass either form back. Same lifetime as [owned]. */
    var byLogical = {};

    var OWNED_KEY = "virtdisp-owned";
    var BY_LOGICAL_KEY = "virtdisp-by-logical";

    /**
     * The process-wide singleton registry.
     *
     * `KeepAliveService` puts it on the `host` object, which is the only thing injected into this scope —
     * measured: a bare `SingletonRegistry` global here is `ReferenceError`, and so is `HostRefs`, because
     * this scope is built by `KeepAliveService.load` rather than by `ScriptExecutor`. The host object is
     * therefore the one route, and it needs no package name.
     */
    function registry() {
        var reg = null;
        try { reg = host.singletonRegistry; } catch (e) { reg = null; }
        if (reg == null) {
            throw "host.singletonRegistry is unavailable; KeepAliveService must expose it";
        }
        return reg;
    }

    /**
     * Point [owned] and [byLogical] at the process-wide maps, creating them once.
     *
     * Reassigning the module variables (rather than replacing every reference) keeps the 30-odd call sites
     * unchanged, and makes it obvious that every one of them now reads the same map.
     */
    function bindProcessMaps() {
        var reg = registry();
        var o = reg.get(OWNED_KEY);
        if (o == null) {
            o = {};
            reg.put(OWNED_KEY, o);
        }
        var b = reg.get(BY_LOGICAL_KEY);
        if (b == null) {
            b = {};
            reg.put(BY_LOGICAL_KEY, b);
        }
        owned = o;
        byLogical = b;
    }

    /** The connected UiAutomation, or null. Kept for the process's life; it is expensive. */
    var automation_ = null;

    /** Why the last automation attempt failed, so a read can name the cause. */
    var automationError_ = null;

    /**
     * Stringify a value, including a caught Java throwable.
     *
     * `String(e)` on an `InvocationTargetException` throws
     * `ClassCastException: InvocationTargetException cannot be cast to java.lang.Error` — Rhino's
     * interpreter tries to treat the caught value as a JS Error and the cast fails. That throw
     * happens **inside** whatever catch block called `s(e)`, so it replaces the original failure
     * with a message about a cast. Every `catch` in this file that logged `s(e)` was therefore able
     * to turn a specific error into that one opaque line.
     */
    /**
     * `DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_DISPLAY_GROUP` (0x800).
     *
     * Declared at this scope because two separate places need it: `createInner` decides whether to
     * request it, and keep-awake decides whether poking the display is safe. The constant itself is
     * **absent** from this build's `DisplayManager` (measured — touching a missing static field in
     * Rhino throws and fails the whole expression), so it is a literal.
     */
    var FLAG_OWN_DISPLAY_GROUP = 0x800;

    function s(v) { return String(v); }

    /**
     * Safe string for a **caught exception**.
     *
     * `String(e)` on an `InvocationTargetException` makes Rhino's interpreter throw
     * `ClassCastException: InvocationTargetException cannot be cast to java.lang.Error`, and that
     * happens *inside* the catch that called it — so the real error is replaced by a cast failure.
     * `s()` stays the fast path for ordinary values; this is the one to use in a `catch`.
     */
    function describeError(e) {
        try {
            if (e != null && typeof e === "object" && e.getClass != null) {
                var cls = e.getClass();
                var name = String(cls.getName());
                try {
                    var msg = cls.getMethod("getMessage", null).invoke(e, null);
                    return msg == null ? name : name + ": " + String(msg);
                } catch (eNoMsg) { return name; }
            }
        } catch (eProbe) { }
        try { return String(e); } catch (e1) { }
        return "<unprintable>";
    }
    function log(msg) { try { host.log("[virtdisp] " + s(msg)); } catch (e) {} }

    /**
     * H4 — reflection helpers.
     *
     * Thirty call sites used to spell out `obj.getClass().getMethod(name, ...).invoke(obj, ...)`
     * by hand, each with its own ad-hoc error handling. Two things went wrong that way:
     *
     *  - a missing method surfaced as a bare `InternalError` with no hint which member was wanted;
     *  - `Integer.TYPE` was easy to forget, so `getMethod("foo", Number.class)` silently found
     *    nothing when the method took an `int`.
     *
     * `findMethod` walks the class hierarchy itself instead of relying on `getMethod`, because
     * several of these interfaces are implemented by a *different* class on different builds (a
     * `$Stub$Proxy` here, a platform class there) and their public surface is not what the
     * documentation describes.
     */
    function findMethod(obj, name, arity) {
        var cls = obj.getClass();
        for (var depth = 0; depth < 8 && cls != null; depth++) {
            var ms = cls.getDeclaredMethods();
            for (var i = 0; i < ms.length; i++) {
                if (s(ms[i].getName()) !== name) continue;
                if (arity != null && ms[i].getParameterTypes().length !== arity) continue;
                try { ms[i].setAccessible(true); } catch (eAcc) { /* may be refused; still try */ }
                return ms[i];
            }
            cls = cls.getSuperclass();
        }
        // Interfaces are not reachable through getSuperclass; fall back to the public surface.
        try {
            var pub = obj.getClass().getMethods();
            for (var j = 0; j < pub.length; j++) {
                if (s(pub[j].getName()) !== name) continue;
                if (arity != null && pub[j].getParameterTypes().length !== arity) continue;
                return pub[j];
            }
        } catch (ePub) { /* nothing more to try */ }
        return null;
    }

    /**
     * Call `obj.name(args...)`, or return [fallback] when the member does not exist.
     *
     * Every reflection site in this file wants the same three things: find by name and arity,
     * report *which* member failed, and treat "absent" as a normal outcome rather than an error
     * (this build is missing several methods the references rely on). `invokeIf` is that contract.
     */
    function invokeIf(obj, name, args, fallback) {
        var m = findMethod(obj, name, args.length);
        if (m == null) {
            log("no " + name + "/" + args.length + " on " + s(obj.getClass().getName()));
            return fallback;
        }
        try {
            return m.invoke(obj, args);
        } catch (e) {
            log(name + " failed: " + describeError(e));
            return fallback;
        }
    }

    /** Static variant: `invokeStatic(Class, name, args, fallback)`. */
    function invokeStatic(cls, name, args, fallback) {
        var ms = cls.getDeclaredMethods();
        for (var i = 0; i < ms.length; i++) {
            if (s(ms[i].getName()) !== name) continue;
            if (ms[i].getParameterTypes().length !== args.length) continue;
            try { ms[i].setAccessible(true); } catch (eAcc) {}
            try { return ms[i].invoke(null, args); } catch (e) {
                log(name + " (static) failed: " + describeError(e));
                return fallback;
            }
        }
        log("no static " + name + "/" + args.length + " on " + s(cls.getName()));
        return fallback;
    }

    /**
     * H5 — one interruptible wait, used by every polling loop in this file.
     *
     * The loops used to be hand-rolled around `Thread.sleep`, which has two problems here:
     *
     *  - **A long wait blocks every other call.** `invoke` holds the scope lock, so an 8 s poll
     *    inside `tree` keeps a concurrent `observe` waiting for 8 s. Slicing the wait does not
     *    shorten the total, but it does let the *caller* give up promptly.
     *  - **Nothing could cancel it.** A caller that has gone away, or a shutdown, still had to sit
     *    through the full timeout.
     *
     * `poll` is called first and then once per slice; returning a non-null value ends the wait and
     * that value is the result. `check` (optional) is asked before each slice and aborts with
     * `aborted: true` when it returns false.
     *
     * The reply is deliberately shaped like the hand-rolled loops it replaces — `ok`, `waitedMs`,
     * and whatever the poll last saw — so call sites read the same.
     */
    function waitFor(poll, timeoutMs, opts) {
        var o = opts || {};
        var interval = o.intervalMs == null ? 100 : Number(o.intervalMs);
        var started = new java.util.Date().getTime();
        var deadline = started + Math.max(0, timeoutMs);
        var waited = 0;
        var lastSeen = null;

        while (true) {
            var seen;
            try {
                seen = poll();
            } catch (ePoll) {
                return { ok: false, waitedMs: waited, saw: lastSeen, error: describeError(ePoll) };
            }
            if (seen != null) lastSeen = seen;
            if (o.stopWhen == null ? seen != null : o.stopWhen(seen)) {
                return { ok: true, waitedMs: waited, saw: seen };
            }
            if (o.check != null && !o.check()) {
                return { ok: false, aborted: true, waitedMs: waited, saw: lastSeen };
            }
            var now = new java.util.Date().getTime();
            if (now >= deadline) {
                return { ok: false, waitedMs: waited, saw: lastSeen };
            }
            // Slice: never oversleep past the deadline, so `waitedMs` stays honest.
            var slice = Math.min(interval, deadline - now);
            if (slice < 0) slice = 0;
            try {
                java.lang.Thread.sleep(slice);
            } catch (eSleep) {
                // An interrupt means someone wants us out; report it rather than swallowing it.
                return { ok: false, aborted: true, waitedMs: waited, saw: lastSeen };
            }
            waited = new java.util.Date().getTime() - started;
        }
    }

    /**
 * Install the dex-backed JavaAdapter class loader **in this process**.
 *
 * The reason this file cannot use `JavaAdapter` at all: it runs inside Shizuku's UserService
 * process, which starts through `app_process` and never runs `App.onCreate`, so nothing calls
 * `DexGeneratedClassLoader.installOnEveryContext`. Rhino then falls back to its default loader,
 * ART refuses the generated JVM bytecode, and the adapter fails with
 * "can't load this type of class file".
 *
 * The class *is* reachable — measured, and this is the part that looks impossible at first:
 * `Class.forName("io.github.wangmuy.polyquine.DexGeneratedClassLoader")` fails here, because plain
 * `Class.forName` in Rhino resolves through the **boot** loader, not the application's. Passing the
 * application's own loader explicitly finds it:
 *
 *     Class.forName(name, false, app.getClassLoader())   ->  class ...DexGeneratedClassLoader
 *
 * So the fix is not "recompile the privileged side in Kotlin" — it is "pass the loader".
 *
 * `installOnEveryContext` is idempotent (guarded by a compare-and-set), so calling it once per
 * handler load is safe, and calling it after a second `load` does nothing.
 */
var adapterSupportState = 0;   // 0 = not tried, 1 = installed, -1 = failed

function installAdapterSupport() {
    // Idempotent: `load` can be called more than once on one service handle, and repeating the
    // install threw `ClassCastException: InvocationTargetException cannot be cast to ...` out of a
    // later unrelated operation. Deciding once is also honest — the answer cannot change while the
    // process lives.
    if (adapterSupportState === 1) return true;
    if (adapterSupportState === -1) return false;
    try {
        var app = ctx();
        if (app == null) { log("adapter support: no Context, JavaAdapter stays unavailable"); return false; }
        var C = java.lang.Class.forName(
            "io.github.wangmuy.polyquine.DexGeneratedClassLoader", false, app.getClassLoader());
        var m = C.getMethod("installOnEveryContext", Packages.android.content.Context);
        m.invoke(null, app);
        adapterSupportState = 1;
        log("adapter support: installed");
        return true;
    } catch (e) {
        adapterSupportState = -1;
        log("adapter support: failed (" + s(e) + ")");
        return false;
    }
}

function ctx() {
        // The privileged process has no Activity. `ActivityThread.currentApplication()` is the
        // documented way to reach an Application from a non-UI process; it is what Shizuku's own
        // shell loader uses.
        try {
            var at = java.lang.Class.forName("android.app.ActivityThread");
            var app = at.getMethod("currentApplication", null).invoke(null, null);
            if (app != null) return app;
        } catch (e) { log("currentApplication failed: " + s(e)); }
        return null;
    }

    /** The DisplayManager, or null when the process cannot reach one. */
    function dm() {
        var c = ctx();
        if (c == null) return null;
        return c.getSystemService(Packages.android.content.Context.DISPLAY_SERVICE);
    }

    // ------------------------------------------------------------------ displays

    /**
     * Create a virtual display writing into an ImageReader's Surface.
     *
     * `args`: `{width, height, dpi, name}`. Returns `{id, logicalId, width, height}`.
     *
     * The display is created with `VIRTUAL_DISPLAY_FLAG_PUBLIC` so `input -d` and `screencap -d` can
     * address it from a shell — a private display would be invisible to those commands and the whole
     * point is to drive it.
     */
    function create(args) {
        // Any escape from here becomes an unreadable `ClassCastException` in the caller, because
        // the throw crosses the JS/Java boundary and Rhino wraps it. So the body is wrapped once
        // more, and this outermost catch never rethrows.
        try {
            return createInner(args);
        } catch (eOuter) {
            var msg = describeError(eOuter);
            log("create escaped: " + msg);
            return JSON.stringify({ error: "create failed: " + msg });
        }
    }

    function createInner(args) {
        var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
        var w = Number(opts.width || 720);
        var h = Number(opts.height || 1600);
        var dpi = Number(opts.dpi || 320);
        var name = s(opts.name || "polyquine-virtdisp");

        var manager = dm();
        if (manager == null) return JSON.stringify({ error: "no DisplayManager (not a privileged process?)" });

        try {
            var ImageReader = Packages.android.media.ImageReader;
            var reader = ImageReader.newInstance(w, h, Packages.android.graphics.PixelFormat.RGBA_8888, 2);

            // The flags matter more than they look. Measured: with only FLAG_PUBLIC the display is
            // created and windows can be launched onto it (`dumpsys window` shows them), but an
            // **AccessibilityService never lists it** — `windowsOnAllDisplays` reports only display
            // 0 — which is why `tree` could not read it while everything else worked.
            //
            // Values are written as literals, not read from `DisplayManager`: three flags Mika uses
            // are **absent** on this build (API 36), and in Rhino touching a missing static field
            // throws, which would fail the whole expression and silently fall back to nothing.
            // Measured constants here:
            //
            //   PUBLIC 0x1   OWN_CONTENT_ONLY 0x8   ROTATES_WITH_CONTENT 0x80
            //   SUPPORTS_TOUCH 0x40   TRUSTED 0x400   OWN_FOCUS 0x4000
            //   STEAL_TOP_FOCUS_DISABLED 0x10000
            //
            // Absent on this build: OWN_DISPLAY_GROUP, ALWAYS_UNLOCKED,
            // DESTROY_CONTENT_ON_REMOVAL, TOUCH_FEEDBACK_DISABLED.
            // Flags are written as **literals**, exactly as Mika's `displayFlags` does
            // (`1 shl 11` etc.), not read from `DisplayManager`. Three of them are absent from the
            // API 36 constants, and in Rhino touching a missing static field throws — which silently
            // dropped the whole expression and fell back to base-only. Measured values:
            //
            //   PUBLIC 0x1            OWN_CONTENT_ONLY 0x8      SUPPORTS_TOUCH 0x40
            //   ROTATES_WITH_CONTENT 0x80   DESTROY_CONTENT_ON_REMOVAL 0x100
            //   TRUSTED 0x400         OWN_DISPLAY_GROUP 0x800   ALWAYS_UNLOCKED 0x1000
            //   TOUCH_FEEDBACK_DISABLED 0x2000  OWN_FOCUS 0x4000  STEAL_TOP_FOCUS_DISABLED 0x10000
            var FLAG_PUBLIC = 0x1;
            var FLAG_OWN_CONTENT_ONLY = 0x8;
            var FLAG_SUPPORTS_TOUCH = 0x40;
            var FLAG_ROTATES_WITH_CONTENT = 0x80;
            var FLAG_DESTROY_CONTENT_ON_REMOVAL = 0x100;
            var FLAG_TRUSTED = 0x400;
            var FLAG_ALWAYS_UNLOCKED = 0x1000;
            var FLAG_TOUCH_FEEDBACK_DISABLED = 0x2000;
            var FLAG_OWN_FOCUS = 0x4000;
            var FLAG_STEAL_TOP_FOCUS_DISABLED = 0x10000;

            // **No `FLAG_OWN_CONTENT_ONLY` (0x8).**
            //
            // With it the display is told to show only its own content, and on this build that makes
            // it skip the `Surface` handed to `createVirtualDisplay`: measured, the `ImageReader`
            // behind that Surface stayed empty forever (`acquireLatestImage()` null on every tick)
            // while `screencap` saw a fully rendered display. Dropping the flag is what lets frames
            // reach the reader — and with them the preview.
            var base = FLAG_PUBLIC | FLAG_SUPPORTS_TOUCH
                | FLAG_ROTATES_WITH_CONTENT | FLAG_DESTROY_CONTENT_ON_REMOVAL;

            var sdk = Packages.android.os.Build.VERSION.SDK_INT;
            if (sdk >= 33) {
                base = base | FLAG_TOUCH_FEEDBACK_DISABLED;
            }

            // **OWN_DISPLAY_GROUP is the one that matters for the accessibility read.** With it the
            // display becomes its own display group, which is what makes it a first-class display to
            // the accessibility stack rather than something attached to the default screen. Mika sets
            // it whenever the display is trusted; earlier attempts here dropped it because the
            // constant is not exposed on API 36, and the read then only ever saw display 0.
            var trusted = base | FLAG_TRUSTED | FLAG_OWN_DISPLAY_GROUP | FLAG_ALWAYS_UNLOCKED;
            if (sdk >= 34) {
                // `OWN_FOCUS` is what makes injection land: without it the display does not keep its
                // own focus/touch mode and taps are discarded. `STEAL_TOP_FOCUS_DISABLED` is a
                // separate concern — it stops this display from taking top focus away from the
                // user's main screen, but it also blocks the **native IME**, which needs the
                // editor's display to become top focused.
                //
                // Measured: dropping STEAL_TOP_FOCUS_DISABLED leaves tree reading intact (3/3 tree
                // tests pass), so it is not what makes the accessibility read work — OWN_DISPLAY_GROUP
                // is. It is therefore a policy choice, not a requirement.
                //
                // Default: keep it. We run IME_POLICY_LOCAL, so the keyboard stays on this display
                // and never needs to steal focus; keeping the flag protects the user's screen.
                // Callers that need the native IME pass `noFocusStealBlock: true`.
                trusted = trusted | FLAG_OWN_FOCUS;
                if (!opts.noFocusStealBlock) {
                    trusted = trusted | FLAG_STEAL_TOP_FOCUS_DISABLED;
                }
            }

            var vd = null;
            var usedFlags = trusted;
            try {
                vd = manager.createVirtualDisplay(name, w, h, dpi, reader.getSurface(), trusted);
                log("created with flags=0x" + java.lang.Integer.toHexString(trusted));
            } catch (eTrusted) {
                log("trusted flags refused (" + s(eTrusted) + "), retrying with base only");
                usedFlags = base;
                vd = manager.createVirtualDisplay(name, w, h, dpi, reader.getSurface(), base);
                log("created with flags=0x" + java.lang.Integer.toHexString(base));
            }
            if (vd == null) return JSON.stringify({ error: "createVirtualDisplay returned null" });

        // Let the display settle before returning.
        //
        // `createVirtualDisplay` returns as soon as the display exists, but a launch issued in the
        // same breath lands on a display that cannot host a window yet: measured, `cmd activity`
        // exited 0, the display reported **one** task, and nothing rendered — a black preview. A
        // second later the same command produced seven tasks and a live window, so the difference is
        // timing, not permissions.
        //
        // 400 -> 150 ms: the settle is a fixed guess, and measurement showed the display is usable
        // well before the old value (`createVirtualDisplay` itself takes ~70 ms; the rest was this
        // sleep). Callers that need certainty wait on the **frame** instead, which is the honest
        // signal — so paying 400 ms here on every create was pure latency.
        try { java.lang.Thread.sleep(150); } catch (eSettle) { }

            var logical = Number(vd.getDisplay().getDisplayId());
            var unique = s(vd.getDisplay().getUniqueId());

            owned[unique] = {
                reader: reader, vd: vd, width: w, height: h,
                logicalId: logical, flags: usedFlags,
            };
            byLogical[String(logical)] = unique;

            // Fullscreen **before** anything is launched onto it: a freeform virtual display draws
            // apps in a small window and the accessibility stack will not list it at all.
            setFullscreenWindowingMode(logical);

            // NOTE: a `wm user-rotation lock N` issued for an earlier display DOES survive that
            // display's destruction and is applied to the next one — measured. It is **not**
            // cleared here: running `wm` from inside `create` makes the call itself fail with an
            // opaque `ClassCastException: InvocationTargetException cannot be cast to
            // java.lang.Error` thrown by Rhino's interpreter, which is worse than the leak.
            // Callers that care pass an explicit `rotate` after `create`; `destroy` also resets it.

            // Keep the display's IME off the user's main screen. Mika measures IME_POLICY_LOCAL (0)
            // as correct on API 34: focusing a field on the virtual display puts the IME **there**
            // and leaves main-screen focus alone, so HIDE (2, what dsh-Go uses) is unnecessary and
            // would only make the virtual display's fields untypable.
            setImePolicy(logical, 0);

            // The display is its own display group with its own screen-off timer, and injected
            // input is not user activity — so poke it, or it sleeps and stops compositing.
            startKeepAwake(logical);



            log("created '" + name + "' logical=" + logical + " unique=" + unique);
            emitSafe("display.created", JSON.stringify({
                id: unique, logicalId: String(logical), width: w, height: h,
            }));

            // The display group decides whether keep-awake is safe. A display with
            // FLAG_OWN_DISPLAY_GROUP is its own group with its own screen-off timer, and poking it
            // only affects that display. A display without one shares the default group — poking
            // it would keep the **user's main screen** awake too. Mika reads this and only pokes
            // when the display really is its own group; reported here so a caller can see it.
            var groupId = -1;
            try {
                // H4: `invokeIf` finds the member by name and arity and says which one failed.
                var g = invokeIf(vd.getDisplay(), "getDisplayGroupId", [], null);
                groupId = g == null ? -1 : Number(g);
            } catch (eG) { /* absent on older builds; leave -1 */ }

            // `getDisplayGroupId` is absent here (measured: -1), so fall back to the flag the
            // display was created with — the same fallback Mika's `needed()` uses. A display built
            // with FLAG_OWN_DISPLAY_GROUP is its own group by construction, which is the question
            // keep-awake actually asks.
            var ownGroup = (usedFlags & FLAG_OWN_DISPLAY_GROUP) !== 0;

            return JSON.stringify({
                id: unique, logicalId: String(logical), width: w, height: h,
                displayGroupId: groupId, ownGroup: ownGroup,
            });
        } catch (e) {
            log("create failed: " + describeError(e));
            // The real cause, not just the wrapper. `InvocationTargetException` hides it and the
            // wrapper is all `String(e)` shows, which made this read as a cast failure for several
            // rounds.
            try {
                var cause = e.getCause ? e.getCause() : null;
                if (cause == null && e.getClass) {
                    var mCause = e.getClass().getMethod("getCause", null);
                    cause = mCause.invoke(e, null);
                }
                if (cause != null) log("create failed cause: " + String(cause));
            } catch (eC) { log("create cause unavailable"); }
            return JSON.stringify({ error: describeError(e) });
        }
    }

    /**
     * Release a display and everything it holds.
     *
     * Idempotent: destroying an id that is already gone reports success, because a caller retrying
     * after a crash should not have to distinguish "already gone" from "never existed".
     */
    function destroy(args) {
        var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
        var id = s(opts.id || opts.display || "");

        // Accept either id form: callers hold whichever their earlier call returned.
        if (byLogical[id] != null) id = byLogical[id];
        var entry = owned[id];
        if (entry == null) return JSON.stringify({ ok: true, alreadyGone: true });

        // Stop the keep-awake timer first: it holds a reference to the display id and would
        // otherwise keep poking a display that no longer exists until the process dies.
        stopKeepAwake(entry.logicalId);
        // Clear the rotation lock this display held, so the next display starts clean. `destroy` is
        // the right place: it runs outside any create path, so an `exec` failure here cannot be
        // mistaken for a failure to create.
        resetUserRotation(entry.logicalId);
        try {
            if (entry.vd != null) entry.vd.release();
        } catch (e) { log("release display failed: " + s(e)); }
        try {
            if (entry.reader != null) entry.reader.close();
        } catch (e) { log("close reader failed: " + s(e)); }

        delete owned[id];
        for (var k in byLogical) { if (byLogical[k] === id) delete byLogical[k]; }

        log("destroyed " + id);
        emitSafe("display.destroyed", JSON.stringify({ id: id }));
        return JSON.stringify({ ok: true });
    }

    /** The displays this instance owns. */
    function list() {
        var out = [];
        for (var id in owned) {
            var e = owned[id];
            out.push({ id: id, logicalId: String(e.logicalId), width: e.width, height: e.height });
        }
        return JSON.stringify({ ok: true, displays: out });
    }

    /**
     * Put a display into fullscreen windowing mode.
     *
     * **This is what makes the accessibility read work**, and it is easy to miss. Mika's comment
     * says it plainly:
     *
     *   "有的系统会把新建的外接/虚拟屏默认设成 freeform，App 因此缩成小窗，无障碍坐标还会受窗口
     *    缩放影响。建屏后、启动任何页面前明确使用全屏模式"
     *
     * So a freshly created virtual display is in **freeform** on this platform: apps draw in a small
     * window, and the accessibility stack does not expose that window the way it does a fullscreen
     * one — `windowsOnAllDisplays` simply does not list the display. Measured: windows appear in
     * `dumpsys window` under that display id, `input -d` reaches them, and yet no window is listed
     * to an `AccessibilityService`.
     *
     * `WINDOWING_MODE_FULLSCREEN` is 1 and the setter is `@hide`, so this is reflection with a shell
     * fallback (`wm set-display-windowing-mode`), which is exactly what Mika does.
     */
    /**
     * Where this display's input method shows up.
     *
     * `IWindowManager.setDisplayImePolicy(displayId, policy)`, hidden API. Values:
     *
     *   0  LOCAL             the IME draws on this display
     *   1  FALLBACK_DISPLAY  the IME draws on the default display
     *   2  HIDE              no IME for this display
     *
     * Mika measures LOCAL as correct on API 34 — focusing a field on the virtual display puts the
     * IME there and leaves the main screen's focus untouched — so HIDE (dsh-Go's choice) is not
     * needed, and HIDE would make a field on this display impossible to type into.
     *
     * Failures are logged and ignored: a display without the right IME policy still works, it just
     * sends the keyboard somewhere unhelpful.
     */
    function setImePolicy(displayId, policy) {
        try {
            var wm = java.lang.Class.forName("android.view.WindowManagerGlobal")
                .getMethod("getWindowManagerService", null).invoke(null, null);
            wm.getClass().getMethod("setDisplayImePolicy",
                java.lang.Integer.TYPE, java.lang.Integer.TYPE)
                .invoke(wm, java.lang.Integer.valueOf(displayId), java.lang.Integer.valueOf(policy));
            log("ime policy " + policy + " on display " + displayId);
        } catch (e) {
            log("setDisplayImePolicy failed (" + s(e) + "), IME policy left at default");
        }
    }

    /**
     * Keep a display awake by reporting a synthetic user interaction for it.
     *
     * A display created with FLAG_OWN_DISPLAY_GROUP is its own display group with its own screen-off
     * timer, and **injected input does not count as user activity**. Left alone, the group sleeps on
     * the system's schedule: composition stops, a capture returns the last frame forever, and taps
     * go nowhere. That failure looks exactly like a broken display reader, which is why it is worth
     * 30 lines.
     *
     * Mika found this and pokes `IPowerManager.userActivity(displayId, time, event, flags)` on a
     * timer shorter than the shortest allowed screen-off timeout. Same approach here; the interval
     * is 30 s, well under any screen-off setting.
     *
     * The interface is hidden and may be missing. When it is, the timer stops and the display keeps
     * working on the system's own schedule — degraded, not broken.
     */
    var keepAwakeTimers = {};

    /**
     * Keep a display awake by reporting a synthetic user interaction for it.
     *
     * A display created with FLAG_OWN_DISPLAY_GROUP is its own display group with its own screen-off
     * timer, and **injected input does not count as user activity**. Left alone the group sleeps on
     * the system's schedule: composition stops, a capture returns the last frame forever, and taps
     * go nowhere. That failure looks exactly like a broken display reader.
     *
     * Mika found this and pokes `IPowerManager.userActivity(displayId, time, event, flags)` on a
     * timer shorter than the shortest allowed screen-off timeout. Same approach here.
     *
     * **This only works because `installAdapterSupport()` ran first.** `Timer.schedule` needs a
     * `TimerTask`, `TimerTask` is abstract, and producing a subclass requires `JavaAdapter` — which
     * fails outright in a process whose Rhino has no dex-capable class loader. Measured before that
     * install existed: `UnsupportedOperationException: can't load this type of class file`, thrown
     * out of `create` and killing the whole call.
     */
    var keepAwakeTimers = {};

    /**
     * Keep a display awake.
     *
     * **No `JavaAdapter` here, deliberately.** A `TimerTask` adapter outlives the scope that
     * created it, and Rhino names adapters `adapter1` from a per-scope counter — so the next
     * scope asks for a *different* class under the *same* name, and ART resolves whichever dex it
     * saw first. Measured: enabling this made three unrelated tests fail with
     * `ClassCastException: InvocationTargetException cannot be cast to java.lang.Error`, and
     * disabling it cleared all three.
     *
     * So the poke is driven **by the caller** instead: `observe` reports whether the display is
     * due a poke, and the caller repeats. That keeps the lifetime inside one call, where no adapter
     * has to outlive anything.
     */
    var nextPokeAt = {};

    /** Record a poke for [displayId]; the caller schedules the next one. */
    function pokeDisplay(displayId) {
        try {
            var classString = java.lang.Class.forName("java.lang.String");
            var classBinder = java.lang.Class.forName("android.os.IBinder");
            var sm = java.lang.Class.forName("android.os.ServiceManager");
            var binder = sm.getMethod("getService", classString).invoke(null, "power");
            var power = java.lang.Class.forName("android.os.IPowerManager$Stub")
                .getMethod("asInterface", classBinder)
                .invoke(null, binder);
            var ms = power.getClass().getMethods();
            for (var i = 0; i < ms.length; i++) {
                if (s(ms[i].getName()) === "userActivity" && ms[i].getParameterTypes().length === 4) {
                    ms[i].invoke(power, [
                        java.lang.Integer.valueOf(displayId),
                        java.lang.Long.valueOf(java.lang.System.currentTimeMillis()),
                        // USER_ACTIVITY_EVENT_TOUCH (2), matching Mika's DisplayAwake. The
                        // previous value was OTHER (0). Which one the platform treats as "real
                        // user activity" is not documented; TOUCH is what the reference measured
                        // as working, so it is the one to copy rather than guess at.
                        java.lang.Integer.valueOf(2),
                        java.lang.Integer.valueOf(0),
                    ]);
                    return true;
                }
            }
            return false;
        } catch (e) {
            log("poke failed: " + describeError(e));
            return false;
        }
    }

    function startKeepAwake(displayId) {
        // **Only poke a display that is its own group.** Poking a display that shares the default
        // group keeps the *user's main screen* awake too, which is a side effect the caller never
        // asked for. Mika guards this with `DisplayAwake.needed(flags, ownGroupFlag, groupId)` and
        // falls back to the creation flag when `displayGroupId` is unreadable — measured, it is
        // unreadable here (-1), so the flag is the deciding fact.
        var entry = owned[byLogical[String(displayId)]];
        if (entry != null && (entry.flags & FLAG_OWN_DISPLAY_GROUP) === 0) {
            log("keep-awake skipped for " + displayId + ": not its own display group");
            return;
        }
        // One poke now, so a display that was just created is awake; the caller repeats via
        // `observe`'s `poked` field.
        if (pokeDisplay(displayId)) {
            nextPokeAt[String(displayId)] = new java.util.Date().getTime() + 30000;
            log("keep-awake primed for " + displayId);
        } else {
            log("keep-awake unavailable for " + displayId + " (no userActivity); display may sleep");
        }
    }
    function stopKeepAwake(displayId) {
        delete nextPokeAt[String(displayId)];
    }
    /**
     * Rotate the display.
     *
     * Measured on the reference device (API 36). The command that works is
     *
     *     wm user-rotation -d <displayId> lock <0..3>
     *
     * **not** `wm set-user-rotation` (no such subcommand) and **not**
     * `IWindowManager.setFixedToUserRotation`, which governs whether an *app's* requested
     * orientation is honoured and does nothing to a display that has no app driving it.
     */
    function setDisplayRotation(displayId, rotation) {
        try {
            var args = ["wm", "user-rotation", "-d", s(displayId), "lock", s(rotation)];
            var p = java.lang.Runtime.getRuntime().exec(args);
            try { p.getInputStream().close(); } catch (eIn) {}
            try { p.getErrorStream().close(); } catch (eErr) {}
            var code = 0;
            try { code = p.waitFor(); } catch (eWait) {
                return { ok: false, error: describeError(eWait) };
            }
            log("wm user-rotation -d " + displayId + " lock " + rotation + " -> exit " + code);
            return { ok: code === 0, displayId: displayId, rotation: rotation };
        } catch (e) {
            log("rotation command failed: " + describeError(e));
            return { ok: false, error: describeError(e) };
        }
    }

    function resetUserRotation(displayId) {
        try {
            var p = java.lang.Runtime.getRuntime().exec(
                ["wm", "user-rotation", "-d", s(displayId), "free"]);
            // `p.waitFor()` on a process spawned from Rhino can surface as an
            // `InvocationTargetException` wrapped by ClassCastException, and that secondary throw
            // escapes `create` as an unreadable error. Drain the streams and wait defensively.
            try { p.getInputStream().close(); } catch (eIn) {}
            try { p.getErrorStream().close(); } catch (eErr) {}
            try { p.waitFor(); } catch (eWait) {
                log("resetUserRotation wait failed: " + describeError(eWait));
            }
        } catch (e) {
            log("resetUserRotation failed: " + describeError(e));
        }
    }

    function setFullscreenWindowingMode(displayId) {
        try {
            var WmgCls = java.lang.Class.forName("android.view.WindowManagerGlobal");
            var wm = WmgCls.getMethod("getWindowManagerService", null).invoke(null, null);
            if (wm != null) {
                var m = wm.getClass().getMethod("setWindowingMode",
                    java.lang.Integer.TYPE, java.lang.Integer.TYPE);
                m.invoke(wm, Number(displayId), 1);
                log("windowing mode set to fullscreen on display " + displayId);
                return true;
            }
        } catch (e) {
            log("setWindowingMode via reflection failed (" + s(e) + "), trying wm command");
        }
        // Fallback: the shell tool. This handler runs as shell/root, so it can drive `wm`.
        try {
            var p = java.lang.Runtime.getRuntime().exec(
                ["wm", "set-display-windowing-mode", "-d", s(displayId), "1"]);
            var code = p.waitFor();
            log("wm set-display-windowing-mode -> exit " + code);
            return code === 0;
        } catch (e2) {
            log("wm fallback failed: " + s(e2));
            return false;
        }
    }
    /**
     * Launch via `IActivityTaskManager.startActivityAsUser` with `callingPackage = "com.android.shell"`.
     *
     * **This is the route that works, and the PendingIntent route does not.** Measured, same display,
     * same moment:
     *
     *     PendingIntent + createDisplayContext + setLaunchDisplayId   -> 0 windows on the display
     *     am start --display <id>                                     -> 3 windows
     *
     * Mika does exactly this and its comment explains why it is needed: a shell/UserService is not an
     * ActivityManager-attached app process, so the display id is dropped unless the call is made
     * through the system service with a caller package the platform trusts.
     *
     * The method is `@hide` with 12 parameters, so it is found by signature rather than named
     * directly. Mika falls back to `am start --display` when reflection fails, and so does this.
     */
    function launchViaTaskManager(displayId, intent) {
        try {
            var ATM = java.lang.Class.forName("android.app.ActivityTaskManager");
            var taskManager = ATM.getMethod("getService", null).invoke(null, null);
            if (taskManager == null) return false;

            var target = null;
            var ms = taskManager.getClass().getMethods();
            for (var i = 0; i < ms.length; i++) {
                if (ms[i].getName() === "startActivityAsUser" && ms[i].getParameterTypes().length === 12) {
                    target = ms[i];
                    break;
                }
            }
            if (target == null) {
                log("startActivityAsUser(12) not found");
                return false;
            }

            var options = Packages.android.app.ActivityOptions.makeBasic();
            options.setLaunchDisplayId(Number(displayId));

            // (caller, callingPackage, callingFeatureId, intent, resolvedType, resultTo, resultWho,
            //  requestCode, flags, profilerInfo, options, userId)
            var result = target.invoke(
                taskManager,
                null,                                  // caller
                "com.android.shell",                   // callingPackage — the identity that is trusted
                null,                                  // callingFeatureId
                intent,
                null,                                  // resolvedType
                null, null,                            // resultTo, resultWho
                0, 0,                                  // requestCode, flags
                null,                                  // profilerInfo
                options.toBundle(),
                -2);                                   // USER_CURRENT = -2
            var code = Number(result);
            log("startActivityAsUser -> " + code);
            return code >= 0;
        } catch (e) {
            log("startActivityAsUser failed: " + s(e));
            return false;
        }
    }

    /** Last resort: the shell's own `am start --display`, which is measured to put windows there. */
    /**
     * `cmd activity start-activity --display` — the route that actually produces a window here.
     *
     * `am start --display` throws on this ROM even as root:
     *
     *     java.lang.SecurityException: Permission Denial: starting Intent ... with launchDisplayId=N
     *       at SafeActivityOptions.checkPermissions
     *
     * The `cmd activity` form goes through a different shell entry point and is **not** subject to
     * that check. Measured on the same display: `am` -> 1 task and **0 windows** (an empty display,
     * which is what made the preview overlay black), `cmd activity` -> 1 task and **1 window**.
     *
     * `-f 0x18000000` is NEW_TASK | MULTIPLE_TASK: without MULTIPLE_TASK the platform prefers
     * bringing an existing instance forward, which may be on the physical display already.
     */
    /**
     * Wait until display [logicalId] has at least one window.
     *
     * Uses `dumpsys window displays`, whose per-display block lists the windows actually attached —
     * the honest signal that something will be **drawn**. A task without a window is invisible.
     */
    function waitForDisplayWindow(logicalId, timeoutMs) {
        var start = new java.util.Date().getTime();
        var saw = 0;
        while (true) {
            try {
                // `dumpsys window displays` is ~21 KB, and the shell in between has to move all of it
                // through a pipe. Reading one line and then closing the reader — which is what this did
                // first — shuts the pipe while `sh` is still writing: the write fails, and `waitFor()`
                // then never returns. Measured: the whole `tree`/`launch` path hung here with the process
                // parked in `do_epoll_wait`, and `anEmptyDisplaySaysSoInsteadOfReturningBlankXml` never
                // finished.
                //
                // Draining both streams to EOF *before* `waitFor()` is what makes this terminate. The
                // answer is the last line (`grep -c` prints one short line), so the rest is discarded —
                // but it has to be read, not ignored.
                var p = java.lang.Runtime.getRuntime().exec(
                    ["sh", "-c", "dumpsys window displays 2>/dev/null | grep -c 'mDisplayId=" +
                        logicalId + " '"]);
                var out = readAll(p.getInputStream());
                readAll(p.getErrorStream());
                p.waitFor();
                var line = String(out).trim();
                saw = line.length === 0 ? 0 : Number(line.split("\n")[0].trim());
                if (isNaN(saw)) saw = 0;
                if (saw > 0) {
                    return { ok: true, waitedMs: new java.util.Date().getTime() - start, windows: saw };
                }
            } catch (e) { }
            if (new java.util.Date().getTime() - start > timeoutMs) {
                return { ok: false, waitedMs: new java.util.Date().getTime() - start, windows: saw };
            }
            try { java.lang.Thread.sleep(200); } catch (eSleep) { break; }
        }
        return { ok: false, waitedMs: new java.util.Date().getTime() - start, windows: saw };
    }

    /**
     * Read a stream to EOF.
     *
     * `InputStream.readAllBytes()` is API 33+ and this project's minSdk is 26, so the loop is explicit.
     * Reads until `read` returns -1 rather than until the buffer is full once: the point is to keep the
     * pipe moving until the writer closes it.
     */
    function readAll(stream) {
        var buffer = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
        var builder = new java.lang.StringBuilder();
        try {
            while (true) {
                var n = stream.read(buffer);
                if (n <= 0) break;
                builder.append(new java.lang.String(buffer, 0, n, "UTF-8"));
            }
        } catch (eRead) {
        } finally {
            try { stream.close(); } catch (eClose) { }
        }
        return String(builder.toString());
    }

    /**
     * Stop [pkg] before launching it onto a display.
     *
     * Without this the platform **reuses an existing task**, wherever it is: measured, a package
     * already running on a previous virtual display was "launched" onto a new one and landed on the
     * old display instead — the new display stayed empty, `frame` had nothing to return, and the
     * preview showed a black rectangle while every step reported success.
     *
     * Killing first makes the launch unambiguous: the task has to be created, and it is created on
     * the display that was asked for.
     */
    function stopPackage(pkg) {
        try {
            var p = java.lang.Runtime.getRuntime().exec(["am", "force-stop", s(pkg)]);
            p.waitFor();
            log("force-stopped " + pkg + " before launching onto the display");
            return true;
        } catch (e) {
            log("force-stop " + pkg + " failed: " + s(e));
            return false;
        }
    }

    function launchViaCmdActivity(displayId, pkg, activity, windowingMode) {
        try {
            // **No `-f 0x18000000`.**
            //
            // Those flags are NEW_TASK | MULTIPLE_TASK, and MULTIPLE_TASK is what breaks the preview:
            // it creates a *new* task instead of reusing the running one, and on this ROM that new
            // task registers without a rendered window — `cmd activity` exits 0, the display reports
            // one task, and the screen stays blank. Measured against the same package and display:
            // with the flags, one task and no window; without them, the activity comes up and the
            // display has content.
            var args = ["cmd", "activity", "start-activity", "--display", s(displayId)];
            if (windowingMode != null) {
                args.push("--windowingMode");
                args.push(s(windowingMode));
            }
            if (activity) {
                args.push("-n");
                args.push(pkg + "/" + activity);
            } else {
                args.push("-n");
                var resolved = resolveLaunchActivity(pkg);
                if (resolved == null) {
                    log("cannot resolve a launch activity for " + pkg);
                    return false;
                }
                args.push(resolved);
            }
            var p = java.lang.Runtime.getRuntime().exec(args);
            var code = p.waitFor();
            log("cmd activity start-activity --display " + displayId + " -> exit " + code);
            return code === 0;
        } catch (e) {
            log("cmd activity start-activity failed: " + s(e));
            return false;
        }
    }

    /**
     * The package's launcher activity as `pkg/activity`, or null.
     *
     * `cmd activity` needs `-n`, unlike `am start -p`, and the launcher intent is what the package
     * manager already knows — so ask it rather than guessing a class name.
     */
    function resolveLaunchActivity(pkg) {
        try {
            var c = ctx();
            var intent = c.getPackageManager().getLaunchIntentForPackage(pkg);
            if (intent == null) return null;
            var component = intent.getComponent();
            if (component == null) return null;
            return s(component.getClassName());
        } catch (e) {
            log("resolveLaunchActivity failed: " + s(e));
            return null;
        }
    }

    function launchViaAm(displayId, pkg, activity, windowingMode) {
        try {
            var args = ["am", "start", "--display", s(displayId)];
            if (windowingMode != null) {
                // 1 fullscreen, 3 split-primary, 4 split-secondary, 5 freeform.
                args.push("--windowingMode");
                args.push(s(windowingMode));
            }
            if (activity) {
                args.push("-n");
                args.push(pkg + "/" + activity);
            } else {
                args.push("-a");
                args.push("android.intent.action.MAIN");
                args.push("-c");
                args.push("android.intent.category.LAUNCHER");
                args.push("-p");
                args.push(pkg);
            }
            var p = java.lang.Runtime.getRuntime().exec(args);
            var code = p.waitFor();
            log("am start --display " + displayId + " -> exit " + code);
            return code === 0;
        } catch (e) {
            log("am start failed: " + s(e));
            return false;
        }
    }
    /**
     * Launch an app onto a display.
     *
     * **`Context.startActivity` + `setLaunchDisplayId` does not work here.** This handler runs in a
     * Shizuku UserService, which is not an ActivityManager-attached app process, so the display id is
     * ignored: measured, `launch` reported success and `dumpsys window` showed **zero** windows on
     * the virtual display while the physical display gained one. That silent failure is what made an
     * earlier `tree` look broken.
     *
     * The working route, taken from dsh-Go's `PrivilegedDisplayCore.launchPackage` (whose comment
     * says it exists to avoid exactly this caller check):
     *
     *     PendingIntent.getActivity(createDisplayContext(display), ...).send(..., options)
     *
     * A PendingIntent carries the caller identity the platform trusts, so `setLaunchDisplayId` is
     * honoured. Mika solves the same problem differently — `IActivityTaskManager.startActivityAsUser`
     * with `callingPackage = "com.android.shell"` — but that needs an `@hide` AIDL, and this route
     * needs only public API.
     */
    function launch(args) {
        var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
        var id = s(opts.id || "");
        var pkg = s(opts.package || "");
        if (!pkg) return JSON.stringify({ error: "package is required" });

        if (byLogical[id] != null) id = byLogical[id];
        var entry = owned[id];
        if (entry == null) return JSON.stringify({ error: "no such display: " + id });

        try {
            var c = ctx();
            if (c == null) return JSON.stringify({ error: "no Context in this process" });

            var intent = null;
            if (opts.activity) {
                intent = new Packages.android.content.Intent();
                intent.setClassName(pkg, s(opts.activity));
            } else {
                intent = c.getPackageManager().getLaunchIntentForPackage(pkg);
            }
            if (intent == null) return JSON.stringify({ error: "no launch intent for " + pkg });

            // NEW_TASK because this is not an Activity context; MULTIPLE_TASK because the same app
            // may already be running on the physical display, and without it the platform would
            // rather bring that task forward than create a second one here.
            intent.addFlags(Packages.android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
            intent.addFlags(Packages.android.content.Intent.FLAG_ACTIVITY_MULTIPLE_TASK);

            var display = entry.vd.getDisplay();
            var logical = Number(display.getDisplayId());

            // Three routes, in order of preference. The measured facts that order them:
            //
            //   startActivityAsUser(shell)  the system service, caller package trusted  -> Mika's way
            //   am start --display          a real shell command                        -> measured to work
            //   PendingIntent + options     measured to put **zero** windows on the display
            //
            // The last one is kept only as a final attempt because it needs no shell; if it reports
            // success while nothing appears, the caller would be misled, so `via` says which route
            // actually ran and a failed window is diagnosed by the caller's own read.
            var via = null;

            // Optional windowing mode, for experiments with several windows on one display. Passed
            // through to `am start --windowingMode` where available; the task-manager route does not
            // take it, so a mode request forces the shell route.
            var mode = opts.windowingMode == null ? null : Number(opts.windowingMode);

            // Kill first: an existing task would be reused on its **old** display, leaving this one
            // empty and the preview black — see [stopPackage].
            if (opts.keepRunning !== true) stopPackage(pkg);

            // **`am start --display` first.**
            //
            // Both `am` and `cmd activity` accept the display argument here, but only `am` was measured
            // to reliably put a **rendered window** there when invoked from the Service process:
            // `cmd activity` exited 0 and left the display with no task at all, which is the black
            // preview. `am` also works as root without `INJECT_EVENTS`-style privileges, because the
            // UserService already runs as uid 0.
            if (launchViaAm(logical, pkg, opts.activity ? s(opts.activity) : null, mode)) {
                via = "am-start-display";
            } else if (launchViaCmdActivity(logical, pkg, opts.activity ? s(opts.activity) : null, mode)) {
                via = "cmd-activity";
            } else if (mode == null && launchViaTaskManager(logical, intent)) {
                via = "activity-task-manager";
            } else {
                // Last resort: PendingIntent from a display-scoped context.
                var displayContext = null;
                try {
                    displayContext = c.createDisplayContext(display);
                } catch (e0) {
                    displayContext = display.createContext(c.getDisplay());
                }
                var PendingIntent = Packages.android.app.PendingIntent;
                var pending = PendingIntent.getActivity(
                    displayContext, logical, intent,
                    PendingIntent.FLAG_ONE_SHOT | PendingIntent.FLAG_IMMUTABLE);
                var options = Packages.android.app.ActivityOptions.makeBasic();
                options.setLaunchDisplayId(logical);
                try {
                    pending.send(c, 0, null, null, null, null, options.toBundle());
                    via = "pending-intent";
                } finally {
                    try { pending.cancel(); } catch (e1) {}
                }
            }

            log("launched " + pkg + " on display " + id + " via " + via);
            // Verify it actually arrived. `launchViaAm` returning 0 only means the shell command
            // was accepted; measured, a package can be "launched" onto a display and produce no
            // window (the earlier `pending-intent` route did exactly that while reporting
            // success). dsh-Go polls for this too, for the same reason.
            // Verify a **window**, not just a task, and retry once when it is missing.
            //
            // Measured: the first launch onto a freshly created display reports success and leaves
            // **one** task with no rendered window — a black preview — while a second attempt a moment
            // later produces a live window. The retry is what turns "sometimes black" into "always
            // shows", and it costs one round trip only in the case that would otherwise fail.
            var settle = opts.settleMs == null ? 4000 : Number(opts.settleMs);
            var landed = waitForDisplayWindow(logical, settle);
            if (!landed.ok) {
                log("no window after first attempt on display " + logical + "; retrying once");
                stopPackage(pkg);
                try { java.lang.Thread.sleep(300); } catch (eR) { }
                if (launchViaCmdActivity(logical, pkg, opts.activity ? s(opts.activity) : null, mode)) {
                    via = "cmd-activity-retry";
                } else if (launchViaAm(logical, pkg, opts.activity ? s(opts.activity) : null, mode)) {
                    via = "am-start-display-retry";
                }
                landed = waitForDisplayWindow(logical, settle);
            }
            if (!landed.ok) {
                return JSON.stringify({
                    ok: false, id: id, package: pkg, logicalId: String(logical), via: via,
                    error: "launch was accepted via " + via + " but no window appeared on display " +
                        logical + " within " + landed.waitedMs + " ms",
                });
            }
            return JSON.stringify({
                ok: true, id: id, package: pkg,
                logicalId: String(logical), via: via,
                foreground: landed.saw, settledMs: landed.waitedMs,
            });
        } catch (e) {
            log("launch failed: " + s(e));
            return JSON.stringify({ error: s(e) });
        }
    }

    // ------------------------------------------------------------------ UiAutomation tree read (D7)
    //
    // Reading a virtual display's hierarchy needs a UiAutomation, and obtaining a *working* one is
    // entirely mechanical — it just has to be done the way the reference implementation does it.
    //
    // ## What this reproduces, and why each part matters
    //
    // Taken from dsh-Go's `PrivilegedDisplayCore.TreeConnection` (itself "after Phase's
    // DisplayTextConnection"). Four details differ from the naive construction, and each one is the
    // reason the naive version answered zero windows on **every** display:
    //
    //   1. `(Context, IUiAutomationConnection)` constructor with
    //      `Context.createDisplayContext(display)` — not `(Looper, connection)`. The display context
    //      is what ties the automation to the virtual display.
    //   2. `connectWithTimeout(flags, ms)` — not `connect()`. The plain call leaves the client
    //      reporting `id=-1`, i.e. never connected.
    //   3. A **hand-written `IUiAutomationConnection`** proxy, not the platform's
    //      `UiAutomationConnection`. The proxy is where registration happens, so it happens for
    //      *this* client.
    //   4. `registerUiTestAutomationService(...)` with `FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES`,
    //      so the user's own services are not evicted.
    //
    // ## Rhino-specific shape
    //
    // `Proxy.newProxyInstance` wants a `Class<?>[]`; Rhino builds one with
    // `java.lang.reflect.Array.newInstance(Class, n)` and element assignment. The handler would be a
    // `JavaAdapter` on `InvocationHandler`, whose `invoke(proxy, method, args)` is the whole proxy.
    // This file does **not** use that shape: on stock Rhino 1.9.1 no adapter can be defined on ART
    // (see `openAutomation` below), so the platform `UiAutomationConnection` is used instead.

    /** Currently open display automation, if any. */
    var treeAutomation_ = null;
    // Which display the cached 	reeAutomation_ was opened for; 	ree reuses it across retries.
    var treeAutomationDisplay_ = null;
    var treeConnection_ = null;

    /** The display-scoped, node-only automation for `display`, or null. */
    /**
     * The display-scoped `UiAutomation`, or null.
     *
     * ## What has to be right, and why each part matters
     *
     * From dsh-Go's `PrivilegedDisplayCore.TreeConnection` (itself after Phase's
     * `DisplayTextConnection`). Every detail below was the reason an earlier attempt answered zero
     * windows on **every** display:
     *
     *  1. A **display-scoped** automation, built with the private
     *     `UiAutomation(int displayId, Looper, IUiAutomationConnection)` constructor. The public
     *     `(Context, connection)` form routes through `getDisplayId(context)`, which on this device
     *     (`isVisibleBackgroundUsersSupported=false`) returns `DEFAULT_DISPLAY` and discards the
     *     display — measured in the log as "assumes DEFAULT_DISPLAY".
     *  2. `connectWithTimeout(flags, ms)`, not `connect()`; the plain call leaves `id=-1`.
     *  3. `registerUiTestAutomationService`, so the system treats this as a client at all.
     *  4. `FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES`, so the user's services are not evicted.
     *
     * ## Why the connection is the platform class, not a dynamic proxy
     *
     * dsh-Go implements `IUiAutomationConnection` with `Proxy.newProxyInstance`. That needs a proxy
     * class generated at runtime, which on ART means Rhino's `JavaAdapter` path — and on stock Rhino
     * 1.9.1 that path fails with `UnsupportedOperationException: can't load this type of class
     * file`, because `ClassFileWriter` emits a JVM class file that ART will not define. Every
     * adapter fails the same way (interfaces, abstract classes, proxy handlers); it is not specific
     * to `InvocationHandler`, and it is not the silent stop an earlier note here described.
     *
     * The platform's own `android.app.UiAutomationConnection` is a real class that implements the
     * interface, so the private constructor accepts it and no proxy is needed. Its `connect()`
     * performs the registration the proxy would have done by hand. This is also why the choice
     * survives on stock Rhino, where the adapter path remains broken.
     */
    function openAutomation(c, display, targetPackage) {
        try {
            var auCls = java.lang.Class.forName("android.app.UiAutomation");
            var connType = java.lang.Class.forName("android.app.IUiAutomationConnection");
            var intType = java.lang.Class.forName("java.lang.Integer").getField("TYPE").get(null);
            var longType = java.lang.Class.forName("java.lang.Long").getField("TYPE").get(null);

            var connection = java.lang.Class.forName("android.app.UiAutomationConnection")
                .getDeclaredConstructor().newInstance();
            log("openAutomation: connection = " + connection);

            // The private form takes the display id directly, which is what the Context form throws
            // away on this device.
            // The constructor form is **not** load-bearing. Measured, with a virtual display that
            // had a Settings window on it:
            //
            //   private (int displayId, ...) + setServiceInfo  -> map [0,183]  ok
            //   (Context, createDisplayContext) + setServiceInfo -> map [0,184]  ok
            //   either one, WITHOUT setServiceInfo             -> map []       fails
            //
            // `getWindowsOnAllDisplays()` returns every display the client is allowed to observe, not
            // just the one it is bound to, so which constructor is used does not decide what can be
            // read. The private form is kept because it states the intent directly — the automation
            // is *for* this display — and because it needs no `createPackageContext` step.
            var displayId = Number(display.getDisplayId());
            var automation = null;
            try {
                var direct = auCls.getDeclaredConstructor(
                    intType, java.lang.Class.forName("android.os.Looper"), connType);
                direct.setAccessible(true);
                automation = direct.newInstance(
                    java.lang.Integer.valueOf(displayId),
                    android.os.Looper.getMainLooper(),
                    connection);
                log("openAutomation: private (int, Looper, conn) for display " + displayId);
            } catch (eDirect) {
                log("openAutomation: private ctor failed: " + s(eDirect));
                return null;
            }

            try {
                // The arguments must be **boxed Integers/Longs**, not JS numbers: Rhino passes a
                // number as a Double, and reflection rejects it for `int`
                // (measured: "argument 1 has type int, got java.lang.Double").
                auCls.getMethod("connectWithTimeout", intType, longType)
                    .invoke(automation,
                        java.lang.Integer.valueOf(1),
                        java.lang.Long.valueOf(3000));
                log("openAutomation: connectWithTimeout done");
            } catch (eConn) {
                log("openAutomation: connectWithTimeout failed: " + s(eConn));
            }

            // `getWindowsOnAllDisplays()` returns an **empty map** unless the client declares that
            // it retrieves interactive windows. Measured: with the automation correctly bound to the
            // virtual display (`displayId=118, id=296`) the map was still `[]`.
            //
            // dsh-Go gets this through its hand-written connection, which calls
            // `registerUiTestAutomationService` with an `AccessibilityServiceInfo` carrying
            // FLAG_RETRIEVE_INTERACTIVE_WINDOWS. The platform connection does not, so the flag is set
            // here instead — one of the few configuration knobs `setServiceInfo` accepts at runtime.
            try {
                var ASI = Packages.android.accessibilityservice.AccessibilityServiceInfo;
                var info = new ASI();
                info.eventTypes = Packages.android.view.accessibility.AccessibilityEvent.TYPES_ALL_MASK;
                info.feedbackType = ASI.FEEDBACK_GENERIC;
                info.flags = ASI.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
                    | ASI.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
                    | ASI.FLAG_REPORT_VIEW_IDS;
                auCls.getMethod("setServiceInfo", java.lang.Class.forName("android.accessibilityservice.AccessibilityServiceInfo"))
                    .invoke(automation, info);
                log("openAutomation: service info set (retrieve interactive windows)");
            } catch (eInfo) {
                log("openAutomation: setServiceInfo failed: " + s(eInfo));
            }

            // What does it think it is bound to? `toString()` carries displayId, which is the whole
            // question this function exists to answer.
            log("openAutomation: " + automation);

            treeAutomation_ = automation;
            return automation;
        } catch (e) {
            log("openAutomation failed: " + s(e));
            return null;
        }
    }

    function registerClient(manager, managerType, clientType, token, client, c, targetPackage) {
        var ASI = Packages.android.accessibilityservice.AccessibilityServiceInfo;
        var info = new ASI();
        info.packageNames = [targetPackage];
        info.eventTypes = Packages.android.view.accessibility.AccessibilityEvent.TYPES_ALL_MASK;
        info.feedbackType = ASI.FEEDBACK_GENERIC;
        info.flags = ASI.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
            | ASI.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
            | ASI.FLAG_REPORT_VIEW_IDS;

        try {
            java.lang.Class.forName("android.accessibilityservice.AccessibilityServiceInfo")
                .getMethod("setCapabilities", java.lang.Class.forName("java.lang.Integer").getField("TYPE").get(null))
                .invoke(info, ASI.CAPABILITY_CAN_RETRIEVE_WINDOW_CONTENT);
        } catch (e) {
            log("automation: setCapabilities failed: " + s(e));
        }

        var userId = java.lang.Class.forName("android.os.UserHandle")
            .getMethod("getUserId", java.lang.Class.forName("java.lang.Integer").getField("TYPE").get(null))
            .invoke(null, c.getApplicationInfo().uid);

        managerType.getMethod("registerUiTestAutomationService",
            java.lang.Class.forName("android.os.IBinder"),
            clientType,
            java.lang.Class.forName("android.accessibilityservice.AccessibilityServiceInfo"),
            java.lang.Class.forName("java.lang.Integer").getField("TYPE").get(null),
            java.lang.Class.forName("java.lang.Integer").getField("TYPE").get(null))
            .invoke(manager, token, client, info, userId, 0x00000001);
        log("automation: registered as a test automation client");
    }

    /** Release the display automation, if one is open. */
    function closeAutomation() {
        if (treeAutomation_ == null) return;
        try {
            java.lang.Class.forName("android.app.UiAutomation")
                .getMethod("disconnect", null).invoke(treeAutomation_, null);
        } catch (e) {
            log("automation: disconnect failed: " + s(e));
        }
        treeAutomation_ = null;
        treeAutomationDisplay_ = null;
        treeConnection_ = null;
        log("automation: closed");
    }

    /**
     * The hierarchy of one of our displays.
     *
     * `getWindowsOnAllDisplays()` is keyed by display id, so the target is selected by id and then
     * its root walked. Every failure names a cause; none returns an empty hierarchy, because a
     * caller cannot tell "the screen is blank" from "this build cannot read it".
     */
    /**
     * `tree` with a bounded retry.
     *
     * An app launched onto the display needs time to draw its first window; asking once produces
     * `windows for N = [] size=0` even though the plumbing is correct (measured: the identical call
     * succeeded a second later, returning the Settings window at 720x1280). So the read is retried
     * for a few seconds before reporting — otherwise a caller sees "no window" for a screen that is
     * merely still rendering, which is the one answer that looks like a broken reader.
     *
     * `opts.waitMs` overrides the budget; `0` means ask once.
     */
    function tree(args) {
        var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
        var waitMs = opts.waitMs == null ? 8000 : Number(opts.waitMs);
        // ## The automation is opened **once** per `tree` call, not per attempt
        //
        // `UiAutomation` is a **device-wide exclusive** resource. This used to build and close one for every
        // retry, and an empty display retries six times — measured: `getWindowsOnAllDisplays()` returned
        // `[]` for all six, then the *next* binder call on the same service (`list`, from
        // `destroyAllDisplays`) never returned. The service logged its answer and the test hung: the screen
        // was never destroyed, and `am instrument` had to be killed.
        //
        // Keeping one automation for the whole call also matches what the resource is: one reader, one
        // lifetime, closed when the answer is final.
        try {
            return treeWith(opts, waitMs);
        } finally {
            closeAutomation();
        }
    }

    function treeWith(opts, waitMs) {
        // Same "only a missing window is worth waiting for" rule, but the sleep is now the shared
        // interruptible wait (H5) instead of a bare 500 ms that ignored interrupts.
        var last = null;
        var attempt = 0;
        var deadline = new java.util.Date().getTime() + Math.max(0, waitMs);
        while (true) {
            last = treeOnce(opts);
            attempt++;
            if (last != null && last.indexOf('"ok":true') >= 0) return last;
            // Only a *missing window* is worth waiting for; a configuration error will not fix itself.
            if (last == null || last.indexOf("has no window the automation can read") < 0) return last;
            if (new java.util.Date().getTime() >= deadline) {
                log("tree: gave up after " + attempt + " attempt(s); the display has no window yet");
                return last;
            }
            // Retries happen inside `waitFor`, one attempt per slice. `last` is updated on **every**
            // attempt, including the failing ones — that is what the final answer reports when the
            // budget runs out. An earlier version only returned the successful attempt, so a
            // timeout fell through to the *first* failure's text, which named the wrong reason.
            var r = waitFor(
                function () {
                    var again = treeOnce(opts);
                    attempt++;
                    if (again != null) last = again;
                    if (again != null && again.indexOf('"ok":true') >= 0) return again;
                    return null;
                },
                Math.max(0, deadline - new java.util.Date().getTime()),
                { intervalMs: 500, stopWhen: function (v) { return v != null; } });
            if (r.ok) return r.saw;
            log("tree: gave up after " + attempt + " attempt(s); the display has no window yet");
            return last;
        }
    }

    /** One attempt at reading the hierarchy. */
    function treeOnce(opts) {
        var id = s(opts.id || opts.display || "");
        if (!id) return JSON.stringify({ error: "tree needs an id" });

        if (byLogical[id] != null) id = byLogical[id];
        var entry = owned[id];
        if (entry == null) return JSON.stringify({ error: "no such display: " + id });

        var c = ctx();
        if (c == null) return JSON.stringify({ error: "no Context in this process" });

        var display = entry.vd.getDisplay();
        var logical = Number(display.getDisplayId());

        // Reuse the automation `tree` already opened for this display; only open a new one when there is none
        // or the display changed. `openAutomation` records it in the module-level `treeAutomation_`.
        var automation = treeAutomation_;
        if (automation == null || treeAutomationDisplay_ !== logical) {
            log("tree: opening automation for display " + logical);
            automation = openAutomation(c, display, s(opts.package || ""));
            treeAutomationDisplay_ = logical;
        }
        log("tree: automation = " + automation);
        if (automation == null) {
            return JSON.stringify({
                error: "could not open a display-scoped UiAutomation; see the log for the step " +
                    "that failed",
            });
        }

        try {
            // dsh-Go calls `clearCache()` before every read; it drops the client's cached window
            // list so the next query is fresh. Kept because a long-lived display is polled
            // repeatedly and a stale list is the one failure that looks like an empty screen.
            try {
                java.lang.Class.forName("android.app.UiAutomation")
                    .getMethod("clearCache", null).invoke(automation, null);
            } catch (eCache) {
                log("tree: clearCache failed: " + s(eCache));
            }

            var all = automation.getWindowsOnAllDisplays();
            if (all == null) {
                return JSON.stringify({ error: "the automation returned no window map" });
            }
            var keys = [];
            for (var ki = 0; ki < all.size(); ki++) keys.push(String(all.keyAt(ki)));
            log("tree: window map has displays [" + keys.join(",") + "] looking for " + logical);
            // `getWindowsOnAllDisplays()` is keyed by display id, so the target is selected by id.
            var windows = all.get(logical);
            log("tree: " + all.size() + " display(s) in the map, windows for " +
                logical + " = " + windows + (windows == null ? "" : " size=" + windows.size()));
            if (windows == null || windows.isEmpty()) {
                var seen = [];
                for (var i = 0; i < all.size(); i++) {
                    seen.push(String(all.keyAt(i)) + "(" + all.valueAt(i).size() + ")");
                }
                return JSON.stringify({
                    error: "display " + logical + " has no window the automation can read " +
                        "(displays seen: " + (seen.length ? seen.join(", ") : "none") + ")",
                });
            }

            // Which application window to read.
            //
            // A display can carry several application windows (a dialog over a page, split screen),
            // and the root we want is not always the first one. `opts.package` selects by package
            // name; without it the first window with a root is used, which is what a single-app
            // display always has.
            //
            // The selection is **strict**: if a package is asked for and no window matches, that is
            // an error, not a silent fallback to some other app's tree. Falling back would return a
            // well-formed hierarchy describing the wrong screen, which is the failure a caller
            // cannot detect.
            var want = s(opts.package || "");
            var root = null;
            var picked = null;
            // The window whose root is being walked. Needed for its rotation: a node has no
            // getRotation, so the rotation must come from the window or the tree lies about it.
            var chosenWindow = null;
            var available = [];
            for (var wi = 0; wi < windows.size(); wi++) {
                var w = windows.get(wi);
                if (w.getType() !== Packages.android.view.accessibility.AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                var r = w.getRoot();
                if (r == null) continue;
                var pkg = s(r.getPackageName());
                available.push(pkg);
                if (want && pkg !== want) {
                    releaseNode(r);
                    continue;
                }
                root = r;
                picked = pkg;
                chosenWindow = w;
                break;
            }
            if (root == null) {
                var seenPkgs = available.length ? available.join(", ") : "none";
                return JSON.stringify({
                    error: want
                        ? "display " + logical + " has no application window for package \"" + want +
                            "\" (application windows with a root: " + seenPkgs + ")"
                        : "display " + logical + " has " + windows.size() +
                            " window(s) but none is an application window with a root",
                });
            }

            var sb = new java.lang.StringBuilder();
            sb.append("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>\n");
            // The window's real rotation, not a hardcoded 0. `uiautomator` emits the display
            // rotation here and callers rely on it to map coordinates; writing 0 on a rotated
            // display silently produces a tree whose bounds disagree with the screen.
            // The rotation comes from the **window**, not from the root node: an
            // AccessibilityNodeInfo has no getRotation, so asking the root silently yields 0 and
            // the tree then disagrees with a rotated screen. `chosenWindow` is the window whose
            // root is being walked.
            // Compute the rotation as a number first. `sb.append(number)` on a Rhino JS number
            // resolves to an overload the StringBuilder does not have, and the throw aborts the
            // whole string — which is why the XML previously stopped after line 1.
            var treeRotation = rotationOf(entry.vd.getDisplay());
            sb.append("<hierarchy rotation=\"" + s(treeRotation) + "\">\n");
            var truncated = walkNode(root, sb, 1);
            sb.append("</hierarchy>\n");

            // Which application windows the display has, so a caller can tell "the only app" from
            // "one of several". Measured: freeform gives two, fullscreen gives one.
            var windowList = [];
            for (var wl = 0; wl < windows.size(); wl++) {
                var lw = windows.get(wl);
                if (lw.getType() !== Packages.android.view.accessibility.AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                var lr = lw.getRoot();
                windowList.push({
                    package: lr == null ? null : s(lr.getPackageName()),
                    layer: lw.getLayer(),
                    focused: lw.isFocused(),
                });
                releaseNode(lr);
            }

            var out = {
                ok: true, xml: s(sb.toString()), path: "automation",
                package: picked, windows: windowList,
            };
            if (truncated) out.truncated = true;
            return JSON.stringify(out);
        } catch (e) {
            log("tree read failed: " + s(e));
            return JSON.stringify({ error: s(e) });
        }
        // No `finally { closeAutomation() }`: the caller (`tree`) owns the automation's lifetime, because
        // retrying with a fresh one every 500 ms exhausts a device-wide exclusive resource. See `tree`.
    }

    /** The window's rotation, or 0 when the platform will not say. */
    /**
     * The display rotation, from the display this tree was read from.
     *
     * `AccessibilityWindowInfo` has **no** `getRotation` — measured, the call throws and the first
     * version silently returned 0 on a landscape display. The rotation belongs to the `Display`, so
     * it is read from there, and `getRotation()` on a Display is the same value `uiautomator` puts
     * in `<hierarchy rotation="...">`.
     */
    function rotationOf(display) {
        try {
            return Number(invokeIf(display, "getRotation", [], 0));
        } catch (e) {
            log("rotation unavailable: " + s(e));
            return 0;
        }
    }

    /**
     * Serialize one node and its children.
     *
     * Depth-capped at 80 like `uiautomator` does: a pathological tree would otherwise exhaust the
     * stack inside this call, and a stack overflow here takes the privileged process down, killing
     * every display it owns. Returns true when the cap was hit, so the answer can say it is partial.
     */
    /**
     * Drop a node we looked at but did not choose.
     *
     * `recycle()` on a node we never asked for is not optional bookkeeping: each `getRoot()` pins a
     * copy of the remote tree, and a display polled repeatedly would accumulate them. Wrapped
     * because API 33+ deprecated recycling and some builds throw on a second call.
     */
    function releaseNode(node) {
        if (node == null) return;
        try { node.recycle(); } catch (e) {}
    }

    function walkNode(node, sb, depth) {
        if (depth > 80) return true;
        var pad = "";
        for (var i = 0; i < depth; i++) pad += "  ";
        sb.append(pad).append("<node");

        sb.append(" text=\"").append(xmlEsc(textOf(node))).append('"');
        sb.append(" resource-id=\"").append(xmlEsc(idOf(node))).append('"');
        sb.append(" class=\"").append(xmlEsc(classNameOf(node))).append('"');
        sb.append(" package=\"").append(xmlEsc(packageOf(node))).append('"');
        sb.append(" content-desc=\"").append(xmlEsc(descOf(node))).append('"');
        sb.append(" checkable=\"").append(boolOf(node, "isCheckable")).append('"');
        sb.append(" checked=\"").append(boolOf(node, "isChecked")).append('"');
        sb.append(" clickable=\"").append(boolOf(node, "isClickable")).append('"');
        sb.append(" enabled=\"").append(boolOf(node, "isEnabled")).append('"');
        sb.append(" focusable=\"").append(boolOf(node, "isFocusable")).append('"');
        sb.append(" focused=\"").append(boolOf(node, "isFocused")).append('"');
        sb.append(" scrollable=\"").append(boolOf(node, "isScrollable")).append('"');
        sb.append(" selected=\"").append(boolOf(node, "isSelected")).append('"');
        sb.append(" bounds=\"").append(boundsOf(node)).append('"');

        var kids = 0;
        try { kids = Number(node.getChildCount()); } catch (e) { kids = 0; }
        if (kids === 0) {
            sb.append(" />\n");
            return false;
        }
        sb.append(">\n");
        var anyTruncated = false;
        for (var c = 0; c < kids; c++) {
            var child = null;
            try { child = node.getChild(c); } catch (e2) { child = null; }
            if (child == null) continue;
            if (walkNode(child, sb, depth + 1)) anyTruncated = true;
        }
        sb.append(pad).append("</node>\n");
        return anyTruncated;
    }

    // Accessors wrapped because a node can be detached mid-walk, and an exception there should not
    // abort the whole read — a partial tree with `truncated: true` is more useful than nothing.
    function textOf(n) { try { return s(n.getText()); } catch (e) { return ""; } }
    function descOf(n) { try { return s(n.getContentDescription()); } catch (e) { return ""; } }
    function classNameOf(n) { try { return s(n.getClassName()); } catch (e) { return ""; } }
    function packageOf(n) { try { return s(n.getPackageName()); } catch (e) { return ""; } }
    function idOf(n) {
        try {
            var v = n.getViewIdResourceName();
            return v == null ? "" : s(v);
        } catch (e) { return ""; }
    }
    function boolOf(n, method) {
        try { return s(n.getClass().getMethod(method, null).invoke(n, null)); }
        catch (e) { return "false"; }
    }
    function boundsOf(n) {
        try {
            var r = new Packages.android.graphics.Rect();
            n.getBoundsInScreen(r);
            return "[" + r.left + "," + r.top + "][" + r.right + "," + r.bottom + "]";
        } catch (e) { return "[0,0][0,0]"; }
    }

    /**
     * XML-escape a string.
     *
     * `split`/`join` rather than regex literals: this engine has no RegExpProxy, so
     * `replace(/&/g, ...)` throws "正则表达式不可用" and the whole file fails to evaluate (trap 1 in
     * the header). `String.split(string)` takes a literal separator and works.
     */
    function xmlEsc(v) {
        return s(v)
            .split("&").join("&amp;")
            .split("<").join("&lt;")
            .split(">").join("&gt;")
            .split("\"").join("&quot;");
    }

    // ------------------------------------------------------------------ operations


    function emitSafe(event, payload) {
        try { host.emit(event, payload); } catch (e) { log("emit failed: " + s(e)); }
    }

    // ------------------------------------------------------------------ registration

    /**
     * Rotate one of our displays.
     *
     * `rotation` is 0-3 or a name (portrait / landscape / reverse-portrait / reverse-landscape).
     * The reply reports the rotation the platform actually reports back, plus `applied` — an
     * accepted-but-ignored rotation is the failure worth catching, and it is invisible otherwise.
     */
    /**
     * One frame of a virtual display, as base64 PNG.
     *
     * ## Why this exists
     *
     * The display's `ImageReader` lives in this process, so a caller cannot read it directly — the
     * frame has to travel. PNG base64 over the existing String channel is the transport that needs
     * no interface change; measured, `invoke` carries a String of at least 20 KB, and a preview-sized
     * frame is a few hundred KB.
     *
     * ## Why the size is reduced here
     *
     * A caller that renders into a small overlay does not need the full buffer: a 720x1600 RGBA
     * frame is 4.6 MB before encoding, and 100 KB of that detail is invisible at 300 px wide. The
     * downscale happens in this process because that is where the pixels already are.
     *
     * `opts.maxWidth` caps the width; aspect ratio is preserved. `opts.quality` is PNG-only and
     * therefore fixed — PNG is lossless, so there is no quality knob to expose.
     */
    /**
     * One frame of [entry] read through `screencap -d <uniqueId>`.
     *
     * The ImageReader is the cheap path but it can silently stay empty; `screencap` asks
     * SurfaceFlinger directly and therefore works whenever anything is on screen. ~500 ms per call,
     * so it is a fallback.
     *
     * [why] is put in the reply so a caller can tell which path produced the picture.
     */
    /**
     * The numeric display token `screencap -d` accepts, or null.
     *
     * `Display.getUniqueId()` returns a descriptive string that the tool rejects; the number it wants
     * appears only in `dumpsys SurfaceFlinger --display-id` as `Display <token> (...)`. The token is
     * matched by the uniqueId on the same line, because the token itself is not derivable from the
     * public API on this build.
     */
    function numericDisplayId(entry) {
        try {
            var want = String(entry.vd.getDisplay().getUniqueId());
            var p = java.lang.Runtime.getRuntime().exec(
                ["sh", "-c", "dumpsys SurfaceFlinger --display-id 2>/dev/null"]);
            var reader = new java.io.BufferedReader(new java.io.InputStreamReader(p.getInputStream(), "UTF-8"));
            var line;
            while ((line = reader.readLine()) != null) {
                var text = String(line);
                if (text.indexOf(want) < 0) continue;
                // No regex: this Rhino build has RegExp disabled — a literal like `/Display (\d+)/`
                // throws `正则表达式不可用。` at load time, which takes the whole handler down and
                // shows up as "handler failed to load" with every op unavailable.
                var marker = "Display ";
                var at = text.indexOf(marker);
                if (at >= 0) {
                    var rest = text.substring(at + marker.length);
                    var digits = "";
                    for (var k = 0; k < rest.length; k++) {
                        var ch = rest.charAt(k);
                        if (ch >= "0" && ch <= "9") digits += ch;
                        else break;
                    }
                    if (digits.length > 0) {
                        reader.close();
                        p.waitFor();
                        return digits;
                    }
                }
            }
            reader.close();
            p.waitFor();
            return null;
        } catch (e) {
            log("numericDisplayId failed: " + describeError(e));
            return null;
        }
    }

    function frameViaScreencap(entry, opts, why) {
        var tmp = null;
        try {
            tmp = java.io.File.createTempFile("virtdisp-frame", ".png");
            // `screencap -d` wants the **numeric** display token, not `Display.getUniqueId()`.
            //
            // Measured: passing `getUniqueId()` (`"virtual:io.github...,0,polyquine-virtdisp,N"`) gives
            // `Invalid display ID: Out of range [0, 2^64)`, because the tool parses the argument as a
            // number. The value it does accept is the 19-digit token from
            // `dumpsys SurfaceFlinger --display-id`, which is not exposed through the Java `Display`
            // API on this build — so it is read from that command, matched by the display's uniqueId.
            var numericId = numericDisplayId(entry);
            if (numericId == null) {
                return JSON.stringify({ ok: true, png: null, why: why,
                    message: "could not resolve the numeric display id for screencap" });
            }
            var p = java.lang.Runtime.getRuntime().exec(
                ["screencap", "-d", numericId, "-p", tmp.getAbsolutePath()]);
            var code = p.waitFor();
            var reader = new java.io.BufferedReader(new java.io.InputStreamReader(p.getErrorStream(), "UTF-8"));
            var err = reader.readLine();
            reader.close();
            log("screencap -> exit " + code + " size=" + (tmp.isFile() ? tmp.length() : -1) +
                (err == null ? "" : " stderr=" + err));
            if (!tmp.isFile() || tmp.length() === 0) {
                return JSON.stringify({ ok: true, png: null, why: why,
                    message: "screencap produced nothing (exit " + code + (err == null ? "" : ": " + err) + ")" });
            }
            var bytes = new java.io.FileInputStream(tmp).getChannel();
            // Read the file, then scale once — `screencap` cannot resize.
            var bmp = Packages.android.graphics.BitmapFactory.decodeFile(tmp.getAbsolutePath());
            if (bmp == null) {
                return JSON.stringify({ ok: true, png: null, why: why, message: "screencap output did not decode" });
            }
            var maxW = opts.maxWidth == null ? 0 : Number(opts.maxWidth);
            if (maxW > 0 && bmp.getWidth() > maxW) {
                var h = Math.max(1, Math.round(bmp.getHeight() * (maxW / bmp.getWidth())));
                var scaled = Packages.android.graphics.Bitmap.createScaledBitmap(bmp, maxW, h, true);
                if (scaled !== bmp) bmp.recycle();
                bmp = scaled;
            }
            var baos = new java.io.ByteArrayOutputStream();
            bmp.compress(Packages.android.graphics.Bitmap.CompressFormat.PNG, 100, baos);
            var pngBytes = baos.toByteArray();
            var encoded = Packages.android.util.Base64.encodeToString(pngBytes,
                Packages.android.util.Base64.NO_WRAP);
            var w = bmp.getWidth();
            var h2 = bmp.getHeight();
            bmp.recycle();
            baos.close();
            return JSON.stringify({ ok: true, png: encoded, width: w, height: h2, via: "screencap", why: why });
        } catch (e) {
            return JSON.stringify({ ok: false, message: "screencap frame failed: " + describeError(e) });
        } finally {
            try { if (tmp != null) tmp.delete(); } catch (eDel) { }
        }
    }

    function frame(args) {
        var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
        var id = s(opts.id || opts.display || "");
        if (!id) return JSON.stringify({ ok: false, message: "frame needs an id" });
        if (byLogical[id] != null) id = byLogical[id];
        var entry = owned[id];
        if (entry == null) return JSON.stringify({ ok: false, message: "no such owned display: " + id });
        if (entry.reader == null) return JSON.stringify({ ok: false, message: "display has no reader" });

        var img = null;
        try {
            // `acquireLatestImage`, not `acquireNextImage`: a stale frame is worse than a skipped
            // one for a preview, and the reader only buffers 2.
            img = entry.reader.acquireLatestImage();
        } catch (eAcq) {
            return JSON.stringify({ ok: false, message: "acquire failed: " + describeError(eAcq) });
        }
        if (img == null) {
            // Diagnose why the reader is dry. `maxImages` is reported because a reader whose images
            // were never released stops producing after `maxImages` frames and keeps returning null
            // — which looks identical to "nothing drawn", and is the first thing worth ruling out.
            var why2 = "";
            try {
                why2 = " maxImages=" + entry.reader.getMaxImages() +
                    " width=" + entry.reader.getWidth() + " height=" + entry.reader.getHeight() +
                    " format=" + entry.reader.getImageFormat();
            } catch (eW) { why2 = " diag:" + describeError(eW); }
            log("frame: reader dry." + why2);
            // **Fall back to `screencap`.**
            //
            // The ImageReader can stay empty even when the display is visibly rendering: measured, a
            // display with a live app reported `surfaceValid=true` and `acquireLatestImage()` null on
            // every tick, while `screencap -d <uniqueId>` returned 47 KB of real content for the same
            // display at the same moment. So "no image" here does not mean "nothing drawn" — and
            // treating it that way is what made the preview permanently black.
            //
            // `screencap` costs ~500 ms (measured), which is why it is only the fallback and not the
            // primary path: the reader is nearly free when it works.
            return frameViaScreencap(entry, opts, "the ImageReader had no image");
        }

        try {
            var plane = img.getPlanes()[0];
            var buffer = plane.getBuffer();
            var pixelStride = Number(plane.getPixelStride());
            var rowStride = Number(plane.getRowStride());
            // Two different widths, and conflating them leaves a black band.
            //
            // `copyPixelsFromBuffer` reads rows at the bitmap's own stride, so the bitmap must be
            // built at `rowStride / pixelStride` — the **padded** width — or every row shears.
            // But only `img.getWidth()` columns are content; the rest of the row is the buffer's
            // end padding, which is never painted. Keeping the padded width in the PNG is what made
            // the preview show content with dark edges.
            //
            // Measured on a 720-wide display: rowStride 2880, pixelStride 4 -> padded 720, equal to
            // the real width, so no crop happens there; the crop is what makes a padded buffer safe.
            var rowW = Math.round(rowStride / pixelStride);
            var srcW = Number(img.getWidth());
            var srcH = Number(img.getHeight());

            var padded = Packages.android.graphics.Bitmap.createBitmap(rowW, srcH,
                Packages.android.graphics.Bitmap.Config.ARGB_8888);
            padded.copyPixelsFromBuffer(buffer);

            var bmp = padded;
            if (rowW !== srcW) {
                bmp = Packages.android.graphics.Bitmap.createBitmap(padded, 0, 0, srcW, srcH);
                if (bmp !== padded) padded.recycle();
            }

            var outW = srcW;
            var maxW = opts.maxWidth == null ? 0 : Number(opts.maxWidth);
            if (maxW > 0 && srcW > maxW) outW = maxW;
            if (outW !== srcW) {
                var outH = Math.max(1, Math.round(srcH * (outW / srcW)));
                var scaled = Packages.android.graphics.Bitmap.createScaledBitmap(bmp, outW, outH, true);
                if (scaled !== bmp) bmp.recycle();
                bmp = scaled;
            }

            var baos = new java.io.ByteArrayOutputStream();
            bmp.compress(Packages.android.graphics.Bitmap.CompressFormat.PNG, 100, baos);
            var bytes = baos.toByteArray();
            var encoded = Packages.android.util.Base64.encodeToString(bytes,
                Packages.android.util.Base64.NO_WRAP);
            var w = bmp.getWidth();
            var h = bmp.getHeight();
            bmp.recycle();
            baos.close();

            return JSON.stringify({ ok: true, png: encoded, width: w, height: h });
        } catch (eFrame) {
            return JSON.stringify({ ok: false, message: "frame failed: " + describeError(eFrame) });
        } finally {
            try { img.close(); } catch (eClose) { }
        }
    }

    /**
     * Start the overlay Service that shows [id] to the user.
     *
     * ## Why this op exists rather than a bare CLI command
     *
     * `am startservice` is a shell command, and the CLI has no shell: it speaks the bridge socket.
     * This process does have shell ability (it is uid 0), so the launch belongs here.
     *
     * ## Why `startservice` and not `start`
     *
     * `am start` would foreground the app and take the screen away from whatever the user is doing,
     * which defeats the purpose. `am startservice` leaves the resumed Activity untouched — measured
     * across the call. The overlay then appears on top with no transition.
     *
     * STICKY is deliberately not `--foreground`: the Service promotes itself from inside its own
     * script, because `am` cannot set a notification and Android wants one from the service itself.
     */
    /**
     * Ask the preview Service to create and show **its own** display.
     *
     * Shows `opts.id` when given — an existing display, by either id form — and creates one only when it is
     * absent. The id used to be accepted and then dropped here, so `preview <id>` always showed a fresh
     * 720x1280 look-alike; the CLI help promised otherwise.
     *
     * The old comment claimed the Service "cannot see the panel's displays at all" because they are
     * different processes. **That was wrong**: both use the same UserService tag, so there is one
     * privileged process, and `owned` now lives in `SingletonRegistry` so it survives the per-call Rhino
     * scope. The `owned: 0` measurement it cited was that scope reset, not a second process.
     *
     * A named display that does not exist is **refused**, not substituted: a window quietly showing
     * something else is worse than one that says what it could not find.
     */
    function preview(args) {
        var opts = typeof args === "string" ? JSON.parse(args) : (args || {});

        if (opts.stop) {
            return JSON.stringify(runPreviewService(null, null));
        }
        var cfg = {
            width: opts.width == null ? 720 : Number(opts.width),
            height: opts.height == null ? 1280 : Number(opts.height),
            dpi: opts.dpi == null ? 320 : Number(opts.dpi),
        };
        if (opts.package) cfg.package = s(opts.package);
        if (opts.activity) cfg.activity = s(opts.activity);

        // Sizing, as a fraction of the physical screen. Validated here rather than in the service so a caller
        // gets an error in the reply it is looking at, not one buried in logcat on the other side of an
        // `am startservice`.
        if (opts.scale != null) {
            var sc = Number(opts.scale);
            if (isNaN(sc) || sc <= 0 || sc > 1) {
                return JSON.stringify({ ok: false, message: "scale must be a fraction in (0,1], got '" + s(opts.scale) + "'" });
            }
            cfg.scale = sc;
        }
        if (opts.maxWidth != null) cfg.maxWidth = Number(opts.maxWidth);
        if (opts.maxHeight != null) cfg.maxHeight = Number(opts.maxHeight);

        if (opts.orientation != null) {
            var ori = s(opts.orientation).toLowerCase();
            if (ori !== "portrait" && ori !== "landscape") {
                return JSON.stringify({
                    ok: false,
                    message: "orientation must be portrait or landscape, got '" + s(opts.orientation) + "'",
                });
            }
            cfg.orientation = ori;
        }

        // The display to show. Resolved against the shared map so either spelling works, and **refused**
        // rather than substituted when it does not exist: a window quietly showing something else is worse
        // than one that says what it could not find.
        if (opts.id != null && s(opts.id).length > 0) {
            var want = s(opts.id);
            if (byLogical[want] != null) want = byLogical[want];
            if (owned[want] == null) {
                return JSON.stringify({ ok: false, message: "no such display: " + s(opts.id) });
            }
            cfg.display = want;
        }

        return JSON.stringify(runPreviewService(cfg, null));
    }

    /**
     * Launch (or stop) the preview Service.
     *
     * [cfg] null means stop. Otherwise the Service creates its own display from this config and shows
     * it — see [preview] for why the display cannot be one created here.
     */
    function runPreviewService(cfg, unused) {
        try {
            var pkg = ctx().getPackageName();
            var component = pkg + "/.ScriptedService";
            var argv = ["am", "startservice", "-n", component,
                        "--es", "extra_app_name", "virtdisp",
                        "--es", "extra_script", "service"];
            if (cfg != null) {
                argv.push("--ei", "preview_width", String(cfg.width));
                argv.push("--ei", "preview_height", String(cfg.height));
                argv.push("--ei", "preview_dpi", String(cfg.dpi));
                if (cfg.package) argv.push("--es", "preview_package", cfg.package);
                if (cfg.activity) argv.push("--es", "preview_activity", cfg.activity);
                if (cfg.scale != null) argv.push("--es", "preview_scale", String(cfg.scale));
                if (cfg.maxWidth > 0) argv.push("--ei", "preview_max_width", String(cfg.maxWidth));
                if (cfg.maxHeight > 0) argv.push("--ei", "preview_max_height", String(cfg.maxHeight));
                if (cfg.orientation) argv.push("--es", "preview_orientation", cfg.orientation);
                if (cfg.display) argv.push("--es", "preview_display", cfg.display);
            } else {
                argv.push("--es", "preview_stop", "1");
            }
            var p = java.lang.Runtime.getRuntime().exec(argv);
            try { p.getInputStream().close(); } catch (eIn) { }
            try { p.getErrorStream().close(); } catch (eErr) { }
            var code = p.waitFor();
            if (code !== 0) {
                return { ok: false, message: "am startservice exited " + code };
            }
            return { ok: true, path: "service", ownsDisplay: cfg != null,
                     note: cfg == null ? "stop requested" : "preview requested; the Service owns the display" };
        } catch (e) {
            return { ok: false, message: "preview failed: " + describeError(e) };
        }
    }

    function rotate(args) {
        var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
        var id = s(opts.id || opts.display || "");
        if (byLogical[id] != null) id = byLogical[id];
        var entry = owned[id];
        if (entry == null) return JSON.stringify({ error: "no such display: " + id });

        var raw = opts.rotation;
        if (raw == null) {
            return JSON.stringify({ error: "rotation is required (0-3 or portrait/landscape)" });
        }
        var text = s(raw).toLowerCase();
        var rotation;
        if (text === "portrait" || text === "0") rotation = 0;
        else if (text === "landscape" || text === "1") rotation = 1;
        else if (text === "reverse-portrait" || text === "reverse_portrait" || text === "2") rotation = 2;
        else if (text === "reverse-landscape" || text === "reverse_landscape" || text === "3") rotation = 3;
        else {
            var n = Number(text);
            if (isNaN(n) || n < 0 || n > 3) {
                return JSON.stringify({
                    error: "rotation must be 0-3 or portrait/landscape, got '" + s(raw) + "'",
                });
            }
            rotation = n;
        }

        var result = setDisplayRotation(entry.logicalId, rotation);
        if (!result.ok) {
            return JSON.stringify({ error: "rotation failed: " + (result.error || "refused") });
        }
        log("rotated " + id + " to " + rotation);
        emitSafe("display.rotated", JSON.stringify({ id: id, rotation: rotation }));

        // What the platform now says, not what was asked for.
        // Poll for the new rotation. `wm user-rotation` returns as soon as the command is
        // accepted; the display reports the new value a frame or two later. Reporting the
        // pre-change value as the answer made "rotate worked" indistinguishable from "rotate was
        // ignored", which is the one distinction this reply exists to carry.
        var actual = -1;
        // 8 s, not 3: measured under a loaded full-suite run, the platform can take longer than
        // 3 s to report the new rotation, and reporting the *old* value then makes a working rotate
        // look like a refused one. Cost of a longer window is zero when it succeeds early.
        // Re-issue inside the wait, not outside it: every ~500 ms ask again instead of only
        // looking again. Measured under a loaded full-suite run: the command exits 0 and the
        // display keeps its old rotation, reproducibly with both a 3 s and an 8 s window.
        // `wm user-rotation` addresses the display GROUP, and a display that was just created can
        // be addressed before that group has a rotation controller ready, so the command is
        // accepted and dropped.
        var attempt = 0;
        var r = waitFor(
            function () {
                if (attempt > 0 && attempt % 5 === 0) {
                    setDisplayRotation(entry.logicalId, rotation);
                }
                attempt++;
                var d = entry.vd.getDisplay();
                return Number(invokeIf(d, "getRotation", [], -1));
            },
            6000,
            { intervalMs: 100, stopWhen: function (seen) { return seen === rotation; } });
        actual = r.saw == null ? -1 : r.saw;

        // **Update the recorded size.** A rotation swaps the display's width and height, but `entry` keeps
        // what `create` was asked for — so `list` reported 720x1280 for a display that was really 1280x720.
        // Measured: `dumpsys window displays` said `cur=1280x720` while the panel still showed `720x1280`.
        //
        // That single stale value then poisons everything downstream: the preview sizes its window from it,
        // and `operate` maps touch coordinates with `mDispW/mDispH` — so every tap landed transposed.
        var newW = entry.width;
        var newH = entry.height;
        try {
            var d2 = entry.vd.getDisplay();
            // `getRealSize` follows the current rotation; `getWidth`-style accessors do not exist on Display.
            var point = new Packages.android.graphics.Point();
            d2.getRealSize(point);
            newW = Number(point.x);
            newH = Number(point.y);
        } catch (eSize) {
            // Fall back to a plain swap, which is what a 90-degree rotation does.
            if (actual === 1 || actual === 3) {
                newW = entry.height;
                newH = entry.width;
            }
            log("rotate: could not read real size (" + describeError(eSize) + "); inferred " + newW + "x" + newH);
        }
        if (newW > 0 && newH > 0) {
            entry.width = newW;
            entry.height = newH;
            log("rotate: size now " + newW + "x" + newH);
        }

        return JSON.stringify({
            ok: true, id: id, requested: rotation, rotation: actual,
            applied: actual === rotation,
            width: entry.width, height: entry.height,
        });
    }
    /**
     * One call that reports what a display currently shows.
     *
     * Both references converge on this shape and neither exposes the pieces separately:
     * dsh-Go's `observe` returns the foreground package, orientation, screenshot and tree together;
     * Mika has `topTaskId` / `topActivity` / `displayOfTask` as separate calls. The combined form is
     * better for the caller this exists for — an agent that just performed an action wants to know
     * "did it take" in one round trip, and four separate calls can straddle a transition and
     * disagree with each other.
     *
     * `top` is read from the running-task list rather than from the accessibility tree, because the
     * tree is exactly the thing that can be stale or empty.
     */
    function observe(args) {
        var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
        var id = s(opts.id || opts.display || "");
        if (byLogical[id] != null) id = byLogical[id];
        var entry = owned[id];
        if (entry == null) return JSON.stringify({ error: "no such display: " + id });

        var out = { ok: true, id: id, logicalId: String(entry.logicalId) };

        // Keep-awake, caller-driven. This display is its own display group with its own screen-off
        // timer, and injected input is not user activity — so it must be poked. The poke happens
        // here rather than on a background timer because a timer would have to hold an adapter
        // across scopes, and that breaks the adapter class cache (see startKeepAwake).
        var due = nextPokeAt[String(entry.logicalId)];
        if (due == null || new java.util.Date().getTime() >= due) {
            if (pokeDisplay(entry.logicalId)) {
                nextPokeAt[String(entry.logicalId)] = new java.util.Date().getTime() + 30000;
                out.poked = true;
            }
        }
        out.pokeDueMs = 30000;

        // Orientation and size come from the display itself.
        try {
            var d = entry.vd.getDisplay();
            out.rotation = Number(d.getClass().getMethod("getRotation", null).invoke(d, null));
            var dm2 = Packages.android.util.DisplayMetrics ? null : null;
            var metrics = new Packages.android.util.DisplayMetrics();
            d.getRealMetrics(metrics);
            out.width = Number(metrics.widthPixels);
            out.height = Number(metrics.heightPixels);
            out.portrait = out.height >= out.width;
        } catch (eD) { out.displayError = describeError(eD); }

        // Foreground package, from the task stack.
        try {
            var am = ctx().getSystemService(Packages.android.content.Context.ACTIVITY_SERVICE);
            var tasks = am.getRunningTasks(50);
            var want = entry.logicalId;
            for (var i = 0; i < tasks.size(); i++) {
                var t = tasks.get(i);
                // getRunningTasks is deprecated but is the only public API that exposes both the
                // display id and the top activity; the hidden ActivityTaskManager route needs an
                // @hide AIDL this project deliberately avoids.
                var info = t.getTopActivity ? t : t;
                var m = t.getClass().getMethod("getDisplayId", null);
                if (Number(m.invoke(t, null)) !== want) continue;
                out.topPackage = s(t.topActivity.getPackageName());
                out.topActivity = s(t.topActivity.getClassName());
                out.taskId = Number(t.id);
                break;
            }
        } catch (eT) {
            // Not fatal: a caller that only wants the tree should not be blocked by this.
            out.taskError = describeError(eT);
        }

        // The window count, so "one app" and "two apps" are distinguishable without a second call.
        try {
            // `tree` (not `treeOnce`) so the bounded retry applies: a display that was just
            // launched onto has no window for a moment, and `treeOnce` would report that moment as
            // "no window the automation can read" — the exact case `waitMs` exists for.
            // `tree` takes a **JSON string**, not an object — it parses `args` itself. Passing an
            // object reached `treeOnce` as `{}`, which reported "tree needs an id" for a display
            // that was right there.
            var tr = JSON.parse(tree(JSON.stringify({
                id: id, waitMs: opts.waitMs == null ? 0 : Number(opts.waitMs),
            })));
            if (tr.ok) {
                out.package = tr.package;
                out.windows = tr.windows;
                // The XML is included when asked for: `observe` is otherwise a summary, and the
                // hierarchy is large. A caller that wants both the orientation facts and the nodes
                // in one instant (which is the reason this operation exists) asks with `xml: true`.
                if (opts.xml === true) out.xml = tr.xml;
            } else {
                out.treeError = tr.error;
            }
        } catch (eTr) { out.treeError = describeError(eTr); }

        return JSON.stringify(out);
    }

    /**
     * The foreground package on a display, from the task stack.
     *
     * Deliberately not from the accessibility tree: the tree is the thing that can be empty while
     * an app is starting, so using it to answer "did the launch land" would report failure for a
     * launch that is merely early.
     */
    function foregroundPackage(logicalId) {
        try {
            var am = ctx().getSystemService(Packages.android.content.Context.ACTIVITY_SERVICE);
            var tasks = am.getRunningTasks(50);
            for (var i = 0; i < tasks.size(); i++) {
                var t = tasks.get(i);
                var m = t.getClass().getMethod("getDisplayId", null);
                if (Number(m.invoke(t, null)) !== logicalId) continue;
                return s(t.topActivity.getPackageName());
            }
        } catch (e) { /* caller decides */ }
        return null;
    }

    /**
     * Wait until [pkg] is the foreground package on [logicalId].
     *
     * Reports what it saw when it gave up, because "the launch was accepted but nothing appeared"
     * and "a different app is on top" are different problems and the caller can only act on the
     * difference.
     */
    function waitForForeground(logicalId, pkg, timeoutMs) {
        // One shared wait primitive (H5) rather than another hand-rolled loop: the loop this
        // replaces swallowed interrupts and blocked the scope lock for the whole timeout.
        var r = waitFor(
            function () { return foregroundPackage(logicalId); },
            timeoutMs,
            { intervalMs: 150, stopWhen: function (seen) { return seen === pkg; } });
        return { ok: r.ok, saw: r.ok ? r.saw : r.saw, waitedMs: r.waitedMs };
    }

    /**
     * Move a task between displays.
     *
     * `ActivityTaskManager.moveRootTaskToDisplay(taskId, displayId)` is the real operation; `am
     * display move-stack` is the shell spelling of the same thing and is used when the hidden
     * binder is not reachable. Both were tried because this device's `ActivityTaskManager.getService()`
     * is missing (measured earlier in this change, which is why `launch` falls back to `am`), so the
     * reflective route cannot be assumed.
     */
    function moveTask(taskId, displayId) {
        try {
            var ATM = java.lang.Class.forName("android.app.ActivityTaskManager");
            var svc = ATM.getMethod("getService", null).invoke(null, null);
            svc.getClass().getMethod("moveRootTaskToDisplay",
                java.lang.Integer.TYPE, java.lang.Integer.TYPE)
                .invoke(svc, java.lang.Integer.valueOf(taskId), java.lang.Integer.valueOf(displayId));
            return { ok: true, via: "activity-task-manager" };
        } catch (eReflect) {
            log("moveRootTaskToDisplay unavailable (" + describeError(eReflect) + "), trying am");
        }
        try {
            var p = java.lang.Runtime.getRuntime().exec(
                ["am", "display", "move-stack", s(taskId), s(displayId)]);
            try { p.getInputStream().close(); } catch (eIn) {}
            try { p.getErrorStream().close(); } catch (eErr) {}
            var code = p.waitFor();
            return { ok: code === 0, via: "am-display-move-stack", exit: code };
        } catch (e) {
            return { ok: false, error: describeError(e) };
        }
    }

    /**
     * Move one task between displays.
     *
     * **This is the primitive; `finish` is a thin convenience on top.** Exposing it separately
     * matters because moving a task and releasing a display are different acts: a caller
     * rearranging apps across displays it owns should not have to give a display up to do it.
     *
     * It **polls until the task reports the new display** before replying, and that poll is
     * load-bearing: measured, `move` followed immediately by `destroy` keeps the app alive, and
     * without the poll the destroy would arrive while the task was still moving and
     * `FLAG_DESTROY_CONTENT_ON_REMOVAL` would take it. That is why `finish` does not need a settle
     * loop of its own.
     */
    function move(args) {
        var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
        if (opts.taskId == null) return JSON.stringify({ error: "taskId is required" });
        if (opts.to == null) return JSON.stringify({ error: "to is required (target display id)" });
        var taskId = Number(opts.taskId);
        var to = Number(opts.to);
        if (isNaN(taskId) || taskId <= 0) {
            return JSON.stringify({ error: "taskId must be a positive number, got '" + s(opts.taskId) + "'" });
        }
        if (isNaN(to)) return JSON.stringify({ error: "to must be a display id, got '" + s(opts.to) + "'" });

        var r = moveTask(taskId, to);
        if (!r.ok) {
            return JSON.stringify({ error: "move failed: " + (r.error || ("exit " + r.exit)), via: r.via });
        }

        // Report where the task actually ended up rather than echoing the request: "accepted but
        // did not take" is the failure this reply exists to distinguish, and the wait is what makes
        // a following `destroy` safe.
        var actual = waitForTaskDisplay(taskId, to, 3000);
        return JSON.stringify({
            ok: true, taskId: taskId, to: to, via: r.via,
            displayId: actual, applied: actual === to,
        });
    }

    /** Poll until [taskId] reports [displayId], or the deadline passes. Returns what it saw. */
    function waitForTaskDisplay(taskId, displayId, timeoutMs) {
        var r = waitFor(
            function () {
                var am = ctx().getSystemService(Packages.android.content.Context.ACTIVITY_SERVICE);
                var list = am.getRunningTasks(50);
                for (var i = 0; i < list.size(); i++) {
                    var t = list.get(i);
                    if (Number(t.id) !== taskId) return null;
                    // `invokeIf` (H4) replaces the hand-written getMethod chain here.
                    var d = invokeIf(t, "getDisplayId", [], -1);
                    return d === -1 ? null : Number(d);
                }
                return null;
            },
            timeoutMs,
            { intervalMs: 150, stopWhen: function (seen) { return seen === displayId; } });
        return r.ok ? r.saw : (r.saw == null ? -1 : r.saw);
    }
    /**
     * Release a display, moving the named packages off it first.
     *
     * **This is a convenience, not a load-bearing operation.** Measured: `move` plus `destroy`
     * issued immediately afterwards keeps the app alive, because `move` already polls until the
     * task reports its new display before replying. So the window that this operation was
     * originally written to close (a `destroy` arriving while the task was still moving) is closed
     * by `move` itself.
     *
     * What remains is worth keeping for one reason: releasing a display destroys **everything** on
     * it (`FLAG_DESTROY_CONTENT_ON_REMOVAL`), so "release this display but keep these packages"
     * is a real intent that is awkward and easy to get wrong when spelled as a loop over `tasks`.
     * It refuses when a package it was told to keep is not on the display, which a hand-written
     * loop would silently ignore — and then destroy the app the caller meant to keep.
     */
    function finish(args) {
        var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
        var id = s(opts.id || opts.display || "");
        if (byLogical[id] != null) id = byLogical[id];
        var entry = owned[id];
        if (entry == null) return JSON.stringify({ error: "no such display: " + id });

        var keep = [];
        if (opts.keep != null) {
            if (typeof opts.keep === "string") keep.push(s(opts.keep));
            else for (var k = 0; k < opts.keep.length; k++) keep.push(s(opts.keep[k]));
        }
        var to = opts.to == null ? 0 : Number(opts.to);

        var moved = [];
        var failed = [];
        // Find the tasks for the kept packages on this display, and move each one.
        try {
            var am = ctx().getSystemService(Packages.android.content.Context.ACTIVITY_SERVICE);
            var tasks = am.getRunningTasks(50);
            for (var i = 0; i < tasks.size(); i++) {
                var t = tasks.get(i);
                var dm2 = t.getClass().getMethod("getDisplayId", null);
                if (Number(dm2.invoke(t, null)) !== entry.logicalId) continue;
                var pkg = s(t.topActivity.getPackageName());
                if (keep.indexOf(pkg) < 0) continue;
                var taskId = Number(t.id);
                var r = moveTask(taskId, to);
                if (r.ok) moved.push({ package: pkg, taskId: taskId, via: r.via });
                else failed.push({ package: pkg, taskId: taskId, error: r.error || ("exit " + r.exit) });
            }
        } catch (eTasks) {
            return JSON.stringify({ error: "cannot enumerate tasks: " + describeError(eTasks) });
        }

        // A package that was asked for but never found is reported, not ignored: silently not
        // moving it and then releasing the display would destroy the very app the caller kept.
        var found = {};
        for (var m = 0; m < moved.length; m++) found[moved[m].package] = true;
        for (var fl = 0; fl < failed.length; fl++) found[failed[fl].package] = true;
        var missing = [];
        for (var mi = 0; mi < keep.length; mi++) {
            if (!found[keep[mi]]) missing.push(keep[mi]);
        }
        if (missing.length || failed.length) {
            // Refuse rather than release: releasing now would destroy the apps that were meant to
            // survive, and the caller could not tell from the reply that it happened.
            return JSON.stringify({
                error: "not releasing: cannot move " +
                    (missing.length ? "missing " + missing.join(", ") : "") +
                    (missing.length && failed.length ? "; " : "") +
                    (failed.length ? "failed " + failed.map(function (f) { return f.package; }).join(", ") : ""),
                moved: moved, failed: failed, missing: missing,
            });
        }

        var destroyed = JSON.parse(destroy(JSON.stringify({ id: id })));
        return JSON.stringify({
            ok: true, id: id, moved: moved, to: to,
            destroyed: destroyed,
        });
    }

    /**
     * Every running task, with the display it lives on.
     *
     * This is the read that `getRunningTasks` from an **app** uid cannot do: since Android 5 it
     * returns only the caller's own tasks, so an app-side check reports "not found" for a task that
     * is running perfectly well. Measured — that is what made a `finish` look like it destroyed the
     * app it was asked to keep, when `pidof` showed the app still alive.
     *
     * Mika has the same capability split across `displayOfTask` / `topTaskId` / `packageOfTask`;
     * one list is cheaper to reason about than three lookups.
     */
    function tasks(args) {
        var out = [];
        try {
            var am = ctx().getSystemService(Packages.android.content.Context.ACTIVITY_SERVICE);
            var list = am.getRunningTasks(50);
            for (var i = 0; i < list.size(); i++) {
                var t = list.get(i);
                var entryOut = {};
                try { entryOut.taskId = Number(t.id); } catch (eId) {}
                try {
                    entryOut.displayId = Number(
                        t.getClass().getMethod("getDisplayId", null).invoke(t, null));
                } catch (eD) {}
                try {
                    entryOut.package = s(t.topActivity.getPackageName());
                    entryOut.activity = s(t.topActivity.getClassName());
                } catch (eA) {}
                out.push(entryOut);
            }
            return JSON.stringify({ ok: true, tasks: out });
        } catch (e) {
            return JSON.stringify({ error: "cannot list tasks: " + describeError(e) });
        }
    }

    function main(h, argsJson) {
        // Before anything else: give Rhino a class loader that can turn adapter bytecode into dex.
        // Without it every `JavaAdapter` in this process fails, and the first thing that needs one
        // is keep-awake. See installAdapterSupport.
        installAdapterSupport();
        // Before anything touches a display: point `owned`/`byLogical` at the process-wide maps, so this
        // scope sees what every earlier op call created.
        bindProcessMaps();
        host.expose("move", move);
        host.expose("finish", finish);
        host.expose("tasks", tasks);
        host.expose("observe", observe);
        host.expose("rotate", rotate);
        host.expose("create", create);
        host.expose("destroy", destroy);
        host.expose("list", list);
        host.expose("launch", launch);
        host.expose("tree", tree);
    host.expose("frame", frame);
    host.expose("preview", preview);
    host.expose("inject", inject);
    host.expose("probe", probe);

    /**
     * Probe why the frame reader stays dry, and try to fix it — one display, one answer.
     *
     * `frame` reads the `ImageReader` whose Surface was handed to `createVirtualDisplay`, and on this
     * device that reader never receives a frame even though the display is visibly rendering
     * (`screencap` shows content, `task` count is 7, `surfaceValid` is true). Two explanations remain,
     * and they need different fixes:
     *
     *   A. the ROM ignores the Surface passed to `createVirtualDisplay`, so nothing is ever written
     *      to it — no code change can fix that, only a different capture method can;
     *   B. the Surface was accepted but the display needs it re-attached after its windows appear
     *      (`setSurface(null)` then `setSurface(reader.getSurface())`) — a one-line fix.
     *
     * This op distinguishes them by trying the re-attach and reporting whether an image appears.
     */
    function probe(args) {
        var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
        var id = s(opts.id || "");
        if (!id) return JSON.stringify({ error: "probe needs an id" });
        if (byLogical[id] != null) id = byLogical[id];
        var entry = owned[id];
        if (entry == null) return JSON.stringify({ error: "no such owned display: " + id });
        var logical = Number(entry.vd.getDisplay().getDisplayId());
        var out = { id: id, logicalId: logical };

        // Before: is the reader dry right now?
        out.before = readerHasImage(entry);

        // B: re-attach the surface.
        try {
            entry.vd.setSurface(null);
            try { java.lang.Thread.sleep(120); } catch (eS1) { }
            entry.vd.setSurface(entry.reader.getSurface());
            out.reattached = true;
            log("probe: surface re-attached for " + id);
        } catch (eRe) {
            out.reattached = false;
            out.reattachError = describeError(eRe);
        }

        try { java.lang.Thread.sleep(600); } catch (eS2) { }
        out.after = readerHasImage(entry);

        // Also report what the display itself claims, so a mismatch is visible.
        try {
            var d = entry.vd.getDisplay();
            out.displayState = d.getState();
            out.displayValid = d.isValid();
        } catch (eD) { }

        // And the numeric token, which `screencap` needs.
        out.numericId = numericDisplayId(entry);

        log("probe -> " + JSON.stringify(out));
        return JSON.stringify(out);
    }

    /** True when the reader yields an image (consumed immediately), false when dry, null on error. */
    function readerHasImage(entry) {
        var img = null;
        try {
            img = entry.reader.acquireLatestImage();
            return img != null;
        } catch (e) {
            return null;
        } finally {
            if (img != null) { try { img.close(); } catch (eC) { } }
        }
    }

    /**
     * Inject one touch gesture into a display this capability owns.
     *
     * ## Why not `input -d`
     *
     * `input` is a shell process per gesture: ~100 ms of fork/exec and an `app_process` start. A drag
     * is dozens of events, so the overlay would lag behind the finger by a visible amount. `input` is
     * also a *command*, not a stream — it cannot express "move by this delta since the last event".
     *
     * ## How it works
     *
     * `InputManager.injectInputEvent` needs `INJECT_EVENTS` (signature-only, so an app cannot declare
     * it). This code runs inside the Shizuku UserService, which is `uid=0` in `u:r:su:s0` — measured,
     * the same identity `rish` has, and injection succeeds from there.
     *
     * The event must carry `displayId` or it goes to the default display; `MotionEvent.obtain` has no
     * display argument, so the field is set through `setDisplayId` via reflection on newer builds and
     * through the older `setDisplayId(int)` when present.
     */
    function inject(args) {
        var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
        var id = s(opts.id || "");
        if (!id) return JSON.stringify({ error: "inject needs an id" });
        if (byLogical[id] != null) id = byLogical[id];
        var entry = owned[id];
        if (entry == null) return JSON.stringify({ error: "no such owned display: " + id });
        var logical = Number(entry.vd.getDisplay().getDisplayId());

        var action = s(opts.action || "tap");
        try {
            var now = android.os.SystemClock.uptimeMillis();
            if (action === "tap") {
                var tx = Number(opts.x);
                var ty = Number(opts.y);
                if (!sendMotion(logical, 0, tx, ty, now)) {
                    return JSON.stringify({ ok: false, message: "inject rejected (down)" });
                }
                sendMotion(logical, 1, tx, ty, now + 40);
                return JSON.stringify({ ok: true, injected: "tap", display: logical });
            }
            if (action === "swipe") {
                var x1 = Number(opts.x1), y1 = Number(opts.y1);
                var x2 = Number(opts.x2), y2 = Number(opts.y2);
                var steps = opts.steps == null ? 12 : Number(opts.steps);
                var durationMs = opts.durationMs == null ? 300 : Number(opts.durationMs);
                if (!sendMotion(logical, 0, x1, y1, now)) {
                    return JSON.stringify({ ok: false, message: "inject rejected (down)" });
                }
                for (var i = 1; i <= steps; i++) {
                    var f = i / steps;
                    sendMotion(logical, 2, x1 + (x2 - x1) * f, y1 + (y2 - y1) * f,
                        now + Math.round(durationMs * f));
                }
                sendMotion(logical, 1, x2, y2, now + durationMs);
                return JSON.stringify({ ok: true, injected: "swipe", display: logical, steps: steps });
            }
            if (action === "key") {
                return JSON.stringify({ ok: false, message: "key injection is not implemented" });
            }
            return JSON.stringify({ ok: false, message: "unknown action: " + action });
        } catch (e) {
            return JSON.stringify({ ok: false, message: "inject failed: " + describeError(e) });
        }
    }

    /** One MotionEvent into [logical], or false when the platform refuses it. */
    function sendMotion(logical, action, x, y, when) {
        var MotionEvent = Packages.android.view.MotionEvent;
        var ev = MotionEvent.obtain(when, when, action, Number(x), Number(y), 0);
        try {
            // Without this the event is delivered to the **default** display: measured, the gesture
            // opened the app under the overlay on the physical screen instead of reaching the virtual
            // one, while reporting success.
            var setter = null;
            var ms = ev.getClass().getMethods();
            for (var i = 0; i < ms.length; i++) {
                if (String(ms[i].getName()) === "setDisplayId" &&
                    ms[i].getParameterTypes().length === 1) {
                    setter = ms[i];
                    break;
                }
            }
            // Rhino's `Number` is a double; the method takes an `int`, and reflection does not
            // coerce. `java.lang.Integer.valueOf` produces the boxed int the signature wants.
            if (setter != null) setter.invoke(ev, java.lang.Integer.valueOf(Number(logical)));
            var IM = java.lang.Class.forName("android.hardware.input.InputManager");
            var im = IM.getMethod("getInstance", null).invoke(null, null);
            var r = im.injectInputEvent(ev, 0 /* INJECT_INPUT_EVENT_MODE_ASYNC */);
            return r === true || String(r) === "true";
        } finally {
            try { ev.recycle(); } catch (eR) { }
        }
    }

        // **Does not sweep `owned`.** Those displays now belong to the process, and another context may still
        // be showing one: the panel closing must not blank a preview window the user opened, and a preview
        // stopping must not destroy a display the panel is listing.
        //
        // Release is by creator — `destroy` releases a display, and the preview's stop path releases the one
        // it created. What this hook still owns is the automation connection: it is device-wide exclusive and
        // leaving it held would block every later process from reading a tree.
        host.on("onDestroy", function () {
            try { closeAutomation(); } catch (e) {}
        });

        log("ready (uid=" + Packages.android.os.Process.myUid() + ")");
    }

    // The file is evaluated, then `main` is called by the host. Export what `main` needs.
    return { main: main };
})();

function main(hostObj, argsJson) { virtdisp.main(hostObj, argsJson); }