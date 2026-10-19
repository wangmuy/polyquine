// opencode/index.js
// The opencode app's whole UI: a WebView hosting opencode's web interface.
//
// `render: "rhino"`, so `Load` from the home page runs this file directly as the
// activity's script — there is no landing page in between. That matters beyond
// looks: an intermediate page is an extra back-stack entry, so leaving opencode
// would land on it and reaching home would take two Backs. The same mistake was
// made and fixed for the `pi` app; this shape avoids it by construction.
//
// It does four things:
//   - stages startOpencode.sh into the sandbox HOME,
//   - launches the proot sandbox (running /root/startOpencode.sh) if not already up,
//   - streams its output, detects the ready URL, and loads it in the WebView,
//   - applies the shared mobile-UI CSS/JS so the desktop web UI is usable on a phone.
//
// Host objects injected by ScriptedActivity:
//   activity           -> the proxy AppCompatActivity
//   SingletonRegistry  -> generic process-wide singleton registry
//   Packages.*         -> full Java access
//
// WebView and proot plumbing are pure script: lib/WebViewHelper.js (from the
// `webkit` dependency) and lib/OpenCodeHelper.js + the proot app's lib (via
// `dependencies`), all evaluated into this scope before this file.

var mWebView = null;
var mProgressBar = null;
var mLoadingView = null;
var mLoadingText = null;
var mLoadingScroll = null;
var mLoadingLines = [];
var mLoadingUpdateScheduled = false;
var mMobileCss = "";
var mMobileJs = "";
var mEarlyPolyfillJs = "";
var mUrl = "";

function toJsString(s) {
    var sb = "\"";
    for (var i = 0; i < s.length; i++) {
        var c = s.charAt(i);
        if (c == "\"") sb += "\\\"";
        else if (c == "\\") sb += "\\\\";
        else if (c == "\n") sb += "\\n";
        else if (c == "\r") sb += "\\r";
        else if (c == "\t") sb += "\\t";
        else sb += c;
    }
    return sb + "\"";
}

function normalizeUrl(url) {
    var u = url.trim();
    if (u.indexOf("http://") == 0 || u.indexOf("https://") == 0 || u.indexOf("file://") == 0
            || u.indexOf("content://") == 0 || u.indexOf("about:") == 0) {
        return u;
    }
    return "http://" + u;
}

function injectMobileUi(webView) {
    if (mMobileCss == null || mMobileCss.length == 0) return;

    var cssJson = toJsString(mMobileCss);
    var script = "(function(){"
            + "if(!document.getElementById('opencode-mobile-style')){"
            + "var st=document.createElement('style');st.id='opencode-mobile-style';"
            + "st.textContent=" + cssJson + ";document.head.appendChild(st);}"
            + "var v=document.querySelector('meta[name=viewport]');"
            + "if(v){v.setAttribute('content','width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content');}"
            + "else{var m=document.createElement('meta');m.name='viewport';"
            + "m.content='width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content';"
            + "document.head.appendChild(m);}"
            + "})();";
    webView.evaluateJavascript(script, null);

    if (mMobileJs != null && mMobileJs.length > 0) {
        webView.evaluateJavascript(mMobileJs, null);
    }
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

/**
 * Log what the page currently shows.
 *
 * A WebView is a canvas: `uiautomator` reports no text and a screenshot cannot be
 * asserted on, so "did the UI actually render?" is otherwise unanswerable from
 * outside. This asks the DOM and reports through the console channel, which is the
 * same mechanism the `tui` app uses for its screen dump.
 *
 * Kept as a script global (and called once after load) so a smoke test can read the
 * answer out of logcat, exactly like `TuiApp: SCREEN ...`.
 */
function dumpPageState(tag) {
    if (mWebView == null) return;
    var t = String(tag == null ? '' : tag);
    var js = "(function(){try{"
        + "var b=document.body;"
        + "console.log('OCPAGE:" + t + ":title='+document.title"
        + "+' scripts='+document.scripts.length"
        + "+' bodyLen='+(b?b.innerText.length:0)"
        + "+' text='+(b?b.innerText.replace(/\\s+/g,' ').slice(0,300):''));"
        + "}catch(e){console.log('OCPAGE:" + t + ":error='+e)}})();";
    mWebView.evaluateJavascript(js, null);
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
    title.setText('Starting OpenCode…');
    title.setTextSize(20);
    title.setTextColor(Packages.android.graphics.Color.DKGRAY);
    loading.addView(title);
    // The first run installs a ~185 MB native binary, so say so up front rather
    // than leaving a bare scrolling log that looks stalled.
    var hint = new Packages.android.widget.TextView(a);
    hint.setText('First run downloads OpenCode (about 185 MB) — it happens once.');
    hint.setTextSize(12);
    hint.setTextColor(Packages.android.graphics.Color.GRAY);
    hint.setPadding(0, 8, 0, 0);
    loading.addView(hint);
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
        onPageStarted: function(view, u) {
            if (mEarlyPolyfillJs != null && mEarlyPolyfillJs.length > 0) {
                view.evaluateJavascript(mEarlyPolyfillJs, null);
            }
        },
        onPageFinished: function(view, u) {
            if (mProgressBar != null) {
                mProgressBar.setVisibility(Packages.android.view.View.GONE);
            }
            injectMobileUi(view);
            // An SPA renders after `onPageFinished`, so dump on a short delay rather
            // than immediately: the bundle has not executed yet at this point, and an
            // immediate dump would report an empty body for a working page. This is
            // the same lesson the tui app learned with xterm's async writes.
            view.postDelayed(new JavaAdapter(java.lang.Runnable, {
                run: function () { dumpPageState("loaded"); }
            }), 4000);
        },
        onConsoleMessage: function(message, lineNumber, sourceId) {
            // Dispatch by name/type, because one JS function is bound to *every*
            // overload of this method (JavaAdapter overrides by name, not
            // signature). Modern Chromium calls the ConsoleMessage form.
            var text;
            if (message instanceof Packages.android.webkit.ConsoleMessage) {
                text = String(message.message());
            } else {
                text = String(message);
            }
            if (text.indexOf("OCPAGE:") === 0) {
                Packages.android.util.Log.i("OpenCodeWeb", text);
            }
            return true;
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

// Start the proot sandbox (slot "opencode") running /root/startOpencode.sh, then
// load the web UI once the ready line appears.
//
// Callbacks arrive on the background thread ProotHelper reads the process on (that
// is what keeps the UI thread free and avoids cross-thread script calls), so every
// UI touch below is posted back to the main thread.
function startOpencodeRuntime(a) {
    OpenCodeHelper.start(function(line, isError) {
        Packages.android.util.Log.i("OpenCodeWeb", (isError ? "[err] " : "") + line);
        // `readyUrlFrom` deliberately ignores the `isError` flag: opencode prints
        // its banner — including the ready line — to **stderr**, so requiring
        // stdout here would never match and the app would hang on this screen.
        // See the note in OpenCodeHelper.
        var url = OpenCodeHelper.readyUrlFrom(line);
        var ready = url != null;
        a.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                appendLoadingLine(line, isError);
                if (ready) {
                    Packages.android.util.Log.i("OpenCodeWeb", "detected opencode URL: " + url);
                    hideLoadingView();
                    mWebView.loadUrl(url);
                }
            }
        }));
    }, function(code) {
        Packages.android.util.Log.i("OpenCodeWeb", "opencode sandbox exited with code " + code);
        a.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                appendLoadingLine("sandbox exited with code " + code, code != 0);
                if (code != 0) {
                    Packages.android.widget.Toast.makeText(a,
                            "OpenCode exited (code " + code + ")",
                            Packages.android.widget.Toast.LENGTH_LONG).show();
                }
            }
        }));
    });
}

function onCreate(a, savedInstanceState) {
    var intent = a.getIntent();
    // The URL may be supplied by the launcher; otherwise use this app's own
    // constant, so a plain "Load" from the home page works without knowing the port.
    var url = intent.getStringExtra("extra_url");
    if (url == null || url.length == 0) url = OpenCodeHelper.URL;

    // Stage + load the shared mobile-UI fix files (staged copies first, assets
    // fallback). They are generic desktop-web-UI tweaks, not dsh-specific, so the
    // same three files are reused rather than duplicated.
    WebViewHelper.ensureMobileUiStaged();
    mMobileCss = WebViewHelper.readMobileUiFile("mobile.css") || "";
    mMobileJs = WebViewHelper.readMobileUiFile("inject.js") || "";
    mEarlyPolyfillJs = WebViewHelper.readMobileUiFile("early-polyfill.js") || "";

    var webView = buildWebView(a);
    mUrl = normalizeUrl(url);

    if (OpenCodeHelper.isRunning()) {
        // Server already up: skip the startup overlay and show the web UI directly.
        Packages.android.util.Log.i("OpenCodeWeb", "opencode already running; loading " + mUrl);
        hideLoadingView();
        webView.loadUrl(mUrl);
    } else {
        // First launch: boot proot + opencode, then load the web UI on ready.
        startOpencodeRuntime(a);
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
