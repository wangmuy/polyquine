// FileTransfer.js
// Export a file **or a whole directory** into a destination the user picks with SAF.
//
// Both file managers need this and neither had it:
//
//   filemanager (Hummer)   only knew how to export a single file, and its `finishExport`
//                          never ran because no `onActivityResult` was forwarded (fixed in
//                          HummerPageActivity). It had no directory export at all.
//   nativefm    (Rhino)    had no export at all.
//
// A directory cannot go through `ACTION_CREATE_DOCUMENT`: that action creates exactly one
// document. Copying a tree needs `ACTION_OPEN_DOCUMENT_TREE`, which returns a tree URI, and
// children then have to be created through `DocumentsContract`/`DocumentFile`. So the flow is:
//
//   pick tree  ->  walk the source  ->  mirror it under the tree  ->  report counts
//
// The walk is iterative and budgeted. A recursive function here would be a stack risk on a
// deep tree, and an unbudgeted one could run for minutes with no way for the user to see
// progress or stop it.
//
// Requires in scope: `Packages.*` only. No host objects, so the same file can be evaluated by
// either engine (Rhino reads it directly; Hummer reaches it through its own page bridge).
//
// The API is deliberately two calls rather than one "export" function:
//
//   startExport(activity, srcFile, requestCode)   -> launches SAF
//   finishExport(activity, uri)                   -> does the copy, returns a result object
//
// Splitting them is what makes the copy testable and what lets the caller keep the pending
// source in its own state, instead of this module silently remembering it across a process
// boundary.

var FileTransfer = (function () {

    /** Copy buffer. 64 KB keeps the syscall count low without any real memory cost. */
    var BUF_SIZE = 65536;

    /** How many entries a single export may touch before it gives up, to bound the wait. */
    var MAX_ENTRIES = 20000;

    /** Java String -> JS string, null-safe. */
    function s(v) { return v == null ? null : String(v); }

    /**
     * Diagnostic logging.
     *
     * This module runs inside whichever engine the calling app uses, and a failed copy is
     * otherwise indistinguishable from a copy that never started — which is exactly how the
     * first directory export looked (no file, no error, nothing in logcat).
     */
    function log(message) {
        try {
            Packages.android.util.Log.i("FileTransfer", String(message));
        } catch (e) { /* logging must never break a copy */ }
    }

    /**
     * Launch the SAF picker for [src] and return the request code to remember.
     *
     * A directory needs a *tree* (many documents); a file needs a single *document*. Choosing
     * the wrong action fails late and confusingly — `ACTION_CREATE_DOCUMENT` on a directory
     * makes the picker create an empty file of that name — so the decision is made here, once,
     * from `File.isDirectory()`.
     */
    /**
     * Send [intent] to the AOSP document picker, falling back to the platform default.
     *
     * On this device `ACTION_OPEN_DOCUMENT` and `ACTION_OPEN_DOCUMENT_TREE` both resolve to
     * **two** activities: `com.android.documentsui.picker.PickActivity` and vivo's
     * `com.android.filemanager.selector.view.SelectorHomeActivity`, with the vendor one as the
     * default. The vendor one is not a document picker — tapping a row or its "open" button
     * launches a *viewer* (an `intentresolver` chooser) instead of returning a URI, so the
     * result silently never arrives.
     *
     * The component is set **without** a `resolveActivity` pre-check: that returns the default
     * (vendor) handler, and clearing the component again on "not found" defeats the purpose.
     * If AOSP's picker is absent, `startActivityForResult` throws and the implicit intent is
     * tried instead.
     */
    function launchPicker(activity, intent, requestCode) {
        var cn = new Packages.android.content.ComponentName(
                "com.android.documentsui", "com.android.documentsui.picker.PickActivity");
        intent.setComponent(cn);
        try {
            activity.startActivityForResult(intent, requestCode);
            // Logged because the vendor picker would otherwise swallow the request without any
            // trace: which component actually got the intent is the first thing to check when a
            // picker returns nothing.
            log("launchPicker: " + intent.getAction() + " -> " + intent.getComponent()
                    + " (requestCode=" + requestCode + ")");
        } catch (e) {
            log("launchPicker: AOSP picker unavailable, using the default: " + e);
            intent.setComponent(null);
            activity.startActivityForResult(intent, requestCode);
        }
    }

    function startExport(activity, src, requestCode) {
        if (activity == null || src == null) return false;

        var intent;
        if (src.isDirectory()) {
            intent = new Packages.android.content.Intent(
                    Packages.android.content.Intent.ACTION_OPEN_DOCUMENT_TREE);
            // Ask the picker for write access: without it the returned tree URI is readable
            // only, and every create call fails.
            intent.addFlags(Packages.android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION
                    | Packages.android.content.Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        } else {
            intent = new Packages.android.content.Intent(
                    Packages.android.content.Intent.ACTION_CREATE_DOCUMENT);
            intent.addCategory(Packages.android.content.Intent.CATEGORY_OPENABLE);
            intent.setType(mimeOf(src));
            intent.putExtra(Packages.android.content.Intent.EXTRA_TITLE, s(src.getName()));
        }
        launchPicker(activity, intent, requestCode);
        return true;
    }

    /** A rough MIME type from the extension; SAF only uses it to pre-filter the picker. */
    function mimeOf(file) {
        var name = s(file.getName()).toLowerCase();
        var dot = name.lastIndexOf(".");
        var ext = dot < 0 ? "" : name.substring(dot + 1);
        if (ext === "txt" || ext === "md" || ext === "json" || ext === "js"
                || ext === "sh" || ext === "log" || ext === "xml" || ext === "yml"
                || ext === "yaml" || ext === "csv" || ext === "html" || ext === "css") {
            return "text/plain";
        }
        if (ext === "png") return "image/png";
        if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
        if (ext === "apk") return "application/vnd.android.package-archive";
        if (ext === "zip") return "application/zip";
        return "application/octet-stream";
    }

    /**
     * Perform the copy for a result URI. Returns
     * `{ ok, kind, copied, failed, message }`.
     *
     * The caller decides *what* to copy; this only knows how to write whatever it is given.
     * Passing the source explicitly (rather than caching it here) keeps this module free of
     * state that would have to survive the picker round-trip.
     */
    function finishExport(activity, src, uri) {
        log("finishExport: src=" + (src == null ? "null" : s(src.getAbsolutePath()))
                + " uri=" + uri);
        if (activity == null || src == null || uri == null) {
            return { ok: false, kind: "none", copied: 0, failed: 0,
                     message: "nothing to export" };
        }
        if (!src.exists()) {
            return { ok: false, kind: "none", copied: 0, failed: 0,
                     message: "source is gone: " + s(src.getAbsolutePath()) };
        }
        log("finishExport: isDir=" + src.isDirectory());
        if (src.isDirectory()) return copyTree(activity, src, uri);
        return copyFileToUri(activity, src, uri);
    }

    /** Single file -> an `ACTION_CREATE_DOCUMENT` URI. */
    function copyFileToUri(activity, src, uri) {
        var input = null, output = null;
        try {
            input = new java.io.FileInputStream(src);
            output = activity.getContentResolver().openOutputStream(uri);
            if (output == null) {
                return { ok: false, kind: "file", copied: 0, failed: 1,
                         message: "cannot open the destination" };
            }
            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, BUF_SIZE);
            var total = 0, n;
            while ((n = input.read(buf)) > 0) {
                output.write(buf, 0, n);
                total += Number(n);
            }
            output.flush();
            return { ok: true, kind: "file", copied: 1, failed: 0,
                     message: formatSize(total) };
        } catch (e) {
            return { ok: false, kind: "file", copied: 0, failed: 1,
                     message: String(e) };
        } finally {
            if (output != null) try { output.close(); } catch (e) { }
            if (input != null) try { input.close(); } catch (e) { }
        }
    }

    /**
     * Directory -> a tree URI, mirrored recursively.
     *
     * `DocumentFile.fromTreeUri` wraps the picked tree; children are then created by name. The
     * source's own name becomes a subdirectory so the user gets `Downloads/notes/...` rather
     * than the contents spilling into Downloads itself — that matches what "copy this folder
     * here" implies, and avoids clobbering same-named siblings.
     */
    function copyTree(activity, srcDir, treeUri) {
        var root = null;
        try {
            root = Packages.androidx.documentfile.provider.DocumentFile
                    .fromTreeUri(activity, treeUri);
            if (root == null) {
                return { ok: false, kind: "dir", copied: 0, failed: 0,
                         message: "cannot open the destination folder" };
            }

            // The source's own name becomes a subdirectory, so the user gets
            // `Downloads/notes/...` rather than the contents spilling into Downloads itself.
            // That matches what "copy this folder here" implies and avoids clobbering
            // same-named siblings. No `R.string.*` lookup: a script must not depend on the
            // host app's resources, and the directory name is what the user is looking at.
            var target = root.createDirectory(s(srcDir.getName()));
            log("copyTree: tree=" + root.getUri() + " created="
                    + (target == null ? "null" : s(target.getName())));
            if (target == null) {
                return { ok: false, kind: "dir", copied: 0, failed: 0,
                         message: "cannot create the destination folder" };
            }

            var stats = { copied: 0, failed: 0, bytes: 0, truncated: false, entries: 0 };
            walk(activity, srcDir, target, stats);
            log("copyTree: copied=" + stats.copied + " failed=" + stats.failed
                    + " bytes=" + stats.bytes + " entries=" + stats.entries);
            var msg = stats.copied + " file(s), " + formatSize(stats.bytes);
            if (stats.failed > 0) msg += ", " + stats.failed + " failed";
            if (stats.truncated) msg += " (stopped at " + MAX_ENTRIES + " entries)";
            return { ok: stats.failed === 0, kind: "dir",
                     copied: stats.copied, failed: stats.failed, message: msg };
        } catch (e) {
            return { ok: false, kind: "dir", copied: 0, failed: 0, message: String(e) };
        }
    }

    /**
     * Iterative depth-first copy: source dir -> target DocumentFile.
     *
     * Explicit stack, not recursion: a deep tree would otherwise be a stack overflow inside a
     * script engine, which is much harder to diagnose than a missing file.
     */
    function walk(activity, srcDir, targetDir, stats) {
        var dirs = [];      // parallel stacks: pairs of [srcDir, targetDocFile]
        var tgts = [];
        dirs.push(srcDir);
        tgts.push(targetDir);

        while (dirs.length > 0) {
            var curSrc = dirs.pop();
            var curTgt = tgts.pop();
            var children;
            try {
                children = curSrc.listFiles();
            } catch (e) {
                stats.failed++;
                continue;
            }
            if (children == null) { stats.failed++; continue; }

            var n = java.lang.reflect.Array.getLength(children);
            for (var i = 0; i < n; i++) {
                if (stats.entries++ >= MAX_ENTRIES) { stats.truncated = true; return; }
                var child = children[i];
                var name = s(child.getName());
                try {
                    if (child.isDirectory()) {
                        var sub = curTgt.createDirectory(name);
                        if (sub == null) { stats.failed++; continue; }
                        dirs.push(child);
                        tgts.push(sub);
                    } else {
                        var doc = curTgt.createFile("application/octet-stream", name);
                        if (doc == null) { stats.failed++; continue; }
                        if (copyInto(activity, child, doc)) {
                            stats.copied++;
                            stats.bytes += Number(child.length());
                        } else {
                            stats.failed++;
                        }
                    }
                } catch (e) {
                    stats.failed++;
                }
            }
        }
    }

    /** Copy one source file into an existing DocumentFile. True on success. */
    function copyInto(activity, srcFile, doc) {
        var input = null, output = null;
        try {
            input = new java.io.FileInputStream(srcFile);
            output = activity.getContentResolver().openOutputStream(doc.getUri());
            if (output == null) return false;
            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, BUF_SIZE);
            var n;
            while ((n = input.read(buf)) > 0) output.write(buf, 0, n);
            output.flush();
            return true;
        } catch (e) {
            return false;
        } finally {
            if (output != null) try { output.close(); } catch (e) { }
            if (input != null) try { input.close(); } catch (e) { }
        }
    }

    /**
     * Human-readable size.
     *
     * `Number(bytes)` matters: `File.length()` is a Java `long`, and mixing a boxed Java number
     * into JS arithmetic is the kind of thing that works until it silently prints a rounded
     * value.
     */
    function formatSize(bytes) {
        var b = Number(bytes);
        if (!isFinite(b) || b < 0) return "?";
        if (b < 1024) return b + " B";
        var units = ["KB", "MB", "GB", "TB"];
        var v = b / 1024, i = 0;
        while (v >= 1024 && i < units.length - 1) { v = v / 1024; i++; }
        var r = Math.round(v * 10) / 10;
        return r + " " + units[i];
    }

    // ─────────────────────────────── import ───────────────────────────────

    /**
     * Launch the picker for an import, choosing a **file** or a **whole tree**.
     *
     * [asTree] picks the action; the caller decides which one the user asked for.
     *
     * A directory import needs `ACTION_OPEN_DOCUMENT_TREE`, exactly like a directory export
     * needs a tree URI — `ACTION_OPEN_DOCUMENT` returns one document and cannot describe a
     * folder.
     *
     * `EXTRA_ALLOW_MULTIPLE` is set for files so several can be picked at once; the result is
     * then read from `getClipData()` rather than `getData()`.
     */
    function startImport(activity, asTree, requestCode) {
        if (activity == null) return false;
        var intent;
        if (asTree) {
            intent = new Packages.android.content.Intent(
                    Packages.android.content.Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(Packages.android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } else {
            intent = new Packages.android.content.Intent(
                    Packages.android.content.Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Packages.android.content.Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
            intent.putExtra(Packages.android.content.Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        // Pin the AOSP picker, for the reason documented on the export side: on this device
        // `ACTION_OPEN_DOCUMENT` also resolves to vivo's `SelectorHomeActivity`, which is a
        // *file opener* rather than a document picker — its rows launch a viewer and never
        // return a URI, so the result silently never arrives.
        launchPicker(activity, intent, requestCode);
        return true;
    }

    /**
     * Every URI carried by a result Intent: one from `getData()`, or several from
     * `getClipData()` when multi-select was used.
     *
     * Returning an array (possibly empty) rather than a single URI keeps the caller from having
     * to know which shape the picker chose.
     */
    function resultUris(data) {
        var out = [];
        if (data == null) return out;
        var clip = data.getClipData();
        if (clip != null) {
            var n = Number(clip.getItemCount());
            for (var i = 0; i < n; i++) out.push(clip.getItemAt(i).getUri());
            if (out.length > 0) return out;
        }
        var single = data.getData();
        if (single != null) out.push(single);
        return out;
    }

    /** Display name of a content URI, falling back to the last path segment. */
    function displayName(activity, uri) {
        var name = null;
        var cursor = null;
        try {
            cursor = activity.getContentResolver().query(uri, null, null, null, null);
            if (cursor != null) {
                var idx = cursor.getColumnIndex(
                        Packages.android.provider.OpenableColumns.DISPLAY_NAME);
                if (idx >= 0 && cursor.moveToFirst()) name = cursor.getString(idx);
            }
        } catch (e) {
            // Fall through to the path-based guess.
        } finally {
            if (cursor != null) try { cursor.close(); } catch (e) { }
        }
        if (name == null || String(name).length === 0) {
            var s = String(uri);
            var slash = s.lastIndexOf("/");
            name = slash >= 0 ? s.substring(slash + 1) : "imported";
            // A tree URI encodes the path, so the last segment looks like `primary%3ADownload`.
            var colon = name.lastIndexOf("%3A");
            if (colon >= 0) name = name.substring(colon + 3);
        }
        return String(name);
    }

    /**
     * Copy picked content into [destDir]. Returns
     * `{ ok, kind, copied, failed, message }`.
     *
     * **Streams, never buffers.** The previous file-only import read the whole document into a
     * `ByteArrayOutputStream` and kept it in a global until the user chose a destination, which
     * would OOM on a large file — and a directory import makes that certain. Copying straight
     * from the input stream to the destination file removes the problem entirely.
     *
     * [asTree] must match what was requested: a tree URI does not address a file, so the two
     * paths are distinct rather than one function with a flag inside.
     */
    function finishImport(activity, uris, asTree, destDir) {
        if (activity == null || destDir == null) {
            return { ok: false, kind: "none", copied: 0, failed: 0, message: "no destination" };
        }
        if (!destDir.isDirectory() && !destDir.mkdirs()) {
            return { ok: false, kind: "none", copied: 0, failed: 0,
                     message: "cannot create " + s(destDir.getAbsolutePath()) };
        }
        var list = uris == null ? [] : uris;
        if (list.length === 0) {
            return { ok: false, kind: "none", copied: 0, failed: 0, message: "nothing picked" };
        }
        if (asTree) return importTree(activity, list[0], destDir);
        return importDocuments(activity, list, destDir);
    }

    /** One or more documents -> files inside [destDir]. */
    function importDocuments(activity, uris, destDir) {
        var copied = 0, failed = 0, bytes = 0;
        for (var i = 0; i < uris.length; i++) {
            var name = displayName(activity, uris[i]);
            var target = new java.io.File(destDir, name);
            target = uniqueFile(target);
            if (copyUriToFile(activity, uris[i], target) >= 0) {
                copied++;
                bytes += Number(target.length());
            } else {
                failed++;
            }
        }
        var msg = copied + " file(s), " + formatSize(bytes);
        if (failed > 0) msg += ", " + failed + " failed";
        return { ok: failed === 0, kind: "file", copied: copied, failed: failed, message: msg };
    }

    /** A picked tree -> a subdirectory of [destDir], mirrored. */
    function importTree(activity, treeUri, destDir) {
        var root = null;
        try {
            root = Packages.androidx.documentfile.provider.DocumentFile
                    .fromTreeUri(activity, treeUri);
            if (root == null) {
                return { ok: false, kind: "dir", copied: 0, failed: 0,
                         message: "cannot open the picked folder" };
            }
            var sub = new java.io.File(destDir, uniqueName(destDir, s(root.getName())));
            if (!sub.isDirectory() && !sub.mkdirs()) {
                return { ok: false, kind: "dir", copied: 0, failed: 0,
                         message: "cannot create " + s(sub.getAbsolutePath()) };
            }
            var stats = { copied: 0, failed: 0, bytes: 0, truncated: false, entries: 0 };
            walkDocuments(activity, root, sub, stats);
            var msg = stats.copied + " file(s), " + formatSize(stats.bytes);
            if (stats.failed > 0) msg += ", " + stats.failed + " failed";
            if (stats.truncated) msg += " (stopped at " + MAX_ENTRIES + " entries)";
            return { ok: stats.failed === 0, kind: "dir",
                     copied: stats.copied, failed: stats.failed, message: msg };
        } catch (e) {
            return { ok: false, kind: "dir", copied: 0, failed: 0, message: String(e) };
        }
    }

    /**
     * Iterative copy of a DocumentFile tree into a real directory.
     *
     * Same shape as [walk] (which goes the other direction, File -> DocumentFile), and
     * iterative for the same reason: recursion in a script engine turns a deep tree into a
     * stack overflow that is much harder to diagnose than a missing file.
     */
    function walkDocuments(activity, srcRoot, destDir, stats) {
        var docs = [];
        var dirs = [];
        docs.push(srcRoot);
        dirs.push(destDir);

        while (docs.length > 0) {
            var curDoc = docs.pop();
            var curDir = dirs.pop();
            var children = curDoc.listFiles();
            var n = java.lang.reflect.Array.getLength(children);
            for (var i = 0; i < n; i++) {
                if (stats.entries++ >= MAX_ENTRIES) { stats.truncated = true; return; }
                var child = children[i];
                var name = s(child.getName());
                if (name == null || name.length === 0) continue;
                try {
                    if (child.isDirectory()) {
                        var sub = new java.io.File(curDir, name);
                        if (!sub.isDirectory() && !sub.mkdirs()) { stats.failed++; continue; }
                        docs.push(child);
                        dirs.push(sub);
                    } else {
                        var target = uniqueFile(new java.io.File(curDir, name));
                        if (copyUriToFile(activity, child.getUri(), target) >= 0) {
                            stats.copied++;
                            stats.bytes += Number(target.length());
                        } else {
                            stats.failed++;
                        }
                    }
                } catch (e) {
                    stats.failed++;
                }
            }
        }
    }

    /** Stream a content URI into a file. Returns the byte count, or -1 on failure. */
    function copyUriToFile(activity, uri, target) {
        var input = null, output = null;
        try {
            input = activity.getContentResolver().openInputStream(uri);
            if (input == null) return -1;
            var parent = target.getParentFile();
            if (parent != null && !parent.isDirectory()) parent.mkdirs();
            output = new java.io.FileOutputStream(target);
            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, BUF_SIZE);
            var total = 0, n;
            while ((n = input.read(buf)) > 0) {
                output.write(buf, 0, n);
                total += Number(n);
            }
            output.flush();
            return total;
        } catch (e) {
            return -1;
        } finally {
            if (output != null) try { output.close(); } catch (e) { }
            if (input != null) try { input.close(); } catch (e) { }
        }
    }

    /**
     * A file that does not exist yet, by appending ` (n)` before the extension.
     *
     * Import is a copy, so silently overwriting an existing file is the wrong default: the
     * user is bringing something in, not replacing what is already there.
     */
    function uniqueFile(target) {
        if (!target.exists()) return target;
        var parent = target.getParentFile();
        var name = s(target.getName());
        var dot = name.lastIndexOf(".");
        var base = dot > 0 ? name.substring(0, dot) : name;
        var ext = dot > 0 ? name.substring(dot) : "";
        for (var i = 1; i < 1000; i++) {
            var candidate = new java.io.File(parent, base + " (" + i + ")" + ext);
            if (!candidate.exists()) return candidate;
        }
        return target;
    }

    /** A directory name inside [parent] that does not collide, given a desired [name]. */
    function uniqueName(parent, name) {
        var base = name == null || String(name).length === 0 ? "imported" : String(name);
        var candidate = new java.io.File(parent, base);
        if (!candidate.exists()) return base;
        for (var i = 1; i < 1000; i++) {
            var next = base + " (" + i + ")";
            if (!new java.io.File(parent, next).exists()) return next;
        }
        return base;
    }

    return {
        startExport: startExport,
        finishExport: finishExport,
        startImport: startImport,
        finishImport: finishImport,
        resultUris: resultUris,
        displayName: displayName,
        formatSize: formatSize
    };
})();
