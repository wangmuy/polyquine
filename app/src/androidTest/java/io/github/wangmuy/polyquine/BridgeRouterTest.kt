package io.github.wangmuy.polyquine

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The router's routing rules, exercised without a socket.
 *
 * `dispatch` is deliberately free of I/O so it can be reasoned about on its own: parse the line, find the handler,
 * call it, pass the answer through. The socket half (`accept`, threading, reflection on `LocalSocket`) is covered
 * by the on-device CLI checks instead — it cannot be exercised from a unit test without binding a real abstract
 * socket, which is the thing under test.
 */
class BridgeRouterTest {

    @After
    fun tearDown() {
        // The router lives in a process-wide registry, so a test that does not clean up changes the next one.
        BridgeRouter.resetForTest()
    }

    private fun router(): BridgeRouter = BridgeRouter.instance()

    @Test
    fun aRequestReachesTheHandlerRegisteredForItsApp() {
        val r = router()
        r.register("alpha") { method, arg -> """{"ok":true,"method":"$method","arg":$arg}""" }

        val reply = r.dispatch("""{"app":"alpha","method":"ping","arg":{"x":1}}""")

        assertTrue(reply, reply.contains("\"ok\":true"))
        assertTrue(reply, reply.contains("\"method\":\"ping\""))
        // `arg` is handed over as **text**, not re-parsed: the handler owns its own argument shape, and parsing
        // here would be a second deserialisation of the same fact.
        assertTrue(reply, reply.contains("\"arg\":{\"x\":1}"))
    }

    @Test
    fun twoAppsOnOneListenerDoNotSeeEachOthersRequests() {
        val r = router()
        r.register("alpha") { _, _ -> """{"ok":true,"who":"alpha"}""" }
        r.register("beta") { _, _ -> """{"ok":true,"who":"beta"}""" }

        assertTrue(r.dispatch("""{"app":"alpha","method":"m"}""").contains("\"who\":\"alpha\""))
        assertTrue(r.dispatch("""{"app":"beta","method":"m"}""").contains("\"who\":\"beta\""))
        // One listener serving both is the property that keeps the socket count from growing with capabilities.
        //
        // `containsAll`, not equality: the router lives in a process-wide registry and `BridgePrewarm` registers
        // the real apps in the same process, so an exact list would fail on a device where a prewarm had already
        // run — measured: `expected:<[alpha, beta]> but was:<[alpha, apkmodifier, beta, dexify]>`. What this test
        // is about is that two registrations coexist, not that the registry holds nothing else.
        assertTrue(r.registered().containsAll(listOf("alpha", "beta")))
    }

    @Test
    fun anUnknownAppIsReportedAsSuchAndTheListenerKeepsServing() {
        val r = router()
        r.register("alpha") { _, _ -> """{"ok":true}""" }

        val reply = r.dispatch("""{"app":"nobody","method":"m"}""")

        assertTrue(reply, reply.contains("\"ok\":false"))
        assertTrue(reply, reply.contains("\"reason\":\"unknown-app\""))
        // Naming the app that is missing is the difference between "typo" and "the capability is not installed".
        assertTrue(reply, reply.contains("nobody"))
        // And the listener still serves the app that does exist.
        assertTrue(r.dispatch("""{"app":"alpha","method":"m"}""").contains("\"ok\":true"))
    }

    @Test
    fun aMalformedRequestIsRejectedWithoutThrowing() {
        val r = router()
        r.register("alpha") { _, _ -> """{"ok":true}""" }

        assertTrue(r.dispatch("not json").contains("\"reason\":\"bad-request\""))
        assertTrue(r.dispatch("""{"method":"m"}""").contains("must name an app"))
        assertTrue(r.dispatch("""{"app":"alpha"}""").contains("must name a method"))
    }

    @Test
    fun aThrowingHandlerIsReportedAsAHandlerFailureNotATransportFailure() {
        val r = router()
        r.register("alpha") { _, _ -> throw IllegalStateException("boom") }

        val reply = r.dispatch("""{"app":"alpha","method":"m"}""")

        // The distinction matters to whoever reads the reply: "the capability raised" and "the transport did not
        // reach it" send you to different places.
        assertTrue(reply, reply.contains("\"reason\":\"handler-threw\""))
        assertTrue(reply, reply.contains("boom"))
    }

    @Test
    fun aHandlerAnswerIsPassedThroughUntouched() {
        val r = router()
        val exact = """{"ok":false,"reason":"usage","message":"needs --jar"}"""
        r.register("alpha") { _, _ -> exact }

        // `ok:false` from a handler is the *capability's* answer, not a router complaint, so it must not be
        // rewritten into one.
        assertEquals(exact, r.dispatch("""{"app":"alpha","method":"m"}"""))
    }

    @Test
    fun registeringAgainReplacesTheHandler() {
        val r = router()
        r.register("alpha") { _, _ -> """{"v":1}""" }
        r.register("alpha") { _, _ -> """{"v":2}""" }

        // An app that reloads its script must not leave the previous closure reachable.
        assertTrue(r.dispatch("""{"app":"alpha","method":"m"}""").contains("2"))
        assertEquals(1, r.registered().size)
    }

    @Test
    fun anAbsentArgIsPassedAsNull() {
        val r = router()
        var seen: String? = "sentinel"
        r.register("alpha") { _, arg -> seen = arg; """{"ok":true}""" }

        r.dispatch("""{"app":"alpha","method":"m"}""")
        // `null` and `""` are different: `list --app x` sends an argument, `status` does not.
        assertEquals(null, seen)
    }

    @Test
    fun theAbstractNameIsTheOneTheClisLookFor() {
        // Pinned: `cli-bridge` callers pass this literal, so a rename on one side would fail every bridged CLI at
        // once with "nobody is listening", which reads like the app is not running.
        assertEquals("polyquine-bridge", BridgeRouter.ABSTRACT_NAME)
        assertFalse(BridgeRouter.ABSTRACT_NAME.contains("/"))
    }
}
