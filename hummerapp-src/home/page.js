// Home app native bridge. Page-specific callbacks are discovered dynamically.
//
// The sandbox runtime lives in the Rhino component script's scope
// (dsh/lib/ProotHelper.js); this Hummer page context has no access to it, so
// there is no native_isDshRunning here.
function native_getSubApps() { return HummerAppLoader.listApps(activity); }
function native_loadSubApp(name) {
    var intent = new Packages.android.content.Intent(activity, Packages.io.github.wangmuy.dshhumerlauncher.HummerPageActivity);
    intent.putExtra('extra_app_name', String(name));
    activity.startActivity(intent);
}
function native_startDsh() {
    var intent = new Packages.android.content.Intent(activity, Packages.io.github.wangmuy.dshhumerlauncher.ScriptedActivity);
    intent.putExtra('extra_script', 'DshWebViewActivity');
    intent.putExtra('extra_url', 'http://127.0.0.1:3080');
    activity.startActivity(intent);
}
function native_extractDsh() {
    var ok = PRootLoader.isFullyStaged(activity);
    if (!ok) PRootLoader.ensureStaged(activity);
}
