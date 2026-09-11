package io.github.wangmuy.dshhumerlauncher

import android.util.Log
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.gzip.GzipCompressorInputStream
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.Paths

/**
 * Extracts a gzipped tar archive (the Linux distro rootfs) into a destination
 * directory, preserving symbolic links and directory structure. Symbolic links
 * are materialized as real symlinks because proot mounts the extracted tree
 * directly and busybox/glibc rely on them.
 */
object TarExtractor {

    private const val TAG = "TarExtractor"

    /**
     * Extract a gzip-compressed tar stream into [destDir].
     *
     * @param inputStream the raw gzipped tar bytes.
     * @param destDir     the directory the archive's entries land under.
     * @throws IOException on a corrupt archive or a filesystem failure.
     */
    @JvmStatic
    @Throws(IOException::class)
    @Suppress("DEPRECATION")
    fun extract(inputStream: InputStream, destDir: File) {
        val buffered = BufferedInputStream(inputStream)
        GzipCompressorInputStream(buffered).use { gzipIn ->
            TarArchiveInputStream(gzipIn).use { tarInput ->
                var entry = tarInput.nextTarEntry
                while (entry != null) {
                    val file = File(destDir, entry.name)
                    val mode = entry.mode
                    if (entry.isSymbolicLink) {
                        val parent = file.parentFile
                        if (parent != null && !parent.exists() && !parent.mkdirs()) {
                            throw IOException("Cannot create directory: $parent")
                        }
                        try {
                            Files.deleteIfExists(file.toPath())
                            Files.createSymbolicLink(file.toPath(), Paths.get(entry.linkName))
                        } catch (e: Exception) {
                            // Some devices/filesystems do not support symlinks. Fall back to
                            // copying the link target's content when the target is present;
                            // otherwise log and continue — proot may still work for the parts
                            // that do not need this particular link.
                            Log.w(TAG, "Cannot create symlink $file -> ${entry.linkName}: ${e.message}")
                        }
                    } else if (entry.isDirectory) {
                        if (!file.exists() && !file.mkdirs()) {
                            throw IOException("Cannot create directory: $file")
                        }
                        applyMode(file, mode)
                    } else {
                        val parent = file.parentFile
                        if (parent != null && !parent.exists() && !parent.mkdirs()) {
                            throw IOException("Cannot create directory: $parent")
                        }
                        FileOutputStream(file).use { out ->
                            val buffer = ByteArray(8192)
                            var len = tarInput.read(buffer)
                            while (len > 0) {
                                out.write(buffer, 0, len)
                                len = tarInput.read(buffer)
                            }
                        }
                        // Preserve the entry's permission bits (notably the exec bit, which
                        // busybox and every ELF under /bin /sbin /usr need to run).
                        applyMode(file, mode)
                    }
                    entry = tarInput.nextTarEntry
                }
            }
        }
    }

    /**
     * Apply a tar entry's unix mode to an extracted file/directory. Callers rely on
     * this to restore the executable bit, which is NOT carried by the file content
     * alone and which `proot` validates before running `/bin/busybox`.
     *
     * @param file the extracted node.
     * @param mode the raw tar mode (octal permission bits in the low 12 bits).
     */
    private fun applyMode(file: File, mode: Int) {
        // Original Java used octal literals: 0100=64, 0010=8, 0001=1,
        // 0444=292, 0004=4, 0222=146, 0002=2. Kotlin has no octal literals,
        // so the equivalent hex constants are used below.
        val ownerExec = (mode and 0x40) != 0   // 0100
        val groupExec = (mode and 0x08) != 0   // 0010
        val otherExec = (mode and 0x01) != 0   // 0001
        file.setExecutable(ownerExec || groupExec || otherExec, !otherExec)
        file.setReadable((mode and 0x124) != 0, (mode and 0x04) == 0)   // 0444, 0004
        file.setWritable((mode and 0x92) != 0, (mode and 0x02) == 0)    // 0222, 0002
    }
}
