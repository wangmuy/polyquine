package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream

/**
 * Stages the DeepSeek Harness Linux sandbox under `files/dsh/`:
 * the proot static binary and the Linux distro rootfs, both bundled as assets
 * under `assets/proot/`.
 *
 * Layout after [ensureStaged]:
 * ```
 * files/dsh/
 *   proot          # proot static arm64 binary (executable)
 *   rootfs/        # extracted Linux distro rootfs
 * ```
 *
 * Extraction is idempotent: an existing, non-empty target is left untouched,
 * so a second launch reuses the staged tree (including any packages the distro
 * installed at runtime, such as nodejs).
 */
object DshLoader {

    private const val TAG = "DshLoader"

    /** Assets directory holding the bundled proot sandbox files. */
    const val ASSETS_DIR = "proot"

    /** proot binary asset name (no extension). */
    const val PROOT_ASSET = "proot"

    /** Linux distro rootfs gzipped-tar asset name. */
    const val ROOTFS_ASSET = "rootfstargz"

    /** Directory name under filesDir that holds the staged sandbox. */
    const val DSH_DIR = "dsh"

    /** Directory name under filesDir/dsh that holds the extracted rootfs. */
    const val ROOTFS_DIR = "rootfs"

    /** Directory name under filesDir/dsh bind-mounted as the sandbox's /root HOME. */
    const val HOME_DIR = "home"

    /** Directory name under filesDir/dsh used as proot's temp dir (PROOT_TMP_DIR). */
    const val PROOT_TMP_DIR = "proot_tmp"

    /** Directory name under filesDir/dsh holding the mobile-UI fix files. */
    const val MOBILE_UI_DIR = "mobileuifix"

    /** Asset file names copied into MOBILE_UI_DIR for the DSH WebView. */
    val MOBILE_UI_ASSETS = listOf("mobile.css", "inject.js", "early-polyfill.js")

    /** `<filesDir>/dsh`. */
    @JvmStatic
    fun getDshDir(context: Context): File = File(context.filesDir, DSH_DIR)

    /** `<filesDir>/dsh/proot` — the executable proot binary. */
    @JvmStatic
    fun getProotFile(context: Context): File = File(getDshDir(context), PROOT_ASSET)

    /** `<filesDir>/dsh/rootfs` — the extracted Linux distro rootfs. */
    @JvmStatic
    fun getRootfsDir(context: Context): File = File(getDshDir(context), ROOTFS_DIR)

    /**
     * `<filesDir>/dsh/home` — the persistent HOME bind-mounted into the
     * sandbox as `/root`. Holds user data (`.dsh`, `.npm`, `.config`)
     * separate from the replaceable rootfs, so reinstalling the rootfs does not
     * lose session logs, settings, or credentials.
     */
    @JvmStatic
    fun getHomeDir(context: Context): File = File(getDshDir(context), HOME_DIR)

    /** `<filesDir>/dsh/proot_tmp` — proot's scratch dir. */
    @JvmStatic
    fun getProotTmpDir(context: Context): File = File(getDshDir(context), PROOT_TMP_DIR)

    /** `<filesDir>/dsh/mobileuifix` — the mobile-UI fix files directory. */
    @JvmStatic
    fun getMobileUiDir(context: Context): File = File(getDshDir(context), MOBILE_UI_DIR)

    /** File marker written once staging completes; its presence short-circuits re-extraction. */
    private const val STAGED_MARKER = ".staged"

    /** `<filesDir>/dsh/.staged` — the staging-complete marker. */
    @JvmStatic
    fun getStagedMarker(context: Context): File = File(getDshDir(context), STAGED_MARKER)

    /**
     * Stage proot and the rootfs on first use, and ensure the persistent HOME
     * and proot-tmp directories exist. Idempotent via the `.staged` marker:
     * when the marker is present and the critical outputs (proot + executable
     * rootfs bash) are intact, the whole extraction is skipped.
     */
    @JvmStatic
    fun ensureStaged(context: Context) {
        val dshDir = getDshDir(context)
        Log.i(TAG, "ensureStaged: staging dir = ${dshDir.absolutePath}")
        if (!dshDir.exists() && !dshDir.mkdirs()) {
            Log.e(TAG, "Cannot create dsh dir: $dshDir")
            return
        }
        // Idempotency short-circuit: a valid marker plus intact outputs means
        // everything was already staged successfully, so skip the expensive
        // re-extraction of the rootfs.
        if (isFullyStaged(context)) {
            Log.i(TAG, "ensureStaged: already staged (marker present), skipping extraction")
            return
        }
        extractProot(context)
        extractRootfs(context)
        extractResolvConf(context)
        ensureHome(context)
        extractBootScript(context)
        extractStartScript(context)
        ensureProotTmp(context)
        // Only write the marker once every stage completed without throwing.
        writeStagedMarker(context)
    }

    /**
     * Whether the `.staged` marker exists AND the critical outputs are intact.
     * A stale marker (e.g. after a partial deletion) does not satisfy this, so
     * staging is redone.
     */
    @JvmStatic
    fun isFullyStaged(context: Context): Boolean {
        if (!getStagedMarker(context).isFile) return false
        val prootOk = getProotFile(context).isFile
        val rootfsBash = File(getRootfsDir(context), "bin/bash")
        val rootfsOk = rootfsBash.isFile && rootfsBash.canExecute()
        if (!prootOk || !rootfsOk) {
            Log.w(TAG, "marker present but outputs incomplete: proot=$prootOk, rootfsBash=$rootfsOk")
        }
        return prootOk && rootfsOk
    }

    /** Write the staging-complete marker (overwrites any stale content). */
    private fun writeStagedMarker(context: Context) {
        try {
            val marker = getStagedMarker(context)
            marker.writeText("staged\n")
            Log.i(TAG, "Wrote staging marker: ${marker.absolutePath}")
        } catch (e: Exception) {
            Log.w(TAG, "Failed to write staging marker: ${e.message}")
        }
    }

    /** Extract the dsh boot script from assets into the HOME dir (bind-mounted as /root in the sandbox), overwritten every launch. */
    private fun extractBootScript(context: Context) {
        val dest = File(getHomeDir(context), "boot.sh")
        try {
            context.assets.open("$ASSETS_DIR/boot.sh").use { input ->
                FileOutputStream(dest).use { out ->
                    copy(input, out)
                }
            }
            dest.setExecutable(true, false)
            Log.i(TAG, "Extracted boot script to ${dest.absolutePath}")
        } catch (e: IOException) {
            Log.w(TAG, "No boot script in assets, will use Java defaults: ${e.message}")
        }
    }

    /** Extract the dsh start script (bind-mount config) from assets; overwritten every launch. */
    private fun extractStartScript(context: Context) {
        val dest = File(getDshDir(context), "start.sh")
        try {
            context.assets.open("$ASSETS_DIR/start.sh").use { input ->
                FileOutputStream(dest).use { out ->
                    copy(input, out)
                }
            }
            dest.setExecutable(true, false)
            Log.i(TAG, "Extracted start script to ${dest.absolutePath}")
        } catch (e: IOException) {
            Log.w(TAG, "No start script in assets, will use Java defaults: ${e.message}")
        }
    }

    /** Ensure the persistent HOME dir exists (bind-mounted as /root). */
    private fun ensureHome(context: Context) {
        val home = getHomeDir(context)
        if (!home.exists() && !home.mkdirs()) {
            Log.e(TAG, "Cannot create home dir: $home")
        } else if (home.isDirectory) {
            Log.i(TAG, "home dir ready: ${home.absolutePath}")
        }
    }

    /** Ensure proot's scratch dir exists. */
    private fun ensureProotTmp(context: Context) {
        val tmp = getProotTmpDir(context)
        if (!tmp.exists() && !tmp.mkdirs()) {
            Log.e(TAG, "Cannot create proot_tmp dir: $tmp")
        }
    }

    /** Whether proot and a non-empty rootfs are both staged. */
    @JvmStatic
    fun isStaged(context: Context): Boolean {
        val proot = getProotFile(context)
        val rootfs = getRootfsDir(context)
        val prootOk = proot.isFile
        val rootfsOk = rootfs.isDirectory && !rootfs.list().isNullOrEmpty()
        if (!prootOk || !rootfsOk) {
            Log.w(TAG, "isStaged=false: proot(${proot.absolutePath}).isFile=$prootOk" +
                    ", rootfs(${rootfs.absolutePath}).nonEmpty=$rootfsOk")
        }
        return prootOk && rootfsOk
    }

    private fun extractProot(context: Context) {
        val dest = getProotFile(context)
        if (dest.isFile) {
            // Re-assert executability on every launch: files/ may be remounted or
            // the exec bit may have been cleared between runs. Log the outcome so a
            // noexec mount (EACCES on forkAndExec) is distinguishable from a clearable
            // permission-bit problem.
            val ok = dest.setExecutable(true, false)
            val canExec = dest.canExecute()
            Log.i(TAG, "proot already staged: ${dest.absolutePath} (${dest.length()}" +
                    " bytes); setExecutable=$ok, canExecute=$canExec")
            return
        }
        val start = System.currentTimeMillis()
        try {
            context.assets.open("$ASSETS_DIR/$PROOT_ASSET").use { input ->
                FileOutputStream(dest).use { out ->
                    copy(input, out)
                }
            }
            val ok = dest.setExecutable(true, false)
            Log.i(TAG, "Extracted proot to ${dest.absolutePath} (${dest.length()}" +
                    " bytes, ${System.currentTimeMillis() - start} ms); setExecutable=$ok" +
                    ", canExecute=${dest.canExecute()}")
        } catch (e: IOException) {
            Log.e(TAG, "Failed to extract proot", e)
            dest.delete()
        }
    }

    private fun extractRootfs(context: Context) {
        val dest = getRootfsDir(context)
        // Reuse an existing rootfs only when it looks complete AND its bash is
        // actually executable — an older extraction (before permission-bit
        // preservation) leaves /bin/bash without the exec bit, which proot
        // rejects as "not executable". In that case delete and re-extract.
        if (dest.isDirectory && !dest.list().isNullOrEmpty()) {
            val bash = File(dest, "bin/bash")
            if (bash.isFile && bash.canExecute()) {
                Log.i(TAG, "rootfs already extracted and executable: ${dest.absolutePath}")
                return
            }
            Log.w(TAG, "rootfs bash missing/not executable (${bash.absolutePath}" +
                    "); deleting and re-extracting")
            deleteRecursively(dest)
        }
        if (!dest.exists() && !dest.mkdirs()) {
            Log.e(TAG, "Cannot create rootfs dir: $dest")
            return
        }
        val start = System.currentTimeMillis()
        try {
            context.assets.open("$ASSETS_DIR/$ROOTFS_ASSET").use { input ->
                TarExtractor.extract(input, dest)
            }
            Log.i(TAG, "Extracted rootfs to ${dest.absolutePath}" +
                    " (${System.currentTimeMillis() - start} ms)")
        } catch (e: IOException) {
            Log.e(TAG, "Failed to extract rootfs; clearing $dest", e)
            deleteRecursively(dest)
        }
    }

    /** Optionally stage a resolv.conf for DNS inside the sandbox. */
    private fun extractResolvConf(context: Context) {
        val dest = File(getDshDir(context), "resolv.conf")
        if (dest.isFile) {
            return
        }
        try {
            val assets = context.assets.list(ASSETS_DIR)
            val present = assets?.contains("resolv.conf") == true
            if (!present) {
                return // optional asset; nothing to stage.
            }
            context.assets.open("$ASSETS_DIR/resolv.conf").use { input ->
                FileOutputStream(dest).use { out ->
                    copy(input, out)
                }
            }
            Log.i(TAG, "Staged resolv.conf to ${dest.absolutePath}")
        } catch (e: IOException) {
            Log.w(TAG, "Failed to stage resolv.conf: ${e.message}")
        }
    }

    private fun copy(input: InputStream, out: FileOutputStream) {
        val buffer = ByteArray(8192)
        var len = input.read(buffer)
        while (len > 0) {
            out.write(buffer, 0, len)
            len = input.read(buffer)
        }
    }

    private fun deleteRecursively(file: File) {
        if (file.isDirectory) {
            file.listFiles()?.forEach { deleteRecursively(it) }
        }
        file.delete()
    }

    /**
     * Copy the mobile-UI fix assets (mobile.css / inject.js / early-polyfill.js)
     * into `<filesDir>/dsh/mobileuifix/`, idempotently via a `.staged` marker:
     * when the marker and all three files are present, the copy is skipped.
     */
    @JvmStatic
    fun ensureMobileUiStaged(context: Context) {
        val dir = getMobileUiDir(context)
        if (!dir.exists() && !dir.mkdirs()) {
            Log.e(TAG, "Cannot create mobile UI dir: $dir")
            return
        }
        val marker = File(dir, STAGED_MARKER)
        val allPresent = MOBILE_UI_ASSETS.all { File(dir, it).isFile }
        if (marker.isFile && allPresent) {
            return
        }
        for (name in MOBILE_UI_ASSETS) {
            try {
                context.assets.open(name).use { input ->
                    FileOutputStream(File(dir, name)).use { out ->
                        copy(input, out)
                    }
                }
            } catch (e: IOException) {
                Log.w(TAG, "Failed to copy mobile UI asset '$name': ${e.message}")
            }
        }
        try {
            marker.writeText("staged\n")
        } catch (e: Exception) {
            Log.w(TAG, "Failed to write mobile UI marker: ${e.message}")
        }
    }

    /**
     * Read a mobile-UI fix file, preferring the staged copy under
     * `files/dsh/mobileuifix/` and falling back to the bundled assets copy.
     * Returns null when neither is readable.
     */
    @JvmStatic
    fun readMobileUiFile(context: Context, name: String): String? {
        val staged = File(getMobileUiDir(context), name)
        if (staged.isFile) {
            return try {
                staged.readText(Charsets.UTF_8)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to read staged mobile UI file '$name': ${e.message}")
                null
            }
        }
        return try {
            context.assets.open(name).use { input ->
                input.readBytes().toString(Charsets.UTF_8)
            }
        } catch (e: IOException) {
            Log.w(TAG, "Failed to read mobile UI asset '$name': ${e.message}")
            null
        }
    }
}
