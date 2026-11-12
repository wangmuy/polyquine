// index.js — clipboard
//
// A probe page, in the same spirit as virtdisp's: this app's product is its library, its handler and
// its CLI. The page exists so the app can be opened and its one interesting question answered — is
// the clipboard writable **and verifiable** right now?
//
// It deliberately shows no clipboard content. Reading the clipboard to display it here would defeat
// the design, which is that content never leaves the clipboard: an agent learns success and a
// fingerprint, nothing more.

var mActivity = null;

/** Last status object, or null when the last check failed. */
var mStatus = null;
/** Why the last check failed, or null. */
var mError = null;
/** The TextView that carries the answer, so a button can update it without rebuilding the page. */
var mStatusView = null;

function describeState() {
    var ctx = mActivity;
    if (ctx == null) return "no activity yet";

    var lines = [];

    if (mError != null) {
        lines.push("error: " + mError);
    }
    try { lines.push(probeMainProcessRead()); } catch (e0) { lines.push("read: probe threw " + e0); }
    if (mStatus != null) {
        lines.push("service: " + (mStatus.service ? "available" : "unavailable"));
        lines.push("writable: " + (mStatus.writable ? "yes" : "no"));
        lines.push("verified: " + (mStatus.verified ? "yes (read-back matched)" : "no"));
        // Without this line "verified: no" reads like the write failed. It did not — the read-back
        // is refused because this process is not a registered app to the system.
        if (mStatus.note) lines.push("");
        if (mStatus.note) lines.push(mStatus.note);
        if (mStatus.fingerprint) lines.push("fingerprint: " + mStatus.fingerprint);
        if (mStatus.message) lines.push("message: " + mStatus.message);
    }
    if (lines.length === 0) lines.push("not checked yet");

    // The bind is asynchronous and the first attempt races it, so say that rather than leaving a
    // bare "not ready" that reads like a permanent failure.
    lines.push("");
    lines.push("handler: " + safeHandlerPath(ctx));
    lines.push("Needs Shizuku. If this says not ready, press Check again —");
    lines.push("the binder callback arrives on the same thread this page runs on,");
    lines.push("so the first attempt usually reports it before it has landed.");
    return lines.join("\n");
}

function safeHandlerPath(ctx) {
    try {
        return Clipboard.handlerPath(ctx);
    } catch (e) {
        return "unavailable (" + e + ")";
    }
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
 * Ask the privileged process for the current state.
 *
 * Runs on the UI thread — where `Native`/the page lives and where the binder callback also arrives.
 * Never throws outward: the panel reports the failure instead.
 */
function check() {
    mError = null;
    try {
        var ctx = mActivity;
        var st = Clipboard.status(ctx);
        if (st && st.ok) {
            mStatus = st;
        } else {
            mStatus = st;
            mError = (st && st.message) ? st.message : "not ready";
        }
    } catch (e) {
        mStatus = null;
        mError = String(e);
    }
    if (mStatusView != null) mStatusView.setText(safeDescribe());
}

/**
 * Read the clipboard **from this process**.
 *
 * This is the experiment that decides whether verification is possible at all. `ScriptedActivity`
 * runs in the app's own process, which IS registered with AMS, so `getPrimaryClip` should be allowed
 * here even though the privileged UserService is refused. If it works, the clipboard capability
 * belongs in this process and needs no UserService, no handler and no socket.
 *
 * Returns a diagnostic string. Never returns the content itself — the same rule the rest of this
 * capability follows.
 */
function probeMainProcessRead() {
    try {
        var cm = mActivity.getSystemService(
            Packages.android.content.Context.CLIPBOARD_SERVICE);
        if (cm == null) return "read: clipboard service unavailable";
        var clip = cm.getPrimaryClip();
        if (clip == null) return "read: OK (clipboard is empty)";
        var n = clip.getItemCount();
        var hasText = false;
        if (n > 0) {
            var item = clip.getItemAt(0);
            hasText = item != null && item.getText() != null;
        }
        // Deliberately does not print the text: reporting that it has text is the useful fact.
        return "read: OK (items=" + n + " hasText=" + hasText + ")";
    } catch (e) {
        return "read: REFUSED (" + e + ")";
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
    // setter — measured in virtdisp: without `| 0` this throws "cannot convert ... to Integer".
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
        "Writes and pastes from an agent. Never returns clipboard content to a caller.\n" +
        "\n" +
        "From the sandbox:\n" +
        "  clipboard status\n" +
        "  clipboard putpaste \"text\"\n" +
        "  clipboard replace \"text\"\n" +
        "\n" +
        "No `get`: an agent must not receive whatever the user copied.\n" +
        "\n" +
        "verified may stay no on this platform: the system refuses a read-back from a\n" +
        "process that is not a registered app, so the write is issued but unverified."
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

    // Bind the privileged process so the CLI can reach it. Without this the process exists but
    // nothing can talk to it, and the CLI would report "not reachable" forever. Kept out of buildUi
    // so a UI failure cannot take the CLI down with it.
    try {
        var bound = Clipboard.ensureBound(mActivity);
        if (bound == null) {
            android.util.Log.i("clipboard", "service not ready yet: " + Clipboard.bindState());
        }
    } catch (e) {
        android.util.Log.w("clipboard", "bind threw: " + e);
    }

    // The CLI-facing socket. Separate from the bind above: the bind reaches the privileged process,
    // this lets an agent reach *us*. Either can fail without the other.
    try {
        var bridge = Clipboard.startBridge(mActivity);
        if (!bridge.ok && !bridge.alreadyRunning) {
            android.util.Log.w("clipboard", "bridge did not start: " + bridge.message);
        }
    } catch (e2) {
        android.util.Log.w("clipboard", "bridge start threw: " + e2);
    }

    // Deferred: the first check races the binder by design. Give it a moment so the page opens on a
    // real answer more often than not; the button covers the rest.
    try {
        var handler = new android.os.Handler(android.os.Looper.getMainLooper());
        handler.postDelayed(new JavaAdapter(java.lang.Runnable, {
            run: function () { check(); },
        }), 800);
    } catch (e2) {
        android.util.Log.w("clipboard", "deferred check could not be scheduled: " + e2);
    }
}
