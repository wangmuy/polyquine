package io.github.wangmuy.dshhumerlauncher

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * A proxy [BroadcastReceiver] whose behavior is defined by a Rhino script under
 * `assets/dsh/<name>.js`. The script named by the `extra_script` intent extra
 * implements:
 *
 * ```
 * function onReceive(receiver, context, intent) { ... }
 * ```
 *
 * Receivers are short-lived: the executor is created, the script loaded, and
 * `onReceive` invoked (and torn down) within the single callback.
 */
class ScriptedReceiver : BroadcastReceiver() {

    companion object {
        private const val TAG = "ScriptedReceiver"
        /** Intent extra naming the script under `assets/dsh/` (without `.js`). */
        const val EXTRA_SCRIPT = "extra_script"
    }

    override fun onReceive(context: Context, intent: Intent) {
        val name = intent.getStringExtra(EXTRA_SCRIPT)
        if (name.isNullOrEmpty()) {
            Log.e(TAG, "no script name in intent ($EXTRA_SCRIPT)")
            return
        }
        val executor = ScriptExecutor(context.applicationContext)
        try {
            executor.load(name)
            executor.put("receiver", this)
            executor.put("context", context)
            executor.call("onReceive", this, context, intent)
        } catch (e: Exception) {
            Log.e(TAG, "failed to run script $name", e)
        } finally {
            executor.close()
        }
    }
}
