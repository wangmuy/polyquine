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
/**
 * Typed into the terminal (`echo TUIDUMP:tag`) to log the current screen.
 *
 * Needed because the terminal is a canvas: the screen cannot be read from outside
 * the page at all, and the automatic dumps only run once after the first chunk.
 * This makes "what does the user actually see right now" answerable.
 */
var TUI_DUMP_PREFIX = "TUIDUMP:";

var mActivity = null;
var mWebView = null;
var mSession = null;
var mStatus = null;
var mReady = false;
var mPending = [];        // output that arrived before the page could accept it
var mCommand = null;      // optional command from the launcher
/** Whether the launcher asked for Android's system paths to be mounted. */
var mAndroidCommands = false;
var mLastSize = null;
/** One-shot guard so a per-chunk encode failure does not flood logcat. */
var mEncodeFailureLogged = false;
/** One-shot guard for the "did any output arrive at all" diagnostic. */
var mFirstChunkLogged = false;
/** One-shot guards for the output-path failure reports. */
var mWriteFailureLogged = false;
var mUiUnavailableLogged = false;
/** How many output chunks have arrived; the first few are logged verbatim. */
var mChunkCount = 0;

function onCreate(a, savedInstanceState) {
    mActivity = a;
    mCommand = readCommandFromIntent(a);
    mAndroidCommands = a.getIntent().getBooleanExtra("extra_android_commands", false) === true;
    if (mAndroidCommands) {
        Packages.android.util.Log.i("TuiApp", "android commands enabled for this session");
    }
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
 * A log-safe rendering of a raw output chunk: control bytes shown as `<ESC>`,
 * `<CR>` and so on, truncated.
 *
 * Used only for the one-shot first-chunk diagnostic. A PTY's first bytes are
 * mostly escape sequences, and dumping them raw makes logcat unreadable.
 */
function preview(chunk) {
    var s = String(chunk);
    if (s.length > 160) s = s.substring(0, 160) + '…';
    var out = "";
    for (var i = 0; i < s.length; i++) {
        var c = s.charCodeAt(i);
        if (c === 27) out += '<ESC>';
        else if (c === 13) out += '<CR>';
        else if (c === 10) out += '<LF>';
        else if (c === 7) out += '<BEL>';
        else if (c < 32) out += '<' + c + '>';
        else out += s.charAt(i);
    }
    return s.length + " chars: " + out;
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
    // On-demand screen dump, requested from the HOST via `debugDump(tag)`.
    //
    // This must be triggered from the host, not by typing into the terminal: typed
    // text goes to the *shell* (as keystrokes through the PTY), not to the page, so
    // `echo TUIDUMP:x` only ever reaches the sandbox. The page's console channel is
    // page-to-host, not a command channel.
    if (msg.indexOf(TUI_DUMP_PREFIX) === 0) {
        Packages.android.util.Log.i("TuiApp", "SCREEN " + msg.substring(TUI_DUMP_PREFIX.length));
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
    // Diagnostic: the page's own screen dump, requested by `debugDump()`.
    if (msg.indexOf("TUIDUMP:") === 0) {
        Packages.android.util.Log.i("TuiApp", "SCREEN " + msg.substring(8));
        return;
    }
}

/**
 * Ask the page to log what its terminal currently shows.
 *
 * The terminal is a canvas, so this is the only way to verify from outside that
 * output is *rendered* rather than merely received. Kept as a script global so
 * it can be called from a shell or a test; it is inert otherwise.
 */
function debugDump(tag) {
    if (mWebView == null) return;
    var t = String(tag == null ? '' : tag);
    mWebView.evaluateJavascript("window.__tuiDump('" + t + "')", null);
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
        { cols: 80, rows: 24, androidCommands: mAndroidCommands }
    );
    setStatus("starting…");
}

/**
 * Raw output from the PTY.
 *
 * This runs on the reader thread ProotRuntime created; UI work must be handed to
 * the main thread, and `evaluateJavascript` is a WebView call, so the payload is
 * queued and posted.
 *
 * `new java.lang.String(chunk)` rather than `String(chunk)`: the latter produces a
 * JS string **primitive**, which has no `getBytes` method, so the call threw
 * `TypeError: can't find function getBytes` for every chunk. Combined with the
 * catch below that was silently ignoring errors, the result was a terminal that
 * accepted input and drew nothing — no prompt, no output, no error anywhere.
 *
 * The same trap applies to `s()` in ProotRuntime: coercing *to* a Java String
 * requires the constructor (or a Java call), not the JS `String()` function.
 */
function onSessionBytes(chunk) {
    var b64;
    try {
        b64 = Packages.android.util.Base64.encodeToString(
                new java.lang.String(chunk).getBytes("UTF-8"),
                Packages.android.util.Base64.NO_WRAP);
    } catch (e) {
        // Report once, then stay quiet: a failure here repeats per chunk, and an
        // earlier silent `return` is exactly what hid this bug.
        if (!mEncodeFailureLogged) {
            mEncodeFailureLogged = true;
            Packages.android.util.Log.e("TuiApp", "cannot encode session output: " + e);
        }
        return;
    }
    // Dump the rendered screen whenever output goes quiet.
    //
    // The terminal is an xterm canvas, so its text cannot be read from outside the
    // page at all — not by uiautomator, not from a screenshot as text. This is the
    // only way to see what a command actually printed.
    //
    // Previously this fired once, after the first chunk, which was not enough: it
    // captured the initial prompt and nothing after. A command's output only
    // settles *after* the user types something, so the dump has to be re-armed on
    // every chunk and fire only once the stream has been quiet for a moment.
    //
    // `postDelayed` rather than `Thread.sleep` on the UI thread: an earlier version
    // slept inside the runnable, blocking the very thread that had to run the next
    // queued write, so the dump ran before the write it was meant to observe and
    // reported an empty screen for a working terminal.
    scheduleScreenDump();
    mChunkCount++;
    // Before the page is ready there is nothing to evaluate into; keep the bytes.
    if (!mReady) {
        mPending.push(b64);
        return;
    }
    writeToPage(b64);
}

/** Pending idle-dump runnable, so a new chunk can cancel the previous one. */
var mDumpToken = null;

/**
 * Log the terminal's contents once output has been quiet for [_idleMs].
 *
 * Re-armed per chunk, so typing a command and waiting produces exactly one dump of
 * the resulting screen rather than one per byte.
 */
function scheduleScreenDump() {
    if (mStatus == null) return;
    var token = {};
    mDumpToken = token;
    mStatus.postDelayed(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            // A newer chunk arrived, so this dump is stale.
            if (mDumpToken !== token) return;
            debugDump('idle');
        }
    }), 1200);
}

/** One-shot guard for "did the host even try to hand a chunk to the page". */
var mWriteAttemptLogged = false;

/**
 * Hand one base64 chunk to the page.
 *
 * `String(b64)` is load-bearing, not cosmetic. `Base64.encodeToString` returns a
 * **Java** String, and on a Java String `b64.length` resolves to the `length()`
 * *method*, not a number. Concatenating it into the JavaScript source therefore
 * embedded the method's own source text as the argument passed to
 * `__tuiWrite`, which is a syntax error inside `evaluateJavascript`. That call is asynchronous
 * with a null callback, so **nothing reported the failure**: the host logged
 * bytes leaving and the page reported an empty screen, with no error on either
 * side. Coercing to a JS string first is what makes the payload the base64 text
 * it is supposed to be.
 *
 * The catch reports instead of swallowing, because a silent one here is what
 * turned this into "the terminal is blank, cause unknown".
 */
function writeToPage(b64) {
    var a = mActivity;
    if (a == null || mWebView == null) {
        if (!mUiUnavailableLogged) {
            mUiUnavailableLogged = true;
            Packages.android.util.Log.w("TuiApp",
                    "dropping output: activity=" + (a != null) + " webView=" + (mWebView != null));
        }
        return;
    }
    var payload = String(b64);
    a.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            if (!mWriteAttemptLogged) {
                mWriteAttemptLogged = true;
                Packages.android.util.Log.i("TuiApp",
                        "posting first chunk (" + payload.length + " b64 chars), ready=" + mReady);
            }
            try {
                mWebView.evaluateJavascript("window.__tuiWrite('" + payload + "')", null);
            } catch (e) {
                if (!mWriteFailureLogged) {
                    mWriteFailureLogged = true;
                    Packages.android.util.Log.e("TuiApp", "evaluateJavascript failed: " + e);
                }
            }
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
