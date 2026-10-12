package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.Callable

/**
 * Empirically answers: can everything [WebViewBridge] does be done from **Rhino
 * JS** instead (so the bridge could be deleted)?
 *
 * Each test drives the same capability through `Packages.*` / injected host
 * objects and records the outcome. These run on device because they depend on
 * real Android APIs (assets, filesDir, WebView) plus the Rhino Java interop.
 *
 * Deliberately does NOT test `new WebView(activity)` construction quality — only
 * whether the *API surface* is reachable from script.
 */
@RunWith(AndroidJUnit4::class)
class WebViewBridgePortabilityTest {

    private lateinit var appContext: Context

    @Before
    fun setUp() {
        appContext = InstrumentationRegistry.getInstrumentation().targetContext
    }

    /** Evaluate [script] with `activity` and `appContext` injected, like ScriptedActivity. */
    private fun eval(script: String): Any? {
        val cx = org.mozilla.javascript.Context.enter()
        return try {
            cx.setInterpretedMode(true)
            cx.languageVersion = org.mozilla.javascript.Context.VERSION_ES6
            DexGeneratedClassLoader.install(cx, appContext)
            val scope = cx.initStandardObjects(null, true)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "appContext", appContext)
            // 1. file IO: can JS reach filesDir and do the staging that
            //    WebViewBridge.ensureMobileUiStaged() does?
            val r = cx.evaluateString(scope, script, "portability", 1, null)
            if (r is org.mozilla.javascript.Wrapper) r.unwrap() else r
        } finally {
            org.mozilla.javascript.Context.exit()
        }
    }

    @Test
    fun jsCanReachFilesDirAndWriteFiles() {
        // Mirrors WebViewBridge.ensureMobileUiStaged: mkdirs + copy + marker.
        val result = eval(
            """
            var dir = new java.io.File(appContext.getFilesDir(), "dsh/mobileuifix-probe");
            var created = dir.mkdirs();
            var f = new java.io.File(dir, "probe.txt");
            var out = new java.io.FileOutputStream(f);
            out.write(new java.lang.String("staged\n").getBytes("UTF-8"));
            out.close();
            var inS = new java.io.FileInputStream(f);
            var bos = new java.io.ByteArrayOutputStream();
            var buf = new java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 64);
            var n;
            while ((n = inS.read(buf)) > 0) { bos.write(buf, 0, n); }
            inS.close();
            f.isFile() + "|" + f.length() + "|" + bos.toString("UTF-8").trim();
            """.trimIndent()
        )
        assertEquals("true|7|staged", result.toString())
    }

    @Test
    fun jsCanReadAssets() {
        // Mirrors WebViewBridge.readMobileUiFile's asset fallback path.
        val result = eval(
            """
            var am = appContext.getAssets();
            var is = am.open("mobile.css");
            var size = is.available();
            is.close();
            size > 0;
            """.trimIndent()
        )
        assertEquals("true", result.toString())
    }

    @Test
    fun jsCanSetWebViewClientsViaJavaAdapter() {
        // The core question: can a script implement WebViewClient/WebChromeClient
        // itself now that JavaAdapter works? Needs the main thread: WebView
        // construction requires a Looper.
        val latch = java.util.concurrent.CountDownLatch(1)
        var out: String? = null
        android.os.Handler(android.os.Looper.getMainLooper()).post {
            out = try {
                eval(
                    """
                    var wv = new Packages.android.webkit.WebView(appContext);
                    var calls = new java.util.ArrayList();

                    var client = new JavaAdapter(Packages.android.webkit.WebViewClient, {
                        onPageStarted: function(view, url, favicon) {
                            calls.add('pageStarted:' + url);
                        },
                        shouldOverrideUrlLoading: function(view, req) {
                            calls.add('override');
                            return true;
                        }
                    });
                    wv.setWebViewClient(client);

                    var chrome = new JavaAdapter(Packages.android.webkit.WebChromeClient, {
                        onProgressChanged: function(view, p) {
                            calls.add('progress:' + p);
                        }
                    });
                    wv.setWebChromeClient(chrome);

                    // Prove the adapter really landed in the WebView.
                    (wv.getWebViewClient() != null) + "|" + (wv.getWebChromeClient() != null)
                        + "|" + wv.getWebViewClient().getClass().getSuperclass().getName();
                    """.trimIndent()
                ).toString()
            } catch (t: Throwable) {
                "THREW: $t"
            } finally {
                latch.countDown()
            }
        }
        assertTrue("timed out", latch.await(20, java.util.concurrent.TimeUnit.SECONDS))
        assertEquals("true|true|android.webkit.WebViewClient", out)
    }

    @Test
    fun jsCanConfigureWebViewSettings() {
        // Mirrors WebViewBridge.newWebView's settings block, but needs the main
        // thread: WebView construction requires a Looper.
        val latch = java.util.concurrent.CountDownLatch(1)
        var out: String? = null
        android.os.Handler(android.os.Looper.getMainLooper()).post {
            out = try {
                eval(
                    """
                    var wv = new Packages.android.webkit.WebView(appContext);
                    var s = wv.getSettings();
                    s.setJavaScriptEnabled(true);
                    s.setDomStorageEnabled(true);
                    s.setUseWideViewPort(true);
                    s.setLoadWithOverviewMode(true);
                    s.setSupportZoom(true);
                    s.setBuiltInZoomControls(true);
                    s.setDisplayZoomControls(false);
                    s.getJavaScriptEnabled() + "|" + s.getDomStorageEnabled();
                    """.trimIndent()
                ).toString()
            } catch (t: Throwable) {
                "THREW: $t"
            } finally {
                latch.countDown()
            }
        }
        assertTrue("timed out", latch.await(20, java.util.concurrent.TimeUnit.SECONDS))
        assertEquals("true|true", out)
    }

    @Test
    fun jsCanCallEvaluateJavascript() {
        // Mirrors WebViewBridge.injectJs. Verifies the method is reachable from
        // script and accepts a JS string (CharSequence) argument.
        val result = java.util.concurrent.atomic.AtomicReference<String>()
        val latch = java.util.concurrent.CountDownLatch(1)
        android.os.Handler(android.os.Looper.getMainLooper()).post {
            try {
                result.set(
                    eval(
                        """
                        var wv = new Packages.android.webkit.WebView(appContext);
                        wv.evaluateJavascript("1+1", null);
                        "ok";
                        """.trimIndent()
                    ).toString()
                )
            } catch (t: Throwable) {
                result.set("THREW: $t")
            } finally {
                latch.countDown()
            }
        }
        assertTrue("timed out", latch.await(20, java.util.concurrent.TimeUnit.SECONDS))
        assertEquals("ok", result.get())
    }
}
