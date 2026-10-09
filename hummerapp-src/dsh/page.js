// DSH page native bridge. The page owns DSH actions; the home app only lists apps.
function native_extractDsh() {
    var c = hummerContext;
    var ok = PRootLoader.isFullyStaged(activity);
    if (c != null) c.getJsContext().callFunction('onProgressDone', 'dshExtract', ok, ok ? 'DSH sandbox ready' : 'DSH sandbox missing');
}
function native_isDshRunning() { return ProotBridge.isRunning("proot-runtime"); }
function native_stopDsh() { ProotBridge.stop(); }
function native_startDsh() {
    var intent = new Packages.android.content.Intent(activity, ScriptedActivity.class);
    intent.putExtra('extra_script', 'DshWebViewActivity');
    intent.putExtra('extra_url', 'http://127.0.0.1:3080');
    activity.startActivity(intent);
}
