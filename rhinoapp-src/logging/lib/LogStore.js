// rhinoapp-src/logging/lib/LogStore.js
//
// Where captured files live, how they are named, and what is deleted when there are too many.
//
// ## Why the files are named by start time
//
// A session is the unit a user reasons about: "the capture where the crash happened". A timestamp taken at Start
// puts the session's identity in the name, so a file is identifiable in `filemanager` without opening it.
//
// ## Why five, and why the oldest
//
// Chosen by the user. The consequence is deliberate and worth stating: a sixth session deletes the first, so a
// user who captures five times today loses yesterday's. That is why `list()` returns each file's time span and
// size — the retained window has to be visible before a session pushes out what the user still needs.
//
// ## Where the files live
//
// `/root/logs` inside the sandbox, which is `files/proot_home/logs` on the host. Both privilege layers run
// `logcat` as a sandbox command, so this is the one path both can write without a second code path.

/**
 * Log under this app's tag.
 *
 * Every lib file that logs defines its own: `ScriptedService` injects only `service` and `HostRefs`, and libs load
 * in filename order, so a later file cannot rely on an earlier one's helper. Measured consequence of getting this
 * wrong: `ReferenceError: "log" 未定义` from `goForeground` inside `onStartCommand`.
 */
function log(msg) {
    try {
        Packages.android.util.Log.i("LoggingApp", String(msg));
    } catch (e) {
    }
}
var LogStore = (function () {

    /** Guest directory for captures. Mirrors `getHomeDir(ctx)/logs`. */
    var GUEST_DIR = "/root/logs";

    /** Retained file count. Oldest deleted first. */
    var KEEP = 5;

    /** Host directory, where the UI and `filemanager` read from. */
    function dir(appContext) {
        var d = new java.io.File(ProotRuntime.getHomeDir(appContext), "logs");
        if (!d.exists()) d.mkdirs();
        return d;
    }

    /**
     * The tags to capture under, read from the generated allow-list.
     *
     * The list is generated at build time by `tools/derive-log-tags.cjs` and shipped as an asset, so it cannot
     * drift from the source declarations. If it is missing, capturing would silently produce an empty file, so
     * that case is reported rather than tolerated.
     */
    function readTagList() {
        try {
            // The app's own extracted `assets/`, not `ProotRuntime.getAssetRoot`: that one points at proot's
// assets, which is a different directory. Measured: the file is at
// `files/polyapps/logging/assets/logcat-tags.txt`, and reading the proot root reported it missing on
// every start.
            var loggingDir = new java.io.File(new java.io.File(appContext.getFilesDir(), "polyapps"), "logging");
            var f = new java.io.File(new java.io.File(loggingDir, "assets"), "logcat-tags.txt");
            if (!f.isFile()) {
                log("no logcat-tags.txt in assets; capturing every tag would flood the file");
                return ["chromium"];
            }
            var reader = new java.io.BufferedReader(new java.io.InputStreamReader(
                new java.io.FileInputStream(f), "UTF-8"));
            var tags = [];
            var line = reader.readLine();
            while (line != null) {
                var t = String(line).replace("\r", "").replace("\n", "");
                if (t.length > 0 && t.charAt(0) !== "#") tags.push(t);
                line = reader.readLine();
            }
            reader.close();
            return tags;
        } catch (e) {
            log("readTagList failed: " + e);
            return ["chromium"];
        }
    }

    /** A fresh session file, named for the moment Start was pressed. */
    function newSessionFile() {
        try {
            var stamp = timestamp();
            var f = new java.io.File(dir(appContext), "app-" + stamp + ".log");
            if (!f.exists()) f.createNewFile();
            return f;
        } catch (e) {
            log("newSessionFile failed: " + e);
            return null;
        }
    }

    /**
     * `yyyyMMdd-HHmmss` in local time.
     *
     * Built by hand rather than with `SimpleDateFormat`, because the same formatter has to be readable in
     * `filemanager` and stable across locales; a locale-dependent format would rename the same session differently
     * on a device set to another language.
     */
    function timestamp() {
        var d = new java.util.Date();
        var cal = java.util.Calendar.getInstance();
        cal.setTime(d);
        return pad(cal.get(java.util.Calendar.YEAR), 4) +
            pad(cal.get(java.util.Calendar.MONTH) + 1, 2) +
            pad(cal.get(java.util.Calendar.DAY_OF_MONTH), 2) + "-" +
            pad(cal.get(java.util.Calendar.HOUR_OF_DAY), 2) +
            pad(cal.get(java.util.Calendar.MINUTE), 2) +
            pad(cal.get(java.util.Calendar.SECOND), 2);
    }

    function pad(v, n) {
        var s = String(Number(v));
        while (s.length < n) s = "0" + s;
        return s;
    }

    /**
     * The `logcat` command line, for either layer.
     *
     * `-v threadtime` because a log without timestamps and pids cannot be lined up against anything else.
     * `-s <tag>:V ...` rather than `--pid`: WebView renders in its own process (measured 30723 against the app's
     * 30654), so pid filtering would drop exactly the chromium lines WebView debugging needs. Tag filtering is
     * cross-process.
     *
     * `outPath` is inserted verbatim, quotes included, because the two layers resolve it differently: layer 1 runs
     * the command as a host child and needs an absolute host path, while layer 2 passes a path the handler uses
     * inside its own process. Callers quote it; this function does not guess.
     */
    function logcatArgs(tags, outPath) {
        var spec = [];
        for (var i = 0; i < tags.length; i++) {
            spec.push(String(tags[i]) + ":V");
        }
        return "logcat -v threadtime -s " + spec.join(" ") + " > " + outPath + " 2>&1";
    }

    /** Captured files, newest first. */
    function list() {
        var out = [];
        try {
            var files = dir(appContext).listFiles();
            if (files == null) return out;
            for (var i = 0; i < files.length; i++) {
                var f = files[i];
                if (!f.isFile()) continue;
                if (String(f.getName()).indexOf("app-") !== 0) continue;
                out.push({
                    name: String(f.getName()),
                    file: f,
                    bytes: Number(f.length()),
                    modified: Number(f.lastModified())
                });
            }
            out.sort(function (a, b) { return b.modified - a.modified; });
        } catch (e) {
            log("list failed: " + e);
        }
        return out;
    }

    /** Delete all but the newest [KEEP]. Returns how many remain. */
    function prune() {
        var all = list();
        for (var i = KEEP; i < all.length; i++) {
            try {
                if (!all[i].file.delete()) log("could not delete " + all[i].name);
            } catch (e) {
                log("delete failed for " + all[i].name + ": " + e);
            }
        }
        return Math.min(all.length, KEEP);
    }

    /** `1.2 MB` — shown in the list so a large capture is visible before it is opened. */
    function humanSize(bytes) {
        var n = Number(bytes);
        if (n < 1024) return n + " B";
        if (n < 1024 * 1024) return Math.round(n / 102.4) / 10 + " KB";
        return Math.round(n / 104857.6) / 10 + " MB";
    }

    return {
        GUEST_DIR: GUEST_DIR,
        KEEP: KEEP,
        dir: dir,
        readTagList: readTagList,
        newSessionFile: newSessionFile,
        logcatArgs: logcatArgs,
        list: list,
        prune: prune,
        humanSize: humanSize,
        timestamp: timestamp
    };
})();
