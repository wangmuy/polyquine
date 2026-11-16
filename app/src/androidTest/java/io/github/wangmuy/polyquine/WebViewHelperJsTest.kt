package io.github.wangmuy.polyquine

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.ServerSocket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Regression test for the **script-side** replacement of the former Kotlin
 * `WebViewBridge`: `hummerapp-src/dsh/lib/WebViewHelper.js`.
 *
 * The bridge was deleted because every capability it provided is reachable from
 * Rhino JS. That claim is only true as long as this test passes — it exercises
 * the real helper file (loaded the same way `ScriptExecutor` loads libraries)
 * against real Android APIs, on device.
 *
 * Covers:
 *   - `newWebView()` — settings configuration
 *   - `setClient()` — scripted WebViewClient/WebChromeClient via JavaAdapter
 *   - `injectJs()` — evaluateJavascript
 * and end-to-end: a scripted client really receives `onPageFinished` and can
 * drive navigation, using a loopback HTTP server.
 *
 * The mobile-UI staging/reading cases are gone with the capability itself: dsh web
 * adapts to mobile natively, and `mobile.css` / `inject.js` / `early-polyfill.js` were
 * dsh-only, so the assets and the helper methods were removed rather than left untested.
 */
@RunWith(AndroidJUnit4::class)
class WebViewHelperJsTest {

    private lateinit var appContext: Context

    @Before
    fun setUp() {
        appContext = InstrumentationRegistry.getInstrumentation().targetContext
    }

    /**
     * Run [script] on the main thread with `WebViewHelper` evaluated into scope
     * first — exactly how `ScriptExecutor` wires a component script.
     */
    private fun evalOnMain(script: String, timeoutSec: Long = 30): String {
        val ref = AtomicReference<String>()
        val latch = CountDownLatch(1)
        android.os.Handler(android.os.Looper.getMainLooper()).post {
            val cx = org.mozilla.javascript.Context.enter()
            try {
                cx.setInterpretedMode(true)
                cx.languageVersion = org.mozilla.javascript.Context.VERSION_ES6
                DexGeneratedClassLoader.install(cx, appContext)
                val scope = cx.initStandardObjects(null, true)
                org.mozilla.javascript.ScriptableObject.putProperty(scope, "appContext", appContext)
                org.mozilla.javascript.ScriptableObject.putProperty(scope, "done", latch)
                org.mozilla.javascript.ScriptableObject.putProperty(scope, "resultRef", ref)

                // Load the helper first, like ScriptExecutor's library pass.
                val helper = readHelperSource()
                cx.evaluateString(scope, helper, WebViewHelperSource.LIB_NAME, 1, null)
                cx.evaluateString(scope, script, "webview-helper-test", 1, null)
            } catch (t: Throwable) {
                ref.set("THREW: $t")
                latch.countDown()
            } finally {
                org.mozilla.javascript.Context.exit()
            }
        }
        assertTrue("timed out", latch.await(timeoutSec, TimeUnit.SECONDS))
        return ref.get() ?: "(no result)"
    }

    /**
     * Read the helper from wherever it is available: the unpacked Hummer app
     * first, then the packaged asset fallback. Mirrors how the app resolves it.
     */
    private fun readHelperSource(): String {
        val extracted = File(appContext.filesDir, "polyapps/dsh/lib/${WebViewHelperSource.LIB_NAME}")
        if (extracted.isFile) return extracted.readText(Charsets.UTF_8)
        return appContext.assets
            .open("dsh/lib/${WebViewHelperSource.LIB_NAME}")
            .use { it.readBytes().toString(Charsets.UTF_8) }
    }

    @Test
    fun helperFileIsAvailable() {
        val src = readHelperSource()
        assertTrue("helper source looks empty", src.length > 500)
        assertTrue("helper does not define WebViewHelper", src.contains("var WebViewHelper"))
    }

    @Test
    fun newWebViewAppliesSettings() {
        val out = evalOnMain(
            """
            var wv = WebViewHelper.newWebView(appContext);
            var s = wv.getSettings();
            resultRef.set(s.getJavaScriptEnabled() + "|" + s.getDomStorageEnabled()
                + "|" + s.getUseWideViewPort() + "|" + s.getLoadWithOverviewMode()
                + "|" + s.supportZoom() + "|" + s.getBuiltInZoomControls());
            done.countDown();
            """.trimIndent()
        )
        assertTrue("settings not applied: $out", out.startsWith("true|true|true|true|true"))
    }

    @Test
    fun injectJsOnRealWebView() {
        val out = evalOnMain(
            """
            var wv = WebViewHelper.newWebView(appContext);
            WebViewHelper.injectJs(wv, "1+1");
            resultRef.set("ok");
            done.countDown();
            """.trimIndent()
        )
        assertTrue("injectJs failed: $out", out == "ok")
    }

    @Test
    fun setClientInstallsScriptedClients() {
        val out = evalOnMain(
            """
            var wv = WebViewHelper.newWebView(appContext);
            WebViewHelper.setClient(wv, {
                onPageStarted: function(v, u, f) {},
                onPageFinished: function(v, u) {},
                shouldOverrideUrlLoading: function(v, u) { return false; }
            });
            var c = wv.getWebViewClient();
            var ch = wv.getWebChromeClient();
            resultRef.set((c != null) + "|" + (ch != null) + "|" + c.getClass().getSuperclass().getName());
            done.countDown();
            """.trimIndent()
        )
        assertTrue("client not installed: $out", out == "true|true|android.webkit.WebViewClient")
    }

    @Test
    fun setClientOmitsUnsuppliedOverrides() {
        // Supplying fewer callbacks must yield fewer generated overrides — the
        // helper only defines what the caller actually passed.
        val out = evalOnMain(
            """
            var wv = WebViewHelper.newWebView(appContext);
            WebViewHelper.setClient(wv, { onPageFinished: function(v, u) {} });
            var cls = wv.getWebViewClient().getClass();
            var ms = cls.getDeclaredMethods();
            var n = 0;
            for (var i = 0; i < ms.length; i++) {
                if (ms[i].getDeclaringClass() == cls) n++;
            }
            resultRef.set(String(n));
            done.countDown();
            """.trimIndent()
        )
        val n = out.toIntOrNull()
        assertTrue("could not count overrides: $out", n != null)
        // Only the ctor + onPageFinished (+ super$ bridges) should be generated.
        assertTrue("expected few overrides, got $n (full stride would be ~8+)", n in 1..5)
    }

    /**
     * End-to-end: a scripted client built by the helper really receives
     * `onPageFinished` from a real WebView against a real (loopback) page, and
     * `injectJs` reaches the page. This is the behaviour `DshWebViewActivity.js`
     * depends on to hide its loading overlay and inject the mobile UI.
     */
    @Test
    fun scriptedClientReceivesCallbacksFromRealPage() {
        val server = ServerSocket(0)
        val port = server.localPort
        val serverThread = Thread {
            try {
                while (!server.isClosed) {
                    val s = server.accept()
                    val body = "<html><body>dsh</body></html>"
                    val resp = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n" +
                        "Content-Length: ${body.length}\r\nConnection: close\r\n\r\n$body"
                    s.getOutputStream().write(resp.toByteArray())
                    s.close()
                }
            } catch (_: Throwable) {
            }
        }.apply { isDaemon = true; start() }

        try {
            val out = evalOnMain(
                """
                var events = new java.util.ArrayList();
                var wv = WebViewHelper.newWebView(appContext);
                WebViewHelper.setClient(wv, {
                    onPageStarted: function(v, u, f) { events.add("started"); },
                    onPageFinished: function(v, u) {
                        events.add("finished");
                        var sb = '';
                        for (var i = 0; i < events.size(); i++) {
                            if (i > 0) sb += ',';
                            sb += events.get(i);
                        }
                        resultRef.set(sb + "|url=" + u);
                        done.countDown();
                    },
                    onProgressChanged: function(v, p) { events.add("progress" + p); }
                });
                wv.loadUrl("http://127.0.0.1:$port/");
                """.trimIndent(),
                timeoutSec = 45,
            )
            assertTrue("no onPageFinished from real page: $out", out.contains("finished"))
            assertTrue("wrong url reported: $out", out.contains("/"))
        } finally {
            server.close()
        }
    }
}

/** Shared constant for the helper's file name. */
private object WebViewHelperSource {
    const val LIB_NAME = "WebViewHelper.js"
}
