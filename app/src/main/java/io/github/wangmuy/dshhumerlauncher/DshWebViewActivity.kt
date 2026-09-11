package io.github.wangmuy.dshhumerlauncher

import android.annotation.SuppressLint
import android.graphics.Color
import android.os.Bundle
import android.text.TextUtils
import android.view.View
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.ProgressBar
import android.widget.RelativeLayout
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity

/**
 * A WebView container opened when DeepSeek Harness is running. It injects
 * mobile-optimised CSS and JS (from the dsh-mobile project) so that the
 * desktop-oriented dsh web UI renders well on a phone screen — no changes
 * to dsh itself are required.
 */
@SuppressLint("SetJavaScriptEnabled")
class DshWebViewActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_URL = "extra_url"
    }

    private var mWebView: WebView? = null
    private var mProgressBar: ProgressBar? = null

    private var mMobileCss: String = ""
    private var mMobileJs: String = ""
    private var mEarlyPolyfillJs: String = ""

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        var url = intent.getStringExtra(EXTRA_URL)
        if (TextUtils.isEmpty(url)) {
            Toast.makeText(this, "URL is empty", Toast.LENGTH_SHORT).show()
            finish()
            return
        }
        url = normalizeUrl(url!!)

        // Stage the mobile-UI fix files into files/dsh/mobileuifix (idempotent),
        // then load them, preferring the staged copies and falling back to assets.
        DshLoader.ensureMobileUiStaged(this)
        mMobileCss = DshLoader.readMobileUiFile(this, "mobile.css") ?: ""
        mMobileJs = DshLoader.readMobileUiFile(this, "inject.js") ?: ""
        mEarlyPolyfillJs = DshLoader.readMobileUiFile(this, "early-polyfill.js") ?: ""

        val root = RelativeLayout(this)
        root.setBackgroundColor(Color.WHITE)

        val webView = WebView(this)
        mWebView = webView
        val webLp = RelativeLayout.LayoutParams(
            RelativeLayout.LayoutParams.MATCH_PARENT,
            RelativeLayout.LayoutParams.MATCH_PARENT
        )
        root.addView(webView, webLp)

        val progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal)
        mProgressBar = progressBar
        progressBar.max = 100
        val barLp = RelativeLayout.LayoutParams(
            RelativeLayout.LayoutParams.MATCH_PARENT,
            (4 * resources.displayMetrics.density).toInt()
        )
        barLp.addRule(RelativeLayout.ALIGN_PARENT_TOP)
        root.addView(progressBar, barLp)

        setContentView(root)

        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.setSupportZoom(true)
        settings.builtInZoomControls = true
        settings.displayZoomControls = false

        // Inject the old-WebView polyfill before dsh's own scripts run so that
        // missing AbortSignal.any / AbortSignal.timeout are covered.
        webView.webViewClient = object : WebViewClient() {
            @Suppress("DEPRECATION")
            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean {
                view.loadUrl(url)
                return true
            }

            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                if (mEarlyPolyfillJs.isNotEmpty()) {
                    view.evaluateJavascript(mEarlyPolyfillJs, null)
                }
            }

            override fun onPageFinished(view: WebView, url: String) {
                mProgressBar?.visibility = View.GONE
                injectMobileUi(view)
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                mProgressBar?.let {
                    it.visibility = View.VISIBLE
                    it.progress = newProgress
                }
            }

            override fun onReceivedTitle(view: WebView, title: String) {
                if (!TextUtils.isEmpty(title)) {
                    setTitle(title)
                }
            }
        }

        webView.loadUrl(url)
    }

    /**
     * Inject the mobile-tuned CSS and JS into the dsh page. Idempotent: the JS
     * guards itself with `window.__dshMobileInjected`, and the CSS is
     * written into a `<style id="dsh-mobile-style">` that is only created
     * once.
     */
    private fun injectMobileUi(webView: WebView) {
        if (mMobileCss.isEmpty()) return

        val cssJson = toJsString(mMobileCss)
        val script = "(function(){" +
                "if(!document.getElementById('dsh-mobile-style')){" +
                "var st=document.createElement('style');st.id='dsh-mobile-style';" +
                "st.textContent=" + cssJson + ";document.head.appendChild(st);}" +
                "var v=document.querySelector('meta[name=viewport]');" +
                "if(v){v.setAttribute('content','width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content');}" +
                "else{var m=document.createElement('meta');m.name='viewport';" +
                "m.content='width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content';" +
                "document.head.appendChild(m);}" +
                "})();"
        webView.evaluateJavascript(script, null)

        if (mMobileJs.isNotEmpty()) {
            webView.evaluateJavascript(mMobileJs, null)
        }
    }

    /** Escape a string for embedding as a JavaScript string literal. */
    private fun toJsString(s: String): String {
        val sb = StringBuilder("\"")
        for (c in s) {
            when (c) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (c.code < 0x20) sb.append(String.format("\\u%04x", c.code))
                    else sb.append(c)
                }
            }
        }
        return sb.append("\"").toString()
    }

    /** Ensures the URL has a scheme; defaults to http:// when missing. */
    private fun normalizeUrl(url: String): String {
        val u = url.trim()
        if (u.startsWith("http://") || u.startsWith("https://") || u.startsWith("file://")
                || u.startsWith("content://") || u.startsWith("about:")) {
            return u
        }
        return "http://$u"
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val webView = mWebView
        if (webView != null && webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    override fun onDestroy() {
        mWebView?.let { webView ->
            webView.stopLoading()
            webView.setWebChromeClient(null)
            webView.setWebViewClient(WebViewClient())
            webView.destroy()
        }
        mWebView = null
        super.onDestroy()
    }
}
