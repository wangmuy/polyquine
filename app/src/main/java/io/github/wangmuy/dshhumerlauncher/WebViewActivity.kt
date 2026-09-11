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
 * A plain native WebView container. Opened from the Hummer side via the
 * `Native.openWeb(url)` bridge (method 2: jump to a native WebView page).
 */
@SuppressLint("SetJavaScriptEnabled")
class WebViewActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_URL = "extra_url"
    }

    private var mWebView: WebView? = null
    private var mProgressBar: ProgressBar? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        var url = intent.getStringExtra(EXTRA_URL)
        if (TextUtils.isEmpty(url)) {
            Toast.makeText(this, "URL is empty", Toast.LENGTH_SHORT).show()
            finish()
            return
        }
        url = normalizeUrl(url!!)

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

        // Request the desktop version of the page so the DeepSeek Harness web UI
        // renders with the full desktop layout instead of a mobile-optimised view.
        // dsh's web frontend is designed for desktop browsers and the mobile
        // breakpoint makes the chat panel and sidebar hard to use on a phone.
        settings.userAgentString = "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

        webView.webViewClient = object : WebViewClient() {
            @Suppress("DEPRECATION")
            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean {
                view.loadUrl(url)
                return true
            }

            override fun onPageFinished(view: WebView, url: String) {
                mProgressBar?.visibility = View.GONE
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

    /** Ensures the URL has a scheme; defaults to http:// when missing. */
    private fun normalizeUrl(url: String): String {
        val u = url.trim()
        if (u.startsWith("http://") || u.startsWith("https://")) {
            return u
        }
        if (u.startsWith("file://") || u.startsWith("content://") || u.startsWith("about:")) {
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
