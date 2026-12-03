// Filemanager page bridge. SAF and file operations stay outside HummerPageActivity.
//
// Import and export live here rather than in `index.js` because they need the Activity (for
// `startActivityForResult` and the ContentResolver), and `FileTransfer` implements both for a
// single file and a whole directory. `index.js` only decides *what* to import or export.
var activity = pageActivity;
var pendingExportPath = null;

/**
 * Picked import URIs, waiting for a destination.
 *
 * Only the **URIs** are kept, never the bytes. Holding the content in memory until the user has
 * chosen a folder is what the old implementation did, and it would OOM on a large file — a
 * directory import makes that a certainty rather than a possibility. The copy happens in
 * `finishImport`, streaming straight from the source.
 */
var pendingImportUris = null;
var pendingImportIsTree = false;

var REQ_EXPORT = 1001;
var REQ_IMPORT_FILE = 1002;
var REQ_IMPORT_DIR = 1003;

function setActivity(a) { activity = a; }

/**
 * The directory this launch should start in, or `''` for `filesDir`.
 *
 * Added so another app can open `filemanager` **at a file it just produced** — the `logging` app's capture list
 * is the first caller. Without it every launch starts at `filesDir`, so the user would navigate to `logs/` by hand
 * each time.
 *
 * Returns a path **relative to `filesDir`**, because that is what every other bridge here takes and what keeps
 * `FileBridge.resolve`'s containment check in force: an absolute path is re-rooted and then validated, so a value
 * pointing outside `filesDir` resolves to the root rather than escaping. Returning an absolute path would invite
 * callers to skip that check.
 *
 * Absent the extra, behaviour is exactly what it was: `''` means `filesDir`.
 */
function native_initialPath() {
    try {
        var intent = activity.getIntent();
        if (intent == null) return '';
        var raw = intent.getStringExtra("extra_initial_path");
        if (raw == null) return '';
        var s = String(raw);
        if (s.length === 0) return '';
        var f = new java.io.File(s).getCanonicalFile();
        var base = new java.io.File(activity.getFilesDir().getCanonicalPath());
        var basePath = String(base.getPath());
        var targetPath = String(f.getPath());
        if (targetPath === basePath) return '';
        if (targetPath.indexOf(basePath + java.io.File.separator) !== 0) {
            // Outside filesDir: ignore it rather than surfacing an error. A wrong starting directory is a
            // navigation nuisance; refusing to open the app would be worse.
            return '';
        }
        return targetPath.substring(basePath.length + 1);
    } catch (e) {
        return '';
    }
}

function native_listFiles(path) { return FileBridge.listFiles(path || ''); }
function native_readFile(path) { return FileBridge.readFile(path); }
function native_writeFile(path, content) { return FileBridge.writeFile(path, content); }
function native_isTextFile(path) { return isTextFile(path); }
function native_getActivity() { return activity; }
function native_exportFile(path) { return exportPath(path); }
function native_importFile() { return FileTransfer.startImport(activity, false, REQ_IMPORT_FILE); }
function native_importDirectory() { return FileTransfer.startImport(activity, true, REQ_IMPORT_DIR); }
function native_importTo(path) { return importTo(path); }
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
    if (requestCode == REQ_IMPORT_FILE || requestCode == REQ_IMPORT_DIR) {
        if (!ok || data == null) {
            toast("Import cancelled");
            notifyPage('onImportCancelled');
            return;
        }
        var uris = FileTransfer.resultUris(data);
        if (uris.length === 0) {
            toast("Nothing picked");
            notifyPage('onImportCancelled');
            return;
        }
        // Remember the URIs and hand control back to the page so the user can pick a
        // destination directory; the copy itself happens in `importTo`.
        pendingImportUris = uris;
        pendingImportIsTree = requestCode == REQ_IMPORT_DIR;
        var label = uris.length === 1
            ? FileTransfer.displayName(activity, uris[0])
            : uris.length + " items";
        Packages.android.util.Log.i("FileImport",
                "picked " + uris.length + " uri(s), label=" + label);
        notifyPage('onImportPicked', label);
        return;
    }
}

/**
 * Call a function defined in the Hummer page.
 *
 * The two halves of this app run in **different engines** — the page in Hummer's QuickJS,
 * `page.js` in Rhino — and neither can operate on the other's objects. Passing the Hummer
 * context into this scope and calling `getJsContext()` on it fails with
 * "`NAPIHummerContext` 类型的 JavaScript 值无效", and `activity.getHummerContext()` does not
 * exist at all. So the call goes through `HummerPage`, a Kotlin object
 * (`RhinoHummerPageComponent.PageCallbacks`) that hops to the UI thread and calls the page
 * function from there.
 */
function notifyPage(name, arg) {
    try {
        if (name === 'onImportPicked') return HummerPage.callImportPicked(arg);
        if (name === 'onImportFinished') return HummerPage.callImportFinished(arg);
        if (name === 'onImportCancelled') return HummerPage.callImportCancelled();
        if (name === 'onExportFinished') return HummerPage.callExportFinished(arg);
        Packages.android.util.Log.w("FileImport", "notifyPage: unknown hook " + name);
    } catch (e) {
        Packages.android.util.Log.w("FileImport", "notifyPage " + name + " failed: " + e);
    }
}

/**
 * Copy the pending selection into [path] (a filesDir-relative directory).
 *
 * The whole copy is one call into `FileTransfer`, which streams and handles both shapes; this
 * only resolves the destination and reports the outcome.
 */
function importTo(path) {
    if (pendingImportUris == null) {
        toast("Nothing to import");
        return false;
    }
    var dir = FileBridge.resolve(path);
    if (dir == null || !dir.isDirectory()) {
        toast("Not a directory: " + path);
        return false;
    }
    var uris = pendingImportUris;
    var asTree = pendingImportIsTree;
    pendingImportUris = null;
    pendingImportIsTree = false;

    var result = FileTransfer.finishImport(activity, uris, asTree, dir);
    toast(result.ok ? ("Imported: " + result.message)
                    : ("Import failed: " + result.message));
    notifyPage('onImportFinished', result.ok ? result.message : "");
    return result.ok;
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
