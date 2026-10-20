package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import org.mozilla.javascript.Context as RhinoContext
import org.mozilla.javascript.ContextFactory

/**
 * A Rhino [ContextFactory] that hands every context the dx-backed
 * [DexGeneratedClassLoader.Controller].
 *
 * ## Why a global factory is necessary
 *
 * [DexGeneratedClassLoader.install] is applied on the contexts *this app* enters.
 * Rhino also creates contexts on its own, and one of those paths crashed:
 *
 *     adapter1.onPageFinished      <- Chromium invokes the adapter as plain Java
 *       -> JavaAdapter.callMethod  <- Rhino enters a context via the factory
 *         -> script builds another adapter
 *           -> DefiningClassLoader <- this context had no SecurityController
 *             -> ART rejects the JVM bytecode: "can't load this type of class file"
 *
 * Overriding [onContextCreated] covers all of them, since Rhino routes context
 * creation through the factory's [makeContext] (`makeContext` calls
 * `onContextCreated` before handing the context back).
 *
 * ## Why the app Context is a static
 *
 * Rhino constructs the factory itself, so there is no opportunity to pass a
 * constructor argument. `initGlobal` is the only entry point, and it takes an
 * already-built instance — hence the static. It is written once, before any
 * context exists, and read on every context creation.
 *
 * ## Why it is safe to leave contexts without a controller
 *
 * [onContextCreated] is best-effort and swallows failures: a device where the
 * `DexPathList` reflection this needs is unavailable should still run scripts
 * (everything except adapters built inside Java -> JS callbacks), rather than
 * failing to start at all.
 */
class RhinoContextFactory private constructor() : ContextFactory() {

    override fun onContextCreated(cx: RhinoContext) {
        super.onContextCreated(cx)
        val ctx = appContext ?: return
        try {
            // Guarded inside install(): setSecurityController refuses to overwrite,
            // and a double install would throw SecurityException here.
            DexGeneratedClassLoader.install(cx, ctx)
        } catch (t: Throwable) {
            android.util.Log.e(
                TAG,
                "could not install the dx-backed SecurityController on a Rhino context; " +
                    "a JavaAdapter built inside a Java -> JS callback will fail",
                t,
            )
        }
        // Same reasoning, same hazard, for runtime-loaded dex files: a loader installed
        // on the context that loaded a script is absent from the context that later
        // *invokes* its functions, and `Packages.*` then degrades to a lazy package
        // object with no error. Skipped entirely when no app ships external dex, which is
        // the common case.
        if (ExternalDexLoader.hasActiveDex()) {
            ExternalDexLoader.installOnContext(ctx, cx)
        }
    }

    companion object {
        private const val TAG = "RhinoContextFactory"

        /**
         * Set before [init]; read from [onContextCreated] on whatever thread Rhino
         * creates contexts. Volatile because those threads differ from the one that
         * initializes it.
         */
        @Volatile
        private var appContext: Context? = null

        /** Idempotent; call once from `Application.onCreate`. */
        fun init(context: Context) {
            appContext = context.applicationContext ?: context
            val factory = RhinoContextFactory()
            // Throws IllegalStateException when a custom global factory is already
            // installed; the caller logs that rather than crashing.
            ContextFactory.initGlobal(factory)
        }
    }
}
