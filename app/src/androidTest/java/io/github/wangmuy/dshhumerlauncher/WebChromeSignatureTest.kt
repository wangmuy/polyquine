package io.github.wangmuy.dshhumerlauncher

import android.webkit.WebChromeClient
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.lang.reflect.Modifier

/**
 * The exact `WebChromeClient.onConsoleMessage` parameter lists on this device.
 *
 * The TUI app receives keystrokes through this callback, and a JavaAdapter
 * override only fires if its parameter list matches a real declaration exactly.
 * A near-miss produces no error at all — the override silently never runs — so
 * the signature is read from the platform rather than assumed from docs.
 */
@RunWith(AndroidJUnit4::class)
class WebChromeSignatureTest {

    @Test
    fun listOnConsoleMessageOverloads() {
        val methods = WebChromeClient::class.java.methods
            .filter { it.name == "onConsoleMessage" && !Modifier.isStatic(it.modifiers) }

        assertTrue("no onConsoleMessage declared", methods.isNotEmpty())
        for (m in methods) {
            val params = m.parameterTypes.joinToString(", ") { it.simpleName }
            val line = "onConsoleMessage($params)"
            println("WebChromeSig: $line")
            android.util.Log.i("WebChromeSig", line)
        }
        // Print the count so the test output makes the result unambiguous even
        // when reading only the runner summary.
        println("WebChromeSig: total=${methods.size}")
    }
}
