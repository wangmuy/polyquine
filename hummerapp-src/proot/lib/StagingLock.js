// StagingLock.js
//
// A cross-process mutex for the sandbox's staged files.
//
// ## Why this is not `synchronized`
//
// Four apps in this project stage the same files under `files/proot_home` and `files/proot`, from **four
// separate processes**: `dsh`, `opencode`, `pi` and `hermes`. A JVM monitor only serialises threads inside
// one process, so it cannot help here. `FileLock` is the primitive that spans processes, and every caller
// already shares this filesystem.
//
// ## Why a lock is needed at all
//
// Both staging steps are "check, then write", and the check is not atomic with the write. Two callers that
// start seconds apart both observe "not prepared" and both proceed:
//
//   - **Node** (`NodeBootstrap.ensure`): the loser's `deleteRecursively(node)` runs *after* the winner has
//     unpacked and written `.node_ready`, leaving a marker over a half-deleted tree. That launch fails; the
//     next one repairs it, so the symptom is intermittent.
//   - **Sandbox** (`ProotRuntime.ensureStaged`): worse, because the rootfs download writes to a **shared
//     path** (`files/proot/rootfstargz`). Two downloads truncate the same file concurrently, so the extractor
//     can read a body that is partly one download and partly the other. The digest check that would catch a
//     corrupt download is computed *after* the file is closed, so an interleaved write can produce a file
//     that is neither truncated nor mismatched — just wrong.
//
// ## Contract
//
// `acquire(file, label, onWait)` blocks until it holds the lock, then returns a handle. Returns null when the
// lock could not be taken within `TIMEOUT_MS`, which the caller must treat as failure rather than proceeding
// unlocked: "could not serialise" is exactly the condition this exists to prevent.
//
// `release(handle)` is safe to call with null so callers can use it in a `finally` without a guard.
//
// The lock is released by the JVM when the process dies, so a killed staging run does not block every later
// launch. The lock file itself is empty and can be deleted at any time; it is not a marker.
var StagingLock = (function () {

    /** Give up after this long. Longer than the slowest staging step (a 58 MB Node download on a slow link). */
    var TIMEOUT_MS = 300000;

    /** How often a waiter re-tries. */
    var POLL_MS = 250;

    function log(msg) {
        Packages.android.util.Log.d("StagingLock", msg);
    }

    function warn(msg) {
        Packages.android.util.Log.w("StagingLock", msg);
    }

    /** Create the lock file's parent directory, so a first run does not fail on a missing HOME. */
    function ensureParent(file) {
        var parent = file.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            warn("cannot create " + parent.getAbsolutePath());
            return false;
        }
        return true;
    }

    /**
     * Take the lock, waiting for whoever holds it.
     *
     * `label` names what is being staged, for the one progress message a waiter emits. `onWait` receives
     * `(message)` once — not per attempt, because a retry every 250 ms over a 58 MB download would emit
     * hundreds of identical lines and push everything else out of the log buffer.
     */
    function acquire(file, label, onWait) {
        if (!ensureParent(file)) return null;
        var raf = new java.io.RandomAccessFile(file, "rw");
        var channel = raf.getChannel();
        var deadline = java.lang.System.currentTimeMillis() + TIMEOUT_MS;
        var announced = false;
        while (true) {
            try {
                var lock = channel.tryLock();
                if (lock != null) return { raf: raf, channel: channel, lock: lock };
            } catch (e) {
                // OverlappingFileLockException: another **thread in this process** holds it. Treated like a
                // plain refusal so a thread racing a background staging run waits instead of crashing.
            }
            if (java.lang.System.currentTimeMillis() > deadline) {
                warn("timed out waiting for the lock: " + label);
                closeQuietly(channel, raf);
                return null;
            }
            if (!announced) {
                announced = true;
                log("waiting for the lock: " + label);
                if (typeof onWait == "function") {
                    try {
                        onWait("another app is already preparing " + label + "; waiting for it");
                    } catch (e2) {
                        warn("progress callback failed: " + e2);
                    }
                }
            }
            java.lang.Thread.sleep(POLL_MS);
        }
    }

    /** Release a handle from [acquire]. Safe with null, so callers can use it in a `finally`. */
    function release(handle) {
        if (handle == null) return;
        try { handle.lock.release(); } catch (e) { }
        closeQuietly(handle.channel, handle.raf);
    }

    function closeQuietly(channel, raf) {
        try { channel.close(); } catch (e) { }
        try { raf.close(); } catch (e2) { }
    }

    return {
        TIMEOUT_MS: TIMEOUT_MS,
        acquire: acquire,
        release: release
    };
})();
