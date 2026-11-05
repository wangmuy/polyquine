// IKeepAliveCallback.aidl
//
// One-way event delivery from the privileged process back to the app.
//
// `oneway` on purpose: an event must never block the operation that produced it. A subscriber that
// is slow (or a UI thread that is busy) would otherwise stall the privileged process — and it is the
// process holding the displays, so stalling it stalls the capability.
//
// The payload is a JSON string for the same reason the rest of the contract is: the launcher does not
// know what an event means, only that one happened.

package io.github.wangmuy.polyquine;

oneway interface IKeepAliveCallback {

    /**
     * An event happened.
     *
     * `handle` identifies the loaded instance, `event` is the name the instance published, and
     * `payloadJson` is whatever the instance attached — possibly empty, never null.
     */
    void onEvent(int handle, String event, String payloadJson);
}
