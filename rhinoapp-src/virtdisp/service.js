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
/** The operate/drag checkbox, kept so the mode can be reflected when it changes elsewhere. */
var mModeBox = null;
/** The two overlay windows, kept separate so pass-through can disable touches on the picture only. */
var mBarParams = null;
/**
 * Geometry needed to map a touch on the picture onto the display.
 *
 * `mViewW/mViewH` are the picture's on-screen size, `mDispW/mDispH` the display's. They differ
 * because the preview is a scaled-down view — treating the window size as the display size is what
 * makes injected taps land in the wrong place.
 */
var mViewW = 0;
var mViewH = 0;
var mDispW = 0;
var mDispH = 0;
/** Bar geometry in window-local pixels, for the pass-through touchable region. */
var mBarWidth = 0;
var mBarHeight = 0;
var mDisplayId = null;
/**
 * The tap action for the bar, set by `attachOverlay`.
 *
 * The bar's touch listener has to dispatch taps itself: a `View.OnTouchListener` that returns true consumes
 * the gesture, so the view's own `OnClickListener` never fires. Measured — the chooser was wired to
 * `setOnClickListener` and silently did nothing while dragging worked.
 */
var mOnTap = null;
/** The open display chooser, so a second press replaces it instead of stacking. */
var mChooserView = null;
/** How the open chooser closes itself; one chooser exists at a time. */
var mChooserDismiss = null;
/** Whether this preview created the display it shows, and may therefore destroy it. */
var mOwnsDisplay = false;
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

/**
 * Write every geometry value the overlay depends on, in one place.
 *
 * Three groups have to agree, and writing them at their own call sites is how the `rotate` size bug happened:
 *
 *   - the window's `LayoutParams` (what the system lays out)
 *   - the picture's `LayoutParams` (what it draws into)
 *   - `mViewW/mViewH` and `mDispW/mDispH` (what `operate` mode maps touches with)
 *
 * Missing the last group is the dangerous one: the picture would look right while every injected tap landed
 * in the wrong place, which reads as "the preview is broken" rather than "the mapping is stale".
 *
 * [viewW]/[viewH] are the picture's on-screen size; the title bar sits on top of it.
 */
function applyGeometry(params, dispW, dispH, viewW, viewH) {
    mDispW = Math.max(1, Math.round(dispW));
    mDispH = Math.max(1, Math.round(dispH));
    mViewW = Math.max(1, Math.round(viewW));
    mViewH = Math.max(1, Math.round(viewH));

    if (params != null) {
        params.width = mViewW;
        params.height = mViewH + mBarHeight;
    }
    if (mOverlayView != null) {
        try {
            mOverlayView.setLayoutParams(new Packages.android.widget.LinearLayout.LayoutParams(
                Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, mViewH));
        } catch (eLp) { }
    }
    if (params != null && mWindowManager != null && mOverlayRoot != null) {
        try {
            mWindowManager.updateViewLayout(mOverlayRoot, params);
        } catch (eUp) {
            logError("applyGeometry: updateViewLayout failed: " + eUp);
        }
    }
    log("geometry: view " + mViewW + "x" + mViewH + " display " + mDispW + "x" + mDispH);
}

/**
 * The overlay's palette and control styling.
 *
 * All controls used to be bare text on the bar's background, so nothing distinguished a control from a label —
 * only `X` looked pressable, because it was the one view with a system default background. A user reading the
 * bar could not tell what could be pressed.
 *
 * The fix is what dark toolbars do everywhere (Material 3, VS Code, Figma): a **three-step surface ladder**,
 * with each pressable thing on its own slightly lighter block, and text levels that map to importance. Every
 * value below was checked against the contrast it sits on:
 *
 *   L0  #101418  window bed
 *   L1  #1B2230  toolbar          <- bar
 *   L2  #252E3D  control block    <- what makes a control look like one
 *   L3  #2F3A4C  pressed
 *
 *   #DDE3EA  current value   12.3:1 on L1   the one thing to read first
 *   #A8B4C0  secondary text   7.6:1 on L2
 *   #B8C2CC  glyphs           8.8:1 on L2   icons need more than labels to stay legible
 *
 * WCAG AA wants 4.5:1 for normal text; every pair above clears it, which the old single gray (`#8B98A5` on
 * L1 = 5.4:1) only barely did while carrying no structure at all.
 */
var UI_BAR = 0xFF1B2230 | 0;
// **Not a subtle step.** The first attempt used #252E3D on a #1B2230 bar — a contrast of 1.17:1, which on a
// phone screen reads as "no background at all", and the user reported exactly that: the X button had apparently
// lost its background and the controls were hard to see. #44536A is 2.04:1 against the bar, which is visible
// without competing with the picture.
var UI_BLOCK = 0xFF44536A | 0;
var UI_PRESSED = 0xFF54657E | 0;
var UI_TEXT = 0xFFDDE3EA | 0;
// Was #B8C2CC, which only reached 4.32:1 on the new block — under the 4.5:1 threshold. Glyphs are small, so
// they need the brighter level rather than the dimmer one.
var UI_TEXT_DIM = 0xFFCBD5E1 | 0;
var UI_GLYPH = 0xFFDDE3EA | 0;

/**
 * A rounded block, for giving a control its own surface.
 *
 * Built with `GradientDrawable` rather than a drawable resource: this runs from a Service in a Rhino scope with
 * no `R` class to reference, and a shape is three calls.
 */
/**
 * LayoutParams for a control block, with a small gap so adjacent blocks do not merge visually.
 *
 * Once every control has its own background, blocks that touch read as one long bar again — which is the state
 * this change was meant to leave. The gap is what makes them separate targets.
 */
function blockParams(widthDp, heightPx, weight, gapDp, density) {
    var lp = new Packages.android.widget.LinearLayout.LayoutParams(
        weight > 0 ? 0 : Math.round(widthDp * density), heightPx, weight);
    var gap = Math.round(gapDp * density);
    lp.setMargins(gap, Math.round(gapDp * density), gap, Math.round(gapDp * density));
    return lp;
}

/**
 * Build the LayoutParams for a chooser panel, and wire up "tap anywhere else closes it".
 *
 * ## Why the panel used to stay open forever
 *
 * It was added with `FLAG_NOT_FOCUSABLE` alone. Such a window receives no `ACTION_OUTSIDE` — that event only
 * arrives when `FLAG_WATCH_OUTSIDE_TOUCH` is also set — so a tap on the bar, on the picture or on another app
 * was delivered to whatever was below and the panel never heard about it. The only way out was to pick a row
 * or press a row, and pressing the same button again merely rebuilt the panel underneath.
 *
 * `FLAG_NOT_FOCUSABLE` stays: a chooser must not take input focus from the previewed app.
 */
/**
 * When the chooser was last closed by an outside tap.
 *
 * This exists because of an ordering problem that made the toggle impossible:
 *
 *   1. a finger goes down on the bar button, which is **outside** the panel
 *   2. `FLAG_WATCH_OUTSIDE_TOUCH` delivers `ACTION_OUTSIDE` immediately, closing the panel
 *   3. the finger comes up, and `installDrag`'s tap handler runs — sees no panel, and reopens it
 *
 * So the button could never close what it had opened: every press closed and reopened in one gesture. The
 * timestamp marks "this close was part of the gesture still in progress", and the tap handler treats a close
 * younger than [CHOOSER_TAP_GRACE_MS] as the completion of that gesture rather than as a new open request.
 */
var CHOOSER_TAP_GRACE_MS = 350;
var mChooserClosedAt = 0;

/** True when a chooser was closed so recently that the current gesture is what closed it. */
function chooserJustClosed() {
    return mChooserClosedAt > 0 &&
        (new java.util.Date().getTime() - mChooserClosedAt) < CHOOSER_TAP_GRACE_MS;
}

/** Close whichever chooser is open, if any. The one place that removes the panel window. */
function dismissChooser() {
    if (mChooserView == null) return;
    var wm = mWindowManager;
    if (wm == null) { mChooserView = null; mChooserClosedAt = new java.util.Date().getTime(); return; }
    try { wm.removeView(mChooserView); } catch (eRm) { }
    mChooserView = null;
    mChooserClosedAt = new java.util.Date().getTime();
    log("chooser dismissed");
}

function chooserParams(service, widthDp, xOffsetDp, yOffsetPx, onDismiss) {
    var dmLocal = service.getResources().getDisplayMetrics();
    var LP = Packages.android.view.WindowManager.LayoutParams;
    var lp = new LP(
        Math.round(widthDp * dmLocal.density),
        LP.WRAP_CONTENT,
        LP.TYPE_APPLICATION_OVERLAY,
        // WATCH_OUTSIDE_TOUCH is the piece that makes an outside tap reach this window at all.
        LP.FLAG_NOT_FOCUSABLE | LP.FLAG_WATCH_OUTSIDE_TOUCH,
        Packages.android.graphics.PixelFormat.TRANSLUCENT);
    lp.gravity = Packages.android.view.Gravity.TOP | Packages.android.view.Gravity.START;
    lp.x = (mOverlayParams != null ? mOverlayParams.x : 0) + Math.round(xOffsetDp * dmLocal.density);
    lp.y = (mOverlayParams != null ? mOverlayParams.y : 0) + yOffsetPx;
    // The callback lives in a module variable, **not** as a property on `lp`: a `WindowManager.LayoutParams`
    // is a Java object, and Rhino refuses to hang an arbitrary field on it — measured,
    // `InternalError: android.view.WindowManager$LayoutParams has no public field or method named "dismiss"`.
    // One chooser exists at a time, so one slot is enough.
    mChooserDismiss = onDismiss;
    return lp;
}

/**
 * Attach the outside-tap handler to a chooser panel.
 *
 * `ACTION_OUTSIDE` arrives on the view's own touch listener only because the window asked for it. Anything
 * else — including `ACTION_DOWN` inside the panel — is left alone, so the rows keep working.
 */
function watchOutside(panel, onDismiss) {
    panel.setOnTouchListener(new JavaAdapter(android.view.View.OnTouchListener, {
        onTouch: function (v, ev) {
            if (Number(ev.getAction()) === Number(android.view.MotionEvent.ACTION_OUTSIDE)) {
                try { onDismiss(); } catch (eD) { logError("dismiss failed: " + eD); }
                return true;
            }
            return false;
        },
    }));
}
function controlBackground(color, radiusDp, density) {
    var d = new Packages.android.graphics.drawable.GradientDrawable();
    d.setShape(Packages.android.graphics.drawable.GradientDrawable.RECTANGLE);
    d.setColor(color);
    d.setCornerRadius(radiusDp * density);
    return d;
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
 * ## What this Service may show, and why the old answer was wrong
 *
 * This used to say the panel and the overlay are "separate processes", each with its own UserService and
 * therefore its own `owned` map. **That was wrong**, and it was measured twice:
 *
 *   - Both use the same Shizuku UserService tag (`"virtdisp"`), and `UserServiceBinder` keys its bindings by
 *     tag — so `ps` shows **one** `:virtdisp` before and after creating from the panel and previewing.
 *   - `owned` used to be a module literal, and `main()` is called again for **every** op, each call getting
 *     a fresh Rhino scope — so the map was re-initialised per call. That, not a second process, is what
 *     produced `display N is not owned by this capability (owned: 0)`.
 *
 * `owned` now lives in `SingletonRegistry`, so it survives the scope and any part of the app sees every
 * display. Consequences for this Service:
 *
 *   - It can **show an existing display** by id, not only one it created.
 *   - It **releases only what it created** (`mOwnsDisplay`); a display belonging to the panel survives
 *     `preview --stop`.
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
/**
 * Add the overlay: **two windows**, one bar and one picture.
 *
 * ## Why two windows and not one
 *
 * Pass-through means "taps on the picture belong to the app underneath, taps on the bar still work".
 * With a single window that is impossible on this platform:
 *
 *   - `FLAG_NOT_TOUCHABLE` applies to the whole window, so it takes the bar with it — the window then
 *     cannot even be switched back off.
 *   - declining touches from the picture *view* is not enough: measured, the window's
 *     `touchableRegion` stayed the full rectangle, so the tap still landed on our window and never
 *     reached the app below. The input region belongs to the **window**.
 *   - `LayoutParams.setTouchableRegion` would express exactly what is needed, but it is `@hide` —
 *     measured, it is absent from the public `LayoutParams`.
 *
 * Two windows make the region question disappear: pass-through sets `FLAG_NOT_TOUCHABLE` on the
 * **picture window only**, and the bar window is untouched. They are positioned and moved together.
 */
/**
 * List the displays the app owns and switch the picture to the one picked.
 *
 * One window, many displays. A second overlay is refused by this ROM (measured:
 * `mForceHideNonSystemOverlayWindow=true` on both), so switching the frame source is the only way to reach
 * more than one. The window is not touched — same size, same position, same drag state.
 */
function showDisplayChooser(service, label) {
    var listed = Virtdisp.list(service);
    if (!listed || !listed.ok || !listed.displays || listed.displays.length === 0) {
        log("chooser: nothing to list (" + JSON.stringify(listed) + ")");
        return;
    }
    // A **second overlay window**, not an `AlertDialog`.
    //
    // Measured: `AlertDialog.Builder(service).show()` from a Service throws
    // `BadTokenException: Unable to add window -- token null is not for an application`, because a Service
    // has no window token to attach a dialog to. An overlay window needs `SYSTEM_ALERT_WINDOW` instead,
    // which this app already holds for the preview itself.
    var wm = mWindowManager != null
        ? mWindowManager
        : service.getSystemService(Packages.android.content.Context.WINDOW_SERVICE);
    if (wm == null) {
        logError("chooser: no WindowManager");
        return;
    }
    var dmLocal = service.getResources().getDisplayMetrics();

    var panel = new Packages.android.widget.LinearLayout(service);
    panel.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    panel.setBackgroundColor(0xFF1B2230 | 0);
    panel.setPadding(0, Math.round(4 * dmLocal.density), 0, Math.round(4 * dmLocal.density));

    // Keep a reference so the rows can close the window they belong to.
    // Delegates to `dismissChooser` rather than removing the view directly: the shared path is what records
    // `mChooserClosedAt`, and a local removal that skipped it left the timestamp at 0 — so an outside tap
    // closed the panel and the very next tap reopened it, because nothing knew a close had just happened.
    var closeChooser = function () {
        if (mChooserView === panel) dismissChooser();
    };

    for (var i = 0; i < listed.displays.length; i++) {
        (function (d) {
            var row = new Packages.android.widget.TextView(service);
            var current = String(d.logicalId) === String(mDisplayId);
            row.setText((current ? "\u2713 " : "   ") + "display " + d.logicalId +
                "   " + d.width + "x" + d.height);
            row.setTextSize(12);
            // `| 0` is required, not decorative: a colour literal above 0x7FFFFFFF does not fit a Java
            // `int`, and Rhino refuses the conversion with "cannot convert 4287349578 to Integer". The
            // bitwise op lands it in the signed range, which is what `setTextColor` takes.
            row.setTextColor((current ? 0xFF8BC34A : 0xFFDDE3EA) | 0);
            row.setPadding(Math.round(12 * dmLocal.density), Math.round(9 * dmLocal.density),
                Math.round(12 * dmLocal.density), Math.round(9 * dmLocal.density));
            row.setClickable(true);
            row.setOnClickListener(new JavaAdapter(android.view.View.OnClickListener, {
                onClick: function () {
                    closeChooser();
                    switchToDisplay(service, label, d);
                },
            }));
            panel.addView(row);
        })(listed.displays[i]);
    }

    // Just under the bar, so the chooser reads as belonging to the window it came from.
    var lp = chooserParams(service, 220, 8, mBarHeight, closeChooser);

    // One at a time: pressing the bar twice must not stack two choosers.
    if (mChooserView != null) {
        try { wm.removeView(mChooserView); } catch (eOld) { }
        mChooserView = null;
    }
    watchOutside(panel, closeChooser);
    try {
        wm.addView(panel, lp);
        mChooserView = panel;
        log("chooser opened with " + listed.displays.length + " display(s)");
    } catch (eAdd) {
        logError("chooser: addView failed: " + eAdd);
    }
}

/**
 * Switch the previewed display between portrait and landscape **in place**.
 *
 * Uses the `rotate` op, which issues `wm user-rotation lock N`. Measured during the spike: an app already
 * running on the display keeps its **pid** (`29981` before and after, both directions), the platform reports
 * the new `cur=1280x720`, and `screencap` returns a frame at the new size. The system pushes a configuration
 * change to the activity record instead of relaunching it — which is the whole point of this control rather
 * than recreating the display.
 *
 * Afterwards the overlay re-derives its aspect ratio from the display's **new** reported size and re-lays out
 * through `applyGeometry`, so the picture is not stretched by the swap.
 */
/** The bar's mode control, so the label can be kept in step from anywhere that changes the mode. */
var mModeBtn = null;
/** True when the corner handle is showing, i.e. the `size` mode is active. */
var mResizeMode = false;
/** The corner handle, kept so the mode can show and hide it. */
var mResizeHandle = null;

/** The three mutually exclusive things a touch on the picture can do. */
var MODES = ["drag", "operate", "size"];

/** The mode currently in effect, as one of [MODES]. */
function currentMode() {
    if (mResizeMode) return "size";
    return mOperateMode ? "operate" : "drag";
}

/** Put the current mode's name on the bar's mode control. */
function refreshModeLabel() {
    if (mModeBtn == null) return;
    try {
        mModeBtn.setText(currentMode() + "  \u25be");
    } catch (eLbl) { }
}

/**
 * Apply a mode: drag, operate or size.
 *
 * These are exclusive by nature — a touch either moves the window, is injected into the display, or resizes the
 * window — so they live behind one control rather than three checkboxes. That is also what made room in a
 * 198dp bar, where six separate controls had squeezed the display name to zero width.
 *
 * `size` shows the corner handle; `drag` and `operate` hide it, so it cannot cover the previewed app.
 */
function applyMode(service, mode) {
    mResizeMode = (mode === "size");
    setOperateMode(service, mode === "operate");
    if (mResizeHandle != null) {
        try {
            mResizeHandle.setVisibility(mResizeMode
                ? Packages.android.view.View.VISIBLE
                : Packages.android.view.View.GONE);
        } catch (eVis) { }
    }
    refreshModeLabel();
    log("mode " + mode);
}

/** List the modes (plus rotate) and apply the one picked. */
function showModeChooser(service, modeBtn) {
    var wm = mWindowManager != null
        ? mWindowManager
        : service.getSystemService(Packages.android.content.Context.WINDOW_SERVICE);
    if (wm == null) {
        logError("mode chooser: no WindowManager");
        return;
    }
    var dmLocal = service.getResources().getDisplayMetrics();

    var panel = new Packages.android.widget.LinearLayout(service);
    panel.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    panel.setBackgroundColor(UI_BAR);
    panel.setPadding(0, Math.round(4 * dmLocal.density), 0, Math.round(4 * dmLocal.density));

    // Same reasoning as the display chooser: the shared path is the one that records the close timestamp.
    var closePanel = function () {
        if (mChooserView === panel) dismissChooser();
    };

    var labels = [
        "drag  \u2014 move the window",
        "operate  \u2014 tap the display",
        "size  \u2014 drag the corner",
        "\u21bb  rotate 90\u00b0",
    ];
    for (var i = 0; i < labels.length; i++) {
        (function (idx) {
            var row = new Packages.android.widget.TextView(service);
            var isCurrent = idx < 3 && MODES[idx] === currentMode();
            row.setText((isCurrent ? "\u2713 " : "   ") + labels[idx]);
            row.setTextSize(12);
            row.setTextColor((isCurrent ? 0xFF8BC34A : UI_TEXT) | 0);
            row.setPadding(Math.round(12 * dmLocal.density), Math.round(9 * dmLocal.density),
                Math.round(12 * dmLocal.density), Math.round(9 * dmLocal.density));
            row.setClickable(true);
            row.setOnClickListener(new JavaAdapter(android.view.View.OnClickListener, {
                onClick: function () {
                    closePanel();
                    if (idx === 3) {
                        // Orientation is an action on the display, not a mode: the mode stays as it was.
                        toggleOrientation(service, modeBtn);
                    } else {
                        applyMode(service, MODES[idx]);
                    }
                },
            }));
            panel.addView(row);
        })(i);
    }

    var lp = chooserParams(service, 200, 90, mBarHeight, closePanel);

    if (mChooserView != null) {
        try { wm.removeView(mChooserView); } catch (eOld) { }
        mChooserView = null;
    }
    watchOutside(panel, closePanel);
    try {
        wm.addView(panel, lp);
        mChooserView = panel;
        log("mode chooser opened (current: " + currentMode() + ")");
    } catch (eAdd) {
        logError("mode chooser: addView failed: " + eAdd);
    }
}

function toggleOrientation(service, label) {
    if (mDisplayId == null) return;
    var current = Number(mDispW) > Number(mDispH) ? 1 : 0;
    var target = current === 1 ? 0 : 1;
    var name = target === 1 ? "landscape" : "portrait";
    log("orientation: " + mDisplayId + " -> " + name);

    var r = Virtdisp.rotate(service, mDisplayId, name);
    if (!r || !r.ok) {
        logError("orientation switch failed: " + ((r && r.message) || "no reply"));
        return;
    }

    // The reply carries the size the platform settled on; fall back to `list` when it does not, because a
    // stale ratio is worse than one extra round trip.
    var w = Number(r.width) || 0;
    var h = Number(r.height) || 0;
    if (w <= 0 || h <= 0) {
        var listed = Virtdisp.list(service);
        if (listed && listed.ok && listed.displays) {
            for (var i = 0; i < listed.displays.length; i++) {
                if (String(listed.displays[i].logicalId) === String(mDisplayId)) {
                    w = Number(listed.displays[i].width) || 0;
                    h = Number(listed.displays[i].height) || 0;
                    break;
                }
            }
        }
    }
    if (w <= 0 || h <= 0) {
        logError("orientation: could not learn the new size; keeping the current layout");
        return;
    }

    // Same width, new ratio: the window keeps its place and its width, and the height follows.
    var newH = Math.max(1, Math.round(mViewW * (h / w)));
    applyGeometry(mOverlayParams, w, h, mViewW, newH);
    if (typeof mRefreshFrame === "function") {
        try { mRefreshFrame(); } catch (eF) { }
    }
    if (label != null) label.setText(String(mDisplayId));
}

/** Point the overlay at [pick] and refresh at once, so the change is visible without waiting a tick. */
function switchToDisplay(service, label, pick) {
    var previous = mDisplayId;
    mDisplayId = String(pick.logicalId);
    mDispW = Number(pick.width) || 720;
    mDispH = Number(pick.height) || 1280;
    // Ownership follows the display, not the window: a display this preview did not create must not be
    // destroyed when the preview stops.
    mOwnsDisplay = false;
    if (label != null) label.setText("display " + mDisplayId + "  \u25be");

    log("switched " + previous + " -> " + mDisplayId);

    // Take one frame immediately: the tick is 1200 ms, and a switch that appears to do nothing for over a
    // second reads as broken.
    try {
        var f = Virtdisp.frame(service, mDisplayId, { maxWidth: Math.max(1, mViewW) });
        if (f && f.ok && f.png) {
            var bytes = android.util.Base64.decode(f.png, android.util.Base64.DEFAULT);
            var bmp = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
            if (bmp != null) {
                mOverlayView.setImageBitmap(bmp);
                mViewW = bmp.getWidth();
                mViewH = bmp.getHeight();
            }
        } else {
            log("switch: first frame not ready yet (" + (f && f.message ? f.message : "no image") + ")");
        }
    } catch (eF) {
        logError("switch: first frame failed: " + eF);
    }
}

/**
 * Add the overlay: **one window** with a bar and a picture.
 *
 * ## Why one window, and why that is not a compromise
 *
 * Two windows would model "bar keeps touches, picture forwards or declines" more directly, but this
 * ROM hides them: measured, with two `TYPE_APPLICATION_OVERLAY` windows both came back
 * `mForceHideNonSystemOverlayWindow=true`, `mPolicyVisibility=false`, `NOT_VISIBLE` — the same app
 * cannot own two overlays. One window: zero hidden.
 *
 * One window is also sufficient here, because the picture is **forwarding**, not passing through:
 * the window always receives the touch and decides what to do with it —
 *
 *   - **drag mode**: the touch moves the window
 *   - **operate mode**: the touch is mapped to display coordinates and injected there
 *
 * Neither mode needs the input to leave the window, so the region question never arises.
 */
function attachOverlay(service, created, cfg) {
    var wm = service.getSystemService(Packages.android.content.Context.WINDOW_SERVICE);
    if (wm == null) {
        logError("no WindowManager");
        return;
    }
    var cfgW = created.width || 720;
    var cfgH = created.height || 1280;

    var dm = service.getResources().getDisplayMetrics();
    var barH = Math.round(32 * dm.density);

    // The cap is a fraction of the **physical** display, because the window floats over the user's screen:
    // a fraction of the previewed display would itself cover the phone when that display is large.
    //
    // Absolute caps are applied on top, not instead: a scale that suits a 1080-wide phone still yields a
    // window too big for one-handed use on a 1440-wide one, and that is the whole reason they exist.
    var scale = cfg != null && typeof cfg.scale === "number" && cfg.scale > 0 ? cfg.scale : 0.55;
    var maxW = Math.round(dm.widthPixels * scale);
    var maxH = Math.round(dm.heightPixels * scale);
    if (cfg != null && cfg.maxWidth > 0) maxW = Math.min(maxW, cfg.maxWidth);
    if (cfg != null && cfg.maxHeight > 0) maxH = Math.min(maxH, cfg.maxHeight);

    var size = previewSize(cfgW, cfgH, maxW, Math.max(1, maxH - barH));

    var LP = Packages.android.view.WindowManager.LayoutParams;
    var params = new LP(
        size.width, size.height + barH,
        LP.TYPE_APPLICATION_OVERLAY,
        LP.FLAG_NOT_FOCUSABLE | LP.FLAG_NOT_TOUCH_MODAL,
        Packages.android.graphics.PixelFormat.TRANSLUCENT);
    params.gravity = Packages.android.view.Gravity.TOP | Packages.android.view.Gravity.START;
    params.x = Math.round(dm.widthPixels * 0.02);
    params.y = Math.round(dm.heightPixels * 0.10);

    var rootView = new Packages.android.widget.LinearLayout(service);
    rootView.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    rootView.setBackgroundColor(0xFF101418 | 0); /* L0, unchanged */

    var bar = new Packages.android.widget.LinearLayout(service);
    bar.setOrientation(Packages.android.widget.LinearLayout.HORIZONTAL);
    // Centre the children vertically: with fixed heights and margins, a horizontal LinearLayout otherwise
    // places them from the top, which is what made every control sit low in the bar.
    bar.setGravity(Packages.android.view.Gravity.CENTER_VERTICAL);
    bar.setBackgroundColor(UI_BAR);
    // Fixed height, so no child can make the bar taller than the space reserved for it. Without this a
    // wrapping label silently stole half the window (measured: barH=567 against an expected 96).
    bar.setLayoutParams(new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, barH));

    // The label is the display **chooser**, not decoration.
    // ## The bar is three controls, not six
    //
    // Six controls (arrow, id, operate, size, rotate, close) do not fit a 198dp-wide window: measured, the id was
    // squeezed to `w=0` and disappeared. Nor should they — a floating preview bar is not a settings screen.
    //
    // So the bar collapses to what a toolbar can hold:
    //
    //   [display 682 v]  [drag v]  [x]
    //
    // The first is the display chooser. The second is a mode chooser carrying drag / operate / size — the three
    // mutually exclusive ways a touch on the picture can behave, which is why they belong behind one control
    // rather than as separate checkboxes. The third closes.
    //
    // Orientation is not a mode; it is an action on the display, so it moved into the mode list as "rotate",
    // which also removed the need for a separate ↻ button.

    var chooserBtn = new Packages.android.widget.TextView(service);
    chooserBtn.setText("display " + created.logicalId + "  \u25be");
    chooserBtn.setTextSize(11);
    chooserBtn.setTextColor(UI_TEXT);
    chooserBtn.setGravity(Packages.android.view.Gravity.CENTER_VERTICAL);
    chooserBtn.setBackground(controlBackground(UI_BLOCK, 4, dm.density));
    chooserBtn.setPadding(Math.round(6 * dm.density), 0, Math.round(6 * dm.density), 0);
    // Single line with an ellipsis: measured, a wrapping title once made this view 567 px tall and dragged the
    // whole bar with it. The arrow sits **inside** this string now because the button as a whole is the target,
    // and at 11sp "display 682 ▾" fits the ~96dp this control gets.
    chooserBtn.setSingleLine(true);
    chooserBtn.setEllipsize(Packages.android.text.TextUtils.TruncateAt.END);
    chooserBtn.setMaxLines(1);
    chooserBtn.setLayoutParams(blockParams(0, Math.round(barH - 12), 1.0, 1.5, dm.density));
    chooserBtn.setClickable(true);
    chooserBtn.setOnClickListener(new JavaAdapter(android.view.View.OnClickListener, {
        onClick: function () {
            try {
                if (mChooserView != null) {
                    dismissChooser();
                } else if (!chooserJustClosed()) {
                    showDisplayChooser(service, chooserBtn);
                }
            } catch (eCh) {
                logError("chooser failed: " + eCh);
            }
        },
    }));
    bar.addView(chooserBtn);

    var modeBtn = new Packages.android.widget.TextView(service);
    modeBtn.setTextSize(11);
    modeBtn.setTextColor(UI_TEXT);
    modeBtn.setGravity(Packages.android.view.Gravity.CENTER);
    modeBtn.setBackground(controlBackground(UI_BLOCK, 4, dm.density));
    modeBtn.setPadding(Math.round(6 * dm.density), 0, Math.round(6 * dm.density), 0);
    modeBtn.setSingleLine(true);
    modeBtn.setMaxLines(1);
    modeBtn.setLayoutParams(blockParams(0, Math.round(barH - 12), 1.0, 1.5, dm.density));
    modeBtn.setClickable(true);
    modeBtn.setOnClickListener(new JavaAdapter(android.view.View.OnClickListener, {
        onClick: function () {
            try {
                if (mChooserView != null) {
                    dismissChooser();
                } else if (!chooserJustClosed()) {
                    showModeChooser(service, modeBtn);
                }
            } catch (eMd) {
                logError("mode chooser failed: " + eMd);
            }
        },
    }));
    bar.addView(modeBtn);

    var closeBtn = new Packages.android.widget.Button(service);
    closeBtn.setText("\u00d7");
    closeBtn.setTextSize(15);
    closeBtn.setBackground(controlBackground(UI_BLOCK, 4, dm.density));
    closeBtn.setTextColor(UI_GLYPH);
    closeBtn.setPadding(0, 0, 0, 0);
    closeBtn.setMinWidth(0);
    closeBtn.setMinimumWidth(0);
    closeBtn.setMinHeight(0);
    closeBtn.setMinimumHeight(0);
    closeBtn.setLayoutParams(blockParams(30, Math.round(barH - 12), 0, 1.5, dm.density));
    bar.addView(closeBtn);

    // The mode label reflects reality rather than an assumption: `setModeUi` is what every path calls, so a
    // change from anywhere (including a rotation reset) shows up here.
    mModeBtn = modeBtn;
    refreshModeLabel();

    rootView.addView(bar);

    var frame = new Packages.android.widget.ImageView(service);
    frame.setBackgroundColor(0xFF101418 | 0);
    frame.setScaleType(Packages.android.widget.ImageView.ScaleType.FIT_XY);
    frame.setLayoutParams(new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, size.height));
    try {
        var bmp0 = android.graphics.Bitmap.createBitmap(8, 8, android.graphics.Bitmap.Config.ARGB_8888);
        bmp0.eraseColor(0xFF1B2230 | 0);
        frame.setImageBitmap(bmp0);
    } catch (e0) { }
    rootView.addView(frame);

    // The resize handle is placed by a **FrameLayout overlay**, not as another row of `rootView`.
    //
    // `rootView` is a VERTICAL LinearLayout whose children already fill it (bar + picture = the window
    // height), so a third child was laid out below the window: measured,
    // `resize handle: l=0 t=1623 ... parentH=1152`. It existed, was 66x66, and could never be touched.
    //
    // A FrameLayout wrapper puts the handle at bottom|end of everything, without touching the layout that
    // already works.
    var resizeHandle = installResizeHandle(service, params, dm, frame);
    var shell = new Packages.android.widget.FrameLayout(service);
    var shellLp = new Packages.android.widget.FrameLayout.LayoutParams(
        Packages.android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.FrameLayout.LayoutParams.MATCH_PARENT);
    shell.addView(rootView, shellLp);
    var handleLp = new Packages.android.widget.FrameLayout.LayoutParams(
        Math.round(22 * dm.density), Math.round(22 * dm.density));
    handleLp.gravity = Packages.android.view.Gravity.BOTTOM | Packages.android.view.Gravity.END;
    // Inset from the very corner so it does not sit under the system gesture area.
    handleLp.rightMargin = Math.round(2 * dm.density);
    handleLp.bottomMargin = Math.round(2 * dm.density);
    shell.addView(resizeHandle, handleLp);
    // The handle is owned by the `size` mode: hidden until that mode is chosen. Leaving it permanently visible
    // covers part of the previewed app, which is the wrong default — most of the time the window is already the
    // size you want.
    mResizeHandle = resizeHandle;
    resizeHandle.setVisibility(Packages.android.view.View.GONE);

    try {
        wm.addView(shell, params);
    } catch (e) {
        try { Virtdisp.destroy(service, created.logicalId); } catch (eD) { }
        logError("addView refused: " + e);
        return;
    }
    log("overlay added for display " + created.logicalId + ": " + size.width + "x" +
        (size.height + barH) + " (bar " + barH + ")");

    mOverlayView = frame;
    mOverlayParams = params;
    mOverlayRoot = shell;
    mWindowManager = wm;
    mDisplayId = String(created.logicalId);
    // Remember who made it: `stopPreview` destroys only what this service created, so a display the panel
    // owns survives `preview --stop`.
    mOwnsDisplay = created.reused !== true;
    mPassLabel = chooserBtn;

    // Report the bar's layout once: without this, "the checkbox does not respond" cannot be told
    // apart from "the checkbox is somewhere else", and the window has no accessibility node to
    // inspect (an overlay is not in the a11y tree).
    try {
        chooserBtn.post(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                try {
                    // Kept, not diagnostic noise: an overlay has no accessibility node, so this line is the
                    // only way to tell "the bar is the wrong height" from "the picture is the wrong size".
                    // It is what caught `barH=567` when a wrapping label stole half the window.
                    log("bar layout: barH=" + bar.getHeight() + " (expected " + barH + ")" +
                        " chooser x=" + chooserBtn.getLeft() + " w=" + chooserBtn.getWidth() +
                        " mode x=" + modeBtn.getLeft() + " w=" + modeBtn.getWidth() +
                        " close x=" + closeBtn.getLeft() + " w=" + closeBtn.getWidth() +
                        " barW=" + bar.getWidth() + " rootH=" + rootView.getHeight());
                } catch (eBL) { }
            },
        }));
    } catch (ePost) { }
    mBarHeight = barH;
    mBarWidth = size.width;
    // One place for every geometry value — see `applyGeometry` for why the groups must not be written
    // separately. `applyGeometry` also re-issues `updateViewLayout`, which is harmless here because the
    // window has just been added with the same values.
    applyGeometry(params, cfgW, cfgH, size.width, size.height);

    // The bar always drags; the picture acts according to the mode.
    installDrag(service, wm, bar, params, dm);
    // Tapping the bar opens the chooser. Assigned **before** `installDrag`, whose touch listener dispatches
    // it: a listener that returns true never lets the view's own OnClickListener fire (measured — the
    // chooser was wired to onClick and silently did nothing while dragging worked).
    // Tapping the bar's empty area toggles the display chooser. `installDrag` dispatches this because its touch
    // listener returns true and would otherwise swallow the press — see the note in `installDrag`.
    mOnTap = function () {
        if (mChooserView != null) {
            dismissChooser();
        } else if (chooserJustClosed()) {
            // `ACTION_OUTSIDE` already closed it as part of this same press; reopening would make the button
            // impossible to use as a toggle.
            log("bar tap: chooser was just closed by this gesture, staying closed");
        } else {
            showDisplayChooser(service, chooserBtn);
        }
    };
    installDrag(service, wm, chooserBtn, params, dm);
    installDrag(service, wm, rootView, params, dm);
    setOperateMode(service, false);

    closeBtn.setOnClickListener(new JavaAdapter(android.view.View.OnClickListener, {
        onClick: function (v) {
            try { stopPreview(service); } catch (eC) { }
            try { service.stopSelf(); } catch (eS) { }
        },
    }));

    // 1200 ms: the frame path can fall back to `screencap`, which costs ~500 ms per call. A 500 ms
    // interval against a 500 ms read would run the timer thread flat out and still show a stale
    // picture; over a second per frame is honest about what the fallback costs.
    var intervalMs = 1200;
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
 * The bar always drags. The picture either drags too (drag mode) or forwards touches to the
 * display (operate mode) — see [setOperateMode].
 */
/**
 * Move **both** windows together, keeping their fixed offset.
 *
 * [params] is the bar's; the picture sits `mBarHeight` below it. Moving one without the other would
 * tear the preview apart, and the bar is the handle for both.
 */


function installDrag(service, wm, handle, params, dm) {
    var downX = 0, downY = 0, startX = 0, startY = 0, dragging = false, moved = false;
    // Touch slop, in raw pixels: below this the gesture is a tap, above it a drag. Without it a finger
    // that shifts one pixel while pressing is a drag, and the tap is lost.
    var slop = Math.round(8 * dm.density);
    handle.setOnTouchListener(new JavaAdapter(android.view.View.OnTouchListener, {
        onTouch: function (v, ev) {
            var action = Number(ev.getAction());
            if (action === Number(android.view.MotionEvent.ACTION_DOWN)) {
                downX = Number(ev.getRawX());
                downY = Number(ev.getRawY());
                startX = params.x;
                startY = params.y;
                dragging = true;
                moved = false;
                return true;
            }
            if (action === Number(android.view.MotionEvent.ACTION_MOVE) && dragging) {
                var dx = Number(ev.getRawX()) - downX;
                var dy = Number(ev.getRawY()) - downY;
                if (!moved && Math.abs(dx) < slop && Math.abs(dy) < slop) return true;
                moved = true;
                params.x = startX + Math.round(dx);
                params.y = startY + Math.round(dy);
                try { wm.updateViewLayout(mOverlayRoot, params); } catch (eUp) { }
                return true;
            }
            if (action === Number(android.view.MotionEvent.ACTION_UP) ||
                action === Number(android.view.MotionEvent.ACTION_CANCEL)) {
                var wasDrag = moved;
                dragging = false;
                moved = false;
                // **A `OnTouchListener` swallows the click.** Returning true here means the `OnClickListener`
                // installed on this same view never runs — which is why the display chooser did nothing while
                // dragging worked. So a gesture that never moved is dispatched by hand.
                if (!wasDrag && action === Number(android.view.MotionEvent.ACTION_UP)) {
                    if (typeof mOnTap === "function") {
                        try { mOnTap(); } catch (eTap) { logError("tap handler failed: " + eTap); }
                    }
                }
                return true;
            }
            return false;
        },
    }));
}


/**
 * Add a corner handle that resizes the window, keeping the picture's aspect ratio.
 *
 * ## Why a child view rather than an edge region of the picture
 *
 * The picture already means two different things depending on mode — drag the window, or inject into the
 * display — and a third meaning distinguished by "near the corner" is exactly the ambiguity that makes an
 * overlay feel broken. A `View` of its own has one meaning.
 *
 * It receives touches because Android dispatches child-first: `rootView` carries a drag listener that returns
 * true, and a handle placed *inside* it still gets the event. Same lesson as the chooser — a parent touch
 * listener swallows clicks, so a new control has to be a child, not a region.
 *
 * ## Why one degree of freedom
 *
 * The horizontal delta sets a scale and the height follows the display's own ratio, so the picture cannot be
 * distorted. That is what the requirement asks for, and it also removes the question of what a non-proportional
 * preview ought to look like.
 */
function installResizeHandle(service, params, dm, frame) {
    var size = Math.round(22 * dm.density);
    var handle = new Packages.android.widget.TextView(service);
    // A corner glyph, so it reads as "grab here" without needing a legend.
    handle.setText("\u25e2");
    handle.setTextSize(12);
    handle.setTextColor(0xFF6E7B8A | 0);
    handle.setGravity(Packages.android.view.Gravity.CENTER);
    handle.setLayoutParams(new Packages.android.widget.LinearLayout.LayoutParams(
        size, size));

    var downX = 0, startViewW = 0, moved = false;
    handle.setOnTouchListener(new JavaAdapter(android.view.View.OnTouchListener, {
        onTouch: function (v, ev) {
            var action = Number(ev.getAction());
            if (action === Number(android.view.MotionEvent.ACTION_DOWN)) {
                downX = Number(ev.getRawX());
                startViewW = mViewW;
                moved = false;
                return true;
            }
            if (action === Number(android.view.MotionEvent.ACTION_MOVE)) {
                var dx = Number(ev.getRawX()) - downX;
                if (!moved && Math.abs(dx) < Math.round(4 * dm.density)) return true;
                moved = true;
                var newW = startViewW + Math.round(dx);
                // Keep it usable: below this the title bar's own controls stop fitting.
                var minW = Math.round(120 * dm.density);
                var maxW = Math.round(dm.widthPixels * 0.98);
                if (newW < minW) newW = minW;
                if (newW > maxW) newW = maxW;
                // Height follows the **display's** ratio, not the window's — those differ once the bar is
                // added, and using the window's would drift the aspect on every drag.
                var newH = Math.max(1, Math.round(newW * (mDispH / mDispW)));
                applyGeometry(params, mDispW, mDispH, newW, newH);
                return true;
            }
            if (action === Number(android.view.MotionEvent.ACTION_UP) ||
                action === Number(android.view.MotionEvent.ACTION_CANCEL)) {
                if (moved) {
                    // One frame at the new size, so the picture is sharp instead of a stretched bitmap.
                    try {
                        if (typeof mRefreshFrame === "function") mRefreshFrame();
                    } catch (eR) { }
                }
                return true;
            }
            return false;
        },
    }));
    return handle;
}

/** True when the picture is currently acting as a drag surface too. */
var mPictureDraggable = false;

/**
 * Make the picture drag the window in direct mode, or stop consuming touches in pass-through.
 *
 * In direct mode the picture swallows the touch and drags — which is what "whole window draggable"
 * means. In pass-through it returns false so the event reaches the app below.
 */
/**
 * Wire the picture to **forward** touches into the virtual display.
 *
 * The picture is a picture: a PNG of the display, not a live surface, so the app inside it cannot
 * receive a touch by itself. Forwarding has two parts:
 *
 * 1. **Coordinate mapping.** The window shows the display scaled down, so `scale` maps window pixels
 *    to display pixels. Injecting the raw touch point lands somewhere else in the app, and the error
 *    grows with the distance from the top-left corner — which reads as "taps are offset".
 * 2. **Gesture recognition.** `inject` takes a whole gesture, not a stream, so the down position is
 *    remembered and the gesture is decided on release: small movement is a tap, larger is a swipe.
 *
 * Forwarding is on exactly when pass-through is off: they are opposites. Pass-through means "the app
 * below owns this touch"; forwarding means "this window stands in for the app inside".
 */

/**
 * Wait until [logicalId] shows at least [minTasks] tasks, or time out.
 *
 * A launched app that never renders still registers **one** task, so one task means "the launch was
 * accepted and nothing was drawn". Two or more means the activity actually came up. This is a
 * coarse signal, but it is the difference between a live preview and a black rectangle.
 */
/**
 * Wait until [logicalId] has a **window**, or the budget runs out.
 *
 * Two things changed after measuring the preview latency:
 *
 *  - the signal is a window, not a task count. `dumpsys activity` reporting one task does not mean
 *    anything was drawn (that is the `pending-intent` failure mode), and waiting for **two** tasks —
 *    the previous condition — was unsatisfiable here, so it burned the whole 6 s budget on every
 *    preview. That single mistake was the largest part of the delay.
 *  - one `dumpsys window displays` covers every display at once, instead of a `dumpsys activity` per
 *    poll. Each of those is a fork + an app_process start (~200 ms), so polling with them was slower
 *    than the thing being waited for.
 */
/**
 * Wait until the display actually yields a frame, or the budget runs out.
 *
 * ## Why not ask `dumpsys`
 *
 * Every `dumpsys`-based signal returned 0 from this process for a display that plainly had a window
 * and seven tasks — `dumpsys window windows`, `dumpsys window displays`, and
 * `dumpsys activity activities` all did, while the same command from `adb shell` (uid 0) returned 1.
 * Whatever the forked tool sees from here, it is not the window state, so waiting on it can only
 * burn the whole timeout.
 *
 * The frame is the signal that actually matters: the preview is black until `frame` produces a
 * picture, so waiting for one is both correct and the shortest path. `Virtdisp.frame` goes through
 * `screencap`, which does see the display from here.
 */
function waitForFirstFrame(service, logicalId, timeoutMs) {
    if (logicalId == null || String(logicalId).length === 0) return false;
    var start = new java.util.Date().getTime();
    while (true) {
        try {
            var r = Virtdisp.frame(service, logicalId, { maxWidth: 8 });
            if (r && r.ok && r.png) {
                log("first frame for display " + logicalId + " after " +
                    (new java.util.Date().getTime() - start) + " ms");
                return true;
            }
        } catch (e) { }
        if (new java.util.Date().getTime() - start > timeoutMs) return false;
        // `frame` itself costs ~500 ms through `screencap`, so a short sleep is enough.
        try { java.lang.Thread.sleep(100); } catch (eS) { break; }
    }
    return false;
}

/** True when picture touches are forwarded' to the display instead of moving the window. */
var mOperateMode = false;

/**
 * Switch the picture between **dragging the window** and **operating the app inside**.
 *
 * Both modes keep the touch inside our window; they differ only in what the touch means:
 *
 * - **drag**: move the window, which is what people expect from a floating window.
 * - **operate**: map the point to display coordinates and inject it, so the app inside reacts.
 *   This is the only way to touch that app at all — the picture is a PNG, not a live surface, so
 *   the app never sees the original event.
 *
 * A sticky mode, shown in the bar, rather than one gesture that sometimes drags and sometimes
 * clicks: that ambiguity is what makes an overlay feel broken.
 */
function setOperateMode(service, on) {
    mOperateMode = on;
    if (mOverlayView == null) return;

    var dmLocal = service.getResources().getDisplayMetrics();
    // Touch slop: below this a gesture is a tap, above it a swipe.
    var slop = Math.round(8 * dmLocal.density);

    if (!on) {
        mOverlayView.setOnTouchListener(new JavaAdapter(android.view.View.OnTouchListener, {
            onTouch: function (v, ev) {
                // A tap on the picture is "anything else" for a chooser, and this is the one surface whose
                // touches are reliably delivered: the panel's own `ACTION_OUTSIDE` depends on the window
                // manager honouring the flag, and a second path costs nothing.
                if (Number(ev.getAction()) === Number(android.view.MotionEvent.ACTION_DOWN)) {
                    dismissChooser();
                }
                return false;
            },
        }));
    } else {
        var downX = 0, downY = 0, downAt = 0;
        mOverlayView.setOnTouchListener(new JavaAdapter(android.view.View.OnTouchListener, {
            onTouch: function (v, ev) {
                var action = Number(ev.getAction());
                var px = Number(ev.getX());
                var py = Number(ev.getY());
                if (action === Number(android.view.MotionEvent.ACTION_DOWN)) {
                    dismissChooser();
                    downX = px;
                    downY = py;
                    downAt = new java.util.Date().getTime();
                    return true;
                }
                if (action === Number(android.view.MotionEvent.ACTION_UP) ||
                    action === Number(android.view.MotionEvent.ACTION_CANCEL)) {
                    var elapsed = new java.util.Date().getTime() - downAt;
                    forwardGesture(service, downX, downY, px, py, elapsed,
                        action === Number(android.view.MotionEvent.ACTION_CANCEL), slop);
                    return true;
                }
                // Swallowed on purpose: the decision is made on release, and letting MOVE through
                // would also let the window start its own drag.
                return true;
            },
        }));
    }

    // The mode control is a text button; its label is owned by `refreshModeLabel`, so a mode change
    // from anywhere — including a rotation reset — shows up in one place.
    refreshModeLabel();
    log("mode " + (on ? "operate (touches go to the display)" : "drag (touches move the window)"));
}


/**
 * Map a window-local gesture onto the display and inject it.
 *
 * `mViewW/mViewH` are the picture's on-screen size and `mDispW/mDispH` the display's; they differ
 * because the window is a scaled-down view. Clamped, so a touch at the very edge lands on the edge
 * rather than being rejected.
 */
function forwardGesture(service, x1, y1, x2, y2, elapsedMs, cancelled, slop) {
    if (cancelled) return;
    if (mDispW <= 0 || mDispH <= 0) return;
    var sx = mDispW / Math.max(1, mViewW);
    var sy = mDispH / Math.max(1, mViewH);

    var dx1 = clampInt(x1 * sx, 0, mDispW - 1);
    var dy1 = clampInt(y1 * sy, 0, mDispH - 1);
    var dx2 = clampInt(x2 * sx, 0, mDispW - 1);
    var dy2 = clampInt(y2 * sy, 0, mDispH - 1);
    var moved = Math.abs(x2 - x1) > slop || Math.abs(y2 - y1) > slop;

    try {
        var r;
        if (moved) {
            r = Virtdisp.inject(service, mDisplayId, "swipe", {
                x1: dx1, y1: dy1, x2: dx2, y2: dy2,
                steps: Math.max(4, Math.min(24, Math.round(elapsedMs / 16))),
                durationMs: Math.max(60, Math.min(600, elapsedMs)),
            });
        } else {
            r = Virtdisp.inject(service, mDisplayId, "tap", { x: dx2, y: dy2 });
        }
        if (!r || !r.ok) logError("inject failed: " + ((r && r.message) || "unknown"));
        else log("injected " + (moved ? "swipe" : "tap") + " -> (" + dx2 + "," + dy2 + ")");
    } catch (e) {
        logError("forwardGesture failed: " + e);
    }
}

function clampInt(v, lo, hi) {
    var n = Number(v);
    if (isNaN(n)) return lo;
    if (n < lo) return lo;
    if (n > hi) return hi;
    return Math.round(n);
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
/**
 * Hand the picture's touches to the app underneath, or take them back.
 *
 * With two windows this is a single flag on the **picture** window:
 *
 *     picParams.flags |=  FLAG_NOT_TOUCHABLE     // pass-through on
 *     picParams.flags &= ~FLAG_NOT_TOUCHABLE     // pass-through off
 *
 * The bar window never changes, which is the whole reason for splitting them: a flag on one window
 * cannot disable the other, so the toggle stays reachable in both modes.
 */

/**
 * Poll one frame and draw it.
 *
 * Polling rather than a pushed stream because `invoke` is synchronous: the Service cannot be called
 * back from the handler. The interval is the caller's; the transport cost is one PNG per tick.
 */
/** One frame at a time: a slow frame must not let ticks pile up on the timer thread. */
var mTicking = false;
/** Last distinct reason a frame was skipped, so the log does not repeat it every tick. */
var mLastFrameWhy = null;
/** True once the first real frame has been reported, so the size is logged exactly once. */
var mLoggedFrameSize = false;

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
/**
 * Take one frame now, outside the tick.
 *
 * A resize or an orientation change has to be visible immediately: the tick is 1200 ms, and a window that
 * keeps last frame's stretched bitmap for over a second reads as "it did not work".
 */
var mRefreshFrame = function () { tick(); };

function tick() {
    if (mOverlayView == null || mDisplayId == null || mService == null) return;
    if (mTicking) return;
    mTicking = true;
    var done = false;
    var release = function () { mTicking = false; };
    try {
        var reply = Virtdisp.frame(mService, mDisplayId);
        if (!reply || !reply.ok || !reply.png) {
            // Say why, once per distinct reason: a silent `return` here is what made "the overlay is
            // black" impossible to attribute — the frame pipeline reported nothing at all.
            var whyNow = !reply ? "no reply"
                : (!reply.ok ? ("failed: " + (reply.message || "?"))
                    : ("no png: " + (reply.message || reply.why || "?")));
            if (whyNow !== mLastFrameWhy) {
                mLastFrameWhy = whyNow;
                logError("frame skipped: " + whyNow);
            }
            release();
            return;
        }
        // Log every transition to "working", and the payload size on the first good frame: the size is
        // what distinguishes a real picture from the placeholder, and it is the one number that was
        // missing while diagnosing this.
        if (mLastFrameWhy != null || !mLoggedFrameSize) {
            mLastFrameWhy = null;
            mLoggedFrameSize = true;
            log("frame ok (" + reply.width + "x" + reply.height +
                ", png " + reply.png.length + " chars" +
                (reply.via ? ", via " + reply.via : "") + ")");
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
        // Two windows, so two removals; leaving either behind leaves an unkillable half on screen.
        var wmRemove = mWindowManager != null
            ? mWindowManager
            : service.getSystemService(Packages.android.content.Context.WINDOW_SERVICE);
        try { wmRemove.removeView(mOverlayRoot); } catch (e1) { logError("removeView: " + e1); }
        mBarParams = null;
        mOverlayView = null;
        mOverlayParams = null;
        mOverlayRoot = null;
        mWindowManager = null;
        mPassThrough = false;
        mPictureDraggable = false;
        mPassLabel = null;
        mOnTap = null;
        mModeBox = null;
        mBarWidth = 0;
        mBarHeight = 0;
    }
    // **Release only what this service created.** A display it was asked to *show* belongs to whoever made
    // it: destroying that on `preview --stop` would delete the panel's display out from under it, which is
    // the opposite of what "stop showing" means.
    if (mDisplayId != null && mOwnsDisplay) {
        try {
            var r = Virtdisp.destroy(service, mDisplayId);
            log("released display " + mDisplayId + " -> " + JSON.stringify(r));
        } catch (e0) {
            logError("releasing display " + mDisplayId + " failed: " + e0);
        }
    } else if (mDisplayId != null) {
        log("keeping display " + mDisplayId + " (created elsewhere)");
    }
    mOwnsDisplay = false;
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
    // `scale` caps the overlay as a fraction of the **physical** display. 0.55 is the historical constant,
    // kept as the default so an absent flag changes nothing.
    var cfg = {
        width: 720, height: 1280, dpi: 320, package: null, activity: null,
        scale: 0.55, maxWidth: 0, maxHeight: 0, orientation: null,
    };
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

            // Sizing. `getFloatExtra` is avoided for the same reason as the stop flag: `am startservice --es`
            // can only pass a String, so a float extra would read as its default and look like "ignored".
            var scaleRaw = intent.getStringExtra("preview_scale");
            if (scaleRaw != null && String(scaleRaw).length > 0) {
                var sc = Number(String(scaleRaw));
                if (!isNaN(sc) && sc > 0 && sc <= 1) {
                    cfg.scale = sc;
                } else {
                    logError("preview_scale must be a fraction in (0,1], got '" + String(scaleRaw) + "'");
                }
            }
            cfg.maxWidth = intent.getIntExtra("preview_max_width", 0);
            cfg.maxHeight = intent.getIntExtra("preview_max_height", 0);

            var oriRaw = intent.getStringExtra("preview_orientation");
            if (oriRaw != null && String(oriRaw).length > 0) {
                var ori = String(oriRaw).toLowerCase();
                if (ori === "portrait" || ori === "landscape") {
                    cfg.orientation = ori;
                } else {
                    logError("preview_orientation must be portrait or landscape, got '" + String(oriRaw) + "'");
                }
            }

            // The display to show, when the caller named one. Absent means "create one and show it", which is
            // what this service did exclusively before ids were honoured.
            var wantDisplay = intent.getStringExtra("preview_display");
            if (wantDisplay != null && String(wantDisplay).length > 0) cfg.display = String(wantDisplay);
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

                // Match the buffer's shape to the requested orientation by swapping before creation.
                //
                // Deliberately **not** a rotation afterwards: `wm user-rotation lock` outlives the display
                // that set it and applies to the next one (measured — it once broke an unrelated test's
                // bounds assertion), and issuing `wm` from inside `create` throws an opaque
                // `ClassCastException`. Sizing at creation has neither problem.
                // A named display is **shown, not reproduced**. Before ids were honoured this always went
                // down the create path, so `preview <id>` showed a fresh 720x1280 look-alike instead of the
                // display that was asked for.
                if (cfg.display) {
                    var shown = Virtdisp.list(service);
                    var known = null;
                    if (shown && shown.ok && shown.displays) {
                        for (var i = 0; i < shown.displays.length; i++) {
                            var d = shown.displays[i];
                            if (String(d.id) === String(cfg.display) ||
                                String(d.logicalId) === String(cfg.display)) {
                                known = d;
                                break;
                            }
                        }
                    }
                    if (known == null) {
                        // Refuse rather than substitute: a window quietly showing something else is worse
                        // than one that says what it could not find.
                        logError("preview refused: no such display " + cfg.display);
                        return;
                    }
                    created = {
                        id: known.id,
                        logicalId: known.logicalId,
                        width: Number(known.width) || 720,
                        height: Number(known.height) || 1280,
                        reused: true,
                    };
                    log("showing existing display " + created.logicalId + " (no new display)");
                } else {
                    var rw = cfg.width;
                    var rh = cfg.height;
                    if (cfg.orientation === "landscape" && rh > rw) { var t1 = rw; rw = rh; rh = t1; }
                    else if (cfg.orientation === "portrait" && rw > rh) { var t2 = rw; rw = rh; rh = t2; }
                    log("creating preview display " + rw + "x" + rh
                        + (cfg.orientation ? (" (" + cfg.orientation + ")") : ""));

                    try {
                        var deadline = new java.util.Date().getTime() + 15000;
                        while (new java.util.Date().getTime() < deadline) {
                            var r = Virtdisp.create(service, { width: rw, height: rh, dpi: cfg.dpi });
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
                }

                // Only launch onto a display this preview **created**. A display it was asked to show already
                // has whatever the user put there; launching again would restart that app, which is a visible
                // regression for what "show me that display" means.
                if (cfg.package && !created.reused) {
                    try {
                        var lr = Virtdisp.launch(service, created.logicalId, cfg.package,
                            cfg.activity || null, {});
                        if (lr && lr.ok) {
                            log("launched " + cfg.package + " on " + created.logicalId +
                                " via " + (lr.via || "?"));
                        } else {
                            logError("launch failed: " + ((lr && lr.message) || "unknown"));
                        }
                        // `lr.ok` is not enough. Measured: `pending-intent` reports success and leaves
                        // the display with **one** task and no rendered window — a black preview,
                        // which is exactly the bug this guards against. The provider path, asked to
                        // do the same thing on the same display, produces seven tasks and a live
                        // window, so the difference is real and must be detected rather than assumed.
                        var ready = waitForFirstFrame(service, created.logicalId, 2500);
                        if (ready) log("display " + created.logicalId + " has rendered tasks");
                        else logError("display " + created.logicalId +
                            " has no rendered content; the preview will be blank");
                    } catch (eL) {
                        logError("launch threw: " + eL);
                    }
                }

                // Post to the main looper explicitly rather than going through
                // `Service.runOnUiThread`: measured, the callback never ran — the log stopped at
                // "created display N" with no "overlay added" and no error, so the message was
                // dropped rather than failing. A Handler on the main looper is the same target and
                // is observable: a throw inside it reaches `logError`, not a swallowed runnable.
                // No probe here. It answered its question ("the ImageReader delivers one frame, then
                // stops") and now only costs time: five calls plus 300 ms each put ~2 s between the
                // click and the window appearing. `probe` stays available as an op for diagnosis.

                var createdRef = created;
                // Captured explicitly: the sizing options live on `cfg`, which is a parameter of
                // `onStartCommand` and is not visible inside this runnable's own closure otherwise.
                var cfgRef = cfg;
                log("posting attachOverlay for " + createdRef.logicalId);
                try {
                    new android.os.Handler(android.os.Looper.getMainLooper()).post(
                        new JavaAdapter(java.lang.Runnable, {
                            run: function () {
                                log("attachOverlay running for " + createdRef.logicalId);
                                try {
                                    attachOverlay(service, createdRef, cfgRef);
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
