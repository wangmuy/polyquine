package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import android.util.Log
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Launches a command inside the staged proot + Linux sandbox.
 *
 * This is the generic proot-sandbox process runner: it owns the process
 * lifecycle (`process`/`running`/`start`/`stop`/`isRunning`), builds the proot
 * command (binary + flags + bind-mounts from `assets/proot/bind-mounts.sh` +
 * `/linkerconfig` + `resolv.conf`), starts the process, and streams its
 * stdout/stderr until exit.
 *
 * It is a concrete class so that a scripted component (see [ProotBridge]) can
 * launch it: Rhino's interpreted mode cannot implement Java interfaces or
 * extend classes (its `new Interface({...})` / class-extension syntax relies on
 * bytecode generation that ART cannot load), so the per-run customization —
 * *what* runs in the sandbox and *how* output is consumed — is passed as plain
 * lambdas rather than via an abstract subclass or a listener interface.
 *
 * @param context Android context used for staging paths and process launch.
 */
class PRootRuntime(private val context: Context) {

    companion object {
        private const val TAG = "PRootRuntime"
        private const val SCRIPT_BIND_MOUNTS = "bind-mounts.sh"
    }

    private var process: Process? = null
    private val running = AtomicBoolean(false)

    fun isRunning(): Boolean = running.get()

    fun stop() {
        process?.destroy()
        running.set(false)
    }

    /**
     * Launch [sandboxCommand] inside the proot sandbox on a background thread.
     *
     * @param sandboxCommand the argv to run after `/bin/bash` inside the sandbox
     *   (e.g. `["/root/startDsh.sh"]`).
     * @param onLine called once per stdout/stderr line, from the stream-reader
     *   thread (callers must marshal to their own thread if needed).
     * @param onExit called once with the process exit code.
     */
    fun start(
        sandboxCommand: List<String>,
        onLine: (line: String, isError: Boolean) -> Unit,
        onExit: (code: Int) -> Unit,
    ) {
        if (running.get()) return
        Thread({ run(sandboxCommand, onLine, onExit) }, "proot-runtime").start()
    }

    private fun run(
        sandboxCommand: List<String>,
        onLine: (String, Boolean) -> Unit,
        onExit: (Int) -> Unit,
    ) {
        Log.i(TAG, "proot runtime starting")
        try {
            PRootLoader.ensureStaged(context)
            if (!PRootLoader.isStaged(context)) {
                Log.e(TAG, "proot sandbox is not staged")
                onLine("proot sandbox is not staged (missing proot or rootfs under assets/proot)", true)
                onExit(-1)
                return
            }
            if (!startShell(sandboxCommand, onLine, onExit)) return
            running.set(true)
        } catch (e: Exception) {
            Log.e(TAG, "proot runtime failed", e)
            onLine("proot runtime failed: ${e.message}", true)
            onExit(-1)
        }
    }

    private fun startShell(
        sandboxCommand: List<String>,
        onLine: (String, Boolean) -> Unit,
        onExit: (Int) -> Unit,
    ): Boolean {
        return try {
            val proot = PRootLoader.getProotFile(context)
            val rootfs = PRootLoader.getRootfsDir(context)
            val homeDir = PRootLoader.getHomeDir(context)
            val prootTmp = PRootLoader.getProotTmpDir(context)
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

            val bindScript = File(PRootLoader.getProotDir(context), SCRIPT_BIND_MOUNTS)
            if (bindScript.isFile) {
                val lines = java.nio.file.Files.readAllLines(bindScript.toPath())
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
            // in the command list (bind-mounts.sh may already have them).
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
                val resolv = File(PRootLoader.getProotDir(context), "resolv.conf")
                if (resolv.isFile) {
                    command.add("-b"); command.add("${resolv.absolutePath}:/etc/resolv.conf")
                }
            }

            command.add("/bin/bash")
            command.addAll(sandboxCommand)

            pb.command(command)
            pb.directory(context.filesDir)

            Log.i(TAG, "proot command: ${join(command)}")
            val started = pb.start()
            process = started
            readStream(started.inputStream, false, onLine)
            readStream(started.errorStream, true, onLine)
            watchExit(onExit)
            onLine("proot shell started", false)
            Log.i(TAG, "proot shell started")
            true
        } catch (e: Exception) {
            onLine("Failed to start proot shell: ${e.message}", true)
            Log.e(TAG, "Failed to start proot shell", e)
            onExit(-1)
            false
        }
    }

    private fun readStream(stream: java.io.InputStream, isError: Boolean, onLine: (String, Boolean) -> Unit) {
        Thread({
            try {
                BufferedReader(InputStreamReader(stream)).use { reader ->
                    var line = reader.readLine()
                    while (line != null) {
                        // Strip a trailing carriage return (apt/debian progress
                        // output uses \r); the listener logs/streams it once.
                        val clean = line.trimEnd('\r')
                        onLine(clean, isError)
                        line = reader.readLine()
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "sandbox stream closed: ${e.message}")
            }
        }, "proot-stdout").start()
    }

    private fun watchExit(onExit: (Int) -> Unit) {
        Thread({
            try {
                val code = process?.waitFor() ?: return@Thread
                running.set(false)
                Log.i(TAG, "proot shell exited with code $code")
                onExit(code)
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }, "proot-exit-watch").start()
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
     * Parse a single BIND entry from the bind-mounts.sh array: strip quotes, expand
     * placeholders, and add the resulting `-b <target>` pair to the command list.
     */
    private fun processBindEntry(raw: String, command: MutableList<String>) {
        var target = raw.trim().replaceFirst("^\"?".toRegex(), "").replaceFirst("\"?\\s*\\)?\\s*$".toRegex(), "").trim()
        if (target.isEmpty()) return

        target = target.replace("{{HOME}}", PRootLoader.getHomeDir(context).absolutePath)
        val resolvFile = File(PRootLoader.getProotDir(context), "resolv.conf")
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
}
