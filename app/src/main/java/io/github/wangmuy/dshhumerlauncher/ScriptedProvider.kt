package io.github.wangmuy.dshhumerlauncher

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.util.Log

/**
 * A proxy [ContentProvider] whose behavior is defined by a Rhino script under
 * `assets/dsh/<name>.js`. The script name is read from the manifest meta-data
 * key `io.github.wangmuy.dshhumerlauncher.SCRIPT` (providers are instantiated by
 * the system before any intent exists, so an intent extra cannot name the script).
 *
 * Implemented callbacks (all optional; defaults return null/0/false):
 *
 * ```
 * function onCreate(provider) { return true; }
 * function query(provider, uri, projection, selection, selectionArgs, sortOrder) { ... }
 * function insert(provider, uri, values) { ... }
 * function update(provider, uri, values, selection, selectionArgs) { ... }
 * function delete(provider, uri, selection, selectionArgs) { ... }
 * function getType(provider, uri) { ... }
 * ```
 */
class ScriptedProvider : ContentProvider() {

    companion object {
        private const val TAG = "ScriptedProvider"
        /** Manifest meta-data key naming the script under `assets/dsh/` (without `.js`). */
        const val META_SCRIPT = "io.github.wangmuy.dshhumerlauncher.SCRIPT"
    }

    private lateinit var executor: ScriptExecutor

    override fun onCreate(): Boolean {
        val name = context?.packageManager
            ?.getApplicationInfo(context!!.packageName, android.content.pm.PackageManager.GET_META_DATA)
            ?.metaData?.getString(META_SCRIPT)
        if (name.isNullOrEmpty()) {
            Log.e(TAG, "no script name in manifest meta-data ($META_SCRIPT)")
            return false
        }
        executor = ScriptExecutor(context!!.applicationContext)
        return try {
            executor.load(name)
            executor.put("provider", this)
            (executor.callReturns("onCreate", this) as? Boolean) ?: true
        } catch (e: Exception) {
            Log.e(TAG, "failed to load script $name", e)
            false
        }
    }

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor? {
        val r = executor.callReturns("query", this, uri, projection, selection, selectionArgs, sortOrder)
        return r as? Cursor
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? {
        val r = executor.callReturns("insert", this, uri, values)
        return r as? Uri
    }

    override fun update(
        uri: Uri,
        values: ContentValues?,
        selection: String?,
        selectionArgs: Array<out String>?,
    ): Int {
        val r = executor.callReturns("update", this, uri, values, selection, selectionArgs)
        return (r as? Number)?.toInt() ?: 0
    }

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int {
        val r = executor.callReturns("delete", this, uri, selection, selectionArgs)
        return (r as? Number)?.toInt() ?: 0
    }

    override fun getType(uri: Uri): String? {
        val r = executor.callReturns("getType", this, uri)
        return r as? String
    }
}
