package io.github.wangmuy.polyquine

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
 * `files/polyapps/<name>/`, so each is loaded by Hummer via
 * `renderWithFile(...)`.
 *
 * Each zip in `assets/polyapps/` contains an `index.js` entry (plus any
 * additional JS modules). Extraction is idempotent via a `.staged` marker:
 * when the marker and the app's `index.js` are both present, extraction is
 * skipped.
 */
object HummerAppLoader {

    private const val TAG = "HummerAppLoader"

    /**
     * Assets directory holding the bundled app zip files.
     *
     * The same name as [APPS_DIR] on purpose: one name for "the apps" in both places means an
     * agent that reads `/root/polyapps/<name>/` in the sandbox, and a developer who looks in the
     * APK's assets, are talking about the same thing. The old split (`hummerapps` in assets,
     * `apps` in files) invited exactly the confusion this rename is meant to end.
     *
     * (No glob is written in this comment on purpose: a slash-star inside a KDoc opens a
     * **nested** block comment, because Kotlin block comments nest — the rest of the file
     * silently becomes comment and the class fails to close.)
     */
    const val ASSETS_DIR = "polyapps"

    /**
     * Directory under filesDir holding the extracted apps.
     *
     * `polyapps`, not a generic `apps`: a bare `apps` reads as "installed Android apps" and
     * collides with every other app's mental model of that word. This directory is Polyquine's
     * own app store — the agent's editable copy of every bundled app — so it says whose it is.
     *
     * It is a **user-data path** and the mount source for `/root/polyapps` inside the sandbox,
     * which is why the name matters to scripts as well as to this class.
     */
    const val APPS_DIR = "polyapps"

    /** App root name of the home app (excluded from listApps). */
    const val HOME_APP = "home"

    /** File marker written once an app is extracted; its presence short-circuits re-extraction. */
    private const val STAGED_MARKER = ".staged"

    /** Per-app manifest inside the zip, describing the app to the launcher. */
    private const val MANIFEST = "hummerapp.json"

    /** `"render"` values: Hummer's declarative JS UI, or Rhino-driven native views. */
    const val RENDER_HUMMER = "hummer"
    const val RENDER_RHINO = "rhino"

    /** Returns the directory where extracted apps live: `<filesDir>/polyapps`. */
    @JvmStatic
    fun getAppsDir(context: Context): File = File(context.filesDir, APPS_DIR)

    /** Returns the directory for a single app: `<filesDir>/polyapps/<name>`. */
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
                extractZip(
                    am,
                    "$ASSETS_DIR/$zipName",
                    getAppDir(context, appName),
                    skipEntries = streamedEntries(am, "$ASSETS_DIR/$zipName"),
                )
                writeStagedMarker(context, appName)
            }
        } catch (e: IOException) {
            Log.e(TAG, "Failed to list/extract apps", e)
        }
    }

    /**
     * Zip entries this app declares as `"stream": true` in its
     * `hummerapp.json`, i.e. assets the app reads straight out of the packaged
     * zip instead of from an extracted copy.
     *
     * The proot app uses this for its ~28 MB rootfs tarball: extracting it would
     * put a copy on disk purely to be read once and thrown away, since its
     * contents are unpacked into `files/proot/rootfs` anyway. The app reads it
     * via `ZipInputStream` on the packaged archive instead.
     *
     * Failure to parse the manifest is not fatal — the entries are simply
     * extracted as usual.
     */
    private fun streamedEntries(am: AssetManager, assetPath: String): Set<String> {
        return try {
            val reading = am.open(assetPath)
            val entry = java.util.zip.ZipInputStream(reading).use { zis ->
                var e = zis.nextEntry
                while (e != null && e.name != MANIFEST) {
                    e = zis.nextEntry
                }
                if (e == null) null else zis.readBytes().toString(Charsets.UTF_8)
            }
            if (entry == null) return emptySet()
            val arr = org.json.JSONObject(entry).optJSONArray("stream") ?: return emptySet()
            (0 until arr.length()).mapNotNull { arr.optString(it).takeIf { s -> s.isNotEmpty() } }.toSet()
        } catch (e: Exception) {
            Log.w(TAG, "cannot read stream list from $assetPath", e)
            emptySet()
        }
    }

    /**
     * Whether an app is staged at its current content version: its `.staged`
     * marker must exist, contain the app's source zip hash, and its `index.js`
     * must be present — unless it is a **library-only** app, which has no entry
     * script by design (see [isLibraryOnly]).
     *
     * A stale marker (wrong hash, or after a partial deletion) does not satisfy
     * this, so the app is re-extracted.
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
        if (isLibraryOnly(context, name)) return true
        if (!File(getAppDir(context, name), "index.js").isFile) return false
        return true
    }

    /**
     * `"library": true` in the manifest: the app ships only JS libraries for
     * other apps to depend on, and has no `index.js` of its own.
     *
     * Such an app is not launchable, so it is excluded from [listApps]; and its
     * staging check must not require an entry script, or it would be re-extracted
     * on every launch while never actually becoming "staged".
     *
     * (Note: avoid writing a `lib/` glob with a star in Kotlin KDoc — the slash
     * and star open a nested block comment, which silently swallows the rest of
     * the file.)
     */
    @JvmStatic
    fun isLibraryOnly(context: Context, name: String): Boolean {
        val manifest = File(getAppDir(context, name), MANIFEST)
        if (!manifest.isFile) return false
        return try {
            org.json.JSONObject(manifest.readText(Charsets.UTF_8)).optBoolean("library", false)
        } catch (e: Exception) {
            false
        }
    }

    /**
     * Lists the names of all currently extracted app directories that can be
     * launched, excluding the home app (the home page is the launcher itself) and
     * library-only apps (which have no entry script to run).
     */
    @JvmStatic
    fun listApps(context: Context): List<String> {
        val names = ArrayList<String>()
        val root = getAppsDir(context)
        val children = root.listFiles() ?: return names
        for (child in children) {
            if (child.name == HOME_APP) continue
            if (!child.isDirectory || !File(child, "index.js").isFile) continue
            if (isLibraryOnly(context, child.name)) continue
            names.add(child.name)
        }
        return names
    }

    /**
     * Which engine renders an app: `"hummer"` (declarative JS UI) or `"rhino"`
     * (imperative JS driving Android native views).
     *
     * Declared by the app itself in its `hummerapp.json` as `"render"`, so the
     * host never carries a list of which apps use which engine — adding a Rhino
     * app is a source-only change. Anything unrecognised (including a missing
     * manifest) falls back to Hummer, which is the pre-existing behaviour.
     */
    @JvmStatic
    fun renderMode(context: Context, name: String): String {
        val manifest = File(getAppDir(context, name), MANIFEST)
        if (!manifest.isFile) return RENDER_HUMMER
        return try {
            val value = org.json.JSONObject(manifest.readText(Charsets.UTF_8))
                .optString("render", RENDER_HUMMER)
            if (value == RENDER_RHINO) RENDER_RHINO else RENDER_HUMMER
        } catch (e: Exception) {
            Log.w(TAG, "cannot read render mode from ${manifest.absolutePath}", e)
            RENDER_HUMMER
        }
    }

    /**
     * Build the Intent that launches [name], choosing the component from the
     * app's own declared [renderMode].
     *
     * Living here keeps the convention in one place: callers (the home page, an
     * app shortcut) ask to launch an app by name and do not need to know which
     * engine renders it, or which intent extras that engine expects. No app name
     * appears in this file.
     *
     * Rhino apps are run by [ScriptedActivity], whose `index.js` is the entry
     * script; the empty `EXTRA_SCRIPT_DIR` pins the lookup to the app root rather
     * than the conventional `js/` subdirectory.
     */
    @JvmStatic
    fun buildLaunchIntent(context: Context, name: String): android.content.Intent {
        return if (renderMode(context, name) == RENDER_RHINO) {
            android.content.Intent(context, ScriptedActivity::class.java).apply {
                putExtra(ScriptedActivity.EXTRA_APP_NAME, name)
                putExtra(ScriptedActivity.EXTRA_SCRIPT, "index")
                putExtra(ScriptedActivity.EXTRA_SCRIPT_DIR, "")
            }
        } else {
            android.content.Intent(context, HummerPageActivity::class.java).apply {
                // HummerPageActivity reads this key as a bare string (see its
                // getPageInfo), so it has no constant to reference.
                putExtra("extra_app_name", name)
            }
        }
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
     * Extracts a zip from assets into the destination directory.
     *
     * Entry paths are taken verbatim: the packaging task guarantees they are
     * relative to the app directory with no wrapper directory (see the CONTRACT
     * note in app/build.gradle), so `lib/Foo.js` lands at `<app>/lib/Foo.js`.
     *
     * There used to be a "strip the leading directory" pass here, applied when
     * every entry shared one. It never fired for a real zip (the task has never
     * emitted a wrapper) and it cost a second full scan of the archive — a real
     * price for the proot app, whose zip carries a 28 MB rootfs.
     *
     * @param skipEntries entries the app reads directly from the packaged zip;
     *   they are not written out (see [streamedEntries]).
     */
    private fun extractZip(
        am: AssetManager,
        assetPath: String,
        dest: File,
        skipEntries: Set<String> = emptySet(),
    ) {
        // Clear the destination first. Extraction is keyed on the packaged zip's
        // hash, so a changed app *is* re-extracted -- but writing the new entries
        // only ever overwrites, it never removes. A file that disappeared from the
        // zip (renamed, split up, deleted) therefore stayed on disk forever, and
        // since scripts are loaded from this directory by name, a stale
        // `SomeOldScript.js` remained reachable. That is how this was found: moving
        // opencode from a Hummer page to a rhino app left `page.js` and
        // `OpenCodeWebViewActivity.js` behind on a device that had already run the
        // previous build, while the device's own reset-free reinstall looked fine.
        //
        // Deleting first is safe and cheap: the whole tree is regenerated from the
        // zip on the same pass, and anything the app wrote at runtime lives in its
        // own directories, not here.
        dest.deleteRecursively()
        dest.mkdirs()
        am.open(assetPath).use { raw ->
            ZipInputStream(raw).use { zis ->
                val buffer = ByteArray(8192)
                var entry = zis.nextEntry
                while (entry != null) {
                    if (!entry.isDirectory) {
                        val name = entry.name
                        if (name.isNotEmpty() && name !in skipEntries) {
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
                        }
                    }
                    zis.closeEntry()
                    entry = zis.nextEntry
                }
            }
        }
    }
}
