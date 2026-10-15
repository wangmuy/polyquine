// index.js
// A **generic TUI display**: run any full-screen terminal program inside the
// proot sandbox and render it with a real terminal emulator in a WebView.
//
// Nothing here is specific to a particular agent CLI. It starts a shell (or a
// command passed in extra_command), streams raw PTY bytes to xterm.js, and sends
// keystrokes back. That covers `pi`, `opencode`, `vim`, `top`, `htop` — anything
// that drives a terminal — because the emulator, not this script, interprets the
// control sequences.
//
// ## Why this is self-contained (no DSH involvement)
//
// The only external pieces are:
//   - `ProotRuntime.startInteractive()` — the sandbox PTY (this app's dependency)
//   - `assets/vendor/xterm.js` + `xterm.css` — vendored into this app
//   - `assets/terminal.html` — the page, loaded from the app's own directory
//
// No network, no DSH, no server. The terminal is complete on its own, which is
// what makes it reusable for any TUI even when the tool has no web UI at all.
//
// ## The bridge, and why it looks like this
//
// Output (host -> page) is easy: `evaluateJavascript` with a base64 payload.
//
// Input (page -> host) is the constrained direction. The obvious channel,
// `addJavascriptInterface`, is **unavailable**: it requires the annotated
// `@JavascriptInterface` method, and Rhino's JavaAdapter cannot emit annotations
// (verified: `ClassFileWriter` has no annotation support). So input uses
// `WebChromeClient.onConsoleMessage` — a plain method override that JavaAdapter
// handles, and the same shape already working in WebViewHelper.
//
// The page therefore sends keystrokes as `console.log` lines with a prefix. Cheap
// and unglamorous, but it is the channel that actually exists.

var TUI_INPUT_PREFIX = "TUIIN:";
var TUI_SIZE_PREFIX = "TUISZ:";
var TUI_READY = "TUIRD";

var mActivity = null;
var mWebView = null;
var mSession = null;
var mStatus = null;
var mReady = false;
var mPending = [];        // output that arrived before the page could accept it
var mCommand = null;      // optional command from the launcher
var mLastSize = null;

function onCreate(a, savedInstanceState) {
    mActivity = a;
    mCommand = readCommandFromIntent(a);
    a.setContentView(buildLayout(a));
    startSession();
}

function onDestroy(a) {
    // Detach rather than kill: rotating the device or leaving the screen must
    // not terminate a running TUI. `stop()` on the UI (below) is the explicit
    // way to end it.
    if (mSession != null) {
        try { mSession.close(true); } catch (e) { }
        mSession = null;
    }
    mActivity = null;
    mWebView = null;
}

/**
 * Optional `extra_command` from the launching Intent, as a JSON array of argv.
 *
 * Kept as a string extra parsed here rather than in Kotlin: which programs are
 * runnable is this app's business, and the host stays generic.
 */
function readCommandFromIntent(a) {
    try {
        var raw = a.getIntent().getStringExtra("extra_command");
        if (raw == null || String(raw).length === 0) return null;
        var parsed = JSON.parse(String(raw));
        if (Object.prototype.toString.call(parsed) === "[object Array]") return parsed;
    } catch (e) {
        Packages.android.util.Log.w("TuiApp", "bad extra_command: " + e);
    }
    return null;
}

// ------------------------------------------------------------------ view

function buildLayout(a) {
    var root = new Packages.android.widget.LinearLayout(a);
    root.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    root.setBackgroundColor(Packages.android.graphics.Color.parseColor("#101418"));

    mStatus = new Packages.android.widget.TextView(a);
    mStatus.setTextColor(Packages.android.graphics.Color.parseColor("#8b98a5"));
    mStatus.setTextSize(11);
    var pad = dp(a, 6);
    mStatus.setPadding(pad, pad, pad, pad);
    mStatus.setText("starting terminal…");
    root.addView(mStatus);

    mWebView = WebViewHelper.newWebView(a);
    mWebView.setBackgroundColor(Packages.android.graphics.Color.parseColor("#101418"));
    root.addView(mWebView, new Packages.android.widget.LinearLayout.LayoutParams(
            Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, 0, 1.0));

    installBridge(mWebView);

    // Load the page from the app's own extracted directory: the vendored xterm
    // and the html live beside this script, so the URL is a plain file path.
    var page = new java.io.File(appContext.getFilesDir(),
            "hummerapps/tui/assets/terminal.html");
    mWebView.loadUrl("file://" + page.getAbsolutePath());
    return root;
}

function dp(a, v) {
    return Math.round(v * a.getResources().getDisplayMetrics().density);
}

function setStatus(text) {
    if (mStatus != null) mStatus.setText(String(text));
}

/**
 * Wire the WebView callbacks.
 *
 * `onConsoleMessage` is the input channel (see the header comment). It fires on
 * the main thread — the thread that created the WebView and the one this app's
 * Rhino context lives on — so handing the data to the session from here is the
 * same pattern WebViewHelper already uses for its other callbacks.
 */
function installBridge(wv) {
    WebViewHelper.setClient(wv, {
        onPageFinished: function (view, url) {
            setStatus("connected");
        },
        onConsoleMessage: function (message, lineNumber, sourceId) {
            onPageConsole(message);
        }
    });
}

/**
 * Handle one console line from the page.
 *
 * Everything the page needs to say arrives here, so this dispatches by prefix:
 * readiness, a size change, or keystrokes. Unknown lines are ignored rather than
 * logged, because a TUI's own `console.log` output is not distinguishable from
 * ours and would spam logcat.
 */
function onPageConsole(message) {
    var msg = String(message);

    if (msg === TUI_READY) {
        onPageReady();
        return;
    }
    if (msg.indexOf(TUI_SIZE_PREFIX) === 0) {
        onPageSize(msg.substring(TUI_SIZE_PREFIX.length));
        return;
    }
    if (msg.indexOf(TUI_INPUT_PREFIX) === 0) {
        onPageInput(msg.substring(TUI_INPUT_PREFIX.length));
        return;
    }
}

function onPageReady() {
    mReady = true;
    setStatus("connected");
    // Flush anything that arrived while the page was loading. A command that
    // exits immediately emits everything up front, and dropping it would look
    // like "the TUI printed nothing".
    var queued = mPending;
    mPending = [];
    for (var i = 0; i < queued.length; i++) {
        writeToPage(queued[i]);
    }
}

/** "COLSxROWS" from the page -> resize the PTY. */
function onPageSize(payload) {
    var parts = String(payload).split("x");
    if (parts.length !== 2) return;
    var cols = parseInt(parts[0], 10);
    var rows = parseInt(parts[1], 10);
    if (!(cols > 0) || !(rows > 0)) return;
    if (mLastSize === cols + "x" + rows) return;
    mLastSize = cols + "x" + rows;
    if (mSession != null) {
        mSession.resize(cols, rows);
        setStatus(cols + "x" + rows);
    }
}

/** Base64 keystrokes from the page -> the PTY's stdin. */
function onPageInput(b64) {
    if (mSession == null) return;
    try {
        var bytes = Packages.android.util.Base64.decode(b64, Packages.android.util.Base64.DEFAULT);
        mSession.write(String(new java.lang.String(bytes, "UTF-8")));
    } catch (e) {
        Packages.android.util.Log.w("TuiApp", "bad input payload: " + e);
    }
}

// --------------------------------------------------------------- session

function startSession() {
    mSession = ProotRuntime.startInteractive(
        appContext,
        mCommand,
        onSessionBytes,
        onSessionExit,
        { cols: 80, rows: 24 }
    );
    setStatus("starting…");
}

/**
 * Raw output from the PTY.
 *
 * This runs on the reader thread ProotRuntime created; UI work must be handed to
 * the main thread, and `evaluateJavascript` is a WebView call, so the payload is
 * queued and posted.
 */
function onSessionBytes(chunk) {
    var b64;
    try {
        b64 = Packages.android.util.Base64.encodeToString(
                String(chunk).getBytes("UTF-8"), Packages.android.util.Base64.NO_WRAP);
    } catch (e) {
        return;
    }
    // Before the page is ready there is nothing to evaluate into; keep the bytes.
    if (!mReady) {
        mPending.push(b64);
        return;
    }
    writeToPage(b64);
}

function writeToPage(b64) {
    var a = mActivity;
    if (a == null || mWebView == null) return;
    a.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            try {
                mWebView.evaluateJavascript("window.__tuiWrite('" + b64 + "')", null);
            } catch (e) { }
        }
    }));
}

function onSessionExit(code) {
    setStatusOnUi("exited (" + code + ")");
}

function setStatusOnUi(text) {
    var a = mActivity;
    if (a == null) return;
    a.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
        run: function () { setStatus(text); }
    }));
}
