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

    var testBtn = new android.widget.Button(ctx);
    testBtn.setText("Run self-test");
    testBtn.setOnClickListener(new JavaAdapter(android.view.View.OnClickListener, {
        onClick: function (v) { runSelfTest(); },
    }));
    root.addView(testBtn);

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

/**
 * Self-test: create a display, put an app on it, and read its tree.
 *
 * Runs in the app's **own** process rather than under instrumentation, because that is the only
 * place the accessibility service is bound: `am instrument` force-stops the app first, which tears
 * the binding down and the system does not always rebind in time. Measured — the instrumentation test
 * saw `instance present=false` while `dumpsys accessibility` reported the service bound.
 *
 * Results go to logcat under `VirtdispSelfTest` so the shell can read them without a UI.
 */
function runSelfTest() {
    try { runSelfTestInner(); } catch (e) {
        android.util.Log.e("VirtdispSelfTest", "self-test threw: " + e + "\n" +
            (e && e.stack ? e.stack : ""));
    }
}

/** "0,86" — which displays the accessibility service currently lists. */
function describeDisplays(all) {
    var out = [];
    for (var i = 0; i < all.size(); i++) out.push(String(all.keyAt(i)));
    return out.join(",");
}

function runSelfTestInner() {
    var TAG = "VirtdispSelfTest";
    function say(m) { android.util.Log.i(TAG, String(m)); }

    try {
        var a11yCls = Packages.io.github.wangmuy.polyquine.ScreenOpsAccessibilityService;
        say("a11y enabled=" + a11yCls.isEnabled());
        try {
            var inst = a11yCls.instance;
            if (inst != null) {
                var info = inst.getServiceInfo();
                say("serviceInfo flags=" + (info ? info.flags : "null"));
                var win = inst.getWindowsOnAllDisplays();
                say("windowsOnAllDisplays displays=" + (win ? win.size() : -1));
                if (win) {
                    for (var wi = 0; wi < win.size(); wi++) {
                        var list = win.valueAt(wi);
                        say("  display " + win.keyAt(wi) + ": " + list.size() + " window(s)");
                    }
                }
            }
        } catch (e2) { say("a11y diagnostics failed: " + e2); }
    } catch (e) { say("a11y check failed: " + e); }
    say("virtdisp available=" + Virtdisp.available(mActivity));


    var made = Virtdisp.create(mActivity, { width: 720, height: 1280, dpi: 320 });
    say("create -> " + JSON.stringify(made));
    if (!made.ok) { say("SELFTEST FAILED at create"); return; }

    var launched = Virtdisp.launch(mActivity, made.id, "com.android.settings");
    say("launch -> " + JSON.stringify(launched));

    // The platform needs a moment to create the task and its window. Poll until the accessibility
    // service lists a window on that display, rather than sleeping a guessed amount.
    var maxWait = 12000;
    var waited = 0;
    while (waited < maxWait) {
        try {
            var all = Packages.io.github.wangmuy.polyquine.ScreenOpsAccessibilityService.instance
                .getWindowsOnAllDisplays();
            var has = false;
            for (var di = 0; di < all.size(); di++) {
                if (String(all.keyAt(di)) === String(made.logicalId)) { has = true; break; }
            }
            say("wait " + waited + "ms: a11y sees display " + made.logicalId + " = " + has +
                " (displays: " + describeDisplays(all) + ")");
            if (has) break;
        } catch (eW) { say("wait probe failed: " + eW); }
        try { java.lang.Thread.sleep(1000); } catch (eS) {}
        waited += 1000;
    }

    // Give the activity time to draw. This is the only sleep in the whole test and it is on the UI
    // thread, which is acceptable for a manual self-test but would not be in production code.
    var deadline = new java.util.Date().getTime() + 6000;
    var xml = null;
    while (new java.util.Date().getTime() < deadline) {
        xml = Virtdisp.tree(mActivity, made.id);
        say("tree attempt -> ok=" + (xml && xml.ok) + " path=" + (xml && xml.path) +
            " msg=" + (xml && xml.message ? String(xml.message).substring(0, Math.min(90, String(xml.message).length)) : ""));
        if (xml && xml.ok) break;
        try { java.lang.Thread.sleep(800); } catch (e) {}
    }

    if (xml && xml.ok) {
        // Success: report immediately. The hold below exists only to let an outside observer inspect
        // a *failing* state, and keeping it on the success path made the result arrive 90 s late.
        var body = String(xml.xml);
        say("SELFTEST OK path=" + xml.path);
        say("  xml length=" + body.length);
        say("  node count=" + (body.split("<node").length - 1));
        say("  has settings=" + (body.indexOf("com.android.settings") >= 0));
        say("  has 720x1280=" + (body.indexOf("720") >= 0 && body.indexOf("1280") >= 0));
        say("  head=" + body.substring(0, Math.min(500, body.length)));
    } else {
        say("SELFTEST FAILED at tree: " + JSON.stringify(xml));
        // Hold so an outside shell can inspect the failing state: `dumpsys window` and
        // `dumpsys accessibility` are the only authorities on "is there a window to read".
        say("HOLD display=" + made.logicalId + " for 60s -- inspect with dumpsys");
        for (var holdTick = 0; holdTick < 12; holdTick++) {
            try { java.lang.Thread.sleep(5000); } catch (eHold) {}
            try {
                var win = Packages.io.github.wangmuy.polyquine.ScreenOpsAccessibilityService.instance;
                if (win == null) { say("HOLD tick " + holdTick + ": a11y service instance is null"); continue; }
                var allH = win.getWindowsOnAllDisplays();
                say("HOLD tick " + holdTick + ": a11y displays=[" + describeDisplays(allH) + "]");
            } catch (eTick) { say("tick failed: " + eTick); }
        }
    }

    Virtdisp.destroy(mActivity, made.id);
    say("destroyed");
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
