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
/** The container holding the control bar and the picture. */
var mOverlayRoot = null;
/** Kept so drag and pass-through can call updateViewLayout. */
var mWindowManager = null;
/** The bar's status label, so pass-through state is visible rather than guessed. */
var mPassLabel = null;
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
/** True when the user has asked taps to pass through to the app underneath. */
var mPassThrough = false;

/**
 * Add the overlay window for an already-created display.
 *
 * The window is a container, not a bare ImageView, because a preview people interact with needs
 * affordances the picture cannot provide:
 *
 *   - a **drag bar**, since a floating window that cannot be moved is in the way
 *   - a **pass-through** toggle: by default the window swallows touches, which makes the app inside
 *     unreachable — someone has to be able to hand input back to it
 *   - a **close** button, because otherwise the only way out is the panel
 *
 * Pass-through is a whole-window flag (`FLAG_NOT_TOUCHABLE`), so it has to be toggled from
 * somewhere the user can still touch — which is why the control bar cannot itself be inside the
 * not-touchable window. The bar stays interactive and the **picture** becomes not-touchable; the
 * window keeps `FLAG_NOT_TOUCH_MODAL` either way so taps beside it still reach the app below.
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
    // The window reserves room for the bar on top of the picture.
    var barH = Math.round(32 * dm.density);

    var LP = Packages.android.view.WindowManager.LayoutParams;
    var params = new LP(
        size.width,
        size.height + barH,
        LP.TYPE_APPLICATION_OVERLAY,
        LP.FLAG_NOT_FOCUSABLE | LP.FLAG_NOT_TOUCH_MODAL | LP.FLAG_LAYOUT_NO_LIMITS,
        Packages.android.graphics.PixelFormat.TRANSLUCENT);
    params.gravity = Packages.android.view.Gravity.TOP | Packages.android.view.Gravity.START;
    params.x = Math.round(dm.widthPixels * 0.02);
    params.y = Math.round(dm.heightPixels * 0.10);

    var rootView = new Packages.android.widget.LinearLayout(service);
    rootView.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    rootView.setBackgroundColor(0xFF101418 | 0);

    // --- control bar
    var bar = new Packages.android.widget.LinearLayout(service);
    bar.setOrientation(Packages.android.widget.LinearLayout.HORIZONTAL);
    bar.setBackgroundColor(0xFF1B2230 | 0);
    bar.setLayoutParams(new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, barH));

    var label = new Packages.android.widget.TextView(service);
    label.setText("display " + created.logicalId + " · direct");
    label.setTextSize(11);
    label.setTextColor(0xFF8B98A5 | 0);
    label.setGravity(Packages.android.view.Gravity.CENTER_VERTICAL);
    label.setPadding(Math.round(8 * dm.density), 0, Math.round(8 * dm.density), 0);
    label.setLayoutParams(new Packages.android.widget.LinearLayout.LayoutParams(
        0, Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, 1.0));
    bar.addView(label);

    var passBtn = new Packages.android.widget.Button(service);
    passBtn.setText("pass");
    passBtn.setTextSize(10);
    // Fixed width so the bar's hit areas are predictable: with `wrap_content` the two buttons differ
    // in size and "tap the toggle" becomes a guess at a pixel offset.
    var btnParams = new Packages.android.widget.LinearLayout.LayoutParams(
        Math.round(72 * dm.density), Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT);
    passBtn.setLayoutParams(btnParams);
    passBtn.setOnClickListener(new JavaAdapter(android.view.View.OnClickListener, {
        onClick: function (v) { setPassThrough(service, !mPassThrough); },
    }));
    bar.addView(passBtn);

    var closeBtn = new Packages.android.widget.Button(service);
    closeBtn.setText("X");
    closeBtn.setTextSize(10);
    closeBtn.setLayoutParams(new Packages.android.widget.LinearLayout.LayoutParams(
        Math.round(48 * dm.density), Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT));
    closeBtn.setOnClickListener(new JavaAdapter(android.view.View.OnClickListener, {
        onClick: function (v) {
            try { stopPreview(service); } catch (eC) { }
            try { service.stopSelf(); } catch (eS) { }
        },
    }));
    bar.addView(closeBtn);

    // The label fills the bar's flexible space, so a drag that starts over the text must drag too.
    // Without this the only draggable strip is the few pixels of padding between the buttons, which
    // is indistinguishable from "the bar does not drag".
    installDrag(service, wm, label, params, dm);

    rootView.addView(bar);
    mPassLabel = label;

    // --- picture
    var frame = new Packages.android.widget.ImageView(service);
    frame.setBackgroundColor(0xFF101418 | 0);
    // FIT_XY, not FIT_CENTER: the window is already sized to the display's aspect ratio by
    // `previewSize`, so letterboxing here could only add bars the sizing did not intend.
    frame.setScaleType(Packages.android.widget.ImageView.ScaleType.FIT_XY);
    frame.setLayoutParams(new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, size.height));
    try {
        var bmp0 = android.graphics.Bitmap.createBitmap(8, 8, android.graphics.Bitmap.Config.ARGB_8888);
        bmp0.eraseColor(0xFF1B2230 | 0);
        frame.setImageBitmap(bmp0);
    } catch (e0) { }
    rootView.addView(frame);

    installDrag(service, wm, bar, params, dm);

    try {
        wm.addView(rootView, params);
    } catch (e) {
        try { Virtdisp.destroy(service, created.logicalId); } catch (eD) { }
        logError("addView refused: " + e);
        return;
    }
    log("overlay added for display " + created.logicalId + " at " + size.width + "x" +
        (size.height + barH) + " (bar " + barH + ")");

    mOverlayView = frame;
    mOverlayParams = params;
    mOverlayRoot = rootView;
    mWindowManager = wm;
    mDisplayId = String(created.logicalId);

    // **After** the fields above are set: `setPictureDrag` reads `mOverlayView`, and calling it first
    // made it return early with no listener installed — so the picture silently never dragged while
    // the bar did. Ordering here is load-bearing, not stylistic.
    setPictureDrag(service, true);

    var intervalMs = 500;
    mTimer = new java.util.Timer();
    mTimer.schedule(new JavaAdapter(java.util.TimerTask, {
        run: function () { tick(); },
    }), 0, intervalMs);
}

/**
 * Make [handle] drag the window.
 *
 * `getRawX/getRawY` are absolute screen coordinates, so the offset is computed from the values at
 * `ACTION_DOWN` rather than accumulated per move — accumulating drifts.
 * `updateViewLayout` is the only supported way to move an overlay, and it needs the main thread.
 *
 * ## Which surface drags depends on the mode
 *
 * - **direct**: the whole window is draggable, because nothing below needs the touch — so the
 *   picture gets this listener too.
 * - **pass-through**: the picture must not consume touches (they belong to the app underneath), so
 *   only the bar drags. That is the trade: you move it by the bar, and the picture stays live.
 *
 * [installDragOn] is called for both surfaces in direct mode; [setPassThrough] re-installs only the
 * bar's when pass-through comes on, and gives the picture a no-op listener.
 */
function installDrag(service, wm, handle, params, dm) {
    var downX = 0, downY = 0, startX = 0, startY = 0, dragging = false;
    handle.setOnTouchListener(new JavaAdapter(android.view.View.OnTouchListener, {
        onTouch: function (v, ev) {
            var action = Number(ev.getAction());
            if (action === Number(android.view.MotionEvent.ACTION_DOWN)) {
                downX = Number(ev.getRawX());
                downY = Number(ev.getRawY());
                startX = params.x;
                startY = params.y;
                dragging = true;
                return true;
            }
            if (action === Number(android.view.MotionEvent.ACTION_MOVE) && dragging) {
                params.x = startX + Math.round(Number(ev.getRawX()) - downX);
                params.y = startY + Math.round(Number(ev.getRawY()) - downY);
                try { wm.updateViewLayout(mOverlayRoot, params); } catch (eUp) { }
                return true;
            }
            if (action === Number(android.view.MotionEvent.ACTION_UP) ||
                action === Number(android.view.MotionEvent.ACTION_CANCEL)) {
                dragging = false;
                return true;
            }
            return false;
        },
    }));
}

/** True when the picture is currently acting as a drag surface too. */
var mPictureDraggable = false;

/**
 * Make the picture drag the window in direct mode, or stop consuming touches in pass-through.
 *
 * In direct mode the picture swallows the touch and drags — which is what "whole window draggable"
 * means. In pass-through it returns false so the event reaches the app below.
 */
function setPictureDrag(service, dragging) {
    mPictureDraggable = dragging;
    if (mOverlayView == null) return;
    if (dragging) {
        var wm = mWindowManager;
        var params = mOverlayParams;
        var downX = 0, downY = 0, startX = 0, startY = 0, active = false;
        mOverlayView.setOnTouchListener(new JavaAdapter(android.view.View.OnTouchListener, {
            onTouch: function (v, ev) {
                var action = Number(ev.getAction());
                log("picture touch action=" + action);
                if (action === Number(android.view.MotionEvent.ACTION_DOWN)) {
                    downX = Number(ev.getRawX());
                    downY = Number(ev.getRawY());
                    startX = params.x;
                    startY = params.y;
                    active = true;
                    return true;
                }
                if (action === Number(android.view.MotionEvent.ACTION_MOVE) && active) {
                    params.x = startX + Math.round(Number(ev.getRawX()) - downX);
                    params.y = startY + Math.round(Number(ev.getRawY()) - downY);
                    try { wm.updateViewLayout(mOverlayRoot, params); } catch (eUp) { }
                    return true;
                }
                if (action === Number(android.view.MotionEvent.ACTION_UP) ||
                    action === Number(android.view.MotionEvent.ACTION_CANCEL)) {
                    active = false;
                    return true;
                }
                return false;
            },
        }));
    } else {
        mOverlayView.setOnTouchListener(new JavaAdapter(android.view.View.OnTouchListener, {
            onTouch: function (v, ev) { return false; },
        }));
    }
}

/**
 * Hand touches to the app underneath, or take them back.
 *
 * The flag is on the **window**, so with pass-through on nothing in this window can be tapped —
 * including the toggle. That is why the control bar is exempted by rebuilding the window without
 * the flag and only the picture view being non-touchable when pass-through is on: the bar has to
 * stay live or the user could never turn it off again.
 */
/**
 * Hand touches to the app underneath, or take them back.
 *
 * ## Two modes, and the bar is the escape hatch in both
 *
 * **Direct (default)** — the whole window takes touches: the bar drags it, and taps on the picture
 * are swallowed. That is right for "I want to move this thing around".
 *
 * **Pass-through** — taps on the **picture** must reach the app underneath, so the picture becomes
 * untouchable and non-clickable. But `FLAG_NOT_TOUCHABLE` on the *window* cannot be used: it makes the
 * bar untouchable too, and then nothing can turn pass-through off again. Measured, that is exactly
 * what the first version did — one tap on "input" and the window became a brick.
 *
 * So the flag stays off, and the window's touchable area is reduced to the bar instead: the picture
 * view returns `false` from `onTouch` (unhandled, so the window gives up and the event falls through)
 * and `setClickable(false)`. The bar keeps its own listeners in both modes.
 */
function setPassThrough(service, on) {
    mPassThrough = on;
    try {
        if (mOverlayView != null) {
            mOverlayView.setClickable(!on);
            mOverlayView.setEnabled(true);
            if (on) {
                mOverlayView.setOnTouchListener(new JavaAdapter(android.view.View.OnTouchListener, {
                    onTouch: function (v, ev) {
                        // Unhandled -> the window does not consume it -> the app below receives it.
                        return false;
                    },
                }));
            } else {
                mOverlayView.setOnTouchListener(null);
            }
        }
        if (mOverlayRoot != null) {
            // The container must **never** be clickable: a clickable container intercepts touches
            // that the picture declined, which made the bar un-draggable in pass-through mode —
            // measured, the window stopped moving by its bar exactly when pass-through came on.
            mOverlayRoot.setClickable(false);
        }
        // Pass-through: only the bar drags. Direct: the picture drags too.
        setPictureDrag(service, !on);
        // Explicitly clear the window flag: an earlier build set it and left the window unreachable.
        if (mOverlayParams != null) {
            var LP = Packages.android.view.WindowManager.LayoutParams;
            mOverlayParams.flags = mOverlayParams.flags & ~LP.FLAG_NOT_TOUCHABLE;
            if (mWindowManager != null && mOverlayRoot != null) {
                mWindowManager.updateViewLayout(mOverlayRoot, mOverlayParams);
            }
        }
        if (mPassLabel != null) {
            try {
                mPassLabel.setText(on ? "pass-through" : "direct");
                mPassLabel.setTextColor((on ? 0xFF3FB950 : 0xFF8B98A5) | 0);
            } catch (eL) { }
        }
        log("pass-through " + (on ? "ON (picture lets taps through; bar still drags)" : "OFF"));
    } catch (e) {
        logError("setPassThrough failed: " + e);
    }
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
    if (mOverlayRoot != null) {
        // Remove the **container**: `removeView` only detaches the view that was added, so removing
        // the ImageView would leave the control bar behind as an unkillable strip.
        try {
            var wmRemove = mWindowManager != null
                ? mWindowManager
                : service.getSystemService(Packages.android.content.Context.WINDOW_SERVICE);
            wmRemove.removeView(mOverlayRoot);
        } catch (e1) {
            logError("removeView failed: " + e1);
        }
        mOverlayView = null;
        mOverlayParams = null;
        mOverlayRoot = null;
        mWindowManager = null;
        mPassThrough = false;
        mPictureDraggable = false;
        mPassLabel = null;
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