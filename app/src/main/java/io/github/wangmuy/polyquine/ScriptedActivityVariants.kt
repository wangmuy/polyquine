package io.github.wangmuy.polyquine

/**
 * Scripted Activity proxies that differ **only** in `launchMode`.
 *
 * ## Why these exist as classes
 *
 * `launchMode` is a manifest attribute: one value per `<activity>` element, fixed at install
 * time. A script cannot choose it, and a single `.ScriptedActivity` declaration therefore
 * pins every scripted Activity to `standard` — which means `onNewIntent` never fires and each
 * launch builds a new instance.
 *
 * The classes below are empty. They exist so the manifest can declare the same proxy under a
 * different launch mode; the script picks one by naming an action variant
 * (`ComponentScript.LAUNCH_MODE_VARIANTS`), so adding a script still does not require a
 * manifest change.
 *
 * ## Which one to pick
 *
 * - **standard** (`ScriptedActivity`) — a new instance per launch. Correct for a screen you
 *   open, use, and leave (editors, viewers).
 * - **singleTop** ([ScriptedSingleTopActivity]) — reuses the instance **when it is already on
 *   top**, delivering `onNewIntent` instead. This is what notification taps and
 *   "open the same thing again" want: no second copy of the screen.
 * - **singleTask** ([ScriptedSingleTaskActivity]) — one instance per task; launching it again
 *   clears anything above it and delivers `onNewIntent`. Use for a root screen that owns a
 *   workflow (a browser, a document, a session).
 *
 * `singleInstance` is deliberately absent: it forbids other activities in the task, which is
 * almost never what a scripted app wants and would surprise anyone who picked it by name.
 */

/** `android:launchMode="singleTop"` — reuses the top instance and forwards `onNewIntent`. */
class ScriptedSingleTopActivity : ScriptedActivity()

/**
 * `android:launchMode="singleTask"` — one instance per task; relaunching delivers
 * `onNewIntent` and clears what was above it.
 */
class ScriptedSingleTaskActivity : ScriptedActivity()
