package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import android.util.Log

/**
 * Launches DeepSeek Harness inside the staged proot + Linux sandbox.
 *
 * A concrete [PRootRuntime] that specializes the generic sandbox runner for
 * dsh:
 *   - [beforeRun] stages `assets/dsh/startDsh.sh` into the sandbox HOME.
 *   - [sandboxCommand] runs `/root/startDsh.sh` (install Node/dsh, then dsh web).
 *   - [onOutput] detects the `http://127.0.0.1:3080` ready line and fires
 *     [Listener.onDshRunning].
 *
 * All process lifecycle, proot command construction, bind-mount resolution,
 * and stream handling are inherited from [PRootRuntime].
 */
class DshRuntime(
    context: Context,
    private val dshListener: Listener,
) : PRootRuntime(context, dshListener) {

    companion object {
        private const val URL_MARKER = "http://127.0.0.1:3080"
    }

    /** dsh-specific events, extending the generic [PRootRuntime.Listener]. */
    interface Listener : PRootRuntime.Listener {
        fun onDshRunning(url: String)
    }

    override fun beforeRun() {
        DshLoader.ensureStartDshScriptStaged(context)
    }

    override fun sandboxCommand(): List<String> = listOf("/root/startDsh.sh")

    override fun onOutput(line: String, isError: Boolean) {
        if (isError || !line.contains(URL_MARKER)) return
        Log.i("DshRuntime", "detected dsh URL line: $line")
        val idx = line.indexOf(URL_MARKER)
        val url = if (idx >= 0) line.substring(idx).trim() else URL_MARKER
        dshListener.onDshRunning(url)
    }
}
