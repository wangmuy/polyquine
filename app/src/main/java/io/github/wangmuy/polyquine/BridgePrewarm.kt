package io.github.wangmuy.polyquine

import android.content.Context
import android.net.Uri
import android.util.Log
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Ask every app that publishes a bridge to register it, once per process.
 *
 * ## Why this exists
 *
 * Each capability registers a handler on [BridgeRouter] so a CLI in the sandbox can reach it with no Shizuku.
 * That registration lives in the app's own script — the Provider for `apkmodifier` and `dexify` — so it happened
 * **only after something touched that app**. Measured on a device where the launcher had been opened and nothing
 * else:
 *
 *     {"ok":false,"reason":"unknown-app","message":"no handler registered for 'dexify'; registered: accessibility"}
 *
 * A CLI whose entire purpose is "the agent does not have to open an app" was telling the user to open an app.
 *
 * ## Why a `ContentResolver` call, and not a Service
 *
 * A `call` on this app's own `scripted` provider is enough: the platform instantiates the provider, whose
 * `onCreate` loads the script and registers the handler. Measured — one `call` turned
 * `registered: accessibility` into `registered: apkmodifier, dexify`.
 *
 * The alternatives were both worse:
 *
 * - **A `ScriptedService` per app.** `ScriptedService` holds **one** script at a time and the process keeps one
 *   instance, so starting it for two apps registers only the last one. It cost a Kotlin fix even to make the second
 *   start take effect, and a third app would need a third Service component.
 * - **Loading every app's `lib/` into the launcher.** 204 KB of JS plus `shizuku`'s 33 KB and `proot`'s 189 KB in
 *   the dependency chain — on every start of the home page, to publish routes the launcher itself never calls.
 *
 * A provider `call` costs one Binder round trip per app and runs the app's script in its own scope, with its own
 * libraries, exactly as a CLI would have caused it to.
 *
 * ## Why it tolerates failure per app
 *
 * The set of apps is discovered by scanning `files/polyapps/` for a `provider.js`, so an app that is uninstalled,
 * half-extracted, or whose script throws must not stop the others. Each failure is logged once and skipped: this
 * runs while the app is starting, and a bridge that cannot be published is not a reason to fail the launch.
 *
 * ## Why it is idempotent and cheap
 *
 * Guarded by an [AtomicBoolean], and the router keeps one handler per app, so a second registration replaces the
 * first. Called from [App.onCreate] and again from the launcher's resume — whichever happens first wins.
 */
object BridgePrewarm {

    private const val TAG = "BridgePrewarm"

    private val done = AtomicBoolean(false)

    /** Front of the pause before the first attempt: providers are cheap to call, but the app is still starting. */
    private const val INITIAL_DELAY_MS = 1200L

    /** How many apps to try in one pass. A limit keeps a broken tree from turning startup into a long loop. */
    private const val MAX_APPS = 24

    /**
     * Register every app's bridge, off the main thread.
     *
     * Deliberately asynchronous: each registration loads a script, and doing that on the startup thread would add
     * that cost to the first frame. The delay exists because `HummerAppLoader.ensureExtracted` may still be
     * unpacking on a first run — calling a provider whose `provider.js` is not on disk yet would register nothing
     * and the failure would look like a missing capability.
     */
    fun prewarmAsync(context: Context) {
        if (!done.compareAndSet(false, true)) return
        val app = context.applicationContext
        val thread = Thread({
            try {
                Thread.sleep(INITIAL_DELAY_MS)
                prewarm(app)
            } catch (e: Throwable) {
                Log.w(TAG, "prewarm failed: $e")
            }
        }, "bridge-prewarm")
        thread.isDaemon = true
        thread.start()
    }

    /**
     * One synchronous pass. Exposed for tests and for a caller that wants to await the result.
     *
     * Returns how many apps answered. "Answered" is not "registered": the provider returns whatever its script's
     * `call` produced, and a script that registered nothing still returns a reply. The count is for logging.
     */
    fun prewarm(context: Context): Int {
        val apps = discoverApps(context)
        if (apps.isEmpty()) {
            Log.i(TAG, "no app publishes a provider; nothing to prewarm")
            return 0
        }
        var answered = 0
        val failed = ArrayList<String>()
        for (name in apps) {
            try {
                val uri = Uri.parse("content://${context.packageName}.scripted/$name/call")
                val extras = android.os.Bundle()
                extras.putString(ScriptedProvider.EXTRA_APP, name)
                // `status` is the method both `apkmodifier` and `dexify` answer without side effects, and any
                // answer — including "unknown method" — proves the provider loaded and ran its script.
                val reply = context.contentResolver.call(uri, "status", null, extras)
                if (reply != null) answered++ else failed.add("$name(null)")
            } catch (e: Throwable) {
                failed.add("$name(${e.javaClass.simpleName})")
            }
        }
        Log.i(
            TAG,
            "prewarm: answered=$answered/${apps.size}" +
                if (failed.isEmpty()) "" else " failed=${failed.joinToString(",")}",
        )
        return answered
    }

    /**
     * Apps that ship a `provider.js`.
     *
     * Scanned rather than listed: a hardcoded list is a second source of truth for "which apps have a provider",
     * which is exactly the drift this project keeps having to fix. The file is the declaration.
     */
    private fun discoverApps(context: Context): List<String> {
        val root = File(context.filesDir, "polyapps")
        if (!root.isDirectory) return emptyList()
        val out = ArrayList<String>()
        val dirs = root.listFiles() ?: return emptyList()
        for (dir in dirs) {
            if (out.size >= MAX_APPS) break
            if (!dir.isDirectory) continue
            if (!File(dir, "provider.js").isFile) continue
            out.add(dir.name)
        }
        out.sort()
        return out
    }

    /** For tests: allow another [prewarmAsync] in the same process. */
    fun resetForTest() {
        done.set(false)
    }
}
