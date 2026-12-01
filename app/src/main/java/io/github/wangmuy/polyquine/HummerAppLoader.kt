package io.github.wangmuy.polyquine

import android.content.Context
import android.content.res.AssetManager
import android.util.Log
import java.io.File
import java.io.FileInputStream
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
     * APK's assets, are talking about the same thing. Assets and files used to carry *different*
     * names for this, which invited exactly the confusion the rename was meant to end — the old
     * asset-side name said "Hummer", while this directory holds Rhino apps too.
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

    /** Hash of the extracted tree as written; see [contentHash]. */
    private const val CONTENT_MARKER = ".content"

    /** How many `.bak.<hash>` trees to keep per app. */
    private const val MAX_BACKUPS = 3

    /** Per-app manifest inside the zip, describing the app to the launcher. */
    const val MANIFEST = "polyapp.json"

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
     * The `.content` marker: hash of the extracted tree **as it was written**.
     *
     * `.staged` answers "which zip was unpacked here"; this answers "has anything in here changed
     * since". They are different questions, and the difference decides what to do when both a new
     * zip and a local edit are present:
     *
     *  - zip changed, tree untouched  -> plain upgrade, re-extract;
     *  - zip changed, tree edited     -> the user's (or agent's) work is at stake, so it must be
     *                                    their decision, not a silent overwrite.
     *
     * Without this marker those two cases are indistinguishable, and the only safe default would
     * be to never re-extract — which would freeze every app at its first version.
     */
    private fun getContentMarker(context: Context, name: String): File =
        File(getAppDir(context, name), CONTENT_MARKER)

    /**
     * Hash of an app's extracted files, excluding the markers themselves.
     *
     * Markers are excluded because they are written **after** the content they describe: counting
     * them would make the recorded value depend on the recording order and never match again.
     *
     * Paths are folded in as well as bytes, so that renaming a file with identical content still
     * counts as a change — a rename is a real edit that the next extraction would undo.
     */
    private fun contentHash(dir: File): String? {
        if (!dir.isDirectory) return null
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        val files = ArrayList<File>()
        collectFiles(dir, files)
        files.sortBy { it.relativeTo(dir).path }
        for (file in files) {
            val rel = file.relativeTo(dir).path.replace(File.separatorChar, '/')
            if (rel == STAGED_MARKER || rel == CONTENT_MARKER) continue
            digest.update(rel.toByteArray(Charsets.UTF_8))
            digest.update(0)
            try {
                digest.update(file.readBytes())
            } catch (e: Exception) {
                // An unreadable file still counts as "something changed" rather than being
                // skipped: silently ignoring it would report "untouched" for a tree the next
                // extraction might well clobber.
                digest.update(1)
            }
            digest.update(0xFF.toByte())
        }
        val hex = digest.digest().joinToString("") { "%02x".format(it) }
        return hex.substring(0, 16)
    }

    /** Depth-first collection; iterative for the same reason extraction is. */
    private fun collectFiles(dir: File, out: MutableList<File>) {
        val stack = ArrayDeque<File>()
        stack.addLast(dir)
        while (stack.isNotEmpty()) {
            val current = stack.removeLast()
            val children = current.listFiles() ?: continue
            for (child in children) {
                if (child.isDirectory) stack.addLast(child) else out.add(child)
            }
        }
    }

    /** Records the content hash after an extraction, so later edits become detectable. */
    private fun writeContentMarker(context: Context, name: String) {
        try {
            val hash = contentHash(getAppDir(context, name)) ?: return
            getContentMarker(context, name).writeText("$hash\n")
        } catch (e: Exception) {
            Log.w(TAG, "Failed to write content marker for '$name': ${e.message}")
        }
    }

    /**
     * What is available for one app, for the home page's Update button.
     *
     * [hasUpdate] is true when the bundled zip differs from what was unpacked.
     * [isModified] is true when the extracted tree no longer matches what was written —
     * either because a person/agent edited it, or because an older install predates the
     * `.content` marker. The latter is reported as modified on purpose: when in doubt the
     * destructive option must not be the silent default.
     */
    data class AppUpdate(
        @JvmField val name: String,
        @JvmField val hasUpdate: Boolean,
        @JvmField val isModified: Boolean,
    )

    /**
     * Update state for every **bundled** app, including `home`.
     *
     * `home` is included even though [listApps] excludes it: the launcher itself is editable
     * like any other app, and a stale copy of it is exactly the case where the user most needs
     * to see the prompt.
     */
    @JvmStatic
    fun listUpdates(context: Context): List<AppUpdate> {
        val result = ArrayList<AppUpdate>()
        val am = context.assets
        val zips = am.list(ASSETS_DIR) ?: return result
        for (zipName in zips) {
            if (!zipName.lowercase().endsWith(".zip")) continue
            val name = zipName.substring(0, zipName.length - 4)
            val dir = getAppDir(context, name)
            if (!dir.isDirectory) continue
            val current = currentHash(name) ?: continue
            val staged = try {
                getStagedMarker(context, name).takeIf { it.isFile }?.readText()?.trim() ?: ""
            } catch (e: Exception) {
                ""
            }
            val hasUpdate = staged != current
            val recorded = try {
                getContentMarker(context, name).takeIf { it.isFile }?.readText()?.trim() ?: ""
            } catch (e: Exception) {
                ""
            }
            val actual = contentHash(dir) ?: ""
            // A missing marker means "written by a build that did not record one", which cannot
            // be told apart from an edit — so it counts as modified.
            val isModified = recorded.isEmpty() || recorded != actual
            if (hasUpdate) result.add(AppUpdate(name, true, isModified))
        }
        return result.sortedBy { it.name }
    }

    /**
     * Apply a pending update for [name].
     *
     * [backup] copies the current tree to `.bak.<staged-hash>` before extracting, so local edits
     * survive a version bump instead of being silently replaced; at most [MAX_BACKUPS] are kept.
     * Without it the tree is replaced outright.
     *
     * Returns true when something was extracted.
     */
    @JvmStatic
    fun applyUpdate(context: Context, name: String, backup: Boolean): Boolean {
        val dir = getAppDir(context, name)
        if (!dir.isDirectory) return false
        if (backup) {
            val stamp = try {
                getStagedMarker(context, name).takeIf { it.isFile }?.readText()?.trim()
            } catch (e: Exception) {
                null
            } ?: "unknown"
            backupTree(dir, stamp)
        }
        val zipPath = "$ASSETS_DIR/$name.zip"
        try {
            extractZip(
                context.assets,
                zipPath,
                dir,
                skipEntries = streamedEntries(context.assets, zipPath),
            )
            writeStagedMarker(context, name)
            writeContentMarker(context, name)
            Log.i(TAG, "applied update for '$name' (backup=$backup)")
            return true
        } catch (e: Exception) {
            Log.e(TAG, "applyUpdate '$name' failed", e)
            return false
        }
    }

    /** Copy [dir] to a sibling `.bak.<stamp>` (deduplicated), keeping the newest [MAX_BACKUPS]. */
    private fun backupTree(dir: File, stamp: String) {
        val parent = dir.parentFile ?: return
        val base = "${dir.name}.bak.$stamp"
        var target = File(parent, base)
        var n = 1
        while (target.exists() && n < 1000) {
            target = File(parent, "$base-$n")
            n++
        }
        try {
            copyTree(dir, target)
            Log.i(TAG, "backed up '${dir.name}' to ${target.absolutePath}")
        } catch (e: Exception) {
            Log.e(TAG, "backup of '${dir.name}' failed", e)
            return
        }
        // Keep only the newest few: a backup per rebuild would otherwise grow without bound.
        val siblings = parent.listFiles { f ->
            f.isDirectory && f.name.startsWith("${dir.name}.bak.")
        } ?: return
        val sorted = siblings.sortedByDescending { it.lastModified() }
        for (old in sorted.drop(MAX_BACKUPS)) {
            old.deleteRecursively()
            Log.i(TAG, "pruned old backup ${old.name}")
        }
    }

    /** Recursive copy used only for backups. */
    private fun copyTree(src: File, dest: File) {
        val stack = ArrayDeque<Pair<File, File>>()
        stack.addLast(src to dest)
        while (stack.isNotEmpty()) {
            val (from, to) = stack.removeLast()
            if (from.isDirectory) {
                if (!to.isDirectory && !to.mkdirs()) throw java.io.IOException("mkdirs ${to.path}")
                for (child in from.listFiles() ?: emptyArray()) {
                    stack.addLast(child to File(to, child.name))
                }
            } else {
                to.parentFile?.mkdirs()
                from.copyTo(to, overwrite = true)
            }
        }
    }

    /**
     * The source zip's content hash (first 16 hex of its SHA-256) for an app,
     * parsed from `BuildConfig.POLYAPPS_HASHES` ("name:hash,name:hash").
     * Returns null if the app has no recorded hash.
     */
    private fun currentHash(name: String): String? {
        val entries = BuildConfig.POLYAPPS_HASHES.split(",")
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
                val appDir = getAppDir(context, appName)
                if (isAppStaged(context, appName)) {
                    Log.i(TAG, "app '$appName' already staged, skipping")
                    // Backfill the content marker for trees written before it existed.
                    //
                    // Without this, every app installed by an older build reports as
                    // "modified", because a missing marker cannot be told apart from an edit —
                    // and the Update button would then warn about changes that never happened.
                    // Recording the current state is the honest reading: whatever is on disk is
                    // this build's baseline, and edits from here on are detectable.
                    if (!getContentMarker(context, appName).isFile) {
                        writeContentMarker(context, appName)
                        Log.i(TAG, "backfilled content marker for '$appName'")
                    }
                    continue
                }
                // First install, or a version bump. The two are not the same:
                //
                //  - new app   -> nothing to lose, extract straight away, which is what makes a
                //                 freshly installed APK usable without opening every app first;
                //  - bump      -> a *local* edit may be sitting in the extracted tree (this app's
                //                 whole premise is that agents and people rewrite it), and
                //                 silently replacing it would destroy that work at the worst
                //                 possible moment — during an unrelated reinstall.
                //
                // So a bump that touches a modified tree is left alone here and surfaced in the
                // home page as an Update button, where the user picks backup / overwrite /
                // cancel. The unmodified case still upgrades on its own: there is nothing to
                // ask about when the old copy is byte-identical to what the zip would produce.
                if (appDir.isDirectory) {
                    // "Was this tree ever recorded?" is what separates a first install from a
                    // version bump, and either marker answers it: `.staged` is written by older
                    // builds, `.content` only by this one. Requiring `.staged` specifically would
                    // misread a tree whose marker was dropped (half-finished uninstall, a test
                    // deleting it) as brand new and overwrite whatever was there.
                    val recorded = getStagedMarker(context, appName).isFile ||
                            getContentMarker(context, appName).isFile
                    if (recorded) {
                        val onDisk = try {
                            getContentMarker(context, appName).takeIf { it.isFile }
                                ?.readText()?.trim()
                        } catch (e: Exception) {
                            null
                        }
                        val actual = contentHash(appDir)
                        // A missing content marker next to a recorded tree means the tree was
                        // written by a build that did not record one, so edits cannot be ruled
                        // out — count it as edited and let the user decide.
                        val edited = onDisk.isNullOrEmpty() || onDisk != actual
                        if (edited) {
                            Log.i(TAG, "app '$appName' has an update but its tree was modified; " +
                                    "leaving it for the home page to resolve")
                            continue
                        }
                    }
                }
                extractZip(
                    am,
                    "$ASSETS_DIR/$zipName",
                    appDir,
                    skipEntries = streamedEntries(am, "$ASSETS_DIR/$zipName"),
                )
                writeStagedMarker(context, appName)
                writeContentMarker(context, appName)
            }
        } catch (e: IOException) {
            Log.e(TAG, "Failed to list/extract apps", e)
        }
    }

    /**
     * Zip entries this app declares as `"stream": true` in its
     * `polyapp.json`, i.e. assets the app reads straight out of the packaged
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
        // A missing `.content` does not make an app "not staged": it makes it *unmeasured*.
        // Extraction is what creates both markers, and an older build created only one, so
        // requiring it here would re-extract every app once on upgrade — exactly the silent
        // overwrite this whole change is meant to prevent. `ensureExtracted` backfills it
        // instead.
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
     * Declared by the app itself in its `polyapp.json` as `"render"`, so the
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
    /**
     * Find the script [name] and the app that owns it.
     *
     * Shared by [ScriptedActivity] and [ScriptedService] because both need the same answer, and
     * getting it wrong is silent: every scripted component must load through the **app directory**
     * path so its `lib/` and `dependencies` are evaluated. Falling back to `assets/dsh/` works but
     * drops both, and the failure surfaces later as `ReferenceError` for a global that exists on
     * disk.
     *
     * [appName] is honoured first; without it every extracted app is searched, sorted for
     * determinism when two apps happen to define the same script name. Candidates per app are the
     * app root and the conventional `js/` directory; an explicit [explicitDir] pins it to one path.
     */
    fun locateScript(context: Context, appName: String?, explicitDir: String?, name: String): Pair<String, File>? {
        val candidates = if (explicitDir != null) {
            listOf(if (explicitDir.isEmpty()) "$name.js" else "$explicitDir/$name.js")
        } else {
            listOf("$name.js", "js/$name.js")
        }
        val appsRoot = getAppsDir(context)
        val apps = if (!appName.isNullOrEmpty()) {
            listOfNotNull(getAppDir(context, appName).takeIf { it.isDirectory })
        } else {
            (appsRoot.listFiles() ?: emptyArray()).filter { it.isDirectory }.sortedBy { it.name }
        }
        for (appDir in apps) {
            for (candidate in candidates) {
                val f = File(appDir, candidate)
                if (f.isFile) return appDir.name to f
            }
        }
        return null
    }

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
    /**
     * Does this extracted file start with `#!`?
     *
     * Used to decide which entries get the execute bit — see the comment inside `extractZip` for why the archive's
     * own mode cannot be used. Reading 2 bytes per file is cheap, and the check is deliberately about the file's own
     * content rather than its name: renaming a CLI must not silently make it unexecutable, and a `.js` that happens
     * to be named like a CLI must not become executable.
     */
    private fun isScript(file: File): Boolean {
        return try {
            FileInputStream(file).use { fis ->
                val head = ByteArray(2)
                fis.read(head) == 2 && head[0] == '#'.code.toByte() && head[1] == '!'.code.toByte()
            }
        } catch (_: IOException) {
            false
        }
    }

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
                            // **Restore the execute bit, because `FileOutputStream` does not.**
                            //
                            // The app zips carry shell CLIs (`assets/screenops`, `assets/clipboard`, …) that the
                            // sandbox runs directly. They landed on disk as `-rw-------`, so every invocation failed
                            // with `Permission denied`.
                            //
                            // Why this stayed hidden: every earlier device ran them under `rish`, i.e. as **uid 0**,
                            // and uid 0 bypasses the permission bits — the CLIs worked while being unexecutable. The
                            // Xiaomi Mi 10 Ultra has neither root nor Shizuku, which finally surfaced it. `proot -0`
                            // does not help either: proot fakes the uid, the kernel still sees the real one.
                            //
                            // The entry's Unix mode is **not** available here — `java.util.zip.ZipEntry` does not
                            // expose external attributes (checked: the build writes mode 0o0 into the archive
                            // anyway). So the predicate is the one thing the file itself declares: a shebang. That
                            // covers every CLI and cannot accidentally mark a `.js` or `.json` executable.
                            if (isScript(outFile)) {
                                outFile.setExecutable(true, true)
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
