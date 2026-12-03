// rhinoapp-src/logging/service.js
//
// The foreground Service that keeps a log capture alive across app switches.
//
// ## This one Service serves both start forms
//
// `startService` and `startForegroundService` are not two manifest entries — `startForeground` is a runtime call.
// They differ in obligation: the latter requires `startForeground` within ~5 s or the system kills the service with
// `did not then call Service.startForeground()`. So the only way to serve both is to **call `startForeground`
// unconditionally and first**, before anything that could be slow or refuse. `rhinoapp-src/virtdisp/service.js`
// does exactly that (`onStartCommand` opens with `goForeground(service)`), and it is launched with
// `am startservice` — a plain start — which is the proof that the unconditional call is harmless there.
//
// That ordering is not a style choice: the previous version probed the privilege layers first and only went
// foreground on success. Two measured facts make that fatal —
//
//   * SU probe runs `su -c id` with a **5 s** timeout because a Magisk-style grant prompt needs a human tap;
//   * the Shizuku UserService binding is asynchronous — measured: the first attempt reported `state=binding` and
//     only a later one succeeded, seconds apart.
//
// So probing first can exceed the 5 s budget before `startForeground` is ever reached, and the refusal path never
// reached it at all. Both are fixed by the same ordering.
//
// ## Why the Activity still probes
//
// The reason for a refusal has to be shown on screen, and a Service has no UI. So the Activity probes to decide
// whether to start this Service at all, and this file re-checks because it owns the state. The notification carries
// the outcome, so a refusal that happens here is still visible.
//
// Requires in scope: `LogCaptureService` and everything it uses, from `lib/`.

/** Payload key: the lowest privilege layer the user accepts. */
var EXTRA_MINIMUM = "logging.minimum";

/**
 * Notification channel, created as early as possible.
 *
 * `onCreate` rather than `onStartCommand` because `startForeground` must be reachable within ~5 s and the channel
 * has to exist first: measured in `virtdisp`, `startForeground` **fails silently** without one on API 26+.
 */
function onCreate(service) {
    log("logging service onCreate (intent not delivered yet)");
    LogCaptureService.ensureChannel(service);
}

/**
 * Start the capture.
 *
 * **`startForeground` first, unconditionally.** Everything slow or fallible comes after it, because the system's
 * deadline applies from the moment the service starts, not from the moment it succeeds.
 */
function onStartCommand(service, intent, flags, startId) {
    // Placeholder notification: the layer is not known yet. Updated below once the probe answers, so the user never
    // sees a stale "starting" line over a capture that is already running.
    LogCaptureService.goForeground(service, { layer: 0, file: null });

    var minimum = 2;
    try {
        if (intent != null && intent.hasExtra(EXTRA_MINIMUM)) {
            minimum = Number(intent.getIntExtra(EXTRA_MINIMUM, 2));
        }
    } catch (e) {
        log("could not read minimum from intent: " + e);
    }

    var r = LogCaptureService.start(service, minimum);
    if (!r.ok) {
        // Nothing is capturing, so keeping the service alive would leave a notification over a session that does
        // not exist. The Activity already showed the detailed reason; this only closes the empty shell.
        // **Log the reason.** A Service has no UI, and the Activity's status view reads `st.running`, which is
        // still false on a refusal — so without this line the only visible trace is "refused" with no cause,
        // which is exactly the silent-failure shape this app is supposed to avoid.
        log("start refused: reason=" + r.reason +
            " pending=" + r.pending +
            " su=" + (r.su != null ? r.su.reason : "(none)") +
            " shizuku=" + (r.shizuku != null ? r.shizuku.reason : "(none)") +
            " detail=" + (r.detail != null ? r.detail : "(none)"));
        try { service.stopForeground(true); } catch (e) { }
        try { service.stopSelf(startId); } catch (e) { }
        return Packages.android.app.Service.START_NOT_STICKY;
    }
    return Packages.android.app.Service.START_STICKY;
}

function onDestroy(service) {
    log("logging service onDestroy");
    LogCaptureService.stop(service);
}
