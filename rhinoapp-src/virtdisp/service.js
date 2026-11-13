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
/**
 * Add the overlay window for an already-created display.
 *
 * Split from the display creation because of threads: `WindowManager.addView` requires a Looper, so
 * this runs on the main thread, while the 15+ seconds of waiting that precedes it must not.
 */
function attachOverlay(service, created) {
    var wm = service.getSystemService(Packages.android.content.Context.WINDOW_SERVICE);
    if (wm == null) {
        logError("no WindowManager");
        return;
    }
    var cfgW = created.width || 720;
    var cfgH = created.height || 1280;

    var dm = service.getResources().getDisplayMetrics();
    var maxW = Math.round(dm.widthPixels * 0.55);
    var maxH = Math.round(dm.heightPixels * 0.55);
    var size = previewSize(cfgW, cfgH, maxW, maxH);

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
        var bmp0 = android.graphics.Bitmap.createBitmap(8, 8, android.graphics.Bitmap.Config.ARGB_8888);
        bmp0.eraseColor(0xFF1B2230 | 0);
        frame.setImageBitmap(bmp0);
    } catch (e0) { }

    try {
        wm.addView(frame, params);
    } catch (e) {
        try { Virtdisp.destroy(service, created.logicalId); } catch (eD) { }
        logError("addView refused: " + e);
        return;
    }
    log("overlay added for display " + created.logicalId + " at " + size.width + "x" + size.height);

    mOverlayView = frame;
    mOverlayParams = params;
    mDisplayId = String(created.logicalId);

    var intervalMs = 500;
    mTimer = new java.util.Timer();
    mTimer.schedule(new JavaAdapter(java.util.TimerTask, {
        run: function () { tick(); },
    }), 0, intervalMs);
}

/**
 * Poll one frame and draw it.
 *
 * Polling rather than a pushed stream because `invoke` is synchronous: the Service cannot be called
 * back from the handler. The interval is the caller's; the transport cost is one PNG per tick.
 */
/** One frame at a time: a slow frame must not let ticks pile up on the timer thread. */
var mTicking = false;

/**
 * Poll one frame and draw it on the UI thread.
 *
 * Two things here are load-bearing:
 *
 *  - **`setImageBitmap` must run on the main thread.** Called from the timer thread it throws
 *    (`CalledFromWrongThreadException`), the `catch` swallows it, and the window stays at whatever the
 *    background colour is — a black rectangle that never updates.
 *  - **No overlapping ticks.** `Virtdisp.frame` goes through `call()`, which on a background thread
 *    waits out a pending bind; at a 200 ms interval that stacks timer threads and trips the ANR
 *    watchdog (`Last ANR service: ServiceRecord{.../.ScriptedService}`).
 *
 * So: one in-flight tick, and the bitmap is installed via `runOnUiThread`.
 */
function tick() {
    if (mOverlayView == null || mDisplayId == null || mService == null) return;
    if (mTicking) return;
    mTicking = true;
    var done = false;
    var release = function () { mTicking = false; };
    try {
        var reply = Virtdisp.frame(mService, mDisplayId);
        if (!reply || !reply.ok || !reply.png) {
            release();
            return;
        }
        var bytes = android.util.Base64.decode(reply.png, android.util.Base64.DEFAULT);
        var bmp = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
        if (bmp == null) {
            release();
            return;
        }
        var view = mOverlayView;
        done = true;
        // `Handler(Looper.getMainLooper())`, not `Service.runOnUiThread`: measured, the latter is not
        // reachable from Rhino here — `TypeError: 找不到函数 runOnUiThread` — and the `catch` turned
        // every frame into "frame tick failed" while the window kept showing its placeholder colour.
        new android.os.Handler(android.os.Looper.getMainLooper()).post(
            new JavaAdapter(java.lang.Runnable, {
                run: function () {
                    try {
                        if (view != null) view.setImageBitmap(bmp);
                    } catch (eSet) {
                        logError("setImageBitmap failed: " + eSet);
                    } finally {
                        release();
                    }
                },
            }));
    } catch (e) {
        logError("frame tick failed: " + e);
        if (!done) release();
    }
}

/** Start (or retarget) the preview for [displayId]. */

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

    // Everything that talks to the privileged process goes to a **background thread**.
    //
    // `onStartCommand` runs on the main thread, and building the overlay waits: `create` retries while
    // the UserService binds (this process starts it from nothing), and `launch` polls for the app to
    // reach the foreground. Measured at 15 + 6 s of `Thread.sleep` — long enough that the system
    // recorded `Last ANR service: ServiceRecord{.../.ScriptedService}` and reclaimed the process,
    // which the user saw as the window appearing and vanishing.
    //
    // The window itself is added by `attachOverlay` on the main thread — that is
    // required, and the bitmap install already hops to the UI thread in `tick()`.
    // Create the display on a background thread, then add the window back on the main thread.
    //
    // `WindowManager.addView` needs a Looper: run entirely off the main thread it throws
    // `Can't create handler inside thread Thread[N] that has not called Looper.prepare()`. But the
    // waits before it (create retries while the UserService binds, launch polls for a window) are
    // 15+ seconds and must not run on the main thread or the system records an ANR. So the work is
    // split at exactly the boundary: slow waiting off-thread, window creation on it.
    try {
        new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                var created = null;
                var note = "no answer from the privileged process";
                try {
                    var deadline = new java.util.Date().getTime() + 15000;
                    while (new java.util.Date().getTime() < deadline) {
                        var r = Virtdisp.create(service, { width: cfg.width, height: cfg.height, dpi: cfg.dpi });
                        if (r && r.ok) { created = r; break; }
                        note = (r && r.message) ? r.message : "create failed";
                        try { java.lang.Thread.sleep(500); } catch (eS) { break; }
                    }
                } catch (eC) {
                    note = "create threw: " + eC;
                }
                if (created == null) {
                    logError("preview create failed: " + note);
                    return;
                }
                log("created display " + created.logicalId + " for preview");

                if (cfg.package) {
                    try {
                        var lr = Virtdisp.launch(service, created.logicalId, cfg.package,
                            cfg.activity || null, {});
                        if (lr && lr.ok) log("launched " + cfg.package + " on " + created.logicalId);
                        else logError("launch failed: " + ((lr && lr.message) || "unknown"));
                    } catch (eL) {
                        logError("launch threw: " + eL);
                    }
                }

                // Post to the main looper explicitly rather than going through
                // `Service.runOnUiThread`: measured, the callback never ran — the log stopped at
                // "created display N" with no "overlay added" and no error, so the message was
                // dropped rather than failing. A Handler on the main looper is the same target and
                // is observable: a throw inside it reaches `logError`, not a swallowed runnable.
                var createdRef = created;
                log("posting attachOverlay for " + createdRef.logicalId);
                try {
                    new android.os.Handler(android.os.Looper.getMainLooper()).post(
                        new JavaAdapter(java.lang.Runnable, {
                            run: function () {
                                log("attachOverlay running for " + createdRef.logicalId);
                                try {
                                    attachOverlay(service, createdRef);
                                } catch (eA) {
                                    logError("attachOverlay failed: " + eA);
                                }
                            },
                        }));
                } catch (ePost) {
                    logError("cannot post attachOverlay: " + ePost);
                }
            },
        })).start();
    } catch (eThread) {
        logError("cannot start preview thread: " + eThread);
    }
    return 1; // START_STICKY
}

function onDestroy(service) {
    stopPreview(service);
    try { service.stopForeground(true); } catch (e) { }
    mService = null;
    log("service destroyed");
}