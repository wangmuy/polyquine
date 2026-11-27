// dexify — turn Java bytecode into dex on the device.
//
// ## What this app is for
//
// An agent can already change this app's own JS, because the loader reads from disk. Adding a **Java
// library** was the one thing that still needed a desktop: `app/build.gradle`'s `ensureAppDex` runs `d8`
// at build time and the result is baked into the APK.
//
// The conversion itself needs no desktop. `dalvik-dx` ships in this APK already — it is what
// `DexGeneratedClassLoader` uses to turn Rhino's generated adapter classes into dex — and the same
// `CfTranslator` path converts a jar's classes. Measured: a real Maven artifact (10245 bytes) converted
// to 5336 bytes of dex with zero failures, and `DexClassLoader` loaded a class from it.
//
// This app is the host for that work. The CLI (`assets/dexify`) drives it; the screen below is a status
// panel, like `virtdisp`'s — there is nothing to fill in by hand that is easier than one command.
//
// ## Why the UI is this thin
//
// Conversion takes a list of jar paths and a target app. Presenting that as text fields would mean
// re-implementing argument parsing in a UI, and the CLI already has it. What the panel *is* useful for is
// showing the state that explains a failure: whether dx is reachable, what has already been converted,
// and whether a native library is blocking things.

var mTitle = null;
var mBody = null;
var mLog = null;
var mActivity = null;

function log(msg) {
    Packages.android.util.Log.i("DexifyApp", String(msg));
    if (mLog != null) {
        try {
            mLog.setText(new java.lang.String(String(mLog.getText()) + "\n" + String(msg)));
        } catch (e) { }
    }
}

/**
 * Publish the operations over the bridge socket, so a CLI in the sandbox can reach this app **without `rish`**.
 *
 * `provider.js` already had the right shape — one method in, one JSON string out — and it was only ever wired to
 * `content call`, which needs `ACCESS_CONTENT_PROVIDERS_EXTERNALLY` (`prot=signature`) and therefore `rish`.
 * Measured on an unprivileged OPPO (Android 17): `dexify list` answered
 * `{"ok":false,"reason":"usage","message":"cannot resolve the directory for app 'dexify'"}` because the provider
 * call never landed.
 *
 * Registered on `onCreate` rather than lazily: the socket has to exist before a CLI looks for it, or the first
 * call after every app start reads "nobody is listening".
 */
function registerBridge(a) {
    try {
        if (typeof registerBridgeHandler !== "function") {
            log("bridge: host has no registerBridgeHandler; socket route unavailable");
            return;
        }
        var ok = registerBridgeHandler("dexify", function (method, arg) {
            // `a` is the Activity, which is a `Context`, and that is all the shared dispatch needs.
            return DexifyApi.dispatch(a, method, arg, null);
        });
        log("bridge: registered dexify handler -> " + ok);
    } catch (e) {
        log("bridge: registration failed: " + describe(e));
    }
}

function onCreate(a, savedInstanceState) {
    mActivity = a;
    try {
        a.setContentView(buildUi(a));
        log("dexify ready, pid=" + Packages.android.os.Process.myPid());
        refresh(a);
        registerBridge(a);
    } catch (e) {
        // A blank window with the reason only in logcat is the failure mode this app is most likely to
        // hit while it is being built, so construction errors go on screen.
        Packages.android.util.Log.e("DexifyApp", "buildUi failed: " + e);
        var t = new Packages.android.widget.TextView(a);
        t.setText(new java.lang.String("dexify 初始化失败:\n" + describe(e)));
        a.setContentView(t);
    }
}

function onDestroy(a) {
    mActivity = null;
    mTitle = null;
    mBody = null;
    mLog = null;
}

/** Re-render from current state; called on create and whenever something may have changed. */
function refresh(a) {
    if (mBody != null) {
        mBody.setText(new java.lang.String(statusText(a)));
    }
    if (mTitle != null) {
        mTitle.setText(new java.lang.String("dexify"));
    }
}

function statusText(a) {
    var lines = [];
    try {
        lines.push("pid: " + Packages.android.os.Process.myPid());
        lines.push("dx: " + (dxReachable() ? "available" : "NOT reachable"));
        // What has been converted so far, so a stale dex is visible rather than assumed fresh.
        var converted = listConverted(a);
        lines.push("converted libraries: " + converted.length);
        for (var i = 0; i < converted.length; i++) {
            lines.push("  " + converted[i]);
        }
    } catch (e) {
        lines.push("状态读取失败: " + describe(e));
    }
    lines.push("");
    lines.push("这个应用没有输入框：转换由 CLI 驱动。用法见 /root/CLI_FOR_AGENTS.md，");
    lines.push("或运行 `dexify --help`。");
    return lines.join("\n");
}

/**
 * Can the conversion classes be reached?
 *
 * Asked by construction rather than by `Class.forName`: the latter uses the boot loader and cannot see
 * this app's dex, so it reports "missing" for classes that work fine.
 */
function dxReachable() {
    try {
        new Packages.com.android.dx.dex.DexOptions();
        new Packages.com.android.dx.command.dexer.DxContext();
        return true;
    } catch (e) {
        log("dxReachable: " + describe(e));
        return false;
    }
}

/**
 * The libraries already converted into each app, as `app/name.dex` lines.
 *
 * Reads the `dex/` directory that `ExternalDexLoader` consumes, so this reflects what would actually be
 * loaded rather than what was intended.
 */
function listConverted(a) {
    var out = [];
    try {
        var appsDir = new java.io.File(a.getFilesDir(), "polyapps");
        var apps = appsDir.list();
        if (apps == null) return out;
        for (var i = 0; i < java.lang.reflect.Array.getLength(apps); i++) {
            var appName = String(apps[i]);
            var dexDir = new java.io.File(new java.io.File(appsDir, appName), "dex");
            if (!dexDir.isDirectory()) continue;
            var files = dexDir.list();
            if (files == null) continue;
            for (var j = 0; j < java.lang.reflect.Array.getLength(files); j++) {
                var name = String(files[j]);
                if (name.substring(name.lastIndexOf(".")) === ".dex") {
                    out.push(appName + "/" + name);
                }
            }
        }
    } catch (e) {
        log("listConverted: " + describe(e));
    }
    return out;
}

function buildUi(a) {
    var root = new Packages.android.widget.ScrollView(a);
    var column = new Packages.android.widget.LinearLayout(a);
    column.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    root.addView(column);

    mTitle = new Packages.android.widget.TextView(a);
    mTitle.setTextSize(22);
    mTitle.setPadding(dp(a, 16), dp(a, 16), dp(a, 16), dp(a, 8));
    column.addView(mTitle);

    mBody = new Packages.android.widget.TextView(a);
    mBody.setTextSize(13);
    mBody.setPadding(dp(a, 16), dp(a, 8), dp(a, 16), dp(a, 8));
    mBody.setTextIsSelectable(true);
    column.addView(mBody);

    var refreshBtn = new Packages.android.widget.Button(a);
    refreshBtn.setText(new java.lang.String("刷新"));
    refreshBtn.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function (v) { refresh(a); }
    }));
    column.addView(refreshBtn);

    mLog = new Packages.android.widget.TextView(a);
    mLog.setTextSize(11);
    mLog.setPadding(dp(a, 16), dp(a, 8), dp(a, 16), dp(a, 16));
    mLog.setTextIsSelectable(true);
    column.addView(mLog);

    return root;
}

function dp(a, n) {
    return Math.round(Number(n) * Number(a.getResources().getDisplayMetrics().density));
}

function describe(t) {
    if (t == null) return "null";
    try {
        if (t.getMessage != null) {
            return String(t.getClass().getName()) + ": " + String(t.getMessage());
        }
    } catch (e) { }
    return String(t);
}
