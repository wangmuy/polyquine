// WebViewHelper.js
// Pure-script replacement for the former Kotlin `WebViewBridge`.
//
// Everything the bridge did was reachable from Rhino JS (`Packages.*` plus the
// injected `appContext`), so the whole capability now lives here and the host
// no longer needs a WebView-aware class. This is the "maximize dynamicization"
// direction: business behaviour belongs in the Hummer app + Rhino, not in Kotlin.
//
// Requires these host objects in scope (injected by ScriptExecutor/ScriptedActivity):
//   appContext -> android.content.Context (for assets/filesDir)
//   activity   -> the hosting Activity (for WebView construction; optional)
//
// NOTE on `shouldOverrideUrlLoading`: WebViewClient is a wide *concrete* class
// whose `shouldOverrideUrlLoading` is overloaded on WebResourceRequest (API 24+)
// and String (deprecated). JavaAdapter binds ONE script function to BOTH Java
// signatures, so a script cannot tell the arrival path from the function name.
// Measured on device (API 36): for plain loopback navigation the callback is not
// invoked at all, so we deliberately do not install an override unless the caller
// asks for one, and when we do we branch on the argument type.

var WebViewHelper = (function () {

    var MOBILE_UI_ASSETS = ["mobile.css", "inject.js", "early-polyfill.js"];

    function log(msg) {
        Packages.android.util.Log.d("WebViewHelper", msg);
    }

    /** filesDir/dsh/mobileuifix — where the mobile-UI fixes are staged. */
    function stagedMobileUiDir() {
        return new java.io.File(new java.io.File(appContext.getFilesDir(), "dsh"), "mobileuifix");
    }

    /** Read a whole stream into a UTF-8 string. */
    function readAll(stream) {
        var bos = new java.io.ByteArrayOutputStream();
        var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
        var n;
        while ((n = stream.read(buf)) > 0) {
            bos.write(buf, 0, n);
        }
        stream.close();
        return bos.toString("UTF-8");
    }

    /** Copy a stream to a file. */
    function copyToFile(stream, dest) {
        var out = new java.io.FileOutputStream(dest);
        try {
            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
            var n;
            while ((n = stream.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
        } finally {
            out.close();
            stream.close();
        }
    }

    /**
     * Stage the mobile-UI fix assets into files/dsh/mobileuifix.
     * Idempotent: skips when the marker exists and every file is present.
     */
    function ensureMobileUiStaged() {
        var dir = stagedMobileUiDir();
        if (!dir.exists() && !dir.mkdirs()) {
            Packages.android.util.Log.e("WebViewHelper", "Cannot create mobile UI dir: " + dir);
            return;
        }
        var marker = new java.io.File(dir, ".staged");
        var allPresent = true;
        for (var i = 0; i < MOBILE_UI_ASSETS.length; i++) {
            if (!new java.io.File(dir, MOBILE_UI_ASSETS[i]).isFile()) {
                allPresent = false;
                break;
            }
        }
        if (marker.isFile() && allPresent) return;

        for (var j = 0; j < MOBILE_UI_ASSETS.length; j++) {
            var name = MOBILE_UI_ASSETS[j];
            try {
                copyToFile(appContext.getAssets().open(name), new java.io.File(dir, name));
            } catch (e) {
                Packages.android.util.Log.w("WebViewHelper", "Failed to copy mobile UI asset '" + name + "': " + e);
            }
        }
        try {
            var w = new java.io.FileWriter(marker);
            w.write("staged\n");
            w.close();
        } catch (e2) {
            Packages.android.util.Log.w("WebViewHelper", "Failed to write mobile UI marker: " + e2);
        }
    }

    /** Read a mobile-UI fix file: staged copy first, then the bundled asset. */
    function readMobileUiFile(name) {
        var staged = new java.io.File(stagedMobileUiDir(), name);
        if (staged.isFile()) {
            try {
                return readAll(new java.io.FileInputStream(staged));
            } catch (e) {
                Packages.android.util.Log.w("WebViewHelper", "Failed to read staged mobile UI '" + name + "': " + e);
                return null;
            }
        }
        try {
            return readAll(appContext.getAssets().open(name));
        } catch (e2) {
            Packages.android.util.Log.w("WebViewHelper", "Failed to read mobile UI asset '" + name + "': " + e2);
            return null;
        }
    }

    /** Build a WebView configured for the dsh web UI (mirrors the old host helper). */
    function newWebView(a) {
        var wv = new Packages.android.webkit.WebView(a);
        var s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        return wv;
    }

    /**
     * Install a script-implemented WebViewClient/WebChromeClient.
     *
     * `callbacks` may define: shouldOverrideUrlLoading(view, arg),
     * onPageStarted(view, url, favicon), onPageFinished(view, url),
     * onProgressChanged(view, progress), onReceivedTitle(view, title),
     * onConsoleMessage(message, lineNumber, sourceId).
     *
     * Every override is optional. We only define the methods the caller actually
     * supplied: JavaAdapter generates a body per JS function name, and defining
     * fewer keeps the generated dex smaller.
     */
    function setClient(wv, callbacks) {
        var impl = {};

        if (callbacks.onPageStarted) {
            impl.onPageStarted = function (view, url, favicon) {
                callbacks.onPageStarted(view, url, favicon);
            };
        }
        if (callbacks.onPageFinished) {
            impl.onPageFinished = function (view, url) {
                callbacks.onPageFinished(view, url);
            };
        }
        if (callbacks.shouldOverrideUrlLoading) {
            impl.shouldOverrideUrlLoading = function (view, arg) {
                // The same function is bound to both the WebResourceRequest and
                // the deprecated String overload; normalise before handing off.
                var url = null;
                if (arg == null) {
                    url = null;
                } else if (arg instanceof Packages.android.webkit.WebResourceRequest) {
                    url = String(arg.getUrl().toString());
                } else {
                    url = String(arg);
                }
                return callbacks.shouldOverrideUrlLoading(view, url) === true;
            };
        }
        wv.setWebViewClient(new JavaAdapter(Packages.android.webkit.WebViewClient, impl));

        var chromeImpl = {};
        if (callbacks.onProgressChanged) {
            chromeImpl.onProgressChanged = function (view, p) {
                callbacks.onProgressChanged(view, p);
            };
        }
        if (callbacks.onReceivedTitle) {
            chromeImpl.onReceivedTitle = function (view, title) {
                callbacks.onReceivedTitle(view, title);
            };
        }
        if (callbacks.onConsoleMessage) {
            // The page's only channel back to the host when addJavascriptInterface
            // is unavailable (it needs an annotated method, and a JavaAdapter
            // cannot emit annotations).
            //
            // **A single JS function is bound to every overload of this name.**
            // JavaAdapter selects methods to override by *name*
            // (`functionNames.containsKey(methodName)`), not by signature, so
            // `onConsoleMessage(String,int,String)` and
            // `onConsoleMessage(ConsoleMessage)` both get this same body. The
            // script therefore has to tell them apart.
            //
            // This was wrong at first in a way worth recording: the body was
            // written for the 3-arg form, and modern Chromium calls the
            // `ConsoleMessage` form — so the callback compiled, ran, and **never
            // fired**, with no error anywhere. The page's messages were visible in
            // logcat (Chromium logs console output itself) while the app saw
            // nothing, which is exactly the misleading signature.
            //
            // Same shape as `shouldOverrideUrlLoading` above, and for the same
            // reason.
            chromeImpl.onConsoleMessage = function (arg1, lineNumber, sourceId) {
                var message;
                if (arg1 != null
                        && arg1 instanceof Packages.android.webkit.ConsoleMessage) {
                    // ConsoleMessage overload: read the fields off it.
                    message = arg1.message();
                } else {
                    message = arg1;
                }
                callbacks.onConsoleMessage(String(message), lineNumber, sourceId);
            };
        }
        wv.setWebChromeClient(new JavaAdapter(Packages.android.webkit.WebChromeClient, chromeImpl));
    }

    /** Evaluate a JS snippet in the web page. */
    function injectJs(wv, js) {
        wv.evaluateJavascript(js, null);
    }

    return {
        ensureMobileUiStaged: ensureMobileUiStaged,
        readMobileUiFile: readMobileUiFile,
        newWebView: newWebView,
        setClient: setClient,
        injectJs: injectJs
    };
})();
