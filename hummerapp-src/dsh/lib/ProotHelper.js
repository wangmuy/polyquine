// ProotHelper.js
// Pure-script replacement for the former Kotlin `ProotBridge`.
//
// ## Why there is no main-thread marshalling here
//
// The old bridge had to `Handler(Looper.getMainLooper()).post { ... }` every
// callback, because `PRootRuntime` invoked its lambdas from a stream-reader
// thread and a Rhino `Function` may only be called on a thread that holds a
// Rhino Context. (Measured: calling into script from a foreign thread
// deadlocks.)
//
// This helper removes the problem instead of working around it, by **inverting
// the direction**: nothing calls back into script from a foreign thread. The
// script itself starts the process and drives the blocking reads, on a
// background thread *it* created — so Rhino is entered on that thread by the
// thread's own entry point, and no cross-thread script invocation ever happens.
// That also means the UI thread is never blocked.
//
// Requires these host objects in scope:
//   appContext -> android.content.Context
//   (optional) onLine / onExit style callbacks are passed in by the caller.
//
// The Kotlin surface it uses is deliberately thin and callback-free:
//   PRootLoader.*            paths + asset staging (a Kotlin `object`)
//   PRootRuntime(context)    spawn/buildCommand + a blocking SandboxProcess
//   SingletonRegistry        one-sandbox-per-process enforcement

var ProotHelper = (function () {

    var TAG = "ProotHelper";
    var RUNTIME_KEY = "proot-runtime";

    function log(msg) {
        Packages.android.util.Log.d(TAG, msg);
    }

    function warn(msg) {
        Packages.android.util.Log.w(TAG, msg);
    }

    function err(msg) {
        Packages.android.util.Log.e(TAG, msg);
    }

    /** Coerce to a real java.lang.String.
     *
     * A JS string built by concatenation is a Rhino ConsString, which cannot be
     * stored into a String[] (ProcessBuilder's command list) — Rhino throws
     * ArrayStoreException. Always pass arguments through this. */
    function s(value) {
        return String(value);
    }

    /** Stage the dsh startup script into the sandbox HOME, with asset fallback. */
    function ensureStartDshStaged() {
        var dest = new java.io.File(
            Packages.io.github.wangmuy.dshhumerlauncher.PRootLoader.getHomeDir(appContext),
            "startDsh.sh");
        var parent = dest.getParentFile();
        if (parent != null) parent.mkdirs();
        try {
            var extracted = new java.io.File(
                new java.io.File(appContext.getFilesDir(), "hummerapps/dsh"), "startDsh.sh");
            var src = extracted.isFile()
                ? new java.io.FileInputStream(extracted)
                : appContext.getAssets().open("dsh/startDsh.sh");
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
            log("staged startDsh.sh to " + dest.getAbsolutePath());
        } catch (e) {
            warn("no startDsh.sh available: " + e);
        }
    }

    /** The singleton PRootRuntime, created on first use. */
    function runtime(key) {
        return runtimeFor(key == null ? RUNTIME_KEY : String(key));
    }

    /**
     * Look up the runtime under [key], creating it if absent.
     *
     * Deliberately avoids `SingletonRegistry.getOrPut(key, factory)`: that takes
     * a Kotlin function type, and passing a JS closure would mean Rhino invoking
     * script from inside `ConcurrentHashMap.computeIfAbsent` on an arbitrary
     * thread. Constructing eagerly here keeps every script call on the caller's
     * thread. The class is stateless apart from its process handle, so a
     * redundant construction is harmless and the map still holds one instance.
     */
    function runtimeFor(key) {
        var registry = Packages.io.github.wangmuy.dshhumerlauncher.SingletonRegistry;
        var rt = registry.get(key);
        if (rt == null) {
            rt = new Packages.io.github.wangmuy.dshhumerlauncher.PRootRuntime(appContext);
            registry.put(key, rt);
        }
        return rt;
    }

    function isRunning(key) {
        var rt = Packages.io.github.wangmuy.dshhumerlauncher.SingletonRegistry
            .get(key == null ? RUNTIME_KEY : String(key));
        return rt != null && rt.isRunning();
    }

    function stop(key) {
        var rt = Packages.io.github.wangmuy.dshhumerlauncher.SingletonRegistry
            .get(key == null ? RUNTIME_KEY : String(key));
        if (rt != null) rt.stop();
    }

    /**
     * Run [command] in the sandbox, streaming output to [onLine] and reporting
     * exit to [onExit].
     *
     * **Both callbacks are invoked on the background thread this function
     * creates**, where Rhino is entered. Callers must not assume the main
     * thread: touch views via a captured `Runnable` posted with
     * `activity.runOnUiThread` / `View.post`, which is what DshWebViewActivity
     * does. Keeping them here (instead of on the UI thread) is deliberate: the
     * sandbox emits output in bursts, and batching happens naturally because the
     * reader loop yields to JS between lines.
     *
     * No-op when a sandbox is already running, so "only one ever" holds across
     * Activity re-creation.
     *
     * @param command argv to run after /bin/bash, e.g. ["/root/startDsh.sh"]
     * @param onLine  function(line, isError)
     * @param onExit  function(code)
     * @param key     singleton key, default "proot-runtime"
     */
    function start(command, onLine, onExit, key) {
        var k = key == null ? RUNTIME_KEY : String(key);
        var rt = runtimeFor(k);
        if (rt.isRunning()) {
            log("sandbox already running; start() ignored");
            return;
        }

        var argv = [];
        for (var i = 0; i < command.length; i++) argv.push(s(command[i]));

        var worker = new JavaAdapter(java.lang.Runnable, {
            run: function () {
                var proc = null;
                try {
                    proc = rt.spawn(argv);
                    log("sandbox spawned: " + argv.join(" "));

                    // Two drain threads would need callbacks again; instead read
                    // stdout on this thread and stderr on a second JS thread.
                    var errThread = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
                        run: function () {
                            drain(proc.stderr(), true, onLine, proc);
                        }
                    }));
                    errThread.setDaemon(true);
                    errThread.start();

                    onLine("proot shell started", false);
                    drain(proc.stdout(), false, onLine, proc);

                    var code = proc.waitFor();
                    log("sandbox exited with code " + code);
                    onExit(code);
                } catch (e) {
                    // Anything thrown here would otherwise vanish with the thread.
                    err("sandbox worker failed: " + e);
                    try { onLine("sandbox worker failed: " + e, true); } catch (e2) { }
                    try { onExit(-1); } catch (e3) { }
                }
            }
        });
        var t = new java.lang.Thread(worker);
        t.setDaemon(true);
        t.start();
    }

    /** Read [reader] to EOF, forwarding each line to [onLine]. Runs in JS. */
    function drain(reader, isError, onLine, proc) {
        try {
            var line = reader.readLine();
            while (line != null) {
                // apt/debian progress uses \r; trim it like the host used to.
                onLine(s(line).replace(/\r+$/, ""), isError);
                line = reader.readLine();
            }
        } catch (e) {
            // A destroyed process closes its streams; that is not an error.
            warn("stream closed (" + (isError ? "stderr" : "stdout") + "): " + e);
        } finally {
            try { reader.close(); } catch (e2) { }
        }
    }

    return {
        RUNTIME_KEY: RUNTIME_KEY,
        ensureStartDshStaged: ensureStartDshStaged,
        isRunning: isRunning,
        stop: stop,
        start: start
    };
})();
