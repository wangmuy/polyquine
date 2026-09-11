package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import android.util.Log
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Launches DeepSeek Harness inside the staged proot + Linux sandbox.
 * Two scripts in assets/proot/ drive the sandbox:
 *   - start.sh: defines bind-mounts (#BIND: lines); Kotlin reads only those.
 *   - boot.sh: runs inside the sandbox (install Node/dsh, then dsh web).
 */
class DshRuntime(private val context: Context, private val listener: Listener) {

    companion object {
        private const val TAG = "DshRuntime"
        private const val URL_MARKER = "http://127.0.0.1:3080"
        private const val SCRIPT_START = "start.sh"
        private const val SCRIPT_BOOT = "boot.sh"
    }

    interface Listener {
        fun onLog(line: String)
        fun onDshRunning(url: String)
        fun onExit(code: Int)
    }

    private var process: Process? = null
    private val running = AtomicBoolean(false)

    fun isRunning(): Boolean = running.get()

    fun start() {
        if (running.get()) return
        Thread({ runBoot() }, "dsh-boot").start()
    }

    private fun runBoot() {
        Log.i(TAG, "DSH boot starting")
        try {
            DshLoader.ensureStaged(context)
            if (!DshLoader.isStaged(context)) {
                Log.e(TAG, "DSH sandbox is not staged")
                listener.onLog("DSH sandbox is not staged (missing proot or rootfs under assets/proot)")
                listener.onExit(-1)
                return
            }
            val bootScript = File(DshLoader.getHomeDir(context), SCRIPT_BOOT)
            if (!bootScript.isFile) {
                Log.e(TAG, "DSH boot script missing: ${bootScript.absolutePath}")
                listener.onLog("DSH boot script missing: ${bootScript.absolutePath}")
                listener.onExit(-1)
                return
            }
            if (!startShell(bootScript)) return
            running.set(true)
        } catch (e: Exception) {
            Log.e(TAG, "DSH boot failed", e)
            listener.onLog("DSH boot failed: ${e.message}")
            listener.onExit(-1)
        }
    }

    @Suppress("UNUSED_PARAMETER")
    private fun startShell(bootScript: File): Boolean {
        return try {
            val proot = DshLoader.getProotFile(context)
            val rootfs = DshLoader.getRootfsDir(context)
            val homeDir = DshLoader.getHomeDir(context)
            val prootTmp = DshLoader.getProotTmpDir(context)
            if (!prootTmp.exists()) prootTmp.mkdirs()

            val pb = ProcessBuilder().redirectErrorStream(false)
            pb.environment()["PATH"] = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/system/bin"
            pb.environment()["HOME"] = "/root"
            pb.environment()["PROOT_TMP_DIR"] = prootTmp.absolutePath
            pb.environment()["TMPDIR"] = "/tmp"
            pb.environment()["DEBIAN_FRONTEND"] = "noninteractive"
            pb.environment().remove("LD_PRELOAD")
            val bootClassPath = getBootClassPath()
            if (!bootClassPath.isNullOrEmpty()) {
                pb.environment()["BOOTCLASSPATH"] = bootClassPath
            }

            val command = ArrayList<String>()
            command.add(proot.absolutePath)
            command.add("--link2symlink")
            command.add("-r")
            command.add(rootfs.absolutePath)
            command.add("-0")
            command.add("-w")
            command.add("/root")

            val startScript = File(DshLoader.getDshDir(context), SCRIPT_START)
            if (startScript.isFile) {
                val lines = java.nio.file.Files.readAllLines(startScript.toPath())
                var inBindBlock = false
                for (line in lines) {
                    val trimmed = line.trim()
                    if (trimmed.isEmpty() || trimmed.startsWith("#")) continue

                    if (!inBindBlock && (trimmed.startsWith("BIND=(") || trimmed.startsWith("BIND+=("))) {
                        inBindBlock = true
                        // Also extract a bind entry that starts on the same line after '('
                        val afterParen = trimmed.replaceFirst("^BIND\\+?=\\(\\s*\"?".toRegex(), "")
                        if (!afterParen.startsWith(")") && afterParen.isNotEmpty()) {
                            processBindEntry(afterParen, command)
                        }
                        continue
                    }

                    if (!inBindBlock) continue

                    if (trimmed == ")") {
                        inBindBlock = false
                        continue
                    }

                    processBindEntry(trimmed, command)
                }
            } else {
                command.add("-b"); command.add("/dev")
                command.add("-b"); command.add("/proc")
                command.add("-b"); command.add("/sys")
                command.add("-b"); command.add("${homeDir.absolutePath}:/root")
            }

            // Conditionally add /linkerconfig and resolv.conf only when not already
            // in the command list (start.sh may already have them).
            var hasLinker = false
            var hasResolv = false
            for (arg in command) {
                if (arg == "/linkerconfig") hasLinker = true
                if (arg.contains("/etc/resolv.conf")) hasResolv = true
            }
            if (!hasLinker) {
                val linkerconfig = File("/linkerconfig")
                if (linkerconfig.isDirectory) {
                    command.add("-b"); command.add("/linkerconfig")
                }
            }
            if (!hasResolv) {
                val resolv = File(DshLoader.getDshDir(context), "resolv.conf")
                if (resolv.isFile) {
                    command.add("-b"); command.add("${resolv.absolutePath}:/etc/resolv.conf")
                }
            }

            command.add("/bin/bash")
            command.add("/root/boot.sh")

            pb.command(command)
            pb.directory(context.filesDir)

            Log.i(TAG, "proot command: ${join(command)}")
            val started = pb.start()
            process = started
            readStream(started.inputStream, false)
            readStream(started.errorStream, true)
            watchExit()
            listener.onLog("proot shell started")
            Log.i(TAG, "proot shell started")
            true
        } catch (e: Exception) {
            listener.onLog("Failed to start proot shell: ${e.message}")
            Log.e(TAG, "Failed to start proot shell", e)
            listener.onExit(-1)
            false
        }
    }

    private fun readStream(stream: java.io.InputStream, isError: Boolean) {
        Thread({
            try {
                BufferedReader(InputStreamReader(stream)).use { reader ->
                    var line = reader.readLine()
                    while (line != null) {
                        // Strip a trailing carriage return (apt/debian progress
                        // output uses \r); the listener logs/streams it once.
                        val clean = line.trimEnd('\r')
                        if (isError) {
                            listener.onLog("[err] $clean")
                        } else {
                            listener.onLog(clean)
                            if (clean.contains(URL_MARKER)) {
                                Log.i(TAG, "detected dsh URL line: $clean")
                                val idx = clean.indexOf(URL_MARKER)
                                val url = if (idx >= 0) clean.substring(idx).trim() else URL_MARKER
                                listener.onDshRunning(url)
                            }
                        }
                        line = reader.readLine()
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "sandbox stream closed: ${e.message}")
            }
        }, "dsh-stdout").start()
    }

    private fun watchExit() {
        Thread({
            try {
                val code = process?.waitFor() ?: return@Thread
                running.set(false)
                Log.i(TAG, "proot shell exited with code $code")
                listener.onExit(code)
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }, "dsh-exit-watch").start()
    }

    private fun join(args: List<String>): String {
        val sb = StringBuilder()
        for (arg in args) {
            if (sb.isNotEmpty()) sb.append(' ')
            if (arg.contains(" ")) sb.append('"').append(arg).append('"')
            else sb.append(arg)
        }
        return sb.toString()
    }

    /**
     * Parse a single BIND entry from the start.sh array: strip quotes, expand
     * placeholders, and add the resulting `-b <target>` pair to the
     * command list.
     */
    private fun processBindEntry(raw: String, command: MutableList<String>) {
        var target = raw.trim().replaceFirst("^\"?".toRegex(), "").replaceFirst("\"?\\s*\\)?\\s*$".toRegex(), "").trim()
        if (target.isEmpty()) return

        target = target.replace("{{HOME}}", DshLoader.getHomeDir(context).absolutePath)
        val resolvFile = File(DshLoader.getDshDir(context), "resolv.conf")
        if (resolvFile.isFile) {
            target = target.replace("{{RESOLV}}", resolvFile.absolutePath)
        }
        if (target.startsWith("{{") && target.endsWith("}}")) {
            Log.w(TAG, "skipping unresolved BIND entry: $target")
            return
        }

        command.add("-b")
        command.add(target)
    }

    private fun getBootClassPath(): String? {
        return try {
            val p = ProcessBuilder("sh", "-c", "echo \$BOOTCLASSPATH").start()
            BufferedReader(InputStreamReader(p.inputStream)).use { reader ->
                val line = reader.readLine()
                val code = p.waitFor()
                if (code == 0 && !line.isNullOrEmpty()) {
                    Log.i(TAG, "BOOTCLASSPATH=$line")
                    line
                } else {
                    null
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "getBootClassPath failed: ${e.message}")
            null
        }
    }

    fun stop() {
        process?.destroy()
        running.set(false)
    }
}
