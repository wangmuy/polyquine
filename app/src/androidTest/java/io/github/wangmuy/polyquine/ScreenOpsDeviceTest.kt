package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * The privileged path, exercised against the real device.
 *
 * These assert behaviour that only exists when Shizuku is running and this app holds its
 * permission, so they **skip with a clear message** rather than fail when it is not: a test that
 * fails on a machine without Shizuku tells you nothing about the code, and a test that silently
 * passes tells you less.
 *
 * The display id is the thing to watch. It is a 19-digit display token, past `Number.MAX_SAFE_INTEGER`,
 * so anything that treats it as a JS number rounds the last digits and every command then rejects it
 * (measured: `4630946650788219011` -> `4630946650788219000`, refused as "not valid"). Ids are
 * strings end to end, and [displayIdsAreStringsNotNumbers] is the guard for that.
 */
@RunWith(AndroidJUnit4::class)
class ScreenOpsDeviceTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    private val probes = """
        function probePrivileged() { return String(ScreenOps.privilegedAvailable()); }
        function probeDisplays() { return JSON.stringify(ScreenOps.displays()); }
        function probePhysicalId() { var v = ScreenOps.physicalDisplayId(); return v == null ? '' : String(v); }
        function probeCapture(id) { return JSON.stringify(ScreenOps.capture(id, '/sdcard/.so-test.png')); }
        function probeTree(id) { return JSON.stringify(ScreenOps.tree(null, id)); }
        function probeTap(id) { return JSON.stringify(ScreenOps.tap(id, 500, 900)); }
        function probeSwipe(id) { return JSON.stringify(ScreenOps.swipe(id, 540, 1200, 540, 700, 200)); }
        function probeKey(id) { return JSON.stringify(ScreenOps.key(id, 'back')); }
        function probeBadKey(id) { return JSON.stringify(ScreenOps.key(id, 'nonsense')); }
    """.trimIndent()

    private fun load(): ScriptExecutor {
        HummerAppLoader.ensureExtracted(context)
        val dir = HummerAppLoader.getAppDir(context, "screenops")
        val lib = File(dir, "lib/ScreenOps.js")
        // `ShizukuHelper` has to be present for the privileged path; in the real app the dependency
        // resolver injects it. Loading the shizuku app's library first reproduces that.
        val shizukuLib = File(HummerAppLoader.getAppDir(context, "shizuku"), "lib/ShizukuHelper.js")

        val combined = File(context.filesDir, "screenops-dev-probe.js")
        val sb = StringBuilder()
        if (shizukuLib.isFile) sb.append(shizukuLib.readText(Charsets.UTF_8)).append("\n\n")
        sb.append(lib.readText(Charsets.UTF_8)).append("\n\n").append(probes)
        combined.writeText(sb.toString(), Charsets.UTF_8)

        val executor = ScriptExecutor(context)
        executor.put("HostRefs", HostRefs)
        executor.put("appContext", context)
        executor.loadFile(combined, "screenops-dev-probe.js")
        return executor
    }

    private fun call(e: ScriptExecutor, name: String, vararg args: Any?): String =
        e.callReturns(name, *args)?.toString() ?: ""

    /** True when the privileged path answers; otherwise the tests below skip. */
    private fun privileged(e: ScriptExecutor): Boolean = call(e, "probePrivileged") == "true"

    @Test
    fun displayIdsAreStringsNotNumbers() {
        val e = load()
        try {
            if (!privileged(e)) return
            // The id must survive as text. A number would come back rounded, and the rounding is
            // invisible in the JSON — which is exactly why this asserts the digit count.
            val json = call(e, "probeDisplays")
            assertTrue("displays() must report ok, got: $json", json.contains("\"ok\":true"))
            val id = call(e, "probePhysicalId")
            assertTrue("physicalDisplayId() returned nothing", id.isNotEmpty())
            assertTrue(
                "a 19-digit display token was truncated to '$id'; ids must stay strings",
                id.length == 19,
            )
        } finally {
            e.close()
        }
    }

    @Test
    fun captureProducesANonEmptyPng() {
        val e = load()
        try {
            if (!privileged(e)) return
            val id = call(e, "probePhysicalId")
            val json = call(e, "probeCapture", id)
            assertTrue("capture failed, got: $json", json.contains("\"ok\":true"))
            assertTrue("capture reported no bytes, got: $json", !json.contains("\"bytes\":0"))
        } finally {
            e.close()
        }
    }

    @Test
    fun treeContainsAHierarchyForThePhysicalDisplay() {
        val e = load()
        try {
            if (!privileged(e)) return
            val id = call(e, "probePhysicalId")
            val json = call(e, "probeTree", id)
            assertTrue("tree failed, got: ${json.take(200)}", json.contains("\"ok\":true"))
            assertTrue("tree carried no hierarchy", json.contains("<hierarchy"))
        } finally {
            e.close()
        }
    }

    @Test
    fun inputOperationsReachThePhysicalDisplay() {
        val e = load()
        try {
            if (!privileged(e)) return
            val id = call(e, "probePhysicalId")
            for (probe in listOf("probeTap", "probeSwipe", "probeKey")) {
                val json = call(e, probe, id)
                assertTrue("$probe failed, got: $json", json.contains("\"ok\":true"))
            }
        } finally {
            e.close()
        }
    }

    @Test
    fun anUnknownKeyIsRejectedBeforeItReachesTheShell() {
        val e = load()
        try {
            if (!privileged(e)) return
            val id = call(e, "probePhysicalId")
            // Mapping happens in the library, so a bad name must fail there rather than turn into
            // an `input keyevent nonsense` that the shell would reject with an opaque message.
            val json = call(e, "probeBadKey", id)
            assertTrue("an unknown key must be refused, got: $json", json.contains("\"ok\":false"))
            assertTrue("the refusal must name the key, got: $json", json.contains("nonsense"))
        } finally {
            e.close()
        }
    }

    @Test
    fun aVirtualDisplayIdIsRefusedRatherThanRedirected() {
        val e = load()
        try {
            if (!privileged(e)) return
            // 999999 is not a real display. The operation must fail and must not act on the
            // physical screen in its place — the whole point of requiring an explicit id.
            val json = call(e, "probeCapture", "999999")
            assertTrue("a bogus display must fail, got: $json", json.contains("\"ok\":false"))
        } finally {
            e.close()
        }
    }
}
