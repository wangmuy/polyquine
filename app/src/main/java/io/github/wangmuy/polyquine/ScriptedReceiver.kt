package io.github.wangmuy.polyquine

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * A proxy [BroadcastReceiver] whose behavior is defined by a Rhino script.
 *
 * The script is chosen by [ComponentScript]: the intent extra first, then an action carrying
 * [ComponentScript.ACTION_PREFIX], then the manifest meta-data. A receiver therefore *is* dynamic
 * per broadcast — one declared `<receiver>` can dispatch to any number of scripts, which matters
 * because receivers are the one component where a manifest entry per handler would be absurd.
 *
 * Callbacks:
 *
 * ```
 * function onReceive(receiver, context, intent) { ... }
 * ```
 *
 * Receivers are short-lived: the executor is created, the script loaded, `onReceive` invoked and the
 * scope torn down, all within the single callback. A script that needs to outlive the broadcast must
 * start a service (or post its own work) rather than keep state in globals.
 */
class ScriptedReceiver : BroadcastReceiver() {

    companion object {
        private const val TAG = "ScriptedReceiver"

        /** Superseded by [ComponentScript.EXTRA_SCRIPT]; kept for existing callers. */
        @Deprecated("Use ComponentScript.EXTRA_SCRIPT")
        const val EXTRA_SCRIPT = ComponentScript.EXTRA_SCRIPT
    }

    override fun onReceive(context: Context, intent: Intent) {
        val name = ComponentScript.resolve(context, TAG, intent)
        if (name.isNullOrEmpty()) {
            // Not an error for a receiver declared with an intent-filter that also matches
            // unrelated broadcasts: silently ignore is right, and logging every one would flood
            // logcat.
            Log.d(TAG, "ignoring broadcast with no script name: ${intent.action}")
            return
        }
        val executor = ScriptExecutor(context.applicationContext)
        try {
            executor.load(name)
            executor.put("receiver", this)
            executor.put("context", context)
            executor.put("HostRefs", HostRefs)
            executor.call("onReceive", this, context, intent)
        } catch (e: Exception) {
            Log.e(TAG, "failed to run script $name", e)
        } finally {
            executor.close()
        }
    }
}
