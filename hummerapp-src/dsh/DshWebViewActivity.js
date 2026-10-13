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
var mMobileCss = "";
var mMobileJs = "";
var mEarlyPolyfillJs = "";
var mUrl = "";

var URL_MARKER = "http://127.0.0.1:3080";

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
            + "if(!document.getElementById('dsh-mobile-style')){"
            + "var st=document.createElement('style');st.id='dsh-mobile-style';"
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
    ProotHelper.ensureStartDshStaged();
    var command = ["/root/startDsh.sh"];
    ProotHelper.start(command, function(line, isError) {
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

    // Stage + load the mobile-UI fix files (staged copies first, assets fallback).
    WebViewHelper.ensureMobileUiStaged();
    mMobileCss = WebViewHelper.readMobileUiFile("mobile.css") || "";
    mMobileJs = WebViewHelper.readMobileUiFile("inject.js") || "";
    mEarlyPolyfillJs = WebViewHelper.readMobileUiFile("early-polyfill.js") || "";

    var webView = buildWebView(a);

    if (ProotHelper.isRunning("proot-runtime")) {
        // Sandbox already up: skip the startup overlay and show the web UI directly.
        Packages.android.util.Log.i("DshWebView", "proot runtime already running; loading " + mUrl);
        hideLoadingView();
        webView.loadUrl(mUrl);
    } else {
        // First launch: boot proot + dsh, then load the web UI on ready.
        startDshRuntime(a);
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
