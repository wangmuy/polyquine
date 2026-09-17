package io.github.wangmuy.dshhumerlauncher

import android.app.Service
import android.content.Intent
import android.os.IBinder
import android.util.Log

/**
 * A proxy [Service] whose behavior is defined by a Rhino script under
 * `assets/dsh/<name>.js`. The script named by the `extra_script` intent extra
 * implements these callbacks (all optional):
 *
 * ```
 * function onCreate(service) { ... }
 * function onStartCommand(service, intent, flags, startId) { return Service.START_STICKY; }
 * function onBind(service, intent) { return null; }   // IBinder; usually null
 * function onDestroy(service) { ... }
 * ```
 *
 * The returned value of `onStartCommand` becomes the sticky/restart constant
 * (defaults to [START_STICKY]); `onBind`'s value is returned as the [IBinder]
 * (defaults to null, i.e. a started — not bound — service).
 */
class ScriptedService : Service() {

    companion object {
        private const val TAG = "ScriptedService"
        /** Manifest meta-data key naming the script under `assets/dsh/` (without `.js`). */
        const val META_SCRIPT = "io.github.wangmuy.dshhumerlauncher.SCRIPT"
    }

    private val executor = ScriptExecutor(applicationContext)

    override fun onCreate() {
        super.onCreate()
        val name = readScriptName()
        if (name.isNullOrEmpty()) {
            Log.e(TAG, "no script name in manifest meta-data ($META_SCRIPT)")
            stopSelf()
            return
        }
        try {
            executor.load(name)
            executor.put("service", this)
            executor.call("onCreate", this)
        } catch (e: Exception) {
            Log.e(TAG, "failed to load script $name", e)
            stopSelf()
        }
    }

    private fun readScriptName(): String? = try {
        packageManager.getApplicationInfo(packageName, android.content.pm.PackageManager.GET_META_DATA)
            .metaData?.getString(META_SCRIPT)
    } catch (e: Exception) {
        Log.w(TAG, "readScriptName failed: ${e.message}")
        null
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val result = executor.callReturns("onStartCommand", this, intent, flags, startId)
        return (result as? Number)?.toInt() ?: START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? {
        val result = executor.callReturns("onBind", this, intent)
        return result as? IBinder
    }

    override fun onDestroy() {
        executor.call("onDestroy", this)
        executor.close()
        super.onDestroy()
    }
}
