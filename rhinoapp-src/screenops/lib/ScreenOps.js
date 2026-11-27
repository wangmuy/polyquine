// lib/ScreenOps.js
// Operate on a chosen Android display: read the view hierarchy, capture a frame, tap, swipe,
// type, send keys, inject gestures.
//
// ## Two paths, and why they are not equivalent
//
// Measured on this device (vivo V2329A, API 36), the shell commands reach **any** display while
// an accessibility service reaches **only the physical one**:
//
//     input     [<source>] [-d DISPLAY_ID] <command>     -> any display
//     screencap [-ahp] [-d display-id] [FILENAME]        -> any display
//     uiautomator dump [--verbose][file][--compressed]   -> physical only, NO -d
//
// So "privileged" here means `rish`, which this app gets from the `shizuku` app. When that is
// unavailable the caller gets the accessibility path, which is narrower, and the result says
// which path served it — a caller must be able to tell rather than guess.
//
// ## The tree gap
//
// `uiautomator dump` has no `-d`, so the hierarchy of a virtual display cannot be read from the
// shell at all. The privileged process that owns the virtual display has `UiAutomation`, which
// can. So `tree` may delegate there — but only when that process is already reachable. The probe
// is side-effect free on purpose: reading the physical screen's tree must never spawn a
// privileged process as a side effect.
//
// ## Why every operation takes an explicit display id
//
// There is no default. Acting on the wrong screen is worse than failing, so an unknown id is an
// error rather than a fallback to display 0.

var ScreenOps = (function () {

    var TAG = "ScreenOps";

    /** Where the shell puts a tree dump. Chosen because an app uid can write /sdcard. */
    var TREE_FILE = "/sdcard/.polyquine-tree.xml";

    /** Marker wrapping the exit status when a command runs through `rish`. */
    var EXIT_MARK = "__SCREENOPS_EXIT__";

    function s(v) { return String(v); }

    function log(msg) {
        Packages.android.util.Log.i(TAG, s(msg));
    }

    // ------------------------------------------------------------------ shell plumbing

    /**
     * Run one shell command with the privileged path, or report why it could not run.
     *
     * Returns `{ ok, exit, out, err, message }`. `ok` means the command ran and exited 0; a
     * non-zero exit is `ok:false` with the output preserved, because callers need to distinguish
     * "the platform refused" from "the command was malformed".
     *
     * The `rish` shape is `rish -c '<command>'`; stdout and stderr come back separately so a
     * caller can tell a warning from a result.
     */
    function sh(command) {
        if (typeof ShizukuHelper === "undefined" || !ShizukuHelper) {
            return { ok: false, message: "ShizukuHelper is unavailable (shizuku app not loaded)" };
        }
        // Prefer the binder path: it needs no broadcast delivery, so it survives the Shizuku
        // manager being frozen — the failure mode that makes `rish` time out.
        var r = ShizukuHelper.execViaBinder(command, "/");
        if (!r || !r.ok) {
            return {
                ok: false,
                message: (r && r.message) ? s(r.message) : "shizuku binder unavailable",
            };
        }
        return {
            ok: Number(r.exit) === 0,
            exit: Number(r.exit),
            out: r.stdout == null ? "" : s(r.stdout),
            err: r.stderr == null ? "" : s(r.stderr),
        };
    }

    /**
     * The accessibility service, if the user has enabled it, else null.
     *
     * This is the **fallback** path: it needs no Shizuku, only the user turning the service on in
     * Settings. It reaches the physical display only -- `AccessibilityService` cannot select a
     * display for window content -- so a request for a virtual display must fail rather than be
     * quietly redirected to the user screen.
     */
    /**
     * The running accessibility service, or null.
     *
     * **Reached through `HostRefs`, not by package name.** This looked for
     * `Packages.io.github.wangmuy.polyquine.ScreenOpsAccessibilityService` — a class that does not exist. The
     * implementation is `PolyquineAccessibilityService`, so the lookup threw, `a11y()` returned null, and every
     * app-side `tree` fell through to "no path can read this display" while the CLI's own `tree` succeeded through
     * the very same service. Measured: `{"app":"screenops","method":"tree"}` answered
     * `{"ok":false,"path":"none","message":"no path can read this display…"}` on a device where
     * `screenops tree --display 0` returned a full hierarchy.
     *
     * `HostRefs` is the project's own rule (`AGENTS.md`: the app id lives in `build.gradle` only), so a rename
     * cannot break this again.
     */
    /**
     * The running accessibility service, or null.
     *
     * **Reached through `Packages`, not `HostRefs`.**
     *
     * `HostRefs` is injected into provider scopes, but Rhino cannot call a method on the injected object:
     * measured, `hostRefs.runningAccessibilityService()` threw
     * `InternalError: io.github.wangmuy.polyquine.HostRefs 类型的 JavaScript 值无效`. So the provider saw the
     * service as absent while the CLI — which talks to the router directly — read a full hierarchy through the
     * very same service.
     *
     * Naming the class here does hardcode the package, which `HostRefs` exists to avoid. The alternative is
     * that this reader does not work at all; the class name is pinned by `ScreenControlCliTest` so a rename fails
     * the build rather than silently disabling the app-side reader.
     */
    function a11y() {
        try {
            var cls = Packages.io.github.wangmuy.polyquine.PolyquineAccessibilityService;
            var v = cls.isEnabled() ? cls.instance : null;
            if (!mLoggedA11y) {
                mLoggedA11y = true;
                Packages.android.util.Log.i("screenops", "a11y -> " + (v == null ? "not enabled" : "instance"));
            }
            return v;
        } catch (e) {
            if (!mLoggedA11y) {
                mLoggedA11y = true;
                Packages.android.util.Log.w("screenops", "a11y lookup failed: " + e);
            }
            return null;
        }
    }

    /** One-shot guard, so the probe above does not fill logcat on every call. */
    var mLoggedA11y = false;

    /**
     * Whether `id` is the physical display — the only one the accessibility path can reach.
     *
     * Deliberately re-checks rather than trusting a cached id: the user can rotate, cast, or attach
     * a screen, and `screencap -h`'s default follows that. A stale answer here would let a virtual
     * display request be answered from the user's own screen.
     */
    function isPhysical(id) {
        var phys = physicalDisplayId();
        return phys != null && s(id) === s(phys);
    }

    /**
     * Refuse a non-physical display on the fallback path, naming what is missing.
     *
     * The alternative — quietly acting on the physical display — is the one failure mode that is
     * worse than doing nothing, because it looks like success while touching the user's screen.
     */
    function fallbackRefusal(id) {
        return {
            ok: false,
            display: id,
            path: "accessibility",
            message: "display " + id + " requires the privileged path: the accessibility fallback " +
                "reaches only the physical display (" + physicalDisplayId() + ")",
        };
    }
    /** Whether the accessibility service is enabled and holding an instance. */
    function accessibilityAvailable() {
        return a11y() != null;
    }

    /** Which path would serve an operation right now, for diagnostics. */
    function paths() {
        return {
            privileged: privilegedAvailable(),
            accessibility: a11y() != null,
        };
    }
    /** Whether the privileged path can run commands right now. */
    function privilegedAvailable() {
        var probe = sh("true");
        return probe.ok === true;
    }

    // ------------------------------------------------------------------ displays

    /**
     * The displays this device reports, in decimal.
     *
     * Parsed from `screencap -h`, whose usage line names the default display id, and from
     * `dumpsys SurfaceFlinger --display-id`. Both are text; the decimal form is what every other
     * operation accepts, so hex/decimal confusion is not left to the caller.
     */
    /**
     * The displays this device reports.
     *
     * **Two id spaces, and they are not interchangeable.** Measured on this device:
     *
     *     dumpsys SurfaceFlinger --display-id   ->  Display 4630946650788219011
     *     screencap -d <that>                   ->  works
     *     input     -d <that>                   ->  IllegalArgumentException: Invalid display ID
     *     input     -d 0                        ->  works
     *     dumpsys display                       ->  DisplayInfo{..., displayId 0,
     *                                               uniqueId "local:4630946650788219011"}
     *
     * So `screencap` wants the **unique id** (a 19-digit display token) while `input` wants the
     * **logical display id** (a small index). Each entry therefore carries both, and each
     * operation picks the one its command accepts. Reporting only one of them would make half the
     * operations fail with an opaque platform error.
     */
    function displays() {
        var out = [];
        var seen = {};
        var d = sh("dumpsys SurfaceFlinger --display-id");
        if (d.ok) {
            var re = /Display\s+(\d+)/g;
            var m;
            // Display ids are 19 digits on this platform (a display token, not an index), which is
            // past `Number.MAX_SAFE_INTEGER`. Parsing one as a number silently rounds the last
            // digits: measured, 4630946650788219011 became 4630946650788219000, and `screencap`
            // then refused it as "not valid". So ids stay strings everywhere.
            while ((m = re.exec(d.out)) !== null) {
                var id = String(m[1]);
                if (!seen[id]) { seen[id] = true; out.push({ id: id, physical: true }); }
            }
        }
        // Pair each unique id with its logical id. `dumpsys display` is the only place that
        // states both: `DisplayInfo{"name", displayId <logical>, ..., uniqueId "local:<token>"}`.
        // Without this pairing the caller has a token that `screencap` accepts and `input` rejects.
        var logical = {};
        var dd = sh("dumpsys display");
        if (dd.ok) {
            // `mViewports` states both ids on ONE line, which is far more reliable than
            // crossing a multi-line `DisplayInfo{...}` record:
            //
            //   DisplayViewport{type=INTERNAL, valid=true, isActive=true, displayId=0,
            //                   uniqueId='local:4630946650788219011', ...}
            //
            // Note `displayId=` here versus `displayId 0` inside DisplayInfo{}. Both appear in
            // the same dump, and matching the wrong form silently yields zero pairs — which then
            // surfaces as "cannot map display ... to an input display id", not as a parse error.
            var pairRe = /displayId=(\d+),\s*uniqueId='/g;
            var pm;
            while ((pm = pairRe.exec(dd.out)) !== null) {
                var at = pm.index + pm[0].length;
                var idm = /^(?:local:)?(\d+)/.exec(dd.out.substring(at, at + 40));
                if (idm) logical[String(idm[1])] = String(pm[1]);
            }
        }
        for (var k = 0; k < out.length; k++) {
            out[k].logicalId = logical[out[k].id] != null ? logical[out[k].id] : null;
        }

        // `screencap -h` names the default display; it is the physical one when the list is empty
        // (older builds do not print --display-id the same way).
        var h = sh("screencap -h");
        if (h.ok) {
            var dm = /defaults to (\d+)/.exec(h.out);
            if (dm) {
                var def = String(dm[1]);
                if (!seen[def]) {
                    seen[def] = true;
                    out.push({
                        id: def, physical: true, default: true,
                        logicalId: logical[def] != null ? logical[def] : null,
                    });
                }
            }
        }
        return { ok: out.length > 0, path: "privileged", displays: out };
    }

    /** The physical display's id, or null. Used as the implicit target for the fallback path. */
    function physicalDisplayId() {
        var r = displays();
        if (!r.ok) return null;
        for (var i = 0; i < r.displays.length; i++) {
            if (r.displays[i].physical) return r.displays[i].id;
        }
        return null;
    }

    /**
     * The id that `input -d` accepts for a display, or null when it cannot be determined.
     *
     * `input` wants the **logical** id (a small index), not the 19-digit unique id that
     * `screencap` wants — measured, and the reason `displays()` reports both. A caller passes
     * either form; this maps the unique one to its logical partner.
     *
     * A logical id is passed through unchanged, and a unique id with no discoverable partner is
     * *not* guessed: falling back to the default display would inject into the user's screen.
     */
    function inputIdFor(uniqueId) {
        var d = displays();
        if (!d.ok) return null;
        for (var i = 0; i < d.displays.length; i++) {
            var e = d.displays[i];
            if (e.id === uniqueId) return e.logicalId;
            if (e.logicalId === uniqueId) return uniqueId;
        }
        // Not a unique id we know. Accept a small number as an already-logical id: virtual displays
        // created by the platform get small ids, and a caller driving one knows that form.
        if (/^\d{1,3}$/.test(uniqueId)) return uniqueId;
        return null;
    }
    function displayError(id, why) {
        return {
            ok: false,
            display: id,
            message: why,
        };
    }

    /**
     * Normalise a display id, or null when it is not usable.
     *
     * Ids are kept as **strings**, not numbers: a display token is 19 digits here, past
     * `Number.MAX_SAFE_INTEGER`, so `Number("4630946650788219011")` becomes
     * `4630946650788219000` and every command rejects it. A caller may pass a number for a small
     * hand-made display in a test, so numbers are accepted and converted — but a number that
     * exceeds the safe range is rejected rather than silently rounded.
     */
    function normId(v) {
        if (v == null) return null;
        if (typeof v === "number") {
            if (!isFinite(v) || Math.floor(v) !== v) return null;
            if (Math.abs(v) > 9007199254740991) return null;
            return String(v);
        }
        var t = s(v).replace(/^\s+|\s+$/g, "");
        if (!/^[0-9]+$/.test(t)) return null;
        return t;
    }

    // ------------------------------------------------------------------ accessibility fallback
    //
    // Each operation tries the privileged path, then the accessibility path, then reports why. The
    // order is fixed because the privileged path is strictly more capable (any display) and much
    // faster; the fallback exists for when it is unavailable, not as an equal.

    /** Capture through the accessibility service. Physical display only. */
    function captureViaA11y(id, outPath) {
        var svc = a11y();
        if (svc == null) return null;
        if (!isPhysical(id)) return fallbackRefusal(id);
        try {
            // `takeScreenshot` is API 30+. Below that there is no unprivileged screenshot at all,
            // and saying so is better than an empty file.
            if (typeof svc.takeScreenshot !== "function") {
                return { ok: false, display: id, path: "accessibility",
                    message: "screenshot requires Android 11 (API 30) or newer" };
            }
            var latch = new java.util.concurrent.CountDownLatch(1);
            var jpegHolder = [null];
            svc.takeScreenshot(Packages.android.view.Display.DEFAULT_DISPLAY,
                java.util.concurrent.TimeUnit.SECONDS.toMillis(5),
                new JavaAdapter(Packages.android.accessibilityservice.AccessibilityService.ScreenshotCallback, {
                    onSuccess: function (result) {
                        try {
                            var hw = result.getHardwareBuffer();
                            var bmp = android.graphics.Bitmap.wrapHardwareBuffer(hw, null);
                            jpegHolder[0] = bmp;
                        } finally { latch.countDown(); }
                    },
                    onFailure: function (code) {
                        jpegHolder[0] = null;
                        latch.countDown();
                    },
                }));
            latch.await(6, java.util.concurrent.TimeUnit.SECONDS);
            var bmp = jpegHolder[0];
            if (bmp == null) {
                return { ok: false, display: id, path: "accessibility",
                    message: "screenshot failed (secure window, or rate-limited)" };
            }
            var out = new java.io.FileOutputStream(s(outPath));
            bmp.compress(Packages.android.graphics.Bitmap.CompressFormat.PNG, 100, out);
            out.close();
            return { ok: true, display: id, path: "accessibility", file: s(outPath),
                width: bmp.getWidth(), height: bmp.getHeight() };
        } catch (e) {
            return { ok: false, display: id, path: "accessibility", message: s(e) };
        }
    }

    /** Tap through the accessibility service. Physical display only. */
    function tapViaA11y(id, x, y) {
        var svc = a11y();
        if (svc == null) return null;
        if (!isPhysical(id)) return fallbackRefusal(id);
        try {
            var ok = svc.tap(Number(x), Number(y));
            return {
                ok: !!ok, display: id, path: "accessibility", action: "tap",
                x: Math.round(Number(x)), y: Math.round(Number(y)),
                message: ok ? undefined : "the service refused the gesture",
            };
        } catch (e) {
            return { ok: false, display: id, path: "accessibility", message: s(e) };
        }
    }

    /** Swipe through the accessibility service. Physical display only. */
    function swipeViaA11y(id, x1, y1, x2, y2, ms) {
        var svc = a11y();
        if (svc == null) return null;
        if (!isPhysical(id)) return fallbackRefusal(id);
        try {
            var ok = svc.swipe(Number(x1), Number(y1), Number(x2), Number(y2),
                ms == null ? 300 : Math.round(Number(ms)));
            return {
                ok: !!ok, display: id, path: "accessibility", action: "swipe",
                message: ok ? undefined : "the service refused the gesture",
            };
        } catch (e) {
            return { ok: false, display: id, path: "accessibility", message: s(e) };
        }
    }

    /**
     * The tree through the accessibility service, on **any** display.
     *
     * This is the one reader that can address a non-default display at all. Measured on the target
     * device, with a virtual display holding two real windows:
     *
     *     uiautomator dump              (uid 0)  -> the physical display's tree; 720x1280 never appears
     *     UiAutomation.getWindowsOnAllDisplays() -> zero windows on every display, including physical
     *     AccessibilityService.windowsOnAllDisplays -> every display's windows   <-- this
     *
     * The distinction matters: `UiAutomation` obtained through `UiAutomationConnection` in a
     * privileged process is inert, while an `AccessibilityService` the system bound is not. The
     * reference implementation (Mika) reads windows the same way.
     *
     * `logicalId` is what the platform uses; the caller may hold the unique id, so it is resolved
     * first.
     */
    /**
     * The hierarchy, read through the accessibility service's **own dispatch**.
     *
     * `svc.dumpTreeOn(id)` used to be called here. No such method exists on the service — it exposes the router
     * protocol (`dispatch(method, arg)`), which is what the CLI talks to — so the call threw
     * `TypeError: 找不到函数 dumpTreeOn` and every app-side `tree` reported "no path can read this display" while
     * the CLI succeeded. Measured on the same device, same service, same display.
     *
     * Going through `dispatch` also means this reader and the CLI share one implementation: whatever the router
     * answers for `tree` is what this returns, so they cannot disagree about a hierarchy.
     */
    function treeViaA11y(id) {
        var svc = a11y();
        if (svc == null) return null;
        try {
            var logical = inputIdFor(id);
            if (logical == null) logical = id;
            var reply = svc.dispatch("tree", JSON.stringify({ display: Number(logical) }));
            var parsed = null;
            try { parsed = JSON.parse(s(reply)); } catch (eParse) { parsed = null; }
            if (parsed == null) {
                return {
                    ok: false, display: id, path: "accessibility",
                    message: "the accessibility service returned no parsable reply: " + s(reply).substring(0, 120),
                };
            }
            if (parsed.ok !== true) {
                return {
                    ok: false, display: id, path: "accessibility", logicalDisplay: s(logical),
                    message: parsed.message || "the accessibility service could not read that display",
                };
            }
            // The service answers `nodes` (an array); the CLI's own shape is `xml` only for the `uiautomator` path.
            // Both fields are returned so a caller can use whichever it understands.
            return {
                ok: true, display: id, path: "accessibility",
                logicalDisplay: s(logical),
                nodes: parsed.nodes,
                count: parsed.count,
                xml: parsed.xml,
            };
        } catch (e) {
            return { ok: false, display: id, path: "accessibility", message: s(e) };
        }
    }
    /**
     * Try the privileged path, then the accessibility path.
     *
     * `op` is the privileged implementation, `fallback` the unprivileged one. Both are tried in that
     * order because the privileged path reaches any display and the fallback only the physical one;
     * the result always says which served it, so a caller can tell rather than guess.
     *
     * When neither can run, the message names the missing prerequisite rather than saying "failed":
     * "no shell privilege and accessibility not enabled" is actionable, "tap failed" is not.
     */
    function withFallback(displayId, privilegedOp, fallbackOp) {
        var r = null;
        try {
            r = privilegedOp();
        } catch (e) {
            r = { ok: false, message: "privileged path threw: " + s(e) };
        }
        if (r != null && r.ok) return r;

        var f = null;
        try {
            f = fallbackOp();
        } catch (e2) {
            f = { ok: false, message: "accessibility path threw: " + s(e2) };
        }
        // A fallback refusal is more informative than the privileged error when it explains that the
        // display itself is out of reach, so it wins in that case.
        if (f != null && (f.ok || (f.message && f.message.indexOf("requires the privileged path") >= 0))) {
            return f;
        }

        var why = [];
        if (r != null && r.message) why.push("privileged: " + r.message);
        if (f != null && f.message) why.push("accessibility: " + f.message);
        if (why.length === 0) why.push("no path could serve display " + displayId);
        return { ok: false, display: displayId, path: "none", message: why.join("; ") };
    }
    // ------------------------------------------------------------------ operations

    /**
     * Capture a display to a PNG file.
     *
     * `screencap -d <id> -p <path>`. `-p` is required: without it the output is raw RGBA, which
     * is not a PNG despite the file extension.
     */
    function capture(displayId, outPath) {
        var id = normId(displayId);
        if (id == null) return displayError(displayId, "display id must be a digit string");
        return withFallback(id,
            function () { return capturePrivileged(id, outPath); },
            function () { return captureViaA11y(id, outPath); });
    }

    /** The privileged implementation of `capture`. Split out so `withFallback` can own the routing. */
    function capturePrivileged(id, outPath) {
        var path = s(outPath || "/sdcard/.polyquine-capture.png");
        var r = sh("screencap -d " + id + " -p " + path + " && stat -c %s " + path);
        if (!r.ok) {
            return {
                ok: false, display: id, path: "privileged",
                message: "capture failed: " + (r.err || r.out || ("exit " + r.exit)),
            };
        }
        var size = parseInt(s(r.out).replace(/\s+/g, ""), 10);
        return {
            ok: isFinite(size) && size > 0,
            display: id,
            path: "privileged",
            file: path,
            bytes: isFinite(size) ? size : null,
        };
    }

    /** Tap at (x, y) on a display. */
    function tap(displayId, x, y) {
        var id = normId(displayId);
        if (id == null) return displayError(displayId, "display id must be a digit string");
        return withFallback(id,
            function () { return tapPrivileged(id, x, y); },
            function () { return tapViaA11y(id, x, y); });
    }

    function tapPrivileged(id, x, y) {
        var iid = inputIdFor(id);
        if (iid == null) return displayError(id, "cannot map display " + id + " to an input display id");
        var r = sh("input -d " + iid + " tap " + Math.round(Number(x)) + " " + Math.round(Number(y)));
        return {
            ok: r.ok, display: id, path: "privileged",
            action: "tap", x: Math.round(Number(x)), y: Math.round(Number(y)),
            message: r.ok ? undefined : ("tap failed: " + (r.err || ("exit " + r.exit))),
        };
    }

    /**
     * Swipe from (x1, y1) to (x2, y2) over `ms` milliseconds.
     *
     * `input swipe` takes the duration as its fifth argument; omitting it makes a swipe look like a
     * flick, which some lists treat as a scroll-to-end rather than a scroll-by.
     */
    function swipe(displayId, x1, y1, x2, y2, ms) {
        var id = normId(displayId);
        if (id == null) return displayError(displayId, "display id must be a digit string");
        return withFallback(id,
            function () { return swipePrivileged(id, x1, y1, x2, y2, ms); },
            function () { return swipeViaA11y(id, x1, y1, x2, y2, ms); });
    }

    function swipePrivileged(id, x1, y1, x2, y2, ms) {
        var iid = inputIdFor(id);
        if (iid == null) return displayError(id, "cannot map display " + id + " to an input display id");
        var dur = (ms == null) ? 300 : Math.round(Number(ms));
        var cmd = "input -d " + iid + " swipe " +
            Math.round(Number(x1)) + " " + Math.round(Number(y1)) + " " +
            Math.round(Number(x2)) + " " + Math.round(Number(y2)) + " " + dur;
        var r = sh(cmd);
        return {
            ok: r.ok, display: id, path: "privileged", action: "swipe",
            message: r.ok ? undefined : ("swipe failed: " + (r.err || ("exit " + r.exit))),
        };
    }

    /**
     * Type text into whatever currently holds input focus on that display.
     *
     * `input text` cannot focus a field by itself. A caller that gets "wrong field" behaviour
     * should tap the field first — this operation deliberately does not guess which node to focus,
     * because guessing wrong types a password into a search box.
     *
     * Spaces are `%s` for `input text`; the escaping is done here so callers pass plain text.
     */
    function text(displayId, value) {
        var id = normId(displayId);
        if (id == null) return displayError(displayId, "display id must be a digit string");
        var iid = inputIdFor(id);
        if (iid == null) return displayError(id, "cannot map display " + id + " to an input display id");
        var escaped = s(value).replace(/ /g, "%s");
        var r = sh("input -d " + iid + " text '" + escaped.replace(/'/g, "'\\''") + "'");
        return {
            ok: r.ok, display: id, path: "privileged", action: "text", length: s(value).length,
            message: r.ok ? undefined : ("text failed: " + (r.err || ("exit " + r.exit))),
        };
    }

    /**
     * Send a key event.
     *
     * Accepts a symbolic name (`back`, `home`, `recents`, `notifications`, `enter`) or a raw
     * keycode. The global-navigation names are mapped to their keycodes here because `input
     * keyevent back` is not a thing — the names are not accepted by the shell.
     */
    var KEY_NAMES = {
        back: 4, home: 3, recents: 187, notifications: 83,
        enter: 66, delete: 67, tab: 61, escape: 111,
        volumeup: 24, volumedown: 25, power: 26,
        arrowup: 19, arrowdown: 20, arrowleft: 21, arrowright: 22,
    };

    function key(displayId, keyNameOrCode) {
        var id = normId(displayId);
        if (id == null) return displayError(displayId, "display id must be a digit string");
        var iid = inputIdFor(id);
        if (iid == null) return displayError(id, "cannot map display " + id + " to an input display id");
        var raw = s(keyNameOrCode).toLowerCase();
        var code = KEY_NAMES[raw] != null ? KEY_NAMES[raw] : Number(keyNameOrCode);
        if (!isFinite(code)) {
            return {
                ok: false, display: id, currently: "privileged",
                message: "unknown key '" + keyNameOrCode + "'",
            };
        }
        var r = sh("input -d " + iid + " keyevent " + code);
        return {
            ok: r.ok, display: id, path: "privileged", action: "key", key: raw, code: code,
            message: r.ok ? undefined : ("key failed: " + (r.err || ("exit " + r.exit))),
        };
    }

    // ------------------------------------------------------------------ tree

    /**
     * Read a display's view hierarchy as XML text.
     *
     * Three sources, tried in this order:
     *
     *  1. **Delegation** to the virtual-display capability, when reachable and the target is not
     *     physical — it has `UiAutomation`, which is the only way to read a virtual display.
     *  2. **`uiautomator dump`** — works on the physical display only, because it has no `-d`.
     *  3. Nothing. The result then says what was missing rather than returning an empty tree,
     *     because an empty tree reads as "the screen is blank".
     */
    function tree(ctx, displayId) {
        var id = normId(displayId);
        if (id == null) return displayError(displayId, "display id must be a digit string");

        // 1. Delegation, only for a display the shell cannot read.
        var physical = physicalDisplayId();
        if (physical != null && id !== physical && virtdispReachable(ctx)) {
            var delegated = delegateTree(ctx, id);
            if (delegated && delegated.ok) return delegated;
        }

        // 2. Accessibility, **any display**. This is the reader that can address a non-default
        //    display, so it is tried before giving up — and before `uiautomator`, whose only
        //    capability is the default display.
        var viaA11yAny = treeViaA11y(id);
        if (viaA11yAny != null && viaA11yAny.ok) return viaA11yAny;

        if (physical != null && id !== physical) {
            // Nothing could read it. Name both missing routes rather than saying "failed".
            var why = viaA11yAny != null && viaA11yAny.message
                ? viaA11yAny.message
                : "the accessibility service is not enabled";
            return {
                ok: false, display: id, path: "none",
                message: "cannot read the tree of a non-physical display: " + why,
            };
        }
        if (privilegedAvailable()) {
            var r = sh("uiautomator dump " + TREE_FILE + " >/dev/null 2>&1 && cat " + TREE_FILE);
            if (r.ok && s(r.out).indexOf("<hierarchy") >= 0) {
                return { ok: true, display: id, path: "privileged", xml: s(r.out) };
            }
            return {
                ok: false, display: id, path: "privileged",
                message: "uiautomator dump produced no hierarchy: " + (r.err || ("exit " + r.exit)),
            };
        }

        // 3. Accessibility fallback, physical display only. This is the path that needs no Shizuku,
        //    which is exactly when the two above are unavailable.
        var fb = treeViaA11y(id);
        if (fb != null) return fb;

        // 4. Nothing available. Naming both missing prerequisites is actionable; "failed" is not.
        return {
            ok: false, display: id, path: "none",
            message: "no path can read this display: no shell privilege, and the accessibility " +
                "service is not enabled (Settings > Accessibility)",
        };
    }

    // ------------------------------------------------------------------ virtdisp bridge (optional)

    /** Where the privileged capability publishes its bridge descriptor. */
    var VIRTDISP_DESCRIPTOR = "virtdisp/bridge.json";

    /** Cached answer so a burst of `tree` calls does not re-probe each time. */
    var _virtdispProbe = null;

    /**
     * Whether the virtual-display capability answers right now.
     *
     * **Side-effect free on purpose.** It reads a descriptor file the capability writes when it
     * starts; it never starts the capability, because a `tree` on the physical screen must not
     * spawn a privileged process as a side effect.
     */
    function virtdispReachable(ctx) {
        if (_virtdispProbe !== null) return _virtdispProbe;
        _virtdispProbe = false;
        try {
            if (!ctx) return false;
            var home = new java.io.File(ctx.getFilesDir(), "proot_home");
            var f = new java.io.File(home, VIRTDISP_DESCRIPTOR);
            if (!f.isFile()) return false;
            var txt = readText(f);
            var j = new org.json.JSONObject(txt);
            // A descriptor exists only while the process is up; it is deleted on a clean exit.
            _virtdispProbe = j.has("port") || j.has("abstract");
        } catch (e) {
            log("virtdisp probe failed: " + s(e));
            _virtdispProbe = false;
        }
        return _virtdispProbe;
    }

    /** Forget the cached probe result. Called when a delegated call fails. */
    function resetVirtdispProbe() { _virtdispProbe = null; }

    function readText(file) {
        var ins = null, reader = null;
        try {
            ins = new java.io.FileInputStream(file);
            reader = new java.io.BufferedReader(new java.io.InputStreamReader(ins, "UTF-8"));
            var sb = new java.lang.StringBuilder();
            var line;
            while ((line = reader.readLine()) != null) {
                sb.append(s(line)).append("\n");
            }
            return s(sb.toString());
        } finally {
            if (reader) try { reader.close(); } catch (e) {}
            if (ins) try { ins.close(); } catch (e) {}
        }
    }

    /**
     * Ask the virtual-display capability for a display's tree.
     *
     * Returns null when there is no usable transport, so the caller falls through to the next
     * source rather than treating a transport failure as "the display is blank".
     */
    function delegateTree(ctx, displayId) {
        var r = virtdispCall(ctx, { op: "tree", display: displayId });
        if (!r || !r.ok || r.xml == null) return null;
        return { ok: true, display: displayId, path: "delegated", xml: s(r.xml) };
    }

    /**
     * One JSON request/response exchange with the privileged capability.
     *
     * Two transports, tried in order, because they fail under different conditions — the same
     * reason `rish` keeps both of its own paths. Abstract namespace first (no file node, nothing
     * to go stale), filesystem socket second (the path already proven to cross the proot
     * boundary by `rish.sock`).
     *
     * Returns null when neither transport is usable.
     */
    function virtdispCall(ctx, request) {
        var descriptor = readDescriptor(ctx);
        if (!descriptor) return null;
        var payload = JSON.stringify(request) + "\n";
        var reply = tryAbstract(descriptor, payload);
        if (reply == null) reply = tryFilesystem(descriptor, payload);
        if (reply == null) { resetVirtdispProbe(); return null; }
        try {
            return new org.json.JSONObject(reply);
        } catch (e) {
            log("virtdisp reply was not JSON: " + s(reply));
            return null;
        }
    }

    function readDescriptor(ctx) {
        try {
            if (!ctx) return null;
            var home = new java.io.File(ctx.getFilesDir(), "proot_home");
            var f = new java.io.File(home, VIRTDISP_DESCRIPTOR);
            if (!f.isFile()) return null;
            return new org.json.JSONObject(readText(f));
        } catch (e) {
            return null;
        }
    }

    function tryAbstract(descriptor, payload) {
        try {
            var name = descriptor.optString("abstract", "");
            if (!name) return null;
            var sock = new Packages.android.net.LocalSocket();
            sock.connect(new Packages.android.net.LocalSocketAddress(
                "\u0000" + name,
                Packages.android.net.LocalSocketAddress.Namespace.ABSTRACT));
            return exchange(sock, payload);
        } catch (e) {
            log("abstract transport failed: " + s(e));
            return null;
        }
    }

    function tryFilesystem(descriptor, payload) {
        try {
            var path = descriptor.optString("path", "");
            if (!path) return null;
            var sock = new Packages.android.net.LocalSocket();
            sock.connect(new Packages.android.net.LocalSocketAddress(
                path, Packages.android.net.LocalSocketAddress.Namespace.FILESYSTEM));
            return exchange(sock, payload);
        } catch (e) {
            log("filesystem transport failed: " + s(e));
            return null;
        }
    }

    function exchange(sock, payload) {
        var out = null, ins = null, reader = null;
        try {
            out = sock.getOutputStream();
            out.write(new java.lang.String(payload).getBytes("UTF-8"));
            out.flush();
            ins = sock.getInputStream();
            reader = new java.io.BufferedReader(new java.io.InputStreamReader(ins, "UTF-8"));
            var line = reader.readLine();
            return line == null ? null : s(line);
        } catch (e) {
            log("exchange failed: " + s(e));
            return null;
        } finally {
            if (reader) try { reader.close(); } catch (e) {}
            if (ins) try { ins.close(); } catch (e) {}
            if (out) try { out.close(); } catch (e) {}
            try { sock.close(); } catch (e) {}
        }
    }

    // ------------------------------------------------------------------ gesture

    /**
     * Inject an arbitrary multi-point gesture.
     *
     * There is no shell command for this — `input` covers tap/swipe only. The privileged path
     * therefore cannot serve it, and it reports that rather than pretending. The accessibility
     * path can (`dispatchGesture` with a display id), which is why the signature exists here even
     * though only one path implements it.
     *
     * `paths` is an array of `{points: [{x, y}], durationMs}`.
     */
    function gesture(displayId, paths) {
        var id = normId(displayId);
        if (id == null) return displayError(displayId, "display id must be a digit string");
        if (!paths || !paths.length) {
            return { ok: false, display: id, message: "gesture needs at least one path" };
        }
        return {
            ok: false, display: id, path: "none",
            message: "gesture injection has no shell command; it needs the accessibility path, " +
                "which this app does not implement",
        };
    }

    return {
        // paths
        privilegedAvailable: privilegedAvailable,
        accessibilityAvailable: accessibilityAvailable,
        paths: paths,
        a11y: a11y,
        // discovery
        displays: displays,
        physicalDisplayId: physicalDisplayId,
        // operations
        capture: capture,
        tap: tap,
        swipe: swipe,
        text: text,
        key: key,
        gesture: gesture,
        tree: tree,
        // delegation
        virtdispReachable: virtdispReachable,
        resetVirtdispProbe: resetVirtdispProbe,
        virtdispCall: virtdispCall,
        // testing seam
        _sh: sh,
    };
})();
