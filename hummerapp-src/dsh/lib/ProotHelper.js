// ProotHelper.js
// The dsh app's view of the sandbox.
//
// The sandbox itself belongs to the `proot` Hummer app, which owns the proot
// runtime (`lib/ProotRuntime.js`, `lib/TarHelper.js`) and the large assets
// (proot binary + Debian rootfs). dsh declares `"dependencies": ["proot"]` in
// its hummerapp.json, so ScriptExecutor evaluates the proot app's libraries into
// this same scope before this script runs — `ProotRuntime` is therefore a global
// here, exactly as if it were ours.
//
// This file is deliberately thin: it holds only what is specific to running DSH
// on top of the sandbox (staging startDsh.sh, the argv, and the ready-line
// contract). Everything generic about proot lives in the proot app.
//
// Requires these globals in scope:
//   appContext     -> android.content.Context
//   ProotRuntime   -> from the proot app's lib (via the `dependencies` entry)

var ProotHelper = (function () {

    var TAG = "ProotHelper";
    var START_SCRIPT = "startDsh.sh";
    var SANDBOX_HOME_SCRIPT = "/root/" + START_SCRIPT;
    var SANDBOX_COMMAND = [SANDBOX_HOME_SCRIPT];
    /**
     * Which managed-server slot this app owns.
     *
     * `start()` keeps one process per slot, so naming it lets DSH and other
     * server-running apps (opencode) coexist instead of silently blocking each
     * other — the second `start()` used to be ignored, leaving that app pointing at
     * a URL where nothing listened.
     */
    var SLOT = "dsh";

    function log(msg) {
        Packages.android.util.Log.d(TAG, msg);
    }

    function warn(msg) {
        Packages.android.util.Log.w(TAG, msg);
    }

    /** Coerce to a real java.lang.String (a ConsString cannot enter String[]). */
    function s(v) {
        return String(v);
    }

    /**
     * Stage dsh's own `startDsh.sh` into the sandbox HOME (`files/proot_home`,
     * bind-mounted as `/root`).
     *
     * The script ships with the dsh app, not with proot, so this stays here:
     * it is dsh's payload being placed where the sandbox can run it.
     */
    function ensureStartDshStaged() {
        var dest = new java.io.File(ProotRuntime.getHomeDir(appContext), START_SCRIPT);
        var parent = dest.getParentFile();
        if (parent != null) parent.mkdirs();
        try {
            var extracted = new java.io.File(
                new java.io.File(appContext.getFilesDir(), "hummerapps/dsh"), START_SCRIPT);
            var src = extracted.isFile()
                ? new java.io.FileInputStream(extracted)
                : appContext.getAssets().open("dsh/" + START_SCRIPT);
            var out = new java.io.FileOutputStream(dest);
            try {
                var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
                var n;
                while ((n = src.read(buf)) > 0) out.write(buf, 0, n);
            } finally {
                out.close();
                src.close();
            }
            dest.setExecutable(true, false);
            log("staged " + START_SCRIPT + " to " + dest.getAbsolutePath());
        } catch (e) {
            warn("no " + START_SCRIPT + " available: " + e);
        }
    }

    /**
     * Whether a DSH sandbox is already running.
     *
     * The runtime tracks this process-wide in `SingletonRegistry` (see
     * ProotRuntime), so a re-created Activity reuses the running sandbox rather
     * than starting a second one.
     */
    function isRunning() {
        return ProotRuntime.isRunning(SLOT);
    }

    function stop() {
        ProotRuntime.stop(SLOT);
    }

    /**
     * Boot the sandbox running `startDsh.sh`, streaming output to [onLine] and
     * reporting exit to [onExit].
     *
     * Node is bootstrapped as `beforeStart` work inside ProotRuntime's worker
     * thread, because it performs network IO — doing it here on the caller's
     * thread (the UI thread, from `onCreate`) throws
     * `NetworkOnMainThreadException`.
     *
     * Both callbacks fire on that background thread, so UI work must be posted
     * via `activity.runOnUiThread(...)`.
     */
    function start(onLine, onExit) {
        ensureStartDshStaged();
        ProotRuntime.start(appContext, SANDBOX_COMMAND, onLine, onExit, function () {
            if (NodeBootstrap.isReady()) {
                onLine("node runtime ready", false);
                return;
            }
            onLine("preparing node runtime " + NodeBootstrap.NODE_VERSION + "...", false);
            var ok = NodeBootstrap.ensure(function (phase, fraction, message) {
                onLine(message, false);
            });
            if (!ok) {
                // Non-fatal: the sandbox still boots and startDsh.sh reports the
                // missing runtime itself, which keeps the failure visible in the
                // same place as every other sandbox error.
                onLine("node bootstrap failed; the sandbox will report the missing runtime", true);
            }
        }, SLOT);
    }

    return {
        SANDBOX_COMMAND: SANDBOX_COMMAND,
        ensureStartDshStaged: ensureStartDshStaged,
        isRunning: isRunning,
        stop: stop,
        start: start
    };
})();
