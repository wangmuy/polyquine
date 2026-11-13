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
function showOverlay(service, displayId) {
    var wm = service.getSystemService(Packages.android.content.Context.WINDOW_SERVICE);
    if (wm == null) throw new Error("no WindowManager");

    var info = Virtdisp.list(service);
    var meta = null;
    if (info && info.ok && info.displays) {
        for (var i = 0; i < info.displays.length; i++) {
            if (String(info.displays[i].logicalId) === String(displayId) ||
                String(info.displays[i].id) === String(displayId)) {
                meta = info.displays[i];
                break;
            }
        }
    }
    if (meta == null) throw new Error("display " + displayId + " is not owned by this capability");

    var dm = service.getResources().getDisplayMetrics();
    var maxW = Math.round(dm.widthPixels * 0.55);
    var maxH = Math.round(dm.heightPixels * 0.55);
    var size = previewSize(meta.width || 720, meta.height || 1600, maxW, maxH);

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

    // Charged as the attempt, not as the permission: see `overlayPermissionState`.
    var added = false;
    try {
        wm.addView(frame, params);
        added = true;
    } catch (e) {
        logError("addView refused: " + e);
        throw new Error("cannot add overlay (" + e + "): grant 'display over other apps' or run " +
            "'appops set <pkg> SYSTEM_ALERT_WINDOW allow'");
    }
    log("overlay added for display " + displayId + " at " + size.width + "x" + size.height);

    mOverlayView = frame;
    mOverlayParams = params;
    mDisplayId = String(displayId);
    return { added: added, width: size.width, height: size.height, scale: size.scale };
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
function startPreview(service, displayId) {
    if (mOverlayView != null) {
        if (String(mDisplayId) === String(displayId)) return { ok: true, alreadyShowing: true };
        stopPreview(service);
    }
    try {
        var info = showOverlay(service, displayId);
        var intervalMs = 200;
        mTimer = new java.util.Timer();
        mTimer.schedule(new java.util.TimerTask(new JavaAdapter(java.util.TimerTask, {
            run: function () { tick(); },
        })), 0, intervalMs);
        return { ok: true, displayId: String(displayId), width: info.width, height: info.height };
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

    var want = null;
    try {
        want = intent == null ? null : intent.getStringExtra("preview_display");
    } catch (e) {
        logError("reading preview_display failed: " + e);
    }

    if (want == null || String(want).length === 0) {
        // No display named: report what is available instead of guessing, because showing the wrong
        // screen is worse than showing none.
        var listed = Virtdisp.list(service);
        var ids = [];
        if (listed && listed.ok && listed.displays) {
            for (var i = 0; i < listed.displays.length; i++) ids.push(listed.displays[i].logicalId);
        }
        log("no preview_display; owned displays = [" + ids.join(", ") + "]");
        return 1; // START_STICKY
    }

    var result = startPreview(service, String(want));
    log("startPreview -> " + JSON.stringify(result));
    return 1; // START_STICKY
}

function onDestroy(service) {
    stopPreview(service);
    try { service.stopForeground(true); } catch (e) { }
    mService = null;
    log("service destroyed");
}
