// DshWebViewActivity.js
// Scripted replacement for DshWebViewActivity.kt + DshRuntime.kt + DshLoader.kt:
//   - stages startDsh.sh into the sandbox HOME,
//   - launches the proot sandbox (running /root/startDsh.sh) if not already running,
//   - streams its output and detects the http://127.0.0.1:3080 ready line,
//   - then shows the dsh web UI in a WebView with mobile-tuned CSS/JS injected.
//
// Host objects injected by ScriptedActivity:
//   activity           -> the proxy AppCompatActivity
//   SingletonRegistry  -> generic process-wide singleton registry
//   Packages.*         -> full Java access
//
// WebView and proot plumbing are pure script now: see lib/WebViewHelper.js and
// lib/ProotHelper.js, evaluated into this scope before this file. The host no
// longer needs WebView- or proot-aware bridge classes.

var mWebView = null;
var mProgressBar = null;
var mLoadingView = null;
var mLoadingText = null;
var mLoadingScroll = null;
var mLoadingLines = [];
var mLoadingUpdateScheduled = false;
// No mobile-UI injection.
//
// dsh web adapts to mobile natively now, so `mobile.css` / `inject.js` / `early-polyfill.js` are not
// loaded or evaluated here any more. `WebViewHelper` keeps the staging/reading capability because
// another app (opencode) still uses it.
var mUrl = "";

// Set once the "too old" explanation has been shown for the current navigation.
//
// A per-call flag is not enough: `loadDataWithBaseURL` triggers another `onPageFinished`, so the poller starts
// again with a fresh closure and immediately measures the explanation it just inserted (measured: `text=464`
// reported as "page rendered"). The flag has to outlive the call, and it has to reset when real navigation
// starts — see `onPageStarted`.
var mBlankReported = false;

var URL_MARKER = "http://127.0.0.1:3080";


function normalizeUrl(url) {
    var u = url.trim();
    if (u.indexOf("http://") == 0 || u.indexOf("https://") == 0 || u.indexOf("file://") == 0
            || u.indexOf("content://") == 0 || u.indexOf("about:") == 0) {
        return u;
    }
    return "http://" + u;
}


function appendLoadingLine(line, isError) {
    if (mLoadingText == null) return;
    var parts = String(line).split('\n');
    for (var i = 0; i < parts.length; i++) {
        if (parts[i].length == 0) continue;
        mLoadingLines.push((isError ? '[err] ' : '') + parts[i]);
    }
    if (!mLoadingUpdateScheduled) {
        mLoadingUpdateScheduled = true;
        mLoadingText.post(function() {
            mLoadingUpdateScheduled = false;
            mLoadingText.setText(mLoadingLines.join('\n'));
            mLoadingText.requestLayout();
            if (mLoadingScroll != null) {
                mLoadingScroll.requestLayout();
                mLoadingScroll.post(function() {
                    mLoadingScroll.fullScroll(Packages.android.view.View.FOCUS_DOWN);
                });
            }
        });
    }
}

function hideLoadingView() {
    if (mLoadingView != null) mLoadingView.setVisibility(Packages.android.view.View.GONE);
}

function buildWebView(a) {
    var root = new Packages.android.widget.RelativeLayout(a);
    root.setBackgroundColor(Packages.android.graphics.Color.WHITE);

    var webView = WebViewHelper.newWebView(a);
    mWebView = webView;

    var webLp = new Packages.android.widget.RelativeLayout.LayoutParams(
            Packages.android.widget.RelativeLayout.LayoutParams.MATCH_PARENT,
            Packages.android.widget.RelativeLayout.LayoutParams.MATCH_PARENT);
    root.addView(webView, webLp);

    var progressBar = new Packages.android.widget.ProgressBar(a, null,
            Packages.android.R.attr.progressBarStyleHorizontal);
    mProgressBar = progressBar;
    progressBar.setMax(100);
    var density = a.getResources().getDisplayMetrics().density;
    var barHeight = java.lang.Math.round(4 * density);
    var barLp = new Packages.android.widget.RelativeLayout.LayoutParams(
            Packages.android.widget.RelativeLayout.LayoutParams.MATCH_PARENT, barHeight);
    barLp.addRule(Packages.android.widget.RelativeLayout.ALIGN_PARENT_TOP);
    root.addView(progressBar, barLp);

    var loading = new Packages.android.widget.LinearLayout(a);
    loading.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    loading.setGravity(Packages.android.view.Gravity.TOP);
    loading.setPadding(32, 32, 32, 32);
    loading.setBackgroundColor(Packages.android.graphics.Color.WHITE);
    var loadingLp = new Packages.android.widget.RelativeLayout.LayoutParams(
            Packages.android.widget.RelativeLayout.LayoutParams.MATCH_PARENT,
            Packages.android.widget.RelativeLayout.LayoutParams.MATCH_PARENT);
    var title = new Packages.android.widget.TextView(a);
    title.setText('Starting DeepSeek Harness…');
    title.setTextSize(20);
    title.setTextColor(Packages.android.graphics.Color.DKGRAY);
    loading.addView(title);
    var text = new Packages.android.widget.TextView(a);
    text.setTextSize(12);
    text.setTextColor(Packages.android.graphics.Color.GRAY);
    text.setGravity(Packages.android.view.Gravity.TOP);
    text.setPadding(0, 24, 0, 0);
    text.setSingleLine(false);
    text.setHorizontallyScrolling(false);
    text.setIncludeFontPadding(true);
    mLoadingText = text;
    var scroll = new Packages.android.widget.ScrollView(a);
    scroll.setFillViewport(true);
    mLoadingScroll = scroll;
    scroll.addView(text, new Packages.android.widget.FrameLayout.LayoutParams(
            Packages.android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
            Packages.android.widget.FrameLayout.LayoutParams.WRAP_CONTENT));
    var textLp = new Packages.android.widget.LinearLayout.LayoutParams(
            Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, 0);
    textLp.weight = 1;
    loading.addView(scroll, textLp);
    mLoadingView = loading;
    root.addView(loading, loadingLp);

    a.setContentView(root);

    WebViewHelper.setClient(webView, {
        shouldOverrideUrlLoading: function(view, u) {
            view.loadUrl(u);
            return true;
        },
        // Polyfill **before** the page's own bundle runs.
        //
        // This is the only moment that works: measured on HarmonyOS 4.2 (WebView 114, not upgradable),
        // injecting the same code after load makes the APIs report `function`, and the next reload puts
        // them back to `undefined` — the document and its globals are replaced. Without it the dsh client
        // throws `Promise.withResolvers is not a function` / `AbortSignal.any is not a function`, its
        // WebSocket never connects, and "添加工作区…" does nothing when tapped.
        onPageStarted: function(view, u) {
            // A real navigation clears the blank-page latch, so a reload after fixing the WebView is judged afresh.
            //
            // **The URL guard is load-bearing.** The explanation we insert goes through `loadDataWithBaseURL`, which
            // fires `onPageStarted` too; resetting unconditionally therefore cleared the latch immediately after
            // setting it, and the poller restarted against its own error page and reported
            // `page rendered … text=464`. Measured on Chrome 83. `checkPageRendered` skips these URLs for the same
            // reason, so both halves agree on what counts as "our own page".
            var started = String(u == null ? "" : u);
            if (started.indexOf("about:") !== 0 && started.indexOf("data:") !== 0) {
                mBlankReported = false;
            }
            try {
                // The polyfill script **returns what it applied**, and that answer is the only way to tell the
                // three states apart afterwards:
                //
                //   "none"                          this WebView is new enough, nothing was touched
                //   "Promise.withResolvers,Abort..." this one was patched, and which APIs
                //   (no line at all)                  the injection never ran
                //
                // Without it a logcat line proves only that `evaluateJavascript` was called, which is exactly the
                // kind of "success that means nothing" this project keeps having to remove.
                //
                // `ValueCallback` is an **interface**, so it cannot be constructed — `new ...ValueCallback(...)`
                // throws. It has to be a `JavaAdapter`. That throw would land in this `catch` and the only
                // symptom would be a missing log line, so the adapter is built inside its own `try` and a
                // failure falls back to the nullable-callback form, which still patches the page.
                var cb = null;
                try {
                    cb = new JavaAdapter(Packages.android.webkit.ValueCallback, {
                        onReceiveValue: function(value) {
                            try {
                                // `value` arrives JSON-encoded, so a report of `none` is the string `"none"`
                                // with the quotes included.
                                var applied = String(value);
                                applied = applied.substring(1, applied.length - 1);
                                Packages.android.util.Log.i("DshWebView",
                                    "early polyfill for " + String(u) + ": " + applied);
                            } catch (e2) {
                                Packages.android.util.Log.w("DshWebView", "polyfill report unreadable: " + e2);
                            }
                        }
                    });
                } catch (eCb) {
                    Packages.android.util.Log.w("DshWebView",
                        "polyfill ValueCallback unavailable, reporting disabled: " + eCb);
                    cb = null;
                }
                view.evaluateJavascript(dshEarlyPolyfill(), cb);
            } catch (e) {
                Packages.android.util.Log.w("DshWebView", "early polyfill failed: " + e);
            }
        },
        onPageFinished: function(view, u) {
            if (mProgressBar != null) {
                mProgressBar.setVisibility(Packages.android.view.View.GONE);
            }
            // **Did the page actually render anything?**
            //
            // Without this check the failure mode is a blank white screen with no explanation. Measured on a
            // HUAWEI EML-AL00 forced to `com.google.android.webview 83.0.4103.106`:
            //
            //     I DshWebView: early polyfill for …/: Promise.withResolvers,AbortSignal.any,…  (all applied)
            //     I chromium  : Uncaught SyntaxError: Unexpected token '='  (index-Ciz7DZxv.js line 2)
            //     -> the load overlay was hidden by the line above, and the user saw `DeepSeek Harness` and
            //        nothing else, with no hint that the WebView was too old.
            //
            // The polyfill cannot help with that: `??=` is syntax, and the engine parses the whole script before
            // running any of it. So the honest answer is to say so on screen. `docs/OPENCODE_OLD_WEBVIEW.md` has
            // the full measurement and the three-band table.
            checkPageRendered(view, u);
        },
        onProgressChanged: function(view, newProgress) {
            if (mProgressBar != null) {
                mProgressBar.setVisibility(Packages.android.view.View.VISIBLE);
                mProgressBar.setProgress(newProgress);
            }
        },
        onReceivedTitle: function(view, title) {
            if (title != null && title.length > 0) {
                a.setTitle(title);
            }
        }
    });

    return webView;
}

// Start the proot sandbox (singleton) running /root/startDsh.sh, then load the
// web UI once the 3080 ready line appears.
//
// ProotHelper delivers callbacks on the background thread it reads the process
// on (that is what keeps the UI thread free and avoids cross-thread script
// calls). Every UI touch below is therefore posted back to the main thread.
function startDshRuntime(a) {
    ProotHelper.start(function(line, isError) {
        Packages.android.util.Log.d("DshWebView", (isError ? "[err] " : "") + line);
        var ready = !isError && line.indexOf(URL_MARKER) >= 0;
        var url = null;
        if (ready) {
            var idx = line.indexOf(URL_MARKER);
            url = idx >= 0 ? line.substring(idx).trim() : URL_MARKER;
        }
        a.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                appendLoadingLine(line, isError);
                if (ready) {
                    Packages.android.util.Log.i("DshWebView", "detected dsh URL: " + url);
                    hideLoadingView();
                    mWebView.loadUrl(url);
                }
            }
        }));
    }, function(code) {
        Packages.android.util.Log.i("DshWebView", "dsh sandbox exited with code " + code);
        a.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                appendLoadingLine("sandbox exited with code " + code, code != 0);
                if (code != 0) {
                    Packages.android.widget.Toast.makeText(a,
                            "DeepSeek Harness exited (code " + code + ")",
                            Packages.android.widget.Toast.LENGTH_LONG).show();
                }
            }
        }));
    });
}

function onCreate(a, savedInstanceState) {
    var intent = a.getIntent();
    var url = intent.getStringExtra("extra_url");
    if (url == null || url.length == 0) {
        Packages.android.widget.Toast.makeText(a, "URL is empty",
                Packages.android.widget.Toast.LENGTH_SHORT).show();
        a.finish();
        return;
    }
    mUrl = normalizeUrl(url);


    var webView = buildWebView(a);

    if (ProotHelper.isRunning()) {
        // Sandbox already up: skip the startup overlay and show the web UI directly.
        Packages.android.util.Log.i("DshWebView", "proot runtime already running; loading " + mUrl);
        hideLoadingView();
        webView.loadUrl(mUrl);
    } else {
        // First launch: boot proot + dsh, then load the web UI on ready.
        startDshRuntime(a);
    }
}

// ------------------------------------------------------------------ "the page is blank" report
//
// The client cannot always run on the WebView that hosts it, and when it cannot the browser shows nothing —
// no error, no stack, an empty document. This turns that into a sentence the user can act on.
//
// ## What "blank" means
//
// The check asks the page for its own `document.body` child count and its `document.scripts` count. A document
// whose scripts failed to **parse** has a body with no children and (usually) a script tag that produced nothing:
//
//   * `scripts > 0 && children === 0`  -> the bundle loaded and threw. This is the Chrome 83 case.
//   * `scripts === 0 && children === 0` -> not even the document bootstrapped; treat it the same way.
//
// A page that renders legitimately has children, so there is no false positive on a healthy load — measured on
// the HarmonyOS devices, where the same expression reports dozens of children.
//
// ## Why the UA and not the package version
//
// The WebView's own version is what matters, and `navigator.userAgent` is the only place an app can read it
// without `androidx.webkit`: `WebViewCompat.getCurrentWebViewPackage()` would need a dependency this project does
// not carry, and `pm dump` is not available to the app uid (measured: it returns nothing). The UA is produced by
// the engine itself, so it survives a document whose scripts did not run.
//
// The version in the message is the **WebView's**, not the app's, and it is printed even when unknown, because
// "we cannot tell" is itself useful in a bug report.

/** Reported when the page is blank. Kept as data so the same text can be asserted in a test. */
function blankPageMessage(u, chromeMajor) {
    var ver = chromeMajor === null ? "unknown version" : "Chrome " + chromeMajor;
    return "<html><body style=\"font-family:sans-serif;padding:24px;line-height:1.6;color:#333\">" +
        "<h2 style=\"margin:0 0 12px\">This WebView is too old to run DeepSeek Harness</h2>" +
        "<p>The page loaded but produced nothing: the client's JavaScript uses syntax this engine cannot parse, " +
        "and syntax cannot be patched at runtime.</p>" +
        "<p style=\"color:#666\">WebView: " + ver + "<br>URL: " + String(u) + "</p>" +
        "<p style=\"color:#666;font-size:13px\">Needs WebView 85 or newer to parse, 119 or newer to need no " +
        "polyfill. A newer WebView can be installed as an APK, or the system's WebView can be switched in " +
        "Developer options.</p>" +
        "</body></html>";
}

/** Pull the Chrome major out of a UA string, or null. */
function chromeMajorFromUa(ua) {
    var s = String(ua == null ? "" : ua);
    var marker = "Chrome/";
    var i = s.indexOf(marker);
    if (i < 0) return null;
    var rest = s.substring(i + marker.length);
    var digits = "";
    for (var k = 0; k < rest.length; k++) {
        var ch = rest.charAt(k);
        if (ch >= "0" && ch <= "9") digits += ch;
        else break;
    }
    return digits.length === 0 ? null : parseInt(digits, 10);
}

/**
 * Ask the page whether it rendered, and replace it with an explanation when it did not.
 *
 * ## Why the check is delayed, and how that was found
 *
 * `onPageFinished` does **not** mean "the app has mounted". Measured on the healthiest device in the set
 * (HUAWEI EML-AL00, `com.huawei.webview 132`) with an immediate probe:
 *
 *     I DshWebView: page state: children=0 scripts=0 chrome=132
 *     W DshWebView: blank page on …/ : the client's bundle did not run     <- false report, page was fine
 *
 * The document was still assembling, exactly as it is on Chrome 83 where the same `children=0` reading started
 * out. So an immediate answer cannot separate "not yet" from "never", and asking once is the wrong shape.
 *
 * The fix is to **poll**: ask repeatedly over a short window and only report when every attempt still found an
 * empty body. A healthy page passes on the first or second attempt; a page whose bundle failed to parse never
 * gains children no matter how long we wait.
 *
 * `delay` is configurable so a test can drive the poll without sleeping for real seconds.
 */
function checkPageRendered(view, u, delay) {
    // Already explained this navigation: do not start a second poll that would only measure the explanation.
    if (mBlankReported) return;
    var attempts = 0;
    var maxAttempts = 6;
    var reported = mBlankReported;
    var waitMs = delay == null ? 700 : Number(delay);
    pollOnce();

    function pollOnce() {
        // **Re-checked on every tick, not just at entry.**
        //
        // The token URL redirects (`/?token=…` -> `/`), so two `onPageFinished` calls start two pollers, and the
        // second one begins *before* the first reports. Checking the latch only at entry let the second poller run
        // to completion and measure the explanation the first had just inserted — measured on Chrome 83:
        //
        //     blank page after 6 probe(s) … text=0        (poller A, correct)
        //     page rendered after 6 probe(s), text=464    (poller B, reading A's error page)
        //
        // Both at "6 probe(s)", which is the signature of two pollers rather than one long-running one.
        if (reported || mBlankReported) return;
        attempts++;
        probeOnce(function (textLen) {
            if (reported || mBlankReported) return;
            if (textLen < 0) return retry();       // no body yet
            // A working dsh UI renders hundreds of characters; a page whose bundle threw renders none. The
            // threshold is deliberately tiny — it separates "nothing at all" from "something".
            if (textLen > 0) {
                Packages.android.util.Log.i("DshWebView",
                    "page rendered after " + attempts + " probe(s), text=" + textLen);
                return;                            // healthy
            }
            if (attempts < maxAttempts) return retry();
            report(textLen);
        });
    }

    function retry() {
        try {
            new Packages.android.os.Handler(Packages.android.os.Looper.getMainLooper()).postDelayed(
                new JavaAdapter(java.lang.Runnable, { run: function () { pollOnce(); } }), waitMs);
        } catch (e) {
            Packages.android.util.Log.w("DshWebView", "probe reschedule failed: " + e);
        }
    }

    function report(textLen) {
        // Latch **before** replacing the document. `loadDataWithBaseURL` fires another `onPageFinished`, and
        // without this the poller would start again and immediately measure the explanation it just inserted —
        // measured: `page rendered after 6 probe(s), text=464` on a device that was actually dead.
        reported = true;
        mBlankReported = true;
        var major = chromeMajorFromUa(String(view.getSettings().getUserAgentString()));
        Packages.android.util.Log.w("DshWebView",
            "blank page after " + attempts + " probe(s) on " + String(u) + " (WebView " +
            (major === null ? "?" : major) + ", text=" + textLen + "): the client's bundle did not run");
        try {
            view.loadDataWithBaseURL(null, blankPageMessage(u, major), "text/html", "UTF-8", null);
        } catch (e) {
            Packages.android.util.Log.w("DshWebView", "could not show the explanation: " + e);
        }
    }

    function probeOnce(done) {
        try {
            // **Never inspect the page we inserted ourselves.** `loadDataWithBaseURL` with a null base reports
            // `about:blank`, so re-probing our own error page would report it blank again — an endless loop.
            var url = String(u == null ? "" : u);
            if (url.indexOf("about:") === 0 || url.indexOf("data:") === 0) return;
            // **The probe asks for visible text length, not child count.**
            //
            // Child count was the first attempt and it is wrong: measured on Chrome 83, dsh's `index.html` ships
            // a skeleton DOM (children was 1, then 2) whose bundle threw on line 2 — so `children > 0` declared the
            // page healthy while the user was looking at a blank white screen. A DOM proving it exists says
            // nothing about whether anything was painted.
            //
            // `innerText.length` is what a person would use: it counts rendered text, so a skeleton with no
            // content scores 0 and a working UI scores hundreds. A bare integer needs no escaping, which also
            // avoids the nested-quote `SyntaxError` two earlier revisions hit.
            var probe = "document.body ? (document.body.innerText || '').length : -1";
            var cb = new JavaAdapter(Packages.android.webkit.ValueCallback, {
                onReceiveValue: function(value) {
                    // `evaluateJavascript` hands back the JSON encoding of the value, so a number arrives as the
                    // digits themselves. `Number()` copes with both that and a quoted form.
                    var n = Number(String(value).replace(/"/g, ""));
                    if (isNaN(n)) {
                        Packages.android.util.Log.w("DshWebView", "probe returned no number: " + value);
                        return;
                    }
                    done(n);
                }
            });
            view.evaluateJavascript(probe, cb);
        } catch (e) {
            Packages.android.util.Log.w("DshWebView", "probe could not run: " + e);
        }
    }
}


function onDestroy(a) {
    if (mWebView != null) {
        mWebView.stopLoading();
        mWebView.setWebChromeClient(null);
        mWebView.setWebViewClient(new Packages.android.webkit.WebViewClient());
        mWebView.destroy();
    }
    mWebView = null;
}

function onBackPressed(a) {
    if (mWebView != null && mWebView.canGoBack()) {
        mWebView.goBack();
        return true;
    }
    return false;
}
