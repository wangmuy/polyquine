// pi/index.js
// pi coding agent: install once, then run it in the TUI.
//
// pi (https://github.com/earendil-works/pi) is a Node CLI published as
// `@earendil-works/pi-coding-agent`, requiring Node >= 22.19. It is a **TUI**, so
// this app does not try to render it: it installs pi, then hands off to the `tui`
// app, which owns the real PTY + xterm.js terminal. Rendering a TUI here would
// mean a second, worse terminal (see the tui app's header for why a terminal
// emulator is unavoidable).
//
// So this app is two things:
//   1. an **installer** with a progress view — `npm install -g` is a multi-minute
//      network operation, and it must run exactly once (see PiInstaller's marker),
//   2. a **launcher** that opens the TUI on the `pi` command.
//
// Dependencies (polyapp.json): `proot` for the sandbox and for NodeBootstrap,
// which is what supplies the Node runtime pi needs. Deliberately **not** `dsh`:
// pi has nothing to do with DeepSeek Harness, and making one app depend on the
// other would couple two unrelated tools through a shared Node install.
//
// `render: "rhino"` — native Android views from JS, the same shape as the tui app
// and nativefm.

var mActivity = null;
var mLog = null;
var mLogLines = [];
var mTitle = null;
var mUpdateScheduled = false;
var mBusy = false;

function log(msg) {
    Packages.android.util.Log.i("PiApp", String(msg));
}

function dp(v) {
    var d = mActivity.getResources().getDisplayMetrics().density;
    return Math.round(v * d);
}

// ------------------------------------------------------------------ loading view

function appendLine(text, isError) {
    var parts = String(text).split("\n");
    for (var i = 0; i < parts.length; i++) {
        if (parts[i].length === 0) continue;
        mLogLines.push((isError ? "[!] " : "") + parts[i]);
    }
    // Keep memory bounded: an npm install prints a lot, and the view only shows
    // the tail anyway.
    if (mLogLines.length > 400) {
        mLogLines = mLogLines.slice(mLogLines.length - 400);
    }
    // The fast path never builds the view, so there may be nothing to update. The
    // lines are still collected (the caller may need them for a failure report),
    // but posting to a null view would throw.
    if (mLog == null) return;
    if (mUpdateScheduled) return;
    mUpdateScheduled = true;
    // Coalesce: npm emits lines far faster than the view can lay out, and
    // re-laying out per line makes the install appear to hang.
    mLog.post(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            mUpdateScheduled = false;
            if (mLog == null) return;
            mLog.setText(mLogLines.join("\n"));
            mLog.requestLayout();
        }
    }));
}

function setTitle(t) {
    if (mTitle == null) return;
    var text = String(t);
    mTitle.post(new JavaAdapter(java.lang.Runnable, {
        run: function () { if (mTitle != null) mTitle.setText(text); }
    }));
}

function buildLayout(a) {
    var root = new Packages.android.widget.LinearLayout(a);
    root.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    root.setBackgroundColor(Packages.android.graphics.Color.parseColor("#101418"));
    root.setPadding(dp(20), dp(24), dp(20), dp(16));

    var title = new Packages.android.widget.TextView(a);
    title.setText("pi coding agent");
    title.setTextSize(20);
    title.setTextColor(Packages.android.graphics.Color.parseColor("#e6edf3"));
    root.addView(title);
    mTitle = title;

    var sub = new Packages.android.widget.TextView(a);
    sub.setText("Preparing the sandbox…");
    sub.setTextSize(12);
    sub.setTextColor(Packages.android.graphics.Color.parseColor("#8b98a5"));
    sub.setPadding(0, dp(6), 0, dp(14));
    root.addView(sub);

    var prog = new Packages.android.widget.ProgressBar(a, null,
        Packages.android.R.attr.progressBarStyleHorizontal);
    prog.setIndeterminate(true);
    root.addView(prog, new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, dp(4)));

    var scroll = new Packages.android.widget.ScrollView(a);
    var text = new Packages.android.widget.TextView(a);
    text.setTextSize(11);
    text.setTextColor(Packages.android.graphics.Color.parseColor("#8b98a5"));
    text.setHorizontallyScrolling(false);
    text.setSingleLine(false);
    text.setText("");
    mLog = text;

    var lp = new Packages.android.widget.FrameLayout.LayoutParams(
        Packages.android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.FrameLayout.LayoutParams.WRAP_CONTENT);
    scroll.addView(text, lp);
    root.addView(scroll, new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, 0, 1.0));

    var hint = new Packages.android.widget.TextView(a);
    hint.setText("First run downloads Node and installs pi — this happens once.");
    hint.setTextSize(11);
    hint.setTextColor(Packages.android.graphics.Color.parseColor("#6b7681"));
    hint.setPadding(0, dp(10), 0, 0);
    root.addView(hint);

    return root;
}

// ------------------------------------------------------------------ install + launch

/** Open the TUI app on the `pi` command. */
function launchTui(command) {
    // The shared `ScriptedActivity`, not a TUI-specific class.
    //
    // A launch mode is a property of "which app am I", and this class hosts every scripted app, so a
    // mode set for the TUI would apply to pi too — measured: `singleTop` made this handoff and the
    // TUI the *same* instance, the Intent came back to pi's own script as `onNewIntent` (a hook pi
    // does not implement), the request vanished, and pi finished itself onto the launcher. Session
    // reuse belongs to the PTY registry, which is keyed by command, not to the activity.
    var intent = new Packages.android.content.Intent(
        mActivity, HostRefs.scriptedActivity());
    intent.putExtra("extra_app_name", "tui");
    intent.putExtra("extra_script", "index");
    // Empty string (not omitted) pins the script lookup to the app root rather
    // than the conventional `js/` subdirectory.
    intent.putExtra("extra_script_dir", "");
    intent.putExtra("extra_command", JSON.stringify(command));
    // The TUI needs Android's own commands off; it is a plain terminal.
    mActivity.startActivity(intent);
}

/**
 * Whether everything pi needs is already in place.
 *
 * All three checks are a handful of `stat` calls plus one small directory listing,
 * so this is cheap enough to run on the UI thread during `onCreate`. That matters:
 * it is what lets the common case skip the setup screen entirely.
 */
function isFullyPrepared() {
    try {
        return NodeBootstrap.isReady()
            && ProotRuntime.isStaged(appContext)
            && PiInstaller.isInstalled();
    } catch (e) {
        // Treat a failed check as "not ready" and let the setup path report it,
        // rather than throwing out of onCreate and leaving a blank window.
        log("readiness check failed: " + e);
        return false;
    }
}

/**
 * Run the whole prepare-then-launch flow on a background thread.
 *
 * Both NodeBootstrap and the npm install do network IO, so this cannot run on the
 * UI thread: Android throws `NetworkOnMainThreadException` for any network access
 * there. `runOnUiThread` is used only for the view updates and the final
 * `startActivity`.
 */
function prepareAndLaunch(a) {
    var worker = new JavaAdapter(java.lang.Runnable, {
        run: function () {
            var ok = false;
            try {
                // 1. Node runtime — shared with any other sandbox tool, installed
                //    once into the persistent HOME.
                if (NodeBootstrap.isReady()) {
                    appendLine("node " + NodeBootstrap.NODE_VERSION + " already installed");
                } else {
                    appendLine("downloading node " + NodeBootstrap.NODE_VERSION + "…");
                    ok = NodeBootstrap.ensure(function (phase, fraction, message) {
                        appendLine(message);
                    });
                    if (!ok) {
                        appendLine("node bootstrap failed — cannot continue", true);
                        setTitle("Setup failed");
                        return;
                    }
                }

                // 2. the sandbox itself must exist before pi can be installed into it.
                if (!ProotRuntime.isStaged(appContext)) {
                    appendLine("extracting the sandbox (first run, this takes a while)…");
                    ProotRuntime.ensureStaged(appContext);
                    if (!ProotRuntime.isStaged(appContext)) {
                        appendLine("sandbox is not staged (assets/proot missing)", true);
                        setTitle("Setup failed");
                        return;
                    }
                }

                // 3. pi, once. The marker lives in the persistent HOME, so a second
                //    launch skips the install entirely.
                var installed = PiInstaller.ensure(function (line, isError) {
                    appendLine(line, isError === true);
                });
                if (!installed) {
                    appendLine("pi installation failed", true);
                    setTitle("Setup failed");
                    return;
                }

                ok = true;
            } catch (e) {
                appendLine("setup failed: " + e, true);
                setTitle("Setup failed");
            }
            if (!ok) return;

            appendLine("starting pi…");
            setTitle("Starting pi…");
            a.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
                run: function () {
                    // Hands off and closes this Activity, so the setup screen does
                    // not remain in the back stack behind the terminal.
                    launchTuiAndFinish(a);
                }
            }));
        }
    });
    var t = new java.lang.Thread(worker);
    t.setDaemon(true);
    t.start();
}

function onCreate(a, savedInstanceState) {
    mActivity = a;
    log("pi app onCreate");

    // Fast path: nothing to set up, so do not show a setup screen at all.
    //
    // This is the common case after the first run (Node downloaded, sandbox
    // extracted, pi installed), and showing "Starting pi…" only to be replaced a
    // moment later is pure flicker. Worse, the setup screen used to *stay* in the
    // back stack, so leaving the TUI landed on it and needed a second Back to
    // reach home.
    if (!mBusy && isFullyPrepared()) {
        log("pi is fully prepared; going straight to the TUI");
        if (tryLaunchTui()) {
            // Replace this Activity rather than stacking on top of it.
            a.finish();
            return;
        }
        // Launching failed. Fall through to build the screen so the failure is
        // actually visible: `appendLine` is a no-op without a view, and closing
        // the Activity here would dump the user back to the launcher with no
        // explanation.
        a.setContentView(buildLayout(a));
        setTitle("Failed to start");
        return;
    }

    a.setContentView(buildLayout(a));
    // Re-entering this Activity (rotation) must not start a second install: the
    // marker makes the work idempotent, and the UI thread is not blocked either way.
    if (mBusy) {
        appendLine("already preparing…");
        return;
    }
    mBusy = true;
    prepareAndLaunch(a);
}

/**
 * Start the TUI, reporting a failure instead of throwing. True on success.
 *
 * Safe to call before the view exists (the fast path): the error is still recorded
 * in `mLogLines` and the caller decides whether a screen is needed to show it.
 */
function tryLaunchTui() {
    try {
        launchTui([PiInstaller.PI_BIN]);
        return true;
    } catch (e) {
        appendLine("cannot start the TUI: " + e, true);
        setTitle("Failed to start");
        return false;
    }
}

/**
 * Open the TUI, then close this Activity.
 *
 * `finish()` is the point: `startActivity` **pushes** the TUI on top of this one, so
 * without it this Activity stays in the back stack and Back from the TUI returns
 * here instead of home. Setting up pi is not a place a user navigates back to — it
 * is a step in reaching the terminal — so the handoff should replace it.
 *
 * Order matters: launch first, so there is always something on screen when this
 * Activity goes away. Finishing first would show the launcher for a moment on
 * slower devices.
 */
function launchTuiAndFinish(a) {
    if (tryLaunchTui()) a.finish();
}

function onDestroy(a) {
    mActivity = null;
    mLog = null;
    mTitle = null;
}
