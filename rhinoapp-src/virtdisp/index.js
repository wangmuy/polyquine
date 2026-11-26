// index.js — virtdisp
//
// A management panel for the displays this app owns. It is not a viewer: showing the display to the
// user is `service.js` (a foreground overlay), which a caller starts with `virtdisp preview`. This
// page answers the questions a person has when something goes wrong:
//
//   - which displays do I own, and are they alive?
//   - create one, destroy one
//   - what is running on it, and let me move that app elsewhere
//
// Every action goes through `Virtdisp`, so the page and the CLI do exactly the same thing — a panel
// that reimplemented anything would drift from the CLI and become a source of "works in the UI, fails
// from the agent" reports.

var mActivity = null;

/** Displays this capability owns, as last listed. */
var mDisplays = [];
/** Tasks running on any display, as last listed. */
var mTasks = [];
/** Which task the single Move row refers to; kept across rebuilds. */
var mSelectedTaskIndex = 0;
/** Last transient message (success or failure), shown above the list. */
var mNotice = null;

var COL_BG = 0xFF101418 | 0;
var COL_TEXT = 0xFFE6EDF3 | 0;
var COL_DIM = 0xFF8B98A5 | 0;
var COL_OK = 0xFF3FB950 | 0;
var COL_BAD = 0xFFF85149 | 0;

function log(msg) {
    try { android.util.Log.i("virtdisp-ui", String(msg)); } catch (e) { }
}

function dp(v) {
    return Math.round(v * mActivity.getResources().getDisplayMetrics().density);
}

/** `{ok:false, message}` when the privileged process is unreachable, so callers can just check ok. */
function reload() {
    mNotice = null;
    try {
        var listed = Virtdisp.list(mActivity);
        if (listed && listed.ok && listed.displays) {
            mDisplays = listed.displays;
        } else {
            mDisplays = [];
            mNotice = { text: (listed && listed.message) || "list failed", ok: false };
        }
    } catch (e) {
        mDisplays = [];
        mNotice = { text: "list failed: " + e, ok: false };
    }
    try {
        var t = Virtdisp.tasks(mActivity);
        mTasks = (t && t.ok && t.tasks) ? t.tasks : [];
    } catch (e2) {
        mTasks = [];
    }
}

function note(text, ok) {
    mNotice = { text: String(text), ok: ok === true };
}

// ---------------------------------------------------------------- actions

function createDisplay() {
    try {
        var r = Virtdisp.create(mActivity, { width: 720, height: 1280, dpi: 320 });
        if (r && r.ok) note("created display " + r.logicalId + " (" + r.width + "x" + r.height + ")", true);
        else note((r && r.message) || "create failed", false);
    } catch (e) {
        note("create failed: " + e, false);
    }
    reload();
    buildUi();
}

function destroyDisplay(logicalId) {
    try {
        var r = Virtdisp.destroy(mActivity, String(logicalId));
        if (r && r.ok) note("destroyed display " + logicalId, true);
        else note((r && r.message) || "destroy failed", false);
    } catch (e) {
        note("destroy failed: " + e, false);
    }
    reload();
    buildUi();
}

/**
 * Move a task to another display.
 *
 * The destination list is "every display Android knows about", not just the ones we own — moving an
 * app back to the user's main screen is the common case, and offering only our own displays would
 * leave that out.
 */

/** One task as a single line, for the picker. */
function taskLabel(t) {
    return "#" + t.taskId + " " + (t.package || "?") + "  [display " + t.displayId + "]";
}

/** Choose which task to move. */
function pickTask() {
    if (mTasks.length === 0) return;
    var labels = [];
    for (var i = 0; i < mTasks.length; i++) labels.push(taskLabel(mTasks[i]));
    new android.app.AlertDialog.Builder(mActivity)
        .setTitle("Move which app?")
        .setItems(toJavaStringArray(labels), new JavaAdapter(android.content.DialogInterface.OnClickListener, {
            onClick: function (dialog, which) {
                mSelectedTaskIndex = which;
                buildUi();
            },
        }))
        .setNegativeButton("Cancel", null)
        .show();
}

/**
 * Move the selected task to a chosen display.
 *
 * The destination list is "every display Android knows about", not just the ones we own — moving an
 * app back to the user's main screen is the common case, and offering only our own displays would
 * leave that out. Display 0 comes first for the same reason.
 */
function moveSelectedTask() {
    if (mTasks.length === 0) return;
    if (mSelectedTaskIndex >= mTasks.length) mSelectedTaskIndex = 0;
    var taskId = mTasks[mSelectedTaskIndex].taskId;

    var options = [{ label: "main screen (0)", value: 0 }];
    for (var i = 0; i < mDisplays.length; i++) {
        options.push({ label: "display " + mDisplays[i].logicalId, value: Number(mDisplays[i].logicalId) });
    }
    var labels = [];
    for (var j = 0; j < options.length; j++) labels.push(options[j].label);

    new android.app.AlertDialog.Builder(mActivity)
        .setTitle("Move " + taskLabel(mTasks[mSelectedTaskIndex]) + " to")
        .setItems(toJavaStringArray(labels), new JavaAdapter(android.content.DialogInterface.OnClickListener, {
            onClick: function (dialog, which) {
                var target = options[which].value;
                try {
                    var r = Virtdisp.move(mActivity, Number(taskId), target);
                    if (r && r.ok) note("moved task " + taskId + " to display " + target, true);
                    else note((r && r.message) || "move failed", false);
                } catch (e) {
                    note("move failed: " + e, false);
                }
                reload();
                buildUi();
            },
        }))
        .setNegativeButton("Cancel", null)
        .show();
}

/**
 * Launch a package on a display.
 *
 * The package list comes from `pm list packages` rather than a hardcoded set, because "what can I
 * launch" is exactly what a person cannot guess.
 */
function launchOn(logicalId) {
    // Off the UI thread: resolving a launch Intent for every installed package is a scan over
    // hundreds of packages, and doing it in the click handler freezes the list for a noticeable
    // moment. The dialog is shown once the list exists.
    note("listing launchable apps…", true);
    buildUi();
    new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            var packages = listLaunchablePackages();
            new android.os.Handler(android.os.Looper.getMainLooper()).post(
                new JavaAdapter(java.lang.Runnable, {
                    run: function () { showLaunchPicker(logicalId, packages); },
                }));
        },
    })).start();
}

function showLaunchPicker(logicalId, packages) {
    if (packages.length === 0) {
        note("no launchable apps found", false);
        buildUi();
        return;
    }
    new android.app.AlertDialog.Builder(mActivity)
        .setTitle("Launch on display " + logicalId + " (" + packages.length + ")")
        .setItems(toJavaStringArray(packages), new JavaAdapter(android.content.DialogInterface.OnClickListener, {
            onClick: function (dialog, which) {
                var pkg = packages[which];
                try {
                    var r = Virtdisp.launch(mActivity, String(logicalId), pkg, null);
                    if (r && r.ok) note("launched " + pkg + " on " + logicalId, true);
                    else note((r && r.message) || "launch failed", false);
                } catch (e) {
                    note("launch failed: " + e, false);
                }
                reload();
                buildUi();
            },
        }))
        .setNegativeButton("Cancel", null)
        .show();
}

/** `pm list packages`, sorted and stripped of the `package:` prefix. Empty when unavailable. */
/**
 * Packages that can actually be launched — those the package manager resolves a launch Intent for.
 *
 * `pm list packages` is the wrong question: it returns **every** installed package, including
 * overlays, providers, shared libraries and system components that have no launcher activity at all.
 * Measured on this device, the raw list is dominated by entries like `android.overlay.common` and
 * `com.android.adservices.api`; picking one produced `Activity not started, unable to resolve Intent`,
 * i.e. a list where most rows cannot work.
 *
 * Asking the package manager for the launch Intent is the same check `launch` performs, so a row that
 * appears here is one `launch` will accept.
 *
 * `pm list packages` is still used to enumerate, because it is one call; the per-package resolve then
 * filters. Resolving is cheap (an in-memory lookup after the first scan) and this runs off the UI
 * thread — see the caller.
 */
function listLaunchablePackages() {
    var all = [];
    try {
        var p = java.lang.Runtime.getRuntime().exec(["sh", "-c", "pm list packages 2>/dev/null"]);
        var reader = new java.io.BufferedReader(new java.io.InputStreamReader(p.getInputStream(), "UTF-8"));
        var line;
        while ((line = reader.readLine()) != null) {
            var t = String(line);
            if (t.indexOf("package:") === 0) all.push(t.substring(8));
        }
        reader.close();
        p.waitFor();
    } catch (e) {
        log("pm list failed: " + e);
        return [];
    }

    var pm = mActivity.getPackageManager();
    var out = [];
    for (var i = 0; i < all.length; i++) {
        try {
            if (pm.getLaunchIntentForPackage(all[i]) != null) out.push(all[i]);
        } catch (eResolve) { }
    }
    out.sort();
    log("launchable packages: " + out.length + " of " + all.length);
    return out;
}

/** A JS array of strings as the `String[]` an AlertDialog wants. */
function toJavaStringArray(arr) {
    var a = java.lang.reflect.Array.newInstance(java.lang.String, arr.length);
    for (var i = 0; i < arr.length; i++) a[i] = new java.lang.String(String(arr[i]));
    return a;
}

/**
 * Show what is running on [logicalId] in a floating window.
 *
 * The overlay Service cannot show this page's display — a virtual display belongs to the privileged
 * process that created it, and the Service is a different process, so it makes its own. That leaves
 * one thing to carry across: **which app** to put on it. Without a package the Service builds an empty
 * display, and the user sees a black rectangle that looks broken.
 *
 * So resolve the app from the task list first: whatever is running on that display is what the user
 * expects to see.
 */
function togglePreview(logicalId) {
    // **Refresh first.** `mTasks` is a snapshot from the last `reload()`, and the app the user just
    // launched is not in it — measured: `tasks=6 pkg=null` for a display that plainly had a running
    // app, which produced an empty preview and a black window. Acting on a stale snapshot is the
    // whole bug; asking again costs one round trip.
    reload();
    var pkg = null;
    var activity = null;
    for (var i = 0; i < mTasks.length; i++) {
        if (String(mTasks[i].displayId) === String(logicalId)) {
            pkg = mTasks[i].package;
            activity = mTasks[i].activity;
            break;
        }
    }
    // Say what was resolved before acting: a `package` that silently comes out null produces an
    // empty display and a black window, which looks exactly like a broken frame pipeline.
    var diag = "preview diag: want display=" + logicalId + " tasks=" + mTasks.length + " pkg=" + pkg;
    try { android.util.Log.i("virtdisp-ui", diag); } catch (eD) { }
    // Name the display, so the preview **shows it** instead of creating a look-alike. This is the id the
    // whole command is named after; before this it was resolved to a package name and then dropped.
    var opts = { id: String(logicalId) };
    if (pkg) {
        opts["package"] = pkg;
        if (activity) opts.activity = activity;
    }
    try {
        var r = Virtdisp.preview(mActivity, opts);
        if (r && r.ok) {
            note(pkg ? ("preview of " + pkg + " starting") : "preview starting (no app on that display)",
                true);
        } else {
            note((r && r.message) || "preview failed", false);
        }
    } catch (e) {
        note("preview failed: " + e, false);
    }
    buildUi();
}

function stopPreview() {
    try {
        var r = Virtdisp.preview(mActivity, { stop: true });
        note(r && r.ok ? "preview stopped" : ((r && r.message) || "stop failed"), r && r.ok);
    } catch (e) {
        note("stop failed: " + e, false);
    }
    buildUi();
}

// ---------------------------------------------------------------- UI

function text(ctx, s, size, color) {
    var v = new android.widget.TextView(ctx);
    v.setText(s);
    v.setTextSize(size);
    v.setTextColor(color);
    return v;
}

function button(ctx, label, onClick) {
    var b = new android.widget.Button(ctx);
    b.setText(label);
    b.setOnClickListener(new JavaAdapter(android.view.View.OnClickListener, {
        onClick: function (v) { onClick(); },
    }));
    return b;
}

function divider(ctx) {
    var v = new android.view.View(ctx);
    v.setLayoutParams(new android.widget.LinearLayout.LayoutParams(
        android.widget.LinearLayout.LayoutParams.MATCH_PARENT, dp(1)));
    v.setBackgroundColor(0xFF30363D | 0);
    return v;
}

function buildUi() {
    var ctx = mActivity;
    var root = new android.widget.LinearLayout(ctx);
    root.setOrientation(android.widget.LinearLayout.VERTICAL);
    root.setPadding(dp(14), dp(14), dp(14), dp(14));

    root.addView(text(ctx, "virtdisp", 22, COL_TEXT));
    root.addView(text(ctx,
        "Owns virtual displays. Showing one to the user is a floating window, not this page.",
        11, COL_DIM));

    if (mNotice != null) {
        var n = text(ctx, mNotice.text, 12, mNotice.ok ? COL_OK : COL_BAD);
        n.setPadding(0, dp(8), 0, dp(8));
        root.addView(n);
    }

    // --- actions
    var actions = new android.widget.LinearLayout(ctx);
    actions.setOrientation(android.widget.LinearLayout.HORIZONTAL);
    actions.setPadding(0, dp(10), 0, dp(10));
    actions.addView(button(ctx, "Create", function () { createDisplay(); }));
    actions.addView(button(ctx, "Refresh", function () { reload(); buildUi(); }));
    actions.addView(button(ctx, "Stop preview", function () { stopPreview(); }));
    root.addView(actions);
    root.addView(divider(ctx));

    // --- displays
    root.addView(text(ctx, "Displays (" + mDisplays.length + ")", 14, COL_TEXT));
    if (mDisplays.length === 0) {
        var none = text(ctx, "none — press Create", 12, COL_DIM);
        none.setPadding(0, dp(6), 0, dp(10));
        root.addView(none);
    }
    for (var i = 0; i < mDisplays.length; i++) {
        var d = mDisplays[i];
        var card = new android.widget.LinearLayout(ctx);
        card.setOrientation(android.widget.LinearLayout.VERTICAL);
        card.setPadding(0, dp(6), 0, dp(6));

        card.addView(text(ctx,
            "display " + d.logicalId + "  " + (d.width || "?") + "x" + (d.height || "?"),
            13, COL_TEXT));
        card.addView(text(ctx, "id " + d.id, 10, COL_DIM));

        var row = new android.widget.LinearLayout(ctx);
        row.setOrientation(android.widget.LinearLayout.HORIZONTAL);
        // `let`-free closure: capture the id per iteration, otherwise every button acts on the last one.
        row.addView(makeLaunchButton(ctx, d.logicalId));
        row.addView(makePreviewButton(ctx, d.logicalId));
        row.addView(makeDestroyButton(ctx, d.logicalId));
        card.addView(row);
        root.addView(card);
    }

    root.addView(divider(ctx));

    // --- tasks
    //
    // One row, not one row per task. A task list is a **picker** here: the only thing a person does
    // with it is choose an app and move it. Rendering every task as its own line turned a two-step
    // choice into a wall of rows — eight tasks meant eight near-identical lines, each with its own
    // button, and the display list above was pushed off screen.
    root.addView(text(ctx, "Move an app (" + mTasks.length + ")", 14, COL_TEXT));
    if (mTasks.length === 0) {
        root.addView(text(ctx, "none, or the privileged process has no task list", 12, COL_DIM));
    } else {
        if (mSelectedTaskIndex >= mTasks.length) mSelectedTaskIndex = 0;
        var moveRow = new android.widget.LinearLayout(ctx);
        moveRow.setOrientation(android.widget.LinearLayout.HORIZONTAL);

        var taskPick = new android.widget.TextView(ctx);
        taskPick.setText(taskLabel(mTasks[mSelectedTaskIndex]));
        taskPick.setTextSize(12);
        taskPick.setTextColor(COL_TEXT);
        taskPick.setSingleLine(true);
        taskPick.setEllipsize(android.text.TextUtils.TruncateAt.END);
        taskPick.setPadding(0, 0, dp(8), 0);
        // Opens the same list the old per-row buttons implied, but as a choice of **task**.
        taskPick.setOnClickListener(new JavaAdapter(android.view.View.OnClickListener, {
            onClick: function (v) { pickTask(); },
        }));
        taskPick.setLayoutParams(new android.widget.LinearLayout.LayoutParams(
            0, android.widget.LinearLayout.LayoutParams.WRAP_CONTENT, 1.0));
        moveRow.addView(taskPick);
        moveRow.addView(button(ctx, "Move", function () { moveSelectedTask(); }));
        root.addView(moveRow);
    }

    var scroll = new android.widget.ScrollView(ctx);
    scroll.addView(root);
    ctx.setContentView(scroll);
}

/** Per-display buttons as separate functions so each closure captures its own id. */
function makeLaunchButton(ctx, logicalId) {
    return button(ctx, "Launch", function () { launchOn(logicalId); });
}

function makePreviewButton(ctx, logicalId) {
    return button(ctx, "Preview", function () { togglePreview(logicalId); });
}

function makeDestroyButton(ctx, logicalId) {
    return button(ctx, "Destroy", function () { destroyDisplay(logicalId); });
}

/** True while a posted retry is already queued, so refreshes do not pile up. */
var mRetryQueued = false;

/**
 * Reload, and if the privileged process is still binding, ask again shortly.
 *
 * The bind callback runs on the main thread, so a main-thread caller cannot wait for it (a sleep
 * there blocks the callback itself and the app is killed for not responding). Posting a retry is
 * what makes progress without blocking: the UI thread returns to the looper, the callback runs, and
 * the next attempt finds the service.
 */
function reloadUntilReady(attempt) {
    reload();
    buildUi();
    var pending = mNotice != null && !mNotice.ok && /starting|retry/i.test(mNotice.text);
    if (!pending || attempt >= 12 || mRetryQueued) return;
    mRetryQueued = true;
    try {
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(
            new JavaAdapter(java.lang.Runnable, {
                run: function () { mRetryQueued = false; reloadUntilReady(attempt + 1); },
            }), 600);
    } catch (ePost) {
        mRetryQueued = false;
        android.util.Log.w("virtdisp-ui", "cannot post retry: " + ePost);
    }
}

function onCreate(a, savedInstanceState) {
    // `activity` is injected after this file is evaluated, so it is captured here rather than at top
    // level — reading it at top level would capture undefined and the page would never draw.
    mActivity = a;

    // Publish the bridge so the CLI can reach this app's privileged process. Without it the process
    // exists but nothing can talk to it, and every CLI command reports "not reachable".
    try {
        var started = Virtdisp.startBridge(mActivity);
        if (!started.ok && !started.alreadyRunning) {
            android.util.Log.w("virtdisp", "bridge did not start: " + started.message);
        }
    } catch (e) {
        android.util.Log.w("virtdisp", "bridge start threw: " + e);
    }

    reloadUntilReady(0);
}

function onResume() {
    if (mActivity == null) return;
    reloadUntilReady(0);
}
