// index.js — screenops
//
// A probe page: this app's job is its library and its CLI, not a UI. The page exists so the app
// can be opened from the home list and show whether the two paths are available, which is the
// first thing to check when an operation fails.
//
// It deliberately does not try to be a screen viewer. A viewer would need to poll captures and
// render bitmaps, and that belongs in a script an agent writes, not in the app that provides the
// primitive.

// `activity` is injected **after** this file is evaluated (ScriptedActivity loads the script,
// then puts `activity` into the scope). Reading it at top level would capture `undefined` and the
// page would finish before drawing. Every other rhino app reads it inside a function for the same
// reason; this one does too.
var mActivity = null;

function buildUi() {
    var ctx = mActivity;
    var root = new android.widget.LinearLayout(ctx);
    root.setOrientation(android.widget.LinearLayout.VERTICAL);
    var pad = Math.round(16 * ctx.getResources().getDisplayMetrics().density);
    root.setPadding(pad, pad, pad, pad);

    var title = new android.widget.TextView(ctx);
    title.setText("screenops");
    title.setTextSize(20);
    title.setTextColor(0xFF222222 | 0);
    root.addView(title);

    var status = new android.widget.TextView(ctx);
    status.setText(describeState());
    status.setTextSize(13);
    status.setPadding(0, pad, 0, pad);
    root.addView(status);

    var btn = new android.widget.Button(ctx);
    btn.setText("Refresh");
    btn.setOnClickListener(new JavaAdapter(android.view.View.OnClickListener, {
        onClick: function (v) {
            status.setText(describeState());
        },
    }));
    root.addView(btn);

    var note = new android.widget.TextView(ctx);
    note.setText(
        "Operations are driven from the CLI or another app's script, not from this page.\n" +
        "See docs/SCREEN_CONTROL.md."
    );
    note.setTextSize(12);
    note.setTextColor(0xFF666666 | 0);
    note.setPadding(0, pad, 0, 0);
    root.addView(note);

    ctx.setContentView(root);
}

/** A one-line summary of what this app can do right now. */
function describeState() {
    var ctx = mActivity;
    var priv = ScreenOps.privilegedAvailable();
    var d = ScreenOps.displays();
    var ids = [];
    if (d.ok) {
        for (var i = 0; i < d.displays.length; i++) ids.push(d.displays[i].id);
    }
    return "privileged: " + (priv ? "yes" : "no") +
        "\ndisplays: " + (ids.length ? ids.join(", ") : "none") +
        "\nvirtdisp: " + (ScreenOps.virtdispReachable(ctx) ? "reachable" : "not reachable");
}

function onCreate(a, savedInstanceState) {
    // Capture the activity here: this is the first callback, and `activity` is in scope by now.
    mActivity = a;
    // No try/catch swallowing here: a failure to build the probe page is worth seeing, and this
    // app has no other UI to fall back to.
    buildUi();
}
