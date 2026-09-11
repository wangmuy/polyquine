package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import android.content.Intent
import com.didi.hummer.adapter.navigator.NavPage
import com.didi.hummer.adapter.navigator.impl.DefaultNavigatorAdapter
import com.didi.hummer.adapter.navigator.impl.IntentCreator

/**
 * Routes Hummer's built-in Navigator (Navigator.openPage etc.) to our own
 * [HummerPageActivity] instead of the hard-coded `com.didi.hummer.HummerActivity`
 * that Hummer's default [com.didi.hummer.adapter.navigator.impl.DefaultIntentCreator]
 * targets.
 *
 * The NavPage (with its already-resolved absolute URL + params) is carried in
 * the Intent under [DefaultNavigatorAdapter.EXTRA_PAGE_MODEL]; HummerPageActivity
 * reads it via the base class's getPageInfo().
 */
class HummerIntentCreator : IntentCreator {

    override fun createHummerIntent(context: Context, page: NavPage): Intent {
        val intent = Intent(context, HummerPageActivity::class.java)
        intent.putExtra(DefaultNavigatorAdapter.EXTRA_PAGE_ID, page.id)
        intent.putExtra(DefaultNavigatorAdapter.EXTRA_PAGE_MODEL, page)
        return intent
    }

    override fun createWebIntent(context: Context, page: NavPage): Intent? = null

    override fun createCustomIntent(context: Context, page: NavPage): Intent? = null
}
