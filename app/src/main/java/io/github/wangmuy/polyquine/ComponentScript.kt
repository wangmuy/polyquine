package io.github.wangmuy.polyquine

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.util.Log

/**
 * Decides which Rhino script implements a scripted component.
 *
 * Android instantiates the four component proxies itself, so each one has to answer "which script
 * am I?" before it can do anything. There are three sources, tried in order:
 *
 *  1. **Intent extra** (`extra_script`) — dynamic. `startService`/`sendBroadcast`/`startActivity`
 *     can name a different script per call, so one registered component serves many scripts.
 *  2. **Intent action** — dynamic, and the reason this class exists. A component declared once with
 *     an `intent-filter` can dispatch on the action it was invoked with, so the mapping lives in
 *     the caller's Intent rather than in this app's manifest. Without it, exposing a service to
 *     another app would mean a `<service>` entry per script — i.e. recompiling the APK to add one,
 *     which contradicts the point of a runtime-rewritable app.
 *  3. **Manifest meta-data** (`io.github.wangmuy.polyquine.SCRIPT`) — static, and the only source
 *     available to components the system creates *without* an Intent (`ContentProvider.onCreate`,
 *     and an Activity launched from a notification or the launcher).
 *
 * ## Why the action form needs a prefix
 *
 * An unqualified action would collide with real Android actions and with the caller's own names.
 * Actions are therefore matched only when they carry [ACTION_PREFIX], and the script name is
 * whatever follows it:
 *
 * ```
 * io.github.wangmuy.polyquine.SCRIPT/history    ->  script "history"
 * io.github.wangmuy.polyquine.SCRIPT/js/poll    ->  script "js/poll"
 * ```
 *
 * A path-style suffix is allowed on purpose: it lets a caller target the conventional `js/`
 * subdirectory that [ScriptedActivity] already searches, without inventing a second scheme.
 *
 * ## What "dynamic" does not buy
 *
 * A name resolved this way is still a **script that must already exist** in an extracted app (or in
 * `assets/dsh/`). This class only removes the *manifest* edit from the loop; adding a brand-new
 * script still means getting it onto the device, which the app-update path covers.
 */
object ComponentScript {

    private const val TAG = "ComponentScript"

    /** Manifest meta-data key naming a script, for components with no Intent. */
    const val META_SCRIPT = "io.github.wangmuy.polyquine.SCRIPT"

    /** Intent extra naming a script. Matches [ScriptedActivity.EXTRA_SCRIPT]. */
    const val EXTRA_SCRIPT = "extra_script"

    /**
     * Action prefix for action-based dispatch.
     *
     * Ends with `/` so the script name is a plain suffix: `"$ACTION_PREFIX$name"`.
     */
    const val ACTION_PREFIX = "io.github.wangmuy.polyquine.SCRIPT/"

    /** Build an action that selects [scriptName]. Used by tests and by scripted callers. */
    fun actionFor(scriptName: String): String = ACTION_PREFIX + scriptName

    /**
     * The script name carried by [intent], or null when it names none.
     *
     * Checked in the order documented on this object: extra first (explicit beats implicit), then
     * action (a prefix match only, so unrelated intents do not look like script requests).
     */
    fun fromIntent(intent: Intent?): String? {
        if (intent == null) return null
        val extra = intent.getStringExtra(EXTRA_SCRIPT)
        if (!extra.isNullOrEmpty()) return extra
        return fromAction(intent.action)
    }

    /**
     * Launch-mode variants a scripted Activity action can request.
     *
     * The manifest needs one `<activity>` element per `launchMode`, so the variant is part of
     * the address rather than something the caller sets. Written as a suffix:
     * `"$ACTION_PREFIX$name/singleTop"`.
     *
     * Deliberately a small closed set: `singleInstance` is excluded because it forbids other
     * activities in the task, which a scripted app that shows any second screen would break on.
     */
    val LAUNCH_MODE_VARIANTS = listOf("singleTop", "singleTask")

    /**
     * Split a script name that carries a launch-mode suffix.
     *
     * Returns `(scriptName, launchMode)`; `launchMode` is null when the name has no recognized
     * suffix. A script whose file name genuinely contains a `/` is not expressible — script
     * names are flat, so the split is unambiguous, and an unknown suffix is left as part of the
     * name so a typo surfaces as "script not found" rather than silently changing the mode.
     */
    fun splitLaunchMode(raw: String): Pair<String, String?> {
        val slash = raw.lastIndexOf('/')
        if (slash <= 0 || slash == raw.length - 1) return raw to null
        val suffix = raw.substring(slash + 1)
        if (!LAUNCH_MODE_VARIANTS.contains(suffix)) return raw to null
        return raw.substring(0, slash) to suffix
    }

    /** The script name encoded in an action, or null when [action] is not one of ours. */
    fun fromAction(action: String?): String? {
        if (action.isNullOrEmpty() || !action.startsWith(ACTION_PREFIX)) return null
        val name = action.substring(ACTION_PREFIX.length)
        if (name.isEmpty()) return null
        // A launch-mode suffix selects the manifest element, not the script: the script name is
        // what precedes it. Unknown suffixes stay in the name on purpose (see the doc above).
        return splitLaunchMode(name).first.ifEmpty { null }
    }

    /**
     * The script named by this component's manifest meta-data.
     *
     * [componentName] is only used for logging: the meta-data is read from the *application*, which
     * is where `AndroidManifest.xml` puts it, not from the component element.
     */
    fun fromManifest(context: Context, componentName: String): String? = try {
        context.packageManager
            .getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
            .metaData?.getString(META_SCRIPT)
    } catch (e: Exception) {
        Log.w(TAG, "cannot read $META_SCRIPT for $componentName", e)
        null
    }

    /**
     * Resolve the script name for a component, or null when nothing names one.
     *
     * `onCreate`-time components pass no Intent (the system creates them bare), which is why
     * [intent] is nullable and why the manifest fallback is consulted at all.
     */
    fun resolve(context: Context, componentName: String, intent: Intent?): String? =
        fromIntent(intent) ?: fromManifest(context, componentName)
}
