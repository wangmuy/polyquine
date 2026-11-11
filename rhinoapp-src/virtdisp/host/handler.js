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

    /** Virtual displays this instance owns: uniqueId -> {reader, vd, width, height, logicalId}. */
    var owned = {};

    /** logical id -> uniqueId, so a caller can pass either form back. */
    var byLogical = {};

    /** The connected UiAutomation, or null. Kept for the process's life; it is expensive. */
    var automation_ = null;

    /** Why the last automation attempt failed, so a read can name the cause. */
    var automationError_ = null;

    function s(v) { return String(v); }

    function log(msg) { try { host.log("[virtdisp] " + s(msg)); } catch (e) {} }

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
            var FLAG_OWN_DISPLAY_GROUP = 0x800;
            var FLAG_ALWAYS_UNLOCKED = 0x1000;
            var FLAG_TOUCH_FEEDBACK_DISABLED = 0x2000;
            var FLAG_OWN_FOCUS = 0x4000;
            var FLAG_STEAL_TOP_FOCUS_DISABLED = 0x10000;

            var base = FLAG_PUBLIC | FLAG_OWN_CONTENT_ONLY | FLAG_SUPPORTS_TOUCH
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
                trusted = trusted | FLAG_OWN_FOCUS | FLAG_STEAL_TOP_FOCUS_DISABLED;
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

            // Keep the display's IME off the user's main screen. Mika measures IME_POLICY_LOCAL (0)
            // as correct on API 34: focusing a field on the virtual display puts the IME **there**
            // and leaves main-screen focus alone, so HIDE (2, what dsh-Go uses) is unnecessary and
            // would only make the virtual display's fields untypable.
            setImePolicy(logical, 0);



            log("created '" + name + "' logical=" + logical + " unique=" + unique);
            emitSafe("display.created", JSON.stringify({
                id: unique, logicalId: String(logical), width: w, height: h,
            }));

            return JSON.stringify({ id: unique, logicalId: String(logical), width: w, height: h });
        } catch (e) {
            log("create failed: " + s(e));
            return JSON.stringify({ error: s(e) });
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
     * Keep-awake: **not implemented here, and the reason is structural.**
     *
     * A display created with FLAG_OWN_DISPLAY_GROUP is its own display group with its own
     * screen-off timer, and injected input does not count as user activity. Mika keeps its
     * displays awake by calling `IPowerManager.userActivity(displayId, ...)` on a timer. The
     * reflective call is fine — it is the *recurring driver* that cannot be built:
     *
     *   `Timer.schedule` needs a `TimerTask`, `TimerTask` is abstract, and producing a subclass
     *   requires `JavaAdapter`. Both `JavaAdapter(java.util.TimerTask, ...)` and
     *   `JavaAdapter(java.lang.Runnable, ...)` fail in this process with
     *   `UnsupportedOperationException: can't load this type of class file`, and the throw
     *   propagates out of `create` — measured twice, each time killing the whole call.
     *
     * The reason is that this file runs inside Shizuku's UserService process, which starts through
     * `app_process` and therefore **never runs `App.onCreate`** — so `DexGeneratedClassLoader`,
     * the `SecurityController` that turns Rhino's generated JVM bytecode into dex, is not
     * installed. JavaAdapter needs it. (The same limit already shaped the tree reader: it uses the
     * platform `UiAutomationConnection` instead of a dynamic `InvocationHandler`.)
     *
     * Consequence, and it is a real one: **a display created here sleeps with the system.** Taps
     * and captures work while it is awake and silently stop once it sleeps. dsh-Go does not have
     * this problem for a different reason — its privileged side is Kotlin inside the same
     * UserService, so it can allocate a `TimerTask` as ordinary bytecode.
     *
     * Recorded in design.md D7.8 rather than papered over. The workaround available to a caller is
     * to keep the device's screen on.
     */
    var keepAwakeTimers = {};

    function stopKeepAwake(displayId) {
        var entry = keepAwakeTimers[String(displayId)];
        if (entry == null) return;
        try { entry.cancel(); } catch (e) {}
        delete keepAwakeTimers[String(displayId)];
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

            if (mode == null && launchViaTaskManager(logical, intent)) {
                via = "activity-task-manager";
            } else if (launchViaAm(logical, pkg, opts.activity ? s(opts.activity) : null, mode)) {
                via = "am-start-display";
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
            return JSON.stringify({
                ok: true, id: id, package: pkg,
                logicalId: String(logical), via: via,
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
    // `java.lang.reflect.Array.newInstance(Class, n)` and element assignment. The handler is a
    // `JavaAdapter` on `InvocationHandler`, whose `invoke(proxy, method, args)` is the whole proxy.

    /** Currently open display automation, if any. */
    var treeAutomation_ = null;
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
     * class generated at runtime, which on ART means Rhino's `JavaAdapter` path — and
     * `new JavaAdapter(java.lang.reflect.InvocationHandler, ...)` **produces nothing here**: the
     * engine stops between the log line before it and the one after, with no exception reaching the
     * caller (measured twice).
     *
     * The platform's own `android.app.UiAutomationConnection` is a real class that implements the
     * interface, so the private constructor accepts it and no proxy is needed. Its `connect()`
     * performs the registration the proxy would have done by hand.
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
        var deadline = new java.util.Date().getTime() + Math.max(0, waitMs);
        var last = null;
        var attempt = 0;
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
            try { java.lang.Thread.sleep(500); } catch (eSleep) {}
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

        log("tree: opening automation for display " + logical);
        var automation = openAutomation(c, display, s(opts.package || ""));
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
            sb.append("<hierarchy rotation=\"0\">\n");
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
        } finally {
            closeAutomation();
        }
    }

    /** The window's rotation, or 0 when the platform will not say. */
    function rotationOf(window) {
        try {
            return Number(window.getClass().getMethod("getRotation", null).invoke(window, null));
        } catch (e) {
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

    function main(h, argsJson) {
        host.expose("create", create);
        host.expose("destroy", destroy);
        host.expose("list", list);
        host.expose("launch", launch);
        host.expose("tree", tree);

        // Release everything when the host tears the instance down. Without this a display outlives
        // the process only until the platform notices, and a restart sees a leaked one.
        host.on("onDestroy", function () {
            for (var id in owned) {
                try { owned[id].vd.release(); } catch (e) {}
                try { owned[id].reader.close(); } catch (e) {}
            }
            owned = {};
            byLogical = {};
            // The automation connection is device-wide exclusive; leaving it held would block every
            // later process from reading a tree.
            try { closeAutomation(); } catch (e) {}
        });

        log("ready (uid=" + Packages.android.os.Process.myUid() + ")");
    }

    // The file is evaluated, then `main` is called by the host. Export what `main` needs.
    return { main: main };
})();

function main(hostObj, argsJson) { virtdisp.main(hostObj, argsJson); }
