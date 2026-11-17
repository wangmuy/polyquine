package io.github.wangmuy.polyquine

import android.app.Activity

/**
 * The host app's own classes, exposed to scripts **by reference instead of by package name**.
 *
 * Scripts used to name the host directly:
 *
 *     new Packages.io.github.wangmuy.polyquine.ScriptedActivity(...)
 *
 * That hardcodes the application id in five places across two scripting engines, so renaming
 * the package meant a global search-and-replace over JS — with the worst possible failure mode:
 * a missed spot compiles fine and only breaks when that feature is exercised. Reaching the class
 * through this object instead means the id lives in exactly one place (`build.gradle`), and a
 * rename never touches a script.
 *
 * It is injected into **both** script engines, so the same call works from a Hummer page and
 * from a Rhino script:
 *
 * ```js
 * new Packages.android.content.Intent(activity, HostRefs.scriptedActivity())
 * ```
 *
 * Returning `Class<*>` rather than a class *name* is deliberate: `Packages.<name>` needs static
 * name resolution, but an `Intent(Class)` constructor takes the class itself, and a Rhino/QuickJS
 * script can hold a `Class` value perfectly well.
 */
object HostRefs {

    /** `ScriptedActivity` — runs Rhino `index.js` apps. */
    @JvmStatic
    fun scriptedActivity(): Class<*> = ScriptedActivity::class.java

    /**
     * `TuiActivity` — the TUI's own `singleTop` activity.
     *
     * Separate from [scriptedActivity] because the two differ in one manifest attribute that matters:
     * the TUI must receive a second launch as `onNewIntent` (same screen, different command), while
     * every other scripted app must get a fresh instance when another app opens it — including the
     * TUI, whose launchers therefore have to name this class.
     */
    @JvmStatic
    fun tuiActivity(): Class<*> = TuiActivity::class.java

    /** `HummerPageActivity` — renders Hummer pages. */
    @JvmStatic
    fun hummerPageActivity(): Class<*> = HummerPageActivity::class.java

    /**
     * The class owning the process-wide [SingletonRegistry].
     *
     * `ProotRuntime` reads the registry through this so no script spells out the application id.
     * In the app the object is already injected as a scope global, but not every bare test scope
     * has it, so `ProotRuntime` falls back to this.
     */
    @JvmStatic
    fun singletonRegistryClass(): Class<*> = SingletonRegistry::class.java
}
