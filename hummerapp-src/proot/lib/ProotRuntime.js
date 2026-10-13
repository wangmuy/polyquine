// ProotRuntime.js
// The proot sandbox runtime, in script. Replaces the host-side Kotlin
// `PRootLoader` + `PRootRuntime` so the launcher's `src/main` keeps only the
// Hummer loader and the Rhino scripted-component framework.
//
// Everything here is plain `Packages.*` calls into Android/JDK APIs; the only
// non-trivial part, gzipped-tar extraction of the rootfs, is delegated to
// TarHelper (loaded ahead of this file, same scope).
//
// Layout produced under the app's private storage:
//
//   files/proot/
//     proot              # static arm64 binary, exec bit set on every launch
//     rootfs/            # extracted Debian rootfs (bin/bash must be executable)
//     proot_tmp/         # PROOT_TMP_DIR
//     resolv.conf        # optional, bind-mounted to /etc/resolv.conf
//     bind-mounts.sh     # BIND=(...) array read when building the command
//     .staged            # idempotency marker
//   files/proot_home/    # persistent HOME, bind-mounted as /root
//
// Assets come from this Hummer app's own asset root
// (`hummerapp-src/proot/assets/proot`), i.e. from the extracted app directory at
// `files/hummerapps/proot/assets/proot`. That keeps the sandbox self-contained:
// nothing proot-related lives in the launcher's own assets.

var ProotRuntime = (function () {

    var TAG = "ProotRuntime";

    var PROOT_DIR = "proot";
    var PROOT_HOME_DIR = "proot_home";
    var ROOTFS_DIR = "rootfs";
    var PROOT_TMP_DIR = "proot_tmp";
    var STAGED_MARKER = ".staged";
    var PROOT_BIN = "proot";
    var ROOTFS_ASSET = "rootfstargz";
    var BIND_MOUNTS = "bind-mounts.sh";

    function log(msg) {
        Packages.android.util.Log.d(TAG, msg);
    }

    function warn(msg) {
        Packages.android.util.Log.w(TAG, msg);
    }

    function err(msg) {
        Packages.android.util.Log.e(TAG, msg);
    }

    // ------------------------------------------------------------------ paths

    function getProotDir(ctx) {
        return new java.io.File(ctx.getFilesDir(), PROOT_DIR);
    }

    function getProotFile(ctx) {
        return new java.io.File(getProotDir(ctx), PROOT_BIN);
    }

    function getRootfsDir(ctx) {
        return new java.io.File(getProotDir(ctx), ROOTFS_DIR);
    }

    function getHomeDir(ctx) {
        return new java.io.File(ctx.getFilesDir(), PROOT_HOME_DIR);
    }

    function getProotTmpDir(ctx) {
        return new java.io.File(getProotDir(ctx), PROOT_TMP_DIR);
    }

    function getStagedMarker(ctx) {
        return new java.io.File(getProotDir(ctx), STAGED_MARKER);
    }

    /**
     * Where this app's sandbox assets land after `HummerAppLoader` extracts it.
     *
     * Zip entry paths are relative to the app directory with no wrapper (see the
     * CONTRACT note in app/build.gradle), and the sandbox assets are packaged
     * under `assets/proot/`, so:
     *
     *     files/hummerapps/proot/assets/proot/proot          <- the binary
     *     files/hummerapps/proot/assets/proot/rootfstargz    <- the rootfs
     *
     * (`ctx.getAssets()` would be the alternative, but the app's files are what
     * `PRootLoader`-era code and the staging marker already work against, and a
     * plain path keeps `File` operations simple.)
     */
    function getAssetRoot(ctx) {
        var appDir = new java.io.File(
            new java.io.File(ctx.getFilesDir(), "hummerapps"), "proot");
        return new java.io.File(appDir, "assets/proot");
    }

    // -------------------------------------------------------------- utilities

    /** Coerce to a real java.lang.String (a JS-generated ConsString cannot be
     * stored into String[] — ProcessBuilder's argv — and throws). */
    function s(v) {
        return String(v);
    }

    /**
     * Length of a Java array from script.
     *
     * A Java array has no JS `length`: Rhino resolves `.length` to nothing useful
     * (a Java `String` exposes `length()` as a *method*), so `arr.length` silently
     * yields a function and every `i < arr.length` loop is skipped. Always go
     * through java.lang.reflect.Array.
     */
    function arrayLength(arr) {
        return arr == null ? 0 : java.lang.reflect.Array.getLength(arr);
    }

    /** Length of a Java String/CharSequence as a real number. */
    function strLength(s) {
        return s == null ? 0 : String(s).length;
    }

    function deleteRecursively(file) {
        if (file.isDirectory()) {
            var kids = file.listFiles();
            if (kids != null) {
                var n = arrayLength(kids);
                for (var i = 0; i < n; i++) deleteRecursively(kids[i]);
            }
        }
        return file.delete();
    }

    /** Copy [input] to [dest], closing both. */
    function copyToFile(input, dest) {
        var out = new java.io.FileOutputStream(dest);
        try {
            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
            var n;
            while ((n = input.read(buf)) > 0) out.write(buf, 0, n);
        } finally {
            out.close();
            input.close();
        }
    }

    /** Open an asset from this app's asset root, or null when absent. */
    function openAsset(name) {
        var f = new java.io.File(getAssetRoot(appContext), name);
        if (f.isFile()) {
            return new java.io.FileInputStream(f);
        }
        return null;
    }

    /**
     * Open the packaged app archive itself (`assets/hummerapps/proot.zip`).
     *
     * It lives inside the APK, not under filesDir — `HummerAppLoader` extracts
     * entries *out* of it, so the archive is only reachable through
     * `AssetManager`. Reading it as a stream keeps the ~28 MB rootfs entry
     * inside the APK instead of duplicating it into app storage.
     */
    function openAppZip() {
        try {
            var assets = appContext.getAssets();
            return new java.util.zip.ZipInputStream(
                new java.io.BufferedInputStream(assets.open("hummerapps/proot.zip"), 65536));
        } catch (e) {
            warn("cannot open packaged proot.zip: " + e);
            return null;
        }
    }

    /**
     * Open [entryName] from the packaged app zip, positioned at the entry's data.
     *
     * `ZipInputStream` hands back a stream that ends when the entry does, so a
     * caller can read it to EOF. (An earlier version passed a plain `File`
     * around instead, which is why a full copy of the entry had to exist on
     * disk. Streaming one entry is supported by `ZipInputStream` because
     * nothing else needs to be read while it is open.)
     *
     * Returns null when the archive is missing or has no such entry.
     */
    function openZipEntry(entryName) {
        var zis = openAppZip();
        if (zis == null) return null;
        try {
            var entry = zis.getNextEntry();
            while (entry != null) {
                if (s(entry.getName()) == entryName) {
                    return zis;   // caller reads this stream; close() closes the zip
                }
                zis.closeEntry();
                entry = zis.getNextEntry();
            }
        } catch (e) {
            warn("error scanning proot.zip for " + entryName + ": " + e);
        }
        try { zis.close(); } catch (e2) { }
        return null;
    }

    /**
     * Open an app asset, preferring the extracted copy and falling back to
     * streaming it straight out of the packaged zip.
     *
     * Use this for the small assets (the proot binary, bind-mounts.sh,
     * resolv.conf): they are a few MB at most and the extracted copy avoids
     * paying zip decompression on every launch.
     */
    function openAppAsset(name) {
        var direct = openAsset(name);
        if (direct != null) return direct;
        return openZipEntry("assets/proot/" + name);
    }

    /**
     * Open a **large** asset, preferring the packaged zip over the extracted
     * copy.
     *
     * `HummerAppLoader` extracts every zip entry to `files/hummerapps/<app>/`,
     * so the ~28 MB rootfs tarball would otherwise sit on disk purely to be read
     * once and discarded (its contents become `files/proot/rootfs`). Reading it
     * straight out of the APK's zip entry skips that copy entirely.
     *
     * The extracted copy is still honoured as a fallback, so this keeps working
     * if the zip is unavailable.
     */
    function openLargeAppAsset(name) {
        var fromZip = openZipEntry("assets/proot/" + name);
        if (fromZip != null) return fromZip;
        return openAsset(name);
    }

    // --------------------------------------------------------------- staging

    /** Marker + intact proot + executable rootfs bash. */
    function isFullyStaged(ctx) {
        if (!getStagedMarker(ctx).isFile()) return false;
        var prootOk = getProotFile(ctx).isFile();
        var bash = new java.io.File(getRootfsDir(ctx), "bin/bash");
        var rootfsOk = bash.isFile() && bash.canExecute();
        if (!prootOk || !rootfsOk) {
            warn("marker present but outputs incomplete: proot=" + prootOk + " rootfsBash=" + rootfsOk);
        }
        return prootOk && rootfsOk;
    }

    /** proot binary present and rootfs non-empty (weaker than isFullyStaged). */
    function isStaged(ctx) {
        var prootOk = getProotFile(ctx).isFile();
        var rootfs = getRootfsDir(ctx);
        var listing = rootfs.isDirectory() ? rootfs.list() : null;
        var rootfsOk = arrayLength(listing) > 0;
        return prootOk && rootfsOk;
    }

    function ensureStaged(ctx) {
        var prootDir = getProotDir(ctx);
        if (!prootDir.exists() && !prootDir.mkdirs()) {
            err("cannot create proot dir: " + prootDir);
            return;
        }
        if (isFullyStaged(ctx)) {
            log("already staged, skipping extraction");
            // The exec bit can be cleared between runs; re-assert it cheaply.
            extractProot(ctx);
            return;
        }
        extractProot(ctx);
        extractRootfs(ctx);
        extractResolvConf(ctx);
        ensureHome(ctx);
        extractBindMounts(ctx);
        ensureProotTmp(ctx);
        writeMarker(ctx);
    }

    function writeMarker(ctx) {
        try {
            var marker = getStagedMarker(ctx);
            var w = new java.io.FileWriter(marker);
            w.write("staged\n");
            w.close();
            log("wrote staging marker");
        } catch (e) {
            warn("failed to write staging marker: " + e);
        }
    }

    function extractProot(ctx) {
        var dest = getProotFile(ctx);
        if (dest.isFile()) {
            // Re-assert executability every launch: files/ can be remounted, and a
            // missing exec bit surfaces later as EACCES on forkAndExec.
            var ok = dest.setExecutable(true, false);
            log("proot already staged (" + dest.length() + " bytes); setExecutable=" + ok
                + " canExecute=" + dest.canExecute());
            return;
        }
        try {
            var src = openAppAsset(PROOT_BIN);
            if (src == null) {
                err("proot binary asset missing under " + getAssetRoot(ctx).getAbsolutePath());
                return;
            }
            copyToFile(src, dest);
            dest.setExecutable(true, false);
            log("extracted proot (" + dest.length() + " bytes); canExecute=" + dest.canExecute());
        } catch (e) {
            err("failed to extract proot: " + e);
            dest.delete();
        }
    }

    function extractRootfs(ctx) {
        var dest = getRootfsDir(ctx);
        if (dest.isDirectory()) {
            var listing = dest.list();
            if (arrayLength(listing) > 0) {
                var bash = new java.io.File(dest, "bin/bash");
                if (bash.isFile() && bash.canExecute()) {
                    log("rootfs already extracted and executable");
                    return;
                }
                // A previous extraction lost the exec bit (older builds); redo it.
                warn("rootfs bash missing/not executable; deleting and re-extracting");
                deleteRecursively(dest);
            }
        }
        if (!dest.exists() && !dest.mkdirs()) {
            err("cannot create rootfs dir: " + dest);
            return;
        }
        var start = java.lang.System.currentTimeMillis();
        try {
            // Stream the gzipped tar straight out of the packaged zip: it is
            // ~28 MB, and writing it to disk only to read it back and decompress
            // it immediately would double both the disk cost and the IO.
            var src = openLargeAppAsset(ROOTFS_ASSET);
            if (src == null) {
                err("rootfs asset missing under " + getAssetRoot(ctx).getAbsolutePath());
                return;
            }
            var summary = TarHelper.extract(src, dest);
            log("extracted rootfs in " + (java.lang.System.currentTimeMillis() - start)
                + " ms (" + summary + ")");
        } catch (e) {
            err("failed to extract rootfs; clearing " + dest + ": " + e);
            deleteRecursively(dest);
        }
    }

    function extractResolvConf(ctx) {
        var dest = new java.io.File(getProotDir(ctx), "resolv.conf");
        if (dest.isFile()) return;
        try {
            var src = openAppAsset("resolv.conf");
            if (src == null) return;   // optional
            copyToFile(src, dest);
            log("staged resolv.conf");
        } catch (e) {
            warn("failed to stage resolv.conf: " + e);
        }
    }

    function extractBindMounts(ctx) {
        var dest = new java.io.File(getProotDir(ctx), BIND_MOUNTS);
        try {
            var src = openAppAsset(BIND_MOUNTS);
            if (src == null) {
                warn("no bind-mounts.sh in assets; will use defaults");
                return;
            }
            copyToFile(src, dest);
            dest.setExecutable(true, false);
            log("staged bind-mounts.sh");
        } catch (e) {
            warn("failed to stage bind-mounts.sh: " + e);
        }
    }

    function ensureHome(ctx) {
        var home = getHomeDir(ctx);
        if (!home.exists() && !home.mkdirs()) {
            err("cannot create home dir: " + home);
        }
    }

    function ensureProotTmp(ctx) {
        var tmp = getProotTmpDir(ctx);
        if (!tmp.exists() && !tmp.mkdirs()) {
            err("cannot create proot_tmp dir: " + tmp);
        }
    }

    // ------------------------------------------------------------ argv build

    /**
     * Parse one bind entry from bind-mounts.sh: strip quotes, expand
     * `{{HOME}}`/`{{RESOLV}}`, and append `-b <target>`.
     */
    function processBindEntry(ctx, raw, command) {
        var target = s(raw).trim();
        target = target.replace(/^"/, "");
        target = target.replace(/"\s*\)?\s*$/, "");
        target = target.replace(/\)\s*$/, "");
        target = target.trim();
        if (target.length == 0) return;

        target = target.replace(/\{\{HOME\}\}/g, getHomeDir(ctx).getAbsolutePath());
        var resolv = new java.io.File(getProotDir(ctx), "resolv.conf");
        if (resolv.isFile()) {
            target = target.replace(/\{\{RESOLV\}\}/g, resolv.getAbsolutePath());
        }
        if (target.indexOf("{{") == 0 && target.lastIndexOf("}}") == target.length - 2) {
            warn("skipping unresolved BIND entry: " + target);
            return;
        }
        command.add(s("-b"));
        command.add(s(target));
    }

    /** Assemble the full proot argv for [sandboxCommand]. */
    function buildArgv(ctx, sandboxCommand) {
        var proot = getProotFile(ctx);
        var rootfs = getRootfsDir(ctx);
        var homeDir = getHomeDir(ctx);
        var prootTmp = getProotTmpDir(ctx);
        if (!prootTmp.exists()) prootTmp.mkdirs();

        var command = new java.util.ArrayList();
        command.add(s(proot.getAbsolutePath()));
        command.add(s("--link2symlink"));
        command.add(s("-r"));
        command.add(s(rootfs.getAbsolutePath()));
        command.add(s("-0"));
        command.add(s("-w"));
        command.add(s("/root"));

        var bindScript = new java.io.File(getProotDir(ctx), BIND_MOUNTS);
        if (bindScript.isFile()) {
            var lines = java.nio.file.Files.readAllLines(bindScript.toPath());
            var inBindBlock = false;
            for (var i = 0; i < lines.size(); i++) {
                var trimmed = s(lines.get(i)).trim();
                if (trimmed.length == 0 || trimmed.charAt(0) == "#") continue;

                if (!inBindBlock && (trimmed.indexOf("BIND=(") == 0 || trimmed.indexOf("BIND+=(") == 0)) {
                    inBindBlock = true;
                    // An entry may start on the same line as the opening paren.
                    var afterParen = trimmed.replace(/^BIND\+?=\(\s*"?/, "");
                    if (afterParen.charAt(0) != ")" && afterParen.length > 0) {
                        processBindEntry(ctx, afterParen, command);
                    }
                    continue;
                }
                if (!inBindBlock) continue;
                if (trimmed == ")") { inBindBlock = false; continue; }
                processBindEntry(ctx, trimmed, command);
            }
        } else {
            command.add(s("-b")); command.add(s("/dev"));
            command.add(s("-b")); command.add(s("/proc"));
            command.add(s("-b")); command.add(s("/sys"));
            command.add(s(homeDir.getAbsolutePath() + ":/root"));
        }

        // Add /linkerconfig and resolv.conf unless bind-mounts.sh already did.
        var hasLinker = false, hasResolv = false;
        for (var j = 0; j < command.size(); j++) {
            var arg = s(command.get(j));
            if (arg == "/linkerconfig") hasLinker = true;
            if (arg.indexOf("/etc/resolv.conf") >= 0) hasResolv = true;
        }
        if (!hasLinker) {
            var linkerconfig = new java.io.File("/linkerconfig");
            if (linkerconfig.isDirectory()) {
                command.add(s("-b")); command.add(s("/linkerconfig"));
            }
        }
        if (!hasResolv) {
            var resolvFile = new java.io.File(getProotDir(ctx), "resolv.conf");
            if (resolvFile.isFile()) {
                command.add(s("-b"));
                command.add(s(resolvFile.getAbsolutePath() + ":/etc/resolv.conf"));
            }
        }

        command.add(s("/bin/bash"));
        if (sandboxCommand != null) {
            for (var k = 0; k < sandboxCommand.length; k++) {
                command.add(s(sandboxCommand[k]));
            }
        }
        return command;
    }

    /** BOOTCLASSPATH of the host, needed by some binaries inside the sandbox. */
    function getBootClassPath() {
        try {
            var p = new java.lang.ProcessBuilder([s("sh"), s("-c"), s("echo " + String.fromCharCode(36) + "BOOTCLASSPATH")]);
            p.redirectErrorStream(true);
            var started = p.start();
            var rdr = new java.io.BufferedReader(new java.io.InputStreamReader(started.getInputStream()));
            var line = rdr.readLine();
            rdr.close();
            var code = started.waitFor();
            if (code == 0 && line != null && line.length > 0) {
                log("BOOTCLASSPATH=" + line);
                return line;
            }
        } catch (e) {
            warn("getBootClassPath failed: " + e);
        }
        return null;
    }

    function buildProcessBuilder(ctx, argv) {
        var prootTmp = getProotTmpDir(ctx);
        if (!prootTmp.exists()) prootTmp.mkdirs();

        var pb = new java.lang.ProcessBuilder(argv);
        pb.redirectErrorStream(false);
        var env = pb.environment();
        env.put("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/system/bin");
        env.put("HOME", "/root");
        env.put("PROOT_TMP_DIR", prootTmp.getAbsolutePath());
        env.put("TMPDIR", "/tmp");
        env.put("DEBIAN_FRONTEND", "noninteractive");
        env.remove("LD_PRELOAD");
        var bcp = getBootClassPath();
        if (bcp != null) env.put("BOOTCLASSPATH", bcp);
        pb.directory(ctx.getFilesDir());
        return pb;
    }

    // ------------------------------------------------------------- lifecycle
    //
    // The running process is parked in SingletonRegistry under a stable key, so
    // "only one sandbox ever runs" holds across Activity re-creation and across
    // the apps that use it. A registry entry is a plain holder object, not a
    // thread, so it survives as long as the process does.

    var RUNTIME_KEY = "proot-runtime";

    function registry() {
        return Packages.io.github.wangmuy.dshhumerlauncher.SingletonRegistry;
    }

    /** The live process holder, or null when no sandbox has been started. */
    function holder() {
        return registry().get(RUNTIME_KEY);
    }

    function isRunning() {
        var h = holder();
        if (h == null) return false;
        var p = h.process;
        return p != null && p.isAlive();
    }

    function stop() {
        var h = holder();
        if (h == null) return;
        var p = h.process;
        if (p != null) {
            log("stopping sandbox");
            p.destroy();
        }
        registry().remove(RUNTIME_KEY);
    }

    // ------------------------------------------------------------------ spawn

    /**
     * Stage (if needed) and start [sandboxCommand] inside the sandbox, invoking
     * [onLine] per output line and [onExit] with the exit code.
     *
     * **Both callbacks run on a background thread created here**, where Rhino is
     * entered. Nothing calls back into script from a foreign thread, which is
     * what keeps this safe without main-thread marshalling.
     */
    function start(ctx, sandboxCommand, onLine, onExit, beforeStart) {
        if (isRunning()) {
            log("sandbox already running; start() ignored");
            return;
        }
        // Fail loudly on a bad call rather than letting the worker thread throw
        // into the void: a missing callback previously meant the sandbox simply
        // never reported anything back.
        if (typeof onLine != "function") {
            throw new java.lang.IllegalArgumentException("ProotRuntime.start: onLine must be a function");
        }
        if (typeof onExit != "function") {
            throw new java.lang.IllegalArgumentException("ProotRuntime.start: onExit must be a function");
        }
        var worker = new JavaAdapter(java.lang.Runnable, {
            run: function () {
                try {
                    // Optional preparation that must not run on the UI thread
                    // (e.g. network downloads): Android throws
                    // NetworkOnMainThreadException otherwise, and this worker is
                    // the natural place for it.
                    if (typeof beforeStart == "function") {
                        beforeStart();
                    }
                    onLine("staging proot sandbox...", false);
                    ensureStaged(ctx);
                    if (!isStaged(ctx)) {
                        onLine("proot sandbox is not staged (assets/proot missing)", true);
                        onExit(-1);
                        return;
                    }
                    var argv = buildArgv(ctx, sandboxCommand);
                    // argv is a java.util.List (no JS join); build the log line by hand.
                    var pretty = "";
                    for (var i = 0; i < argv.size(); i++) {
                        if (i > 0) pretty += " ";
                        pretty += s(argv.get(i));
                    }
                    onLine("proot command: " + pretty, false);
                    var proc = buildProcessBuilder(ctx, argv).start();

                    // Publish before draining so a concurrent start() (e.g. the
                    // Activity being recreated) sees it and does not spawn twice.
                    registry().put(RUNTIME_KEY, { process: proc });

                    // Drain both streams; stderr on its own script thread.
                    var errThread = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
                        run: function () { drain(proc.getErrorStream(), true, onLine); }
                    }));
                    errThread.setDaemon(true);
                    errThread.start();

                    onLine("proot shell started", false);
                    drain(proc.getInputStream(), false, onLine);
                    var code = proc.waitFor();
                    log("sandbox exited with code " + code);
                    registry().remove(RUNTIME_KEY);
                    onExit(code);
                } catch (e) {
                    err("sandbox failed: " + e);
                    registry().remove(RUNTIME_KEY);
                    try { onLine("sandbox failed: " + e, true); } catch (e2) { }
                    try { onExit(-1); } catch (e3) { }
                }
            }
        });
        var t = new java.lang.Thread(worker);
        t.setDaemon(true);
        t.start();
    }

    function drain(stream, isError, onLine) {
        var rdr = null;
        try {
            rdr = new java.io.BufferedReader(new java.io.InputStreamReader(stream));
            var line = rdr.readLine();
            while (line != null) {
                onLine(s(line).replace(/\r+$/, ""), isError);
                line = rdr.readLine();
            }
        } catch (e) {
            warn("stream closed (" + (isError ? "stderr" : "stdout") + "): " + e);
        } finally {
            try { if (rdr != null) rdr.close(); } catch (e2) { }
        }
    }

    return {
        ensureStaged: ensureStaged,
        isStaged: isStaged,
        isFullyStaged: isFullyStaged,
        isRunning: isRunning,
        stop: stop,
        start: start,
        getHomeDir: getHomeDir,
        getProotDir: getProotDir,
        getAssetRoot: getAssetRoot
    };
})();
