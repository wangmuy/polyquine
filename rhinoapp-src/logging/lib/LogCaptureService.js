// rhinoapp-src/logging/lib/LogCaptureService.js
//
// The foreground Service that keeps a log capture alive across app switches.
//
// ## Why a foreground Service
//
// A plain `startService` process is reclaimed on this ROM almost immediately — `rhinoapp-src/virtdisp/service.js`
// records a window that "flashes and disappears" without `startForeground`. Capture has the same shape: the user
// starts it, then leaves to reproduce the problem, which is exactly when the process would be backgrounded.
//
// ## Why the NotificationChannel comes first
//
// Measured in the same precedent: without a channel on API 26+, `startForeground` **fails silently**. The service
// then looks started and is not, which would surface as "capturing" over an empty file.
//
// ## Where the writer runs
//
// Layer 2 runs inside Shizuku's **UserService** (`u:r:su:s0`, measured: `logcat` exits 0 and prints normally there,
// where the app's own `untrusted_app_27` domain prints zero bytes). Layer 1 runs `su` directly as a child process.
// The app process itself never reads logcat — it cannot.
//
// Requires in scope: `LogLayers`, `LogStore`, `LogUserService`, `ProotRuntime`.

/**
 * Log under this app's tag.
 *
 * **Defined here rather than assumed from the host.** `ScriptedService` injects only `service` and `HostRefs`
 * (`ScriptedActivity` injects `activity`), and neither provides a `log` — the one in `index.js` is that file's own
 * helper. A lib file shared by both therefore cannot borrow it: measured, `goForeground` threw
 * `ReferenceError: "log" 未定义` from `onStartCommand`, which aborted the start *after* `startForeground` had already
 * succeeded, leaving a notification over a capture that never began.
 *
 * Guarded because logging must never be what breaks a capture.
 */
function log(msg) {
    try {
        Packages.android.util.Log.i("LoggingApp", String(msg));
    } catch (e) {
        // No java.util.Log available: nothing useful left to do, and throwing here would be worse than silence.
    }
}
var LogCaptureService = (function () {

    var CHANNEL_ID = "polyquine-log-capture";
    var NOTIFICATION_ID = 0x10C0;

    /** State lives in the process-wide registry, not this scope: `onCreate` builds a new Rhino scope every time. */
    var STATE_KEY = "logging-capture-state";

    function state() {
        var existing = null;
        try { existing = SingletonRegistry.get(STATE_KEY); } catch (e) { existing = null; }
        if (existing == null) {
            existing = { running: false, layer: 0, file: null, startedAt: 0, writer: null, suPath: null, bytes: 0 };
            try { SingletonRegistry.put(STATE_KEY, existing); } catch (e) { }
        }
        return existing;
    }

    /**
     * Notification channel, created once.
     *
     * `IMPORTANCE_LOW` because a capture running is not news: it must be visible and must not pop a heads-up.
     */
    function ensureChannel(service) {
        if (Packages.android.os.Build.VERSION.SDK_INT < 26) return CHANNEL_ID;
        try {
            var nm = service.getSystemService(Packages.android.content.Context.NOTIFICATION_SERVICE);
            if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                var ch = new Packages.android.app.NotificationChannel(
                    CHANNEL_ID, "Log capture", Packages.android.app.NotificationManager.IMPORTANCE_LOW);
                ch.setDescription("Captures this app's logcat to a file");
                nm.createNotificationChannel(ch);
            }
        } catch (e) {
            log("channel setup failed: " + e);
        }
        return CHANNEL_ID;
    }

    function buildNotification(service, st) {
        // `layer === 0` is the placeholder shown between `startForeground` and the probe's answer. It exists
        // because the call has to come first (see `service.js`), and saying "layer 0" would read as a bug.
        var text;
        if (st.layer === 0) {
            text = "Checking privilege layer...";
        } else {
            text = "layer " + st.layer + (st.layer === 1 ? " (su)" : " (Shizuku)") +
                (st.file != null ? " · " + st.file.getName() : "");
        }
        var b = new Packages.android.app.Notification.Builder(service, ensureChannel(service));
        b.setContentTitle("Capturing log");
        b.setContentText(String(text));
        b.setSmallIcon(Packages.android.R$drawable.ic_menu_save);
        b.setOngoing(true);
        b.setShowWhen(false);
        return b.build();
    }

    function goForeground(service, st) {
        try {
            service.startForeground(NOTIFICATION_ID, buildNotification(service, st));
            log("foreground ok");
            return true;
        } catch (e) {
            // Not fatal: the capture still runs, it just may not survive being backgrounded. Say so rather than
            // pretending, because surviving the background is the whole reason this is a foreground Service.
            log("foreground failed, capture may not survive backgrounding: " + e);
            return false;
        }
    }

    // ------------------------------------------------------------------ start

    /**
     * Begin a session.
     *
     * Returns `{ok, layer}` or `{ok:false, su, rish}` carrying each layer's own diagnosis. A `pending` layer means
     * the binding is still in flight — the caller should retry rather than report a refusal.
     */
    function start(service, minimum) {
        var st = state();
        if (st.running) return { ok: true, layer: st.layer, already: true };

        var chosen = LogLayers.select(appContext, minimum);
        if (!chosen.ok) {
            var pending = (chosen.shizuku != null && chosen.shizuku.pending) ? true : false;
            return { ok: false, pending: pending, su: chosen.su, rish: chosen.shizuku };
        }

        var tagList = LogStore.readTagList();
        var file = LogStore.newSessionFile();
        if (file == null) return { ok: false, reason: "cannot create a file under files/logs" };

        var started = chosen.layer === 1
            ? startWithSu(file, tagList)
            : startWithUserService(file, tagList);
        if (!started.ok) {
            // Nothing was written: do not leave a session that looks running over an empty file.
            try { file.delete(); } catch (e) { }
            return started;
        }

        st.running = true;
        st.layer = chosen.layer;
        st.file = file;
        st.startedAt = new java.lang.System.currentTimeMillis();
        st.suPath = chosen.su != null ? chosen.su : null;
        goForeground(service, st);
        log("capture started: layer=" + chosen.layer + " file=" + file.getName());
        return { ok: true, layer: chosen.layer };
    }

    /**
     * Layer 1: `su -c 'logcat ...'` as a child of the app.
     *
     * The command redirects into the file itself, so nothing has to read its stream — `su`'s child is a real
     * process and survives as long as it is not killed.
     */
    /**
     * A JS array as a Java `String[]`, for `ProcessBuilder`.
     *
     * A Rhino array built by concatenation holds `ConsString` elements, which `String[]` rejects with
     * `ArrayStoreException`. Same reason as `LogLayers.javaArgv`.
     */
    function javaArgv(parts) {
        var out = java.lang.reflect.Array.newInstance(java.lang.String, parts.length);
        for (var i = 0; i < parts.length; i++) {
            out[i] = new java.lang.String(String(parts[i]));
        }
        return out;
    }
    function startWithSu(file, tagList) {
        var st = state();
        var su = st.suPath != null ? String(st.suPath) : "/system/bin/su";
        var cmd = LogStore.logcatArgs(tagList, "'" + file.getAbsolutePath() + "'");
        try {
            var proc = new java.lang.ProcessBuilder(javaArgv([su, "-c", cmd])).redirectErrorStream(true).start();
            st.writer = proc;
            return { ok: true };
        } catch (e) {
            return { ok: false, reason: "su writer failed: " + e };
        }
    }

    /**
     * Layer 2: the loaded handler inside Shizuku's UserService.
     *
     * The handler owns the `logcat` process and its output file; this side only starts and stops it. That split is
     * why the handler takes the output path as an argument rather than reading a stream back across the binder.
     */
    function startWithUserService(file, tagList) {
        var r = LogUserService.invoke(appContext, "start", {
            path: file.getAbsolutePath(),
            tags: tagList
        });
        if (r.error != null) return { ok: false, reason: r.error, detail: r.state };
        if (r.ok === false) return { ok: false, reason: r.reason != null ? r.reason : "handler refused" };
        return { ok: true };
    }

    // ------------------------------------------------------------------ stop

    function stop(service) {
        var st = state();
        if (!st.running) return { ok: true, already: true };

        var bytes = 0;
        if (st.layer === 2) {
            var r = LogUserService.invoke(appContext, "stop", {});
            if (r.bytes != null) bytes = Number(r.bytes);
        } else {
            try {
                if (st.writer != null && st.writer.isAlive()) st.writer.destroy();
            } catch (e) {
                log("destroy writer failed: " + e);
            }
        }
        st.writer = null;
        st.running = false;

        var kept = LogStore.prune();
        try { service.stopForeground(true); } catch (e) { }
        try { service.stopSelf(); } catch (e) { }

        log("capture stopped, " + bytes + " bytes, kept " + kept + " file(s)");
        return { ok: true, kept: kept, bytes: bytes };
    }

    /**
     * Current state, including the size.
     *
     * Size comes from the file rather than the writer, so it is right for both layers and needs no extra call into
     * the privileged side.
     */
    function status() {
        var st = state();
        var bytes = 0;
        try { if (st.file != null && st.file.exists()) bytes = Number(st.file.length()); } catch (e) { }
        return {
            running: st.running,
            layer: st.layer,
            file: st.file != null ? String(st.file.getName()) : null,
            startedAt: st.startedAt,
            bytes: bytes
        };
    }

    return {
        start: start,
        stop: stop,
        status: status,
        ensureChannel: ensureChannel,
        // Exported because the caller must reach it **before** doing anything slow: the system's 5 s deadline
        // runs from the service start, not from a successful probe. See service.js.
        goForeground: goForeground,
        CHANNEL_ID: CHANNEL_ID
    };
})();

// ------------------------------------------------------------------ ScriptedService entry points

function onCreate(service) {
    log("logging service onCreate");
    LogCaptureService.ensureChannel(service);
}

function onStartCommand(service, intent, flags, startId) {
    return Packages.android.app.Service.START_STICKY;
}

function onDestroy(service) {
    log("logging service onDestroy");
    LogCaptureService.stop(service);
}
