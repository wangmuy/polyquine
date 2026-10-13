// FileBridge.js
// Pure-script filesystem helpers for Hummer pages, replacing the Kotlin
// `FileBridge` object.
//
// Every path is resolved against the app's private `filesDir` and validated to
// stay inside it, so a page can only touch the app's own sandboxed storage.
// The containment check is the only part with real substance; the reads and
// writes are thin `java.io` wrappers.
//
// Verified equivalent to the Kotlin implementation it replaced: the same eight
// representative paths (relative, nested, empty, `..` traversal, absolute,
// mixed traversal) yield identical ok/DENIED results.
//
// Requires in scope: `activity` (or any object with getFilesDir()).

var FileBridge = (function () {

    function filesDir() {
        return new java.io.File(activity.getFilesDir().getCanonicalPath());
    }

    /**
     * Resolve [relPath] against filesDir, or null when it escapes.
     *
     * Note that an absolute path is *re-rooted*, not rejected: `java.io.File`
     * ignores the parent when the child is absolute, and the containment check
     * then decides. That matches the Kotlin behaviour exactly.
     */
    function resolve(relPath) {
        var base = filesDir();
        var target = new java.io.File(base, relPath == null ? "" : String(relPath));
        target = target.getCanonicalFile();
        var basePath = base.getPath();
        var targetPath = target.getPath();
        if (targetPath != basePath
                && targetPath.indexOf(basePath + java.io.File.separator) != 0) {
            return null;   // path traversal attempt
        }
        return target;
    }

    /** Path relative to filesDir, so a page can pass it straight back in. */
    function relativeTo(path) {
        var base = new java.io.File(activity.getFilesDir().getCanonicalPath());
        var abs = new java.io.File(path).getCanonicalPath();
        // Coerce to a JS string before .length: on a Java String, Rhino resolves
        // `.length` to the length() *method*, so `+ 1` would try to add a
        // function and throw.
        var baseStr = String(base.getPath());
        return String(abs).substring(baseStr.length + 1);
    }

    /** Immediate children of a directory as [{name, path, isDir}], or null. */
    function listFiles(relPath) {
        var dir = resolve(relPath);
        if (dir == null || !dir.isDirectory()) return null;
        var children = dir.listFiles();
        if (children == null) return [];

        var out = [];
        var n = java.lang.reflect.Array.getLength(children);
        for (var i = 0; i < n; i++) {
            var child = children[i];
            out.push({
                name: child.getName(),
                path: relativeTo(child.getCanonicalPath()).replace(/\\/g, "/"),
                isDir: child.isDirectory()
            });
        }
        // Directories first, then case-insensitive by name (matches Kotlin).
        out.sort(function (a, b) {
            if (a.isDir != b.isDir) return a.isDir ? -1 : 1;
            var an = a.name.toLowerCase(), bn = b.name.toLowerCase();
            return an < bn ? -1 : (an > bn ? 1 : 0);
        });
        return out;
    }

    /** File content as UTF-8, or null when unreadable. */
    function readFile(relPath) {
        var f = resolve(relPath);
        if (f == null || !f.isFile()) return null;
        try {
            var reader = new java.io.BufferedReader(
                new java.io.InputStreamReader(
                    new java.io.FileInputStream(f), "UTF-8"));
            try {
                var sb = "";
                var buf = java.lang.reflect.Array.newInstance(java.lang.Character.TYPE, 4096);
                var n;
                while ((n = reader.read(buf, 0, 4096)) > 0) {
                    sb += new java.lang.String(buf, 0, n);
                }
                return sb;
            } finally {
                reader.close();
            }
        } catch (e) {
            return null;
        }
    }

    /** Write UTF-8 content (creating parent dirs). Returns success. */
    function writeFile(relPath, content) {
        var f = resolve(relPath);
        if (f == null) return false;
        try {
            var parent = f.getParentFile();
            if (parent != null) parent.mkdirs();
            var writer = new java.io.BufferedWriter(
                new java.io.OutputStreamWriter(
                    new java.io.FileOutputStream(f), "UTF-8"));
            try {
                writer.write(String(content));
            } finally {
                writer.close();
            }
            return true;
        } catch (e) {
            return false;
        }
    }

    return {
        resolve: resolve,
        relativeTo: relativeTo,
        listFiles: listFiles,
        readFile: readFile,
        writeFile: writeFile
    };
})();
