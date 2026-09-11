package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import android.content.res.AssetManager
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.zip.ZipInputStream

/**
 * Stages every bundled Hummer app (home + all apps, with no special casing)
 * from assets into the app's private files directory under
 * `files/hummerapps/<name>/`, so each is loaded by Hummer via
 * `renderWithFile(...)`.
 *
 * Each zip in `assets/hummerapps/` contains an `index.js` entry (plus any
 * additional JS modules). Extraction is idempotent via a `.staged` marker:
 * when the marker and the app's `index.js` are both present, extraction is
 * skipped.
 */
object HummerAppLoader {

    private const val TAG = "HummerAppLoader"

    /** Assets directory that holds the bundled app zip files. */
    const val ASSETS_DIR = "hummerapps"

    /** Name of the directory under filesDir that holds extracted apps. */
    const val APPS_DIR = "hummerapps"

    /** App root name of the home app (excluded from listApps). */
    const val HOME_APP = "home"

    /** File marker written once an app is extracted; its presence short-circuits re-extraction. */
    private const val STAGED_MARKER = ".staged"

    /** Returns the directory where extracted apps live: `<filesDir>/hummerapps`. */
    @JvmStatic
    fun getAppsDir(context: Context): File = File(context.filesDir, APPS_DIR)

    /** Returns the directory for a single app: `<filesDir>/hummerapps/<name>`. */
    @JvmStatic
    fun getAppDir(context: Context, name: String): File = File(getAppsDir(context), name)

    /** Returns the `.staged` marker file for a single app. */
    private fun getStagedMarker(context: Context, name: String): File =
        File(getAppDir(context, name), STAGED_MARKER)

    /**
     * The source zip's content hash (first 16 hex of its SHA-256) for an app,
     * parsed from `BuildConfig.HUMMER_APPS_HASHES` ("name:hash,name:hash").
     * Returns null if the app has no recorded hash.
     */
    private fun currentHash(name: String): String? {
        val entries = BuildConfig.HUMMER_APPS_HASHES.split(",")
        for (entry in entries) {
            val parts = entry.split(":")
            if (parts.size == 2 && parts[0] == name) {
                return parts[1]
            }
        }
        return null
    }

    /**
     * Ensures all apps bundled in assets have been extracted to the files
     * directory. Called on every app start; each app is extracted only when its
     * `.staged` marker is missing, its version differs from its source zip's
     * mtime, or its `index.js` is absent.
     */
    @JvmStatic
    fun ensureExtracted(context: Context) {
        try {
            val am = context.assets
            val zips = am.list(ASSETS_DIR)
            if (zips == null || zips.isEmpty()) {
                Log.w(TAG, "No apps found in assets/$ASSETS_DIR")
                return
            }

            for (zipName in zips) {
                if (!zipName.lowercase().endsWith(".zip")) {
                    continue
                }
                val appName = zipName.substring(0, zipName.length - 4)
                if (isAppStaged(context, appName)) {
                    Log.i(TAG, "app '$appName' already staged, skipping")
                    continue
                }
                extractZip(am, "$ASSETS_DIR/$zipName", getAppDir(context, appName))
                writeStagedMarker(context, appName)
            }
        } catch (e: IOException) {
            Log.e(TAG, "Failed to list/extract apps", e)
        }
    }

    /**
     * Whether an app is staged at its current content version: its `.staged`
     * marker must exist, contain the app's source zip hash, and its `index.js`
     * must be present. A stale marker (wrong hash, or after a partial deletion)
     * does not satisfy this, so the app is re-extracted.
     */
    @JvmStatic
    fun isAppStaged(context: Context, name: String): Boolean {
        val marker = getStagedMarker(context, name)
        if (!marker.isFile) return false
        val current = currentHash(name) ?: return false
        val markerVersion = try {
            marker.readText().trim()
        } catch (e: Exception) {
            ""
        }
        if (markerVersion != current) {
            Log.i(TAG, "app '$name' marker '$markerVersion' != source hash '$current', will re-extract")
            return false
        }
        if (!File(getAppDir(context, name), "index.js").isFile) return false
        return true
    }

    /**
     * Lists the names of all currently extracted app directories, excluding the
     * home app (the home page is the launcher itself and should not be listed as
     * a loadable app).
     */
    @JvmStatic
    fun listApps(context: Context): List<String> {
        val names = ArrayList<String>()
        val root = getAppsDir(context)
        val children = root.listFiles() ?: return names
        for (child in children) {
            if (child.name == HOME_APP) continue
            if (child.isDirectory && File(child, "index.js").isFile) {
                names.add(child.name)
            }
        }
        return names
    }

    private fun writeStagedMarker(context: Context, name: String) {
        try {
            val hash = currentHash(name) ?: "0"
            val marker = getStagedMarker(context, name)
            marker.writeText("$hash\n")
            Log.i(TAG, "Wrote staging marker for '$name' (hash $hash): ${marker.absolutePath}")
        } catch (e: Exception) {
            Log.w(TAG, "Failed to write staging marker for '$name': ${e.message}")
        }
    }

    /**
     * Extracts a zip file from assets into the destination directory,
     * stripping any single top-level folder in the archive.
     */
    private fun extractZip(am: AssetManager, assetPath: String, dest: File) {
        dest.mkdirs()
        val raw = am.open(assetPath)
        ZipInputStream(raw).use { zis ->
            val buffer = ByteArray(8192)
            var entry = zis.nextEntry
            while (entry != null) {
                if (entry.isDirectory) {
                    zis.closeEntry()
                    entry = zis.nextEntry
                    continue
                }
                var name = entry.name
                // Strip a leading directory if present, so files land directly under dest.
                name = stripTopLevel(name)
                if (name.isEmpty()) {
                    zis.closeEntry()
                    entry = zis.nextEntry
                    continue
                }
                val outFile = File(dest, name)
                val parent = outFile.parentFile
                if (parent != null && !parent.exists() && !parent.mkdirs()) {
                    throw IOException("Cannot create directory: $parent")
                }
                FileOutputStream(outFile).use { fos ->
                    var len = zis.read(buffer)
                    while (len > 0) {
                        fos.write(buffer, 0, len)
                        len = zis.read(buffer)
                    }
                }
                zis.closeEntry()
                entry = zis.nextEntry
            }
        }
    }

    /**
     * Removes a single leading path component (a top-level folder) from a zip
     * entry name, so the archive can be extracted flat into the app dir.
     *
     * If the entry has no directory component (e.g. `index.js`), it is
     * kept as-is; if it has one or more (e.g. `home/index.js`), the first
     * component is stripped.
     */
    private fun stripTopLevel(name: String): String {
        val slash = name.indexOf('/')
        if (slash < 0) {
            // No directory component: keep the entry name.
            return name
        }
        if (slash == name.length - 1) {
            // Entry is a bare directory: skip it.
            return ""
        }
        return name.substring(slash + 1)
    }
}
