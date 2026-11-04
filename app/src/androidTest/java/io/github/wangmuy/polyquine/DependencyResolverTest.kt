package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * The dependency resolver: what it reports for a given set of manifests.
 *
 * Everything here runs against **real app directories under filesDir**, built by the test, rather
 * than mocks — the resolver's whole job is to read manifests off disk and turn them into a graph, so
 * a mocked filesystem would exercise none of it.
 *
 * The assertions are about the four diagnostic lists, because those are what the caller acts on and
 * what the previous depth-first walk could not produce at all. `order` matters most: it is the only
 * field loading depends on.
 */
@RunWith(AndroidJUnit4::class)
class DependencyResolverTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private lateinit var appsRoot: File
    private lateinit var touched: MutableList<String>

    @Before
    fun setUp() {
        appsRoot = HummerAppLoader.getAppsDir(context)
        appsRoot.mkdirs()
        touched = ArrayList()
    }

    /** Create an app directory with the given manifest fields. */
    private fun app(
        name: String,
        dependencies: List<String> = emptyList(),
        inject: List<String> = emptyList(),
        provides: List<String> = emptyList(),
        launchable: Boolean = true,
    ) {
        val dir = File(appsRoot, name)
        dir.mkdirs()
        touched.add(name)
        val json = StringBuilder()
        json.append("{\n")
        json.append("  \"schemaVersion\": 1,\n")
        json.append("  \"app\": { \"name\": \"$name\", \"version\": \"1.0.0\" },\n")
        json.append("  \"dependencies\": ${arr(dependencies)},\n")
        json.append("  \"inject\": ${arr(inject)},\n")
        json.append("  \"provides\": ${arr(provides)},\n")
        json.append("  \"library\": ${!launchable}\n")
        json.append("}\n")
        File(dir, HummerAppLoader.MANIFEST).writeText(json.toString(), Charsets.UTF_8)
        // A launchable app needs an entry script; a library-only one must not have to.
        if (launchable) File(dir, "index.js").writeText("// $name\n", Charsets.UTF_8)
    }

    private fun arr(items: List<String>) =
        items.joinToString(", ") { "\"$it\"" }.let { "[$it]" }

    private fun cleanup() {
        // Only remove what this test created, so the device's real apps survive.
        for (name in touched) {
            File(appsRoot, name).deleteRecursively()
        }
    }

    private fun resolve(appName: String): DependencyResolver.ResolveResult? {
        val resolver = DependencyResolver(context)
        return try {
            resolver.resolve(appName)
        } finally {
            cleanup()
        }
    }

    // ------------------------------------------------------------------ 2.1 graph shape

    @Test
    fun orderIsTopological() {
        app("dep-a")
        app("dep-b", dependencies = listOf("dep-a"))
        app("target", dependencies = listOf("dep-b"))

        val r = resolve("target")
        assertNotNull("resolution returned null; is the bundle packaged?", r)
        r!!

        val order = r.order
        assertTrue("dep-a must be in the order: $order", order.contains("dep-a"))
        assertTrue("dep-b must be in the order: $order", order.contains("dep-b"))
        assertTrue("target must be in the order: $order", order.contains("target"))
        assertTrue(
            "dep-a must precede dep-b: $order",
            order.indexOf("dep-a") < order.indexOf("dep-b"),
        )
        assertTrue(
            "dep-b must precede target: $order",
            order.indexOf("dep-b") < order.indexOf("target"),
        )
        assertTrue("a satisfiable graph is clean: $r", r.isClean)
    }

    // ------------------------------------------------------------------ 2.2 closure

    @Test
    fun closureIsTransitiveAndExcludesUnrelatedApps() {
        // An app outside the closure offering a service with the same name as one inside it. If the
        // resolver looked at every installed app, this would surface as a conflict.
        app("outsider", provides = listOf("SharedSvc"))
        app("dep-a", provides = listOf("SharedSvc"))
        app("target", dependencies = listOf("dep-a"), inject = listOf("SharedSvc"))

        val r = resolve("target")
        assertNotNull(r)
        r!!
        assertTrue("no conflict from an app outside the closure: $r", r.conflicts.isEmpty())
        assertFalse("the outsider must not be loaded: ${r.order}", r.order.contains("outsider"))
        assertTrue("the closure is clean: $r", r.isClean)
    }

    @Test
    fun closureFollowsDependenciesTransitively() {
        app("deep")
        app("middle", dependencies = listOf("deep"))
        app("target", dependencies = listOf("middle"))

        val r = resolve("target")
        assertNotNull(r)
        r!!
        assertTrue("deep is reached through middle: ${r.order}", r.order.contains("deep"))
    }

    // ------------------------------------------------------------------ 2.5 inject from outside closure

    @Test
    fun injectResolvingOnlyOutsideClosureIsMissing() {
        // `provider` is installed but NOT reachable from `target`, and only it offers Needed.
        app("provider", provides = listOf("Needed"))
        app("dep-a", inject = listOf("Needed"))
        app("target", dependencies = listOf("dep-a"))

        val r = resolve("target")
        assertNotNull(r)
        r!!
        assertTrue("Needed must be reported missing: $r", r.missing.contains("Needed"))
        assertTrue("dep-a must be pending: $r", r.pending.contains("dep-a"))
        assertFalse(
            "target must not be loadable on top of a pending dependency: ${r.order}",
            r.order.contains("target"),
        )
        assertFalse(
            "the provider must not be pulled in: ${r.order}",
            r.order.contains("provider"),
        )
    }

    // ------------------------------------------------------------------ app level vs service level

    @Test
    fun dependencyOrdersWithoutAnyProvidesEntry() {
        // No `provides` anywhere: the app-level edge alone has to impose the order.
        app("lower")
        app("upper", dependencies = listOf("lower"))

        val r = resolve("upper")
        assertNotNull(r)
        r!!
        assertTrue("lower must come first: ${r.order}", r.order.contains("lower"))
        assertTrue(
            "lower must precede upper: ${r.order}",
            r.order.indexOf("lower") < r.order.indexOf("upper"),
        )
        assertTrue("no diagnostics expected: $r", r.isClean)
    }

    @Test
    fun missingDependencyIsReported() {
        app("target", dependencies = listOf("no-such-app"))

        val r = resolve("target")
        assertNotNull(r)
        r!!
        assertTrue("the absent app is named: $r", r.missing.contains("no-such-app"))
        assertTrue("target cannot be ordered: ${r.order}", r.pending.contains("target"))
    }

    @Test
    fun duplicateProvidesIsAConflict() {
        app("x", provides = listOf("Dup"))
        app("y", provides = listOf("Dup"))
        app("target", dependencies = listOf("x", "y"))

        val r = resolve("target")
        assertNotNull(r)
        r!!
        assertTrue("Dup must be reported as conflicting: $r", r.conflicts.any { it.contains("Dup") })
    }

    @Test
    fun libraryOnlyAppIsPartOfTheGraph() {
        // The home page never shows a library-only app, but it provides services, so excluding it
        // from the graph would report every consumer's inject as missing.
        app("library-only", provides = listOf("Svc"), launchable = false)
        app("target", dependencies = listOf("library-only"), inject = listOf("Svc"))

        val r = resolve("target")
        assertNotNull(r)
        r!!
        assertTrue("library-only app must load: ${r.order}", r.order.contains("library-only"))
        assertTrue("its service satisfies the consumer: $r", r.isClean)
    }

    // ------------------------------------------------------------------ 2.3 bounded / robust

    @Test
    fun unknownAppResolvesToNull() {
        val resolver = DependencyResolver(context)
        assertNull("a nonexistent app must not produce a partial result", resolver.resolve("no-such-app-xyz"))
    }
}
