package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.didi.hummer.core.engine.napi.NAPIContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The two properties the cordis bundle depends on, checked on the device's own engine.
 *
 * These started life as a throwaway feasibility spike. They are kept because they are the only
 * things that would catch a **regression in the platform**, and no other test can: the resolver has
 * its own tests, but those assume the engine can run cordis at all. If QuickJS loses `Proxy`, or the
 * bundle stops evaluating, every resolver test fails with an unrelated-looking error — this pins the
 * cause directly.
 *
 * Why it matters concretely:
 *
 *  - **ES2020 is non-negotiable.** Every cordis `Context` *is* a `Proxy`. Rhino stops at ES6, which
 *    is the entire reason resolution happens on QuickJS. If a future build pointed the resolver at a
 *    down-levelled bundle, it would fail at `new Proxy` — not at a line anyone would connect to the
 *    cause.
 *  - **The bundle must evaluate.** A re-generated bundle with an `import` statement, or with `import
 *    .meta`, would fail here rather than midway through a dependency graph.
 */
@RunWith(AndroidJUnit4::class)
class CordisRuntimeTest {

    private fun evalOnMain(engine: NAPIContext, script: String): String? {
        var out: Any? = null
        var error: Throwable? = null
        val latch = CountDownLatch(1)
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            try {
                // Empty scriptId: a non-empty one makes NAPIContext reuse cached bytecode by id,
                // which would silently re-run the first script instead of this one.
                out = engine.evaluateJavaScript(script, "")
            } catch (e: Throwable) {
                error = e
            } finally {
                latch.countDown()
            }
        }
        if (!latch.await(30, TimeUnit.SECONDS)) return null
        error?.let { throw AssertionError("evaluate failed: ${it.message}", it) }
        return out?.toString()
    }

    private fun newEngine(): NAPIContext {
        val engine = NAPIContext.create()
        assertTrue("NAPIContext.create() returned null", engine != null)
        return engine
    }

    /**
     * ES2020 features cordis needs, exercised in one shot.
     *
     * `Proxy` with a working `get` trap is the load-bearing one; the rest are what the bundle's own
     * source uses and would break on an older engine.
     */
    @Test
    fun engineSupportsEs2020FeaturesCordisNeeds() {
        val script = """
            (function () {
              var out = [];
              var o = { a: { b: 7 } };
              out.push('optional=' + (o?.a?.b));
              out.push('nullish=' + (null ?? 'fallback'));
              var z = null; z ??= 'assigned';
              out.push('logicAssign=' + z);
              var trapHit = 0;
              var p = new Proxy({}, { get: function (t, k) { trapHit++; return 'trapped:' + k; } });
              out.push('proxy=' + p.foo + ',trap=' + trapHit);
              out.push('reflect=' + (Reflect.get({ x: 1 }, 'x')));
              var s = Symbol('k'); var holder = {}; holder[s] = 'sym';
              out.push('symbol=' + (holder[s]));
              return out.join(';');
            })()
        """.trimIndent()
        val text = evalOnMain(newEngine(), script) ?: ""
        println("engine ES2020 -> $text")

        assertTrue("optional chaining failed: $text", text.contains("optional=7"))
        assertTrue("nullish coalescing failed: $text", text.contains("nullish=fallback"))
        assertTrue("logical assignment failed: $text", text.contains("logicAssign=assigned"))
        assertTrue(
            "Proxy get trap failed — cordis cannot run without it: $text",
            text.contains("proxy=trapped:foo"),
        )
        assertTrue("Reflect.get failed: $text", text.contains("reflect=1"))
        assertTrue("Symbol as a property key failed: $text", text.contains("symbol=sym"))
    }

    /**
     * The bundled resolver script evaluates and exposes cordis's constructors.
     *
     * Deliberately does not run a graph — that is `DependencyResolverTest`'s job. This only asks
     * whether the bundle is loadable at all, so a bad regeneration fails here with a message that
     * names the bundle rather than somewhere inside a graph assertion.
     */
    @Test
    fun bundledCordisEvaluates() {
        // targetContext, not the instrumentation's own context: the bundle ships in the app APK,
        // and the test APK has no assets of its own.
        val bundle = InstrumentationRegistry.getInstrumentation().targetContext
            .assets.open(DependencyResolver.BUNDLE_ASSET)
            .use { it.readBytes().toString(Charsets.UTF_8) }
        assertTrue("bundle is suspiciously small: ${bundle.length} bytes", bundle.length > 10_000)

        val script = """
            (function () {
              try { $bundle } catch (e) { return 'BUNDLE_FAILED: ' + e; }
              var C = typeof __cordis !== 'undefined' ? __cordis : null;
              if (!C) return 'NO_CORDIS_GLOBAL';
              return 'Context=' + (typeof C.Context) + ';Service=' + (typeof C.Service)
                   + ';Fiber=' + (typeof C.Fiber);
            })()
        """.trimIndent()
        val text = evalOnMain(newEngine(), script) ?: ""
        println("bundled cordis -> $text")
        assertEquals(
            "the bundle must expose cordis's constructors; regenerate it with " +
                "hummerapp-src/cordis/build-cordis-bundle.ps1 if this fails",
            "Context=function;Service=function;Fiber=function",
            text,
        )
    }
}
