package io.github.wangmuy.polyquine

/**
 * Scripted Activity proxy with `launchMode="singleTask"`.
 *
 * ## Why this exists and `singleTop` does not
 *
 * `launchMode` is a manifest attribute: one value per `<activity>` element, fixed at install time,
 * so a script cannot choose it at runtime. The base `ScriptedActivity` is `singleTop` — that is the
 * declaration that makes `onNewIntent` run for a second launch, which is what every caller wants and
 * therefore the default. `singleTask` is the one behaviour the base cannot also provide: one instance
 * per task, and relaunching clears whatever was above it.
 *
 * A `ScriptedSingleTopActivity` subclass used to live here alongside this one. It became a duplicate
 * of the base the moment the base was given `singleTop`, so it was removed rather than kept as a
 * second element with identical attributes — two ways to ask for the same thing is how the wrong one
 * gets picked.
 *
 * The class is empty on purpose: behaviour is inherited, and the manifest element is the whole point.
 */
class ScriptedSingleTaskActivity : ScriptedActivity()
