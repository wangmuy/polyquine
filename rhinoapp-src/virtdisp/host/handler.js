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
// ## What "create" actually does
//
// `DisplayManager.createVirtualDisplay` needs signature-level permissions
// (`CAPTURE_VIDEO_OUTPUT` `prot=signature`, `ADD_TRUSTED_DISPLAY` `prot=signature|role` — measured),
// which only a process running as shell/root holds. That is exactly why this file runs where it
// does, and why `screenops` cannot do it from the app.

var virtdisp = (function () {

    /** Virtual displays this instance owns: uniqueId -> {display, reader, ...}. */
    var owned = {};

    /** Handles from DisplayManager, so destroy can release them. */
    var byLogical = {};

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
            // A Surface is required; ImageReader gives us one whose frames we can read back.
            var ImageReader = Packages.android.media.ImageReader;
            var reader = ImageReader.newInstance(w, h, Packages.android.graphics.PixelFormat.RGBA_8888, 2);

            var flags = Packages.android.hardware.display.DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC;
            var vd = manager.createVirtualDisplay(name, w, h, dpi, reader.getSurface(), flags);

            if (vd == null) return JSON.stringify({ error: "createVirtualDisplay returned null" });

            var logical = Number(vd.getDisplay().getDisplayId());
            var unique = s(vd.getDisplay().getUniqueId());

            owned[unique] = { reader: reader, vd: vd, width: w, height: h };
            byLogical[String(logical)] = unique;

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
            out.push({ id: id, width: e.width, height: e.height });
        }
        return JSON.stringify({ ok: true, displays: out });
    }

    /**
     * Launch an app onto a display.
     *
     * `ActivityOptions.setLaunchDisplayId` is the only supported way to target a display; the
     * reflection-era `am start --display` path needs a shell and is not what a privileged process
     * should depend on when a public API exists.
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
            var intent = c.getPackageManager().getLaunchIntentForPackage(pkg);
            if (intent == null) return JSON.stringify({ error: "no launch intent for " + pkg });
            if (opts.activity) {
                intent = new Packages.android.content.Intent();
                intent.setClassName(pkg, s(opts.activity));
            }
            intent.addFlags(Packages.android.content.Intent.FLAG_ACTIVITY_NEW_TASK);

            var options = Packages.android.app.ActivityOptions.makeBasic();
            options.setLaunchDisplayId(Number(entry.vd.getDisplay().getDisplayId()));
            c.startActivity(intent, options.toBundle());
            return JSON.stringify({ ok: true, id: id, package: pkg });
        } catch (e) {
            log("launch failed: " + s(e));
            return JSON.stringify({ error: s(e) });
        }
    }

    /**
     * The view hierarchy of one of our displays.
     *
     * This is the operation `uiautomator dump` cannot serve — it has no `-d`, so a virtual display's
     * tree is unreadable from the shell. `UiAutomation` can, and it can address a specific display.
     *
     * **Not implemented yet.** The design is recorded in `design.md` §D7 of the
     * `rhino-screen-control` change: obtain a `UiAutomation` via `android.app.UiAutomationConnection`
     * plus `UiAutomationShellWrapper.connect` (both reachable by reflection; the same classes the
     * device's own `uiautomator` uses), then `getWindowsOnAllDisplays()` ->
     * `window.getDisplayId()` -> `window.getRoot()`.
     *
     * The reason this returns an explicit error rather than an empty tree is the whole point of the
     * design: a caller cannot tell "the screen is blank" from "this build cannot read it", and the
     * second is a bug report.
     */
    function tree(args) {
        var opts = typeof args === "string" ? JSON.parse(args) : (args || {});
        return JSON.stringify({ error: "tree via UiAutomation is not implemented in this build" });
    }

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
        });

        log("ready (uid=" + Packages.android.os.Process.myUid() + ")");
    }

    // The file is evaluated, then `main` is called by the host. Export what `main` needs.
    return { main: main };
})();

function main(hostObj, argsJson) { virtdisp.main(hostObj, argsJson); }
