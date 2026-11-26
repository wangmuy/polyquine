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
//   native_startCommand  open the TUI app on a command line the user typed
//   native_extract       stage the sandbox (extract the rootfs) without running it
//
// The page deliberately does not stream sandbox output itself. A terminal needs
// raw bytes and a real PTY, which is what the `tui` app provides; duplicating
// that here would mean a second, worse terminal. The button's job is to hand off
// to the app that already does it properly.

/** Used when the input is blank. Interactive, so it behaves like a real shell. */
var DEFAULT_COMMAND = ['/bin/bash', '-i'];

/** Programs that need `-i` to be usable when started with no arguments. */
var INTERACTIVE_SHELLS = { bash: true, sh: true, zsh: true };

function log(msg) {
    Packages.android.util.Log.i('ProotPage', String(msg));
}

/**
 * Split a typed command line into argv.
 *
 * Whitespace only — no quote handling. That is a deliberate limit, and the right
 * one here: the TUI's `extra_command` is an argv array, so a quoting layer would
 * be a second, subtly different parser between the text box and the shell. A
 * command that needs quotes should be put in a script inside the sandbox and run
 * by name.
 */
function parseCommand(text) {
    var raw = String(text == null ? '' : text);
    var parts = raw.split(/\s+/);
    var argv = [];
    for (var i = 0; i < parts.length; i++) {
        if (parts[i].length > 0) argv.push(parts[i]);
    }
    return argv;
}

/**
 * Launch the TUI app with a command line the user typed.
 *
 * [text] comes from the page's Input; blank means an interactive bash.
 *
 * `extra_command` is a JSON array of argv, parsed by the TUI app itself, so the
 * host stays generic about *what* runs and this page can start anything without
 * a Kotlin change.
 *
 * A bare shell name gets `-i` appended. Bare `bash` does come up interactive
 * under a PTY (measured: it prints `root@localhost:/#`), but if stdin ever ended
 * up as a pipe it would exit instantly with no prompt, which reads as "the button
 * does nothing". `-i` makes that impossible. A shell *with* arguments is left
 * alone, so `bash -c '...'` still means what it says.
 */
function native_startCommand(text, androidCommands) {
    var argv = parseCommand(text);
    if (argv.length === 0) {
        argv = DEFAULT_COMMAND.slice(0);
    } else if (argv.length === 1 && INTERACTIVE_SHELLS[argv[0]] === true) {
        argv = [argv[0], '-i'];
    }

    // Strict comparison: the page passes a boolean, but a truthy string here would
    // silently mount /data, which changes what the guest can reach.
    var withAndroid = androidCommands === true;
    log('starting: ' + argv.join(' ') + (withAndroid ? '  [android commands]' : ''));

    // The shared `ScriptedActivity` — see pi's launchTui for why the TUI must not have its own class
    // with a launch mode: the class hosts every scripted app, so the mode would apply to all of them.
    // Reuse is keyed by command in the PTY registry instead.
    var intent = new Packages.android.content.Intent(
        activity, HostRefs.scriptedActivity());
    intent.putExtra('extra_app_name', 'tui');
    intent.putExtra('extra_script', 'index');
    // Empty string (not omitted) pins the script lookup to the app root rather
    // than the conventional `js/` subdirectory.
    intent.putExtra('extra_script_dir', '');
    // JSON.stringify is available in this Rhino build; the TUI parses it back.
    intent.putExtra('extra_command', JSON.stringify(argv));
    intent.putExtra('extra_android_commands', withAndroid);
    activity.startActivity(intent);
    return true;
}

/**
 * The default command text the page puts in its input box.
 *
 * Exposed rather than duplicated in `index.js` so the default lives next to the
 * logic that interprets it — `'bash'` alone would be the default *text*, while
 * `DEFAULT_COMMAND` above is the default *argv*, and having those in two files
 * would let them drift.
 */
function native_defaultCommand() {
    return 'bash';
}

/**
 * Stage the sandbox without starting it.
 *
 * Returns nothing useful to the caller: extraction is synchronous and can take a
 * while on first run (a ~28 MB rootfs), so the page reports progress by polling
 * [native_isStaged] rather than by blocking on a callback.
 */
function native_extract() {
    // **Off the calling thread.** Staging now downloads the Debian rootfs, and Android refuses socket
    // reads on the main thread (`NetworkOnMainThreadException`) — measured, and it made the button appear
    // to do nothing while the log said `rootfs download failed`.
    //
    // The page already polls `native_isStaged` for progress, so returning immediately is the shape it
    // expects: the work continues in the background and the button's own status line reports the outcome.
    // A failure is visible there rather than thrown into Hummer's callback, where it would surface as an
    // unhandled script error.
    // Forward `ProotRuntime`'s progress lines to the page that draws them.
    //
    // Both downloads (the 114 KB binary, the 27 MB rootfs) and the extraction report through `onLine`, and every
    // one of those lines used to stop here: this file runs in Rhino and the log panel lives in the Hummer page,
    // so nothing crossed over. `HummerPage.callProgress` is the Kotlin hop, the same one `filemanager` uses for
    // its import hooks.
    var onLine = function (text, isError) {
        try {
            HummerPage.callProgress(String(text));
        } catch (eP) {
            // A page that is no longer alive is the normal case here (the user navigated away mid-extract), and
            // it is not worth failing staging over.
            log("progress forward failed: " + eP);
        }
    };

    var worker = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            try {
                ProotRuntime.ensureStaged(activity, onLine);
            } catch (e) {
                log("staging failed: " + e);
            }
        }
    }));
    worker.setDaemon(true);
    worker.start();

    // **Report "started", not "done".**
    //
    // This used to `return native_isStaged()`, which on a first run is always false — the worker has only just
    // been started, so nothing is staged yet. The page then printed "extraction failed (see logcat)" while the
    // download was going perfectly well, which is worse than no message: a user reads that and stops waiting.
    //
    // Measured on a fresh install: the button said "extraction failed" at 18:57:52 while `ProotRuntime` was
    // logging `downloading rootfs: 67%` and finished with `extracted rootfs in 12087 ms`.
    //
    // The caller polls [native_isStaged] for progress, so "not done yet" and "never started" are
    // indistinguishable from here. Returning true means "staging is under way".
    return true;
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
