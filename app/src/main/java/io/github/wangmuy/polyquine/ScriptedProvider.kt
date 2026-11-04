package io.github.wangmuy.polyquine

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Intent
import android.content.res.AssetFileDescriptor
import android.database.Cursor
import android.net.Uri
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.util.Log

/**
 * A proxy [ContentProvider] whose behavior is defined by a Rhino script.
 *
 * ## Why this one cannot be fully dynamic
 *
 * The system instantiates a provider with **no Intent** — `onCreate` is the first thing that runs,
 * and there is nothing to read an action or extra from. So the script name comes from the manifest
 * meta-data ([ComponentScript.META_SCRIPT]) and a provider still needs one `<provider>` entry per
 * script.
 *
 * What *is* dynamic: every method call after `onCreate` carries a `uri`, and the script receives it.
 * One provider script can therefore route to many behaviors — which is how you expose several
 * "providers" without several authorities.
 *
 * Callbacks (all optional; defaults match the platform's no-op):
 *
 * ```
 * function onCreate(provider) { return true; }
 * function query(provider, uri, projection, selection, selectionArgs, sortOrder) { ... }
 * function insert(provider, uri, values) { ... }
 * function update(provider, uri, values, selection, selectionArgs) { ... }
 * function delete(provider, uri, selection, selectionArgs) { ... }
 * function getType(provider, uri) { ... }
 * function bulkInsert(provider, uri, valuesArray) { ... }
 * function openFile(provider, uri, mode) { ... }               // ParcelFileDescriptor
 * function openAssetFile(provider, uri, mode) { ... }
 * function openTypedAssetFile(provider, uri, mimeType, opts) { ... }
 * function call(provider, method, arg, extras) { ... }         // Bundle
 * function getStreamTypes(provider, uri, mimeTypeFilter) { ... } // String[]
 * function applyBatch(provider, operations) { ... }            // Array<ContentProviderOperation>
 * function refresh(provider, uri, extras, cancellationSignal) { ... }
 * ```
 *
 * `openFile` is the one that matters most in practice: `ContentResolver.openInputStream()` goes
 * through it, so without it another app can query this provider's metadata but can never read a
 * byte of its content.
 */
class ScriptedProvider : ContentProvider() {

    companion object {
        private const val TAG = "ScriptedProvider"

        /** Superseded by [ComponentScript.META_SCRIPT]; kept for existing manifests. */
        @Deprecated("Use ComponentScript.META_SCRIPT")
        const val META_SCRIPT = ComponentScript.META_SCRIPT
    }

    private lateinit var executor: ScriptExecutor

    private var loaded = false

    override fun onCreate(): Boolean {
        val ctx = context ?: return false
        // Providers are created by the system with no Intent, so the manifest is the only source.
        val name = ComponentScript.fromManifest(ctx, TAG)
        if (name.isNullOrEmpty()) {
            Log.e(TAG, "no script name in manifest meta-data (${ComponentScript.META_SCRIPT})")
            return false
        }
        executor = ScriptExecutor(ctx.applicationContext)
        return try {
            executor.load(name)
            executor.put("provider", this)
            executor.put("HostRefs", HostRefs)
            loaded = true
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
        if (!loaded) return null
        // Unwrapped: a script-built Cursor arrives wrapped, and a plain cast would drop it.
        val r = executor.callReturnsUnwrapped(
            "query", this, uri, projection, selection, selectionArgs, sortOrder,
        )
        return r as? Cursor
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? {
        if (!loaded) return null
        return executor.callReturnsUnwrapped("insert", this, uri, values) as? Uri
    }

    override fun update(
        uri: Uri,
        values: ContentValues?,
        selection: String?,
        selectionArgs: Array<out String>?,
    ): Int {
        if (!loaded) return 0
        val r = executor.callReturns("update", this, uri, values, selection, selectionArgs)
        return (r as? Number)?.toInt() ?: 0
    }

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int {
        if (!loaded) return 0
        val r = executor.callReturns("delete", this, uri, selection, selectionArgs)
        return (r as? Number)?.toInt() ?: 0
    }

    override fun getType(uri: Uri): String? {
        if (!loaded) return null
        return executor.callReturnsUnwrapped("getType", this, uri) as? String
    }

    /**
     * Bulk insert. Returning null makes the framework fall back to one [insert] per row, which is
     * correct but slower — surfaced separately so a script can batch when it wants to.
     */
    override fun bulkInsert(uri: Uri, values: Array<out ContentValues>): Int {
        if (!loaded) return 0
        val r = executor.callReturns("bulkInsert", this, uri, values)
        // Null means "not implemented": let the framework take its per-row path.
        return (r as? Number)?.toInt() ?: super.bulkInsert(uri, values)
    }

    /**
     * Open a file for another app. This is what `ContentResolver.openInputStream` reaches, so a
     * provider without it cannot serve content at all.
     */
    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor? {
        if (!loaded) return null
        return executor.callReturnsUnwrapped("openFile", this, uri, mode) as? ParcelFileDescriptor
    }

    override fun openAssetFile(uri: Uri, mode: String): AssetFileDescriptor? {
        if (!loaded) return null
        return executor.callReturnsUnwrapped("openAssetFile", this, uri, mode) as? AssetFileDescriptor
    }

    override fun openTypedAssetFile(
        uri: Uri,
        mimeTypeFilter: String,
        opts: Bundle?,
    ): AssetFileDescriptor? {
        if (!loaded) return null
        return executor.callReturnsUnwrapped(
            "openTypedAssetFile", this, uri, mimeTypeFilter, opts,
        ) as? AssetFileDescriptor
    }

    override fun getStreamTypes(uri: Uri, mimeTypeFilter: String): Array<String>? {
        if (!loaded) return null
        return executor.callReturnsUnwrapped("getStreamTypes", this, uri, mimeTypeFilter) as? Array<String>
    }

    /**
     * The provider's equivalent of a remote procedure call.
     *
     * Ungated on purpose: this is how another app reaches custom logic through a provider without
     * defining an AIDL interface, which is the same trade-off as a scripted `onBind`.
     */
    override fun call(method: String, arg: String?, extras: Bundle?): Bundle? {
        if (!loaded) return null
        return executor.callReturnsUnwrapped("call", this, method, arg, extras) as? Bundle
    }

    override fun applyBatch(
        operations: ArrayList<android.content.ContentProviderOperation>,
    ): Array<android.content.ContentProviderResult> {
        // The platform declares this non-null, so "not implemented" cannot be signalled with null.
        // An empty result array is the documented way to report "applied nothing", and keeps the
        // override legal.
        if (!loaded) return emptyArray()
        @Suppress("UNCHECKED_CAST")
        return (executor.callReturnsUnwrapped("applyBatch", this, operations)
                as? Array<android.content.ContentProviderResult>) ?: emptyArray()
    }

    override fun refresh(uri: Uri, extras: Bundle?, cancellationSignal: android.os.CancellationSignal?): Boolean {
        if (!loaded) return false
        val r = executor.callReturns("refresh", this, uri, extras, cancellationSignal)
        return (r as? Boolean) ?: false
    }
}
