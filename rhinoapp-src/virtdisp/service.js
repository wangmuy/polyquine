// service.js — virtdisp preview: show a virtual display in a floating window.
//
// ## Why a Service and not the Activity
//
// The point is to let a user watch what an agent is doing on a virtual display **without leaving
// whatever they were doing**. An Activity necessarily becomes the foreground task, so it cannot
// serve that purpose. A foreground Service plus a `TYPE_APPLICATION_OVERLAY` window leaves the
// user's current app untouched — measured: the resumed Activity stays the same across adding the
// window.
//
// ## Why foreground
//
// A merely-started service is reclaimed as soon as its script returns, and the overlay dies with
// the process. Foreground (with a notification) is what keeps both alive. This is not politeness:
// without it the window appears and then vanishes within a second.
//
// ## What it does not do (yet)
//
// No touch pass-through. The preview is read-only by design: a tap needs view→display coordinate
// mapping plus an injection round trip, and getting that wrong sends taps to the wrong place. It
// can be added behind an explicit switch once someone actually wants to take over.

var mService = null;
var mOverlayView = null;
var mOverlayParams = null;
var mDisplayId = null;
var mTimer = null;

var NOTIFICATION_ID = 0x7664; // "vd"

function log(msg) {
    try { android.util.Log.i("virtdisp-preview", String(msg)); } catch (e) { }
}

function logError(msg) {
    try { android.util.Log.e("virtdisp-preview", String(msg)); } catch (e) { }
}

/**
 * Current overlay permission, decided by an **attempt** rather than by `canDrawOverlays`.
 *
 * dsh-Go documents why: on some vendor builds (vivo among them) `Settings.canDrawOverlays` is wrong
 * in both directions, and the actual answer only comes from trying to add the window. So this
 * function reports what the last attempt did.
 */
function overlayPermissionState(ctx) {
    try {
        var canDraw = Packages.android.provider.Settings.canDrawOverlays(ctx);
        return { canDraw: canDraw };
    } catch (e) {
        return { canDraw: false, error: String(e) };
    }
}

function buildNotification(ctx) {
    var builder = new Packages.android.app.Notification.Builder(ctx);
    builder.setContentTitle("virtdisp preview");
    builder.setContentText(mDisplayId == null ? "starting" : ("display " + mDisplayId));
    builder.setSmallIcon(android.R.drawable.ic_menu_view);
    if (Packages.android.os.Build.VERSION.SDK_INT >= 26) {
        builder.setChannelId(ensureChannel(ctx));
    }
    return builder.build();
}

/** Notification channels are required from API 26; without one `startForeground` silently fails. */
function ensureChannel(ctx) {
    var CHANNEL_ID = "virtdisp-preview";
    if (Packages.android.os.Build.VERSION.SDK_INT < 26) return CHANNEL_ID;
    try {
        var nm = ctx.getSystemService(Packages.android.content.Context.NOTIFICATION_SERVICE);
        if (nm.getNotificationChannel(CHANNEL_ID) == null) {
            var ch = new Packages.android.app.NotificationChannel(
                CHANNEL_ID, "virtdisp preview", Packages.android.app.NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Shows a virtual display in a floating window");
            nm.createNotificationChannel(ch);
        }
    } catch (e) {
        logError("channel setup failed: " + e);
    }
    return CHANNEL_ID;
}

function goForeground(service) {
    try {
        service.startForeground(NOTIFICATION_ID, buildNotification(service));
        log("foreground ok");
        return true;
    } catch (e) {
        // Not fatal: without foreground the window still shows, it just may not survive. Say so
        // rather than failing the whole start.
        logError("startForeground failed: " + e);
        return false;
    }
}

/** Size the preview to keep the display's aspect ratio inside a fixed box. */
function previewSize(displayWidth, displayHeight, maxW, maxH) {
    var scale = Math.min(maxW / displayWidth, maxH / displayHeight);
    return {
        width: Math.max(1, Math.round(displayWidth * scale)),
        height: Math.max(1, Math.round(displayHeight * scale)),
        scale: scale,
    };
}

/**
 * Add the overlay window.
 *
 * Flags chosen deliberately:
 *   FLAG_NOT_FOCUSABLE     — must not steal input focus from the user's app
 *   FLAG_NOT_TOUCH_MODAL   — taps outside the window go to the app underneath
 *   FLAG_LAYOUT_NO_LIMITS  — allow positioning without inset clamping
 */
/**
 * Create a display **in this process** and show it in a floating window.
 *
 * ## Why the Service creates its own display
 *
 * A display belongs to the privileged process that made it: `owned` is a per-process map, and
 * `UserServiceBinder` keeps one binding per **process**. The panel (`ScriptedActivity`) and this
 * overlay (`ScriptedService`) are separate processes, so each gets its own UserService and neither
 * can see the other's displays. Measured: handing the panel's logical id to this Service yields
 * `display N is not owned by this capability (owned: 0)` — its own process answering, with nothing in
 * the map.
 *
 * So `preview` owns what it shows. That also matches the honest lifecycle: a window the user is
 * watching should exist exactly as long as the window does.
 *
 * Retries the bind because this process starts its UserService from nothing; the first answer arrives
 * a second or two later, and asking once would turn a race into a misleading refusal.
 */
function showOverlay(service, cfg) {
    var wm = service.getSystemService(Packages.android.content.Context.WINDOW_SERVICE);
    if (wm == null) throw new Error("no WindowManager");

    var created = null;
    var deadline = new java.util.Date().getTime() + 15000;
    var lastNote = "no answer from the privileged process";
    while (new java.util.Date().getTime() < deadline) {
        var r = Virtdisp.create(service, { width: cfg.width, height: cfg.height, dpi: cfg.dpi });
        if (r && r.ok) { created = r; break; }
        lastNote = (r && r.message) ? r.message : "create failed";
        try { java.lang.Thread.sleep(500); } catch (eSleep) { break; }
    }
    if (created == null) throw new Error(lastNote);
    log("created display " + created.logicalId + " for preview");

    if (cfg.package) {
        var lr = Virtdisp.launch(service, created.logicalId, cfg.package, cfg.activity || null, {});
        if (lr && lr.ok) log("launched " + cfg.package + " on " + created.logicalId);
        else logError("launch failed: " + ((lr && lr.message) || "unknown"));
    }

    var dm = service.getResources().getDisplayMetrics();
    var maxW = Math.round(dm.widthPixels * 0.55);
    var maxH = Math.round(dm.heightPixels * 0.55);
    var size = previewSize(created.width || cfg.width, created.height || cfg.height, maxW, maxH);

    var LP = Packages.android.view.WindowManager.LayoutParams;
    var params = new LP(
        size.width,
        size.height,
        LP.TYPE_APPLICATION_OVERLAY,
        LP.FLAG_NOT_FOCUSABLE | LP.FLAG_NOT_TOUCH_MODAL | LP.FLAG_LAYOUT_NO_LIMITS,
        Packages.android.graphics.PixelFormat.TRANSLUCENT);
    params.gravity = Packages.android.view.Gravity.TOP | Packages.android.view.Gravity.START;
    params.x = Math.round(dm.widthPixels * 0.02);
    params.y = Math.round(dm.heightPixels * 0.10);

    var frame = new Packages.android.widget.ImageView(service);
    frame.setBackgroundColor(0xFF101418 | 0);
    frame.setScaleType(Packages.android.widget.ImageView.ScaleType.FIT_CENTER);

    try {
        wm.addView(frame, params);
    } catch (e) {
        // The display exists now; leaving it behind would leak one per failed attempt.
        try { Virtdisp.destroy(service, created.logicalId); } catch (eD) { }
        logError("addView refused: " + e);
        throw new Error("cannot add overlay (" + e + "): grant 'display over other apps' or run " +
            "'appops set <pkg> SYSTEM_ALERT_WINDOW allow'");
    }
    log("overlay added for display " + created.logicalId + " at " + size.width + "x" + size.height);

    mOverlayView = frame;
    mOverlayParams = params;
    mDisplayId = String(created.logicalId);
    return { width: size.width, height: size.height, logicalId: created.logicalId };
}

/**
 * Poll one frame and draw it.
 *
 * Polling rather than a pushed stream because `invoke` is synchronous: the Service cannot be called
 * back from the handler. The interval is the caller's; the transport cost is one PNG per tick.
 */
function tick() {
    if (mOverlayView == null || mDisplayId == null || mService == null) return;
    try {
        var reply = Virtdisp.frame(mService, mDisplayId);
        if (!reply || !reply.ok || !reply.png) {
            return;
        }
        var bytes = android.util.Base64.decode(reply.png, android.util.Base64.DEFAULT);
        var bmp = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
        if (bmp != null) {
            mOverlayView.setImageBitmap(bmp);
        }
    } catch (e) {
        logError("frame tick failed: " + e);
    }
}

/** Start (or retarget) the preview for [displayId]. */
function startPreview(service, cfg) {
    if (mOverlayView != null) stopPreview(service);
    try {
        var info = showOverlay(service, cfg);
        var intervalMs = 200;
        mTimer = new java.util.Timer();
        // The adapter **is** the TimerTask — wrapping it in `new java.util.TimerTask(...)` again makes
        // the inner `run` unreachable and the timer thread dies inside `toString`. (Same trap as
        // D7.8 in AGENTS.md; it produced a real crash here, not a silent no-op.)
        mTimer.schedule(new JavaAdapter(java.util.TimerTask, {
            run: function () { tick(); },
        }), 0, intervalMs);
        return { ok: true, logicalId: String(info.logicalId), width: info.width, height: info.height };
    } catch (e) {
        stopPreview(service);
        return { ok: false, message: String(e) };
    }
}

function stopPreview(service) {
    if (mTimer != null) {
        try { mTimer.cancel(); } catch (e0) { }
        mTimer = null;
    }
    if (mOverlayView != null) {
        try {
            service.getSystemService(Packages.android.content.Context.WINDOW_SERVICE)
                .removeView(mOverlayView);
        } catch (e1) {
            logError("removeView failed: " + e1);
        }
        mOverlayView = null;
        mOverlayParams = null;
    }
    // The display was created by this Service, so it is this Service's to release: leaving it would
    // accumulate one orphaned virtual display per preview.
    if (mDisplayId != null) {
        try {
            var r = Virtdisp.destroy(service, mDisplayId);
            log("released display " + mDisplayId + " -> " + JSON.stringify(r));
        } catch (e0) {
            logError("releasing display " + mDisplayId + " failed: " + e0);
        }
    }
    mDisplayId = null;
    log("preview stopped");
    return { ok: true };
}

// ---------------------------------------------------------------- lifecycle

function onCreate(service) {
    mService = service;
    log("service created; Virtdisp=" + (typeof Virtdisp === "undefined" ? "MISSING" : "present"));
}

/**
 * Entry point. Reads `preview_display` from the Intent.
 *
 * `START_STICKY`: if the system reclaims the process, the overlay is gone but the user's expectation
 * ("it should still be showing") is not. Coming back is closer to correct than staying dead; the
 * script has no state worth preserving, so a restart simply re-adds the window.
 */
function onStartCommand(service, intent, flags, startId) {
    mService = service;
    goForeground(service);

    var stop = false;
    var cfg = { width: 720, height: 1280, dpi: 320, package: null, activity: null };
    try {
        if (intent != null) {
            // `am startservice --es` can only pass a **String**, so `getBooleanExtra` reads nothing and
            // a stop request would silently start a second preview. Accept both shapes: the string the
            // CLI actually sends, and a real boolean if a caller builds the Intent itself.
            var stopRaw = intent.getStringExtra("preview_stop");
            if (stopRaw != null && String(stopRaw).length > 0 && String(stopRaw) !== "false" &&
                String(stopRaw) !== "0") {
                stop = true;
            } else {
                stop = intent.getBooleanExtra("preview_stop", false);
            }
            cfg.width = intent.getIntExtra("preview_width", 720);
            cfg.height = intent.getIntExtra("preview_height", 1280);
            cfg.dpi = intent.getIntExtra("preview_dpi", 320);
            var p = intent.getStringExtra("preview_package");
            if (p != null && String(p).length > 0) cfg.package = String(p);
            var a = intent.getStringExtra("preview_activity");
            if (a != null && String(a).length > 0) cfg.activity = String(a);
        }
    } catch (eRead) {
        logError("reading preview extras failed: " + eRead);
    }

    if (stop) {
        stopPreview(service);
        return 1; // START_STICKY
    }

    var result = startPreview(service, cfg);
    log("startPreview -> " + JSON.stringify(result));
    return 1; // START_STICKY
}

function onDestroy(service) {
    stopPreview(service);
    try { service.stopForeground(true); } catch (e) { }
    mService = null;
    log("service destroyed");
}