package io.github.wangmuy.polyquine

import android.app.Service
import android.content.Intent
import android.content.res.Configuration
import android.os.IBinder
import android.util.Log

/**
 * A proxy [Service] whose behavior is defined by a Rhino script.
 *
 * The script is chosen by [ComponentScript], so a caller can name a different script per
 * `startService` call (intent extra or action) while this app declares one `<service>`. A service
 * declared with an `intent-filter` is therefore reachable from other apps without adding a manifest
 * entry per script.
 *
 * Callbacks (all optional; each receives the service as its first argument):
 *
 * ```
 * function onCreate(service) { ... }
 * function onStartCommand(service, intent, flags, startId) { return Service.START_STICKY; }
 * function onBind(service, intent) { return null; }        // IBinder, or null for a started service
 * function onUnbind(service, intent) { return false; }     // true = ask for onRebind
 * function onRebind(service, intent) { ... }
 * function onTaskRemoved(service, rootIntent) { ... }
 * function onDestroy(service) { ... }
 * function onLowMemory(service) { ... }
 * function onTrimMemory(service, level) { ... }
 * function onConfigurationChanged(service, newConfig) { ... }
 * ```
 *
 * Defaults are the platform's: `onStartCommand` returns [START_STICKY], `onBind` returns null,
 * `onUnbind` returns false, and the notification callbacks do nothing.
 *
 * ## Rebinding
 *
 * [onUnbind]'s return value is honoured, because a `false` here permanently disables [onRebind] for
 * that client. A script that wants to learn about reconnection has to return `true`, and the proxy
 * must not swallow that — which is why the value is passed through rather than defaulted.
 */
class ScriptedService : Service() {

    companion object {
        private const val TAG = "ScriptedService"

        /** Superseded by [ComponentScript.META_SCRIPT]; kept so existing manifests still compile. */
        @Deprecated("Use ComponentScript.META_SCRIPT")
        const val META_SCRIPT = ComponentScript.META_SCRIPT

        /** Which extracted app owns the script, so its `lib/` and `dependencies` are evaluated. */
        const val EXTRA_APP_NAME = "extra_app_name"

        /** Pin the script lookup to one directory inside the app; `""` means the app root. */
        const val EXTRA_SCRIPT_DIR = "extra_script_dir"
    }

    /**
     * Constructed in [onCreate], not at field-init time.
     *
     * A field initializer runs while the Service is being constructed, before `attachBaseContext`,
     * so `applicationContext` is still null there. That is a guaranteed NPE the first time the
     * service is ever started — it simply never happened before because nothing started it.
     */
    private lateinit var executor: ScriptExecutor

    /** Set once [onCreate] has a usable script; guards the callbacks that follow. */
    private var loaded = false


    /**
     * Load only what the manifest can name — **never** `stopSelf` for a missing name.
     *
     * The system creates a Service with **no Intent**; the Intent arrives at `onStartCommand`. So a
     * service started with `--es extra_script service` has no script name here, and stopping in that
     * state kills the Service before its own start command is delivered.
     *
     * Measured, with the old `stopSelf()` on the null name:
     *
     * ```
     * 18:27:36.767 setServiceForeground id=30308   <- startForeground succeeded
     * 18:27:36.775 preview stopped                 <- 8 ms later, already being torn down
     * 18:27:36.776 service destroyed
     * 18:27:36.940 created display 191             <- the background work outlived the Service
     * ```
     *
     * The Service reported success and every side effect after it (a virtual display, a launched app)
     * was orphaned — which is why the preview window vanished while the logs looked healthy.
     *
     * When the manifest names a script, load it here so `onCreate` still works for that shape. When it
     * does not, wait: `onStartCommand` calls [switchScriptIfRequested], which loads the script the
     * caller named. A Service with no script by the end of that call reports `START_NOT_STICKY`.
     */
    override fun onCreate() {
        super.onCreate()
        executor = ScriptExecutor(applicationContext)
        executor.put("service", this)
        executor.put("HostRefs", HostRefs)
        val name = ComponentScript.resolve(this, TAG, null)
        if (name.isNullOrEmpty()) {
            Log.i(TAG, "no script in the manifest; waiting for extra_script in onStartCommand")
            return
        }
        try {
            loadScript(name, null, null)
            loaded = true
            executor.call("onCreate", this)
        } catch (e: Exception) {
            Log.e(TAG, "failed to load script $name", e)
        }
    }

    /**
     * Load [name], preferring the owning app's directory over `assets/dsh/`.
     *
     * The difference matters, and it is not a detail: only the app-directory path evaluates the
     * app's `lib/` and its `dependencies`. Loading from assets silently loses them, and the symptom
     * is a `ReferenceError` for a global that plainly exists on disk — the same trap
     * [ScriptedActivity] documents. A service that runs an app's own script therefore has to say
     * which app it belongs to.
     *
     * [appName] comes from `extra_app_name`; without it the lookup falls back to searching every
     * extracted app, which is what a caller that does not know the owner gets.
     */
    private fun loadScript(name: String, appName: String?, intent: Intent?) {
        val explicitDir = intent?.getStringExtra(EXTRA_SCRIPT_DIR)
        val located = HummerAppLoader.locateScript(applicationContext, appName, explicitDir, name)
        if (located != null) {
            val (owner, file) = located
            Log.i(TAG, "loading $name from app '$owner' (libs and dependencies ARE evaluated)")
            executor.loadAppScript(applicationContext, owner, file, file.absolutePath)
        } else {
            Log.w(TAG, "script $name not found in any app; falling back to assets " +
                    "(app dependencies are NOT loaded)")
            executor.load(name)
        }
    }


    /**
     * Switch scripts when an intent names a different one.
     *
     * A single `<service>` can therefore serve several scripts over its lifetime. This is what makes
     * action-based dispatch useful for a *started* service: the first `startService` picks the
     * script, and a later call with a different action rebinds the proxy to that script instead of
     * silently running the first one's code.
     *
     * Reloading is skipped when the name is unchanged, because tearing down a scope mid-lifecycle
     * would drop state the script expects to keep.
     */
    private fun switchScriptIfRequested(intent: Intent?) {
        val requested = ComponentScript.fromIntent(intent) ?: return
        val appName = intent?.getStringExtra(EXTRA_APP_NAME)
        // **`loaded` is per (script, app), not per script.**
        //
        // Two apps can each have a script called `bridge`, and they are not the same script: each must be loaded
        // with its own app's `lib/` in scope. Comparing only the script name made the second start a no-op —
        // measured, registering two apps this way produced `apkmodifier-bridge: registered: true` twice and no
        // `dexify` registration at all, because the second request looked like a repeat of the first.
        if (requested == currentScript && appName == currentAppName && loaded) return
        // The owning app decides whether `lib/` and `dependencies` are evaluated, so it has to come
        // from the Intent that named the script — see [loadScript].
        try {
            executor.close()
            loadScript(requested, appName, intent)
            executor.put("service", this)
            executor.put("HostRefs", HostRefs)
            currentScript = requested
            currentAppName = appName
            loaded = true
            executor.call("onCreate", this)
        } catch (e: Exception) {
            Log.e(TAG, "failed to switch to script $requested", e)
            loaded = false
        }
    }

    private var currentScript: String? = null

    /** The app whose libraries were evaluated with [currentScript]; see the note in `switchScriptIfRequested`. */
    private var currentAppName: String? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        switchScriptIfRequested(intent)
        if (!loaded) return START_NOT_STICKY
        val result = executor.callReturns("onStartCommand", this, intent, flags, startId)
        return (result as? Number)?.toInt() ?: START_STICKY
    }

    /**
     * Return the script's binder, or null for a started-not-bound service.
     *
     * A script builds one with `new JavaAdapter(Packages.android.os.Binder, {...})` — no AIDL and no
     * pre-declared interface, since `onTransact` can be implemented in JS. See
     * `docs/SCRIPTED_COMPONENTS.md`.
     */
    override fun onBind(intent: Intent?): IBinder? {
        if (!loaded) return null
        // Unwrapped: a JavaAdapter instance arrives doubly wrapped, so a plain cast to IBinder
        // would always be null and the service silently un-bindable.
        return executor.callReturnsUnwrapped("onBind", this, intent) as? IBinder
    }

    override fun onUnbind(intent: Intent?): Boolean {
        if (!loaded) return super.onUnbind(intent)
        val result = executor.callReturns("onUnbind", this, intent)
        // Default false matches the platform: no onRebind unless the script asks for it.
        return (result as? Boolean) ?: super.onUnbind(intent)
    }

    override fun onRebind(intent: Intent?) {
        super.onRebind(intent)
        if (loaded) executor.call("onRebind", this, intent)
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        if (loaded) executor.call("onTaskRemoved", this, rootIntent)
        super.onTaskRemoved(rootIntent)
    }

    override fun onLowMemory() {
        if (loaded) executor.call("onLowMemory", this)
        super.onLowMemory()
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (loaded) executor.call("onTrimMemory", this, level)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (loaded) executor.call("onConfigurationChanged", this, newConfig)
    }

    override fun onDestroy() {
        if (loaded) executor.call("onDestroy", this)
        executor.close()
        super.onDestroy()
    }
}
