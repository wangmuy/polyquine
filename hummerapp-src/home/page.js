// Home app native bridge. Page-specific callbacks are discovered dynamically.
//
// Runs in the Hummer JS engine, so it uses `Packages.*` rather than the Rhino
// script globals (which belong to the scripted components).


function native_getSubApps() { return HummerAppLoader.listApps(activity); }

// Which engine renders an app (and therefore which Activity to start) is the
// app's own declaration, read here by HummerAppLoader.buildLaunchIntent. The
// home page deliberately does not know that any particular app is a Rhino app.
function native_loadSubApp(name) {
    activity.startActivity(HummerAppLoader.buildLaunchIntent(activity, String(name)));
}

function native_startDsh() {
    var intent = new Packages.android.content.Intent(activity, HostRefs.scriptedActivity());
    intent.putExtra('extra_script', 'DshWebViewActivity');
    // Name the owning app explicitly: ScriptedActivity can search for the script,
    // but passing it avoids ambiguity and keeps the app-dependency load path
    // (which evaluates dsh's `dependencies: ["proot"]`) unambiguous.
    intent.putExtra('extra_app_name', 'dsh');
    intent.putExtra('extra_url', 'http://127.0.0.1:3080');
    activity.startActivity(intent);
}


/**
 * Apps whose bundled version differs from what is unpacked.
 *
 * Returns a JS array of `{name, modified}`. `modified` says the extracted copy was edited (by a
 * person or an agent), which is what makes the choice between "backup and update" and "just
 * update" meaningful: without it the dialog would have to guess whether work is at stake.
 */
function native_listUpdates() {
    var out = [];
    var list = HummerAppLoader.listUpdates(activity);
    var n = Number(list.size());
    for (var i = 0; i < n; i++) {
        var u = list.get(i);
        // `u.name` / `u.isModified` come from Kotlin `@JvmField`s; without those the fields are
        // only reachable through getters, and this would silently produce `undefined` names.
        out.push({ name: String(u.name), modified: u.isModified === true });
    }
    Packages.android.util.Log.i("HomeUpdate", "listUpdates -> " + n + " entr(ies): " + JSON.stringify(out));
    return out;
}

/**
 * Apply the pending update for [name].
 *
 * [mode] is `'backup'` (copy the current tree aside first) or `'overwrite'` (replace it).
 * Returns `{ok, reloadHome}`: `reloadHome` tells the page that the launcher itself was the app
 * updated, so it must re-render rather than keep showing code that no longer exists on disk.
 */
function native_applyUpdate(name, mode) {
    var app = String(name);
    var result = HummerAppLoader.applyUpdate(activity, app, String(mode) === 'backup');
    return { ok: result === true, reloadHome: app === 'home' };
}

/**
 * Hook invoked by HummerPageActivity when the launcher was started via an app
 * shortcut carrying `extra_action` (see HummerPageActivity.ACTION_START_DSH).
 *
 * Living here keeps the Activity free of app-specific knowledge: the home app
 * decides what "start" means. Returning nothing is fine; the Activity only uses
 * the return value to decide whether to warn that no handler was found.
 */
function onLaunchAction() {
    native_startDsh();
    return true;
}
/**
 * The launcher is visible again — ask the page to rebuild its grid.
 *
 * **Two hops, because a Hummer app spans two engines.** `HummerPageActivity.onResume` calls this function through
 * `invokePageFunction`, which looks in the **Rhino** scope — that is where this file lives. The grid, however, is
 * built by `index.js` in Hummer's **QuickJS**, and neither engine can call into the other directly. So this
 * forwards through `HummerPage`, the Kotlin object that exists for exactly this crossing.
 *
 * **Why it is needed**: the grid comes from `native_getSubApps()`, a live directory scan, but nothing re-asked it.
 * Apps are plain directories under `files/polyapps`, so an agent can add or delete one without touching the APK,
 * and the launcher kept showing whatever existed when it first rendered. Measured: created a new app, returned from
 * a child app with BACK, pid unchanged, grid still 14 apps; only `force-stop` + relaunch made it 15.
 *
 * What the page does with the call is its business: `home/index.js` rebuilds only the grid, so the scroll position
 * and any live loading panel are left alone.
 */
function onHomeResumed() {
    HummerPage.callHomeResumed();
    return true;
}
