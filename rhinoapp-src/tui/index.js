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
/**
 * Start a fresh session instead of attaching to a running one.
 *
 * Set by the launcher's `extra_new_session`. This is the only way old input is
 * discarded: the app cannot guess whether a returning user wants their unfinished
 * prompt back or a clean terminal, so it asks.
 */
var mForceNewSession = false;
/** Whether the launcher asked for Android's system paths to be mounted. */
var mAndroidCommands = false;
var mLastSize = null;
/** What this session runs, for the status bar. Set once in `onCreate` from the argv. */
var mSessionLabel = "shell";
/** One-shot guard so a per-chunk encode failure does not flood logcat. */
var mEncodeFailureLogged = false;
/** One-shot guards for the output-path failure reports. */
var mWriteFailureLogged = false;
var mUiUnavailableLogged = false;

function log(msg) {
    Packages.android.util.Log.i("TuiApp", String(msg));
}

function onCreate(a, savedInstanceState) {
    mActivity = a;
    mCommand = readCommandFromIntent(a);
    mSessionLabel = sessionLabel(mCommand);
    // Say what arrived. Without this line, "the TUI opened on the wrong program" cannot be told
    // apart from "the launcher never passed a command" — both look identical on screen, and the
    // second cannot be fixed here.
    log("onCreate: command=" + JSON.stringify(mCommand) + " label=" + mSessionLabel);
    mAndroidCommands = a.getIntent().getBooleanExtra("extra_android_commands", false) === true;
    mForceNewSession = a.getIntent().getBooleanExtra("extra_new_session", false) === true;
    if (mAndroidCommands) {
        log("android commands enabled for this session");
    }
    a.setContentView(buildLayout(a));
    startOrAttachSession();
}

/**
 * A second launch delivered to the **same** Activity instance.
 *
 * This is the callback that made "open the TUI from pi and get bash" unfixable from the attach path:
 * the Activity is reused, so `onCreate` does not run again, and without this hook the new Intent was
 * discarded entirely. Measured: two `am start`s in a row produced exactly **one** `onCreate` line, and
 * the second launch's `extra_command` never reached the app — `mCommand` kept the first launch's
 * value, so the session label and the attach comparison were both based on a command nobody asked for
 * any more. The screen then showed the old program, and pressing Enter produced its prompt, which is
 * exactly the report.
 *
 * The whole handoff is redone rather than merged: a launcher names one command, so the second Intent
 * replaces the first. `startOrAttachSession` then attaches only if the running session matches that
 * command, and replaces it otherwise.
 */
function onNewIntent(a, intent) {
    if (intent == null) return;
    var previous = JSON.stringify(mCommand);
    mCommand = readCommandFromIntent(a);
    mSessionLabel = sessionLabel(mCommand);
    mAndroidCommands = intent.getBooleanExtra("extra_android_commands", false) === true;
    mForceNewSession = intent.getBooleanExtra("extra_new_session", false) === true;
    log("onNewIntent: command " + previous + " -> " + JSON.stringify(mCommand)
        + " label=" + mSessionLabel);

    // The status label changes with the command, so repaint it before the session work: the attach
    // path may decide to attach to an existing session, and the bar must already say which program
    // that session belongs to.
    setStatus(statusText());
    startOrAttachSession();
}

function onDestroy(a) {
    // Detach rather than kill: rotating the device or leaving the screen must not
    // terminate a running TUI, and detaching is what leaves the process alive for
    // the next visit to reattach to (`startOrAttachSession`). `close(false)` is the
    // explicit "end it" path, used by the Stop action below.
    if (mSession != null) {
        try { mSession.close(true); } catch (e) { }
        mSession = null;
    }
    mActivity = null;
    mWebView = null;
}

/**
 * A short label for what this session is running.
 *
 * The launcher decides *what* to run (`pi`, `bash`, something the user typed), so from this app's
 * side every session looked identical: the status bar only ever showed `columns x rows`, and a
 * terminal opened on the pi agent was indistinguishable from one opened on a shell. That is a
 * labelling gap, not a reason to duplicate the terminal — one PTY implementation with several
 * clients is the design, it just has to say which client it is serving.
 *
 * Derived from the argv rather than passed in as another extra: the command *is* the answer, and a
 * second extra would let a launcher name a session something it is not.
 */
function sessionLabel(command) {
    if (command == null || command.length === 0) return "shell";
    var first = String(command[0]);
    // The basename of the executable is the readable part: `/root/node/bin/pi` -> `pi`.
    var slash = first.lastIndexOf('/');
    var base = slash >= 0 ? first.substring(slash + 1) : first;
    return base.length > 0 ? base : "shell";
}

/** The status text for the current session: what is running, then its size. */
function statusText() {
    var label = mSessionLabel;
    if (mLastSize != null && mLastSize.length > 0) return label + "  " + mLastSize;
    return label;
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

    // A status line with an explicit "New" action.
    //
    // Reattaching is the default because it preserves an unfinished prompt, but a
    // user sometimes wants a clean terminal — and the app cannot tell those apart.
    // So the discard path is a deliberate tap rather than a guess.
    var bar = new Packages.android.widget.LinearLayout(a);
    bar.setOrientation(Packages.android.widget.LinearLayout.HORIZONTAL);
    bar.setGravity(Packages.android.view.Gravity.CENTER_VERTICAL);

    mStatus = new Packages.android.widget.TextView(a);
    mStatus.setTextColor(Packages.android.graphics.Color.parseColor("#8b98a5"));
    mStatus.setTextSize(11);
    var pad = dp(a, 6);
    mStatus.setPadding(pad, pad, pad, pad);
    mStatus.setText(mSessionLabel + "  starting terminal…");
    // Weight 1 so the label takes the free space and the button keeps its own width.
    bar.addView(mStatus, new Packages.android.widget.LinearLayout.LayoutParams(
            0, Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT, 1.0));

    var newBtn = new Packages.android.widget.Button(a);
    newBtn.setText("New");
    newBtn.setTextSize(11);
    newBtn.setOnClickListener(new JavaAdapter(
            Packages.android.view.View.OnClickListener, {
        onClick: function (v) { onNewSession(); }
    }));
    bar.addView(newBtn, new Packages.android.widget.LinearLayout.LayoutParams(
            Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT,
            Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT));

    root.addView(bar);

    mWebView = WebViewHelper.newWebView(a);
    mWebView.setBackgroundColor(Packages.android.graphics.Color.parseColor("#101418"));
    root.addView(mWebView, new Packages.android.widget.LinearLayout.LayoutParams(
            Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, 0, 1.0));

    installBridge(mWebView);

    // Load the page from the app's own extracted directory: the vendored xterm
    // and the html live beside this script, so the URL is a plain file path.
    var page = new java.io.File(appContext.getFilesDir(),
            "polyapps/tui/assets/terminal.html");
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
 * Discard the running session and start a clean one.
 *
 * This is the only path that throws away an unfinished prompt, so it is explicit:
 * `close(false)` really ends the process (see ProotRuntime — detach only stops the
 * delivery), then a new session starts under the same id.
 *
 * The page is reloaded as well. Attaching deliberately keeps the existing terminal
 * (that is the point of reattaching), but a *new* session should not inherit the old
 * scrollback, so the xterm instance is rebuilt from scratch.
 */
function onNewSession() {
    log("new session requested by the user");
    if (mSession != null) {
        try { mSession.close(false); } catch (e) {
            Packages.android.util.Log.w("TuiApp", "could not end the old session: " + e);
        }
        mSession = null;
    }
    mForceNewSession = true;
    mReady = false;
    mPending = [];
    mLastSize = null;
    setStatus(statusText() + "  new session…");
    // Reload rather than clear: `loadUrl` re-runs the page and therefore rebuilds
    // xterm, which is simpler and less error-prone than reaching into its buffers.
    if (mWebView != null) {
        var page = new java.io.File(appContext.getFilesDir(),
                "polyapps/tui/assets/terminal.html");
        mWebView.loadUrl("file://" + page.getAbsolutePath());
    }
    startOrAttachSession();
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
            setStatus(statusText() + "  connected");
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
    setStatus(statusText() + "  connected");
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
        // The size changes constantly; the label does not. Composing here keeps what is running
        // visible after the first resize, which is otherwise the moment it disappears.
        setStatus(statusText());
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

/**
 * Attach to the running session if there is one, else start a new one.
 *
 * ## Why attaching is the default
 *
 * Coming back to the terminal should return you to the terminal you left, not to a
 * fresh one. A TUI keeps its state **in the process** — an unsubmitted prompt lives
 * in the program's own memory, not in the PTY — so as long as the process survived
 * the detach, taking it over restores exactly what a user cares about. Measured with
 * pi: typing text without pressing Enter, then forcing a repaint, brings the text
 * and the cursor position back.
 *
 * Only the *display* was ever lost, because a terminal emulator keeps scrollback in
 * the client and the client is what `onDestroy` destroyed. That is why
 * `ProotRuntime.attachInteractive` reports what the program repaints rather than
 * trying to restore history.
 *
 * ## When a new session starts
 *
 * Two cases, both deliberate:
 *   - there is nothing to attach to (no session, or the process exited / was
 *     recycled), which `attachInteractive` signals by returning null;
 *   - the launcher asked for a fresh one (`extra_new_session`), which is the
 *     explicit "new session" action — the only way to discard the old input without
 *     the app guessing.
 */
function startOrAttachSession() {
    var opts = { cols: 80, rows: 24, androidCommands: mAndroidCommands };

    if (!mForceNewSession) {
        // Pass the wanted command: a live session that is running something else must not be
        // adopted. Without it, entering from a launcher that asked for `pi` attached to a shell
        // that was already running, and the status bar claimed `pi` over a bash prompt — only
        // `New` (which forces a replace) actually started pi.
        var attached = ProotRuntime.attachInteractive(
            "tui", onSessionBytes, onSessionExit, opts, mCommand);
        // Name the real reason. "nothing to attach" was the only message before, and it was wrong
        // when a session *was* running — just not this program — which is exactly the case that made
        // the pi-over-bash bug hard to see in the log.
        log("attachInteractive -> " + (attached == null
            ? "declined (see the reason logged by ProotRuntime: no live session, or one running a "
                + "different command)"
            : "attached"));
        if (attached != null) {
            mSession = attached;
            setStatus(statusText() + "  reattached");
            log("reattached to the running session");
            return;
        }
    } else {
        log("new session requested; replacing any existing one");
    }

    mSession = ProotRuntime.startInteractive(
        appContext,
        // Session name, not an auto-incrementing id: it is the key the session is
        // registered under, and it is what makes "at most one TUI session" hold
        // across Activity re-entry. An auto-incrementing counter used to be
        // generated here, and because this script is re-evaluated on every
        // Activity entry the counter restarted at 1 — so each entry spawned
        // another sandbox while the previous one kept running, and both reused
        // the same control FIFO. Measured: four enter/back cycles left four live
        // proot trees. Re-starting an id ends the previous session first.
        "tui",
        mCommand,
        onSessionBytes,
        onSessionExit,
        opts
    );
    setStatus(statusText() + "  starting…");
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
    setStatusOnUi(statusText() + "  exited (" + code + ")");
}

function setStatusOnUi(text) {
    var a = mActivity;
    if (a == null) return;
    a.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
        run: function () { setStatus(text); }
    }));
}
