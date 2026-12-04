// rhinoapp-src/android/index.js
//
// The activity for the `android` app. Its whole job is to register the capability on the shared bridge router; the
// socket is the router's, not this app's.
//
// ## Why the app exists at all
//
// The four Android component types are reachable from an agent in the sandbox — but not through the shell commands
// that look like the obvious route. Measured, in the sandbox (uid 10426, `u:r:untrusted_app_27`):
//
//   am start -n com.android.settings/.Settings
//     SecurityException: package=com.android.shell does not belong to uid=10426
//   content query --uri content://settings/system
//     SecurityException: getContentProviderExternal() needs ACCESS_CONTENT_PROVIDERS_EXTERNALLY
//   dumpsys activity
//     Permission Denial: missing android.permission.DUMP
//
// `am` is a shell script that calls `cmd activity`, and `cmd` tells ActivityManagerService it is
// `com.android.shell`. The refusal happens at the service, on the caller's identity, before the intent is read — so
// no wrapper and no PATH change reaches it (`--user 0` was measured to make no difference too).
//
// The same operations work from *this* process, through ordinary Java APIs: measured, 26 probes, 20 succeeded,
// including launching another app, sending explicit broadcasts, and reading Settings.Global/Secure/System.
//
// So the work happens here. This file is the registration; `lib/AndroidApi.js` is the work.
//
// ## One socket, not one per app
//
// `registerBridgeHandler(app, fn)` registers on `BridgeRouter`, which owns a single abstract socket
// (`polyquine-bridge`) and routes by the `app` field. This app must **not** open a socket of its own: that was the
// pattern `apkmodifier` and `dexify` used to avoid, and `BridgeRouter`'s own comment records why — one more
// capability would otherwise mean one more name, one more serve loop, and one more entry in `polyquine-clis`.
//
// ## Registration happens in `onCreate`, not lazily
//
// A CLI that runs before this Activity has ever started finds nothing registered, and the router answers
// "no handler registered for ...". Registering in `onCreate` means the capability exists as soon as the app has
// been opened once — which is the same "open it once" contract `clipboard` has.

var mActivity = null;
var mStatusText = null;

/** The `app` name the router routes by. Must match what the CLI sends. */
var APP = "android";

function log(msg) {
    try { Packages.android.util.Log.i("AndroidApp", String(msg)); } catch (e) { }
}

/**
 * Publish every operation over the shared bridge.
 *
 * Registered on `onCreate` rather than lazily: the handler has to exist before a CLI looks for it, or the first call
 * after every app start reads "nobody is listening" — exactly the confusion this removes.
 */
function registerBridge(a) {
    try {
        if (typeof registerBridgeHandler !== "function") {
            log("host has no registerBridgeHandler; the CLI route is unavailable");
            return false;
        }
        var ok = registerBridgeHandler(APP, function (method, arg) {
            // `arg` arrives as text (or null) and the shared dispatch parses it itself, so it is passed straight
            // through. `a` is the Activity, which is a `Context`, which is what the dispatch needs.
            return AndroidApi.call(String(method), arg == null ? "{}" : String(arg), a);
        });
        log("registered '" + APP + "' -> " + ok);
        return ok === true;
    } catch (e) {
        log("registration failed: " + e);
        return false;
    }
}

// ------------------------------------------------------------------ UI

function dp(v) {
    return Math.round(Number(v) * mActivity.getResources().getDisplayMetrics().density);
}

/**
 * The screen is deliberately almost empty.
 *
 * The app has nothing to configure — every operation is driven by the CLI — so the screen's only job is to answer
 * "is this able to serve a caller right now, and which operations will need privilege?". Showing that is worth more
 * than a control panel over operations an agent issues from a shell.
 */
function buildUi(a) {
    var root = new Packages.android.widget.LinearLayout(a);
    root.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    root.setPadding(dp(20), dp(20), dp(20), dp(20));

    var title = new Packages.android.widget.TextView(a);
    title.setText("Android components");
    title.setTextSize(20);
    root.addView(title);

    var note = new Packages.android.widget.TextView(a);
    note.setText("activity / broadcast / provider / service, served to the sandbox.\n\n"
        + "This app runs in your app's own process, which is why these operations work here and not from "
        + "`am` or `content`: those present themselves as the shell, and the system refuses them.");
    note.setTextSize(13);
    note.setPadding(0, dp(12), 0, dp(16));
    root.addView(note);

    mStatusText = new Packages.android.widget.TextView(a);
    mStatusText.setTextSize(13);
    root.addView(mStatusText);

    a.setContentView(root);
}

/**
 * What a caller can expect right now.
 *
 * The Shizuku line is the substance: the unprivileged path covers every operation this app has permission for, and
 * the privileged path covers the rest — so whether Shizuku is usable is the difference between two answer sets, and
 * it changes while the app is open. Shown on screen rather than only logged because it is a fact about the device
 * worth seeing.
 */
function refreshStatus() {
    if (mStatusText == null) return;
    mStatusText.setText("Serving on the shared bridge as \"" + APP + "\".\n\n"
        + "Privileged path (Shizuku): " + shizukuState() + "\n\n"
        + "Operations the app can do without privilege work regardless of that line.");
}

function shizukuState() {
    try {
        var st = ShizukuHelper.permissionState();
        if (st == null) return "unknown";
        var state = String(st.state);
        if (state === "granted") return "granted";
        if (state === "no-binder") return "not running";
        if (state === "denied") return "denied — grant it in the Shizuku app";
        if (state === "denied-permanent") return "denied permanently — re-authorise in the Shizuku app";
        return state;
    } catch (e) {
        return "unavailable (" + e + ")";
    }
}

// ------------------------------------------------------------------ lifecycle





function onCreate(a, savedInstanceState) {
    mActivity = a;
    a.setTitle("Android");
    buildUi(a);

    var ok = registerBridge(a);
    refreshStatus();
    if (!ok) {
        mStatusText.setText("Not registered on the bridge; a CLI will answer \"no handler registered\".\n\n"
            + mStatusText.getText());
    }

    // A ticking status line, so opening the app after authorising Shizuku shows the change without a restart.
    // One second is enough for a fact that changes on human timescales.
    var handler = new Packages.android.os.Handler(Packages.android.os.Looper.getMainLooper());
    var tick = new JavaAdapter(java.lang.Runnable, {
        run: function () {
            try { if (mActivity != null) refreshStatus(); } catch (e) { }
            try { handler.postDelayed(this, 1000); } catch (e) { }
        }
    });
    handler.postDelayed(tick, 1000);
}

function onDestroy(a) {
    // No unregister: the handler closure holds the Activity, but the router is process-wide and a re-created
    // Activity re-registers under the same name in `onCreate`. Unregistering here would open a window where a CLI
    // that is already connected finds nothing — measured in `clipboard`, where a registration that came and went
    // made the CLI report "no handler registered" for an app that was plainly running.
    mActivity = null;
    mStatusText = null;
}
