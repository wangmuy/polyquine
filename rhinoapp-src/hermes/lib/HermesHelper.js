// HermesHelper.js
// The hermes app's view of the sandbox.
//
// The sandbox belongs to the `proot` Hummer app (its `lib/ProotRuntime.js` and the proot binary + rootfs
// assets). This app declares `"dependencies": ["proot"]`, so ScriptExecutor evaluates those libraries into
// this same scope before this file — `ProotRuntime` and `NodeBootstrap` are therefore globals here.
//
// Deliberately thin, mirroring `OpenCodeHelper`: only what is specific to running Hermes' gateway. Everything
// generic about proot lives in the proot app.
//
// Requires these globals in scope:
//   appContext     -> android.content.Context
//   ProotRuntime   -> from the proot app's lib (via the `dependencies` entry)

var HermesHelper = (function () {

    var TAG = "HermesHelper";

    /**
     * Which managed-server slot this app owns.
     *
     * `start()` keeps one process per slot, so Hermes and opencode can both run their servers. This matters
     * more here than for opencode: a second gateway started while the first is alive logs
     * `Webapp unavailable: could not listen on 127.0.0.1:9120 (Address already in use)` and then keeps
     * running as a CLI-only gateway, which is a wasted process that looks like success from the UI.
     */
    var SLOT = "hermes";

    var INSTALL_SCRIPT = "installHermes.sh";
    var START_SCRIPT = "startHermes.sh";

    /**
     * Fixed port, matching `webapp.port` in the default config.
     *
     * Hermes defaults to 9120 and the gateway reads it from config at start. Pinning it here as a constant
     * means the ready check and the WebView agree without re-reading config from the app side.
     */
    var PORT = 9120;
    var URL = "http://127.0.0.1:" + PORT;

    /**
     * The workspace.
     *
     * **Not** `/webapp/`. Measured: the gateway mounts bundle assets at `/assets` and serves the SPA at
     * `/{full_path:path}`, so a document under `/webapp/` resolves its `./assets/…` references against
     * `/webapp/`, lands on the SPA fallback and gets `text/html` where a module script is expected:
     *
     *   /assets/index-*.js         -> 200  text/javascript   8299 B
     *   /webapp/assets/index-*.js  -> 200  text/html         3191 B
     *
     * Chromium refuses a module script with the wrong MIME type, so the bundle never runs and `#root` stays
     * empty — an empty page with no error, which is the least diagnosable failure shape there is.
     */
    var WORKSPACE_URL = URL + "/";

    /** Where the launch page lives. Its own exchange signs the tab in. */
    var LAUNCH_URL = URL + "/webapp/launch";

    /**
     * Text the gateway logs once the listener is serving.
     *
     * The gateway prints a banner and then warnings; the lines that actually mean "listening" are its own.
     * Matched loosely on the port so a wording change does not break readiness — a false positive here costs
     * a slightly early load, while a false negative hangs the loading screen.
     */
    /**
     * Kept for the log line a conflict prints; the gateway never announces its own URL (measured).
     * Readiness is `probePort()`.
     */
    var READY_MARKER = "127.0.0.1:" + PORT;

    function log(msg) {
        Packages.android.util.Log.i(TAG, msg);
    }

    function warn(msg) {
        Packages.android.util.Log.w(TAG, msg);
    }

    function describe(t) {
        if (t == null) return "null";
        try {
            if (t.getMessage != null) return String(t.getClass().getName()) + ": " + String(t.getMessage());
        } catch (e) { }
        return String(t);
    }

    /**
     * Stage one of this app's scripts into the sandbox HOME (`files/proot_home`, bind-mounted as `/root`).
     *
     * The scripts ship with this app rather than with proot: they are Hermes' payload being placed where the
     * sandbox can execute it.
     */
    function ensureScriptStaged(name) {
        var dest = new java.io.File(ProotRuntime.getHomeDir(appContext), name);
        var parent = dest.getParentFile();
        if (parent != null) parent.mkdirs();
        try {
            var extracted = new java.io.File(
                new java.io.File(appContext.getFilesDir(), "polyapps/hermes"), name);
            var src = extracted.isFile()
                ? new java.io.FileInputStream(extracted)
                : appContext.getAssets().open("hermes/" + name);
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
            log("staged " + name + " to " + dest.getAbsolutePath());
        } catch (e) {
            warn("no " + name + " available: " + e);
        }
    }

    /** Whether the gateway is already running (tracked process-wide). */
    function isRunning() {
        return ProotRuntime.isRunning(SLOT);
    }

    function stop() {
        ProotRuntime.stop(SLOT);
    }

    /**
     * Whether Hermes is installed, by asking for the marker the installer writes last.
     *
     * The marker is written only after `hermes --version` succeeded, so its presence means the command works,
     * not merely that files exist.
     */
    function isInstalled() {
        try {
            var marker = new java.io.File(
                new java.io.File(ProotRuntime.getHomeDir(appContext), "hermes-agent/.polyquine-installed"));
            return marker.isFile();
        } catch (e) {
            return false;
        }
    }

    /**
     * Run the staged installer. Streams output to [onLine] and calls [onDone] with the exit code.
     *
     * `runOnce` (not `start`) because installing is a one-shot: `start` is a process-level singleton that
     * silently skips when a sandbox is already running, which for an installer would mean it never runs and
     * says nothing. `runOnce` also returns the exit code rather than delivering an exit callback, so the
     * result is adapted here into the callback shape the caller expects.
     *
     * Node is bootstrapped first, inside ProotRuntime's worker thread, because it performs network IO —
     * doing it on the caller's thread (the UI thread, from `onCreate`) throws
     * `NetworkOnMainThreadException`.
     *
     * The install itself is a background thread rather than the caller's, for the same reason: it takes
     * minutes and downloads tens of megabytes.
     */
    function install(onLine, onDone) {
        ensureScriptStaged(INSTALL_SCRIPT);
        var t = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                var code = -1;
                try {
                    if (!NodeBootstrap.isReady()) {
                        onLine("preparing node runtime " + NodeBootstrap.NODE_VERSION + "...", false);
                        if (!NodeBootstrap.ensure(function (phase, fraction, message) {
                            onLine(message, false);
                        })) {
                            onLine("node bootstrap failed; the installer will report it", true);
                        }
                    }
                    // `runOnce` wraps the string in `bash -lc`, so this is the command it executes. Both
                    // settings it needs (HOME, TMPDIR) are exported by the script itself — a `-lc` shell
                    // reads /etc/profile but not this app's environment, which is Android's.
                    //
                    // `noLink2Symlink` is deliberately **not** set here. proot's `--link2symlink` is what
                    // makes `apt` work — `dpkg` backs up files with hardlinks, and this app's storage
                    // refuses them (measured: `ln .a .b` between two files the same uid owns fails with
                    // `Permission denied`). Turning the flag off to satisfy `uv` therefore breaks package
                    // management, and the earlier attempt ended with `dpkg` half-configured and `git`
                    // uninstalled.
                    //
                    // `uv` is satisfied instead by `$HOME/.config/uv/uv.toml`, which the installer writes:
                    // `link-mode = "copy"`. Both measured to work together — `apt` installed a package and
                    // `uv` installed a wheel in the same sandbox.
                    code = Number(ProotRuntime.runOnce(
                        appContext, "hermes-install", "bash /root/" + INSTALL_SCRIPT, onLine, null));
                } catch (e) {
                    onLine("install threw: " + describe(e), true);
                }
                try {
                    if (typeof onDone === "function") onDone(code);
                } catch (eDone) {
                    warn("install onDone threw: " + describe(eDone));
                }
            }
        }));
        t.setDaemon(true);
        t.start();
    }

    /**
     * Boot the sandbox running `startHermes.sh`, streaming output to [onLine] and reporting exit to [onExit].
     *
     * The command is an argv array after the implicit `/bin/bash`, not a shell string: `buildArgv` appends
     * these elements to a `/bin/bash` it adds itself, so `/bin/bash` must not be repeated and a single
     * string with spaces would arrive as one argument.
     */
    function start(onLine, onExit) {
        ensureScriptStaged(START_SCRIPT);
        ProotRuntime.start(appContext, ["/root/" + START_SCRIPT], onLine, onExit, null, SLOT);
    }

    /**
     * Whether a line indicates the gateway is listening.
     *
     * **The gateway does not print its URL.** Measured on a successful start: the banner, then
     * `No messaging platforms enabled`, then provider warnings — and nothing containing the port. Its first
     * two lines are decoration, so there is no line to match on.
     *
     * What it does print is the one failure this app must distinguish: a port conflict, where a second
     * gateway cannot bind and says so while the first keeps serving. That line is the only readiness-adjacent
     * signal in the stream, so it is checked here; actual readiness is decided by `probePort()`.
     */
    function readyStateFrom(line) {
        if (line == null) return null;
        var text = String(line);
        if (text.indexOf("Address already in use") >= 0) {
            return { ready: false, conflict: true, line: text };
        }
        return null;
    }

    /**
     * Whether something is listening on the gateway's port right now.
     *
     * A TCP connect is the only honest check: the process is alive before it binds and after it fails to, so
     * "the sandbox is running" and "the UI is reachable" are different questions. Connecting to a closed
     * loopback port fails immediately, so this is cheap enough to poll.
     */
    function probePort(timeoutMs) {
        var sock = null;
        try {
            sock = new java.net.Socket();
            var addr = new java.net.InetSocketAddress("127.0.0.1", PORT);
            sock.connect(addr, timeoutMs == null ? 800 : Math.round(Number(timeoutMs)));
            return true;
        } catch (e) {
            return false;
        } finally {
            if (sock != null) { try { sock.close(); } catch (eC) { } }
        }
    }

    /**
     * Wait until the port answers, or the deadline passes. Returns true if it answered.
     *
     * Polls rather than sleeping once: the gateway needs a few seconds after its banner (measured ~8 s), and
     * a fixed sleep would either be too short on a cold start or waste time on a warm one.
     */
    function waitForPort(timeoutMs, onTick) {
        var deadline = Number(timeoutMs == null ? 120000 : timeoutMs);
        var waited = 0;
        while (waited < deadline) {
            if (probePort(800)) return true;
            if (typeof onTick === "function") {
                try { onTick(waited); } catch (e) { }
            }
            java.lang.Thread.sleep(1000);
            waited += 1000;
        }
        return probePort(800);
    }

    return {
        SLOT: SLOT,
        PORT: PORT,
        URL: URL,
        WORKSPACE_URL: WORKSPACE_URL,
        LAUNCH_URL: LAUNCH_URL,
        READY_MARKER: READY_MARKER,
        INSTALL_SCRIPT: INSTALL_SCRIPT,
        START_SCRIPT: START_SCRIPT,
        ensureScriptStaged: ensureScriptStaged,
        isInstalled: isInstalled,
        isRunning: isRunning,
        stop: stop,
        install: install,
        start: start,
        readyStateFrom: readyStateFrom,
        probePort: probePort,
        waitForPort: waitForPort
    };
})();
