// index.js — clipboard
//
// A status page, not an editor. The capability is exercised by an agent through `lib/Clipboard.js` or
// the `clipboard` CLI; a human opening this screen wants one answer: does it work right now?
//
// All the work happens in this process. There is no privileged UserService and no host handler — see
// the header of `lib/Clipboard.js` for the measurement that forced that (a `app_process` service can
// write the clipboard but is refused on read, because AMS has no process record for it).
//
// It deliberately shows no clipboard content. Reporting *that* there is text is the useful fact;
// showing it would defeat the design, which is that content never leaves the clipboard.

var mActivity = null;
var mStatus = null;
var mError = null;
var mStatusView = null;

function describeState() {
    var ctx = mActivity;
    if (ctx == null) return "no activity yet";

    var lines = [];
    if (mError != null) lines.push("error: " + mError);
    if (mStatus != null) {
        lines.push("service: " + (mStatus.service ? "available" : "unavailable"));
        lines.push("writable: " + (mStatus.writable ? "yes" : "no"));
        lines.push("verified: " + (mStatus.verified ? "yes (read-back matched)" : "no"));
        if (mStatus.fingerprint) lines.push("fingerprint: " + mStatus.fingerprint);
        if (mStatus.message) lines.push("message: " + mStatus.message);
    }
    if (lines.length === 0) lines.push("not checked yet");
    lines.push("");
    lines.push("Runs in this app's own process, which is what lets it verify:");
    lines.push("a privileged sidecar can write the clipboard but is refused on read.");
    lines.push("");
    lines.push("From the sandbox:");
    lines.push("  clipboard status");
    lines.push("  clipboard putpaste \"text\"");
    lines.push("  clipboard replace \"text\"");
    return lines.join("\n");
}

/** describeState, but a throw becomes the text rather than a blank page. */
function safeDescribe() {
    try {
        return describeState();
    } catch (e) {
        return "describeState failed: " + e + "\n" + (e && e.stack ? e.stack : "");
    }
}

/**
 * Ask for the current state. Never throws outward: the panel reports the failure instead.
 */
function check() {
    mError = null;
    try {
        mStatus = Clipboard.status(mActivity);
        if (mStatus && !mStatus.ok) mError = mStatus.message || "not ok";
    } catch (e) {
        mStatus = null;
        // Log the stack too: `String(e)` on a Java exception reaches the UI as an opaque
        // InvocationTargetException, and the useful frame is one level down.
        try {
            android.util.Log.e("clipboard", "status threw: " + e +
                (e && e.stack ? "\n" + e.stack : ""));
        } catch (eLog) { }
        mError = String(e);
    }
    if (mStatusView != null) {
        mStatusView.setText(safeDescribe());
    }
}

function buildUi() {
    var ctx = mActivity;
    var root = new android.widget.LinearLayout(ctx);
    root.setOrientation(android.widget.LinearLayout.VERTICAL);
    var pad = Math.round(16 * ctx.getResources().getDisplayMetrics().density);
    root.setPadding(pad, pad, pad, pad);

    var title = new android.widget.TextView(ctx);
    title.setText("clipboard");
    title.setTextSize(20);
    // A JS number is a double, so a 32-bit ARGB literal must be coerced to an int for the platform
    // setter — measured: without `| 0` this throws "cannot convert ... to Integer".
    title.setTextColor(0xFF222222 | 0);
    root.addView(title);

    var status = new android.widget.TextView(ctx);
    status.setText(safeDescribe());
    status.setTextSize(13);
    status.setPadding(0, pad, 0, pad);
    root.addView(status);
    mStatusView = status;

    var btn = new android.widget.Button(ctx);
    btn.setText("Check");
    btn.setOnClickListener(new JavaAdapter(android.view.View.OnClickListener, {
        onClick: function (v) { check(); },
    }));
    root.addView(btn);

    var note = new android.widget.TextView(ctx);
    note.setText(
        "Writes, verifies and pastes. Never returns clipboard content to a caller —\n" +
        "an agent must not receive whatever the user copied.\n" +
        "\n" +
        "The CLI reaches this app over an abstract socket, so keep the app alive;\n" +
        "a frozen background app cannot answer and the CLI reports \"open it once\"."
    );
    note.setTextSize(12);
    note.setTextColor(0xFF666666 | 0);
    note.setPadding(0, pad, 0, 0);
    root.addView(note);

    ctx.setContentView(root);
}

function onCreate(a, savedInstanceState) {
    // `activity` is injected after this file is evaluated, so it is captured here rather than at top
    // level — reading it at top level would capture undefined and the page would never draw.
    mActivity = a;
    buildUi();

    // The CLI-facing socket. This is the only way an agent in the sandbox can reach us: `rish -c` runs
    // shell commands and cannot call a Binder method.
    try {
        var bridge = Clipboard.startBridge(mActivity);
        if (!bridge.ok && !bridge.alreadyRunning) {
            android.util.Log.w("clipboard", "bridge did not start: " + bridge.message);
        }
    } catch (e) {
        android.util.Log.w("clipboard", "bridge start threw: " + e);
    }

    check();
}
