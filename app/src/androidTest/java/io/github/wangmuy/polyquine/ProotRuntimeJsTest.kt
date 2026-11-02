package io.github.wangmuy.polyquine

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Regression test for the **script-side** proot runtime:
 * `hummerapp-src/proot/lib/ProotRuntime.js` + `lib/TarHelper.js`.
 *
 * These replace the host-side Kotlin `PRootLoader` / `PRootRuntime` /
 * `TarExtractor`, so the launcher's `src/main` keeps only the Hummer loader and
 * the Rhino scripted-component framework.
 *
 * The tar extractor is the risky part (hand-rolled, no commons-compress), and it
 * is also where an extracted rootfs can silently lose the executable bits that
 * proot requires — hence the explicit assertions on `bin/bash` being executable.
 * Runs on device because it needs the real assets and filesystem.
 */
@RunWith(AndroidJUnit4::class)
class ProotRuntimeJsTest {

    private lateinit var appContext: Context

    @Before
    fun setUp() {
        appContext = InstrumentationRegistry.getInstrumentation().targetContext
    }

    /** The proot app's extracted library, falling back to the packaged assets. */
    private fun libSource(name: String): String {
        val extracted = File(appContext.filesDir, "apps/proot/lib/$name")
        if (extracted.isFile) return extracted.readText(Charsets.UTF_8)

        val entryName = "lib/$name"
        val found = java.util.concurrent.atomic.AtomicReference<String>()
        appContext.assets.open("hummerapps/proot.zip").use { input ->
            java.util.zip.ZipInputStream(input).use { zis ->
                var entry = zis.nextEntry
                while (entry != null) {
                    if (entry.name == entryName) {
                        found.set(zis.readBytes().toString(Charsets.UTF_8))
                        break
                    }
                    entry = zis.nextEntry
                }
            }
        }
        return found.get() ?: throw AssertionError("$entryName not found in proot.zip")
    }

    /**
     * Evaluate [script] with both proot libraries in scope, mirroring how
     * `ScriptExecutor` evaluates the `lib` directory before a component script.
     */
    private fun eval(script: String, timeoutSec: Long = 120): String {
        val ref = AtomicReference<String>()
        val latch = CountDownLatch(1)
        val cx = org.mozilla.javascript.Context.enter()
        try {
            cx.setInterpretedMode(true)
            cx.languageVersion = org.mozilla.javascript.Context.VERSION_ES6
            DexGeneratedClassLoader.install(cx, appContext)
            val scope = cx.initStandardObjects(null, true)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "appContext", appContext)
            // `ProotRuntime` reaches the process registry through this helper, so no script has
            // to spell out the application id. Injected here because this scope is built by
            // hand; the real one gets it from `ScriptExecutor`.
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "HostRefs", HostRefs)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "resultRef", ref)
            org.mozilla.javascript.ScriptableObject.putProperty(scope, "done", latch)
            // Alphabetical order, as ScriptExecutor does: TarHelper before ProotRuntime.
            cx.evaluateString(scope, libSource("TarHelper.js"), "TarHelper.js", 1, null)
            cx.evaluateString(scope, libSource("ProotRuntime.js"), "ProotRuntime.js", 1, null)
            cx.evaluateString(scope, script, "proot-runtime-test", 1, null)
        } catch (t: Throwable) {
            ref.set("THREW: $t")
            latch.countDown()
        } finally {
            org.mozilla.javascript.Context.exit()
        }
        assertTrue("timed out", latch.await(timeoutSec, TimeUnit.SECONDS))
        return ref.get() ?: "(no result)"
    }

    @Test
    fun librariesLoadAndExposeApi() {
        val out = eval(
            """
            resultRef.set("tar=" + typeof TarHelper.extract
                + " staged=" + typeof ProotRuntime.ensureStaged
                + " start=" + typeof ProotRuntime.start
                + " dir=" + ProotRuntime.getProotDir(appContext).getName());
            done.countDown();
            "ok";
            """.trimIndent(),
            20,
        )
        println("proot lib api: $out")
        assertTrue("API missing: $out", out.contains("tar=function") && out.contains("start=function"))
    }

    /**
     * `getAssetRoot` points at the **extracted** app directory, so the small
     * assets (the proot binary, bind-mounts.sh, resolv.conf) are readable from
     * disk.
     *
     * Note what is deliberately absent: `rootfstargz` is declared in the app
     * manifest's `"stream"` array, so it is **never extracted** — the ~28 MB
     * archive is read straight out of the APK's zip entry and immediately turned
     * into `files/proot/rootfs`. An earlier version of this test asserted it was
     * a file under the asset root, which was true before that refactor and has
     * been wrong ever since.
     */
    @Test
    fun assetRootResolvesToExtractedApp() {
        val out = eval(
            """
            var root = ProotRuntime.getAssetRoot(appContext);
            var proot = new java.io.File(root, "proot");
            var rootfsTarball = new java.io.File(root, "rootfstargz");
            resultRef.set("root=" + root.getAbsolutePath()
                + " proot=" + proot.isFile() + ":" + proot.length()
                + " tarballExtracted=" + rootfsTarball.isFile());
            done.countDown();
            "ok";
            """.trimIndent(),
            20,
        )
        println("asset root: $out")
        assertTrue("proot binary not found in app assets: $out", out.contains("proot=true:"))
        assertTrue(
            "rootfstargz must NOT be extracted (it is streamed from the APK zip): $out",
            out.contains("tarballExtracted=false"),
        )
    }

    /**
     * The streamed archive must still be reachable through the zip, since that is
     * the only route left once extraction stops applying to it. Without this, the
     * missing tarball would only show up as a staging failure much later.
     */
    @Test
    fun rootfsTarballIsReadableFromTheApkZip() {
        val out = eval(
            """
            var zis = new java.util.zip.ZipInputStream(
                appContext.getAssets().open("hummerapps/proot.zip"));
            var found = false, size = 0;
            var e = zis.getNextEntry();
            while (e != null) {
                if (String(e.getName()) === "assets/proot/rootfstargz") {
                    found = true;
                    // Drain to learn the uncompressed size, as staging does.
                    var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
                    var n; while ((n = zis.read(buf)) > 0) size += n;
                    break;
                }
                e = zis.getNextEntry();
            }
            zis.close();
            resultRef.set("found=" + found + " size=" + size);
            done.countDown();
            "ok";
            """.trimIndent(),
            120,
        )
        println("streamed rootfs: $out")
        assertTrue("rootfstargz missing from the APK zip: $out", out.contains("found=true"))
        assertTrue(
            "rootfstargz looks truncated: $out",
            Regex("size=(\\d+)").find(out)?.groupValues?.get(1)?.toLongOrNull()?.let { it > 1_000_000 } == true,
        )
    }

    /** The full staging path: extract proot, untar the rootfs, set exec bits. */
    @Test
    fun ensureStagedExtractsRootfsWithExecutableBash() {
        // Start clean so the extraction actually runs rather than short-circuiting.
        val prootDir = File(appContext.filesDir, "proot")
        prootDir.deleteRecursively()

        val out = eval(
            """
            var ctx = appContext;
            ProotRuntime.ensureStaged(ctx);
            var bash = new java.io.File(ProotRuntime.getProotDir(ctx), "rootfs/bin/bash");
            var proot = new java.io.File(ProotRuntime.getProotDir(ctx), "proot");
            var rootfs = new java.io.File(ProotRuntime.getProotDir(ctx), "rootfs");
            var top = rootfs.list();
            resultRef.set("proot=" + proot.isFile() + ":" + proot.canExecute()
                + " bash=" + bash.isFile() + ":" + bash.canExecute()
                + " entries=" + (top == null ? -1 : top.length)
                + " fullyStaged=" + ProotRuntime.isFullyStaged(ctx));
            done.countDown();
            "ok";
            """.trimIndent(),
            timeoutSec = 600,
        )
        println("staging: $out")
        assertTrue("proot binary not staged/executable: $out", out.contains("proot=true:true"))
        assertTrue("rootfs bash not extracted/executable: $out", out.contains("bash=true:true"))
        assertTrue("staging not marked complete: $out", out.contains("fullyStaged=true"))
    }

    /**
     * The real end-to-end check: boot the sandbox and read its output through the
     * script callbacks. Uses a shell builtin so it does not depend on the dsh
     * payload.
     */
    @Test
    fun startRunsCommandInsideSandbox() {
        if (!File(appContext.filesDir, "proot/rootfs/bin/bash").isFile) {
            println("rootfs not staged (run the staging test first); skipping")
            return
        }
        val out = eval(
            """
            ProotRuntime.start(appContext, ["-c", "echo sandbox-ok; id -u"],
                function(line, isError) {
                    if (!isError && line.indexOf("sandbox-ok") >= 0) {
                        resultRef.set("out=" + line);
                    }
                    if (!isError && line.indexOf("sandbox-ok") < 0 && line.length > 0
                            && line.indexOf("proot") < 0 && resultRef.get() == null) {
                        resultRef.set("uid=" + line);
                    }
                },
                function(code) {
                    done.countDown();
                });
            "started";
            """.trimIndent(),
            timeoutSec = 180,
        )
        println("sandbox run: $out")
        assertTrue("sandbox did not run the command: $out", out.contains("sandbox-ok"))
    }

    /**
     * The Android-command shim must redirect **both** stdin and stdout, and scope
     * `pm` to our user.
     *
     * These behaviours live in a shell script generated **inside the guest**, so no
     * Kotlin assertion can see them, and each was found only by running the real
     * session. Every one of them was a bug at some point:
     *
     *  - no stdin redirect -> "Failure calling service ... Failed transaction".
     *  - no stdout redirect -> **the same failure**, and this is the subtle one.
     *    `am`/`pm` exec `cmd`, which hands its stdout to the system service over
     *    binder; a PTY or pipe fd makes that transaction fail while a regular file
     *    succeeds. Measured with the shim on PATH and the command typed at a prompt:
     *    stdin-only shim exits 2, stdout-to-file-then-relay exits 0. Redirecting
     *    stdin alone looks sufficient and is not.
     *  - no `--user 0` -> "Shell does not have permission to access user 666" on
     *    this device, whose current user is vivo XSpace rather than 0.
     *
     * This checks the **generated file**, not a copy of the logic: it is the exact
     * artifact the guest executes, and the risk here is in the `printf` escaping
     * that builds it rather than in the logic itself.
     *
     * Skips when the file is absent: it only exists after an interactive session has
     * been started with the toggle on, which is device state rather than something
     * this test should force.
     */
    @Test
    fun generatedAndroidWrapperRedirectsStreamsAndScopesPm() {
        val wrapper = File(appContext.filesDir, "proot/rootfs/usr/local/bin/hm-wrapper")
        if (!wrapper.isFile) {
            println("hm-wrapper not generated yet (start a TUI session with Android " +
                "commands on); skipping")
            return
        }
        val src = wrapper.readText(Charsets.UTF_8)
        println("generated wrapper:\n$src")

        assertTrue("must redirect stdin, or am/pm fail from a PTY: $src",
            src.contains("< /dev/null"))
        // The stdout relay is what actually fixes `pm list packages` at a prompt.
        assertTrue("must redirect the command's stdout to a regular file: $src",
            src.contains("> \"\$__hm_out\""))
        assertTrue("must relay that file back to the terminal: $src",
            src.contains("cat \"\$__hm_out\""))
        assertTrue("must not leak the temp file", src.contains("rm -f \"\$__hm_out\""))
        assertTrue("must preserve the command's exit code", src.contains("exit \$__hm_rc"))
        assertTrue("must append --user 0, or pm hits the vivo XSpace user: $src",
            src.contains("--user 0"))
        // `--user` is a per-subcommand option, so prefixing it is rejected.
        assertTrue("must not place --user before the subcommand: $src",
            !src.contains("pm --user"))
        assertTrue("must dispatch on the invoked name (symlink-safe)", src.contains("0##*/"))

        // `exec` would replace the shell and skip the relay entirely.
        assertTrue("must not exec, or the relay never runs: $src",
            !src.contains("exec /system/bin/"))

        for (name in listOf("am", "pm", "cmd", "dumpsys")) {
            val link = File(appContext.filesDir, "proot/rootfs/usr/local/bin/$name")
            assertTrue("$name shim missing; /system/bin would win instead", link.exists())
        }
    }
}
