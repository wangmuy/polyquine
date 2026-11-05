// index.js — virtdisp
//
// A probe page. This app's product is its library and its handler; the page exists so the app can
// be opened and its one interesting question answered: is the privileged process reachable?
//
// It does not try to mirror a display. Mirroring would mean polling frames and drawing bitmaps, and
// that belongs in a script an agent writes — the same reasoning as `screenops`.

var mActivity = null;

function describeState() {
    var ctx = mActivity;
    var shizuku = Virtdisp.shizukuReady();
    var reach = Virtdisp.reachable(ctx);
    var lines = [
        "Shizuku granted: " + (shizuku ? "yes" : "no"),
        "handler: " + Virtdisp.handlerPath(ctx),
        "bridge descriptor: " + (reach ? "present" : "absent"),
    ];
    if (shizuku) {
        // A probe page must never throw: if listing fails, saying so is the useful answer, and a
        // thrown exception here leaves the page blank with no clue why.
        try {
            var list = Virtdisp.list(ctx);
            if (list && list.ok && list.displays) {
                var ids = [];
                for (var i = 0; i < list.displays.length; i++) ids.push(list.displays[i].id);
                lines.push("owned displays: " + (ids.length ? ids.join(", ") : "none"));
            } else {
                lines.push("owned displays: " + (list.message || JSON.stringify(list)));
            }
        } catch (e) {
            lines.push("owned displays: failed (" + e + ")");
        }
    }
    return lines.join("\n");
}

/** describeState, but a throw becomes the text. */
function safeDescribe() {
    try {
        return describeState();
    } catch (e) {
        return "describeState failed: " + e + "\n" + (e && e.stack ? e.stack : "");
    }
}

function buildUi() {
    var ctx = mActivity;
    var root = new android.widget.LinearLayout(ctx);
    root.setOrientation(android.widget.LinearLayout.VERTICAL);
    var pad = Math.round(16 * ctx.getResources().getDisplayMetrics().density);
    root.setPadding(pad, pad, pad, pad);

    var title = new android.widget.TextView(ctx);
    title.setText("virtdisp");
    title.setTextSize(20);
    // A JS number is a double, so a 32-bit ARGB literal has to be coerced to an int for the
    // platform setter — measured: without `| 0` this throws "cannot convert 4280427042 to Integer".
    title.setTextColor(0xFF222222 | 0);
    root.addView(title);

    var status = new android.widget.TextView(ctx);
    // A probe page must always say *something*. If describeState throws, showing the exception is
    // infinitely more useful than an empty TextView, which reads as "the page is fine and there is
    // nothing to report".
    status.setText(safeDescribe());
    status.setTextSize(13);
    status.setPadding(0, pad, 0, pad);
    root.addView(status);

    var btn = new android.widget.Button(ctx);
    btn.setText("Refresh");
    btn.setOnClickListener(new JavaAdapter(android.view.View.OnClickListener, {
        onClick: function (v) { status.setText(safeDescribe()); },
    }));
    root.addView(btn);

    var note = new android.widget.TextView(ctx);
    note.setText(
        "Displays are created from the CLI or another app's script, not from this page.\n" +
        "See docs/SCREEN_CONTROL.md."
    );
    note.setTextSize(12);
    note.setTextColor(0xFF666666 | 0);
    note.setPadding(0, pad, 0, 0);
    root.addView(note);

    ctx.setContentView(root);
}

function onCreate(a, savedInstanceState) {
    // `activity` is injected after this file is evaluated, so it is captured here rather than at
    // top level — reading it at top level would capture undefined and the page would never draw.
    mActivity = a;
    buildUi();

    // Publish the bridge so the CLI can reach this app's privileged process. Without it the
    // process exists but nothing can talk to it, and the CLI would report "not reachable" forever.
    // Started here rather than inside buildUi so a UI failure cannot take the CLI down with it.
    try {
        var started = Virtdisp.startBridge(mActivity);
        if (!started.ok && !started.alreadyRunning) {
            android.util.Log.w("virtdisp", "bridge did not start: " + started.message);
        }
    } catch (e) {
        android.util.Log.w("virtdisp", "bridge start threw: " + e);
    }
}
