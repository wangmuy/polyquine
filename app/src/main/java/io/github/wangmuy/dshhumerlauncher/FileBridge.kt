package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import java.io.File

/**
 * Filesystem bridge for the file manager app. All paths are resolved relative to
 * the app's private files directory (`filesDir`) and validated to stay inside
 * it, so the JS side can only touch the app's own sandboxed storage.
 */
object FileBridge {

    /**
     * Resolve a JS-provided relative path against `filesDir`, returning null if
     * the path escapes the sandbox (e.g. contains `..` traversal). Exposed for
     * use by SAF export/import in HummerPageActivity.
     */
    @JvmStatic
    fun resolveFile(context: Context, relPath: String): File? = resolve(context, relPath)

    /**
     * Resolve a JS-provided relative path against `filesDir`, returning null if
     * the path escapes the sandbox (e.g. contains `..` traversal).
     */
    private fun resolve(context: Context, relPath: String): File? {
        val base = context.filesDir.canonicalFile
        val target = File(base, relPath).canonicalFile
        val targetPath = target.path
        val basePath = base.path
        if (targetPath != basePath && !targetPath.startsWith(basePath + File.separator)) {
            return null // path traversal attempt
        }
        return target
    }

    /** List the immediate children of a directory. Returns null on failure. */
    fun listFiles(context: Context, relPath: String): List<Map<String, Any>>? {
        val dir = resolve(context, relPath) ?: return null
        if (!dir.isDirectory) return null
        val children = dir.listFiles() ?: return emptyList()
        val base = context.filesDir.canonicalFile
        return children
            .sortedWith(compareBy({ !it.isDirectory }, { it.name.lowercase() }))
            .map { child ->
                // path is relative to filesDir, so the JS side can pass it back
                // directly to readFile/writeFile.
                val rel = child.canonicalPath.substring(base.path.length + 1)
                mapOf(
                    "name" to child.name,
                    "path" to rel,
                    "isDir" to child.isDirectory
                )
            }
    }

    /** Read a file's content as UTF-8. Returns null on failure. */
    fun readFile(context: Context, relPath: String): String? {
        val file = resolve(context, relPath) ?: return null
        if (!file.isFile) return null
        return try {
            file.readText(Charsets.UTF_8)
        } catch (e: Exception) {
            null
        }
    }

    /** Write content to a file (creating parent dirs). Returns success. */
    fun writeFile(context: Context, relPath: String, content: String): Boolean {
        val file = resolve(context, relPath) ?: return false
        return try {
            file.parentFile?.mkdirs()
            file.writeText(content, Charsets.UTF_8)
            true
        } catch (e: Exception) {
            false
        }
    }
}
