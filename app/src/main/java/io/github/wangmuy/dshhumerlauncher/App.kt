package io.github.wangmuy.dshhumerlauncher

import android.app.Application
import com.didi.hummer.Hummer
import com.didi.hummer.HummerConfig
import com.didi.hummer.adapter.navigator.impl.DefaultNavigatorAdapter

/**
 * Application entry point. Initializes the Hummer SDK and, on first run,
 * extracts the bundled apps from assets into files/hummerapps.
 */
class App : Application() {

    override fun onCreate() {
        super.onCreate()

        // Initialize Hummer SDK with a custom navigator adapter so that the
        // built-in Navigator (Navigator.openPage/popPage, hummer:// and ./relative
        // URLs) routes to our HummerPageActivity instead of the SDK's own
        // com.didi.hummer.HummerActivity.
        val config = HummerConfig.Builder()
            .setNavigatorAdapter(DefaultNavigatorAdapter(HummerIntentCreator()))
            .builder()
        Hummer.init(this, config)

        // Extract bundled apps (home + all others) into files/hummerapps on first run.
        HummerAppLoader.ensureExtracted(this)
    }
}
