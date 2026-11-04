package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * The `inject` / `provides` declarations in the bundled manifests, checked against the code they
 * claim to describe.
 *
 * These are conventions in JSON, so nothing in the compiler catches them drifting. Two mistakes are
 * possible and both are silent at build time:
 *
 *  - `provides` names a service the app's `lib/` does not actually define — the resolver then believes
 *    a consumer's `inject` is satisfiable when it is not, and the failure surfaces as an undefined
 *    global at runtime.
 *  - `inject` names a service nobody provides — harmless individually, but it means the app was
 *    written against something it will not get.
 *
 * The check is deliberately **syntactic**: it looks for a top-level binding of that name in the app's
 * `lib/` JavaScript files. Full inference from JavaScript is not attempted — see `design.md` D6 for why — but a
 * name that no file declares at all is unambiguous evidence of a typo.
 */
@RunWith(AndroidJUnit4::class)
class AppManifestDependencyTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    /** Every app shipped in the APK, read from the extracted tree. */
    private fun installedApps(): List<InstalledApp> {
        // Ensure extraction has happened; otherwise the test would pass vacuously on a fresh install.
        HummerAppLoader.ensureExtracted(context)
        return InstalledApps.all(context)
    }

    /** Top-level `var`/`let`/`const`/`class`/`function` names defined by an app's `lib/`. */
    private fun topLevelBindings(appDir: File): Set<String> {
        val libDir = File(appDir, "lib")
        if (!libDir.isDirectory) return emptySet()
        val names = LinkedHashSet<String>()
        val re = Regex("""^\s*(?:var|let|const|class|function)\s+([A-Za-z_$][\w$]*)""")
        libDir.listFiles { f -> f.isFile && f.name.endsWith(".js") }?.forEach { file ->
            file.readLines().forEach { line ->
                if (line.trimStart().startsWith("//") || line.trimStart().startsWith("*")) return@forEach
                re.find(line)?.groupValues?.get(1)?.let { names.add(it) }
            }
        }
        return names
    }

    @Test
    fun everyProvidedServiceIsActuallyDefined() {
        val problems = ArrayList<String>()
        for (app in installedApps()) {
            val provides = app.manifest?.provides.orEmpty()
            if (provides.isEmpty()) continue
            val appDir = HummerAppLoader.getAppDir(context, app.name)
            val defined = topLevelBindings(appDir)
            for (service in provides) {
                if (service !in defined) {
                    problems.add("${app.name} provides '$service' but no lib/*.js declares it")
                }
            }
        }
        assertTrue(
            "provides must name a global the app actually defines:\n" + problems.joinToString("\n"),
            problems.isEmpty(),
        )
    }

    @Test
    fun everyInjectedServiceIsProvidedBySomeApp() {
        val apps = installedApps()
        // An app implicitly provides a service named after itself, so `dependencies` entries resolve.
        val available = LinkedHashSet<String>()
        for (app in apps) {
            available.add(app.name)
            available.addAll(app.manifest?.provides.orEmpty())
        }
        val problems = ArrayList<String>()
        for (app in apps) {
            for (service in app.manifest?.inject.orEmpty()) {
                if (service !in available) {
                    problems.add("${app.name} injects '$service' but no app provides it")
                }
            }
        }
        assertTrue(
            "inject must name a service some app provides:\n" + problems.joinToString("\n"),
            problems.isEmpty(),
        )
    }

    @Test
    fun everyDeclaredDependencyHasADirectory() {
        val apps = installedApps().associateBy { it.name }
        val problems = ArrayList<String>()
        for (app in apps.values) {
            for (dep in app.manifest?.dependencies.orEmpty()) {
                if (dep !in apps) problems.add("${app.name} depends on '$dep' which is not installed")
            }
        }
        assertTrue(
            "a dependency must name an installed app:\n" + problems.joinToString("\n"),
            problems.isEmpty(),
        )
    }
}
