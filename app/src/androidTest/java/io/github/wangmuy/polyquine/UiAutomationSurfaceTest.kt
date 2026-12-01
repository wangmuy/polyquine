package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Do the two `@hide` symbols `virtdisp tree` depends on actually exist on this build?
 *
 * Task 8.1 of `rhino-screen-control`, and deliberately **first**: the design (D7) reaches a
 * `UiAutomation` through `android.app.UiAutomationConnection` (public) plus
 * `com.android.uiautomator.core.UiAutomationShellWrapper.connect` (hidden). If either is renamed,
 * every later task is built on sand. Probing first turns that into a named failure at the start
 * rather than an empty tree at the end.
 *
 * This test **reports**; it only fails when neither route exists, which would mean the design needs
 * rethinking rather than a symbol being renamed.
 */
@RunWith(AndroidJUnit4::class)
class UiAutomationSurfaceTest {

    private fun report(label: String, fqcn: String, sb: StringBuilder): Class<*>? {
        sb.append("== $label: $fqcn ==\n")
        return try {
            val c = Class.forName(fqcn)
            for (m in c.declaredMethods.sortedBy { it.name }) {
                if (m.name.startsWith("connect") || m.name.startsWith("getUi") ||
                    m.name.startsWith("getWindows") || m.name.startsWith("disconnect")
                ) {
                    val ps = m.parameterTypes.joinToString(", ") { it.simpleName }
                    sb.append("  ${m.name}($ps) -> ${m.returnType.simpleName}\n")
                }
            }
            sb.append("  [present]\n")
            c
        } catch (t: Throwable) {
            sb.append("  [MISSING: ${t.javaClass.simpleName}] ${t.message}\n")
            null
        }
    }

    @Test
    fun reportWhichAutomationSymbolsExist() {
        val sb = StringBuilder()

        val connection = report(
            "connection (public)", "android.app.UiAutomationConnection", sb,
        )
        val wrapper = report(
            "shell wrapper (@hide)", "com.android.uiautomator.core.UiAutomationShellWrapper", sb,
        )
        val automation = report("UiAutomation (public)", "android.app.UiAutomation", sb)

        // The two calls the chain actually needs.
        var wrapperConnect = false
        if (wrapper != null) {
            for (m in wrapper.declaredMethods) {
                if (m.name == "connect") {
                    wrapperConnect = true
                    sb.append("  -> connect params: ")
                        .append(m.parameterTypes.joinToString(", ") { it.simpleName })
                        .append('\n')
                }
            }
        }

        var windowsOnAllDisplays = false
        if (automation != null) {
            for (m in automation.declaredMethods) {
                if (m.name == "getWindowsOnAllDisplays") {
                    windowsOnAllDisplays = true
                    sb.append("  -> getWindowsOnAllDisplays -> ")
                        .append(m.returnType.simpleName).append('\n')
                }
            }
        }

        sb.append("\nsummary: connection=${connection != null} wrapper=${wrapper != null} ")
        sb.append("wrapperConnect=$wrapperConnect windowsOnAllDisplays=$windowsOnAllDisplays\n")

        // Whether a display can be selected from a window is the third leg of the chain.
        var windowDisplayId = false
        try {
            val w = Class.forName("android.view.accessibility.AccessibilityWindowInfo")
            for (m in w.declaredMethods) {
                if (m.name == "getDisplayId") windowDisplayId = true
            }
            sb.append("AccessibilityWindowInfo.getDisplayId=$windowDisplayId\n")
        } catch (t: Throwable) {
            sb.append("AccessibilityWindowInfo missing: $t\n")
        }

        android.util.Log.i("UiAutomationSurface", sb.toString())
        println(sb)

        // Only fail if **no** route to an automation object exists. A renamed hidden symbol is
        // information; the absence of every route would be a design problem.
        assertTrue(
            "neither UiAutomationConnection nor UiAutomationShellWrapper is present — the D7 " +
                    "design has no route to a UiAutomation on this build",
            connection != null || wrapper != null,
        )
        // The two legs the read itself needs, reported individually so a partial build is visible.
        //
        // **Both symbols are API 30+.** Asserting them unconditionally made this test fail on Android 10
        // (`UiAutomation.getWindowsOnAllDisplays is missing`), which is not a defect in this project — it is the
        // platform being older than the feature. Measured on a HUAWEI EML-AL00 (API 29). The virtual-display read
        // genuinely cannot work below 30, so the assertions apply from 30 on and the report above still prints the
        // symbols on every version, which is the part that is informative on an old build.
        val api = android.os.Build.VERSION.SDK_INT
        if (api >= 30) {
            assertTrue(
                "UiAutomation.getWindowsOnAllDisplays is missing; a display-scoped read is impossible " +
                        "even with a connection",
                windowsOnAllDisplays,
            )
        } else {
            println("API $api < 30: getWindowsOnAllDisplays is not expected; display-scoped read unavailable")
        }
        if (api >= 30) {
            assertTrue(
                "AccessibilityWindowInfo.getDisplayId is missing; a window cannot be attributed to a " +
                        "display, so the read could not tell one screen from another",
                windowDisplayId,
            )
        }
    }
    @Test
    fun reportUiAutomationConnectSignature() {
        val sb = StringBuilder()
        try {
            val c = Class.forName("android.app.UiAutomation")
            for (m in c.declaredMethods) {
                if (m.name == "connect" || m.name == "getWindowsOnAllDisplays" ||
                    m.name == "getRootInActiveWindow" || m.name == "getWindows") {
                    val ps = m.parameterTypes.joinToString(", ") { it.name }
                    sb.append("  ${m.name}($ps) -> ${m.returnType.name}\n")
                }
            }
            sb.append("-- constructors --\n")
            for (k in c.declaredConstructors) {
                sb.append("  ctor(${k.parameterTypes.joinToString(", ") { it.name }})\n")
            }
            sb.append("-- UiAutomationConnection --\n")
            val cc = Class.forName("android.app.UiAutomationConnection")
            for (k in cc.declaredConstructors) {
                sb.append("  ctor(${k.parameterTypes.joinToString(", ") { it.name }})\n")
            }
            for (m in cc.declaredMethods) {
                if (m.name != "asBinder") sb.append("  ${m.name}\n")
            }
        } catch (t: Throwable) {
            sb.append("ERR $t\n")
        }
        android.util.Log.i("UiAutomationSurface", sb.toString())
        println(sb)
    }
    fun reportDisplayScopedRootSignature() {
        val sb = StringBuilder()
        try {
            val c = Class.forName("android.accessibilityservice.AccessibilityService")
            for (m in c.declaredMethods) {
                if (m.name == "getRootInActiveWindowInDisplay" || m.name == "getWindowsOnAllDisplays") {
                    val ps = m.parameterTypes.joinToString(", ") { it.name }
                    sb.append("  ${m.name}($ps) -> ${m.returnType.name}\n")
                }
            }
        } catch (t: Throwable) { sb.append("ERR $t\n") }
        android.util.Log.i("UiAutomationSurface", sb.toString())
        println(sb)
    }
}
