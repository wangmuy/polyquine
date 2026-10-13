// DSH page native bridge. The page owns DSH actions; the home app only lists apps.
//
// Note: the sandbox runtime is owned by the Rhino component script
// (see dsh/lib/ProotHelper.js), not by this Hummer page context. Only the Rhino
// scope has the injected host objects; a Hummer page cannot reach them. So
// querying/stoping the sandbox from here is not supported — do it from
// DshWebViewActivity.js instead.
function native_extractDsh() {
    var c = hummerContext;
    var ok = PRootLoader.isFullyStaged(activity);
    if (c != null) c.getJsContext().callFunction('onProgressDone', 'dshExtract', ok, ok ? 'DSH sandbox ready' : 'DSH sandbox missing');
}
function native_startDsh() {
    var intent = new Packages.android.content.Intent(activity, ScriptedActivity.class);
    intent.putExtra('extra_script', 'DshWebViewActivity');
    intent.putExtra('extra_url', 'http://127.0.0.1:3080');
    activity.startActivity(intent);
}
