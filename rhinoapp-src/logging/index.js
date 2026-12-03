// rhinoapp-src/logging/index.js
//
// **Naming constraint, learned the hard way:** `ScriptedActivity` maps the Android lifecycle onto same-named
// top-level functions, so `onCreate` / `onStart` / `onResume` / `onPause` / `onStop` / `onDestroy` /
// `onBackPressed` are all reserved. A capture function called `onStart` was invoked by
// `Activity.onStart` on every screen appearance, so the app refused before the user pressed anything.
// Measured stack:
//
//   ScriptedActivity.onStart(ScriptedActivity.kt:108)
//   Interpreter$DoNew.execute   <- a JS function was *constructed* as the handler
//
// Hence `startCapture` / `stopCapture`.
//// rhinoapp-src/logging/index.js
//
// The logging app's UI: choose the lowest acceptable privilege layer, start and stop a capture, and open what
// was captured.
//
// ## Why the layer choice is a setting and not a hidden fallback
//
// A user who is told "layer: Shizuku" when they chose su learns something is wrong with their root. A user told
// nothing learns nothing. So the active layer is shown while capturing, and a refusal names each layer's own
// failure — `rish` already distinguishes "frozen" from "not installed", and that difference is the only
// actionable part of the message.
//
// ## Why the file list shows size and time
//
// Five files are kept (see `LogStore`), so a sixth capture deletes the first. Showing the retained window is what
// lets a user notice that the log they are about to overwrite is the one they still need.

var mActivity = null;
var mRoot = null;
var mStatusText = null;
var mListContainer = null;
var mStartBtn = null;
var mStopBtn = null;
var mLayerGroup = null;
var mMinimum = 2;          // default: accept Shizuku; su is preferred when present regardless
var mStatusTimer = null;
/** Set when the file list must be re-rendered because a new session appeared. */
var mListNeedsSession = false;

function log(msg) {
    Packages.android.util.Log.i("LoggingApp", String(msg));
}

function dp(v) {
    return Math.round(Number(v) * mActivity.getResources().getDisplayMetrics().density);
}

/**
 * An explicit Intent for `ScriptedService`.
 *
 * **Not `new Intent(context, ScriptedService.class)`.** In Rhino a `Packages.x.Y` reference is a *class wrapper*
 * that exposes static members, so reading `.class` off it throws
 * `InternalError: Java 类 "…ScriptedService" 没有名为 "class" 的公共实例字段或方法` — measured on this screen, and
 * already recorded in `rhinoapp-src/dexify/index.js`. `java.lang.Class.forName` is not the fix either: it uses the
 * boot loader and cannot see this app's own classes.
 *
 * `setClassName(packageName, name)` is the form that works, and it is what
 * `rhinoapp-src/virtdisp/host/handler.js` uses to launch an activity by name.
 */
function serviceIntent() {
    var intent = new Packages.android.content.Intent();
    intent.setClassName(mActivity.getPackageName(),
        "io.github.wangmuy.polyquine.ScriptedService");
    return intent;
}

// Secondary text colour. A literal grey rather than `Color.rgb(...)`: on this screen those calls rendered
// **yellow** on white (measured in a screenshot), so the value is stated as one parseable colour instead of an
// integer that some path reinterprets.
var TEXT_MUTED = "#6E6E6E";
// ------------------------------------------------------------------ layout

function buildLayout(a) {
    var root = new Packages.android.widget.ScrollView(a);
    var box = new Packages.android.widget.LinearLayout(a);
    box.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    box.setPadding(dp(16), dp(16), dp(16), dp(16));
    root.addView(box);

    var title = new Packages.android.widget.TextView(a);
    title.setText("Log capture");
    title.setTextSize(22);
    box.addView(title);

    var hint = new Packages.android.widget.TextView(a);
    hint.setText("Captures this app's logcat to a file. Keeps the newest " + LogStore.KEEP + " captures.");
    hint.setTextSize(13);
    hint.setTextColor(Packages.android.graphics.Color.parseColor(TEXT_MUTED));
    hint.setPadding(0, dp(4), 0, dp(14));
    box.addView(hint);

    // --- lowest acceptable layer
    var layerTitle = new Packages.android.widget.TextView(a);
    layerTitle.setText("Lowest acceptable layer");
    layerTitle.setTextSize(14);
    box.addView(layerTitle);

    mLayerGroup = new Packages.android.widget.RadioGroup(a);
    mLayerGroup.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);

    var rb1 = new Packages.android.widget.RadioButton(a);
    rb1.setText("su / root");
    rb1.setId(1);
    var rb2 = new Packages.android.widget.RadioButton(a);
    rb2.setText("Shizuku (UserService)");
    rb2.setId(2);
    mLayerGroup.addView(rb1);
    mLayerGroup.addView(rb2);
    mLayerGroup.check(mMinimum);
    mLayerGroup.setOnCheckedChangeListener(new JavaAdapter(
        Packages.android.widget.RadioGroup.OnCheckedChangeListener, {
            onCheckedChanged: function (group, checkedId) {
                mMinimum = Number(checkedId);
                log("minimum layer set to " + mMinimum);
            }
        }));
    box.addView(mLayerGroup);

    var layerNote = new Packages.android.widget.TextView(a);
    layerNote.setText("su is used whenever available, whichever minimum is selected.");
    layerNote.setTextSize(12);
    layerNote.setTextColor(Packages.android.graphics.Color.parseColor(TEXT_MUTED));
    layerNote.setPadding(0, dp(2), 0, dp(14));
    box.addView(layerNote);

    // --- start / stop
    var row = new Packages.android.widget.LinearLayout(a);
    row.setOrientation(Packages.android.widget.LinearLayout.HORIZONTAL);

    mStartBtn = new Packages.android.widget.Button(a);
    mStartBtn.setText("Start");
    mStartBtn.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function (v) { startCapture(); }
    }));
    row.addView(mStartBtn);

    mStopBtn = new Packages.android.widget.Button(a);
    mStopBtn.setText("Stop");
    mStopBtn.setEnabled(false);
    mStopBtn.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function (v) { stopCapture(); }
    }));
    row.addView(mStopBtn);


    box.addView(row);

    // --- status
    mStatusText = new Packages.android.widget.TextView(a);
    mStatusText.setTextSize(13);
    mStatusText.setPadding(0, dp(12), 0, dp(12));
    box.addView(mStatusText);

    // --- captured files
    var listTitle = new Packages.android.widget.TextView(a);
    listTitle.setText("Captured files");
    listTitle.setTextSize(14);
    box.addView(listTitle);

    mListContainer = new Packages.android.widget.LinearLayout(a);
    mListContainer.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    box.addView(mListContainer);

    a.setContentView(root);
    return root;
}

// ------------------------------------------------------------------ actions


/**
 * Start a capture.
 *
 * The refusal path is the important one: when no layer meets the minimum this shows each layer's own reason and
 * creates nothing. A capture that started anyway would produce a file that looks like evidence and is not.
 */
/**
 * Start a capture **by starting the Service**, not by calling its logic.
 *
 * `startForeground` needs a `Service`; the Activity has no such method, so calling `LogCaptureService.start` here
 * would fail at exactly the step that keeps the process alive. The Service is `ScriptedService`, named by
 * `extra_script` — which is the dispatch form that needs **no manifest edit**, and its action-prefix sibling would
 * need one `<action>` per script.
 *
 * Refusals still happen here, because the reason has to be shown on screen and a Service has no UI. So this probes
 * first, and only starts the Service when a layer is usable; the Service re-checks, because it owns the state.
 */
/** How many times to re-probe while the UserService binding is still in flight. */
var BIND_RETRIES = 6;

/** Delay between retries. The binding completes in well under a second once Shizuku answers. */
var BIND_RETRY_MS = 1200;

/**
 * Start a capture, retrying while a layer is still binding.
 *
 * The Shizuku UserService binding is **asynchronous**: `UserServiceBinder.request` returns immediately and the stub
 * appears later, so the first probe after a cold start legitimately answers `state=binding`. Measured: the first tap
 * reported `stub not ready yet (state=binding)` and only a later attempt succeeded. Treating that as a refusal
 * would make the app look broken on its first use and fine afterwards — the worst shape, because it is
 * unreproducible once the binding is warm.
 */
function startCapture(attempt) {
    var n = attempt == null ? 0 : Number(attempt);
    var chosen = LogLayers.select(mActivity, mMinimum);
    if (!chosen.ok) {
        if (chosen.pending && n < BIND_RETRIES) {
            mStatusText.setText("Waiting for the Shizuku binding... (" + (n + 1) + "/" + BIND_RETRIES + ")");
            new Packages.android.os.Handler(Packages.android.os.Looper.getMainLooper()).postDelayed(
                new JavaAdapter(java.lang.Runnable, { run: function () { startCapture(n + 1); } }),
                BIND_RETRY_MS);
            return;
        }
        showRefusal(chosen);
        return;
    }

    try {
        var intent = serviceIntent();
        intent.putExtra("extra_script", "service");
        intent.putExtra("logging.minimum", Number(mMinimum));
        mActivity.startService(intent);
        log("startService issued, layer=" + chosen.layer);
    } catch (e) {
        // Log as well as show: this failure is silent on screen when the status view is later overwritten,
        // which is what made an initial run look like "the tap did nothing".
        log("startService failed: " + e);
        mStatusText.setText("Cannot start the capture service: " + e);
        return;
    }

    mStartBtn.setEnabled(false);
    mStopBtn.setEnabled(true);
    mListNeedsSession = true;
    mStatusText.setText("Starting...");
    // The Service does the binding and the foreground call; give it a moment before the first status read, so the
    // screen does not flash "Idle" between the tap and the Service's first tick.
    new Packages.android.os.Handler(Packages.android.os.Looper.getMainLooper()).postDelayed(
        new JavaAdapter(java.lang.Runnable, { run: function () { refreshStatus(); } }), 800);
}

/**
 * Stop the capture **by stopping the Service**.
 *
 * The Service owns the writer and the foreground notification, and its `onDestroy` closes both. Stopping it here
 * rather than calling into its logic keeps one owner: a capture stopped from the UI but left running in the Service
 * would keep writing to a file the user believes is finished.
 */
function stopCapture() {
    try {
        mActivity.stopService(serviceIntent());
        log("stopService issued");
    } catch (e) {
        log("stopService failed: " + e);
    }
    mStartBtn.setEnabled(true);
    mStopBtn.setEnabled(false);
    // The Service's onDestroy runs on the main thread, so its prune has happened by the time this is read.
    new Packages.android.os.Handler(Packages.android.os.Looper.getMainLooper()).postDelayed(
        new JavaAdapter(java.lang.Runnable, {
            run: function () {
                refreshStatus();
                renderFileList();
            }
        }), 500);
}

/**
 * Explain why capture did not start.
 *
 * Each layer is reported separately and in its own words. Collapsing them into "no usable layer" would throw away
 * the one sentence that tells the user what to do — for a frozen Shizuku that sentence is "open it for a few
 * seconds", which is a fix; "unavailable" is not.
 */
function showRefusal(r) {
    var parts = [];
    parts.push("Cannot capture.");
    if (r.su != null && !r.su.ok) {
        parts.push("");
        parts.push("su: " + r.su.reason);
        if (r.su.detail != null) parts.push("  " + r.su.detail);
    }
    if (r.shizuku != null && !r.shizuku.ok) {
        parts.push("");
        parts.push("Shizuku UserService: " + r.shizuku.reason);
        if (r.shizuku.detail != null) parts.push("  " + r.shizuku.detail);
    }
    if (r.reason != null) {
        parts.push("");
        parts.push(r.reason);
    }
    var text = parts.join("\n");
    mStatusText.setText(text);
    log("refused: " + text.replace(/\n/g, " | "));

    // Also in a dialog: the status view is small, and a multi-line refusal is the whole answer to the tap.
    try {
        new Packages.android.app.AlertDialog.Builder(mActivity)
            .setTitle("Cannot capture")
            .setMessage(text)
            .setPositiveButton("OK", null)
            .show();
    } catch (e) {
        log("dialog failed: " + e);
    }
}

/** Refresh the status line, including the growing file size while capturing. */
function refreshStatus() {
    var st = LogCaptureService.status();
    if (!st.running) {
        mStatusText.setText("Idle. " + LogStore.list().length + " capture(s) kept.");
        return;
    }
    var layerName = st.layer === 1 ? "su" : "Shizuku";
    mStatusText.setText("Capturing via " + layerName + "\n" + st.file + "\n" +
        LogStore.humanSize(st.bytes));

    // The list is rendered once per Stop, so a running capture is not in it yet — measured: the screen said
    // "Capturing ... 82.1 KB" above "Nothing captured yet", which reads as the capture having produced nothing.
    // Re-rendering on every tick is cheap (five rows) and keeps the two halves of the screen consistent.
    if (mListNeedsSession) {
        mListNeedsSession = false;
        renderFileList();
    }
}


function renderFileList() {
    if (mListContainer == null) return;
    mListContainer.removeAllViews();

    var files = LogStore.list();
    if (files.length === 0) {
        var empty = new Packages.android.widget.TextView(mActivity);
        empty.setText("Nothing captured yet.");
        empty.setTextSize(13);
        empty.setTextColor(Packages.android.graphics.Color.parseColor(TEXT_MUTED));
        mListContainer.addView(empty);
        return;
    }

    for (var i = 0; i < files.length; i++) {
        (function (entry) {
            var row = new Packages.android.widget.LinearLayout(mActivity);
            row.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
            row.setPadding(0, dp(8), 0, dp(8));

            var name = new Packages.android.widget.TextView(mActivity);
            name.setText(entry.name);
            name.setTextSize(14);
            row.addView(name);

            var meta = new Packages.android.widget.TextView(mActivity);
            meta.setText(LogStore.humanSize(entry.bytes) + " · " + formatTime(entry.modified));
            meta.setTextSize(12);
            meta.setTextColor(Packages.android.graphics.Color.parseColor(TEXT_MUTED));
            row.addView(meta);

            // The whole row opens the file, rather than a separate button: one target, no ambiguity about which
            // file a trailing button belongs to.
            row.setClickable(true);
            row.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
                onClick: function (v) { openInFilemanager(entry.file); }
            }));

            mListContainer.addView(row);
        })(files[i]);
    }
}

/**
 * Open a captured file in `filemanager`.
 *
 * `filemanager` gained an optional starting path for this: without it the app always opens at `filesDir`, which
 * would leave the user to navigate to `logs/` themselves every time.
 */
function openInFilemanager(file) {
    try {
        // `setClassName`, not `Intent(context, X.class)` — the same Rhino rule as `serviceIntent`: a `Packages.x.Y`
        // reference is a class wrapper, so reading `.class` off it throws. Measured twice in this file, first for
        // `ScriptedService` and then here for `HummerPageActivity`.
        var intent = new Packages.android.content.Intent();
        intent.setClassName(mActivity.getPackageName(),
            "io.github.wangmuy.polyquine.HummerPageActivity");
        intent.putExtra("extra_app_name", "filemanager");
        intent.putExtra("extra_initial_path", String(file.getParentFile().getAbsolutePath()));
        mActivity.startActivity(intent);
        log("opened filemanager at " + file.getParentFile().getAbsolutePath());
    } catch (e) {
        log("openInFilemanager failed: " + e);
    }
}

function formatTime(ms) {
    var cal = java.util.Calendar.getInstance();
    cal.setTime(new java.util.Date(Number(ms)));
    return cal.get(java.util.Calendar.YEAR) + "-" +
        pad2(cal.get(java.util.Calendar.MONTH) + 1) + "-" +
        pad2(cal.get(java.util.Calendar.DAY_OF_MONTH)) + " " +
        pad2(cal.get(java.util.Calendar.HOUR_OF_DAY)) + ":" +
        pad2(cal.get(java.util.Calendar.MINUTE));
}

function pad2(v) {
    var s = String(Number(v));
    return s.length < 2 ? "0" + s : s;
}

// ------------------------------------------------------------------ lifecycle

function onCreate(a) {
    mActivity = a;
    a.setTitle("Logging");
    mRoot = buildLayout(a);
    renderFileList();
    refreshStatus();

    // While capturing, the size grows; a 1 s tick is enough to show progress without keeping the CPU awake.
    mStatusTimer = new Packages.android.os.Handler(Packages.android.os.Looper.getMainLooper());
    var tick = new JavaAdapter(java.lang.Runnable, {
        run: function () {
            try {
                if (mStartBtn != null && !mStartBtn.isEnabled()) refreshStatus();
            } catch (e) { }
            if (mStatusTimer != null) mStatusTimer.postDelayed(this, 1000);
        }
    });
    mStatusTimer.postDelayed(tick, 1000);
}

function onDestroy() {
    if (mStatusTimer != null) {
        mStatusTimer.removeCallbacksAndMessages(null);
        mStatusTimer = null;
    }
    // The Service owns the capture, so leaving this screen must not stop it — that is the whole point of running
    // it in a foreground Service.
    mActivity = null;
}
