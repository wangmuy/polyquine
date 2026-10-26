// lib/ShizukuHelper.js
// Obtain and use Shizuku's privilege, and expose it to the sandbox as a CLI.
//
// ## Why the client is taken from the installed Shizuku package
//
// The privileged client is `rish`: an 882-byte shell script plus `rish_shizuku.dex`
// (59672 bytes on Shizuku 13.6.0). Both ship **inside the Shizuku APK** as
// `assets/rish` and `assets/rish_shizuku.dex`.
//
// The dex is a Shizuku build artifact that changes with Shizuku's protocol, so committing a
// copy here would silently drift from whatever the user actually has installed. It is
// therefore read out of the installed APK at runtime.
//
// **This does not need Shizuku's permission.** Reading an installed APK is an ordinary
// file read: the APK is `r--r--r--` and `/data/app` is `drwxrwx--x`, i.e. `others` hold `x`
// (traverse) but not `r` (list), and `pm path` supplies the exact path. Measured from the
// real app domain: the ZIP magic reads back as `PK 03 04` and the dex extracts intact,
// before any permission has been granted.
//
// ## Why the extracted dex must be read-only
//
// `app_process` refuses a **writable** dex: ART then wants to write its optimized output
// next to it (or into `/data/dalvik-cache`, which is root-owned) and aborts. Measured on
// this device: mode 600 -> exit 134 (`Aborted`), mode 400 -> runs. Shizuku's own `rish`
// script does the same `chmod`.
//
// ## Why `LD_LIBRARY_PATH` must stay unset
//
// Running `app_process` inside the sandbox reports
// `library "libnativeloader.so" not found`; the intuitive fix is to point
// `LD_LIBRARY_PATH` at `/apex/com.android.art/lib64`. That **segfaults** the child (exit
// 139), because the linker resolves libraries per namespace using
// `/linkerconfig/ld.config.txt` and an explicit path lets it bind mismatched copies
// (`/system`'s `app_process` against `/apex`'s `libart`). Measured with the same dex, only
// the variable differing. So this helper never sets it.

var ShizukuHelper = (function () {

    var SHIZUKU_PACKAGE = "moe.shizuku.privileged.api";
    /** Entries inside the Shizuku APK. */
    var APK_SCRIPT = "assets/rish";
    var APK_DEX = "assets/rish_shizuku.dex";
    /** Our own copy of the script (placeholder resolved), packaged in this app. */
    var OWN_SCRIPT = "assets/rish";
    /** Directory name under the persistent HOME, i.e. `/root/<DIR>` in the guest. */
    var CLIENT_DIR = "rish";
    /** Size of Shizuku 13.6.0's dex; used only to make logs/diagnostics comparable. */
    var EXPECTED_DEX_SIZE = 59672;
    /** How long to wait for Shizuku's binder before calling it absent. */
    var BINDER_TIMEOUT_MS = 4000;

    function s(v) { return String(v); }

    function log(msg) {
        Packages.android.util.Log.i("ShizukuHelper", s(msg));
    }

    /** The package's APK path, or null when Shizuku is not installed. */
    function shizukuApkPath(ctx) {
        try {
            var ai = ctx.getPackageManager().getApplicationInfo(SHIZUKU_PACKAGE, 0);
            if (ai == null || ai.sourceDir == null) return null;
            return s(ai.sourceDir);
        } catch (e) {
            // NameNotFoundException is the expected "not installed" answer.
            return null;
        }
    }

    function isInstalled(ctx) { return shizukuApkPath(ctx) != null; }

    /**
     * Extract one entry from a zip file into [dest].
     *
     * Uses `ZipInputStream` because the host side already has it, so no shell tool (and no
     * dependency on the sandbox's own `unzip`) is needed.
     */
    function extractEntry(zipPath, entryName, destFile) {
        var zis = null, out = null;
        try {
            zis = new java.util.zip.ZipInputStream(
                new java.io.BufferedInputStream(new java.io.FileInputStream(zipPath), 65536));
            var entry;
            while ((entry = zis.getNextEntry()) != null) {
                if (s(entry.getName()) === entryName) {
                    out = new java.io.FileOutputStream(destFile);
                    var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
                    var n;
                    while ((n = zis.read(buf)) > 0) out.write(buf, 0, n);
                    return true;
                }
                zis.closeEntry();
            }
            return false;
        } finally {
            if (out != null) try { out.close(); } catch (e) { }
            if (zis != null) try { zis.close(); } catch (e) { }
        }
    }

    /** `files/proot_home/rish` — already mounted into the guest as `/root/rish`. */
    function clientDir(ctx) {
        var d = new java.io.File(new java.io.File(ctx.getFilesDir(), "proot_home"), CLIENT_DIR);
        if (!d.isDirectory()) d.mkdirs();
        return d;
    }

    /**
     * Stage the client and return a result describing what happened.
     *
     * Result is an object rather than a bare boolean so the UI can name the failing stage
     * instead of showing one generic error (see the spec's self-check requirement).
     */
    function installClient(ctx) {
        var apk = shizukuApkPath(ctx);
        if (apk == null) {
            return { ok: false, stage: "package", message: "Shizuku 未安装 / not installed" };
        }

        var dir = clientDir(ctx);
        var script = new java.io.File(dir, "rish");
        var dex = new java.io.File(dir, "rish_shizuku.dex");

        // The script comes from this app's own assets: it needs the application id baked
        // in, which the upstream copy deliberately leaves as a "PKG" placeholder.
        if (!writeOwnScript(ctx, script)) {
            return { ok: false, stage: "script", message: "无法写入 rish 脚本 / cannot write the rish script" };
        }

        // The binder bridge client, next to `rish` so a shell finds both at `/root/rish/`.
        var bridgeClient = new java.io.File(dir, "rish-bridge");
        writeOwnScriptNamed(ctx, "assets/rish-bridge", bridgeClient, "rish-bridge");

        // Clear any previous copy first.
        //
        // The existing dex is deliberately mode 400, so `FileOutputStream` on it fails with
        // EACCES (measured). Unlinking works regardless of the file's own mode - it depends
        // on the *directory* being writable - so delete then write. That also keeps
        // re-extraction working after a Shizuku upgrade, which is the whole reason the dex
        // is taken from the installed package in the first place.
        if (dex.exists() && !dex.delete()) {
            log("could not delete the previous dex; attempting to overwrite anyway");
        }

        // The dex must come from the installed package, to match the installed version.
        try {
            if (!extractEntry(apk, APK_DEX, dex)) {
                return {
                    ok: false, stage: "package",
                    message: "Shizuku 包内没有 " + APK_DEX + "（版本不兼容）/ entry missing, unsupported version",
                };
            }
        } catch (e) {
            return { ok: false, stage: "package", message: "提取 dex 失败 / dex extraction failed: " + e };
        }

        // Read-only, or app_process aborts. See the file header for the measurement.
        if (!dex.setReadOnly()) {
            // setReadOnly() is best-effort; verify rather than assume, because a writable
            // dex fails much later with an opaque "Aborted".
            if (dex.canWrite()) {
                return { ok: false, stage: "permissions", message: "无法将 dex 设为只读 / cannot make the dex read-only" };
            }
        }
        script.setExecutable(true, false);
        bridgeClient.setExecutable(true, false);

        log("client staged: " + dex.length() + " bytes (expected " + EXPECTED_DEX_SIZE
            + " for Shizuku 13.6.0), dir=" + dir);

        return {
            ok: true, stage: "done",
            dir: s(dir.getAbsolutePath()),
            dexSize: Number(dex.length()),
            dexSizeExpected: EXPECTED_DEX_SIZE,
            versionMatches: Number(dex.length()) === EXPECTED_DEX_SIZE,
        };
    }

    /**
     * Copy our own `rish` script, keeping it executable.
     *
     * Read from the **extracted app directory**, not `getAssets()`: an app's files are
     * packaged into `assets/hummerapps/<app>.zip` and extracted to
     * `files/hummerapps/<app>/`, so `assets/rish` does not exist as an APK asset. (Measured:
     * `getAssets().open("assets/rish")` throws `FileNotFoundException`.) `apkmodifier`
     * reads its bundled keystore the same way.
     */
    function writeOwnScript(ctx, target) {
        return writeOwnScriptNamed(ctx, OWN_SCRIPT, target, "writeOwnScript");
    }

    /** Copy one of this app's own assets into [target], keeping the executable bit. */
    function writeOwnScriptNamed(ctx, assetPath, target, tag) {
        var ins = null, out = null;
        try {
            var src = new java.io.File(
                new java.io.File(new java.io.File(ctx.getFilesDir(), "hummerapps"), "shizuku"),
                assetPath);
            if (!src.isFile()) {
                log(tag + ": source missing at " + src);
                return false;
            }
            ins = new java.io.FileInputStream(src);
            out = new java.io.FileOutputStream(target);
            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
            // `InputStream.read` is overloaded, so Rhino cannot pick `read(byte[])` from a JS
            // array ("找不到函数 read"); the 1-arg method is resolved explicitly.
            var readBuf = java.lang.Class.forName("java.io.InputStream")
                .getMethod("read", buf.getClass());
            var n;
            while (true) {
                var args = java.lang.reflect.Array.newInstance(java.lang.Object, 1);
                args[0] = buf;
                n = Number(readBuf.invoke(ins, args));
                if (!(n > 0)) break;
                out.write(buf, 0, n);
            }
            return true;
        } catch (e) {
            log(tag + " failed: " + e);
            return false;
        } finally {
            if (out != null) try { out.close(); } catch (e) { }
            if (ins != null) try { ins.close(); } catch (e) { }
        }
    }

    /** Shizuku's binder has to be present before any API call; remember it process-wide. */
    var binderAlive = false;

    function watchBinder() {
        try {
            Packages.rikka.shizuku.Shizuku.addBinderReceivedListenerSticky(
                new JavaAdapter(Packages.rikka.shizuku.Shizuku.OnBinderReceivedListener, {
                    onBinderReceived: function () { binderAlive = true; log("binder received"); }
                }));
            Packages.rikka.shizuku.Shizuku.addBinderDeadListener(
                new JavaAdapter(Packages.rikka.shizuku.Shizuku.OnBinderDeadListener, {
                    onBinderDead: function () { binderAlive = false; log("binder dead"); }
                }));
        } catch (e) {
            log("watchBinder failed: " + e);
        }
    }

    /**
     * Wait for the binder, up to [BINDER_TIMEOUT_MS].
     *
     * A missing binder is its own state, not "denied": `Shizuku.checkSelfPermission()`
     * *throws* when the service is null, so calling it early would be reported as an error
     * rather than as "not yet". Blocking here is acceptable because the caller runs on a
     * worker thread (the same rule as ProotRuntime's operations).
     */
    function waitForBinder() {
        var deadline = java.lang.System.currentTimeMillis() + BINDER_TIMEOUT_MS;
        while (java.lang.System.currentTimeMillis() < deadline) {
            try {
                // pingBinder() is the cheapest way to ask; it needs no permission.
                if (Packages.rikka.shizuku.Shizuku.pingBinder()) { binderAlive = true; return true; }
            } catch (e) { }
            try { java.lang.Thread.sleep(100); } catch (e) { }
        }
        return false;
    }

    /** PERMISSION_GRANTED check, distinguishing "no binder" from "denied". */
    function permissionState() {
        try {
            if (!Packages.rikka.shizuku.Shizuku.pingBinder()) {
                return { state: "no-binder" };
            }
            var granted = Packages.rikka.shizuku.Shizuku.checkSelfPermission()
                === Packages.android.content.pm.PackageManager.PERMISSION_GRANTED;
            if (granted) return { state: "granted" };
            if (Packages.rikka.shizuku.Shizuku.shouldShowRequestPermissionRationale()) {
                return { state: "denied-permanent" };
            }
            return { state: "denied" };
        } catch (e) {
            // checkSelfPermission() throws IllegalStateException when the service is null;
            // that is "unknown", never "denied".
            return { state: "no-binder", message: s(e) };
        }
    }

    /** Ask for the permission; the outcome arrives on the listener below. */
    function requestPermission(onResult) {
        try {
            Packages.rikka.shizuku.Shizuku.addRequestPermissionResultListener(
                new JavaAdapter(Packages.rikka.shizuku.Shizuku.OnRequestPermissionResultListener, {
                    onRequestPermissionResult: function (code, grantResult) {
                        var granted = Number(grantResult)
                            === Number(Packages.android.content.pm.PackageManager.PERMISSION_GRANTED);
                        log("permission result: granted=" + granted + " code=" + code);
                        onResult(granted);
                    }
                }));
            Packages.rikka.shizuku.Shizuku.requestPermission(0);
            return true;
        } catch (e) {
            log("requestPermission failed: " + e);
            return false;
        }
    }

    /**
     * Run a command through **this app's own binder**, bypassing `rish`'s broadcast entirely.
     *
     * Why this matters: `rish` obtains its binder by broadcasting `REQUEST_BINDER` at the
     * Shizuku *manager app*, and the vendor freezer drops that delivery whenever the manager
     * is not in the foreground. This app, meanwhile, already holds a binder straight from
     * `shizuku_server` (root, never frozen) — measured: `checkSelfPermission` keeps returning
     * "granted" long after `rish` has started timing out.
     *
     * So the command can be run over the binder we already have:
     *
     *     Shizuku.getBinder() -> IShizukuService.Stub.asInterface()
     *                         -> newProcess(cmd, env, dir) -> IRemoteProcess
     *
     * No broadcast, no freezer, no permission dialog.
     *
     * The classes come from the `aidl` artifact, which arrives transitively with `api`.
     * Returns `{ ok, exit, stdout, stderr }`, or `{ ok: false, message }` when the path is
     * unavailable (older Shizuku, or the binder is missing).
     */
    function execViaBinder(command, cwd) {
        try {
            if (!Packages.rikka.shizuku.Shizuku.pingBinder()) {
                return { ok: false, message: "no binder" };
            }
            var binder = Packages.rikka.shizuku.Shizuku.getBinder();
            if (binder == null) return { ok: false, message: "getBinder() returned null" };

            var svc = Packages.moe.shizuku.server.IShizukuService.Stub.asInterface(binder);
            if (svc == null) return { ok: false, message: "asInterface returned null" };

            // `newProcess(String[] cmd, String[] env, String dir)`.
            var cmd = java.lang.reflect.Array.newInstance(java.lang.String, 3);
            cmd[0] = s("/system/bin/sh");
            cmd[1] = s("-c");
            cmd[2] = s(command);
            var proc = svc.newProcess(cmd, null, s(cwd || "/"));

            var out = readAll(proc.getInputStream());
            var err = readAll(proc.getErrorStream());
            var code = Number(proc.waitFor());
            return { ok: true, exit: code, stdout: out, stderr: err };
        } catch (e) {
            return { ok: false, message: s(e) };
        }
    }

    /**
     * Read a stream fully.
     *
     * Three platform traps here, all measured:
     *
     *  1. `readAllBytes()` is API 33+ (project minSdk is 26), so a buffer loop is required.
     *  2. The stream from `IRemoteProcess.getInputStream()` is a **`ParcelFileDescriptor`**,
     *     not an `InputStream`, so binding `read` on its own class throws
     *     `NoSuchMethodException: android.os.ParcelFileDescriptor.read [class [B]`.
     *     Wrapping its fd in `FileInputStream` gives a real `InputStream`.
     *  3. Rhino cannot resolve `read(byte[])` from a JS array — `ins.read(buf)` fails with
     *     "找不到函数 read" — and `java.io.InputStream.class` is itself ambiguous in Rhino
     *     ("没有名为 class 的…"). Calling `read()`... so the loop reads **one byte at a time**
     *     only as a last resort is too slow; instead the overload is selected once via the
     *     object returned by `Class.forName`, which Rhino accepts.
     */
    function readAll(streamOrPfd) {
        var bos = new java.io.ByteArrayOutputStream();
        var ins;
        try {
            ins = new java.io.FileInputStream(streamOrPfd.getFileDescriptor());
        } catch (e) {
            ins = streamOrPfd;
        }
        var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
        var insClass = java.lang.Class.forName("java.io.InputStream");
        var readBuf = insClass.getMethod("read", buf.getClass());
        var n;
        while (true) {
            // `Method.invoke` is varargs: passing the byte[] directly makes Rhino try to spread
            // it as `Object[]` ("无法将 [B 转换为 java.lang.Object[]"). Wrap it in a one-element
            // Object[] so the array reaches the method intact.
            var args = java.lang.reflect.Array.newInstance(java.lang.Object, 1);
            args[0] = buf;
            n = Number(readBuf.invoke(ins, args));
            if (!(n > 0)) break;
            bos.write(buf, 0, n);
        }
        try { ins.close(); } catch (e) { }
        return new java.lang.String(bos.toByteArray(), "UTF-8");
    }

    // ------------------------------------------------------------ the bridge
    //
    // `rish` is unusable whenever the vendor freezes the Shizuku manager app, because it obtains
    // its binder by BROADCASTING at that app. This bridge avoids the handshake entirely: it runs
    // commands over the binder this app already holds, which comes straight from
    // `shizuku_server` (root, never frozen).
    //
    // Measured at the same moment: `rish` returned "Request timeout" while a binder run returned
    // `uid=0(root)` — the manager was frozen and its broadcast was being dropped.
    //
    // Transport is a **Unix domain socket inside the app's own directory**: no port to collide
    // or configure, and unreachable from outside the device. The user starts and stops it with
    // a button, so nothing listens unless asked.
    //
    // Protocol: one request line `CMD <shell command>`, one response:
    //     EXIT <code>\n
    //     <stdout+stderr>
    // The exit code always arrives, so a caller can tell failure from success even though the
    // body is unstructured.

    var bridgeServer = null;
    var bridgeThread = null;
    var bridgeSocketPath = null;
    // The socket that owns the listening file descriptor. It MUST stay referenced while the
    // server runs: dropping it closes the fd and `accept()` fails with EBADF.
    var bridgeBoundSocket = null;

    /**
     * Where the socket lives.
     *
     * **Not directly in `filesDir`.** On this device `files/` is `drwxrwx--x` — it has `--x` but
     * no write bit for "others" — so creating a socket node there fails silently: the server
     * reports success while no `rish.sock` ever appears (measured). A subdirectory created by the
     * app is `drwx------` and works.
     *
     * It is also placed under `proot_home`, which is bind-mounted at `/root` in the sandbox, so
     * the guest can reach it with an ordinary path instead of the host's `/data/user/0/...`.
     */
    function bridgeSocketFile(ctx) {
        var dir = new java.io.File(new java.io.File(ctx.getFilesDir(), "proot_home"), "bridge");
        // `mkdirs()` returns false both on failure and when the directory already exists, so its
        // result cannot be trusted; what matters is whether the directory ends up usable.
        if (!dir.isDirectory()) dir.mkdirs();
        if (!dir.isDirectory()) {
            log("bridgeSocketFile: cannot create " + dir.getAbsolutePath());
            return null;
        }
        return new java.io.File(dir, "rish.sock");
    }

    /**
     * Is something actually listening on [path]?
     *
     * The socket **file** outlives the process that created it: a force-stop, a crash, or an app
     * update leaves a `srwx------` node behind that nothing is bound to. Its mere existence
     * therefore proves nothing, and binds to it fail with `EADDRINUSE` — which is why a stale
     * node made the bridge impossible to restart until the file was removed by hand.
     *
     * The reliable test is a connect attempt: a bound listener accepts, an orphan gets
     * `ECONNREFUSED`. `nc -U` would do it, but the app has no shell, so this binds a throwaway
     * `LocalSocket` and connects. `ECONNREFUSED` is the expected error for an orphan; anything
     * else (including success) means something is there and must not be deleted.
     */
    function isSocketAlive(path) {
        var probe = null;
        try {
            var filesystem = namespaceConstant("FILESYSTEM");
            if (filesystem == null) return false;
            probe = new Packages.android.net.LocalSocket();
            probe.connect(new Packages.android.net.LocalSocketAddress(
                path.getAbsolutePath(), filesystem));
            return true;
        } catch (e) {
            // A refused connection is exact proof the node is dead. Any other failure is
            // ambiguous, and the conservative answer is "assume alive" so nothing live is
            // deleted.
            var msg = String(e);
            if (msg.indexOf("ECONNREFUSED") >= 0 || msg.indexOf("Connection refused") >= 0) {
                return false;
            }
            log("isSocketAlive: ambiguous (" + msg + "), treating as alive");
            return true;
        } finally {
            if (probe != null) try { probe.close(); } catch (e) { }
        }
    }

    /** The nested `LocalSocketAddress$Namespace` constant; Rhino cannot spell it literally. */
    function namespaceConstant(name) {
        try {
            var nsClass = java.lang.Class.forName("android.net.LocalSocketAddress$Namespace");
            var constants = nsClass.getEnumConstants();
            for (var i = 0; i < constants.length; i++) {
                if (String(constants[i].name()) === name) return constants[i];
            }
        } catch (e) {
            log("namespaceConstant(" + name + ") failed: " + e);
        }
        return null;
    }

    function handleBridgeClient(socket) {
        var out = null, ins = null;
        try {
            socket.setSoTimeout(120000);
            ins = socket.getInputStream();
            out = socket.getOutputStream();
            var reader = new java.io.BufferedReader(
                new java.io.InputStreamReader(ins, "UTF-8"));
            var line = reader.readLine();
            if (line == null) return;
            // Trim, because a client's line buffer may arrive padded — `echo "CMD id" | nc -U`
            // was measured delivering `" CMD id "` (leading and trailing spaces), which would
            // otherwise be rejected as a malformed request.
            var text = String(line).trim();
            log("bridge request: [" + text + "]");
            if (text.indexOf("CMD ") !== 0) {
                out.write(new java.lang.String("EXIT 1\nbridge: bad request [" + text + "]\n").getBytes("UTF-8"));
                out.flush();
                return;
            }
            var result = execViaBinder(text.substring(4).trim(), "/");
            var sb = new java.lang.StringBuilder();
            if (result.ok) {
                // The exit code must be an integer. `waitFor()` returns a Java int, but Rhino
                // widens it to a double, and `StringBuilder.append(double)` then prints "0.0"
                // (measured: `EXIT 0.0`). `Math.round` alone did not fix it, because the
                // overload was still chosen before the value was narrowed — so the code is
                // formatted as a JS integer string and appended as text.
                sb.append("EXIT ").append(String(Math.round(Number(result.exit)))).append("\n");
                if (result.stdout) sb.append(result.stdout);
                if (result.stderr) sb.append(result.stderr);
            } else {
                sb.append("EXIT 1\nbridge: ").append(result.message).append("\n");
            }
            out.write(new java.lang.String(sb.toString()).getBytes("UTF-8"));
            out.flush();
            // Shut the **write** side down before closing: `nc` (what a shell caller uses) only
            // exits once it sees EOF from the peer, and a bare `close()` left it waiting —
            // measured as a hang, not an error.
            //
            // `shutdownInput()` is deliberately NOT called: shutting the read side of a
            // LocalSocket can affect the shared descriptor, and the one time it was in here the
            // adb session itself died mid-test. It buys nothing — the socket is closed in the
            // `finally` block anyway.
            try { socket.shutdownOutput(); } catch (e) { }
        } catch (e) {
            log("bridge client error: " + e);
        } finally {
            try { if (out != null) out.close(); } catch (e) { }
            try { if (ins != null) ins.close(); } catch (e) { }
            try { socket.close(); } catch (e) { }
        }
    }

    /**
     * Start listening; returns the socket path, or null on failure.
     *
     * **The constructor choice is the whole problem**, and getting it wrong fails silently:
     *
     *  - `LocalServerSocket(String)` and `LocalServerSocket(LocalSocketAddress)` both resolve
     *    the name in the **ABSTRACT** namespace. The server binds fine and reports success, but
     *    no node appears on disk, so a shell client has nothing to connect to (measured:
     *    "listening on … (node exists: false)").
     *  - `LocalSocket.listen()` — the obvious way to turn a bound socket into a listener — does
     *    not exist in the runtime (`NoSuchMethodException`), so binding by hand and calling it
     *    is not an option.
     *
     * The working sequence is to bind a `LocalSocket` in the **FILESYSTEM** namespace (which
     * *does* create the node) and then hand its **file descriptor** to the
     * `LocalServerSocket(FileDescriptor)` overload. The bound socket must stay referenced for as
     * long as the server lives, otherwise the descriptor is closed and accept fails with EBADF.
     *
     * Also: the socket must not live directly in `filesDir` — see [bridgeSocketFile].
     */
    function startBridge(ctx) {
        if (bridgeServer != null) return bridgeSocketPath;
        try {
            var path = bridgeSocketFile(ctx);
            if (path == null) return null;

            // Clear a **stale** node before binding, and refuse to touch a live one.
            //
            // The socket file outlives its process: force-stop, crash and app update all leave
            // a node behind. Binding over it fails with EADDRINUSE, so it must go — but only if
            // nothing is listening, because deleting a *live* socket would orphan the server
            // that owns it (the old code deleted unconditionally and ignored `delete()`'s
            // result, which is why a leftover node could block startup while reporting nothing).
            if (path.exists()) {
                if (isSocketAlive(path)) {
                    log("startBridge: a live listener already owns " + path.getAbsolutePath()
                        + "; refusing to steal it");
                    return null;
                }
                if (!path.delete() && path.exists()) {
                    log("startBridge: could not remove the stale node at "
                        + path.getAbsolutePath());
                    return null;
                }
                log("startBridge: removed a stale node left by a previous process");
            }

            var filesystem = namespaceConstant("FILESYSTEM");
            if (filesystem == null) {
                log("startBridge: cannot resolve the FILESYSTEM namespace");
                return null;
            }

            var addr = new Packages.android.net.LocalSocketAddress(
                path.getAbsolutePath(), filesystem);

            // bind() creates the node; the socket object must outlive the server.
            var bound = new Packages.android.net.LocalSocket();
            bound.bind(addr);
            bridgeBoundSocket = bound;

            bridgeServer = new Packages.android.net.LocalServerSocket(bound.getFileDescriptor());
            bridgeSocketPath = path.getAbsolutePath();
            bridgeThread = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
                run: function () {
                    while (bridgeServer != null) {
                        try {
                            handleBridgeClient(bridgeServer.accept());
                        } catch (e) {
                            if (bridgeServer != null) log("bridge accept: " + e);
                        }
                    }
                }
            }));
            bridgeThread.setDaemon(true);
            bridgeThread.start();
            log("bridge listening on " + bridgeSocketPath
                + " (node exists: " + path.exists() + ")");
            return bridgeSocketPath;
        } catch (e) {
            log("startBridge failed: " + e);
            bridgeServer = null;
            bridgeBoundSocket = null;
            return null;
        }
    }

    /**
     * Stop listening; safe when not running.
     *
     * The node is deleted too, and that is not cosmetic: `bind()` fails with `EADDRINUSE` while
     * a node exists, so leaving one behind meant "stop, then start" could not reconnect until
     * something removed the file. Measured before this fix: pressing Stop left `rish.sock` on
     * disk and the next Start reported failure.
     *
     * Order matters — server, then bound socket, then the file: unlinking while the descriptor
     * is still open is harmless on Linux but would leave `bridgeSocketPath` pointing at a node
     * that the next `bind()` cannot reclaim.
     */
    function stopBridge(ctx) {
        var server = bridgeServer;
        bridgeServer = null;
        if (server != null) try { server.close(); } catch (e) { }
        // Release the bound socket only after the server, so the fd is not closed underneath it.
        var bound = bridgeBoundSocket;
        bridgeBoundSocket = null;
        if (bound != null) try { bound.close(); } catch (e) { }
        bridgeThread = null;

        var path = bridgeSocketPath;
        bridgeSocketPath = null;
        if (path != null) {
            try {
                var file = new java.io.File(path);
                if (file.exists() && !file.delete() && file.exists()) {
                    log("stopBridge: could not remove " + path);
                }
            } catch (e) {
                log("stopBridge: removing the node failed: " + e);
            }
        }
        log("bridge stopped");
    }

    function isBridgeRunning() { return bridgeServer != null; }
    function bridgePath() { return bridgeSocketPath; }

    return {
        PACKAGE: SHIZUKU_PACKAGE,
        CLIENT_DIR: CLIENT_DIR,
        BINDER_TIMEOUT_MS: BINDER_TIMEOUT_MS,
        apkPath: shizukuApkPath,
        isInstalled: isInstalled,
        installClient: installClient,
        clientDir: clientDir,
        watchBinder: watchBinder,
        waitForBinder: waitForBinder,
        permissionState: permissionState,
        requestPermission: requestPermission,
        execViaBinder: execViaBinder,
        startBridge: startBridge,
        stopBridge: stopBridge,
        isBridgeRunning: isBridgeRunning,
        bridgePath: bridgePath,
    };
})();
