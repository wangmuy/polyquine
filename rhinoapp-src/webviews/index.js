// webviews — manages headless WebViews and exposes each as a CDP endpoint.
//
// ## What this app is for
//
// An agent inside the proot sandbox can run shell commands but cannot see or operate a web page. This
// app owns a set of **invisible** WebViews (1x1, transparent overlays) so that they exist regardless
// of which app is on screen, and reports the identifiers an outside process needs to drive them over
// Chrome DevTools Protocol.
//
// ## Why the WebViews are overlays rather than views in this activity
//
// A WebView that is not attached to a window has no renderer, and therefore no CDP target. Attaching
// them to this activity would tie their lifetime to whether the user is looking at this screen — the
// opposite of what a manager needs. A `TYPE_APPLICATION_OVERLAY` window with `alpha = 0` gives the
// renderer a window to draw into while showing nothing. Measured on device: the target appears in
// `/json/list` with `"attached":true` and `"visible":true`.
//
// ## Why 1x1 and not 0x0
//
// `0x0` also works — `evaluateJavascript` returns a result — but `/json/list` then reports
// `"empty":true` with no `width`/`height`, which some tooling reads as "this page has no content".
// `1x1` reports `"empty":false` with real dimensions, so a target looks like a normal page.
//
// ## Why the app cannot proxy CDP itself
//
// Measured: connecting to this process's own `@webview_devtools_remote_<pid>` socket succeeds and the
// peer immediately closes (`read` returns -1, zero bytes). A process **outside** the app gets a normal
// response. So the TCP endpoint that agents connect to is served from the sandbox, not from here; this
// app only reports state.

// ------------------------------------------------------------------ provider contract
//
// The CLI reaches this app through `ScriptedProvider`, so the call shape is worth stating here as well
// as in `provider.js` — this is the file a reader opens first.
//
//   content call --uri content://<pkg>.scripted --method <m> --extra app:s:webviews --arg '<json>'
//
// Every method returns one JSON object inside `Result: Bundle[{value=<json>}]`:
//
//   { ok: true, ... }                    the operation ran; the fields carry the result
//   { ok: false, reason, message }       it failed; `reason` is a stable token, `message` is readable
//
// Methods:
//
//   create   {"name":"x","url":"https://..."}   -> { ok, name, url }
//            `url` may be omitted, which loads `about:blank`. A duplicate or blank name is refused.
//            Returns only after the overlay window is attached, so a subsequent `/json/list` sees
//            the target.
//
//   list     {}                                  -> { ok, webviews: [{name,url,title,size,createdAt}] }
//            No target id: this process cannot read its own devtools socket (see below), so target ids
//            come from the endpoint and are correlated by name.
//
//   destroy  {"name":"x"}                        -> { ok, name }
//            Removes the overlay window, destroys the WebView and drops the reference, so the CDP
//            target goes away too.
//
//   app-pid  {}                                  -> { ok, pid }
//            The devtools socket is `@webview_devtools_remote_<pid>`, so this is the one fact an
//            outside process cannot derive.
//
//   status   {}                                  -> { ok, count, sidePx }
//
// `--arg` must be `{}` rather than omitted when a method takes no options: an absent argument is
// treated as "no options", which is the same thing, but passing `{}` makes the call self-describing.

var mRoot = null;

function onCreate(a, savedInstanceState) {
    try {
        mRoot = buildUi(a);
        a.setContentView(mRoot);
        log("webviews ready, pid=" + Packages.android.os.Process.myPid());

        // Start the socket bridge at launch.
        //
        // The provider needs `content call`, which needs the sandbox's "Android commands" switch. The
        // bridge is what keeps the manager usable with that switch off, so it is brought up
        // unconditionally: it costs one thread and one listening socket, and it means a CLI call over
        // either transport works without the caller having to arrange anything.
        try {
            var r = WebviewsBridge.start(a);
            log("bridge: " + JSON.stringify(r));
        } catch (e) {
            log("bridge start failed: " + e);
        }
    } catch (e) {
        log("buildUi failed: " + e);
        var t = new Packages.android.widget.TextView(a);
        t.setText("webviews 初始化失败:\n" + describe(e));
        t.setTextColor(color("#B00020"));
        t.setPadding(dp(a, 16), dp(a, 16), dp(a, 16), dp(a, 16));
        a.setContentView(t);
    }
}

function onDestroy(a) {
    mRoot = null;
}

// ------------------------------------------------------------------ ui

/**
 * A status screen only.
 *
 * The app has no controls on purpose: everything it does is driven by the CLI through the provider
 * (or the socket bridge), and a WebView is not something a user is meant to poke at here. What a user
 * *does* need is to see whether the app is alive, how many WebViews exist, and which pid an outside
 * process should connect to — which is exactly what this shows.
 */
function buildUi(a) {
    var root = new Packages.android.widget.LinearLayout(a);
    root.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    root.setBackgroundColor(color("#F5F6FA"));

    var title = new Packages.android.widget.TextView(a);
    title.setText("webviews");
    title.setTextSize(20);
    title.setTextColor(color("#FFFFFF"));
    title.setBackgroundColor(color("#3F5BB5"));
    var tp = dp(a, 16);
    title.setPadding(tp, tp, tp, tp);
    root.addView(title);

    var body = new Packages.android.widget.TextView(a);
    body.setText(statusText());
    body.setTextSize(13);
    body.setTextColor(color("#333333"));
    body.setPadding(tp, tp, tp, tp);
    var lp = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
    lp.setMargins(dp(a, 12), dp(a, 12), dp(a, 12), 0);
    body.setLayoutParams(lp);
    root.addView(body);

    // Temporary controls for verifying the lifecycle on device. They are not the intended interface —
    // the CLI drives this app through the provider — but a task that says "verify two WebViews appear
    // in /json/list" needs a way to make two WebViews exist without a CLI, and this is it.
    var row = new Packages.android.widget.LinearLayout(a);
    row.setOrientation(Packages.android.widget.LinearLayout.HORIZONTAL);
    row.setPadding(dp(a, 12), dp(a, 8), dp(a, 12), 0);
    var addBtn = new Packages.android.widget.Button(a);
    addBtn.setText("create 2");
    addBtn.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function (v) {
            var ctx = v.getContext();
            for (var i = 1; i <= 2; i++) {
                var r = Webviews.create(ctx, "test-" + i, "about:blank");
                log("create test-" + i + " -> " + JSON.stringify(r));
            }
            refresh(a);
        }
    }));
    row.addView(addBtn);
    var delBtn = new Packages.android.widget.Button(a);
    delBtn.setText("destroy all");
    delBtn.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function (v) {
            var ctx = v.getContext();
            var names = [];
            var all = Webviews.list();
            for (var i = 0; i < all.length; i++) names.push(all[i].name);
            for (var j = 0; j < names.length; j++) {
                log("destroy " + names[j] + " -> " + JSON.stringify(Webviews.destroy(ctx, names[j])));
            }
            refresh(a);
        }
    }));
    row.addView(delBtn);
    root.addView(row);

    var hint = new Packages.android.widget.TextView(a);
    hint.setText("这个应用没有按钮：所有操作由 CLI 通过 provider 或 socket bridge 驱动。\n"
        + "WebView 是无形的（1x1 透明悬浮窗），用来给 agent 提供 CDP 调试目标。");
    hint.setTextSize(11);
    hint.setTextColor(color("#666666"));
    hint.setPadding(tp, dp(a, 8), tp, tp);
    root.addView(hint);

    return root;
}

/** Re-render the status body in place, so the counters reflect what just happened. */
function refresh(a) {
    try {
        a.setContentView(buildUi(a));
    } catch (e) {
        log("refresh failed: " + e);
    }
}

function statusText() {
    var lines = [];
    lines.push("pid: " + Packages.android.os.Process.myPid());
    lines.push("CDP socket: @webview_devtools_remote_" + Packages.android.os.Process.myPid());
    var names = (typeof Webviews !== "undefined" && Webviews.list) ? Webviews.list() : [];
    lines.push("WebViews: " + names.length);
    for (var i = 0; i < names.length; i++) {
        lines.push("  " + names[i].name + "  " + names[i].url);
    }
    if (names.length === 0) lines.push("  (none — create one with the CLI)");
    return lines.join("\n");
}

// ------------------------------------------------------------------ helpers

function log(msg) {
    Packages.android.util.Log.i("WebviewsApp", String(msg));
}

function describe(t) {
    if (t == null) return "null";
    try {
        if (t.getMessage != null) return String(t.getClass().getName()) + ": " + String(t.getMessage());
    } catch (e) { }
    return String(t);
}

function color(hex) {
    return Packages.android.graphics.Color.parseColor(String(hex));
}

function dp(a, v) {
    return Math.round(Number(v) * a.getResources().getDisplayMetrics().density);
}
