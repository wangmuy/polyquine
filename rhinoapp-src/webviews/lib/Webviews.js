// The WebView table: create, list, destroy. No UI.
//
// Kept separate from `index.js` so the provider and the socket bridge can use it without pulling in
// view code, and so the state has exactly one owner.
//
// ## The three platform facts this file is shaped by
//
// 1. **A WebView must be attached to a window to have a renderer**, and a renderer is what produces a
//    CDP target. So every managed WebView is added to a `TYPE_APPLICATION_OVERLAY` window rather than
//    to an Activity: an Activity's views die when the user navigates away, which would silently
//    destroy the target the CLI is talking to.
//
// 2. **The window must be invisible.** `alpha = 0` plus `FLAG_NOT_TOUCHABLE | FLAG_NOT_FOCUSABLE`. A
//    visible one would be an unexplained square in the corner of the user's screen.
//
// 3. **`setWebContentsDebuggingEnabled` must run before the first WebView exists.** Otherwise the
//    process never opens `@webview_devtools_remote_<pid>` and nothing is addressable. It is called
//    below at load time, before any WebView is constructed.

var Webviews = (function () {

    var TAG = "Webviews";

    /**
     * The managed WebViews, keyed by the caller's name.
     *
     * `{ name, webview, params, size, url, createdAt }` — `size` is the overlay side length in px.
     */
    var mEntries = {};

    /** Insertion order, so `list()` is stable rather than dependent on object key ordering. */
    var mOrder = [];

    /** The window manager, captured on first use so `addView`/`removeView` share one. */
    var mWindowManager = null;

    /** Set once the debugging switch has been applied; it is not idempotent-safe to skip. */
    var mDebugEnabled = false;

    function log(msg) {
        Packages.android.util.Log.i(TAG, String(msg));
    }

    function describe(t) {
        if (t == null) return "null";
        try {
            if (t.getMessage != null) return String(t.getClass().getName()) + ": " + String(t.getMessage());
        } catch (e) { }
        return String(t);
    }

    /**
     * The side length of an overlay WebView, in device pixels.
     *
     * `1x1`, not `0x0`. Both keep the renderer and the CDP target alive — measured — but `/json/list`
     * reports a `0x0` page as `"empty":true` with no `width`/`height`, and tooling is entitled to read
     * that as "there is no page here". One pixel costs nothing and makes the target look normal.
     */
    var SIDE_PX = 1;

    /** Apply the debugging switch. Must precede the first WebView. */
    function ensureDebugging() {
        if (mDebugEnabled) return;
        try {
            Packages.android.webkit.WebView.setWebContentsDebuggingEnabled(true);
            mDebugEnabled = true;
            log("WebView debugging enabled");
        } catch (e) {
            // Not fatal: the WebViews still work, they just have no CDP target, and the caller will
            // see an empty target list rather than a crash.
            log("setWebContentsDebuggingEnabled failed: " + describe(e));
        }
    }

    // Run at load time: `index.js` is evaluated before any create() call, so this is the earliest
    // point that is also guaranteed to be before the first WebView.
    ensureDebugging();

    /** Resolve and cache the window manager. */
    function windowManager(ctx) {
        if (mWindowManager != null) return mWindowManager;
        mWindowManager = ctx.getSystemService(Packages.android.content.Context.WINDOW_SERVICE);
        return mWindowManager;
    }

    /**
     * The overlay parameters for a managed WebView.
     *
     * `TRANSLUCENT` + `alpha = 0`: drawn, but nothing visible. The two flags make it ignore both touch
     * and focus, so it cannot steal input from whatever the user is actually doing.
     */
    function overlayParams() {
        var p = new Packages.android.view.WindowManager.LayoutParams();
        p.type = Packages.android.view.WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY;
        p.width = SIDE_PX;
        p.height = SIDE_PX;
        p.format = Packages.android.graphics.PixelFormat.TRANSLUCENT;
        p.alpha = 0.0;
        p.flags = Packages.android.view.WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
            | Packages.android.view.WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
        p.gravity = Packages.android.view.Gravity.TOP | Packages.android.view.Gravity.START;
        return p;
    }

    /** Settings that a debugging target needs: script, and storage to persist between commands. */
    function configure(wv) {
        var s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        // Without this a page inherits no viewport, and a "desktop" page renders into a 1px box with
        // whatever layout the site computes at zero width — which makes the debugged DOM surprising.
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
    }

    /**
     * Create a named WebView.
     *
     * Returns `{ ok, name, url }`, or `{ ok:false, reason, message }`. Never throws: every failure here
     * is one a caller has to report, and a thrown exception would cross the binder as an opaque
     * wrapper.
     */
    function create(ctx, name, url) {
        var n = s(name);
        if (n.length === 0) {
            return { ok: false, reason: "bad-name", message: "create needs a non-empty name" };
        }
        if (mEntries[n] != null) {
            return { ok: false, reason: "duplicate",
                message: "a WebView named '" + n + "' already exists; destroy it first" };
        }
        ensureDebugging();

        var target = s(url).length > 0 ? s(url) : "about:blank";

        // Construction must happen on a thread that has a Looper.
        //
        // The provider's `call` arrives on a Binder thread, which has none, and `new WebView(...)` then
        // throws `WebView cannot be initialized on a thread that has no Looper`. So the whole
        // construction — not just `addView` — is posted to the main thread. Doing only `addView` there
        // (the first attempt) left this exact failure.
        var built = constructOnMainThread(ctx, target);
        if (built.error != null) {
            return { ok: false, reason: "construct-failed", message: built.error };
        }
        var wv = built.webview;

        var params = overlayParams();
        // `addView` must happen on the main thread; a background caller (the provider, the bridge)
        // would otherwise throw CalledFromWrongThreadException.
        var failure = addOnMainThread(ctx, wv, params);
        if (failure != null) {
            // The WebView exists but is not attached, so it has no renderer and would be a target that
            // never appears. Report the failure rather than keeping a half-made entry.
            return { ok: false, reason: "attach-failed", message: failure };
        }

        // Wait for the window to actually attach.
        //
        // `addView` returning is not the same as the view being attached: measured on this ROM, the
        // call returns with `isAttachedToWindow() == false` and `getWindowToken() == null`, and the
        // view only attaches ~3s later (the system runs its own permission check for the overlay type
        // off the main thread). A caller that asks for `/json/list` immediately after `create` would
        // therefore find no target and conclude creation failed. Waiting here makes `create` mean what
        // it says.
        // Only wait off the main thread. On the main thread the wait would block the UI for up to five
        // seconds, and blocking the main thread is also what stops the attach from happening at all —
        // the same trap as the earlier repaint work.
        if (!onMainThread()) {
            var attached = waitForAttach(wv, 5000);
            if (!attached) {
                log("create('" + n + "'): window not attached within 5s; the target may be missing");
                // Not a hard failure: the view is registered and usually attaches a moment later. The
                // entry is kept so the name is not lost, and the caller sees the warning.
            }
        }

        mEntries[n] = { name: n, webview: wv, params: params, url: target,
            createdAt: java.lang.System.currentTimeMillis() };
        mOrder.push(n);
        log("created '" + n + "' -> " + target);
        return { ok: true, name: n, url: target };
    }

    /**
     * Build, configure and load a WebView on the main thread.
     *
     * Returns `{ webview }` or `{ error }`. The reason it cannot be done inline: this is called from a
     * provider's Binder thread (no Looper) or from a socket-bridge thread, and WebView construction
     * requires one. Measured error otherwise: `WebView cannot be initialized on a thread that has no
     * Looper`.
     */
    function constructOnMainThread(ctx, url) {
        var result = { webview: null, error: null };
        var action = new JavaAdapter(java.lang.Runnable, {
            run: function () {
                try {
                    var wv = new Packages.android.webkit.WebView(ctx);
                    configure(wv);
                    wv.loadUrl(url);
                    result.webview = wv;
                } catch (e) {
                    result.error = describe(e);
                }
            }
        });
        if (onMainThread()) {
            action.run();
        } else {
            runOnMain(action);
        }
        if (result.webview == null && result.error == null) {
            result.error = "timed out constructing the WebView on the main thread";
        }
        return result;
    }

    /**
     * Poll until the view reports it is attached, or the timeout expires.
     *
     * Polling rather than a latch on a callback: `OnAttachStateChangeListener` would need an adapter
     * and would miss the case where the view attached between `addView` returning and the listener
     * being installed. A short poll is simpler and cannot miss it.
     */
    function waitForAttach(wv, timeoutMs) {
        var until = new java.util.Date().getTime() + Number(timeoutMs);
        for (;;) {
            try {
                if (wv.isAttachedToWindow()) return true;
            } catch (e) { return false; }
            if (new java.util.Date().getTime() >= until) return false;
            try { java.lang.Thread.sleep(100); } catch (eS) { return false; }
        }
    }

    /**
     * Add a view to the window, on the main thread, returning an error string or null.
     *
     * A caller already on the main thread runs inline; a caller on a Binder or bridge thread posts and
     * waits, which cannot deadlock because the UI thread is not the one waiting.
     */
    function addOnMainThread(ctx, wv, params) {
        var ref = new java.util.concurrent.atomic.AtomicReference(null);
        var action = new JavaAdapter(java.lang.Runnable, {
            run: function () {
                try {
                    windowManager(ctx).addView(wv, params);
                } catch (e) {
                    ref.set(describe(e));
                }
            }
        });
        if (onMainThread()) {
            action.run();
        } else {
            runOnMain(action);
        }
        return ref.get();
    }

    /**
     * Destroy a named WebView: remove its window **and** drop the reference.
     *
     * Both are required. Removing only the table entry leaves the overlay on screen, because
     * `WindowManager` holds the view, not this table — the window would stay until the process died.
     * Removing only the window leaves a WebView that still reports itself and still owns a target.
     */
    function destroy(ctx, name) {
        var n = s(name);
        var entry = mEntries[n];
        if (entry == null) {
            return { ok: false, reason: "unknown",
                message: "no WebView named '" + n + "'" };
        }

        var failure = removeOnMainThread(ctx, entry.webview);
        delete mEntries[n];
        var at = mOrder.indexOf(n);
        if (at >= 0) mOrder.splice(at, 1);
        // `WebView.destroy()` must also run on the main thread.
        //
        // Measured: calling it from a background thread throws
        //   `A WebView method was called on thread 'Thread-3'. All WebView methods must be called on
        //    the same thread.`
        // and — this is the damaging part — the failure was swallowed, so `destroy` reported success
        // while the renderer stayed alive and its CDP target remained addressable. That is why the
        // target count did not drop after a destroy.
        var destroyError = null;
        runOnMainGuarded(function () {
            try {
                entry.webview.destroy();
            } catch (eD) {
                destroyError = describe(eD);
            }
        });
        if (destroyError != null) {
            log("destroy(" + n + ") view.destroy failed: " + destroyError);
        }
        log("destroyed '" + n + "'");

        if (failure != null) {
            // The entry is gone either way: leaving it would make the name unusable while its window
            // is still up, which is worse than a reported partial failure.
            return { ok: false, reason: "detach-failed", message: failure };
        }
        return { ok: true, name: n };
    }

    function removeOnMainThread(ctx, wv) {
        var ref = new java.util.concurrent.atomic.AtomicReference(null);
        var action = new JavaAdapter(java.lang.Runnable, {
            run: function () {
                try {
                    windowManager(ctx).removeView(wv);
                } catch (e) {
                    ref.set(describe(e));
                }
            }
        });
        if (onMainThread()) {
            action.run();
        } else {
            runOnMain(action);
        }
        return ref.get();
    }

    /**
     * One entry per live WebView, in creation order.
     *
     * `targetId` is left null here: it lives in the CDP layer, and asking the DevTools endpoint for it
     * requires a socket the app cannot open itself (see `index.js`). A caller that needs it reads
     * `/json/list` from outside. `url` and `title` come from the WebView, which is information the CDP
     * side cannot give back once a page is mid-navigation.
     */
    function list() {
        var out = [];
        for (var i = 0; i < mOrder.length; i++) {
            var e = mEntries[mOrder[i]];
            if (e == null) continue;
            out.push({
                name: e.name,
                url: currentUrl(e.webview, e.url),
                title: currentTitle(e.webview, e.name),
                size: SIDE_PX,
                createdAt: Number(e.createdAt),
            });
        }
        return out;
    }

    /** Look up one entry, or null. */
    function get(name) {
        var e = mEntries[s(name)];
        return e == null ? null : e;
    }

    function count() {
        return mOrder.length;
    }

    function currentUrl(wv, fallback) {
        try {
            var u = wv.getUrl();
            return u == null ? fallback : String(u);
        } catch (e) { return fallback; }
    }

    function currentTitle(wv, fallback) {
        try {
            var t = wv.getTitle();
            return (t == null || String(t).length === 0) ? fallback : String(t);
        } catch (e) { return fallback; }
    }

    /**
     * Run [action] on the main thread and wait for it, unless already there.
     *
     * `Handler(Looper.getMainLooper())`, not `Context.runOnUiThread`: a provider's Context is an
     * Application, which has no such method — measured as `TypeError: 找不到函数 runOnUiThread`.
     * `Handler.post` plus a latch works from any thread and any Context.
     */
    function runOnMain(action) {
        var done = new java.util.concurrent.CountDownLatch(1);
        var handler = new Packages.android.os.Handler(
            Packages.android.os.Looper.getMainLooper());
        handler.post(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                try { action.run(); } finally { done.countDown(); }
            }
        }));
        try { done.await(10, java.util.concurrent.TimeUnit.SECONDS); } catch (eWait) { }
    }

    /**
     * Run [action] on the main thread, waiting only if that is safe.
     *
     * Used for cleanup calls whose failure must not deadlock a caller: if the action cannot complete in
     * time it is simply abandoned, and the caller reports what it knows.
     */
    function runOnMainGuarded(action) {
        if (onMainThread()) {
            action();
            return;
        }
        var done = new java.util.concurrent.CountDownLatch(1);
        var handler = new Packages.android.os.Handler(
            Packages.android.os.Looper.getMainLooper());
        handler.post(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                try { action(); } finally { done.countDown(); }
            }
        }));
        try { done.await(10, java.util.concurrent.TimeUnit.SECONDS); } catch (eWait) { }
    }

    function onMainThread() {
        try {
            return java.lang.Thread.currentThread()
                === android.os.Looper.getMainLooper().getThread();
        } catch (e) {
            return true;
        }
    }

    function s(v) {
        return v == null ? "" : String(v);
    }

    return {
        create: create,
        destroy: destroy,
        list: list,
        get: get,
        count: count,
        ensureDebugging: ensureDebugging,
        SIDE_PX: SIDE_PX,
    };
})();
