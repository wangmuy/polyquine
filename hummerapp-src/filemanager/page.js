// Filemanager page bridge. SAF and file operations stay outside HummerPageActivity.
var activity = pageActivity;
var pendingExportPath = null;
var pendingImportBytes = null;
var pendingImportName = null;

function setActivity(a) { activity = a; }
function native_listFiles(path) { return FileBridge.listFiles(activity, path || ''); }
function native_readFile(path) { return FileBridge.readFile(activity, path); }
function native_writeFile(path, content) { return FileBridge.writeFile(activity, path, content); }
function native_isTextFile(path) { return isTextFile(path); }
function native_getActivity() { return activity; }
function native_exportFile(path) { return exportFile(path); }
function native_importFile() { return importFile(); }
function native_importFileTo(path) { return importFileTo(path); }

function isTextFile(path) {
    var f = FileBridge.resolveFile(activity, path);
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

function exportFile(path) {
    var f = FileBridge.resolveFile(activity, path);
    if (f == null || !f.isFile()) return;
    pendingExportPath = path;
    var intent = new Packages.android.content.Intent(Packages.android.content.Intent.ACTION_CREATE_DOCUMENT);
    intent.addCategory(Packages.android.content.Intent.CATEGORY_OPENABLE);
    intent.setType('text/plain'); intent.putExtra(Packages.android.content.Intent.EXTRA_TITLE, f.getName());
    activity.startActivityForResult(intent, 1001);
}

function importFile() {
    var intent = new Packages.android.content.Intent(Packages.android.content.Intent.ACTION_OPEN_DOCUMENT);
    intent.addCategory(Packages.android.content.Intent.CATEGORY_OPENABLE); intent.setType('*/*');
    activity.startActivityForResult(intent, 1002);
}

function onActivityResult(requestCode, resultCode, data) {
    if (resultCode != Packages.android.app.Activity.RESULT_OK || data == null) return;
    var uri = data.getData();
    if (requestCode == 1001) finishExport(uri);
    if (requestCode == 1002) finishImport(uri);
}

function finishExport(uri) {
    var path = pendingExportPath; pendingExportPath = null;
    if (uri == null || path == null) return;
    var src = FileBridge.resolveFile(activity, path);
    if (src == null || !src.isFile()) return;
    var input = new Packages.java.io.FileInputStream(src);
    var out = activity.getContentResolver().openOutputStream(uri);
    var b = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192); var n;
    while ((n = input.read(b)) > 0) out.write(b, 0, n);
    input.close(); out.close();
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
    var dir = FileBridge.resolveFile(activity, path); if (dir == null || !dir.isDirectory()) return;
    var out = new Packages.java.io.FileOutputStream(new Packages.java.io.File(dir, pendingImportName));
    out.write(pendingImportBytes); out.close(); pendingImportBytes = null; pendingImportName = null;
}
