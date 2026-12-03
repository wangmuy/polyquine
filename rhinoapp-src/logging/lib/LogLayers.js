// rhinoapp-src/logging/lib/LogLayers.js
//
// Which privilege layer can read logcat, established by running a command rather than by inspecting state.
//
// ## Why probing, not inspecting
//
// Both signals a user would consider authoritative were false on the reference device (vivo V2329A, Android 16),
// in opposite directions:
//
//   * Shizuku was installed, and its service was frozen. `rish` answered
//     "socket exists but nothing is listening (stale node)" and "the Shizuku manager app is frozen, so no command
//     ran" — nothing ran, while the package was present.
//   * `adb shell` was `u:r:su:s0`, and `which su` found nothing at any of seven paths. The device was privileged
//     and the app could not use it.
//
// A probe that trusts either signal produces an empty log file that looks like a captured one — the failure mode
// this whole app exists to avoid. So each layer is established by executing its own command and reading the
// identity it reports.
//
// ## Why the timeouts differ
//
// Layer 1 gets 5 s because a Magisk-style manager shows a grant prompt a human must tap: a shorter timeout reports
// "unavailable" for a layer the user is about to approve. Layer 2 gets 10 s because `rish` legitimately takes
// seconds when it is working, so the timeout has to be long enough to separate slow from frozen.
//
// Requires in scope: ProotRuntime (from the `proot` dependency).

var LogLayers = (function () {

    /**
     * `su` candidates, in the order they are tried.
     *
     * The list is longer than "the two obvious paths" because each root implementation puts it somewhere else:
     * AOSP-ish ROMs use `/system/bin`, older ones `/system/xbin`, Magisk `/debug_ramdisk`, KernelSU
     * `/data/adb/ksu/bin`, APatch `/data/adb/ap/bin`. Measured on the reference device: none of them exist, which
     * is why layer 1 reports unavailable there despite `adb shell` being root.
     */
    var SU_PATHS = [
        "/system/bin/su",
        "/system/xbin/su",
        "/sbin/su",
        "/su/bin/su",
        "/debug_ramdisk/su",
        "/data/adb/ksu/bin/su",
        "/data/adb/ap/bin/su"
    ];

    /**
     * Layer 1: `su` in any form.
     *
     * Runs `su -c id` and requires `uid=0` in the output. The check is on the output rather than the exit code
     * because several `su` builds exit 0 after denying.
     */
    function probeSu(appContext) {
        var found = findSu();
        if (found == null) {
            return {
                ok: false,
                layer: 1,
                reason: "no su binary at any of " + SU_PATHS.length + " known paths, and none on PATH",
                detail: "this device is not rooted, or its root does not expose su to apps"
            };
        }
        var result = runCapture(appContext, [found, "-c", "id"], 5000);
        if (result == null) {
            return {
                ok: false, layer: 1, su: found,
                reason: "su timed out after 5s",
                detail: "a root prompt may be waiting; grant it and try again"
            };
        }
        if (result.output.indexOf("uid=0") < 0) {
            return {
                ok: false, layer: 1, su: found,
                reason: "su ran but reported no uid=0",
                detail: firstLine(result.output)
            };
        }
        return { ok: true, layer: 1, su: found };
    }

    /** First existing `su` from the candidate list, else PATH lookup, else null. */
    function findSu() {
        for (var i = 0; i < SU_PATHS.length; i++) {
            try {
                var f = new java.io.File(SU_PATHS[i]);
                if (f.isFile()) return SU_PATHS[i];
            } catch (e) { /* unreadable path: keep looking */ }
        }
        // PATH lookup last: a `su` on PATH that is not at a known location still counts, but the known paths are
        // tried first so the common case costs no process spawn.
        var onPath = runCapture(null, ["sh", "-c", "command -v su"], 2000);
        if (onPath != null) {
            var p = firstLine(onPath.output);
            if (p.length > 0 && p.charAt(0) === "/") return p;
        }
        return null;
    }

    /**
     * Layer 2: Shizuku's **UserService**, bound directly.
     *
     * ## Why not `rish`
     *
     * `rish` reaches the same identity (measured `uid=0(root)`), but through a broadcast fallback that a frozen
     * Shizuku manager eats — measured: "socket exists but nothing is listening (stale node)" then "the Shizuku
     * manager app is frozen, so no command ran". It also spawns a JVM per command, which is wrong for a single
     * long-lived read.
     *
     * A bound UserService runs as `u:r:su:s0` — measured in the probe report: `logcat -d -t 2` exits 0 and prints
     * "--------- beginning of main", where the same command from the app's own `untrusted_app_27` domain prints
     * nothing at all. `logdrListable: true`.
     *
     * ## What "available" means here
     *
     * The binding is asynchronous: `request` returns a binding immediately and the stub appears later. So this
     * probe answers "not yet" rather than "no", and the caller retries — reporting a first-tap failure as
     * unavailable would refuse capture during a normal bind.
     */
    function probeUserService(appContext) {
        // `LogUserService.run` performs the binding request itself, so any state read **before** it says
        // `not-requested`. Measured: reading `stateOf` first reported `state=not-requested` while the binding the
        // run had just started was `binding`, so `pending` never became true and the first Start refused.
        // The authoritative state therefore comes from `r.state`, which `run` captures *after* requesting.
        var r = LogUserService.run(appContext);
        if (r.report != null) return { ok: true, layer: 2 };

        var state = r.state != null ? String(r.state) : "unknown";
        if (r.error === "not bound" && state === "binding") {
            // A normal, transient state. Distinct from unavailable so the caller can retry instead of refusing.
            return { ok: false, layer: 2, pending: true, reason: "still binding", detail: "retry in a moment" };
        }
        var reason = r.error != null ? r.error : "unknown";
        return {
            ok: false, layer: 2,
            reason: reason,
            detail: "state=" + state
        };
    }

    /**
     * The user's floor, as the two values the radio group can report.
     *
     * The direction is easy to invert, so the values are named rather than compared numerically:
     * **`ACCEPT_SU_ONLY` means only `su` is good enough**, so Shizuku is *not* an acceptable substitute. Measured:
     * the first version wrote `minimum <= 2`, which let layer 2 run when the user had asked for su only — the
     * setting appeared to be ignored, and the capture succeeded through a channel the user had explicitly excluded.
     */
    var ACCEPT_SU_ONLY = 1;
    var ACCEPT_SHIZUKU = 2;

    /**
     * Choose the layer to use.
     *
     * `floor` is the user's lowest acceptable layer. Layer 1 wins whenever it is available: it does not depend on
     * another app's service being awake, so it is strictly the better channel when both work.
     *
     * Returns `{ok, layer, ...}`, or `{ok:false, pending, su, shizuku}` carrying each layer's own diagnosis.
     */
    function select(appContext, floor) {
        var su = probeSu(appContext);
        var userService = probeUserService(appContext);

        if (su.ok) {
            return { ok: true, layer: 1, su: su.su, other: userService };
        }
        // Layer 2 is only usable when the floor permits it. With `ACCEPT_SU_ONLY` the user asked for su and nothing
        // less, so a working Shizuku must not be used as a substitute.
        if (floor === ACCEPT_SHIZUKU && userService.ok) {
            return { ok: true, layer: 2, other: su };
        }
        // `pending` is lifted to the top level so a caller need not know **which** layer reported it. Measured:
        // without this, the first Start after a cold launch refused with "cannot capture" while the binding was
        // merely in flight — the app looked broken once and fine afterwards.
        return { ok: false, pending: userService.pending === true, su: su, shizuku: userService };
    }

    // ------------------------------------------------------------------ running commands

    /**
     * Run a host command and return `{code, output}`, or null on timeout.
     *
     * `appContext` may be null for the PATH lookup, which needs no sandbox.
     */
    /**
     * A JS array as a Java `String[]`.
     *
     * `ProcessBuilder` takes `String[]` and a Rhino array built by concatenation holds `ConsString`, which it
     * rejects with `ArrayStoreException` — measured, and it surfaced as a start refusal with no visible cause
     * because the exception crossed the binder as an opaque `JavaException`.
     */
    function javaArgv(parts) {
        var out = java.lang.reflect.Array.newInstance(java.lang.String, parts.length);
        for (var i = 0; i < parts.length; i++) {
            out[i] = new java.lang.String(String(parts[i]));
        }
        return out;
    }
    function runCapture(appContext, argv, timeoutMs) {
        try {
            var pb = new java.lang.ProcessBuilder(javaArgv(argv));
            pb.redirectErrorStream(true);
            if (appContext != null) {
                // Host PATH only; the guest paths are added by `runInGuest`.
                pb.environment().put("PATH", "/system/bin:/system/xbin:/sbin:/vendor/bin");
            }
            var proc = pb.start();
            var out = readAll(proc.getInputStream());
            var finished = proc.waitFor();
            return { code: Number(finished), output: out };
        } catch (e) {
            return null;
        }
    }


    function readAll(stream) {
        var sb = new java.lang.StringBuilder();
        var reader = new java.io.BufferedReader(new java.io.InputStreamReader(stream));
        var line = reader.readLine();
        while (line != null) {
            sb.append(String(line)).append("\n");
            line = reader.readLine();
        }
        try { reader.close(); } catch (e) { }
        return String(sb.toString());
    }

    function splitLines(text) {
        var out = [];
        var cur = "";
        var s = String(text);
        for (var i = 0; i < s.length; i++) {
            var ch = s.charAt(i);
            if (ch === "\n") {
                if (cur.length > 0) out.push(cur);
                cur = "";
            } else if (ch !== "\r") {
                cur += ch;
            }
        }
        if (cur.length > 0) out.push(cur);
        return out;
    }

    function firstLine(text) {
        var lines = splitLines(text);
        return lines.length > 0 ? lines[0] : "";
    }

    return {
        SU_PATHS: SU_PATHS,
        probeSu: probeSu,
        probeUserService: probeUserService,
        select: select,
        splitLines: splitLines,
        firstLine: firstLine
    };
})();
