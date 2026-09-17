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
 *
 * The proot sandbox mechanics (binary, rootfs, bind-mount `bind-mounts.sh`,
 * staging marker, and the persistent HOME) are owned by [PRootLoader]. The
 * mobile-UI fix assets are handled by [WebViewBridge] (the scripted WebView
 * component's host bridge).
 */
object DshLoader {

    private const val TAG = "DshLoader"

    /** Assets directory holding the bundled dsh-specific files (startDsh.sh). */
    const val ASSETS_DIR = "dsh"

    /** in-sandbox boot script asset name. */
    const val START_DSH_ASSET = "startDsh.sh"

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

    private fun copy(input: InputStream, out: FileOutputStream) {
        val buffer = ByteArray(8192)
        var len = input.read(buffer)
        while (len > 0) {
            out.write(buffer, 0, len)
            len = input.read(buffer)
        }
    }
}
