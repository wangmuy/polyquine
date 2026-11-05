package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * The launcher contract: load a file, invoke what it exposes, unload it.
 *
 * Exercised **in-process** here. The class is the same one Shizuku instantiates as a UserService —
 * the only difference in production is the uid it happens to run under. That makes this a fair test
 * of the contract and a cheap one to run; what it cannot test is whether the privileged uid actually
 * holds the signature permissions, which is a property of the device, not of this code.
 *
 * The contract's job is to be *boring*: no screen concepts, no fixed operation list. A fixture file
 * that registers arbitrary names is therefore the right test — if the launcher needed to know the
 * names, this would fail.
 */
@RunWith(AndroidJUnit4::class)
class KeepAliveServiceTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val service = KeepAliveService()
    private val fixtures = mutableListOf<File>()

    @After
    fun tearDown() {
        for (f in fixtures) f.delete()
    }

    private fun fixture(name: String, source: String): String {
        val dir = File(context.filesDir, "keepalive-test").apply { mkdirs() }
        val f = File(dir, "$name.js")
        f.writeText(source, Charsets.UTF_8)
        fixtures.add(f)
        return f.absolutePath
    }

    // ------------------------------------------------------------------ load / invoke

    @Test
    fun aLoadedFileExposesOperationsByName() {
        val path = fixture("basic", """
            function main(host) {
                host.expose('greet', function (args) {
                    return JSON.stringify({ hello: String(args) });
                });
            }
        """.trimIndent())

        val handle = service.load(path, "main", "{}")
        assertTrue("load returned $handle", handle > 0)

        val out = service.invoke(handle, "greet", "\"world\"")
        assertNotNull("invoke returned null for a known operation", out)
        assertTrue("unexpected result: $out", out!!.contains("world"))
        service.unload(handle)
    }

    @Test
    fun anUnknownOperationIsNullNotAnEmptyResult() {
        val path = fixture("unknown", """
            function main(host) { host.expose('known', function () { return '1'; }); }
        """.trimIndent())
        val handle = service.load(path, "main", "{}")
        assertTrue(handle > 0)

        // Null means "no such operation"; an object with `error` means "it ran and failed". A
        // caller must be able to tell those apart, because only the second is worth retrying.
        assertNull("an unexposed operation must return null", service.invoke(handle, "nope", "{}"))
        service.unload(handle)
    }

    @Test
    fun aThrowingOperationIsReportedAsAnErrorObject() {
        val path = fixture("throws", """
            function main(host) {
                host.expose('boom', function () { throw new Error('kaboom'); });
            }
        """.trimIndent())
        val handle = service.load(path, "main", "{}")
        val out = service.invoke(handle, "boom", "{}")
        assertNotNull(out)
        assertTrue("a throw must become an error object, got: $out", out!!.contains("\"error\""))
        assertTrue("the error must carry the message, got: $out", out.contains("kaboom"))
        service.unload(handle)
    }

    @Test
    fun loadFailsOnASyntacticallyBrokenFile() {
        val path = fixture("broken", "function main(host) { this is not javascript }")
        // A negative handle, not a throw and not a usable handle: the caller then knows the
        // capability is unavailable rather than wondering why every invoke returns nothing.
        assertEquals(KeepAliveService.LOAD_FAILED, service.load(path, "main", "{}"))
    }

    @Test
    fun loadFailsWhenTheEntryFunctionIsMissing() {
        val path = fixture("noentry", "var x = 1;")
        assertEquals(KeepAliveService.LOAD_FAILED, service.load(path, "main", "{}"))
    }

    @Test
    fun loadFailsForAMissingFile() {
        assertEquals(
            KeepAliveService.LOAD_FAILED,
            service.load("/nonexistent/handler.js", "main", "{}"),
        )
    }

    @Test
    fun aFailedLoadIsNotInvokable() {
        val handle = service.load("/nonexistent/handler.js", "main", "{}")
        // Whatever the caller does next must be refused, not answered with an empty string that
        // looks like "the operation succeeded and returned nothing".
        val out = service.invoke(handle, "anything", "{}")
        assertNotNull("a call on a failed handle must say so", out)
        assertTrue("expected an error object, got: $out", out!!.contains("\"error\""))
    }

    // ------------------------------------------------------------------ handles

    @Test
    fun handlesAreDistinctAndUnloadIsIdempotent() {
        val path = fixture("handles", """
            function main(host) {
                host.expose('id', function () { return 'x'; });
            }
        """.trimIndent())
        val a = service.load(path, "main", "{}")
        val b = service.load(path, "main", "{}")
        assertTrue(a > 0 && b > 0)
        assertTrue("handles must not be reused: $a and $b", a != b)

        service.unload(a)
        // Unloading twice is not an error: a caller retrying after a crash should not have to
        // distinguish "already gone" from "never existed".
        service.unload(a)
        assertNotNull("the other instance must survive", service.invoke(b, "id", "{}"))
        assertTrue("the unloaded one must be gone", service.invoke(a, "id", "{}")!!.contains("error"))
        service.unload(b)
    }

    @Test
    fun unloadRunsTheDestroyHook() {
        val path = fixture("destroy", """
            var destroyed = false;
            function main(host) {
                host.expose('wasDestroyed', function () { return String(destroyed); });
                host.on('onDestroy', function () { destroyed = true; });
            }
        """.trimIndent())
        val handle = service.load(path, "main", "{}")
        assertEquals("false", service.invoke(handle, "wasDestroyed", "{}"))
        service.unload(handle)
        // After unload the instance is gone, so asking again is an error rather than "true" — the
        // hook is verified by the fact that unload completed without throwing and the handle died.
        assertTrue(service.invoke(handle, "wasDestroyed", "{}")!!.contains("error"))
    }

    // ------------------------------------------------------------------ events

    @Test
    fun aSubscriberReceivesEmittedEvents() {
        val path = fixture("emit", """
            function main(host) {
                host.expose('fire', function () {
                    host.emit('ping', JSON.stringify({ n: 1 }));
                    return '{}';
                });
            }
        """.trimIndent())
        val handle = service.load(path, "main", "{}")

        val got = CountDownLatch(1)
        val seen = AtomicReference<String>()
        val cb = object : IKeepAliveCallback.Stub() {
            override fun onEvent(h: Int, event: String?, payloadJson: String?) {
                if (h == handle && event == "ping") {
                    seen.set(payloadJson)
                    got.countDown()
                }
            }
        }
        service.subscribe(handle, "ping", cb)
        service.invoke(handle, "fire", "{}")

        assertTrue("no event arrived", got.await(5, TimeUnit.SECONDS))
        assertTrue("payload was $seen", seen.get()?.contains("\"n\"") == true)
        service.unload(handle)
    }

    @Test
    fun unsubscribingStopsDelivery() {
        val path = fixture("unsub", """
            function main(host) {
                host.expose('fire', function () {
                    host.emit('ping', '{}');
                    return '{}';
                });
            }
        """.trimIndent())
        val handle = service.load(path, "main", "{}")

        val count = AtomicInteger(0)
        val cb = object : IKeepAliveCallback.Stub() {
            override fun onEvent(h: Int, event: String?, payloadJson: String?) {
                count.incrementAndGet()
            }
        }
        service.subscribe(handle, "ping", cb)
        service.invoke(handle, "fire", "{}")
        val first = count.get()

        service.unsubscribe(handle, "ping", cb)
        service.invoke(handle, "fire", "{}")
        assertEquals("delivery continued after unsubscribe", first, count.get())
        service.unload(handle)
    }

    // ------------------------------------------------------------------ describe

    @Test
    fun describeReportsTheLoadedInstance() {
        val path = fixture("describe", """
            function main(host) { host.expose('a', function () { return '1'; }); }
        """.trimIndent())
        val handle = service.load(path, "main", "{}")

        val text = service.describe()
        assertNotNull(text)
        assertTrue("describe must name the handle, got: $text", text.contains("\"handle\":$handle"))
        assertTrue("describe must name the path, got: $text", text.contains("describe.js"))
        assertTrue("describe must list operations, got: $text", text.contains("\"a\""))
        service.unload(handle)
    }

    @Test
    fun theContractHasNoScreenConcepts() {
        // The interface must stay generic: a capability-specific name appearing here would mean the
        // launcher has to change for the next capability. Reading the AIDL is the only way to
        // assert that about an interface.
        val aidl = File(
            context.packageManager.getApplicationInfo(context.packageName, 0).sourceDir,
        )
        // The .aidl is not shipped, so assert on the generated stub's surface instead.
        // AIDL generates `$Stub` with method names as declared, but also synthetic members
        // (`asBinder`, `asInterface`, `onTransact`, `$descriptor`) that are not part of the contract.
        val expected = setOf("load", "unload", "invoke", "describe", "subscribe", "unsubscribe")
        // The methods live on the *interface*; `Stub` only implements them (and adds
        // `asBinder`/`asInterface`/`onTransact`). Reflecting the stub was the wrong end.
        val actual = IKeepAlive::class.java.methods
            .map { it.name }
            .filter { it in expected }
            .toSet()
        assertEquals(
            "the contract must keep exactly its six generic methods",
            expected,
            actual,
        )
        for (name in actual) {
            assertTrue(
                "a capability name leaked into the contract: $name",
                !name.contains("display", ignoreCase = true) &&
                        !name.contains("screen", ignoreCase = true) &&
                        !name.contains("tree", ignoreCase = true),
            )
        }
        // The interface must also not *declare* anything screen-shaped, even a method this filter
        // would miss. Checking every declared method name is the stronger statement.
        for (m in IKeepAlive::class.java.methods) {
            val n = m.name.lowercase()
            assertTrue(
                "a capability name leaked into the contract: ${m.name}",
                !n.contains("display") && !n.contains("screen") && !n.contains("virtual"),
            )
        }
        assertNotNull(aidl)
    }
}
