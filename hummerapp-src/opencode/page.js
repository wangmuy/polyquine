// opencode page native bridge.
//
// Runs in the Hummer JS engine (QuickJS), not in Rhino, so it cannot see the Rhino
// script globals (`ProotRuntime`, `OpenCodeHelper` live in the scripted-component
// scope). Like dsh's `page.js`, it uses `Packages.*` for the filesystem check and
// launches the scripted activity that does the real work.
//
// Every top-level `native_*` function here is auto-registered as `Native.*`.

/** Mirrors the proot app's staging layout: files/proot/{proot,rootfs/bin/bash}. */
function sandboxIsStaged() {
    try {
        var files = activity.getFilesDir();
        var prootDir = new Packages.java.io.File(files, "proot");
        var proot = new Packages.java.io.File(prootDir, "proot");
        var bash = new Packages.java.io.File(
            new Packages.java.io.File(prootDir, "rootfs"), "bin/bash");
        return proot.isFile() && bash.isFile() && bash.canExecute();
    } catch (e) {
        return false;
    }
}

function native_isSandboxStaged() {
    return sandboxIsStaged();
}

/**
 * Open opencode's web UI.
 *
 * `extra_app_name` is what makes this work at all: the app-directory load path is
 * the one that evaluates this app's `lib/` **and** its `dependencies`
 * (`["proot", "webkit"]`), so the script can see `OpenCodeHelper`, `ProotRuntime`
 * and `WebViewHelper`. Without it the loader falls back to assets, which does not
 * walk dependencies, and the script fails on an undefined name.
 */
function native_openWeb() {
    var intent = new Packages.android.content.Intent(
        activity, Packages.io.github.wangmuy.dshhumerlauncher.ScriptedActivity);
    intent.putExtra('extra_script', 'OpenCodeWebViewActivity');
    intent.putExtra('extra_app_name', 'opencode');
    // The activity falls back to this same constant, so the page does not have to
    // know the port; passing it keeps the value visible where it is decided.
    intent.putExtra('extra_url', 'http://127.0.0.1:4096');
    activity.startActivity(intent);
}

/**
 * Hook used by the existing "Start DSH" launcher shortcut mechanism.
 *
 * Present so `onLaunchAction` resolution does not break if this app is ever wired
 * to a shortcut; it simply opens the web UI.
 */
function onLaunchAction() {
    native_openWeb();
    return true;
}
