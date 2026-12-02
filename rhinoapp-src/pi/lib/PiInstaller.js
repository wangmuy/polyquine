// pi/lib/PiInstaller.js
// Install the pi coding agent inside the sandbox, once.
//
// pi is a Node CLI published as `@earendil-works/pi-coding-agent` (bin: `pi`),
// requiring Node >= 22.19 — the sandbox's `NodeBootstrap` supplies a v24 LTS, so the
// runtime requirement is already met and this file only deals with the package.
//
// The version number is deliberately not repeated here: it used to say v22.23.2 and
// went stale when `NodeBootstrap` moved to v24. The single source of truth is
// `NODE_VERSION` in proot/lib/NodeBootstrap.js.
//
// ## Why this is not ProotRuntime.start()
//
// `start()` is a **singleton**: while the DSH web server runs, a second call logs
// "sandbox already running; start() ignored" and returns having done nothing.
// Installing pi must work whether or not a server is up, must never be silently
// skipped, and must not disturb a running one. So the install uses
// `ProotRuntime.runOnce()`, which spawns a private, short-lived proot process.
// The TUI afterwards is a separate concern (see index.js).
//
// ## The marker
//
// `npm install -g` is a multi-minute network operation and must happen once:
//
//     /root/.pi_installed     <- contains the installed package spec
//
// It is written **only after verifying the `pi` binary exists**, so an
// interrupted install retries rather than leaving a marker over a broken tree.
// Recording the spec means changing PACKAGE re-installs instead of silently
// keeping the old version.
//
// Requires in scope: appContext, ProotRuntime (proot app's lib).

var PiInstaller = (function () {

    var TAG = "PiInstaller";

    /**
     * pi package to install, pinned.
     *
     * Not `@latest`: a floating spec would make "installed once" untrue, because
     * a later run could pull a different tree while the marker stayed the same.
     */
    var PACKAGE = "@earendil-works/pi-coding-agent";

    /** Guest path of the `pi` binary once installed. */
    var PI_BIN = "/root/node/bin/pi";

    /** Host-relative path of the binary inside the persistent HOME. */
    var PI_BIN_REL = "node/bin/pi";

    function log(msg) {
        Packages.android.util.Log.i(TAG, msg);
    }

    function warn(msg) {
        Packages.android.util.Log.w(TAG, msg);
    }

    /** Host file for a path relative to the persistent HOME. */
    function homeFile(rel) {
        return new java.io.File(ProotRuntime.getHomeDir(appContext), rel);
    }

    function markerFile() {
        return homeFile(".pi_installed");
    }

    /**
     * Whether pi is installed at the pinned spec.
     *
     * Checks the marker's recorded spec *and* that the binary is present: a marker
     * alone would mask a wiped `node/` tree, since Node lives in the same HOME.
     */
    function isInstalled() {
        var marker = markerFile();
        if (!marker.isFile()) return false;
        var recorded = "";
        try {
            recorded = String(new java.lang.String(
                Packages.java.nio.file.Files.readAllBytes(marker.toPath()), "UTF-8")).trim();
        } catch (e) {
            warn("cannot read marker: " + e);
            return false;
        }
        if (recorded !== PACKAGE) {
            log("marker records '" + recorded + "', want '" + PACKAGE + "'; reinstalling");
            return false;
        }
        if (!homeFile(PI_BIN_REL).isFile()) {
            warn("marker present but " + PI_BIN + " missing; will reinstall");
            return false;
        }
        return true;
    }

    /**
     * PATH for commands run inside the sandbox.
     *
     * `/root/node/bin` is first so the guest's `node`/`npm` — and later `pi` —
     * resolve. The rest mirrors the sandbox's normal POSIX path.
     */
    function guestPath() {
        return "/root/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
    }

    /**
     * Ensure pi is installed. Idempotent; returns true when the binary is usable.
     *
     * Blocking and network-bound: the caller runs it on a background thread.
     * [onLine] receives progress text as it arrives.
     */
    function ensure(onLine) {
        var say = (typeof onLine == "function") ? onLine : function () { };

        if (isInstalled()) {
            log("pi already installed");
            say("pi already installed", false);
            return true;
        }

        say("installing pi — this runs once and may take a few minutes", false);

        // A single shell script: `runOnce` runs it as `bash -lc <script>`, so this
        // is real shell syntax, not an argv array.
        //
        // The pre-clean is not optional. `npm install -g` creates
        // `/root/node/bin/pi` as a symlink owned by **root** (the sandbox runs as
        // fake root), and:
        //
        //   - if an install is interrupted (network drop, app killed), that symlink
        //     survives while the package directory does not;
        //   - npm then refuses to overwrite it:
        //         npm error code EEXIST
        //         npm error path /root/node/bin/pi
        //         npm error EEXIST: file already exists
        //   - and the host **cannot** delete it: unlink from outside gives
        //     "Permission denied", because the file belongs to root and the app is
        //     an untrusted_app. Only proot (which is fake root inside) can remove it.
        //
        // So the recovery has to happen inside this script, or an interrupted
        // install would be permanently stuck for the user.
        var script = "export PATH=" + guestPath() + "; "
            + "cd /root; "
            + "rm -f /root/node/bin/pi; "
            // `--ignore-scripts` matches upstream's documented install and avoids
            // running dependency lifecycle scripts during an unattended install.
            + "npm install -g --ignore-scripts " + PACKAGE;
        var code;
        try {
            code = ProotRuntime.runOnce(appContext, "pi-install", script, function (line, isError) {
                log((isError ? "[err] " : "") + line);
                say(line, isError === true);
            });
        } catch (e) {
            warn("install failed: " + e);
            say("pi install failed: " + e, true);
            return false;
        }

        // Verify on the host before writing the marker: npm can exit 0 having
        // installed nothing useful, and a marker over a broken tree would surface
        // much later as a confusing exec failure inside the TUI.
        if (!homeFile(PI_BIN_REL).isFile()) {
            warn("npm exited " + code + " but " + PI_BIN + " is missing");
            say("pi binary missing after install (npm exit " + code + ")", true);
            return false;
        }

        try {
            var w = new java.io.FileWriter(markerFile());
            w.write(PACKAGE + "\n");
            w.close();
        } catch (e) {
            warn("cannot write marker: " + e);
            // Not fatal: pi is installed and usable; it will just be re-checked
            // (and re-installed) next time, which is safe but slow.
        }

        log("pi installed at " + PI_BIN);
        say("pi installed", false);
        return true;
    }

    return {
        PACKAGE: PACKAGE,
        PI_BIN: PI_BIN,
        isInstalled: isInstalled,
        ensure: ensure,
        guestPath: guestPath
    };
})();
