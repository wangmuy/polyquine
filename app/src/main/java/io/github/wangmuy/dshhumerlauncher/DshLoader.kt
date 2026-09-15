package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream

/**
 * Stages the DeepSeek Harness-specific files that sit on top of the proot
 * sandbox (staged by [PRootLoader]):
 *
 *   - `startDsh.sh` — the in-sandbox script that installs Node/dsh and boots
 *     `dsh web`. Written into `files/proot_home/` (bind-mounted as `/root`).
 *   - `files/dsh/mobileuifix/` — the mobile-UI fix assets (`mobile.css`,
 *     `inject.js`, `early-polyfill.js`) injected into the dsh WebView.
 *
 * The proot sandbox mechanics (binary, rootfs, bind-mount `bind-mounts.sh`,
 * staging marker, and the persistent HOME) are owned by [PRootLoader].
 */
object DshLoader {

    private const val TAG = "DshLoader"

    /** Assets directory holding the bundled dsh-specific files (startDsh.sh). */
    const val ASSETS_DIR = "dsh"

    /** in-sandbox boot script asset name. */
    const val START_DSH_ASSET = "startDsh.sh"

    /** Directory name under filesDir that holds the dsh app assets. */
    const val DSH_DIR = "dsh"

    /** Directory name under filesDir/dsh holding the mobile-UI fix files. */
    const val MOBILE_UI_DIR = "mobileuifix"

    /** Asset file names copied into MOBILE_UI_DIR for the DSH WebView. */
    val MOBILE_UI_ASSETS = listOf("mobile.css", "inject.js", "early-polyfill.js")

    /** `<filesDir>/dsh`. */
    @JvmStatic
    fun getDshDir(context: Context): File = File(context.filesDir, DSH_DIR)

    /** `<filesDir>/dsh/mobileuifix` — the mobile-UI fix files directory. */
    @JvmStatic
    fun getMobileUiDir(context: Context): File =
        File(getDshDir(context), MOBILE_UI_DIR)

    /**
     * Extract the dsh start script from assets into the HOME dir (bind-mounted
     * as /root in the sandbox), overwritten every launch.
     */
    @JvmStatic
    fun ensureStartDshScriptStaged(context: Context) {
        val dest = File(PRootLoader.getHomeDir(context), START_DSH_ASSET)
        try {
            context.assets.open("$ASSETS_DIR/$START_DSH_ASSET").use { input ->
                FileOutputStream(dest).use { out ->
                    copy(input, out)
                }
            }
            dest.setExecutable(true, false)
            Log.i(TAG, "Extracted startDsh script to ${dest.absolutePath}")
        } catch (e: IOException) {
            Log.w(TAG, "No startDsh script in assets, will use Java defaults: ${e.message}")
        }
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
        val marker = File(dir, ".staged")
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

    private fun copy(input: InputStream, out: FileOutputStream) {
        val buffer = ByteArray(8192)
        var len = input.read(buffer)
        while (len > 0) {
            out.write(buffer, 0, len)
            len = input.read(buffer)
        }
    }
}
