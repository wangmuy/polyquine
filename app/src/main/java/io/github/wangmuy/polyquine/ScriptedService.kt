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
    }

    private val executor = ScriptExecutor(applicationContext)

    /** Set once [onCreate] has a usable script; guards the callbacks that follow. */
    private var loaded = false

    override fun onCreate() {
        super.onCreate()
        // No intent here: the system creates a Service bare and only delivers one to
        // onStartCommand. So a service that is *only* started by action still needs the manifest
        // meta-data as its default, which is exactly what ComponentScript.resolve falls back to.
        val name = ComponentScript.resolve(this, TAG, null)
        if (name.isNullOrEmpty()) {
            Log.e(TAG, "no script named by $ComponentScript.EXTRA_SCRIPT or " +
                    "manifest meta-data (${ComponentScript.META_SCRIPT})")
            stopSelf()
            return
        }
        try {
            executor.load(name)
            executor.put("service", this)
            executor.put("HostRefs", HostRefs)
            loaded = true
            executor.call("onCreate", this)
        } catch (e: Exception) {
            Log.e(TAG, "failed to load script $name", e)
            stopSelf()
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
        if (requested == currentScript) return
        try {
            executor.close()
            executor.load(requested)
            executor.put("service", this)
            executor.put("HostRefs", HostRefs)
            currentScript = requested
            loaded = true
            executor.call("onCreate", this)
        } catch (e: Exception) {
            Log.e(TAG, "failed to switch to script $requested", e)
            loaded = false
        }
    }

    private var currentScript: String? = null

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
