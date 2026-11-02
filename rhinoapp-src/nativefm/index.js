// index.js
// A file manager built from **Android native views**, written entirely in Rhino
// JavaScript and run by ScriptedActivity.
//
// This is the counterpart to the Hummer `filemanager` app. Both browse the same
// storage, but they get their UI from completely different engines:
//
//   filemanager (hummerapp-src/)  declarative JS: `new View()`, `new Text()`,
//                                 style objects, rendered by Hummer.
//   nativefm    (rhinoapp-src/)   imperative JS: `new android.widget.ListView()`,
//                                 JavaAdapter listeners, real Android views.
//
// The second form only became possible once JavaAdapter worked on ART (see
// DexGeneratedClassLoader): it needs `new JavaAdapter(Adapter, {...})` to supply
// a ListAdapter, and anonymous listeners. Everything here is stock Android API
// reached through `Packages.*` — no Kotlin widget code, no XML layout.
//
// Entry point: ScriptedActivity loads this as the app's `index.js` and calls
// `onCreate(activity, savedInstanceState)`; the other lifecycle hooks below are
// dispatched by the proxy.

var mActivity = null;
var mList = null;
var mPathText = null;
var mStatusText = null;
var mAdapter = null;
var mEntries = [];
var mPath = null;      // current directory (java.io.File)
var mRoot = null;      // containment boundary (java.io.File)

// SAF request codes. Distinct values so `onActivityResult` can tell a file export from a
// directory export: the picker used differs (`CREATE_DOCUMENT` vs `OPEN_DOCUMENT_TREE`), and
// so does the way the result is consumed.
var REQ_EXPORT_FILE = 2001;
var REQ_EXPORT_DIR = 2002;
var REQ_IMPORT_FILE = 2003;
var REQ_IMPORT_DIR = 2004;

/** Path being exported, remembered across the SAF round trip (two different Activities). */
var pendingExportPath = null;

/** Directory an import will land in, remembered across the same round trip. */
var mPendingImportDir = null;

var COLOR_BG = "#FFFFFF";
var COLOR_DIR = "#1565C0";
var COLOR_FILE = "#333333";
var COLOR_MUTED = "#757575";

// ---------------------------------------------------------------- lifecycle

function onCreate(a, savedInstanceState) {
    mActivity = a;
    mRoot = FileService.defaultRoot();
    mPath = mRoot;

    a.setContentView(buildLayout(a));
    navigateTo(mPath, false);
}

function onDestroy(a) {
    mActivity = null;
    mList = null;
    mAdapter = null;
    mEntries = [];
    pendingExportPath = null;
    mPendingImportDir = null;
}

/**
 * Hardware/gesture back: go up one directory, or let the Activity finish when
 * already at the root. Returning true means "handled".
 */
function onBackPressed(a) {
    if (mPath != null && mRoot != null) {
        var parent = mPath.getParentFile();
        // Stays inside the root: the boundary is what stops back-navigation from
        // walking out of the sandbox entirely.
        if (parent != null && FileService.resolveInside(mRoot, parent.getAbsolutePath()) != null
                && String(mPath.getAbsolutePath()) !== String(mRoot.getAbsolutePath())) {
            navigateTo(parent, false);
            return true;
        }
    }
    return false;
}

// -------------------------------------------------------------- view building

/**
 * Build the whole screen: a header (path + parent button), the list, and a
 * status line.
 *
 * Layout is assembled in code with LinearLayout weights rather than inflated
 * from XML, because a Rhino script cannot reference `R.layout.*` resources that
 * do not exist — adding an XML layout would mean adding an Android resource for
 * a feature that is meant to be script-only.
 */
function buildLayout(a) {
    var root = new Packages.android.widget.LinearLayout(a);
    root.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    root.setBackgroundColor(Packages.android.graphics.Color.parseColor(COLOR_BG));

    root.addView(buildHeader(a));
    root.addView(buildList(a), new Packages.android.widget.LinearLayout.LayoutParams(
            Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, 0, 1.0));
    root.addView(buildStatus(a));
    return root;
}

function buildHeader(a) {
    var header = new Packages.android.widget.LinearLayout(a);
    header.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    header.setBackgroundColor(Packages.android.graphics.Color.parseColor("#1565C0"));
    var pad = dp(a, 12);
    header.setPadding(pad, pad, pad, pad);
    header.setLayoutParams(new Packages.android.widget.LinearLayout.LayoutParams(
            Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
            Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT));

    var title = new Packages.android.widget.TextView(a);
    title.setText("Native File Manager");
    title.setTextColor(Packages.android.graphics.Color.WHITE);
    title.setTextSize(18);
    header.addView(title);

    // Path row: an "up" button plus the current path.
    var pathRow = new Packages.android.widget.LinearLayout(a);
    pathRow.setOrientation(Packages.android.widget.LinearLayout.HORIZONTAL);
    pathRow.setGravity(Packages.android.view.Gravity.CENTER_VERTICAL);
    pathRow.setPadding(0, dp(a, 6), 0, 0);

    var up = new Packages.android.widget.Button(a);
    up.setText("↑");
    up.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function(v) { goUp(); }
    }));
    pathRow.addView(up);

    mPathText = new Packages.android.widget.TextView(a);
    mPathText.setTextColor(Packages.android.graphics.Color.WHITE);
    mPathText.setTextSize(12);
    mPathText.setSingleLine(true);
    mPathText.setEllipsize(Packages.android.text.TextUtils.TruncateAt.START);
    var lp = new Packages.android.widget.LinearLayout.LayoutParams(0,
            Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT, 1.0);
    mPathText.setLayoutParams(lp);
    pathRow.addView(mPathText);

    // Two import buttons, matching the Hummer filemanager: a file and a directory need
    // different SAF actions, so one button would have to guess which the user meant.
    var impFile = new Packages.android.widget.Button(a);
    impFile.setText("Imp.F");
    impFile.setTextSize(11);
    impFile.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function(v) { startImport(false); }
    }));
    pathRow.addView(impFile);

    var impDir = new Packages.android.widget.Button(a);
    impDir.setText("Imp.D");
    impDir.setTextSize(11);
    impDir.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function(v) { startImport(true); }
    }));
    pathRow.addView(impDir);

    header.addView(pathRow);
    return header;
}

function buildList(a) {
    mList = new Packages.android.widget.ListView(a);
    mList.setDividerHeight(1);
    mList.setFastScrollEnabled(true);
    mList.setOnItemClickListener(new JavaAdapter(
            Packages.android.widget.AdapterView.OnItemClickListener, {
        onItemClick: function(parent, view, position, id) {
            onEntrySelected(Number(position));
        }
    }));
    // Long-press works for directories too: exporting a whole tree is the main reason to
    // long-press a folder, and this app had no long-press handling at all.
    mList.setOnItemLongClickListener(new JavaAdapter(
            Packages.android.widget.AdapterView.OnItemLongClickListener, {
        onItemLongClick: function(parent, view, position, id) {
            showEntryMenu(Number(position));
            // true = consumed, so the long-press does not also fire a normal click.
            return true;
        }
    }));
    return mList;
}

/**
 * Context menu for a row: Edit for text files, Export for everything.
 *
 * `AlertDialog` rather than a custom overlay: this app is built from stock widgets, and the
 * dialog gives correct focus/back handling for free.
 *
 * A directory (or a binary file) deliberately does **not** show Edit. Offering it and then
 * failing would be a worse experience than not offering it, and the check is cheap
 * (`FileService.isTextFile` reads 512 bytes).
 */
function showEntryMenu(position) {
    if (position < 0 || position >= mEntries.length) return;
    var a = mActivity;
    var entry = mEntries[position];
    var file = new java.io.File(entry.path);
    var canEdit = !entry.isDir && FileService.isTextFile(file);
    var canExport = true;

    var labels = [];
    var actions = [];
    if (canEdit) {
        labels.push("Edit");
        actions.push(function() { openEditor(file); });
    }
    if (canExport) {
        labels.push("Export");
        actions.push(function() { startExport(file); });
    }
    // Offered for files **and** directories: the absolute path of either is what a user needs
    // to paste into a terminal or another app, and this browser already shows absolute paths
    // in its status line, so the action matches what is on screen.
    labels.push("Copy path");
    actions.push(function() { copyPath(file); });
    labels.push("Cancel");
    actions.push(null);

    var builder = new Packages.android.app.AlertDialog.Builder(a);
    builder.setTitle(String(entry.name));
    builder.setItems(toJavaStringArray(labels), new JavaAdapter(
            Packages.android.content.DialogInterface.OnClickListener, {
        onClick: function(dialog, which) {
            var i = Number(which);
            if (i >= 0 && i < actions.length && actions[i] != null) actions[i]();
        }
    }));
    builder.show();
}

/** JS string array -> Java String[], which is what `setItems` needs. */
function toJavaStringArray(values) {
    var arr = java.lang.reflect.Array.newInstance(java.lang.String, values.length);
    for (var i = 0; i < values.length; i++) arr[i] = String(values[i]);
    return arr;
}

/**
 * Open the text editor for [file].
 *
 * Reuses the Hummer `filemanager` app's editor page rather than growing a second editor in
 * this app: that page already works, and duplicating it would mean two editors drifting apart.
 *
 * The page is reached through Hummer's own navigator contract — a `NavPage` whose `url` is the
 * editor script and whose `params` carry the file path — so `edit.js` reads it exactly the way
 * it does when reached by tapping a file inside the filemanager app.
 *
 * `params` is a `Map<String, Object>`, not a JSON object (checked with javap): passing the
 * wrong type would fail at `putExtra` time with a ClassCastException inside Hummer, far from
 * here. `Extra` keys come from `DefaultNavigatorAdapter`; they are spelled out because that
 * class is not part of the public surface Rhino can reach reliably.
 */
function openEditor(file) {
    var a = mActivity;
    try {
        var path = String(file.getAbsolutePath());
        var editorScript = new java.io.File(
                new java.io.File(a.getFilesDir(), "hummerapps/filemanager"), "edit.js");
        if (!editorScript.isFile()) {
            setStatus("The filemanager app is not installed");
            return;
        }

        var page = new Packages.com.didi.hummer.adapter.navigator.NavPage(
                String(editorScript.getAbsolutePath()));
        page.animated = true;
        page.params = new java.util.HashMap();
        page.params.put("path", path);

        var intent = new Packages.android.content.Intent(
                a, Packages.io.github.wangmuy.dshhumerlauncher.HummerPageActivity);
        intent.putExtra("com.didi.hummer.adapter.navigator.extra.PAGE_MODEL", page);
        a.startActivity(intent);
    } catch (e) {
        setStatus("Cannot open the editor: " + e);
    }
}

/**
 * Import into the directory currently being browsed.
 *
 * Same shape as the export path: ask SAF, then copy into the target. The destination is
 * `mPath`, so "import here" means the folder the user is looking at — no separate
 * destination-picking step is needed because this app always has one.
 */
function startImport(asTree) {
    if (mPath == null) return;
    mPendingImportDir = mPath;
    if (!FileTransfer.startImport(mActivity, asTree,
            asTree ? REQ_IMPORT_DIR : REQ_IMPORT_FILE)) {
        setStatus("Cannot start the import");
        mPendingImportDir = null;
        return;
    }
    setStatus(asTree ? "Pick a folder to import" : "Pick file(s) to import");
}

/** Copy whatever SAF returned into `mPendingImportDir`. */
function finishImport(a, data, asTree) {
    var dest = mPendingImportDir;
    mPendingImportDir = null;
    if (dest == null) {
        setStatus("Import cancelled: no destination");
        return;
    }
    var uris = FileTransfer.resultUris(data);
    if (uris.length === 0) {
        setStatus("Nothing picked");
        return;
    }
    var result = FileTransfer.finishImport(a, uris, asTree, dest);
    setStatus((result.ok ? "Imported: " : "Import failed: ") + result.message);
    if (result.ok) navigateTo(mPath, true);
}

/** Launch SAF for [file] (a file or a directory). */
function startExport(file) {
    var a = mActivity;
    pendingExportPath = String(file.getAbsolutePath());
    var req = file.isDirectory() ? REQ_EXPORT_DIR : REQ_EXPORT_FILE;
    if (!FileTransfer.startExport(a, file, req)) {
        setStatus("Cannot start the export");
        pendingExportPath = null;
        return;
    }
    setStatus("Pick a destination for " + String(file.getName()));
}

/**
 * Copy [file]'s absolute path to the clipboard.
 *
 * Absolute, not root-relative: the path shown in the header is shortened to fit a phone
 * screen, but what a user pastes into a shell has to be the real path. `getAbsolutePath`
 * already is one, so nothing is re-derived here.
 *
 * Posted to the UI thread because the menu callback is not guaranteed to be on it and
 * `setPrimaryClip` expects the main thread on older APIs.
 */
function copyPath(file) {
    var a = mActivity;
    var absolute = String(file.getAbsolutePath());
    a.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            try {
                var cm = a.getSystemService(Packages.android.content.Context.CLIPBOARD_SERVICE);
                cm.setPrimaryClip(Packages.android.content.ClipData.newPlainText(
                        "path", absolute));
                setStatus("Copied: " + absolute);
            } catch (e) {
                setStatus("Copy failed: " + e);
            }
        }
    }));
}

/**
 * SAF returned. Copies the pending source, then reports what happened.
 *
 * Split from the launch because the picker runs in another Activity: the only thing that
 * survives the round trip is the path, which is why it is kept in a module global.
 */
function onActivityResult(a, requestCode, resultCode, data) {
    var code = Number(requestCode);
    var ok = Number(resultCode) === Number(Packages.android.app.Activity.RESULT_OK);

    if (code === REQ_IMPORT_FILE || code === REQ_IMPORT_DIR) {
        if (!ok || data == null) {
            mPendingImportDir = null;
            setStatus("Import cancelled");
            return;
        }
        finishImport(a, data, code === REQ_IMPORT_DIR);
        return;
    }

    if (code !== REQ_EXPORT_FILE && code !== REQ_EXPORT_DIR) return;

    var path = pendingExportPath;
    pendingExportPath = null;

    if (!ok || data == null) {
        setStatus("Export cancelled");
        return;
    }
    var src = path == null ? null : new java.io.File(path);
    var result = FileTransfer.finishExport(a, src, data.getData());
    setStatus((result.ok ? "Exported: " : "Export failed: ") + result.message);
    if (result.ok && mPath != null) navigateTo(mPath, true);
}

function buildStatus(a) {
    mStatusText = new Packages.android.widget.TextView(a);
    mStatusText.setTextColor(Packages.android.graphics.Color.parseColor(COLOR_MUTED));
    mStatusText.setTextSize(11);
    var pad = dp(a, 10);
    mStatusText.setPadding(pad, pad, pad, pad);
    return mStatusText;
}

function dp(a, value) {
    // Plain JS Math, not java.lang.Math: the latter returns a Java `long`, and
    // feeding that to setPadding(int,...) relies on Rhino's coercion succeeding.
    // A JS number is unambiguously converted.
    return Math.round(value * a.getResources().getDisplayMetrics().density);
}

// ---------------------------------------------------------------- navigation

function navigateTo(dir, keepPosition) {
    if (dir == null) return;
    var resolved = FileService.resolveInside(mRoot, dir.getAbsolutePath());
    if (resolved == null || !resolved.isDirectory()) {
        setStatus("Cannot open " + dir.getAbsolutePath());
        return;
    }
    mPath = resolved;
    mEntries = FileService.list(resolved);

    // The path is shown relative to the root so it fits a phone screen; the
    // absolute path is what the status line reports.
    var shown = String(resolved.getAbsolutePath());
    var rootAbs = String(mRoot.getAbsolutePath());
    if (shown.indexOf(rootAbs) === 0) shown = shown.substring(rootAbs.length) || "/";
    mPathText.setText(shown);

    mAdapter = newFileAdapter(mActivity);
    mList.setAdapter(mAdapter);
    if (!keepPosition) mList.setSelection(0);

    var dirs = 0, files = 0;
    for (var i = 0; i < mEntries.length; i++) {
        if (mEntries[i].isDir) dirs++; else files++;
    }
    setStatus(dirs + " dirs, " + files + " files");
}

function goUp() {
    if (mPath == null || mRoot == null) return;
    var abs = String(mPath.getAbsolutePath());
    var rootAbs = String(mRoot.getAbsolutePath());
    if (abs === rootAbs) {
        setStatus("Already at the top of files/");
        return;
    }
    var parent = mPath.getParentFile();
    if (parent != null) navigateTo(parent, true);
}

function setStatus(text) {
    if (mStatusText != null) mStatusText.setText(String(text));
}

/**
 * A tap on a row: descend into a directory, or preview a text file.
 *
 * Directories are re-listed; text files open a read-only viewer dialog. Binary
 * files report their size instead of dumping bytes into a TextView.
 */
function onEntrySelected(position) {
    if (position < 0 || position >= mEntries.length) return;
    var entry = mEntries[position];
    if (entry.isDir) {
        navigateTo(new java.io.File(entry.path), false);
        return;
    }
    var file = new java.io.File(entry.path);
    if (!FileService.isTextFile(file)) {
        setStatus(entry.name + " looks binary (" + FileService.formatSize(entry.size) + ")");
        return;
    }
    var text = FileService.readText(file);
    if (text == null) {
        setStatus("Cannot read " + entry.name + " (too large, or unreadable)");
        return;
    }
    showText(entry.name, text);
}

/** Read-only text viewer, capped so a huge file cannot wedge the dialog. */
function showText(name, text) {
    var a = mActivity;
    var scroll = new Packages.android.widget.ScrollView(a);
    var pad = dp(a, 12);
    scroll.setPadding(pad, pad, pad, pad);

    var body = new Packages.android.widget.TextView(a);
    body.setText(text.length > 20000 ? text.substring(0, 20000) + "\n…(truncated)" : text);
    body.setTextSize(12);
    body.setTextIsSelectable(true);
    body.setTypeface(Packages.android.graphics.Typeface.MONOSPACE);
    scroll.addView(body);

    new Packages.android.app.AlertDialog.Builder(a)
        .setTitle(String(name))
        .setView(scroll)
        .setPositiveButton("Close", null)
        .show();
}

// ------------------------------------------------------------------- adapter

/**
 * A `BaseAdapter` written in script.
 *
 * This is the piece that motivates the whole exercise: `ListView` insists on a
 * `ListAdapter` implementation, and `new JavaAdapter(BaseAdapter, {...})` is what
 * supplies one without a Kotlin class. `isEnabled` is overridden because
 * `BaseAdapter` defaults it to false for every position, which would silently
 * make rows unclickable.
 *
 * `new` is required, not stylistic: `JavaAdapter` is a constructor, and calling
 * it without `new` returns undefined rather than an adapter. `mAdapterFactory` is
 * invoked per navigation so each directory gets a fresh adapter bound to the
 * current `mEntries` (a single shared instance would also work, since the
 * closures read the globals, but constructing one per navigation keeps the
 * adapter's lifetime obviously tied to the listing it displays).
 */
function newFileAdapter(a) {
    return new JavaAdapter(Packages.android.widget.BaseAdapter, {
        getCount: function() { return mEntries.length; },

        getItem: function(position) { return mEntries[Number(position)]; },

        getItemId: function(position) { return Number(position); },

        isEnabled: function(position) { return true; },

        hasStableIds: function() { return false; },

        /**
         * Rows are built fresh each call. A recycled-view cache would be the
         * normal optimisation, but holding Android View references in script
         * globals across a navigation is exactly how this kind of script leaks;
         * the lists here are small, so correctness is preferred over recycling.
         */
        getView: function(position, convertView, parent) {
            var a = mActivity;
            var entry = mEntries[Number(position)];
            var row = new Packages.android.widget.LinearLayout(a);
            row.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
            var pad = dp(a, 12);
            row.setPadding(pad, pad, pad, pad);

            var name = new Packages.android.widget.TextView(a);
            name.setText((entry.isDir ? "📁  " : "📄  ") + entry.name);
            name.setTextSize(15);
            name.setTextColor(Packages.android.graphics.Color.parseColor(
                    entry.isDir ? COLOR_DIR : COLOR_FILE));
            row.addView(name);

            var meta = new Packages.android.widget.TextView(a);
            meta.setText(entry.isDir
                    ? "directory"
                    : FileService.formatSize(entry.size) + "  ·  " + FileService.formatTime(entry.mtime));
            meta.setTextSize(11);
            meta.setTextColor(Packages.android.graphics.Color.parseColor(COLOR_MUTED));
            row.addView(meta);

            return row;
        }
    });
}
