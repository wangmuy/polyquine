package io.github.wangmuy.polyquine

import android.content.Context
import android.util.Log
import com.didi.hummer.core.engine.napi.NAPIContext
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Computes an app's dependency graph on the device's QuickJS and reduces it to a load order.
 *
 * The graph is expressed as a **cordis plugin graph**: each app in the launched app's dependency
 * closure becomes one plugin, contributing its `provides` and `inject`. Cordis defers a plugin whose
 * `inject` is unsatisfied rather than failing, so the set of deferred plugins is a machine-readable
 * answer to "what is missing" — the diagnostic the previous depth-first walk could not produce.
 *
 * ## Why this runs on QuickJS and not Rhino
 *
 * Every cordis `Context` **is** a `Proxy`, and `Proxy` is a language feature no transpiler can
 * remove. Rhino stops at ES6, so it cannot host cordis at all. QuickJS implements ES2020 and is
 * already inside this APK — Hummer ships `libqjs.so` — so no new native dependency is introduced.
 *
 * ## Why resolution spans several evaluates
 *
 * Two properties of this binding, both measured rather than assumed:
 *
 *  - There is no `setTimeout` / `setImmediate`, and `JSEngine` exposes no event loop to drive one.
 *  - `Fiber._refresh()` is `async` internally, so one call only *schedules* the resolve.
 *
 * Cordis nevertheless waits only on microtasks, and each `evaluateJavaScript` drains the microtask
 * queue on exit. Resolution is therefore one setup, a bounded number of pumps, and one read.
 *
 * ## Failure is never fatal
 *
 * [resolve] returns null on any problem — no engine, evaluation error, unparsable output, timeout.
 * Callers fall back to the previous derivation, because a resolver that cannot work must not be able
 * to make an app unlaunchable.
 */
class DependencyResolver(private val context: Context) {

    companion object {
        private const val TAG = "DependencyResolver"

        /** Asset path of the bundled cordis build. */
        const val BUNDLE_ASSET = "cordis/cordis.bundle.js"

        /**
         * Padding on each different evaluate in one resolution.
         *
         * A fixed bound, not a poll-until-deadline: a constant cannot hang. Measured on device, a
         * six-app graph settles in two or three passes, so the ceiling is generous while the early
         * exit keeps the common case cheap.
         */
        private const val MAX_PUMP_PASSES = 8

        /** Per-evaluate bound. A script that hangs fails the test instead of freezing the runner. */
        private const val EVAL_TIMEOUT_SECONDS = 20L

        /** Private JS global holding the graph between evaluates. */
        private const val STATE = "__polyquineDeps"
    }

    /**
     * What resolution produced.
     *
     * [order] is the only field loading depends on: apps whose dependencies are satisfiable, each
     * after everything it needs. The rest are diagnostics.
     */
    data class ResolveResult(
        /** Apps to load, dependencies first. / 要加载的 app，依赖在前。 */
        val order: List<String>,
        /** Apps whose `inject` was unsatisfied. / `inject` 未满足的 app。 */
        val pending: List<String>,
        /** Service names nobody provides, or app names with no directory. / 无人可满足的名字。 */
        val missing: List<String>,
        /** Cycles and duplicate provisions. / 环与重复提供。 */
        val conflicts: List<String>,
    ) {
        val isClean: Boolean get() = pending.isEmpty() && missing.isEmpty() && conflicts.isEmpty()
    }

    /**
     * Resolve the graph for [appName], or null when resolution is unavailable for any reason.
     *
     * Never throws: every failure path returns null so the caller can fall back. The reason is
     * logged, because a silently degraded resolver would hide the very class of bug this exists to
     * expose.
     */
    fun resolve(appName: String): ResolveResult? {
        val closure = closureOf(appName) ?: return null
        if (closure.apps.isEmpty()) {
            Log.w(TAG, "resolve('$appName'): empty dependency closure")
            return null
        }

        val bundle = try {
            context.assets.open(BUNDLE_ASSET).use { it.readBytes().toString(Charsets.UTF_8) }
        } catch (e: Exception) {
            Log.w(TAG, "resolve('$appName'): cannot read $BUNDLE_ASSET", e)
            return null
        }

        val startedAt = android.os.SystemClock.elapsedRealtime()
        var engine: NAPIContext? = null
        try {
            engine = NAPIContext.create()

            val setup = eval(engine, setupScript(bundle, closure)) ?: return null
            if (setup != "SETUP_OK") {
                Log.w(TAG, "resolve('$appName'): setup returned '$setup'")
                return null
            }

            // Each evaluate drains the microtask queue, letting the async resolve chain advance.
            // Stop early once every app has a definite state, so the usual case is 2-3 passes.
            var settled = false
            for (pass in 1..MAX_PUMP_PASSES) {
                if (eval(engine, pumpScript()) == null) return null
                if (eval(engine, settledScript()) == "SETTLED") {
                    settled = true
                    Log.i(TAG, "resolve('$appName'): settled after $pass pump(s)")
                    break
                }
            }
            if (!settled) {
                // Not fatal: read what we have and let the caller see a partial pending set. This
                // is a diagnostic about the graph, not about whether the app can launch.
                Log.w(TAG, "resolve('$appName'): still moving after $MAX_PUMP_PASSES pumps")
            }

            val raw = eval(engine, readScript()) ?: return null
            val result = parse(raw)
            val elapsed = android.os.SystemClock.elapsedRealtime() - startedAt
            Log.i(TAG, "resolve('$appName') took ${elapsed}ms for ${closure.apps.size} app(s)")
            return result
        } catch (e: Exception) {
            Log.w(TAG, "resolve('$appName') failed", e)
            return null
        } finally {
            try {
                engine?.release()
            } catch (e: Exception) {
                Log.w(TAG, "releasing the resolver engine failed", e)
            }
        }
    }

    /** The launched app plus everything reachable from it through `dependencies`. */
    data class Closure(val target: String, val apps: List<InstalledApp>)

    /**
     * Walk `dependencies` transitively from [appName].
     *
     * Returns null when the target app itself is absent. A dependency naming a directory that does
     * not exist is **kept as a name** rather than dropped: the resolver reports it as missing, which
     * is the whole point — the previous walk returned an empty list and said nothing.
     *
     * Apps outside this closure must not take part, so that two apps offering the same service name
     * cannot collide during a launch that reaches neither of them.
     */
    fun closureOf(appName: String): Closure? {
        val installed = InstalledApps.all(context).associateBy { it.name }
        if (installed[appName] == null) {
            Log.w(TAG, "closureOf('$appName'): app directory not found")
            return null
        }
        val seen = LinkedHashSet<String>()
        val apps = ArrayList<InstalledApp>()
        val queue = ArrayDeque<String>()
        queue.addLast(appName)
        while (queue.isNotEmpty()) {
            val name = queue.removeFirst()
            if (!seen.add(name)) continue
            val app = installed[name] ?: continue
            apps.add(app)
            for (dep in app.manifest?.dependencies.orEmpty()) {
                if (dep !in seen) queue.addLast(dep)
            }
        }
        return Closure(appName, apps)
    }

    // ---------------------------------------------------------------- script generation

    /**
     * Build the graph and kick every fiber once.
     *
     * `dependencies` is translated to `inject` on a synthetic service named after the app, because
     * cordis does not know that field: measured, a plugin declaring `dependencies: ['x']` runs
     * immediately and `fiber.inject` stays empty. Every app therefore also provides a service named
     * after itself, which is what makes an app-level edge impose order without a `provides` entry.
     */
    private fun setupScript(bundle: String, closure: Closure): String {
        val apps = closure.apps.joinToString(",\n") { app ->
            val m = app.manifest
            """
            { name: ${js(app.name)},
              inject: ${jsArray((m?.inject.orEmpty()) + (m?.dependencies.orEmpty()))},
              provides: ${jsArray((m?.provides.orEmpty()) + app.name)} }
            """.trimIndent()
        }
        return """
            (function () {
              try { $bundle } catch (e) { return 'BUNDLE_FAILED: ' + e; }
              var C = typeof __cordis !== 'undefined' ? __cordis : null;
              if (!C) return 'NO_CORDIS';
              var defs = [
            $apps
              ];
              var root = new C.Context();
              var fibers = [];
              // Activation order, appended from inside `apply`.
              //
              // This is the load order, and it is *not* derivable from the `fibers` array: that
              // holds declaration order. Measured — declaring [target, mid, dep] activated as
              // [dep, target, mid], because a fiber only applies once its inject is satisfied.
              var activated = [];
              for (var i = 0; i < defs.length; i++) {
                (function (d) {
                  fibers.push(root.plugin({
                    name: d.name,
                    inject: d.inject,
                    apply: function (ctx) {
                      activated.push(d.name);
                      for (var j = 0; j < d.provides.length; j++) {
                        ctx.provide(d.provides[j]);
                        ctx[d.provides[j]] = {};
                      }
                    }
                  }));
                })(defs[i]);
              }
              globalThis.$STATE = { root: root, fibers: fibers, defs: defs, activated: activated };
              for (var q = 0; q < fibers.length; q++) {
                try { fibers[q]._refresh(); } catch (e) {}
              }
              return 'SETUP_OK';
            })()
        """.trimIndent()
    }

    /** Re-kick every fiber; one evaluate's worth of progress. */
    private fun pumpScript(): String = """
        (function () {
          var s = globalThis.$STATE;
          if (!s) return 'NO_STATE';
          for (var pass = 0; pass < 4; pass++) {
            for (var q = 0; q < s.fibers.length; q++) {
              try { s.fibers[q]._refresh(); } catch (e) {}
            }
          }
          return 'PUMPED';
        })()
    """.trimIndent()

    /** `SETTLED` once no fiber is in a transient state, so pumping can stop early. */
    private fun settledScript(): String = """
        (function () {
          var s = globalThis.$STATE;
          if (!s) return 'NO_STATE';
          for (var i = 0; i < s.fibers.length; i++) {
            var st = Reflect.get(s.fibers[i], 'state');
            // 0 = PENDING, 1 = LOADING: still moving.
            if (st === 0 || st === 1) return 'MOVING';
          }
          return 'SETTLED';
        })()
    """.trimIndent()

    /** Read the settled graph out as JSON. */
    private fun readScript(): String = """
        (function () {
          var s = globalThis.$STATE;
          if (!s) return '{"error":"no state"}';
          var STATE = ['PENDING','LOADING','ACTIVE','FAILED','DISPOSED'];
          // `order` is the order `apply` actually ran in — that is the load order. Reading the
          // ACTIVE set and preserving array order would return declaration order instead.
          var order = s.activated.slice();
          var pending = [], missing = [], conflicts = [];
          var providers = {};
          for (var i = 0; i < s.defs.length; i++) {
            var d = s.defs[i];
            for (var p = 0; p < d.provides.length; p++) {
              var svc = d.provides[p];
              if (providers[svc] !== undefined) {
                conflicts.push(svc + ': ' + providers[svc] + ' & ' + d.name);
              } else {
                providers[svc] = d.name;
              }
            }
          }
          for (var j = 0; j < s.fibers.length; j++) {
            var f = s.fibers[j];
            var name = Reflect.get(f, 'name');
            var st = STATE[Reflect.get(f, 'state')] || 'UNKNOWN';
            var inj = Reflect.get(f, 'inject');
            var needs = inj ? Object.keys(inj) : [];
            if (st !== 'ACTIVE') {
              pending.push(name);
              for (var k = 0; k < needs.length; k++) {
                if (providers[needs[k]] === undefined && missing.indexOf(needs[k]) < 0) {
                  missing.push(needs[k]);
                }
              }
            }
          }
          return JSON.stringify({ order: order, pending: pending, missing: missing,
                                  conflicts: conflicts });
        })()
    """.trimIndent()

    // ---------------------------------------------------------------- plumbing

    /**
     * Evaluate [script], or null on error/timeout.
     *
     * `NAPIContext.evaluateJavaScript` is annotated `@MainThread`, and resolution runs on a worker
     * thread (it happens before any script is evaluated), so the call is posted to the main thread
     * and awaited with a bound. The bound is what keeps a script bug a visible failure rather than a
     * frozen caller.
     */
    private fun eval(engine: NAPIContext, script: String): String? {
        var out: Any? = null
        var error: Throwable? = null
        val latch = CountDownLatch(1)
        val onMain = Runnable {
            try {
                // Empty scriptId on purpose: a non-empty one makes NAPIContext cache the
                // compiled bytecode *by id*, so every later call would re-run the first script
                // (measured: eight pumps all returned SETUP_OK). Each of these scripts is
                // different, and they only run a handful of times per launch, so the cache buys
                // nothing but this bug.
                out = engine.evaluateJavaScript(script, "")
            } catch (e: Throwable) {
                error = e
            } finally {
                latch.countDown()
            }
        }
        val posted = MainThread.post(onMain)
        if (!posted) {
            // Already on the main thread (or no Looper to post to): run inline rather than deadlock
            // waiting for a post that will never happen.
            onMain.run()
        }
        if (!latch.await(EVAL_TIMEOUT_SECONDS, TimeUnit.SECONDS)) {
            Log.w(TAG, "evaluate timed out after ${EVAL_TIMEOUT_SECONDS}s")
            return null
        }
        if (error != null) {
            Log.w(TAG, "evaluate failed", error)
            return null
        }
        val text = out?.toString()
        Log.i(TAG, "eval -> ${text?.take(80)}")
        return text
    }

    private fun parse(raw: String?): ResolveResult? {
        if (raw == null) return null
        return try {
            val json = JSONObject(raw)
            if (json.has("error")) {
                Log.w(TAG, "resolver reported: ${json.optString("error")}")
                return null
            }
            ResolveResult(
                order = json.stringList("order"),
                pending = json.stringList("pending"),
                missing = json.stringList("missing"),
                conflicts = json.stringList("conflicts"),
            )
        } catch (e: Exception) {
            Log.w(TAG, "cannot parse resolver output: $raw", e)
            null
        }
    }

    private fun JSONObject.stringList(key: String): List<String> {
        val arr = optJSONArray(key) ?: return emptyList()
        val out = ArrayList<String>(arr.length())
        for (i in 0 until arr.length()) {
            arr.optString(i).takeIf { it.isNotEmpty() }?.let { out.add(it) }
        }
        return out
    }

    private fun js(s: String): String = "'" + s.replace("\\", "\\\\").replace("'", "\\'") + "'"

    private fun jsArray(items: List<String>): String =
        items.joinToString(", ", "[", "]") { js(it) }
}

/**
 * Posts work to the main thread when there is one.
 *
 * `NAPIContext.evaluateJavaScript` is `@MainThread`. Resolution runs on a worker thread in
 * production, so a hop is required; but `NDK`-driven tests may already be on the main thread, where
 * posting and then waiting for the latch would deadlock. [post] therefore reports whether the work
 * was actually queued, letting the caller run it inline otherwise.
 */
private object MainThread {
    fun post(block: Runnable): Boolean {
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) return false
        val handler = android.os.Handler(android.os.Looper.getMainLooper())
        return handler.post(block)
    }
}
