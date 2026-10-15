// FileService.js
// Filesystem operations for the native file manager, rewired from the Hummer
// filemanager's `lib/FileBridge.js`.
//
// The Hummer version resolved paths against `activity.getFilesDir()` because it
// ran as a Hummer page. This one is a Rhino script driven by ScriptedActivity,
// so the same containment logic is kept but the root is supplied by the caller —
// that is what lets it browse the *whole* sandbox (files/, code_cache/, and the
// extracted hummerapps) rather than only filesDir, which is far more useful for
// inspecting what an app is actually doing on device.
//
// Containment is expressed with `java.nio.file.Path.startsWith`, which compares
// whole path *elements*. The Hummer version compared canonical-path **strings**
// with a separator check; that is correct but easy to get subtly wrong (a root
// of `/a/bc` versus `/a/b`), so element-wise comparison is used here instead.
//
// Requires in scope: only `Packages.*` (no host objects).

var FileService = (function () {

    /** Roots the browser may enter, as [label, File]. */
    function roots() {
        var out = [];
        addIfDir(out, "files", appFilesDir());
        addIfDir(out, "code_cache", appCodeCacheDir());
        var external = externalFilesDir();
        if (external != null) addIfDir(out, "external", external);
        addIfDir(out, "cache", appCacheDir());
        return out;
    }

    function addIfDir(out, label, dir) {
        if (dir != null && dir.isDirectory()) out.push({ label: label, file: dir });
    }

    function appFilesDir() { return appContext.getFilesDir(); }
    function appCacheDir() { return appContext.getCacheDir(); }
    function appCodeCacheDir() { return appContext.getCodeCacheDir(); }
    function externalFilesDir() {
        try { return appContext.getExternalFilesDir(null); } catch (e) { return null; }
    }

    /**
     * The directory a browsing session starts in, and the containment boundary.
     *
     * Bounded to `files/` rather than the app data root: `code_cache` and the
     * external dir are reachable only by explicit root selection, so a path that
     * escapes the start directory cannot silently walk the whole sandbox.
     */
    function defaultRoot() { return appFilesDir(); }

    /** Java String -> JS string, and null-safe. */
    function s(v) { return v == null ? null : String(v); }

    /**
     * Resolve [path] and confirm it sits inside [root] (or is the root itself).
     *
     * Returns a File, or null when the path is missing or escapes the root.
     */
    function resolveInside(root, path) {
        if (root == null) return null;
        try {
            var rootPath = root.getCanonicalFile().toPath();
            var target = new java.io.File(s(path));
            var targetPath = target.getCanonicalFile().toPath();
            if (!targetPath.startsWith(rootPath)) return null;
            return target.getCanonicalFile();
        } catch (e) {
            return null;
        }
    }

    /**
     * Human-readable size.
     *
     * `Number(bytes)` matters: `File.length()` returns a Java `long`, and passing
     * a boxed Java number straight into arithmetic/formatting is the kind of
     * thing that works until it silently prints "1380" for a 1380-byte file and
     * then misbehaves inside `toFixed`.
     */
    function formatSize(bytes) {
        var b = Number(bytes);
        if (!isFinite(b) || b < 0) return "?";
        if (b < 1024) return b + " B";
        var units = ["KB", "MB", "GB", "TB"];
        var v = b / 1024, i = 0;
        while (v >= 1024 && i < units.length - 1) { v = v / 1024; i++; }
        // One decimal, but drop a trailing ".0" so small numbers read cleanly.
        var r = java.lang.Math.round(v * 10) / 10;
        return r + " " + units[i];
    }

    /** Epoch millis -> "YYYY-MM-DD HH:MM". */
    function formatTime(millis) {
        var fmt = new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm", java.util.Locale.US);
        return String(fmt.format(new java.util.Date(Number(millis))));
    }

    /**
     * Immediate children of [dir] as plain JS objects, directories first then
     * case-insensitive by name. Unreadable directories yield an empty list rather
     * than null, so the caller can render "empty" without special-casing.
     */
    function list(dir) {
        var out = [];
        if (dir == null || !dir.isDirectory()) return out;
        var children;
        try {
            children = dir.listFiles();
        } catch (e) {
            return out;
        }
        if (children == null) return out;

        var n = java.lang.reflect.Array.getLength(children);
        for (var i = 0; i < n; i++) {
            var child = children[i];
            // Java arrays have no JS `.length`; use getLength above and read by
            // index. `isDir`/`size`/`mtime` are read eagerly: a File whose target
            // vanished between listFiles() and here must not throw mid-render.
            var isDir = child.isDirectory();
            var size = 0, mtime = 0;
            try {
                size = isDir ? 0 : child.length();
                mtime = child.lastModified();
            } catch (e) { /* keep zeroes */ }
            out.push({
                name: String(child.getName()),
                path: String(child.getAbsolutePath()),
                isDir: isDir,
                size: size,
                mtime: mtime,
                hidden: String(child.getName()).charAt(0) === "."
            });
        }
        out.sort(function (a, b) {
            if (a.isDir != b.isDir) return a.isDir ? -1 : 1;
            var an = a.name.toLowerCase(), bn = b.name.toLowerCase();
            return an < bn ? -1 : (an > bn ? 1 : 0);
        });
        return out;
    }

    /** Total size of a directory tree, bounded so a huge tree cannot hang the UI. */
    function dirSize(dir, maxEntries) {
        var budget = maxEntries || 5000;
        var total = 0, seen = 0;
        var stack = [dir];
        while (stack.length > 0 && seen < budget) {
            var cur = stack.pop();
            var children;
            try { children = cur.listFiles(); } catch (e) { children = null; }
            if (children == null) continue;
            var n = java.lang.reflect.Array.getLength(children);
            for (var i = 0; i < n; i++) {
                var c = children[i];
                seen++;
                if (seen >= budget) break;
                try {
                    if (c.isDirectory()) stack.push(c); else total += c.length();
                } catch (e) { /* skip */ }
            }
        }
        return total;
    }

    /**
     * Read a file as UTF-8, or null. Bounded by [maxBytes] so a large binary
     * cannot be pulled into memory by a stray tap.
     *
     * Reads through a buffer loop rather than `InputStream.readAllBytes()`: that
     * convenience method is API 33+, and this app's minSdk is 26.
     */
    function readText(file, maxBytes) {
        var limit = maxBytes || 262144;   // 256 KB
        if (file == null || !file.isFile()) return null;
        try {
            if (file.length() > limit) return null;
            var input = new java.io.FileInputStream(file);
            var out = new java.io.ByteArrayOutputStream();
            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
            try {
                var n;
                while ((n = input.read(buf)) > 0) out.write(buf, 0, n);
            } finally {
                input.close();
            }
            return String(new java.lang.String(out.toByteArray(), "UTF-8"));
        } catch (e) {
            return null;
        }
    }

    /**
     * Whether [file] looks like text, by sniffing the first 512 bytes for a NUL.
     *
     * Same heuristic (and the same 512-byte window) the Hummer filemanager used,
     * so the two agree on what is openable.
     */
    function isTextFile(file) {
        if (file == null || !file.isFile()) return false;
        if (file.length() === 0) return true;
        try {
            var input = new java.io.FileInputStream(file);
            var bytes = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 512);
            var n = input.read(bytes);
            input.close();
            if (n <= 0) return true;
            for (var i = 0; i < n; i++) if (bytes[i] === 0) return false;
            return true;
        } catch (e) {
            return false;
        }
    }

    return {
        roots: roots,
        defaultRoot: defaultRoot,
        resolveInside: resolveInside,
        list: list,
        dirSize: dirSize,
        readText: readText,
        isTextFile: isTextFile,
        formatSize: formatSize,
        formatTime: formatTime
    };
})();
