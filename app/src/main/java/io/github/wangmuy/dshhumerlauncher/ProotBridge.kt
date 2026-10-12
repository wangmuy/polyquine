package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import org.mozilla.javascript.Context as RhinoContext
import org.mozilla.javascript.Function
import org.mozilla.javascript.Scriptable
import java.io.File
import java.io.FileOutputStream

/**
 * Host-side bridge that lets a scripted component launch (and manage) a proot
 * sandbox process.
 *
 * Rhino's interpreted mode cannot implement a Java interface or extend a class,
 * so [PRootRuntime]'s per-run callbacks are plain lambdas; this bridge adapts
 * the script's JS functions to those lambdas, marshalling every callback back
 * onto the main thread (the process streams on background threads, but a Rhino
 * [Function] must be invoked where its [RhinoContext] lives).
 *
 * The underlying [PRootRuntime] is parked in [SingletonRegistry] under [key] so
 * a script can enforce "only one of this sandbox ever runs": [start] is a no-op
 * when that runtime is already running, and [isRunning] re-checks it after an
 * Activity has been recreated.
 */
class ProotBridge(
    private val appContext: Context,
    private val cx: RhinoContext,
    private val scope: Scriptable,
) {

    companion object {
        private const val TAG = "ProotBridge"
        /** Singleton-registry key under which the (single) proot runtime lives. */
        const val PROOT_RUNTIME_KEY = "proot-runtime"
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val outputLock = Any()
    private val pendingOutput = StringBuilder()
    private var outputIsError = false
    private var outputFlushScheduled = false

    /** Stage the generated dsh Hummer app's startup script, with asset fallback. */
    fun ensureStartDshStaged() {
        val dest = File(PRootLoader.getHomeDir(appContext), "startDsh.sh")
        dest.parentFile?.mkdirs()
        try {
            val extracted = File(appContext.filesDir, "hummerapps/dsh/startDsh.sh")
            if (extracted.isFile) {
                extracted.inputStream().use { input -> FileOutputStream(dest).use { out -> input.copyTo(out) } }
            } else {
                appContext.assets.open("dsh/startDsh.sh").use { input -> FileOutputStream(dest).use { out -> input.copyTo(out) } }
            }
            dest.setExecutable(true, false)
            Log.i(TAG, "Staged startDsh.sh to ${dest.absolutePath}")
        } catch (e: Exception) {
            Log.w(TAG, "No startDsh.sh available: ${e.message}")
        }
    }

    /** Whether the sandbox process registered under [key] is running. */
    @JvmOverloads
    fun isRunning(key: String = PROOT_RUNTIME_KEY): Boolean =
        SingletonRegistry.get<PRootRuntime>(key)?.isRunning() ?: false

    /** Stop the sandbox process registered under [key]. */
    fun stop(key: String = PROOT_RUNTIME_KEY) {
        SingletonRegistry.get<PRootRuntime>(key)?.stop()
    }

    /**
     * Launch [command] inside the proot sandbox, as a singleton keyed by [key].
     *
     * @param command the argv to run after `/bin/bash` (e.g. `["/root/startDsh.sh"]`).
     * @param onLine  JS function `(line, isError) -> void`, invoked on the main thread.
     * @param onExit  JS function `(code) -> void`, invoked on the main thread.
     */
    @JvmOverloads
    fun start(
        command: Any?,
        onLine: Function,
        onExit: Function,
        key: String = PROOT_RUNTIME_KEY,
    ) {
        val argv = when (command) {
            is List<*> -> command.map { it.toString() }
            is Array<*> -> command.map { it.toString() }
            else -> emptyList()
        }
        val runtime = SingletonRegistry.getOrPut(key) { PRootRuntime(appContext) }
        runtime.start(
            argv,
            onLine = { line, isError ->
                synchronized(outputLock) {
                    pendingOutput.append(line).append('\n')
                    outputIsError = outputIsError || isError
                    if (outputFlushScheduled) return@synchronized
                    outputFlushScheduled = true
                }
                mainHandler.postDelayed({
                    val message: String
                    val messageIsError: Boolean
                    synchronized(outputLock) {
                        message = pendingOutput.toString()
                        messageIsError = outputIsError
                        pendingOutput.setLength(0)
                        outputIsError = false
                        outputFlushScheduled = false
                    }
                    try {
                        // enterContext: onLine may run script code that uses
                        // JavaAdapter, which needs the dx-backed loader installed.
                        val callbackContext = DexGeneratedClassLoader.enterContext(appContext)
                        try {
                            onLine.call(callbackContext, scope, scope, arrayOf(message, messageIsError))
                        } finally {
                            RhinoContext.exit()
                        }
                    } catch (e: Exception) {
                        Log.e(TAG, "onLine callback failed", e)
                    }
                }, 100)
            },
            onExit = { code ->
                mainHandler.post {
                    try {
                        val callbackContext = DexGeneratedClassLoader.enterContext(appContext)
                        try {
                            onExit.call(callbackContext, scope, scope, arrayOf(code))
                        } finally {
                            RhinoContext.exit()
                        }
                    } catch (e: Exception) {
                        Log.e(TAG, "onExit callback failed", e)
                    }
                }
            },
        )
    }
}
