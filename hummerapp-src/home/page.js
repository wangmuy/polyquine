// Home app native bridge. Page-specific callbacks are discovered dynamically.
//
// Runs in the Hummer JS engine, so it uses `Packages.*` rather than the Rhino
// script globals (which belong to the scripted components).

/** Mirrors the proot app's staging layout: files/proot/{proot,rootfs/bin/bash}. */
function prootIsStaged() {
    try {
        var files = activity.getFilesDir();
        var proot = new Packages.java.io.File(new Packages.java.io.File(files, "proot"), "proot");
        var bash = new Packages.java.io.File(new Packages.java.io.File(new Packages.java.io.File(files, "proot"), "rootfs"), "bin/bash");
        return proot.isFile() && bash.isFile() && bash.canExecute();
    } catch (e) {
        return false;
    }
}

function native_getSubApps() { return HummerAppLoader.listApps(activity); }

// Which engine renders an app (and therefore which Activity to start) is the
// app's own declaration, read here by HummerAppLoader.buildLaunchIntent. The
// home page deliberately does not know that any particular app is a Rhino app.
function native_loadSubApp(name) {
    activity.startActivity(HummerAppLoader.buildLaunchIntent(activity, String(name)));
}

function native_startDsh() {
    var intent = new Packages.android.content.Intent(activity, Packages.io.github.wangmuy.dshhumerlauncher.ScriptedActivity);
    intent.putExtra('extra_script', 'DshWebViewActivity');
    // Name the owning app explicitly: ScriptedActivity can search for the script,
    // but passing it avoids ambiguity and keeps the app-dependency load path
    // (which evaluates dsh's `dependencies: ["proot"]`) unambiguous.
    intent.putExtra('extra_app_name', 'dsh');
    intent.putExtra('extra_url', 'http://127.0.0.1:3080');
    activity.startActivity(intent);
}

function native_extractDsh() {
    // Staging happens inside the scripted DSH activity; this only reports state.
    if (!prootIsStaged()) {
        native_startDsh();
    }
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
