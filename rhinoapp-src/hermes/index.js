// hermes/index.js
// The hermes app's whole UI: a WebView hosting Hermes Agent's Web workspace.
//
// `render: "rhino"`, so `Load` from the home page runs this file directly as the activity's script — there is
// no landing page in between. That matters beyond looks: an intermediate page is an extra back-stack entry,
// so leaving hermes would land on it and reaching home would take two Backs. The same mistake was made and
// fixed for the `pi` and `opencode` apps; this shape avoids it by construction.
//
// ## What it does, and the one thing that is unusual
//
// Hermes has no npm package: it installs from a git checkout, and its UI is served by a long-lived *gateway*
// rather than by a command that prints a URL and blocks. So this app has three states rather than two:
//
//   not installed  -> run the installer, streaming its output (it takes minutes and downloads ~600 MB)
//   installed      -> start the gateway, wait for it to listen
//   listening      -> mint a one-use launch ticket and load the launch page
//
// The launch page performs its own exchange and redirects to the workspace, so **nothing is injected** here:
// no token is written, and the app has no second way in that could drift from the page's own.
//
// ## Host objects injected by ScriptedActivity
//
//   activity           -> the proxy AppCompatActivity
//   SingletonRegistry  -> generic process-wide singleton registry
//   Packages.*         -> full Java access
//
// WebView and proot plumbing are pure script: lib/WebViewHelper.js (from `webkit`) and
// lib/HermesHelper.js + the proot app's lib (via `dependencies`), all evaluated into this scope first.

var mWebView = null;
var mLoadingView = null;
var mLoadingText = null;
var mLoadingScroll = null;
var mLoadingLines = [];
var mLoadingUpdateScheduled = false;
var mStarted = false;

/** The last state the app was in, so a second `onCreate` does not repeat side effects. */
var mPhase = "unknown";

function log(msg) {
    Packages.android.util.Log.i("HermesApp", String(msg));
}

// ------------------------------------------------------------------ loading UI

function buildLoadingView(a) {
    var root = new Packages.android.widget.FrameLayout(a);
    root.setBackgroundColor(Packages.android.graphics.Color.rgb(16, 16, 16));

    var column = new Packages.android.widget.LinearLayout(a);
    column.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    var lp = new Packages.android.widget.FrameLayout.LayoutParams(
        Packages.android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.FrameLayout.LayoutParams.MATCH_PARENT);
    column.setLayoutParams(lp);
    column.setPadding(dp(a, 20), dp(a, 40), dp(a, 20), dp(a, 20));

    var title = new Packages.android.widget.TextView(a);
    title.setText(new java.lang.String("Hermes"));
    title.setTextSize(26);
    title.setTextColor(Packages.android.graphics.Color.rgb(240, 240, 240));
    column.addView(title);

    mLoadingText = new Packages.android.widget.TextView(a);
    mLoadingText.setText(new java.lang.String("starting…"));
    mLoadingText.setTextSize(11);
    mLoadingText.setTextColor(Packages.android.graphics.Color.rgb(160, 200, 160));
    mLoadingText.setTextIsSelectable(true);
    mLoadingText.setPadding(0, dp(a, 16), 0, 0);
    column.addView(mLoadingText);

    mLoadingScroll = new Packages.android.widget.ScrollView(a);
    var slp = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, 0, 1.0);
    mLoadingScroll.setLayoutParams(slp);
    mLoadingScroll.addView(column);
    root.addView(mLoadingScroll);
    return root;
}

function dp(a, n) {
    return Math.round(Number(n) * Number(a.getResources().getDisplayMetrics().density));
}

/**
 * Append a line to the loading panel.
 *
 * **Must be callable from any thread.** `ProotRuntime` calls `onLine` from the thread that drains the
 * process's output — not the UI thread — and a `View` touched from there throws
 * `CalledFromWrongThreadException`. That exception would propagate back into the drain loop, which swallows
 * it, so the visible symptom is not a crash: the panel stays empty and the sandbox's exit code arrives with
 * no output at all. Measured exactly that way: `sandbox 'hermes' exited with code 127` with no `proot
 * command:` line before it, because the first callback threw before it could print.
 *
 * So this only appends to a plain array — no Android objects — and the view update is posted. The array is
 * touched from the drain thread and the UI thread, which is safe here because JS execution in a Rhino scope
 * is serialised by `ScriptExecutor`'s scope lock.
 *
 * Batched through `post`, not set per line: the installer and the gateway emit hundreds of lines, and a
 * layout pass per line makes the whole screen unresponsive — measured on the `pi` app, which had exactly
 * this bug before it was fixed the same way.
 */
function appendLine(line, isError) {
    // Also mirrored to logcat: the panel is invisible to `uiautomator` and to a screenshot, and when a start
    // fails there is otherwise no record of what the sandbox said.
    try { Packages.android.util.Log.i("HermesApp", (isError ? "[err] " : "") + String(line)); } catch (eLog) { }
    var parts = String(line).split('\n');
    for (var i = 0; i < parts.length; i++) {
        if (parts[i].length === 0) continue;
        mLoadingLines.push((isError ? '[err] ' : '') + parts[i]);
    }
    // Keep the tail: an unbounded array over a 10-minute install is a memory leak with no benefit.
    if (mLoadingLines.length > 400) mLoadingLines = mLoadingLines.slice(mLoadingLines.length - 400);
    scheduleLoadingUpdate();
}

/** Post a view refresh, coalescing bursts. Safe from any thread; touches no view directly. */
function scheduleLoadingUpdate() {
    if (mLoadingUpdateScheduled) return;
    if (mLoadingText == null) return;
    mLoadingUpdateScheduled = true;
    try {
        mLoadingText.post(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                mLoadingUpdateScheduled = false;
                var view = mLoadingText;
                if (view == null) return;
                try {
                    view.setText(new java.lang.String(mLoadingLines.join('\n')));
                } catch (eSet) {
                    return;
                }
                var scroll = mLoadingScroll;
                if (scroll != null) {
                    scroll.post(new JavaAdapter(java.lang.Runnable, {
                        run: function () {
                            try {
                                if (mLoadingScroll != null) {
                                    mLoadingScroll.fullScroll(Packages.android.view.View.FOCUS_DOWN);
                                }
                            } catch (eScroll) { }
                        }
                    }));
                }
            }
        }));
    } catch (ePost) {
        // Posting can fail if the view is already detached; the log keeps working regardless, which is what
        // matters for diagnosing a failed start.
        mLoadingUpdateScheduled = false;
        Packages.android.util.Log.w("HermesApp", "could not post a UI update: " + ePost);
    }
}

/** Replace the panel text. Safe from any thread; the view is only touched on the UI thread. */
function showMessage(text) {
    var view = mLoadingText;
    if (view == null) return;
    try {
        view.post(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                var v = mLoadingText;
                if (v == null) return;
                try {
                    v.setText(new java.lang.String(String(text)));
                } catch (e) { }
            }
        }));
    } catch (ePost) {
        Packages.android.util.Log.w("HermesApp", "could not post a message: " + ePost);
    }
}

/** Hide the panel. Safe from any thread. */
function hideLoadingView() {
    var view = mLoadingView;
    if (view == null) return;
    try {
        view.post(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                var v = mLoadingView;
                if (v == null) return;
                try { v.setVisibility(Packages.android.view.View.GONE); } catch (e) { }
            }
        }));
    } catch (ePost) { }
}

// ------------------------------------------------------------------ WebView

function buildWebView(a) {
    var wv = new Packages.android.webkit.WebView(a);
    var s = wv.getSettings();
    s.setJavaScriptEnabled(true);
    // Hermes keeps its per-tab credential in sessionStorage and its UI preferences in localStorage; without
    // this the launch page reports "This browser does not let the Webapp keep its sign-in in this tab".
    s.setDomStorageEnabled(true);
    s.setDatabaseEnabled(true);
    try { s.setMixedContentMode(0); } catch (eM) { }
    wv.setWebChromeClient(new JavaAdapter(Packages.android.webkit.WebChromeClient, {
        onConsoleMessage: function (m) {
            if (m == null) return true;
            var t = String(m.message());
            // Only failures. The bundle logs steadily and the useful signal is an error, so a full mirror
            // would bury it.
            if (t.toLowerCase().indexOf("error") >= 0 || t.indexOf("Failed") >= 0
                    || t.indexOf("HERMES") === 0) {
                log("console: " + t.substring(0, 240));
            }
            return true;
        }
    }));
    wv.setWebViewClient(new JavaAdapter(Packages.android.webkit.WebViewClient, {
        onPageFinished: function (v, u) {
            var url = String(u);
            // The launch URL carries the ticket in the fragment; keep it out of the log.
            log("finished: " + (url.indexOf("ticket=") >= 0 ? url.split('#')[0] : url));
        },
        onReceivedHttpError: function (v, r, resp) {
            log("HTTPERR " + resp.getStatusCode() + " " + String(r.getUrl()));
        }
    }));
    return wv;
}

function attachWebView(a) {
    if (mWebView == null) mWebView = buildWebView(a);
    var lp = new Packages.android.widget.FrameLayout.LayoutParams(
        Packages.android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.FrameLayout.LayoutParams.MATCH_PARENT);
    a.addContentView(mWebView, lp);
}

// ------------------------------------------------------------------ flow

function onCreate(a, savedInstanceState) {
    try {
        var root = new Packages.android.widget.FrameLayout(a);
        mLoadingView = buildLoadingView(a);
        root.addView(mLoadingView);
        a.setContentView(root);

        // Everything below talks to the sandbox, which is network IO on a bad day: never on the UI thread.
        var t = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                try {
                    step(a);
                } catch (e) {
                    log("step threw: " + describe(e));
                    showMessage("Hermes failed to start:\n" + describe(e));
                }
            }
        }));
        t.setDaemon(true);
        t.start();
    } catch (e) {
        Packages.android.util.Log.e("HermesApp", "onCreate failed: " + e);
        try {
            var t = new Packages.android.widget.TextView(a);
            t.setText(new java.lang.String("hermes 初始化失败:\n" + describe(e)));
            a.setContentView(t);
        } catch (e2) { }
    }
}

/** Decide what to do from where the sandbox is, then do it. */
function step(a) {
    mPhase = "decide";

    if (!HermesHelper.isInstalled()) {
        runInstall(a);
        return;
    }

    // Installed. If the gateway is already up, do not start a second one — a second gateway logs
    // `Address already in use` and then runs CLI-only, which looks like success from the UI.
    if (HermesHelper.isRunning()) {
        appendLine("gateway already running", false);
        openWorkspace(a);
        return;
    }
    startGateway(a);
}

function runInstall(a) {
    mPhase = "install";
    showMessage("Installing Hermes. This downloads about 600 MB and takes several minutes; "
        + "the device should stay awake.\n");
    appendLine("--- install ---", false);
    HermesHelper.install(function (line, isError) {
        appendLine(line, isError);
    }, function (code) {
        appendLine("--- install exited " + code + " ---", code !== 0);
        if (code !== 0) {
            showMessage("Hermes install failed (exit " + code + ").\n"
                + "Scroll the log above for the last output.");
            return;
        }
        // Re-enter the flow so the gateway is started by the same code path a second launch uses.
        try {
            step(a);
        } catch (e) {
            showMessage("Hermes installed but starting it failed:\n" + describe(e));
        }
    });
}

function startGateway(a) {
    mPhase = "gateway";
    showMessage("Starting the Hermes gateway…\n");
    appendLine("--- gateway ---", false);
    var settled = { done: false };

    // Readiness is a TCP connect, not a log line.
    //
    // Measured: a successful gateway prints its banner, `No messaging platforms enabled`, and provider
    // warnings — never its own URL. So there is nothing to match, and waiting on output would hang the
    // loading screen while the gateway was in fact serving. The one line worth watching for is the port
    // conflict, which means a stale gateway owns the port; that is reported as a failure rather than a
    // silent 120-second wait.
    var watcher = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            try {
                var up = HermesHelper.waitForPort(120000, function (waited) {
                    // A line every 10 s, so a slow start is visibly alive rather than apparently hung.
                    if (waited > 0 && waited % 10000 === 0) {
                        appendLine("waiting for the gateway (" + Math.round(waited / 1000) + "s)…", false);
                    }
                });
                if (settled.done) return;
                settled.done = true;
                if (up) {
                    appendLine("gateway is listening on " + HermesHelper.PORT, false);
                    openWorkspace(a);
                } else {
                    showMessage("The Hermes gateway did not start listening on port "
                        + HermesHelper.PORT + " within 120 seconds.\n"
                        + "Scroll the log above for its output; a port conflict is reported there.");
                }
            } catch (e) {
                if (!settled.done) {
                    settled.done = true;
                    showMessage("Waiting for the gateway failed:\n" + describe(e));
                }
            }
        }
    }));
    watcher.setDaemon(true);

    HermesHelper.start(function (line, isError) {
        appendLine(line, isError);
        var state = HermesHelper.readyStateFrom(line);
        if (state != null && state.conflict && !settled.done) {
            settled.done = true;
            showMessage("Port " + HermesHelper.PORT + " is already in use.\n"
                + "Another gateway owns it; close and reopen this app, or stop the sandbox.");
        }
    }, function (code) {
        appendLine("--- gateway exited " + code + " ---", true);
        if (!settled.done) {
            settled.done = true;
            showMessage("The Hermes gateway exited with code " + code + ".\n"
                + "Scroll the log above for its output.");
        }
    });

    watcher.start();
}

/**
 * Mint a launch ticket and load the launch page.
 *
 * The ticket is what signs the WebView in; the page performs the exchange itself and redirects. This app
 * therefore holds no credential and has no second mechanism to keep in step.
 *
 * `hermes webapp` also builds the renderer when it is stale, which is why it can take minutes on a first
 * run and why the UI keeps showing output rather than a spinner.
 */
function openWorkspace(a) {
    mPhase = "launch";
    showMessage("Preparing the Webapp (first run builds it; this can take a few minutes)…\n");
    appendLine("--- webapp ---", false);

    var t = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            var ticket = null;
            try {
                ticket = mintTicket(a);
            } catch (e) {
                log("mint threw: " + describe(e));
            }
            if (ticket == null) {
                showMessage("Could not obtain a launch link from Hermes.\n"
                    + "The gateway may still be starting; reopen this app to retry.\n"
                    + "Scroll the log above for what `hermes webapp` reported.");
                return;
            }
            var url = HermesHelper.LAUNCH_URL + "#ticket=" + ticket;
            log("loading launch page");
            final(function () {
                attachWebView(a);
                // `loadUrl` on the launch page, not the workspace: the page exchanges the ticket, stores the
                // credential and redirects. Loading the workspace directly would need a credential this app
                // deliberately does not hold.
                mWebView.loadUrl(url);
                hideLoadingView();
                scheduleDumps();
            }, a);
        }
    }));
    t.setDaemon(true);
    t.start();
}

/**
 * Run `hermes webapp --no-open` and return the ticket it prints, or null.
 *
 * `--no-open` because there is no browser to open; the command then prints the link — measured: it writes
 * "Open this link in your browser within 60 seconds" and the URL on the next line.
 *
 * The ticket is 43 URL-safe characters. Extracting it by scanning for `ticket=` is deliberate: the
 * surrounding banner is padded and decorated, so matching a whole line would be brittle, and a false match
 * costs one failed load while a missed match costs a hang.
 */
function mintTicket(a) {
    var found = { ticket: null };
    var script = "http=\"/root/hermes-agent/.hermes/bin/hermes\"; "
        + "HOME=/root TMPDIR=/tmp "
        + "PATH=/root/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin "
        + "\"$http\" webapp --no-open 2>&1";
    var code = Number(ProotRuntime.runOnce(appContext, "hermes-webapp", script, function (line, isError) {
        appendLine(line, isError);
        if (found.ticket != null) return;
        var t = extractTicket(line);
        if (t != null) found.ticket = t;
    }, null));
    appendLine("--- webapp exited " + code + " ---", code !== 0);
    return found.ticket;
}

/** Pull a 43-character URL-safe ticket out of a line, or null. */
function extractTicket(line) {
    if (line == null) return null;
    var text = String(line);
    var marker = "ticket=";
    var at = text.indexOf(marker);
    if (at < 0) return null;
    var rest = text.substring(at + marker.length);
    // Stop at anything that cannot be part of the ticket: a URL fragment ends at whitespace or a quote.
    var end = rest.length;
    for (var i = 0; i < rest.length; i++) {
        var c = rest.charAt(i);
        var ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
            || c === '_' || c === '-';
        if (!ok) { end = i; break; }
    }
    var candidate = rest.substring(0, end);
    return candidate.length === 43 ? candidate : null;
}

/** Run [fn] on the UI thread. */
function final(fn, a) {
    var handler = new Packages.android.os.Handler(Packages.android.os.Looper.getMainLooper());
    handler.post(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            try { fn(); } catch (e) { log("ui task threw: " + describe(e)); }
        }
    }));
}

// ------------------------------------------------------------------ lifecycle

/**
 * Report what the page actually shows, a few times after load.
 *
 * A WebView is a canvas: `uiautomator` reports no text and a screenshot cannot be asserted on, so "did the UI
 * render?" is otherwise unanswerable from outside — the same problem the `tui` and `opencode` apps solve the
 * same way. The samples are timed because the page exchanges a ticket, redirects, then mounts a bundle: a
 * single early read would report an empty body for a workspace that is about to appear.
 *
 * Kept as a plain log so a failure is diagnosable from `adb logcat` alone.
 */
function scheduleDumps() {
    var delays = [4000, 8000, 14000, 22000, 32000];
    for (var i = 0; i < delays.length; i++) {
        (function (ms) {
            var h = new Packages.android.os.Handler(Packages.android.os.Looper.getMainLooper());
            h.postDelayed(new JavaAdapter(java.lang.Runnable, {
                run: function () {
                    try {
                        if (mWebView == null) return;
                        mWebView.evaluateJavascript(
                            "(function(){try{var b=document.body;var r=document.getElementById('root');"
                            + "return JSON.stringify({href:location.href.split('#')[0],"
                            + "title:document.title,"
                            + "len:b?b.innerText.length:-1,"
                            + "root:r?r.children.length:-1,"
                            + "ss:(function(){try{return Object.keys(sessionStorage).length}catch(e){return -1}})()"
                            + "})}catch(e){return 'ERR '+e.message}})()",
                            new JavaAdapter(Packages.android.webkit.ValueCallback, {
                                onReceiveValue: function (v) {
                                    log("DOM t+" + Math.round(ms / 1000) + "s: " + (v == null ? "null" : String(v)));
                                }
                            }));
                    } catch (e) {
                        log("DOM dump failed: " + describe(e));
                    }
                }
            }), ms);
        })(delays[i]);
    }
}
function onDestroy(a) {
    if (mWebView != null) {
        try {
            mWebView.stopLoading();
            mWebView.setWebChromeClient(null);
            mWebView.setWebViewClient(new Packages.android.webkit.WebViewClient());
            mWebView.destroy();
        } catch (e) {
            // `destroy()` off its own thread is silently swallowed by this WebView build — measured, the
            // target stays alive. Logged so the case is visible rather than mysterious.
            log("webview destroy failed: " + describe(e));
        }
    }
    mWebView = null;
    // The gateway is deliberately left running: it is the sandbox's process, shared with nothing else, and
    // restarting it costs the Webapp build check plus a re-listener. `HermesHelper.stop()` is available for
    // an explicit stop.
}

function onBackPressed(a) {
    if (mWebView != null && mWebView.canGoBack()) {
        mWebView.goBack();
        return true;
    }
    return false;
}

function describe(t) {
    if (t == null) return "null";
    try {
        if (t.getMessage != null) return String(t.getClass().getName()) + ": " + String(t.getMessage());
    } catch (e) { }
    return String(t);
}
