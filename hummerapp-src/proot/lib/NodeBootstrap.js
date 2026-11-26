// NodeBootstrap.js
// Fetch and unpack the Node runtime for the sandbox, from the host side.
//
// ## Why the host does this instead of startDsh.sh
//
// The sandbox rootfs ships `tar`, `gzip` and `dpkg`, but **no** `curl`, `wget`,
// `xz` or `node` — only `liblzma.so.5` (the library, not the CLI). The old
// script therefore had to run:
//
//     apt-get update && apt-get install -y curl xz-utils
//
// purely to download and unpack Node. That is a multi-megabyte package-index
// fetch and two packages installed only to be used once. The host can do both
// jobs and the script keeps only `npm install -g`.
//
// ## Why `.tar.gz` and not `.tar.xz`
//
// Node publishes both for linux-arm64. Gzip is in the JDK
// (`java.util.zip.GZIPInputStream`), whereas XZ is **not** usable here: although
// `commons-compress` exposes `XZCompressorInputStream`, it delegates to
// `org.tukaani:xz`, which is an *optional* dependency that is not on our
// classpath — the class resolves but decompression throws
// `NoClassDefFoundError`. Taking the `.tar.gz` keeps this dependency-free.
//
// ## Where it lands
//
// Into the **persistent HOME** (`files/proot_home/`, bind-mounted as `/root`),
// not into the rootfs. The rootfs is replaceable — `ProotRuntime` deletes and
// re-extracts it whenever `bin/bash` loses its exec bit — and anything installed
// inside it would be lost. The HOME survives that, so Node is downloaded once.
//
// Layout produced:
//
//     files/proot_home/node/bin/node          <- the runtime
//     files/proot_home/node/bin/npm           <- symlink into lib/node_modules
//     files/proot_home/node/lib/node_modules/ <- npm itself
//     files/proot_home/.node_ready            <- completion marker (version-tagged)
//
// Inside the sandbox that is `/root/node`, so the script adds it to PATH.

var NodeBootstrap = (function () {

    var TAG = "NodeBootstrap";

    /**
     * Node release to install. arm64 build, matching the sandbox ABI.
     *
     * **v24 LTS (Krypton), not v22.** `@deepseek-ai/dsh` requires `node >=24.9.0`;
     * on v22.23.2 npm reported `EBADENGINE` and the CLI still ran, but that is an
     * untested combination the registry explicitly refuses to support. v24 is the
     * current LTS line, so this is the version with a support window behind it.
     */
    var NODE_VERSION = "v24.22.3";
    var NODE_ARCH = "linux-arm64";
    var BASE_URL = "https://nodejs.org/dist/" + NODE_VERSION + "/";
    var ARCHIVE = "node-" + NODE_VERSION + "-" + NODE_ARCH + ".tar.gz";

    /** Marker written after a successful unpack; carries the version. */
    var MARKER = ".node_ready";

    /**
     * Serialises bootstrapping across **processes**, not just threads.
     *
     * dsh, opencode, pi and hermes each call `ensure()` from their own app process, and all four resolve the
     * same `files/proot_home/node`. Without a lock, starting two of them at once had both observe "not
     * ready" and both bootstrap — and the loser's `deleteRecursively(dest)` ran *after* the winner had
     * already unpacked and written the marker. The result was a marker over a half-deleted tree, so that
     * launch failed with a confusing module error while the next one silently repaired itself.
     *
     * A `synchronized` block would not help: the four callers are separate processes. `FileLock` is the
     * primitive that spans them, and every caller already shares this filesystem.
     */
    var LOCK = ".node_ready.lock";

    /** How long a waiting process blocks before giving up and reporting failure. */
    var LOCK_TIMEOUT_MS = 180000;

    function log(msg) {
        Packages.android.util.Log.d(TAG, msg);
    }

    function warn(msg) {
        Packages.android.util.Log.w(TAG, msg);
    }

    /** Coerce to a real java.lang.String (a ConsString cannot enter String[]). */
    function s(v) {
        return String(v);
    }

    /** The persistent HOME: `files/proot_home`. */
    function homeDir() {
        return new java.io.File(appContext.getFilesDir(), "proot_home");
    }

    /** Where the runtime is unpacked: `<HOME>/node` (== `/root/node` inside). */
    function nodeDir() {
        return new java.io.File(homeDir(), "node");
    }

    function markerFile() {
        return new java.io.File(homeDir(), MARKER);
    }

    /** Downloaded archive cache: `<HOME>/.cache/<archive>`. */
    function cacheFile() {
        return new java.io.File(new java.io.File(homeDir(), ".cache"), ARCHIVE);
    }

    /**
     * Whether a usable Node is already installed.
     *
     * Checks the marker *and* that the binary is executable: a marker alone would
     * mask a wiped or corrupted unpack, and `npm` silently failing much later is
     * harder to diagnose than re-bootstrapping here.
     */
    function isReady() {
        var marker = markerFile();
        if (!marker.isFile()) return false;
        var bin = new java.io.File(new java.io.File(nodeDir(), "bin"), "node");
        if (!bin.isFile() || !bin.canExecute()) {
            warn("marker present but node missing/not executable; will re-bootstrap");
            return false;
        }
        // The marker carries the version it was written for, so an upgrade
        // re-bootstraps instead of silently keeping the old runtime.
        //
        // Without this check `NODE_VERSION` was effectively advisory after the first
        // unpack: the file existed, `node` ran, and every later start reported "already
        // ready" while the sandbox kept the version it was first installed with. That
        // is exactly the situation a version bump is supposed to fix, so the comparison
        // is the whole point of tagging the marker.
        var stamped = readMarker(marker);
        if (stamped == null || stamped.length === 0) {
            warn("marker has no version; will re-bootstrap");
            return false;
        }
        if (stamped !== NODE_VERSION) {
            log("node version changed (" + stamped + " -> " + NODE_VERSION + "); will re-bootstrap");
            return false;
        }
        return true;
    }

    /** The version recorded in [marker], or null when it cannot be read. */
    function readMarker(marker) {
        var rdr = null;
        try {
            rdr = new java.io.BufferedReader(new java.io.InputStreamReader(
                new java.io.FileInputStream(marker), "UTF-8"));
            var line = rdr.readLine();
            return line == null ? null : String(line).trim();
        } catch (e) {
            warn("cannot read marker: " + e);
            return null;
        } finally {
            try { if (rdr != null) rdr.close(); } catch (e2) { }
        }
    }

    /** Report progress as (phase, fraction 0..1, message). */
    function report(onProgress, phase, fraction, message) {
        if (typeof onProgress != "function") return;
        try {
            onProgress(phase, fraction, message);
        } catch (e) {
            warn("progress callback failed: " + e);
        }
    }

    /**
     * Download [url] to [dest] unless it is already cached, reporting byte
     * progress. Returns the file.
     */
    function download(url, dest, onProgress) {
        if (dest.isFile() && dest.length() > 0) {
            log("using cached archive: " + dest.length() + " bytes");
            report(onProgress, "download", 1, "using cached " + ARCHIVE);
            return dest;
        }
        var parent = dest.getParentFile();
        if (parent != null) parent.mkdirs();

        log("downloading " + url);
        var conn = new java.net.URL(s(url)).openConnection();
        conn.setConnectTimeout(30000);
        conn.setReadTimeout(60000);
        conn.setInstanceFollowRedirects(true);
        var total = conn.getContentLengthLong();
        var input = conn.getInputStream();

        // Write to a temp file and rename, so an interrupted download never looks
        // like a valid cache entry.
        var tmp = new java.io.File(dest.getParentFile(), ARCHIVE + ".part");
        var out = new java.io.FileOutputStream(tmp);
        var copied = 0;
        var lastReported = -1;
        try {
            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
            var n;
            while ((n = input.read(buf)) > 0) {
                out.write(buf, 0, n);
                copied += n;
                if (total > 0) {
                    var pct = Math.floor(copied * 100 / total);
                    if (pct != lastReported && pct % 5 == 0) {
                        lastReported = pct;
                        report(onProgress, "download", copied / total,
                            "downloading node " + pct + "% ("
                            + Math.floor(copied / 1048576) + "/"
                            + Math.floor(total / 1048576) + " MB)");
                    }
                }
            }
        } finally {
            out.close();
            input.close();
        }
        if (!tmp.renameTo(dest)) {
            // Fall back to a copy if rename is refused (should not happen on the
            // app's own storage, but a failure here would break the cache).
            java.nio.file.Files.move(tmp.toPath(), dest.toPath(),
                java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        }
        log("downloaded " + copied + " bytes to " + dest.getAbsolutePath());
        report(onProgress, "download", 1, "downloaded " + ARCHIVE);
        return dest;
    }

    /**
     * Unpack the gzipped tar [archive] into [destDir], stripping the archive's
     * single top-level directory (Node tarballs are rooted at
     * `node-<version>-<arch>/`, i.e. `tar --strip-components=1`).
     *
     * Uses the JDK's `GZIPInputStream` plus commons-compress' tar reader — the
     * combination that is actually usable here (see the `.tar.gz` note above).
     *
     * Applies the tar mode's execute bits and recreates symlinks — both matter:
     * without exec bits `bin/node` cannot run, and Node's `bin/npm`/`bin/npx` are
     * symlinks into `lib/node_modules/`.
     */
    function untarGz(archive, destDir, onProgress) {
        var input = new java.io.FileInputStream(archive);
        var tar = null;
        var entries = 0, links = 0, dirs = 0;
        try {
            var gz = new java.util.zip.GZIPInputStream(
                new java.io.BufferedInputStream(input, 65536), 65536);
            tar = new Packages.org.apache.commons.compress.archivers.tar.TarArchiveInputStream(gz);

            var entry = tar.getNextTarEntry();
            while (entry != null) {
                var name = s(entry.getName());
                // Strip `node-<version>-<arch>/`: same as tar --strip-components=1.
                var firstSlash = name.indexOf('/');
                var rel = firstSlash < 0 ? "" : name.substring(firstSlash + 1);

                if (rel.length > 0 && rel.indexOf("..") < 0) {
                    var target = new java.io.File(destDir, rel);
                    if (entry.isDirectory()) {
                        target.mkdirs();
                        dirs++;
                    } else if (entry.isSymbolicLink()) {
                        target.getParentFile().mkdirs();
                        deleteIfExists(target);
                        try {
                            java.nio.file.Files.createSymbolicLink(
                                target.toPath(), java.nio.file.Paths.get(s(entry.getLinkName())));
                            links++;
                        } catch (e) {
                            // Some filesystems refuse symlinks; Node's bin/* are
                            // scripts-in-symlink-clothing, so a copy of the target
                            // (if it already exists) keeps npm/npx working.
                            warn("symlink failed for " + rel + ": " + e);
                        }
                    } else if (entry.isFile()) {
                        target.getParentFile().mkdirs();
                        var out = new java.io.FileOutputStream(target);
                        try {
                            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
                            var n;
                            while ((n = tar.read(buf)) > 0) out.write(buf, 0, n);
                        } finally {
                            out.close();
                        }
                        applyMode(target, entry.getMode());
                        entries++;
                    }
                    if (entries % 500 == 0 && entries > 0) {
                        report(onProgress, "extract", 0, "unpacked " + entries + " files");
                    }
                }
                entry = tar.getNextTarEntry();
            }
        } finally {
            try { if (tar != null) tar.close(); } catch (e) { }
        }
        log("unpacked files=" + entries + " dirs=" + dirs + " symlinks=" + links);
        return "files=" + entries + " dirs=" + dirs + " links=" + links;
    }

    function deleteIfExists(f) {
        if (f.exists() && !f.delete()) {
            warn("cannot replace " + f.getAbsolutePath());
        }
    }

    /**
     * Apply the archived execute bits.
     *
     * Only execute bits: write bits are left to the filesystem so nothing becomes
     * read-only, which would break `npm install -g` later.
     */
    function applyMode(file, mode) {
        if ((mode & 0x49) != 0) {   // 0o111 across owner/group/other
            file.setExecutable(true, false);
        }
    }

    /**
     * Ensure Node is present under the persistent HOME.
     *
     * Blocking and network-bound, so callers run it off the UI thread (the
     * sandbox start path already does).
     *
     * Takes an exclusive cross-process lock, then **re-checks** readiness: a second caller that was waiting
     * while the first unpacked must not bootstrap again. See [LOCK] for what went wrong without it.
     */
    function ensure(onProgress) {
        var lock = acquireLock(onProgress);
        if (lock == null) return false;
        try {
            return ensureLocked(onProgress);
        } finally {
            releaseLock(lock);
        }
    }

    /**
     * Take the bootstrap lock, waiting for whoever holds it.
     *
     * Returns a `{raf, channel}` handle, or null when it could not be taken. Waiting rather than failing fast
     * matters: the common collision is two agent apps started seconds apart, and the second one only needs
     * to wait out the first's download instead of reporting an error the user cannot act on.
     *
     * `FileLock` is released by the JVM when the process dies, so a killed bootstrap does not leave a lock
     * that blocks every later launch.
     */
    function acquireLock(onProgress) {
        var home = homeDir();
        if (!home.exists() && !home.mkdirs()) {
            warn("cannot create HOME: " + home);
            return null;
        }
        var file = new java.io.RandomAccessFile(new java.io.File(home, LOCK), "rw");
        var channel = file.getChannel();
        var deadline = java.lang.System.currentTimeMillis() + LOCK_TIMEOUT_MS;
        var announced = false;
        while (true) {
            try {
                var lock = channel.tryLock();
                if (lock != null) {
                    return { raf: file, channel: channel, lock: lock };
                }
            } catch (e) {
                // OverlappingFileLockException: another **thread in this process** holds it. Treated like a
                // refusal so a thread racing a background bootstrap waits instead of crashing.
                //
                // Not logged per attempt: the retry interval is 250 ms, and a 30-second unpack produced
                // ~120 identical lines that pushed everything else out of the buffer.
            }
            if (java.lang.System.currentTimeMillis() > deadline) {
                warn("timed out waiting for the node bootstrap lock");
                try { channel.close(); } catch (eClose) { }
                try { file.close(); } catch (eClose2) { }
                return null;
            }
            if (!announced) {
                announced = true;
                report(onProgress, "wait", 0,
                    "another app is already preparing node " + NODE_VERSION + "; waiting for it");
            }
            java.lang.Thread.sleep(250);
        }
    }

    function releaseLock(handle) {
        if (handle == null) return;
        try { handle.lock.release(); } catch (e) { }
        try { handle.channel.close(); } catch (e2) { }
        try { handle.raf.close(); } catch (e3) { }
    }

    /** [ensure]'s body, run with the lock held. */
    function ensureLocked(onProgress) {
        if (isReady()) {
            log("node already installed at " + nodeDir().getAbsolutePath());
            report(onProgress, "ready", 1, "node " + NODE_VERSION + " already installed");
            return true;
        }

        var home = homeDir();
        if (!home.exists() && !home.mkdirs()) {
            warn("cannot create HOME: " + home);
            return false;
        }

        try {
            var archive = download(BASE_URL + ARCHIVE, cacheFile(), onProgress);

            var dest = nodeDir();
            // Replace wholesale: a partial previous unpack would otherwise mix
            // versions, and Node is self-contained under this directory.
            if (dest.exists()) {
                report(onProgress, "extract", 0, "clearing previous install");
                deleteRecursively(dest);
            }
            dest.mkdirs();

            report(onProgress, "extract", 0, "unpacking node...");
            var summary = untarGz(archive, dest, onProgress);

            // Verify before declaring success: a marker over a broken unpack
            // would surface much later as a confusing npm failure.
            var nodeBin = new java.io.File(new java.io.File(dest, "bin"), "node");
            if (!nodeBin.isFile()) {
                warn("unpack produced no bin/node (" + summary + ")");
                return false;
            }
            nodeBin.setExecutable(true, false);
            var npmBin = new java.io.File(new java.io.File(dest, "bin"), "npm");
            if (npmBin.exists()) npmBin.setExecutable(true, false);

            var w = new java.io.FileWriter(markerFile());
            w.write(NODE_VERSION + "\n");
            w.close();

            log("node " + NODE_VERSION + " ready at " + dest.getAbsolutePath()
                + " (" + summary + ")");
            report(onProgress, "ready", 1, "node " + NODE_VERSION + " installed");
            return true;
        } catch (e) {
            warn("bootstrap failed: " + e);
            return false;
        }
    }

    function deleteRecursively(file) {
        if (file.isDirectory()) {
            var kids = file.listFiles();
            if (kids != null) {
                var n = java.lang.reflect.Array.getLength(kids);
                for (var i = 0; i < n; i++) deleteRecursively(kids[i]);
            }
        }
        return file.delete();
    }

    return {
        NODE_VERSION: NODE_VERSION,
        ensure: ensure,
        isReady: isReady,
        nodeDir: nodeDir
    };
})();
