// DSH page native bridge. The page owns DSH actions; the home app only lists apps.
//
// This runs in the Hummer JS engine (QuickJS), not in Rhino, so it cannot see
// the Rhino script globals (ProotRuntime etc. live in the `proot` app's scripts).
// It can, however, still use `Packages.*` to inspect the filesystem, which is
// all this page needs: report whether the sandbox was already staged, and launch
// the scripted DSH activity that does the real work.


function native_isDshRunning() {
    // Whether the sandbox process is alive is tracked by the Rhino runtime in
    // SingletonRegistry; a QuickJS page cannot query it. Report false so callers
    // always take the "open the activity" path, which reuses a running sandbox.
    return false;
}

function native_startDsh() {
    // `HostRefs.scriptedActivity()`, not `ScriptedActivity.class`.
    //
    // The bare class reference only resolves where the app's own classes are visible to
    // the script engine. In the Hummer page it throws, and because the throw happens
    // inside a `tap` listener the only symptom is that nothing happens — measured:
    // `Native.startDsh` was entered and immediately raised at this line, with the
    // activity staying on the page. `HostRefs` is the host-provided way to reach the
    // same class, which is what `home/page.js` already uses for this exact Intent.
    var intent = new Packages.android.content.Intent(activity, HostRefs.scriptedActivity());
    intent.putExtra('extra_script', 'DshWebViewActivity');
    // Name the owning app: the app-directory load path is the one that evaluates
    // dsh's `dependencies: ["proot"]`, so the script can see ProotRuntime.
    intent.putExtra('extra_app_name', 'dsh');
    intent.putExtra('extra_url', 'http://127.0.0.1:3080');
    activity.startActivity(intent);
}
