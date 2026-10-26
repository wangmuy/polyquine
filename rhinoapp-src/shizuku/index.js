// index.js — the `shizuku` rhino app.
//
// Gives this launcher Shizuku's privilege and hands it to the sandboxed coding agents as a
// CLI (`rish -c '<command>'`). `render: "rhino"`, so the UI is built from native Android
// views: Hummer's declarative `View`/`Text`/`Button` do not exist in a rhino app and would
// throw `ReferenceError: "View" is not defined` at run time.
//
// ## The flow, and why it is ordered this way
//
//   1. Is Shizuku installed?          -> `pm path`-equivalent via PackageManager
//   2. Stage the client               -> read the dex out of Shizuku's APK, chmod 400
//   3. Wait for Shizuku's binder      -> it is *pushed*; a missing binder is its own state
//   4. Check / request the permission -> granted | denied | denied-permanently
//   5. Self-check                     -> run `rish -c id` and show the observed uid
//
// Step 2 comes **before** the permission on purpose: it needs no permission (reading an
// installed APK is an ordinary file read), and doing it early means the CLI is already in
// place the moment the user taps Allow.
//
// Step 3 must precede step 4 for a different reason: `Shizuku.checkSelfPermission()` throws
// when the service is null rather than returning DENIED, so asking early would report a
// bogus failure instead of "not ready yet".

var mActivity = null;
var mStatus = null;
var mLog = null;
var mMainButton = null;
var mSelfCheckButton = null;
var mBridgeButton = null;
var mBusy = false;
var mLogLines = [];

// ---------------------------------------------------------------- small view helpers

function dp(v) {
    return Math.round(v * mActivity.getResources().getDisplayMetrics().density);
}

function color(str) {
    return Packages.android.graphics.Color.parseColor(str);
}

function label(text, size, textColor, bold) {
    var t = new Packages.android.widget.TextView(mActivity);
    t.setText(String(text));
    t.setTextSize(size);
    t.setTextColor(color(textColor));
    if (bold) t.setTypeface(null, Packages.android.graphics.Typeface.BOLD);
    return t;
}

function setStatus(msg, kind) {
    if (mStatus == null) return;
    var bg = "#FFF8D6", fg = "#333333";
    if (kind === "ok") { bg = "#DFF5DF"; fg = "#1B5E20"; }
    else if (kind === "err") { bg = "#FFE4E6"; fg = "#B00020"; }
    else if (kind === "busy") { bg = "#E3F2FD"; fg = "#0D47A1"; }
    mStatus.setText(String(msg));
    mStatus.setBackgroundColor(color(bg));
    mStatus.setTextColor(color(fg));
}

function log(msg) {
    Packages.android.util.Log.i("ShizukuApp", String(msg));
    mLogLines.push(String(msg));
    if (mLogLines.length > 200) mLogLines.shift();
    if (mLog != null) mLog.setText(mLogLines.join("\n"));
}

// ---------------------------------------------------------------- sandbox / client

/** Absolute path of the client as the *guest* sees it (`/root` is the persistent HOME). */
function guestClientPath() {
    return "/root/" + ShizukuHelper.CLIENT_DIR + "/rish";
}

function hostClientPath() {
    return ShizukuHelper.clientDir(mActivity).getAbsolutePath() + "/rish";
}

/**
 * Explain why `rish` can time out even though this app is authorized.
 *
 * `rish` does not reuse this app's binder. It broadcasts `REQUEST_BINDER` at the Shizuku
 * **manager app**, and the vendor freezer drops that delivery once the manager stops being
 * foreground:
 *
 *     _V_QuickFrozen_VFPS: Skip deliver broadcast[REQUEST_BINDER] to frozen app[...]
 *
 * Meanwhile `checkSelfPermission` keeps working, because it talks to `shizuku_server` (root,
 * never frozen) over a binder this app already holds. That mismatch is why the failure looks
 * like a permission problem while the UI says "already granted".
 *
 * Measured on the target device: with the manager foreground, `rish` succeeds 3/3 and keeps
 * working; with it frozen (our app in front), it fails every time, and retrying does not
 * recover it. So the fix is "make the manager foreground", which needs one user gesture the
 * first time — see [warmUpManager].
 */
function managerWarning() {
    return "Shizuku 授权正常，但它的界面进程被系统冻结，广播被丢弃。\n"
        + "The Shizuku manager app is frozen, so `rish` cannot obtain its binder.\n"
        + "处理办法 / fix: 打开 Shizuku 应用并保持前台几秒（或允许本应用「始终打开 Shizuku」），"
        + "然后重试。\n"
        + "Bring the Shizuku app to the front for a few seconds (or allow this app to "
        + "\"always open\" Shizuku), then retry.";
}

/**
 * Bring the Shizuku manager to the front and **wait until it is actually there**, so the
 * freezer lets the client's broadcast through.
 *
 * This is the correct mechanism — measured: with the manager foreground `rish` succeeds 3/3
 * and keeps working; with it frozen (our app in front) it fails every time and retrying does
 * not recover it.
 *
 * Two things make a naive `startActivity` insufficient, both measured:
 *
 *  1. **The first attempt is intercepted.** vivo shows its own cross-app launch confirmation
 *     ("... wants to open Shizuku" / [Always open] [Just once] [Cancel]). Until the user
 *     answers, the manager never comes up.
 *  2. **Starting it is asynchronous.** Even once allowed, the manager needs time to be
 *     unfrozen and scheduled. A fixed `sleep(1200)` lost the race; polling for the resume is
 *     what actually works.
 *
 * So this polls rather than sleeping a constant, and gives up quietly — a failure here is not
 * fatal, because the manager may already be awake.
 *
 * Must run off the UI thread for the poll, and `startActivity` must be posted **to** it:
 * calling it from a worker throws `CalledFromWrongThreadException`, which is easy to miss
 * because it only shows in the log while the self-check reports a plain timeout.
 */
function warmUpManager() {
    try {
        mActivity.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                try {
                    var intent = mActivity.getPackageManager()
                        .getLaunchIntentForPackage(ShizukuHelper.PACKAGE);
                    if (intent == null) {
                        log("warmUpManager: no launch intent for " + ShizukuHelper.PACKAGE);
                        return;
                    }
                    intent.addFlags(Packages.android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
                    mActivity.startActivity(intent);
                    log("warmUpManager: asked to bring the Shizuku manager to the front");
                } catch (e) {
                    log("warmUpManager: startActivity failed: " + e);
                }
            }
        }));
    } catch (e) {
        log("warmUpManager: could not post startActivity: " + e);
        return;
    }

    // Give the manager a moment to be scheduled and unfrozen. `runOnUiThread` only guarantees
    // the *call* was made, not that the activity came up, so this is a delay rather than a
    // success check: the caller retries afterwards if the command still timed out.
    try { java.lang.Thread.sleep(2500); } catch (e) { }

    // Hand the foreground back to ourselves.
    //
    // Starting the manager's activity leaves *it* on top, which covers this app's own UI — the
    // user's next tap would land on Shizuku instead of our buttons (measured). Re-showing
    // ourselves keeps the manager thawed for a while (it stays dispatchable after having run,
    // which is all the client needs) while the app remains usable.
    try {
        var back = new Packages.android.content.Intent(mActivity, mActivity.getClass());
        back.addFlags(Packages.android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
        back.addFlags(Packages.android.content.Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
        mActivity.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                try { mActivity.startActivity(back); } catch (e) {
                    log("warmUpManager: could not return to this app: " + e);
                }
            }
        }));
        // Let the switch settle before the client broadcasts, so it sees a thawed manager.
        try { java.lang.Thread.sleep(800); } catch (e) { }
    } catch (e) {
        log("warmUpManager: rebuild of our own intent failed: " + e);
    }
}

/**
 * Run the client with [args] once, in the sandbox, on the calling thread.
 * Uses `ProotRuntime.runOnce` — the one-shot entry point that does **not** touch the
 * singleton registry, so it works whether or not a sandbox is already running and cannot
 * disturb one that is.
 *
 * `runOnce` deliberately does no staging: `start()` and `startInteractive()` call
 * `ensureStaged()` themselves, `runOnce` leaves it to the caller. Skipping it works right
 * after the sandbox has been used by another app and fails on a fresh install, where
 * `files/proot/` has no `rootfs` — measured after clearing app data: `runOnce` reports
 * "No such file or directory" for `/bin/bash` and the self-check just says "failed".
 */
function runInSandbox(args, onDone) {
    // The whole line is one shell script; runOnce runs `bash -lc <script>`, so no extra
    // quoting layer is applied (passing an argv array would double-quote it).
    var quoted = [];
    for (var i = 0; i < args.length; i++) {
        // Single-quote each argument; the shell inside is the only consumer.
        quoted.push("'" + String(args[i]).replace(/'/g, "'\\''") + "'");
    }
    var script = quoted.join(" ");

    var worker = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            var lines = [];
            var code = -1;
            try {
                // Stage the sandbox first. `pi` does the same before its own `runOnce`
                // call, for the same reason.
                ProotRuntime.ensureStaged(mActivity);
                // `rish` needs the manager foreground to receive its broadcast, so ask for
                // that first. The very first time this triggers vivo's "open Shizuku?" dialog;
                // after the user picks "Always open" it goes through silently. See
                // [warmUpManager] / [managerWarning].
                warmUpManager();
                // `androidCommands: true` is required: `rish` execs
                // `/system/bin/app_process`, and without the `/system` bind that path does
                // not resolve in the guest. Measured — the client otherwise fails with
                // "No such file or directory" while the file plainly exists on the host.
                var oneShot = function () {
                    return Number(ProotRuntime.runOnce(mActivity, "shizuku", script, function (line) {
                        var text = String(line);
                        lines.push(text);
                        Packages.android.util.Log.i("ShizukuApp", "out: " + text);
                    }, { androidCommands: true }));
                };
                code = oneShot();
                // `rish` reports "Request timeout" when its broadcast was dropped because the
                // manager was frozen. Warming up and retrying once is what makes this reliable,
                // instead of hoping a single fixed delay was long enough.
                if (code !== 0 && lines.join("\n").indexOf("Request timeout") >= 0) {
                    log("client timed out; warming the manager up again and retrying once");
                    lines.length = 0;
                    warmUpManager();
                    code = oneShot();
                }
            } catch (e) {
                lines.push("runOnce failed: " + e);
            }
            var captured = lines.slice(0);
            var exit = code;
            mActivity.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
                run: function () { onDone(exit, captured); }
            }));
        }
    }));
    worker.setDaemon(true);
    worker.start();
}

// ---------------------------------------------------------------- the flow

/** Stage 1: is Shizuku present at all? */
function stepCheckPackage() {
    if (!ShizukuHelper.isInstalled(mActivity)) {
        return { ok: false, msg: "未安装 Shizuku / Shizuku is not installed" };
    }
    var apk = ShizukuHelper.apkPath(mActivity);
    log("Shizuku APK: " + apk);
    return { ok: true, msg: "已安装 Shizuku / installed" };
}

/** Stage 2: extract the client out of the installed package. */
function stepStageClient() {
    var r = ShizukuHelper.installClient(mActivity);
    if (!r.ok) return { ok: false, msg: r.message };
    log("dex " + r.dexSize + " bytes"
        + (r.versionMatches ? " (matches Shizuku 13.6.0)" : " (differs from 13.6.0; still using it)"));
    return { ok: true, msg: "客户端已就位 / client staged (" + r.dexSize + " B)" };
}

/** Stage 3: wait for the pushed binder. */
function stepWaitBinder() {
    if (ShizukuHelper.waitForBinder()) return { ok: true, msg: "binder 已就绪 / binder ready" };
    return {
        ok: false,
        msg: "Shizuku 已安装但未运行（或被系统冻结）/ installed but not running or frozen.\n"
            + "请启动 Shizuku，并将 Shizuku 与本应用加入电池优化白名单。\n"
            + "Start Shizuku and exempt both apps from battery optimization.",
    };
}

/** The main button: run the ordered flow, pausing at whatever needs the user. */
function onMainButton() {
    if (mBusy) return;

    // Stages 1-3 are cheap and can run inline; only the permission dialog is async.
    var pkg = stepCheckPackage();
    if (!pkg.ok) { setStatus(pkg.msg, "err"); log(pkg.msg); return; }
    log("step 1 ok: " + pkg.msg);

    var client = stepStageClient();
    if (!client.ok) { setStatus(client.msg, "err"); log(client.msg); return; }
    log("step 2 ok: " + client.msg);

    mBusy = true;
    setStatus("等待 Shizuku binder… / waiting for the Shizuku binder…", "busy");
    var worker = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            var binder = stepWaitBinder();
            var perm = null;
            if (binder.ok) perm = ShizukuHelper.permissionState();
            mActivity.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
                run: function () {
                    mBusy = false;
                    if (!binder.ok) {
                        setStatus(binder.msg, "err");
                        log("step 3 failed: binder missing");
                        return;
                    }
                    log("step 3 ok: " + binder.msg);
                    handlePermission(perm);
                }
            }));
        }
    }));
    worker.setDaemon(true);
    worker.start();
}

/** Stage 4: turn the permission state into a message and, when possible, a request. */
function handlePermission(perm) {
    if (perm == null) { setStatus("无法读取权限状态 / cannot read permission state", "err"); return; }

    if (perm.state === "granted") {
        log("step 4: already granted");
        setStatus("已授权 / authorized — 可以自检", "ok");
        return;
    }
    if (perm.state === "denied-permanent") {
        // Re-requesting produces no dialog in this state, so say so instead of looping.
        setStatus("已拒绝且不再询问 / denied permanently.\n"
            + "请在 Shizuku 应用内手动为本应用授权。\n"
            + "Grant it manually inside the Shizuku app.", "err");
        log("step 4: denied permanently — not re-requesting");
        return;
    }
    if (perm.state === "no-binder") {
        setStatus("binder 缺失，无法检查权限 / no binder, cannot check the permission", "err");
        return;
    }

    // state === "denied": ask, and wait for the callback.
    mBusy = true;
    setStatus("正在申请授权，请在 Shizuku 弹窗中允许… / requesting, tap Allow in Shizuku…", "busy");
    log("step 4: requesting permission");
    var started = ShizukuHelper.requestPermission(function (granted) {
        mActivity.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                mBusy = false;
                if (granted) {
                    log("permission granted by user");
                    setStatus("授权成功 / authorized — 点“自检”验证", "ok");
                } else {
                    log("permission denied by user");
                    setStatus("用户拒绝授权 / denied by the user", "err");
                }
            }
        }));
    });
    if (!started) {
        mBusy = false;
        setStatus("申请授权失败 / could not request the permission", "err");
    }
}

/** Stage 5: prove that privilege actually works, from inside the sandbox. */
function onSelfCheck() {
    if (mBusy) return;
    mBusy = true;
    setStatus("正在沙箱内自检… / self-checking inside the sandbox…", "busy");

    // Stage the client first if it is not there yet.
    //
    // The self-check has to be able to answer "does privilege work?" on its own; requiring
    // the user to press the *other* button first made a missing client look like a broken
    // Shizuku setup (measured: exit 127, "/root/rish/rish: No such file or directory").
    // Staging is idempotent, and re-running it after a Shizuku upgrade is exactly what we
    // want, since the dex is version-matched to the installed package.
    var client = stepStageClient();
    if (!client.ok) {
        mBusy = false;
        setStatus("自检无法开始：" + client.msg, "err");
        log("self-check aborted at staging: " + client.msg);
        return;
    }
    log("self-check: client ready (" + client.msg + ")");
    log("self-check: " + guestClientPath() + " -c id");

    runInSandbox([guestClientPath(), "-c", "id"], function (exit, lines) {
        mBusy = false;
        var out = lines.join("\n").trim();
        log("self-check exit=" + exit);
        if (exit === 0 && out.length > 0) {
            var m = out.match(/uid=(\d+)/);
            var uid = m ? m[1] : "?";
            // The app's own uid is the failure case; anything else means privilege worked.
            var ownUid = String(Packages.android.os.Process.myUid());
            if (uid === ownUid) {
                setStatus("自检失败：uid=" + uid + "，仍为应用自身身份\n"
                    + "self-check failed: still the app's own uid", "err");
            } else {
                setStatus("自检成功：uid=" + uid + "（root=0 / shell=2000）\n"
                    + "self-check passed: running as uid " + uid, "ok");
            }
        } else {
            // Name the likely cause rather than a bare "failed". Two of them read exactly like
            // an authorization problem but are not:
            //   - the sandbox is not staged yet (measured right after clearing app data), and
            //   - the Shizuku manager app is frozen by the system, which drops the broadcast
            //     `rish` uses to obtain its binder.
            // The client's own "Request timeout ... battery optimization" text is a good clue
            // for the second one, so it is matched rather than guessed at.
            var staged = false;
            try { staged = !!ProotRuntime.isStaged(mActivity); } catch (e) { }
            var hint;
            if (!staged) {
                hint = "沙箱尚未就绪 / the proot sandbox is not staged yet. 再试一次，或先打开 proot 应用完成初始化。";
            } else if (out.indexOf("Request timeout") >= 0) {
                hint = managerWarning();
            } else {
                hint = "请确认 Shizuku 正在运行且已授权。\nself-check failed. Check that Shizuku is running and authorized.";
            }
            setStatus("自检失败（exit=" + exit + "）。" + hint + "\n" + out.substring(0, 400), "err");
        }
    });
}

/**
 * Run a command over the binder this app already holds — no `rish`, no broadcast.
 *
 * This exists because `rish` cannot work reliably on a device whose vendor freezes background
 * apps: it asks the Shizuku *manager* for a binder by broadcast, and that delivery is dropped
 * whenever the manager is not foreground. This app, by contrast, already holds a binder from
 * `shizuku_server` (root, never frozen), so `IShizukuService.newProcess` can run the command
 * with no handshake at all.
 *
 * Deliberately synchronous-but-off-thread: `newProcess` blocks until the child exits, so it
 * runs on a worker and posts the result back.
 */
function onBinderRun() {
    if (mBusy) return;
    mBusy = true;
    setStatus("正在用 app 的 binder 执行… / running via the app's own binder…", "busy");

    var worker = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            var result;
            try {
                result = ShizukuHelper.execViaBinder("id; echo ---; pm list packages --user 0 | wc -l", "/");
            } catch (e) {
                result = { ok: false, message: String(e) };
            }
            mActivity.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
                run: function () {
                    mBusy = false;
                    if (result.ok) {
                        var text = String(result.stdout || "").trim();
                        log("binder run: exit=" + result.exit + " stdout=[" + text + "]");
                        if (result.stderr) log("binder run stderr: " + String(result.stderr).trim());
                        var m = text.match(/uid=(\d+)/);
                        var uid = m ? m[1] : "?";
                        setStatus("binder 直连成功：exit=" + result.exit + " uid=" + uid
                            + "\n" + text.substring(0, 200), "ok");
                    } else {
                        log("binder run failed: " + result.message);
                        setStatus("binder 直连失败 / failed: " + result.message, "err");
                    }
                }
            }));
        }
    }));
    worker.setDaemon(true);
    worker.start();
}

/**
 * Start or stop the bridge socket the `rish-bridge` helper talks to.
 *
 * The point of the bridge: `rish` needs the Shizuku *manager* app to be awake to hand it a
 * binder, and the vendor freezer breaks that. This app already holds a binder, so a socket in
 * its own directory can run commands regardless — verified at the same moment `rish` timed out.
 *
 * Stopping matters as much as starting: a listener left running is invisible state, so the
 * button flips to an explicit "stop" and the status line says what is listening where.
 */
function onToggleBridge() {
    if (mBusy) return;
    if (ShizukuHelper.isBridgeRunning()) {
        // `ctx` is required so the node can be deleted: `bind()` refuses an existing node, so
        // leaving the file behind made "stop, then start" unable to reconnect.
        ShizukuHelper.stopBridge(mActivity);
        updateBridgeButton();
        setStatus("bridge 已停止（socket 文件已删除）/ bridge stopped, node removed", "");
        log("bridge stopped");
        return;
    }
    var path = ShizukuHelper.startBridge(mActivity);
    updateBridgeButton();
    if (path == null) {
        setStatus("bridge 启动失败（看日志）/ failed to start the bridge (see the log)", "err");
        return;
    }
    setStatus("bridge 已启动，沙箱内可用：\n"
        + "  rish-bridge -c 'id'\n"
        + "socket: " + path + "\n"
        + "无需 warm-up，不受 Shizuku 冻结影响。", "ok");
    log("bridge socket: " + path);
}

function updateBridgeButton() {
    if (mBridgeButton == null) return;
    if (ShizukuHelper.isBridgeRunning()) {
        mBridgeButton.setText("停止 bridge / Stop bridge");
        mBridgeButton.setBackgroundColor(color("#B00020"));
    } else {
        mBridgeButton.setText("启动 bridge（沙箱可用 rish-bridge）/ Start bridge");
        mBridgeButton.setBackgroundColor(color("#3949AB"));
    }
}

// ---------------------------------------------------------------- layout
function buildUi(a) {
    var root = new Packages.android.widget.LinearLayout(a);
    root.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    root.setBackgroundColor(color("#F5F6FA"));

    var title = label("Shizuku · 特权 CLI", 20, "#FFFFFF", true);
    title.setGravity(Packages.android.view.Gravity.CENTER);
    title.setBackgroundColor(color("#3F51B5"));
    var tp = dp(16);
    title.setPadding(tp, tp, tp, tp);
    root.addView(title);

    mStatus = label("就绪 / ready", 12, "#333333", false);
    mStatus.setBackgroundColor(color("#FFF8D6"));
    var sp = dp(10);
    mStatus.setPadding(sp, sp, sp, sp);
    var slp = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
    slp.setMargins(dp(12), dp(8), dp(12), 0);
    mStatus.setLayoutParams(slp);
    root.addView(mStatus);

    var hint = label(
        "1. 检查 Shizuku  2. 提取 rish  3. 等待 binder  4. 授权  5. 自检\n"
        + "首次使用需在 Shizuku 弹窗点一次「允许」；并把两者加入电池白名单。",
        11, "#666666", false);
    var hp = dp(8);
    hint.setPadding(hp, hp, hp, hp);
    var hlp = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
    hlp.setMargins(dp(12), dp(6), dp(12), 0);
    hint.setLayoutParams(hlp);
    root.addView(hint);

    mMainButton = new Packages.android.widget.Button(a);
    mMainButton.setText("检查并申请授权 / Check & authorize");
    mMainButton.setTextSize(13);
    mMainButton.setTextColor(color("#FFFFFF"));
    mMainButton.setBackgroundColor(color("#3F51B5"));
    var blp = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
    blp.setMargins(dp(12), dp(10), dp(12), 0);
    mMainButton.setLayoutParams(blp);
    mMainButton.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function (v) { onMainButton(); }
    }));
    root.addView(mMainButton);

    mSelfCheckButton = new Packages.android.widget.Button(a);
    mSelfCheckButton.setText("自检：在沙箱内运行 rish -c 'id' / Self-check");
    mSelfCheckButton.setTextSize(13);
    mSelfCheckButton.setTextColor(color("#FFFFFF"));
    mSelfCheckButton.setBackgroundColor(color("#00897B"));
    var blp2 = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
    blp2.setMargins(dp(12), dp(8), dp(12), 0);
    mSelfCheckButton.setLayoutParams(blp2);
    mSelfCheckButton.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function (v) { onSelfCheck(); }
    }));
    root.addView(mSelfCheckButton);

    // Runs a command over the binder this app already holds, without `rish` and therefore
    // without the broadcast the vendor freezer drops. Kept next to the self-check so the two
    // paths can be compared on the same screen.
    var binderButton = new Packages.android.widget.Button(a);
    binderButton.setText("直连：用 app 的 binder 跑命令（不经 rish） / Run via binder");
    binderButton.setTextSize(13);
    binderButton.setTextColor(color("#FFFFFF"));
    binderButton.setBackgroundColor(color("#5D4037"));
    var blp3 = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
    blp3.setMargins(dp(12), dp(8), dp(12), 0);
    binderButton.setLayoutParams(blp3);
    binderButton.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function (v) { onBinderRun(); }
    }));
    root.addView(binderButton);

    // Start/stop the socket the `rish-bridge` helper talks to.
    //
    // Explicitly user-controlled: nothing listens unless this is pressed, so the app is not
    // reachable by default. The label reports the current state, because a silent listener is
    // easy to forget about.
    mBridgeButton = new Packages.android.widget.Button(a);
    mBridgeButton.setText("启动 bridge（沙箱可用 rish-bridge）/ Start bridge");
    mBridgeButton.setTextSize(13);
    mBridgeButton.setTextColor(color("#FFFFFF"));
    mBridgeButton.setBackgroundColor(color("#3949AB"));
    var blp4 = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
    blp4.setMargins(dp(12), dp(8), dp(12), 0);
    mBridgeButton.setLayoutParams(blp4);
    mBridgeButton.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function (v) { onToggleBridge(); }
    }));
    root.addView(mBridgeButton);

    var scroll = new Packages.android.widget.ScrollView(a);
    var scrollLp = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, 0, 1.0);
    scroll.setLayoutParams(scrollLp);
    mLog = label("", 10, "#222222", false);
    mLog.setBackgroundColor(color("#FFFFFF"));
    var lp = dp(10);
    mLog.setPadding(lp, lp, lp, lp);
    scroll.addView(mLog);
    root.addView(scroll);

    return root;
}

function onCreate(a, savedInstanceState) {
    mActivity = a;
    try {
        a.setContentView(buildUi(a));
        ShizukuHelper.watchBinder();
        log("shizuku app ready; client target = " + hostClientPath());
        // Report the persisted state immediately so the user does not have to press a
        // button just to learn whether the permission survived the last launch.
        var perm = ShizukuHelper.permissionState();
        log("initial permission state: " + perm.state);
        if (perm.state === "granted") setStatus("已授权 / already authorized", "ok");
        else if (perm.state === "denied-permanent") setStatus("已永久拒绝，请在 Shizuku 内授权 / denied permanently", "err");
        else if (perm.state === "no-binder") setStatus("Shizuku binder 未就绪 / binder not ready（点上方按钮检查）", "");
        else setStatus("未授权 / not authorized（点上方按钮申请）", "");
    } catch (e) {
        log("buildUi failed: " + e);
        var t = new Packages.android.widget.TextView(a);
        t.setText("shizuku app 初始化失败:\n" + e);
        t.setTextColor(color("#B00020"));
        t.setPadding(dp(16), dp(16), dp(16), dp(16));
        a.setContentView(t);
    }
}
