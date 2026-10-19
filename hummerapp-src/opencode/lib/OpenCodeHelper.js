// OpenCodeHelper.js
// The opencode app's view of the sandbox.
//
// The sandbox belongs to the `proot` Hummer app (its `lib/ProotRuntime.js` and the
// proot binary + rootfs assets). This app declares `"dependencies": ["proot"]`, so
// ScriptExecutor evaluates those libraries into this same scope before this file —
// `ProotRuntime` and `NodeBootstrap` are therefore globals here.
//
// Deliberately thin, mirroring dsh's `ProotHelper`: only what is specific to
// running opencode's web server (staging the start script, its argv, and the
// ready-line contract). Everything generic about proot lives in the proot app.
//
// Requires these globals in scope:
//   appContext     -> android.content.Context
//   ProotRuntime   -> from the proot app's lib (via the `dependencies` entry)

var OpenCodeHelper = (function () {

    var TAG = "OpenCodeHelper";
    var START_SCRIPT = "startOpencode.sh";
    var SANDBOX_HOME_SCRIPT = "/root/" + START_SCRIPT;
    var SANDBOX_COMMAND = [SANDBOX_HOME_SCRIPT];

    /**
     * Fixed port, matching `--port 4096` in the start script.
     *
     * opencode defaults to a **random free port**, which would make ready-line
     * detection guesswork: the host could not know which URL to load. Pinning it
     * turns the marker into a constant, the same way dsh relies on 3080.
     */
    var PORT = 4096;
    var URL = "http://127.0.0.1:" + PORT;

    /**
     * The text opencode prints once the server is listening.
     *
     * Measured on device: `  Web interface:      http://127.0.0.1:4096/`
     *
     * Only this URL is matched, not the whole line: the banner is padded with
     * spaces and decorated with a box-drawing logo, so matching the literal line
     * would be brittle.
     */
    var READY_MARKER = URL;

    /**
     * Which managed-server slot this app owns.
     *
     * `start()` keeps one process per slot, so opencode and DSH can both run their
     * servers. Before slots existed the second `start()` was silently ignored, and
     * this app would then have loaded a URL where nothing was listening.
     */
    var SLOT = "opencode";

    function log(msg) {
        Packages.android.util.Log.i(TAG, msg);
    }

    function warn(msg) {
        Packages.android.util.Log.w(TAG, msg);
    }

    /**
     * Stage `startOpencode.sh` into the sandbox HOME (`files/proot_home`, which is
     * bind-mounted as `/root`).
     *
     * The script ships with this app rather than with proot, so it stays here: it is
     * opencode's payload being placed where the sandbox can execute it.
     */
    function ensureStartScriptStaged() {
        var dest = new java.io.File(ProotRuntime.getHomeDir(appContext), START_SCRIPT);
        var parent = dest.getParentFile();
        if (parent != null) parent.mkdirs();
        try {
            var extracted = new java.io.File(
                new java.io.File(appContext.getFilesDir(), "hummerapps/opencode"), START_SCRIPT);
            var src = extracted.isFile()
                ? new java.io.FileInputStream(extracted)
                : appContext.getAssets().open("opencode/" + START_SCRIPT);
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

    /** Whether opencode's server is already running (tracked process-wide). */
    function isRunning() {
        return ProotRuntime.isRunning(SLOT);
    }

    function stop() {
        ProotRuntime.stop(SLOT);
    }

    /**
     * Boot the sandbox running `startOpencode.sh`, streaming output to [onLine] and
     * reporting exit to [onExit].
     *
     * Node is bootstrapped as `beforeStart` work inside ProotRuntime's worker
     * thread because it performs network IO — doing it on the caller's thread (the
     * UI thread, from `onCreate`) throws `NetworkOnMainThreadException`.
     *
     * Both callbacks fire on that background thread, so UI work must be posted via
     * `activity.runOnUiThread(...)`.
     */
    function start(onLine, onExit) {
        ensureStartScriptStaged();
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
                // Non-fatal: the sandbox still boots and startOpencode.sh reports the
                // missing runtime itself, keeping the failure visible in the same
                // place as every other sandbox error.
                onLine("node bootstrap failed; the sandbox will report the missing runtime", true);
            }
        }, SLOT);
    }

    /**
     * Extract the ready URL from a line, or null if this line is not the ready line.
     *
     * **This is the one place opencode differs from dsh, and it is easy to get
     * wrong.** dsh tests `!isError && line.indexOf(URL_MARKER) >= 0`, because its
     * line arrives on the process's stdout and `ProotHelper.start` reports stderr as
     * `isError=true`.
     *
     * Measured on device, opencode writes the banner and the ready line to
     * **stderr** — stdout is 0 bytes — and prints nothing else there afterwards. So
     * a faithful copy of dsh's `!isError` check would never match, and the app would
     * sit on the loading screen forever while the server was in fact up.
     *
     * Matching on either stream is therefore deliberate, not sloppiness: the marker
     * is a URL that only this server prints, so a false positive is not a real risk,
     * while a missed one is a hang.
     */
    function readyUrlFrom(line) {
        if (line == null) return null;
        var text = String(line);
        var idx = text.indexOf(READY_MARKER);
        if (idx < 0) return null;
        return URL + "/";
    }

    return {
        SANDBOX_COMMAND: SANDBOX_COMMAND,
        PORT: PORT,
        URL: URL,
        READY_MARKER: READY_MARKER,
        ensureStartScriptStaged: ensureStartScriptStaged,
        isRunning: isRunning,
        stop: stop,
        start: start,
        readyUrlFrom: readyUrlFrom
    };
})();
