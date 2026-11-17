package io.github.wangmuy.polyquine

/**
 * The TUI's own activity: `ScriptedActivity` with `launchMode="singleTop"`.
 *
 * ## Why the TUI needs a class of its own
 *
 * One `ScriptedActivity` hosts every scripted app, so a `launchMode` on it applies to all of them.
 * The TUI is the only one that wants reuse: re-opening it is the same screen with a possibly
 * different command, and that arrives as `onNewIntent`.
 *
 * Every other app wants a fresh instance, because "open another app" means exactly that. Setting
 * `singleTop` on the shared class was tried and broke the pi handoff: pi and the TUI became the
 * *same* instance, so pi's "open the terminal" was delivered to pi's own script as `onNewIntent` —
 * a callback that script does not implement — and the request vanished. pi then finished itself and
 * the user landed back on the launcher.
 *
 * So the split is by identity, not by capability: this class exists to carry one manifest attribute
 * that only applies to one app.
 */
class TuiActivity : ScriptedActivity()
