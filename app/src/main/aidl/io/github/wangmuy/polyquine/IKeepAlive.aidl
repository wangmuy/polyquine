// IKeepAlive.aidl
//
// The contract between the application process and a process running with shell/root identity.
//
// ## Why it is generic
//
// Nothing here mentions a screen, a display, or any capability. Adding one must not change this
// file — that is the whole point of the split: the launcher loads a file, the file decides what
// operations exist. The moment `createDisplay` appears below, this interface is "about screens" and
// the next capability needs a new launcher.
//
// So the business lives in the loaded file, and `invoke` is how a caller reaches it.
//
// ## Why it is this small
//
// Six methods, each answering one question a caller cannot answer itself:
//
//   load        start the file's behaviour, get a handle
//   unload      stop it and release whatever it holds
//   invoke      ask the loaded behaviour to do something
//   describe    ask what is loaded and whether it is healthy
//   subscribe   be told when something happens later
//   unsubscribe stop being told
//
// `subscribe` is here because a long-lived privileged capability is asynchronous at heart: a
// display can be destroyed by the system, the loaded file can throw after it returned, the process
// can be going away. A synchronous `invoke` cannot report those, and a caller polling `describe`
// would either miss them or spin.

package io.github.wangmuy.polyquine;

import io.github.wangmuy.polyquine.IKeepAliveCallback;

interface IKeepAlive {

    /**
     * Load `jsPath` and call `entryFn(host, argsJson)` inside a fresh runtime.
     *
     * Returns a handle for the loaded instance, or a negative value when the file could not be
     * evaluated or `entryFn` is not a function. A negative result must be treated as "not loaded":
     * later `invoke` calls on it are refused rather than answered with empty results.
     *
     * `argsJson` is passed through untouched — the contract does not know what is in it.
     */
    int load(String jsPath, String entryFn, String argsJson) = 1;

    /**
     * Drop the instance: call its `onDestroy` hook if it defined one, then release the runtime.
     *
     * Idempotent. Calling it for a handle that is already gone is not an error.
     */
    void unload(int handle) = 2;

    /**
     * Ask the instance to perform `method` with `argsJson`.
     *
     * Returns a JSON string produced by the instance, or null when the instance does not implement
     * `method`. An exception inside the instance is reported as a JSON object with an `error`
     * field rather than thrown across the binder — a caller cannot do anything useful with a
     * `RemoteException` from a script it wrote.
     */
    String invoke(int handle, String method, String argsJson) = 3;

    /**
     * One JSON object describing the current state: what is loaded, and whether the runtime is
     * healthy. Cheap enough to call on a timer.
     */
    String describe() = 4;

    /** Receive `event` from `handle` on [callback]. */
    void subscribe(int handle, String event, IKeepAliveCallback callback) = 5;

    /** Stop delivering `event` to [callback]. */
    void unsubscribe(int handle, String event, IKeepAliveCallback callback) = 6;

    /**
     * Reserved by the Shizuku server, not called by apps.
     *
     * Transaction id `16777114` is the one Shizuku uses to tear a user service down. It is
     * **required**: without it the server has no way to ask the process to exit, so
     * `unbindUserService(..., kill=true)` cannot stop the process and it lingers. Taken from the
     * upstream demo's `IUserService.aidl`
     * (`void destroy() = 16777114; // Destroy method defined by Shizuku server`).
     */
    void destroy() = 16777114;
}
