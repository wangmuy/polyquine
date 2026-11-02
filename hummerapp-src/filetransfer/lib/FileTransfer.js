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
        activity.startActivityForResult(intent, requestCode);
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

    return {
        startExport: startExport,
        finishExport: finishExport,
        formatSize: formatSize
    };
})();
