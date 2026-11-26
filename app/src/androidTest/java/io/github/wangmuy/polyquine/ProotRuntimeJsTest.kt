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
        val extracted = File(appContext.filesDir, "polyapps/proot/lib/$name")
        if (extracted.isFile) return extracted.readText(Charsets.UTF_8)

        val entryName = "lib/$name"
        val found = java.util.concurrent.atomic.AtomicReference<String>()
        appContext.assets.open("polyapps/proot.zip").use { input ->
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
     * The proot app's library names, sorted as `ScriptExecutor` sorts them.
     *
     * Read from the APK zip rather than listed by hand, so adding a library cannot leave these tests
     * loading a subset of what production loads.
     */
    private fun libNames(): List<String> {
        val names = mutableListOf<String>()
        appContext.assets.open("polyapps/proot.zip").use { input ->
            java.util.zip.ZipInputStream(input).use { zis ->
                var entry = zis.nextEntry
                while (entry != null) {
                    val n = entry.name
                    if (n.startsWith("lib/") && n.endsWith(".js") && n.count { it == '/' } == 1) {
                        names.add(n.removePrefix("lib/"))
                    }
                    entry = zis.nextEntry
                }
            }
        }
        check(names.isNotEmpty()) { "no libraries found in proot.zip" }
        return names.sorted()
    }

    /**
     * Evaluate [script] with every proot library in scope, mirroring how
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
            // Every library, in alphabetical order, exactly as `ScriptExecutor` does it.
            //
            // Hard-coding the list here is what broke when `StagingLock.js` was added: production loads the
            // whole directory, so it worked on device while these tests failed with
            // `ReferenceError: "StagingLock" 未定义`. Enumerating the directory keeps the test on the same
            // contract as the thing it is testing.
            for (name in libNames()) {
                cx.evaluateString(scope, libSource(name), name, 1, null)
            }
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
     * `getAssetRoot` resolves to the extracted app directory, and the binaries are **absent** from it.
     *
     * Both used to live here: `proot` as an extracted file and `rootfstargz` as a streamed zip entry. Both
     * are downloaded now, and neither being present is the contract worth pinning — a re-added binary would
     * silently restore 30 MB of APK.
     *
     * The hand-written files must still resolve, because they are what the asset root is *for* now, and
     * because `extractBindMounts` reads one of them.
     */
    @Test
    fun assetRootHoldsOnlyTheHandWrittenFiles() {
        val out = eval(
            """
            var root = ProotRuntime.getAssetRoot(appContext);
            var proot = new java.io.File(root, "proot");
            var rootfsTarball = new java.io.File(root, "rootfstargz");
            var bindMounts = new java.io.File(root, "bind-mounts.sh");
            resultRef.set("root=" + root.getAbsolutePath()
                + " proot=" + proot.isFile()
                + " tarball=" + rootfsTarball.isFile()
                + " bindMounts=" + bindMounts.isFile());
            done.countDown();
            "ok";
            """.trimIndent(),
            20,
        )
        println("asset root: $out")
        assertTrue(
            "proot must NOT be packaged (downloaded instead, see ProotRuntime.PROOT_URL): $out",
            out.contains("proot=false"),
        )
        assertTrue(
            "rootfstargz must NOT be packaged (downloaded instead, see ProotRuntime.ROOTFS_URL): $out",
            out.contains("tarball=false"),
        )
        assertTrue("bind-mounts.sh must still resolve from the asset root: $out", out.contains("bindMounts=true"))
    }

    /**
     * The rootfs must **not** be packaged any more, and the download URL must be a plain HTTPS URL.
     *
     * This replaces a test that asserted the opposite: the tarball used to be read out of
     * `polyapps/proot.zip`, and that is exactly what was removed to take the APK from 48.4 MB to 16.6 MB.
     * The contract that still matters is the inverse — a re-packaged rootfs would silently bring the 27 MB
     * back, and nothing else would notice.
     */
    @Test
    fun rootfsIsNotPackagedAndTheSourceIsHttps() {
        val out = eval(
            """
            var zis = new java.util.zip.ZipInputStream(
                appContext.getAssets().open("polyapps/proot.zip"));
            var found = false;
            var e = zis.getNextEntry();
            while (e != null) {
                if (String(e.getName()) === "assets/proot/rootfstargz") { found = true; break; }
                e = zis.getNextEntry();
            }
            zis.close();
            // The proot binary must not be in the zip either. Both are downloaded now; a re-packaged copy
            // of either silently undoes the size reduction, and nothing else would notice.
            var prootInZip = false;
            var zis2 = new java.util.zip.ZipInputStream(
                appContext.getAssets().open("polyapps/proot.zip"));
            var e2 = zis2.getNextEntry();
            while (e2 != null) {
                if (String(e2.getName()) === "assets/proot/proot") { prootInZip = true; break; }
                e2 = zis2.getNextEntry();
            }
            zis2.close();
            resultRef.set("packaged=" + found + " url=" + ProotRuntime.ROOTFS_URL
                + " prootPackaged=" + prootInZip + " prootUrl=" + ProotRuntime.PROOT_URL);
            done.countDown();
            "ok";
            """.trimIndent(),
            120,
        )
        println("rootfs packaging: $out")
        assertTrue(
            "the rootfs is packaged again; it must be downloaded (see ProotRuntime.ROOTFS_URL): $out",
            out.contains("packaged=false"),
        )
        assertTrue("the download URL must be HTTPS: $out", out.contains("url=https://"))
        assertTrue(
            "the proot binary is packaged again; it must be downloaded (see ProotRuntime.PROOT_URL): $out",
            out.contains("prootPackaged=false"),
        )
        assertTrue("the proot URL must be HTTPS: $out", out.contains("prootUrl=https://"))
    }

    /**
     * Staging with no local tarball must go to the network, and must report progress while it does.
     *
     * The download is the one step that can fail for reasons the device cannot fix, so it is worth pinning
     * two things: that a failure is reported rather than thrown (`ensureStaged` returns), and that
     * `onLine` sees the download start — the panel would otherwise show nothing for the length of a 27 MB
     * fetch, which reads as a hang.
     *
     * Network access is required; without it the test reports what happened and does not fail, because a
     * test that cannot run offline says nothing about the code.
     */
    @Test
    fun stagingReportsDownloadProgress() {
        // A local tarball would be used instead of downloading, so remove everything first.
        File(appContext.filesDir, "proot").deleteRecursively()

        val out = eval(
            """
            var lines = [];
            ProotRuntime.ensureStaged(appContext, function(line) { lines.push(String(line)); });
            var bash = new java.io.File(ProotRuntime.getProotDir(appContext), "rootfs/bin/bash");
            resultRef.set("bash=" + bash.isFile() + " lines=" + lines.length
                + " sawDownload=" + (lines.join("\n").indexOf("downloading") >= 0)
                + " sawExtract=" + (lines.join("\n").indexOf("extracting") >= 0));
            done.countDown();
            "ok";
            """.trimIndent(),
            timeoutSec = 600,
        )
        println("download progress: $out")
        assertTrue(
            "staging must report progress to onLine, or the panel is blank for the whole download: $out",
            out.contains("sawDownload=true"),
        )
        if (out.contains("bash=true")) {
            assertTrue("the download should reach the extraction step: $out", out.contains("sawExtract=true"))
        } else {
            println("rootfs not obtained (no network?); the progress assertion above still applied")
        }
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
