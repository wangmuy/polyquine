package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Prints the real `rikka.shizuku` API surface for user services.
 *
 * Written after guessing `Shizuku.UserService.require(args, interfaceName)` and getting
 * `NoSuchElementException: Death link does not exist` at runtime — a message that says nothing about
 * which call was wrong. Reflecting the installed classes answers it directly, and this runs inside
 * the app's own class loader so it sees exactly what production sees.
 *
 * The output is the artifact; the assertions only keep the test from being vacuous.
 */
@RunWith(AndroidJUnit4::class)
class ShizukuApiSurfaceTest {

    private fun dump(className: String, sb: StringBuilder) {
        sb.append("== $className ==\n")
        try {
            val c = Class.forName(className)
            for (m in c.declaredMethods.sortedBy { it.name }) {
                val params = m.parameterTypes.joinToString(", ") { it.simpleName }
                sb.append("  ${m.name}($params) -> ${m.returnType.simpleName}\n")
            }
        } catch (t: Throwable) {
            sb.append("  NOT PRESENT: $t\n")
        }
    }

    @Test
    fun printUserServiceSurface() {
        val sb = StringBuilder()

        dump("rikka.shizuku.Shizuku", sb)
        dump("rikka.shizuku.Shizuku\$UserServiceArgs", sb)

        // The two contracts a caller must implement/receive.
        dump("rikka.shizuku.Shizuku\$OnBinderReceivedListener", sb)
        dump("rikka.shizuku.Shizuku\$OnBinderDeadListener", sb)
        dump("rikka.shizuku.Shizuku\$OnRequestPermissionResultListener", sb)

        android.util.Log.i("ShizukuApiSurface", sb.toString())
        // Mirror to stdout so the failure message in `am instrument` output carries it too.
        println(sb)

        // Keep it non-vacuous: the two classes this capability depends on must exist.
        Class.forName("rikka.shizuku.Shizuku")
        Class.forName("rikka.shizuku.Shizuku\$UserServiceArgs")
    }
}
