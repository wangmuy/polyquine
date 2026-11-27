package io.github.wangmuy.polyquine

import android.app.Application
import com.didi.hummer.Hummer
import com.didi.hummer.HummerConfig
import com.didi.hummer.adapter.navigator.impl.DefaultNavigatorAdapter

/**
 * Application entry point. Initializes the Hummer SDK and, on first run,
 * extracts the bundled apps from assets into files/polyapps.
 */
class App : Application() {

    override fun onCreate() {
        super.onCreate()

        // Install the dx-backed Rhino ContextFactory **before anything can create a
        // context**. Rhino creates contexts on paths this app does not drive — most
        // importantly when Java invokes a script adapter (a WebView callback, a
        // listener, a thread body) — and a context created that way has no
        // SecurityController, so a `JavaAdapter` built inside it falls back to
        // Rhino's default DefiningClassLoader and ART rejects the bytecode
        // ("can't load this type of class file").
        DexGeneratedClassLoader.installOnEveryContext(this)

        // Initialize Hummer SDK with a custom navigator adapter so that the
        // built-in Navigator (Navigator.openPage/popPage, hummer:// and ./relative
        // URLs) routes to our HummerPageActivity instead of the SDK's own
        // com.didi.hummer.HummerActivity.
        val config = HummerConfig.Builder()
            .setNavigatorAdapter(DefaultNavigatorAdapter(HummerIntentCreator()))
            .builder()
        Hummer.init(this, config)

        // Extract bundled apps (home + all others) into files/polyapps on first run.
        HummerAppLoader.ensureExtracted(this)

        // Publish every app's bridge on the router socket, so a CLI in the sandbox can reach a capability without
        // Shizuku **and without the app ever having been opened**. Asynchronous on purpose: it loads scripts, and
        // the startup thread should not pay for that; it also waits out `ensureExtracted` above, because calling
        // a provider whose `provider.js` is not on disk yet registers nothing.
        BridgePrewarm.prewarmAsync(this)

        // Drop dex files left by an older build of this app. The generated-adapter
        // cache is content-addressed and shared, so without this an upgrade would
        // accumulate entries for adapter bytecode that can never be requested
        // again. Regenerating a pruned entry costs one dx conversion.
        DexGeneratedClassLoader.pruneCache(this)
    }
}
