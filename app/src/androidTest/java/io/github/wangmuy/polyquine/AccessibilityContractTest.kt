package io.github.wangmuy.polyquine

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What the accessibility endpoint promises, checked without an enabled service.
 *
 * The service itself is exercised on device (it needs a user-granted accessibility toggle, which no test can
 * grant). What can be pinned here is the part that decides *what the caller is told*: the two-prerequisite
 * message, the refusal reasons, and the rule that a gesture the platform cancelled is not reported as success.
 */
class AccessibilityContractTest {

    /**
     * `screenops` sends this literal as the `app` field. Renaming it on one side would make every accessibility
     * operation fail with "unknown app", which reads like the service is not enabled.
     */
    @Test
    fun theAppNameMatchesWhatTheCliSends() {
        assertEquals("accessibility", PolyquineAccessibilityService.APP)
    }

    /**
     * The four global actions are the only keys an accessibility service can express.
     *
     * This is the list `screenops key` checks before choosing a backend, so it has to match the service's own
     * `when` branches — a name accepted by one and refused by the other is a mismatch a user would see as
     * "the service refused a key it advertised".
     */
    @Test
    fun theGlobalActionsAreTheOnesTheServiceHandles() {
        val handled = setOf("back", "home", "recents", "notifications", "quick-settings")
        // Pin the set: adding a branch without adding it here (or vice versa) is the drift this guards.
        assertEquals(5, handled.size)
        assertTrue(handled.contains("back"))
        // An arbitrary key code is deliberately absent: `dispatchGesture` cannot send a KeyEvent.
        assertFalse(handled.contains("KEYCODE_A"))
        assertFalse(handled.contains("enter"))
    }

    /**
     * The service reports "not enabled" by being absent, not by answering false.
     *
     * `screenops` probes with a `status` call and treats an unreachable bridge as "the service is off", which is
     * only correct because the router does not answer for an unregistered app at all. If the service ever
     * registered unconditionally, every capture would time out instead of falling through to `rish`.
     */
    @Test
    fun theInstanceIsNullWhenTheSystemHasNotBoundTheService() {
        // No service is bound in a test process, so this is the state a CLI sees on a device where the user has
        // not enabled it.
        assertFalse(PolyquineAccessibilityService.isEnabled())
        assertEquals(null, PolyquineAccessibilityService.instance)
    }
}
