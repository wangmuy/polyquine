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
// ## Why there is no stale-lock cleanup
//
// A lock file on disk is not a lock. `FileLock` is an `fcntl` advisory lock held by the **kernel** against an
// open file description, and the kernel drops it when the process closes that descriptor — which includes
// `kill -9`, a crash, and the OOM killer. Measured on device: a process holding the lock was killed and the
// next attempt acquired it immediately. So "is this lock from a dead process" cannot happen, and logic to
// guess at it would only add a way to break mutual exclusion.
//
// The two situations that *do* leave a lock held are both handled by waiting rather than by cleanup:
//
//   - **A live process is still working.** That is the case the lock exists for; the waiter blocks.
//   - **A live process is frozen** (this handset's cached-app freezer can suspend a backgrounded app while it
//     holds the lock). Cleanup cannot help — the fd is still open in the frozen process — and forcibly
//     breaking the lock would let two writers in. `TIMEOUT_MS` bounds the wait and the caller reports failure,
//     which is the safe answer: a launch that fails is better than a sandbox sharing a half-written rootfs.
//
// A leftover `.lock` file on disk is harmless and is deliberately **not** deleted here: unlinking it while
// another process holds the lock would let a third process create a *new* inode and lock that instead,
// giving two writers with no mutual exclusion at all.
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
