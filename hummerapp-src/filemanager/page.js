// Filemanager page bridge. SAF and file operations stay outside HummerPageActivity.
//
// Export lives here rather than in `index.js` because it needs the Activity (for
// `startActivityForResult` and the ContentResolver), and `FileTransfer` implements it for both
// a single file and a whole directory. `index.js` only decides *what* to export.
var activity = pageActivity;
var pendingExportPath = null;
var pendingImportBytes = null;
var pendingImportName = null;

var REQ_EXPORT = 1001;
var REQ_IMPORT = 1002;

function setActivity(a) { activity = a; }
function native_listFiles(path) { return FileBridge.listFiles(path || ''); }
function native_readFile(path) { return FileBridge.readFile(path); }
function native_writeFile(path, content) { return FileBridge.writeFile(path, content); }
function native_isTextFile(path) { return isTextFile(path); }
function native_getActivity() { return activity; }
function native_exportFile(path) { return exportPath(path); }
function native_importFile() { return importFile(); }
function native_importFileTo(path) { return importFileTo(path); }
function native_copyPath(path) { return copyPath(path); }

/**
 * Show a short message.
 *
 * **Not `Toast.show`**: that name is Hummer's global and only exists inside the Hummer page
 * scope. This file runs in Rhino, where the identifier is simply undefined — and the resulting
 * `ReferenceError` aborted the whole export handler *after* the copy had been attempted, so the
 * failure looked like "nothing happened". Android's own Toast is reachable through `Packages.*`
 * and works from either engine.
 */
function toast(message) {
    try {
        Packages.android.widget.Toast.makeText(activity, String(message),
                Packages.android.widget.Toast.LENGTH_LONG).show();
    } catch (e) {
        // Losing a toast must never take down the operation that produced it.
    }
}
/**
 * Whether [path] opens in the text editor.
 *
 * Same heuristic as the native file manager (NUL in the first 512 bytes), so the two apps
 * agree on which files are editable.
 */
function isTextFile(path) {    var f = FileBridge.resolve(path);
    if (f == null || !f.isFile()) return false;
    try {
        var input = new Packages.java.io.FileInputStream(f);
        var bytes = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 512);
        var n = input.read(bytes); input.close();
        if (n <= 0) return true;
        for (var i = 0; i < n; i++) if (bytes[i] == 0) return false;
        return true;
    } catch (e) { return false; }
}

/**
 * Export a file or a directory to a SAF destination.
 *
 * The source is remembered here and consumed in `onActivityResult`; the picker runs in a
 * different Activity, so there is nowhere else to keep it.
 */
function exportPath(path) {
    var f = FileBridge.resolve(path);
    if (f == null || !f.exists()) {
        toast("Nothing to export: " + path);
        return false;
    }
    pendingExportPath = path;
    return FileTransfer.startExport(activity, f, REQ_EXPORT);
}

function importFile() {
    var intent = new Packages.android.content.Intent(Packages.android.content.Intent.ACTION_OPEN_DOCUMENT);
    intent.addCategory(Packages.android.content.Intent.CATEGORY_OPENABLE); intent.setType('*/*');
    activity.startActivityForResult(intent, REQ_IMPORT);
}

/**
 * Called by HummerPageActivity once the picker returns.
 *
 * Signature is `(activity, requestCode, resultCode, data)`: the Activity comes first, matching
 * every other hook (`onCreate(activity, ...)`) and matching what `RhinoHummerPageComponent`
 * passes. Getting this wrong is silent — the handler runs with the request code bound to the
 * Activity parameter, so nothing matches and nothing happens.
 *
 * This half used to be missing entirely: `HummerPageActivity` never overrode
 * `onActivityResult`, so this function was never reached and an export produced a 0-byte file.
 */
function onActivityResult(a, requestCode, resultCode, data) {
    var ok = Number(resultCode) === Number(Packages.android.app.Activity.RESULT_OK);
    if (requestCode == REQ_EXPORT) {
        var path = pendingExportPath;
        pendingExportPath = null;
        if (!ok || data == null) {
            toast("Export cancelled");
            return;
        }
        var src = path == null ? null : FileBridge.resolve(path);
        var result = FileTransfer.finishExport(activity, src, data.getData());
        toast(result.ok ? ("Exported: " + result.message)
                              : ("Export failed: " + result.message));
        // Refresh the listing through the page, not by touching `rootView`: this file runs in
        // the Rhino scope and `index.js` in Hummer's, so its globals are not visible here.
        notifyPage('onExportFinished', path);
        return;
    }
    if (requestCode == REQ_IMPORT && ok && data != null) finishImport(data.getData());
}

/** Call a function defined in the Hummer page (a different engine, hence the indirection). */
function notifyPage(name, arg) {
    try {
        var c = activity.getHummerContext ? activity.getHummerContext() : null;
        if (c != null) c.getJsContext().callFunction(name, arg);
    } catch (e) {
        // The page is gone (the user left while the picker was up); nothing to refresh.
    }
}

function finishImport(uri) {
    if (uri == null) return;
    var name = 'imported.txt';
    var cursor = activity.getContentResolver().query(uri, null, null, null, null);
    if (cursor != null) { var idx = cursor.getColumnIndex(Packages.android.provider.OpenableColumns.DISPLAY_NAME); if (idx >= 0 && cursor.moveToFirst()) name = cursor.getString(idx); cursor.close(); }
    var input = activity.getContentResolver().openInputStream(uri);
    var out = new Packages.java.io.ByteArrayOutputStream(); var b = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192); var n;
    while ((n = input.read(b)) > 0) out.write(b, 0, n); input.close();
    pendingImportBytes = out.toByteArray(); pendingImportName = name;
    var c = activity.getHummerContext ? activity.getHummerContext() : null;
    if (c != null) c.getJsContext().callFunction('onImportPicked', name);
}

function importFileTo(path) {
    if (pendingImportBytes == null || pendingImportName == null) return;
    var dir = FileBridge.resolve(path); if (dir == null || !dir.isDirectory()) return;
    var out = new Packages.java.io.FileOutputStream(new Packages.java.io.File(dir, pendingImportName));
    out.write(pendingImportBytes); out.close(); pendingImportBytes = null; pendingImportName = null;
}

/**
 * Put the **absolute** path of [path] on the clipboard.
 *
 * The page passes a filesDir-relative path because that is what `FileBridge` speaks, but a
 * relative path is useless in a terminal or another app, so it is resolved first and only the
 * absolute form is copied.
 *
 * The clipboard write is posted to the UI thread: this bridge is reached from a Hummer
 * callback, not necessarily the main thread, and `setPrimaryClip` wants one.
 */
function copyPath(path) {
    var f = FileBridge.resolve(path);
    if (f == null) {
        toast("Cannot resolve: " + path);
        return false;
    }
    var absolute = String(f.getAbsolutePath());
    activity.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            try {
                var cm = activity.getSystemService(
                        Packages.android.content.Context.CLIPBOARD_SERVICE);
                cm.setPrimaryClip(Packages.android.content.ClipData.newPlainText(
                        "path", absolute));
                // Logged as well as toasted: a toast is gone in two seconds and adb cannot
                // read the clipboard on this device, so this line is the only durable evidence
                // that the right string was copied.
                Packages.android.util.Log.i("FileClipboard", "copied=[" + absolute + "]");
                toast("Copied: " + absolute);
            } catch (e) {
                Packages.android.util.Log.e("FileClipboard", "copy failed: " + e);
                toast("Copy failed: " + e);
            }
        }
    }));
    return true;
}
