// DSH page native bridge. The page owns DSH actions; the home app only lists apps.
//
// This runs in the Hummer JS engine (QuickJS), not in Rhino, so it cannot see
// the Rhino script globals (ProotRuntime etc. live in the `proot` app's scripts).
// It can, however, still use `Packages.*` to inspect the filesystem, which is
// all this page needs: report whether the sandbox was already staged, and launch
// the scripted DSH activity that does the real work.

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

function native_extractDsh() {
    var c = hummerContext;
    var ok = prootIsStaged();
    // The actual extraction happens in the scripted DSH activity (ProotRuntime
    // stages on first start), so this is a status report rather than an action.
    if (c != null) {
        c.getJsContext().callFunction('onProgressDone', 'dshExtract', ok,
            ok ? 'DSH sandbox ready' : 'DSH sandbox will be staged on first start');
    }
}

function native_isDshRunning() {
    // Whether the sandbox process is alive is tracked by the Rhino runtime in
    // SingletonRegistry; a QuickJS page cannot query it. Report false so callers
    // always take the "open the activity" path, which reuses a running sandbox.
    return false;
}

function native_startDsh() {
    var intent = new Packages.android.content.Intent(activity, ScriptedActivity.class);
    intent.putExtra('extra_script', 'DshWebViewActivity');
    // Name the owning app: the app-directory load path is the one that evaluates
    // dsh's `dependencies: ["proot"]`, so the script can see ProotRuntime.
    intent.putExtra('extra_app_name', 'dsh');
    intent.putExtra('extra_url', 'http://127.0.0.1:3080');
    activity.startActivity(intent);
}
