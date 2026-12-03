// rhinoapp-src/logging/host/capture.js
//
// The privileged half of log capture: it runs inside Shizuku's UserService, where `logcat` works.
//
// ## Why this is a UserService and not `rish`
//
// Measured on the reference device, three facts settled it:
//
//   * the app process is `u:r:untrusted_app_27`, and `logcat` there exits 0 with **zero bytes** — SELinux filters
//     `/dev/socket/logdr`, so there is no in-app path to logcat at all;
//   * a Shizuku UserService runs as `u:r:su:s0`, where `logcat` prints normally (probe report:
//     `logcatExitCode: 0`, `logcatShort: "--------- beginning of main"`);
//   * `rish` reaches the same identity, but through a **broadcast fallback** that a frozen Shizuku manager eats —
//     measured: "socket exists but nothing is listening (stale node)" followed by "the Shizuku manager app is
//     frozen, so no command ran".
//
// `rish` also spawns a JVM per command. Capture is one long-lived read, so the binder transport is the right one:
// one binding, a stream, and `subscribe` to deliver it.
//
// ## The contract
//
// `main(host, argsJson)` registers operations with `host.expose(name, fn)`. The **return value is ignored** —
// measured: returning an object bound fine (`handle=1`) and every `invoke` answered null.
//
// Operations:
//   status  {}                                         -> {running, bytes, file}
//   start   {path, tags: [...]}                        -> {ok} | {ok:false, reason}
//   stop    {}                                         -> {ok, bytes}
//   tail    {lines}                                    -> {text}   (for the app's own preview)
//
// Events (via `host.emit`):
//   line    {text}     one captured line
//   exit    {code}     logcat ended on its own

var capture = (function () {

    /**
     * Tag prefix identifying a session's writer in its own argv.
     *
     * A tag nobody logs under: `-s` treats it like any other filter, so it selects nothing and changes no output,
     * but it puts a unique string in the process's command line. That is the only handle `reapOrphans` and
     * `stopTree` have, because `redirectOutput(File)` leaves the output path out of the argv entirely.
     */
    var MARKER_PREFIX = "__polyquine_capture_";

    /** The current session's marker, once `start` has built one. */
    var sessionMarker = null;

    /**
     * A token unique to this session, used in the marker tag and as the file's discriminator.
     *
     * Time-based rather than random: two sessions cannot start in the same millisecond (the file name would collide
     * first, and that is a real error worth seeing), and a timestamp is legible in `ps` when debugging a leftover.
     */
    function sessionToken() {
        try {
            return String(new java.util.Date().getTime());
        } catch (e) {
            return "0";
        }
    }

    /** The privileged host, set by main. mit on it is how lines reach the app. */
    var host = null;

    /** The running `logcat` process, or null. */
    var proc = null;

    /** Where it writes. Kept so `status` can report the size without a second source of truth. */
    var outFile = null;

    function s(v) {
        return String(v == null ? "" : v);
    }

    /**
     * Start a capture.
     *
     * `logcat` runs **without** `-d`, so it streams until stopped. Its output goes through a reader thread rather
     * than being redirected to the file directly, because the same lines are what `line` events carry: a
     * `>` redirect would put them on disk and nowhere else, leaving the app with no live view.
     */
    function start(args) {
        if (proc != null) {
            return JSON.stringify({ ok: true, already: true });
        }
        var path = s(args && args.path);
        var tags = (args && args.tags) || [];
        if (path.length === 0) {
            return JSON.stringify({ ok: false, reason: "no output path" });
        }
        var spec = [];
        for (var i = 0; i < tags.length; i++) {
            spec.push(s(tags[i]) + ":V");
        }
        if (spec.length === 0) {
            // No tags is a misconfiguration, not "capture everything": an unfiltered stream would flood the file
            // and push out the retained ones.
            return JSON.stringify({ ok: false, reason: "empty tag list" });
        }

        // `-v threadtime`: a log without timestamps and pids cannot be lined up against anything else.
        // `-s`: tag filtering is cross-process, which is what keeps WebView's `chromium` lines — `--pid` would
        // drop them, because WebView renders in its own process (measured 30723 against the app's 30654).
        //
        // **`redirectOutput(File)` on `logcat` itself, with no shell.** Two earlier forms failed, both for the same
        // underlying reason — the process this handle refers to was not the one holding the file:
        //
        //   1. A `BufferedReader` on a `java.lang.Thread`, so `line` events could be emitted. Impossible here:
        //      `app_process` cannot build a `Runnable` — measured, `UnsupportedOperationException: can't load this
        //      type of class file` from `JavaAdapter.loadAdapterClass`.
        //   2. `sh -c 'logcat ... > file'`. The handle was the **shell**, so `destroy()` killed `sh` and left
        //      `logcat` writing as an orphan — measured, `stop` reported 23616 bytes and the file kept growing to
        //      25915. `pkill -f <path>` was added to chase it and did not reliably match either.
        //
        // Redirecting the process's own stdout fixes it at the source: the handle **is** `logcat`, so `destroy()`
        // ends the writer, and there is no shell to quote for and no second process to find.
        // **A marker tag in the argv, so this session's writer can be found again.**
        //
        // Measured, and it makes path matching useless: a logcat started with `redirectOutput(File)` has an argv of
        //
        //   logcat -v threadtime -s AppManifest:V ... chromium:V
        //
        // — the output path is shell syntax, not an argument, so `pkill -f <log path>` matches **nothing**. That is
        // why the first `reapOrphans` silently did nothing: the orphan it was meant to kill had no path in its
        // command line. The marker makes the process identifiable by its own argv instead. `-s` accepts any tag, and
        // a tag nothing logs under simply never matches, so this costs nothing and changes no captured line.
        var marker = MARKER_PREFIX + sessionToken();
        sessionMarker = marker;
        var base = ["/system/bin/logcat", "-v", "threadtime", "-s", marker + ":V"];
        var parts = [];
        for (var k = 0; k < base.length; k++) parts.push(base[k]);
        for (var m = 0; m < spec.length; m++) parts.push(spec[m]);
        // **Wrapped in a guard, because nothing inside this process can clean up after its own death.**
        //
        // Measured:
        //
        //   kill -9 <app main pid>
        //     t+250 ms  UserService = Z (zombie)      <- SIGKILLed
        //     t+500 ms  UserService = gone
        //     t+3000 ms logcat = alive, ppid 1, still writing to the capture file
        //
        // Shizuku kills the UserService with SIGKILL, so neither `onDestroy` nor a shell `trap` runs (measured
        // separately: SIGTERM fires the trap and takes the child with it; SIGKILL bypasses it). A Java thread is
        // no better — it lives *in* the process that dies first.
        //
        // So the writer is started by a guard loop: it polls for the app's main pid and, when that disappears,
        // kills `logcat` and exits. The guard is a child of this process, but it does not need a parent to act.
        var argv = guardArgv(selfPackage(), parts);

        try {
            outFile = new java.io.File(path);
            var parent = outFile.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();

            // `false` = truncate: the file is new for this session, and doing it explicitly keeps `status` honest
            // from its first call instead of reporting a previous file's size.
            var f0 = new java.io.FileOutputStream(outFile, false);
            f0.close();

            var pb = new java.lang.ProcessBuilder(argv);
            pb.redirectErrorStream(true);
            pb.redirectOutput(outFile);
            proc = pb.start();
            return JSON.stringify({ ok: true, file: path, tags: spec.length, guarded: true });
        } catch (e) {
            proc = null;
            return JSON.stringify({ ok: false, reason: s(e) });
        }
    }

    /**
     * `sh -c '<guard>' sh <appPid> <logcat> <args...>`
     *
     * Inline rather than a separate file: it is short enough to read here, and a file would need a path this
     * process cannot derive reliably (Rhino has no `__FILE__`), which would be a second source of truth for
     * something already known.
     *
     * `$1` is the app main pid and `$@` from `$2` is the logcat argv, so no tag name needs quoting.
     */
    function guardArgv(pkg, logcatParts) {
        var appPid = mainProcessPid(pkg);
        // `-c` because the guard is a `while` loop; without it the `$(...)` would be read as a command.
        var guard = ""
            + "APP=$1; PKG=$2; shift 2; "
            // Without a pid the guard cannot tell "app still here" from "app gone", so it runs the writer unguarded
            // and says so — better a leak that is announced than a guard waiting forever on pid 0.
            + "if [ \"$APP\" = \"0\" ]; then echo 'guard: no app pid, running unguarded' >&2; exec \"$@\"; fi; "
            + "\"$@\" & L=$!; "
            // **`kill -0` alone is not enough**: a pid is reused, so a recycled `$APP` would read as "the app is
            // still here" forever and the writer would never stop. The cmdline is what distinguishes them, and it is
            // also what `mainProcessPid` used to pick this pid, so the two agree by construction.
            + "alive() { [ -r \"/proc/$1/cmdline\" ] || return 1; "
            + "c=$(tr '\\0' '\\n' < \"/proc/$1/cmdline\" 2>/dev/null | head -1); "
            + "[ \"$c\" = \"$PKG\" ]; }; "
            // 2 s: one read of /proc/<pid>/cmdline per tick, not measurable next to logcat itself.
            + "while alive \"$APP\"; do sleep 2; done; "
            + "kill -9 \"$L\" 2>/dev/null; "
            + "echo 'guard: app gone, writer stopped' >&2; "
            + "exit 0";
        var parts = ["/system/bin/sh", "-c", guard, "sh", String(appPid), pkg];
        for (var i = 0; i < logcatParts.length; i++) parts.push(String(logcatParts[i]));
        return javaArgv(parts);
    }

    /**
     * This package's name, from this process's own cmdline (`<pkg>:logging` -> `<pkg>`).
     *
     * Taken from the running process rather than from the capture path, so it is available before the log file
     * exists.
     */
    function selfPackage() {
        try {
            var cmd = readCmdline("self");
            var cut = cmd.indexOf(":");
            return cut < 0 ? cmd : cmd.substring(0, cut);
        } catch (e) {
            return "";
        }
    }

    /**
     * The pid of the app's **main** process, or 0.
     *
     * Matching the package name alone would find this UserService — it is the same package with a `:logging`
     * suffix — and the guard would then wait for its own process instead of the app's. The main process's cmdline
     * is exactly the package name; anything with a `:` suffix is a subprocess.
     */
    function mainProcessPid(pkg) {
        try {
            if (pkg.length === 0) return 0;
            var entries = new java.io.File("/proc").list();
            if (entries == null) return 0;
            for (var i = 0; i < entries.length; i++) {
                var name = s(entries[i]);
                if (!isDigits(name)) continue;
                if (readCmdline(name) === pkg) return Number(name);
            }
        } catch (e) {
            // 0 means "cannot monitor"; `guardArgv` handles that explicitly rather than pretending.
        }
        return 0;
    }

    function isDigits(t) {
        if (t.length === 0) return false;
        for (var i = 0; i < t.length; i++) {
            var c = t.charAt(i);
            if (c < "0" || c > "9") return false;
        }
        return true;
    }

    /** The first NUL-terminated field of `/proc/<pid>/cmdline`, where `pid` may be the literal `self`. */
    function readCmdline(pid) {
        try {
            var r = new java.io.BufferedReader(new java.io.InputStreamReader(
                new java.io.FileInputStream("/proc/" + pid + "/cmdline"), "UTF-8"));
            var sb = "";
            var ch = r.read();
            while (ch !== -1 && ch !== 0) {
                sb += String.fromCharCode(ch);
                ch = r.read();
            }
            r.close();
            return s(sb);
        } catch (e) {
            return "";
        }
    }

    /**
     * Kill this session's writer, and the guard that supervises it.
     *
     * Matched by the **marker tag in the argv**, not by the output path: `redirectOutput(File)` keeps the path out
     * of the command line entirely, so a path pattern matches nothing — measured, that is exactly why the first
     * `stopTree` and `reapOrphans` were silent no-ops.
     *
     * `-9` because the guard sits in `sleep 2`; a `TERM` would be handled at the next wake-up, which is the one
     * place a polite signal is slower without being safer.
     */
    function stopTree() {
        try {
            if (sessionMarker == null) return;
            killByMarker(sessionMarker);
        } catch (e) {
            // Not fatal: the capture is over either way, and the size is measured from disk.
        }
    }

    /**
     * Kill this app's capture writers that a previous UserService left behind.
     *
     * **Runs when the handler loads, not when a capture starts.** That is the difference the first version got
     * wrong: it reaped on `start`, which made a *new* session responsible for an *old* session's leftovers, and
     * only — ever — if the user happened to press Start again. A user who never reopens the app would leave the
     * writer running forever, and the reap would look like it worked because nothing ever asked it to.
     *
     * Loading is the right moment because it is the UserService's own birth: Shizuku starts this process fresh for
     * a new binding, so anything matching this app's markers at that point cannot belong to a live session.
     *
     * Scoped by the marker **prefix**, so it reaches every `__polyquine_capture_*` in any process's argv. The
     * prefix is reserved to this app and `sessionToken` never emits it as a plain tag, so it cannot match another
     * tool's logcat.
     */
    function reapOrphans() {
        try {
            killByMarker(MARKER_PREFIX);
        } catch (e) {
            // Never fatal: failing to reap must not stop this UserService from serving a capture.
        }
    }

    /**
     * `pkill -9 -f <needle>`, and report what it did.
     *
     * The exit code is logged because `pkill` answers 1 for "matched nothing", which is the *normal* answer for
     * `reapOrphans` — without the line, "reaped nothing" and "the reap did not run" look identical in the log, and
     * that ambiguity is what hid the path-matching bug.
     */
    function killByMarker(needle) {
        var argv = javaArgv(["/system/bin/sh", "-c",
            "pkill -9 -f \"" + needle + "\" 2>/dev/null; "
            + "echo \"reap: " + needle + " -> exit $?\" >&2; true"]);
        var p = new java.lang.ProcessBuilder(argv).redirectErrorStream(true).start();
        p.waitFor();
    }

    /**
     * Stop the writer.
     *
     * Two steps, and both are needed: `stopTree` reaches the guard **and** `logcat` by marker, while
     * `proc.destroy()` is the handle we hold. Matching removal only — the handle is what makes this immediate
     * rather than waiting for the guard's 2 s tick.
     */
    function stop() {
        var bytes = 0;
        try { if (outFile != null && outFile.exists()) bytes = Number(outFile.length()); } catch (e) { }

        stopTree();
        if (proc != null) {
            try { proc.destroy(); } catch (e) { }
            proc = null;
        }

        // Re-measured after the kill: a size read before it would under-report by whatever arrived in between.
        try { if (outFile != null && outFile.exists()) bytes = Number(outFile.length()); } catch (e) { }
        return JSON.stringify({ ok: true, bytes: bytes });
    }

    /**
     * Current state.
     *
     * Size comes from the file rather than the writer, so it is right for either layer and needs no call into the
     * privileged side. `isAlive()` rather than a null check on the handle: the guard can exit on its own and leave
     * a non-null handle, which would read as "capturing" over a file that has stopped growing.
     */
    function status() {
        var bytes = 0;
        try { if (outFile != null && outFile.exists()) bytes = Number(outFile.length()); } catch (e) { }
        var alive = false;
        try { alive = proc != null && proc.isAlive(); } catch (e) { alive = proc != null; }
        return JSON.stringify({
            running: alive,
            bytes: bytes,
            file: outFile != null ? s(outFile.getName()) : null,
            marker: sessionMarker
        });
    }

    /** The last N lines of the file, for a preview without pulling the whole capture across the binder. */
    function tail(args) {
        var want = Number((args && args.lines) || 20);
        try {
            if (outFile == null || !outFile.exists()) return JSON.stringify({ text: "" });
            var reader = new java.io.RandomAccessFile(outFile, "r");
            var len = Number(reader.length());
            // Read at most 8 KB back: enough for a screenful, bounded so a large file does not cross in one call.
            var from = Math.max(0, len - 8192);
            reader.seek(from);
            var chunk = new java.io.ByteArrayOutputStream();
            var b = reader.read();
            while (b !== -1) {
                chunk.write(b);
                b = reader.read();
            }
            reader.close();
            var text = s(chunk.toString("UTF-8"));
            var lines = text.split("\n");
            var keep = lines.slice(Math.max(0, lines.length - want));
            return JSON.stringify({ text: keep.join("\n") });
        } catch (e) {
            return JSON.stringify({ text: "", error: s(e) });
        }
    }

    /**
     * What the privileged side can actually do, as one JSON object.
     *
     * This is the measurement the whole feature rests on, and it lives **in the same handler as the capture** rather
     * than in a separate probe file. Two files meant the layer check called `report` on whatever had been loaded,
     * and once the capture handler was the one loaded, every start failed with `'report' is not exposed` — a
     * one-operation mismatch that read like a missing feature. One handler, one set of operations.
     *
     * The fields are chosen so a failure is diagnosable without a second experiment:
     *   uid             who this process is — `uid=0(root)` means the layer is real
     *   domain          its SELinux domain; `u:r:su:s0` is why logcat works here and not in the app
     *   logdrListable   whether `/dev/socket/logdr` can even be stat-ed
     *   logcatShort     the first line logcat prints (`--------- beginning of main` when it works)
     *   logcatExitCode  0 with empty output is the silent-failure shape this app exists to avoid
     */
    function report() {
        return JSON.stringify({
            uid: runFirst("id"),
            domain: readFile("/proc/self/attr/current"),
            logdrListable: listable("/dev/socket/logdr"),
            logcatShort: runFirst("logcat -d -t 2"),
            logcatExitCode: runExitCode("logcat -d -t 2")
        });
    }

    /**
     * A JS array as a Java `String[]`.
     *
     * `ProcessBuilder` takes `String[]`, and a Rhino array built by concatenation holds `ConsString`, which it
     * rejects with `ArrayStoreException`. Every process spawn in this app goes through here so that fact is stated
     * once rather than re-learned at each call site.
     */
    function javaArgv(parts) {
        var out = java.lang.reflect.Array.newInstance(java.lang.String, parts.length);
        for (var i = 0; i < parts.length; i++) {
            out[i] = new java.lang.String(String(parts[i]));
        }
        return out;
    }
    /** A command's first non-empty line, or a marker saying why there was none. */
    function runFirst(cmd) {
        try {
            var proc = new java.lang.ProcessBuilder(javaArgv(["/system/bin/sh", "-c", cmd])).redirectErrorStream(true).start();
            var out = readAll(proc.getInputStream());
            proc.waitFor();
            var lines = out.split("\n");
            for (var i = 0; i < lines.length; i++) {
                var t = String(lines[i]).replace("\r", "");
                if (t.length > 0 && t.indexOf("WARNING") !== 0) return t;
            }
            return "(no output)";
        } catch (e) {
            return "(failed: " + e + ")";
        }
    }

    /** Exit code alone, because "printed nothing" and "was refused" both look empty. */
    function runExitCode(cmd) {
        try {
            var proc = new java.lang.ProcessBuilder(javaArgv(["/system/bin/sh", "-c", cmd])).redirectErrorStream(true).start();
            readAll(proc.getInputStream());
            return Number(proc.waitFor());
        } catch (e) {
            return -1;
        }
    }

    /** Whether the socket node can be stat-ed at all — the cheap half of the permission question. */
    function listable(path) {
        try {
            return new java.io.File(path).exists();
        } catch (e) {
            return false;
        }
    }

    function readFile(path) {
        try {
            var r = new java.io.BufferedReader(new java.io.InputStreamReader(
                new java.io.FileInputStream(path), "UTF-8"));
            var line = r.readLine();
            r.close();
            return line == null ? "" : String(line);
        } catch (e) {
            return "(failed: " + e + ")";
        }
    }

    function readAll(stream) {
        var sb = new java.lang.StringBuilder();
        var r = new java.io.BufferedReader(new java.io.InputStreamReader(stream));
        var line = r.readLine();
        while (line != null) {
            sb.append(String(line)).append("\n");
            line = r.readLine();
        }
        try { r.close(); } catch (e) { }
        return String(sb.toString());
    }

    // `reapOrphans` is exported because `main` runs **outside** this IIFE: a function declared in here is not a
    // global, so calling it from `main` throws `ReferenceError` at load time — measured, and it took the whole
    // handler down with it (the layer then looked unavailable rather than the script being wrong).
    return { start: start, stop: stop, status: status, tail: tail, report: report, reapOrphans: reapOrphans };
})();

/**
 * Register the operations. `host.expose` is the contract; a returned object is ignored.
 */
function main(hostObj, argsJson) {
    host = hostObj;

    // **Reap at load, not at start.** This handler loading means Shizuku just started a fresh UserService, so any
    // `__polyquine_capture_*` still running belongs to a session that is already over — a guard that was killed by
    // hand, or a writer from a build that predates the guard. Doing it here keeps a new capture from inheriting the
    // job, and covers the case where the user never presses Start again.
    capture.reapOrphans();

    host.expose("start", function (argsJson) { return capture.start(parse(argsJson)); });
    host.expose("stop", function (argsJson) { return capture.stop(); });
    host.expose("status", function (argsJson) { return capture.status(); });
    host.expose("tail", function (argsJson) { return capture.tail(parse(argsJson)); });
    // Capability check, same handler: see `report` for why it is not a separate file.
    host.expose("report", function (argsJson) { return capture.report(); });
}

/** `invoke` hands over a parsed object on some paths and a JSON string on others; accept both. */
function parse(argsJson) {
    if (argsJson == null) return {};
    if (typeof argsJson === "object") return argsJson;
    try { return JSON.parse(String(argsJson)); } catch (e) { return {}; }
}
