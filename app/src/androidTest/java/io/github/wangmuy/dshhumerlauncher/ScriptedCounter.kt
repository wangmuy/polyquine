package io.github.wangmuy.dshhumerlauncher

/**
 * A host-side Java class used by [JavaAdapterProductionPathTest] to prove that
 * scripts can subclass a Java class (not just implement interfaces) through the
 * production Rhino wiring on Android.
 *
 * Lives in `androidTest` (not `src/main`) because only the instrumentation tests
 * need it. The androidTest APK's ClassLoader has the app APK's ClassLoader as an
 * ancestor, so a generated adapter — which is loaded by a DexClassLoader whose
 * parent is the host loader — resolves this type normally.
 */
open class ScriptedCounter {
    open fun increment(): Int = 0

    open fun base(): Int = 1

    fun plain(): String = "plain"
}
