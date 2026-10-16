// proot/page.js
// Native bridge for the proot sandbox page.
//
// Runs in Rhino (the same engine the scripted components use), so it has
// `ProotRuntime` in scope via this app's own `lib/`. It uses `Packages.*` for
// Android APIs, exactly like the other pages here.
//
// Two capabilities, both about *starting* things rather than the sandbox
// internals:
//
//   native_startShell  open the TUI app on an interactive bash
//   native_extract     stage the sandbox (extract the rootfs) without running it
//
// The page deliberately does not stream sandbox output itself. A terminal needs
// raw bytes and a real PTY, which is what the `tui` app provides; duplicating
// that here would mean a second, worse terminal. The button's job is to hand off
// to the app that already does it properly.

/** The command `native_startShell` runs: an interactive bash inside the sandbox. */
var SHELL_COMMAND = ['/bin/bash', '-i'];

function log(msg) {
    Packages.android.util.Log.i('ProotPage', String(msg));
}

/**
 * Launch the TUI app with an interactive shell.
 *
 * `extra_command` is a JSON array of argv, parsed by the TUI app itself — the
 * host stays generic about *what* runs, so this page can start any command
 * without a Kotlin change.
 *
 * `-i` is explicit rather than relying on bash detecting the PTY. Bare `bash`
 * does come up interactive under a PTY (measured), but if anything upstream ever
 * ends up as a pipe the shell would exit immediately with no prompt, which reads
 * as "the button does nothing". `-i` makes that failure impossible.
 */
function native_startShell() {
    var intent = new Packages.android.content.Intent(
        activity, Packages.io.github.wangmuy.dshhumerlauncher.ScriptedActivity);
    intent.putExtra('extra_app_name', 'tui');
    intent.putExtra('extra_script', 'index');
    // Empty string (not omitted) pins the script lookup to the app root rather
    // than the conventional `js/` subdirectory.
    intent.putExtra('extra_script_dir', '');
    // JSON.stringify is available in this Rhino build; the TUI parses it back.
    intent.putExtra('extra_command', JSON.stringify(SHELL_COMMAND));
    activity.startActivity(intent);
    return true;
}

/**
 * Stage the sandbox without starting it.
 *
 * Returns nothing useful to the caller: extraction is synchronous and can take a
 * while on first run (a ~28 MB rootfs), so the page reports progress by polling
 * [native_isStaged] rather than by blocking on a callback.
 */
function native_extract() {
    ProotRuntime.ensureStaged(activity);
    return native_isStaged();
}

/**
 * Whether the sandbox is ready to run: the proot binary is present and the
 * rootfs has an executable bash.
 *
 * Read directly from disk rather than by calling into `ProotRuntime`, because the
 * page also calls this from the Hummer engine side where only `Packages.*` is
 * available (see the note in AGENTS.md about the two JS engines). Keeping one
 * implementation that works from both is why it does not reuse `isStaged`.
 */
function native_isStaged() {
    try {
        var files = activity.getFilesDir();
        var proot = new Packages.java.io.File(
            new Packages.java.io.File(files, 'proot'), 'proot');
        var bash = new Packages.java.io.File(
            new Packages.java.io.File(
                new Packages.java.io.File(files, 'proot'), 'rootfs'), 'bin/bash');
        return proot.isFile() && bash.isFile() && bash.canExecute();
    } catch (e) {
        log('isStaged failed: ' + e);
        return false;
    }
}
