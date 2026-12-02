// ProotRuntime.js
// The proot sandbox runtime, in script. Replaces the host-side Kotlin
// `PRootLoader` + `PRootRuntime` so the launcher's `src/main` keeps only the
// Hummer loader and the Rhino scripted-component framework.
//
// Everything here is plain `Packages.*` calls into Android/JDK APIs; the only
// non-trivial part, gzipped-tar extraction of the rootfs, is delegated to
// TarHelper (loaded ahead of this file, same scope).
//
// Layout produced under the app's private storage:
//
//   files/proot/
//     proot              # static arm64 binary, exec bit set on every launch
//     rootfs/            # extracted Debian rootfs (bin/bash must be executable)
//     proot_tmp/         # PROOT_TMP_DIR
//     resolv.conf        # optional, bind-mounted to /etc/resolv.conf
//     bind-mounts.sh     # BIND=(...) array read when building the command
//     .staged            # idempotency marker
//   files/proot_home/    # persistent HOME, bind-mounted as /root
//
// Assets come from this Hummer app's own asset root
// (`hummerapp-src/proot/assets/proot`), i.e. from the extracted app directory at
// `files/polyapps/proot/assets/proot`. That keeps the sandbox self-contained:
// nothing proot-related lives in the launcher's own assets.

var ProotRuntime = (function () {

    var TAG = "ProotRuntime";

    var PROOT_DIR = "proot";
    var PROOT_HOME_DIR = "proot_home";
    var ROOTFS_DIR = "rootfs";
    var PROOT_TMP_DIR = "proot_tmp";
    var STAGED_MARKER = ".staged";
    var PROOT_BIN = "proot";
    var ROOTFS_ASSET = "rootfstargz";
    var BIND_MOUNTS = "bind-mounts.sh";

    /**
     * Diagnostic logging, at **info** rather than debug.
     *
     * `Log.d` is suppressed for this tag on the test device, so every diagnostic in
     * this file used to be silently dropped. That mattered: while debugging why a
     * reattached session appeared dead, the decision logs inside `attachInteractive`
     * never showed up, and the only visible line came from the tui app (which uses
     * `Log.i`). The result was a correct implementation that looked broken — the
     * opposite of the usual failure mode, and just as expensive to chase.
     *
     * The volume is low (a session start, an attach, a repaint), so info is not
     * noisy here. `warn`/`err` remain for actual problems.
     */
    function log(msg) {
        Packages.android.util.Log.i(TAG, msg);
    }

    function warn(msg) {
        Packages.android.util.Log.w(TAG, msg);
    }

    function err(msg) {
        Packages.android.util.Log.e(TAG, msg);
    }

    // ------------------------------------------------------------------ paths

    function getProotDir(ctx) {
        return new java.io.File(ctx.getFilesDir(), PROOT_DIR);
    }

    function getProotFile(ctx) {
        return new java.io.File(getProotDir(ctx), PROOT_BIN);
    }

    function getRootfsDir(ctx) {
        return new java.io.File(getProotDir(ctx), ROOTFS_DIR);
    }

    function getHomeDir(ctx) {
        return new java.io.File(ctx.getFilesDir(), PROOT_HOME_DIR);
    }

    function getProotTmpDir(ctx) {
        return new java.io.File(getProotDir(ctx), PROOT_TMP_DIR);
    }

    function getStagedMarker(ctx) {
        return new java.io.File(getProotDir(ctx), STAGED_MARKER);
    }

    /**
     * Where this app's sandbox assets land after `HummerAppLoader` extracts it.
     *
     * Zip entry paths are relative to the app directory with no wrapper (see the
     * CONTRACT note in app/build.gradle), and the sandbox assets are packaged
     * under `assets/proot/`, so:
     *
     *     files/polyapps/proot/assets/proot/proot          <- the binary
     *     files/polyapps/proot/assets/proot/rootfstargz    <- the rootfs
     *
     * (`ctx.getAssets()` would be the alternative, but the app's files are what
     * `PRootLoader`-era code and the staging marker already work against, and a
     * plain path keeps `File` operations simple.)
     */
    function getAssetRoot(ctx) {
        var appDir = new java.io.File(
            new java.io.File(ctx.getFilesDir(), "polyapps"), "proot");
        return new java.io.File(appDir, "assets/proot");
    }

    // -------------------------------------------------------------- utilities

    /** Coerce to a real java.lang.String (a JS-generated ConsString cannot be
     * stored into String[] — ProcessBuilder's argv — and throws). */
    function s(v) {
        return String(v);
    }

    /**
     * Length of a Java array from script.
     *
     * A Java array has no JS `length`: Rhino resolves `.length` to nothing useful
     * (a Java `String` exposes `length()` as a *method*), so `arr.length` silently
     * yields a function and every `i < arr.length` loop is skipped. Always go
     * through java.lang.reflect.Array.
     */
    function arrayLength(arr) {
        return arr == null ? 0 : java.lang.reflect.Array.getLength(arr);
    }

    /** Length of a Java String/CharSequence as a real number. */
    function strLength(s) {
        return s == null ? 0 : String(s).length;
    }

    function deleteRecursively(file) {
        if (file.isDirectory()) {
            var kids = file.listFiles();
            if (kids != null) {
                var n = arrayLength(kids);
                for (var i = 0; i < n; i++) deleteRecursively(kids[i]);
            }
        }
        return file.delete();
    }

    /** Copy [input] to [dest], closing both. */
    function copyToFile(input, dest) {
        var out = new java.io.FileOutputStream(dest);
        try {
            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
            var n;
            while ((n = input.read(buf)) > 0) out.write(buf, 0, n);
        } finally {
            out.close();
            input.close();
        }
    }

    /** Open an asset from this app's asset root, or null when absent. */
    function openAsset(name) {
        var f = new java.io.File(getAssetRoot(appContext), name);
        if (f.isFile()) {
            return new java.io.FileInputStream(f);
        }
        return null;
    }

    /**
     * Open the packaged app archive itself (`assets/polyapps/proot.zip`).
     *
     * It lives inside the APK, not under filesDir — `HummerAppLoader` extracts
     * entries *out* of it, so the archive is only reachable through
     * `AssetManager`. Reading it as a stream keeps the ~28 MB rootfs entry
     * inside the APK instead of duplicating it into app storage.
     */
    function openAppZip() {
        try {
            var assets = appContext.getAssets();
            return new java.util.zip.ZipInputStream(
                new java.io.BufferedInputStream(assets.open("polyapps/proot.zip"), 65536));
        } catch (e) {
            warn("cannot open packaged proot.zip: " + e);
            return null;
        }
    }

    /**
     * Open [entryName] from the packaged app zip, positioned at the entry's data.
     *
     * `ZipInputStream` hands back a stream that ends when the entry does, so a
     * caller can read it to EOF. (An earlier version passed a plain `File`
     * around instead, which is why a full copy of the entry had to exist on
     * disk. Streaming one entry is supported by `ZipInputStream` because
     * nothing else needs to be read while it is open.)
     *
     * Returns null when the archive is missing or has no such entry.
     */
    function openZipEntry(entryName) {
        var zis = openAppZip();
        if (zis == null) return null;
        try {
            var entry = zis.getNextEntry();
            while (entry != null) {
                if (s(entry.getName()) == entryName) {
                    return zis;   // caller reads this stream; close() closes the zip
                }
                zis.closeEntry();
                entry = zis.getNextEntry();
            }
        } catch (e) {
            warn("error scanning proot.zip for " + entryName + ": " + e);
        }
        try { zis.close(); } catch (e2) { }
        return null;
    }

    /**
     * Open an app asset, preferring the extracted copy and falling back to
     * streaming it straight out of the packaged zip.
     *
     * Use this for the small assets (the proot binary, bind-mounts.sh,
     * resolv.conf): they are a few MB at most and the extracted copy avoids
     * paying zip decompression on every launch.
     */
    function openAppAsset(name) {
        var direct = openAsset(name);
        if (direct != null) return direct;
        return openZipEntry("assets/proot/" + name);
    }

    /**
     * Open a **large** asset, preferring the packaged zip over the extracted
     * copy.
     *
     * `HummerAppLoader` extracts every zip entry to `files/polyapps/<app>/`,
     * so the ~28 MB rootfs tarball would otherwise sit on disk purely to be read
     * once and discarded (its contents become `files/proot/rootfs`). Reading it
     * straight out of the APK's zip entry skips that copy entirely.
     *
     * The extracted copy is still honoured as a fallback, so this keeps working
     * if the zip is unavailable.
     */
    function openLargeAppAsset(name) {
        var fromZip = openZipEntry("assets/proot/" + name);
        if (fromZip != null) return fromZip;
        return openAsset(name);
    }

    // --------------------------------------------------------------- staging

    /** Marker + intact proot + executable rootfs bash. */
    function isFullyStaged(ctx) {
        if (!getStagedMarker(ctx).isFile()) return false;
        var prootOk = getProotFile(ctx).isFile();
        var bash = new java.io.File(getRootfsDir(ctx), "bin/bash");
        var rootfsOk = bash.isFile() && bash.canExecute();
        if (!prootOk || !rootfsOk) {
            warn("marker present but outputs incomplete: proot=" + prootOk + " rootfsBash=" + rootfsOk);
        }
        return prootOk && rootfsOk;
    }

    /** proot binary present and rootfs non-empty (weaker than isFullyStaged). */
    function isStaged(ctx) {
        var prootOk = getProotFile(ctx).isFile();
        var rootfs = getRootfsDir(ctx);
        var listing = rootfs.isDirectory() ? rootfs.list() : null;
        var rootfsOk = arrayLength(listing) > 0;
        return prootOk && rootfsOk;
    }

    /**
     * Stage the sandbox, serialised across processes.
     *
     * Four apps call this from four processes and all four resolve the same `files/proot`. Without a lock the
     * **rootfs download** is the dangerous part: it writes a shared path (`files/proot/rootfstargz`), so two
     * concurrent downloads truncate and interleave into the same file. The digest is computed after the file
     * is closed, so an interleaved write can yield a file that is neither short nor mismatched — just wrong.
     * See [StagingLock].
     *
     * Idempotent and cheap when already staged, so the lock is only a cost on the first run or after a
     * version bump.
     */
    function ensureStaged(ctx, onLine) {
        var lock = StagingLock.acquire(getStagingLockFile(ctx), "the sandbox tree",
            function (message) { progress(onLine, message); });
        if (lock == null) return;
        try {
            ensureStagedLocked(ctx, onLine);
        } finally {
            StagingLock.release(lock);
        }
    }

    /** Where the staging lock lives. Alongside the marker, so it is unrelated to the extracted tree. */
    function getStagingLockFile(ctx) {
        return new java.io.File(getProotDir(ctx), ".staging.lock");
    }

    /** [ensureStaged]'s body, run with the lock held. Re-checks, so a waiter does not stage twice. */
    function ensureStagedLocked(ctx, onLine) {
        var prootDir = getProotDir(ctx);
        if (!prootDir.exists() && !prootDir.mkdirs()) {
            err("cannot create proot dir: " + prootDir);
            return;
        }
        if (isFullyStaged(ctx)) {
            log("already staged, skipping extraction");
            // The exec bit can be cleared between runs; re-assert it cheaply.
            extractProot(ctx, onLine);
            // `bind-mounts.sh` is a **configuration file, not an artifact of the
            // extraction**: it ships in this app's assets and is edited by whoever
            // maintains the mount list. Skipping it here meant an edit could never
            // reach a device that was already staged -- the sandbox kept using the
            // copy written on first run, silently and forever. It is a few hundred
            // bytes, so re-staging it on every start costs nothing and makes the
            // asset authoritative again.
            extractBindMounts(ctx);
            stageAgentCli(ctx);
            // Restores the wrappers and both guides on every start. The rootfs tracks Debian `latest`, so an
            // update can delete `/usr/local/bin`'s contents; see `ensureCliInstalled`.
            ensureCliInstalled(ctx);
            return;
        }
        extractProot(ctx, onLine);
        extractRootfs(ctx, onLine);
        extractResolvConf(ctx);
        ensureHome(ctx);
        extractBindMounts(ctx);
        stageAgentCli(ctx);
        ensureProotTmp(ctx);
        writeMarker(ctx);
        ensureCliInstalled(ctx);
    }

    function writeMarker(ctx) {
        try {
            var marker = getStagedMarker(ctx);
            var w = new java.io.FileWriter(marker);
            w.write("staged\n");
            w.close();
            log("wrote staging marker");
        } catch (e) {
            warn("failed to write staging marker: " + e);
        }
    }

    /**
     * The proot binary, fetched rather than packaged.
     *
     * ## Why downloaded
     *
     * Same reasoning as the rootfs below, applied to the smaller asset: the APK should not carry a copy of
     * something that has a canonical published location. This one *was* built by us, but the build is
     * reproducible from a public repository, and `ahmed-alnassif/proot` publishes exactly the artefact for
     * the commit we pin — measured: the downloaded binary hashes `e4f3cf30…`, byte-identical to the one
     * `rebuild-proot.sh` produced.
     *
     * ## The source, and why it is the dynamic build
     *
     * It needs `/system/bin/linker64`, `libc.so` and `libdl.so`. All are Android system libraries, and
     * `bind-mounts.sh` already binds `/system`. Measured working: `--version` reports `7266fb3e-dirty` with
     * `process_vm=yes seccomp_filter=yes`, and a real sandbox run gives `uid=0(root)`. 274 KB, against
     * 3.7 MB for the static build.
     *
     * The earlier note in this file's history claimed Android required a **static** binary. That was
     * inferred from our own build, never tested as a requirement; it is the dependency surface that
     * matters, not `PT_INTERP`. (Termux's package remains unusable — its own libc/libandroid-shmem —
     * and proot-me's official release remains unusable — glibc.)
     *
     * ## Digest
     *
     * Recorded and checked, and a mismatch **fails this step**. Unlike the rootfs, this is not a rolling
     * image: the release is tied to one upstream commit, so different bytes mean a different binary was
     * substituted, which is the one case where proceeding silently would be wrong. The zip is verified
     * rather than the extracted member, because that is what is signed and published.
     */
    var PROOT_URL =
        "https://github.com/ahmed-alnassif/proot/releases/download" +
        "/v26.08.25-7266fb3/proot-aarch64.zip";

    /** SHA-256 of `proot` inside the zip above; see [downloadProot] for what a mismatch means. */
    var PROOT_SHA256 = "e4f3cf307474fdd64d4609f72f2eca379924edbf7dfd1592b33f78296cfaad0b";

    function extractProot(ctx, onLine) {
        var dest = getProotFile(ctx);
        if (dest.isFile()) {
            // Re-assert executability every launch: files/ can be remounted, and a
            // missing exec bit surfaces later as EACCES on forkAndExec.
            var ok = dest.setExecutable(true, false);
            log("proot already staged (" + dest.length() + " bytes); setExecutable=" + ok
                + " canExecute=" + dest.canExecute());
            return;
        }
        try {
            // A local copy still wins, so an offline build behaves as before: the APK simply does not
            // carry one, but a developer can drop it into the asset root.
            var src = openAppAsset(PROOT_BIN);
            if (src != null) {
                log("using a local " + PROOT_BIN + " instead of downloading");
                copyToFile(src, dest);
            } else if (!downloadProot(ctx, dest, onLine)) {
                return;
            }
            dest.setExecutable(true, false);
            log("staged proot (" + dest.length() + " bytes); canExecute=" + dest.canExecute());
        } catch (e) {
            err("failed to stage proot: " + e);
            dest.delete();
        }
    }

    /**
     * Download the release zip, take `proot` out of it, and write it to `dest`.
     *
     * Returns false on any failure, having logged why and left no partial file. The zip is small (114 KB)
     * so it is fetched whole into memory — a temp file plus extraction would be more moving parts than the
     * payload justifies.
     */
    function downloadProot(ctx, dest, onLine) {
        progress(onLine, "downloading the proot binary (114 KB, once)");
        var connection = null;
        try {
            connection = new java.net.URL(PROOT_URL).openConnection();
            connection.setConnectTimeout(30000);
            connection.setReadTimeout(60000);
            connection.setInstanceFollowRedirects(true);
            connection.setRequestProperty("User-Agent", "polyquine-proot-app");
            var code = Number(connection.getResponseCode());
            if (code !== 200) {
                err("proot download failed: HTTP " + code + " from " + PROOT_URL);
                return false;
            }
            // **With a percentage, like the rootfs.** 114 KB is quick on a good network and slow on a bad one, and
            // "about to download" followed by silence is exactly the state a user reads as "nothing is happening".
            // The rootfs has reported whole percents for a while; there is no reason this one should be the
            // exception, and it is the *first* download, so it is the first impression.
            var bytes = downloadWithProgress(connection, onLine, "proot");
            // Walk the zip for the `proot` member. `loader`/`loader-m32` are also in there and are not
            // needed: proot's own loader is for foreign-architecture binaries, which this sandbox does not
            // run.
            var zis = new java.util.zip.ZipInputStream(new java.io.ByteArrayInputStream(bytes));
            var found = null;
            try {
                var entry = zis.getNextEntry();
                while (entry != null) {
                    if (String(entry.getName()) === PROOT_BIN) {
                        found = readAllBytes(zis);
                        break;
                    }
                    entry = zis.getNextEntry();
                }
            } finally {
                try { zis.close(); } catch (eClose) { }
            }
            if (found == null) {
                err("proot download failed: no '" + PROOT_BIN + "' entry in the zip");
                return false;
            }
            var actual = sha256Hex(found);
            log("proot sha256: " + actual);
            if (actual !== PROOT_SHA256) {
                // Deliberately fatal, unlike the rootfs: this release is pinned to one upstream commit, so
                // different bytes are a substituted binary rather than a routine update.
                err("proot digest mismatch: expected " + PROOT_SHA256 + ", got " + actual
                    + ". Refusing to run an unexpected binary. Set PROOT_SHA256 if upstream re-cut the tag.");
                return false;
            }
            var out = new java.io.FileOutputStream(dest);
            try {
                out.write(found, 0, found.length);
            } finally {
                out.close();
            }
            return true;
        } catch (e) {
            err("proot download failed: " + e);
            dest.delete();
            return false;
        } finally {
            if (connection != null) {
                try { connection.disconnect(); } catch (eDisc) { }
            }
        }
    }

    /**
     * The Debian rootfs, fetched rather than packaged.
     *
     * ## Why it is downloaded now
     *
     * It used to ship inside the APK as `rootfstargz` (26.8 MB of a 48.4 MB APK). Nothing about it was
     * customised — the build copied the Docker Hub `debian:bookworm-slim` arm64 layer verbatim and renamed
     * it — so packaging it bought nothing except a permanently stale copy and a 55% larger download.
     *
     * ## The source
     *
     * `debuerreotype/docker-debian-artifacts` is the repository the official Debian Docker images are built
     * from, so this is the same artefact the previous `cp` copied. Measured: 26.84 MB, 7.3 MB/s, refreshed
     * 2026-11-23.
     *
     * ## Following `latest`, digest as a warning
     *
     * `latest` tracks Debian's own updates, which matters for `apt` inside the sandbox. A pinned digest
     * would freeze the image for the life of the APK. So the digest is **reported, not enforced**: a
     * mismatch means Debian published a new image, which is expected, and the log says so rather than
     * failing the install.
     *
     * The previous asset's digest was `75782e20…`; a mismatch is the normal case now, not an error.
     */
    var ROOTFS_URL =
        "https://raw.githubusercontent.com/debuerreotype/docker-debian-artifacts" +
        "/dist-arm64v8/bookworm/slim/oci/blobs/rootfs.tar.gz";

    /** Digest of the last rootfs this code shipped, so a mismatch can be explained rather than alarming. */
    var ROOTFS_PREVIOUS_SHA256 = "75782e20ea1f4a9d9259bc20a5ecbbea8d5943bf5370bf0f5727900728f1cc9a";

    function extractRootfs(ctx, onLine) {
        var dest = getRootfsDir(ctx);
        if (dest.isDirectory()) {
            var listing = dest.list();
            if (arrayLength(listing) > 0) {
                var bash = new java.io.File(dest, "bin/bash");
                if (bash.isFile() && bash.canExecute()) {
                    log("rootfs already extracted and executable");
                    return;
                }
                // A previous extraction lost the exec bit (older builds); redo it.
                warn("rootfs bash missing/not executable; deleting and re-extracting");
                deleteRecursively(dest);
            }
        }
        if (!dest.exists() && !dest.mkdirs()) {
            err("cannot create rootfs dir: " + dest);
            return;
        }
        var start = java.lang.System.currentTimeMillis();
        try {
            var src = openRootfsStream(ctx, onLine);
            if (src == null) return;
            var summary = TarHelper.extract(src, dest);
            log("extracted rootfs in " + (java.lang.System.currentTimeMillis() - start)
                + " ms (" + summary + ")");
        } catch (e) {
            err("failed to extract rootfs; clearing " + dest + ": " + e);
            deleteRecursively(dest);
        }
    }

    /**
     * Open the rootfs as a stream, downloading it.
     *
     * A caller-supplied stream is preferred when one exists: an operator who wants to avoid the network can
     * drop `rootfstargz` into the app's asset directory and it will be used instead. That is the only
     * reason the asset path is still consulted — it is no longer packaged.
     *
     * `onLine` receives progress. The panel is the only place a 26 MB download is visible, and without it a
     * slow connection is indistinguishable from a hang.
     */
    function openRootfsStream(ctx, onLine) {
        var asset = openLargeAppAsset(ROOTFS_ASSET);
        if (asset != null) {
            log("using a local " + ROOTFS_ASSET + " instead of downloading");
            return asset;
        }
        return downloadRootfs(ctx, onLine);
    }

    /**
     * Download `ROOTFS_URL` and hand back a stream positioned at its gzip header.
     *
     * Fetched to a file first rather than piped straight into the extractor: the reply has to be measured
     * for the digest, and a range-less stream cannot be retried once the tar reader has consumed part of a
     * truncated body. `files/proot/` is the destination because it is wiped with the rest of the staging
     * output.
     */
    function downloadRootfs(ctx, onLine) {
        var target = new java.io.File(getProotDir(ctx), ROOTFS_ASSET);
        progress(onLine, "downloading the Debian rootfs (about 27 MB, once)");
        var connection = null;
        try {
            connection = new java.net.URL(ROOTFS_URL).openConnection();
            connection.setConnectTimeout(30000);
            // Generous: 27 MB on a slow mobile link takes minutes, and a read timeout that fires mid-body
            // would abort a download that was making progress.
            connection.setReadTimeout(120000);
            connection.setInstanceFollowRedirects(true);
            connection.setRequestProperty("User-Agent", "polyquine-proot-app");
            var code = Number(connection.getResponseCode());
            if (code !== 200) {
                err("rootfs download failed: HTTP " + code + " from " + ROOTFS_URL);
                return null;
            }
            var total = Number(connection.getContentLength());
            var input = connection.getInputStream();
            var out = new java.io.FileOutputStream(target);
            var buffer = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
            var read = 0;
            var lastShown = -1;
            try {
                while (true) {
                    var n = input.read(buffer);
                    if (n <= 0) break;
                    out.write(buffer, 0, n);
                    read += n;
                    if (total > 0) {
                        // Whole percent only: the panel is redrawn per line, and one line per kilobyte
                        // would spend more time in the UI than in the download.
                        var percent = Math.floor(read * 100 / total);
                        if (percent !== lastShown) {
                            lastShown = percent;
                            progress(onLine, "downloading rootfs: " + percent + "% ("
                                + Math.floor(read / 1048576) + "/" + Math.floor(total / 1048576) + " MB)");
                        }
                    } else if (Math.floor(read / 1048576) !== lastShown) {
                        lastShown = Math.floor(read / 1048576);
                        progress(onLine, "downloading rootfs: " + lastShown + " MB");
                    }
                }
            } finally {
                try { out.close(); } catch (eClose) { }
                try { input.close(); } catch (eClose2) { }
            }
            if (total > 0 && read !== total) {
                err("rootfs download truncated: " + read + " of " + total + " bytes");
                target.delete();
                return null;
            }
            progress(onLine, "downloaded " + Math.floor(read / 1048576) + " MB; extracting (this takes a while)");
            reportRootfsDigest(target);
            return new java.io.FileInputStream(target);
        } catch (e) {
            err("rootfs download failed: " + e);
            target.delete();
            return null;
        } finally {
            if (connection != null) {
                try { connection.disconnect(); } catch (eDisc) { }
            }
        }
    }

    /**
     * Report the digest, and say so plainly when it is not the one this code used to ship.
     *
     * Not a failure: `latest` moves when Debian publishes, which is the point of following it. Logged because
     * the opposite — silently accepting a different image — would leave someone debugging a mystery months
     * later.
     */
    function reportRootfsDigest(file) {
        try {
            var md = java.security.MessageDigest.getInstance("SHA-256");
            var input = new java.io.FileInputStream(file);
            var buffer = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
            try {
                while (true) {
                    var n = input.read(buffer);
                    if (n <= 0) break;
                    md.update(buffer, 0, n);
                }
            } finally {
                try { input.close(); } catch (eClose) { }
            }
            var bytes = md.digest();
            var hex = "";
            for (var i = 0; i < bytes.length; i++) {
                var v = bytes[i] & 0xff;
                hex += (v < 16 ? "0" : "") + v.toString(16);
            }
            log("rootfs sha256: " + hex);
            if (hex !== ROOTFS_PREVIOUS_SHA256) {
                warn("rootfs digest differs from the previously packaged image (" + ROOTFS_PREVIOUS_SHA256
                    + "). Expected when following Debian's latest; recorded so a surprise has a cause.");
            }
        } catch (e) {
            warn("could not compute the rootfs digest: " + e);
        }
    }

    /** Read a stream to the end. Used for payloads small enough to hold in memory (the proot zip). */
    function readAllBytes(input) {
        var out = new java.io.ByteArrayOutputStream();
        var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
        try {
            var n;
            while ((n = input.read(buf)) > 0) out.write(buf, 0, n);
            return out.toByteArray();
        } finally {
            try { input.close(); } catch (eClose) { }
        }
    }

    /** Lower-case hex SHA-256 of a byte array. */
    function sha256Hex(bytes) {
        var md = java.security.MessageDigest.getInstance("SHA-256");
        var digest = md.digest(bytes);
        var hex = "";
        for (var i = 0; i < digest.length; i++) {
            var v = digest[i] & 0xff;
            hex += (v < 16 ? "0" : "") + v.toString(16);
        }
        return hex;
    }

    /** Send one line to the caller's progress sink, if there is one. */
    function progress(onLine, text) {
        log(text);
        if (typeof onLine === "function") {
            try { onLine(text, false); } catch (e) { }
        }
    }

    /**
     * Download [connection]'s body into memory, reporting whole percents as it goes.
     *
     * Extracted from the rootfs path so the proot binary can report progress the same way. Measured why it
     * matters: on the first run the proot download is the very first thing a user sees, and it used to emit one
     * line — "downloading the proot binary (about 114 KB, once)" — and then nothing until the rootfs started.
     * On a slow link that silence is several seconds of "did I press the button?".
     *
     * Whole percents only: the panel redraws per line, and one line per kilobyte would spend more time in the UI
     * than in the download.
     */
    function downloadWithProgress(connection, onLine, label) {
        var total = Number(connection.getContentLength());
        var input = connection.getInputStream();
        var chunks = [];
        var buffer = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
        var read = 0;
        var lastShown = -1;
        try {
            while (true) {
                var n = input.read(buffer);
                if (n <= 0) break;
                // Copy what was read: the buffer is reused, so keeping a reference would keep the last chunk only.
                var chunk = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, n);
                java.lang.System.arraycopy(buffer, 0, chunk, 0, n);
                chunks.push(chunk);
                read += n;
                if (total > 0) {
                    var percent = Math.floor(read * 100 / total);
                    if (percent !== lastShown) {
                        lastShown = percent;
                        progress(onLine, "downloading " + label + ": " + percent + "% ("
                            + (read < 1048576
                                ? (Math.floor(read / 1024) + "/" + Math.floor(total / 1024) + " KB")
                                : (Math.floor(read / 1048576) + "/" + Math.floor(total / 1048576) + " MB")) + ")");
                    }
                } else if (Math.floor(read / 1024) !== lastShown) {
                    lastShown = Math.floor(read / 1024);
                    progress(onLine, "downloading " + label + ": " + lastShown + " KB");
                }
            }
        } finally {
            try { input.close(); } catch (eClose) { }
        }
        if (total > 0 && read !== total) {
            throw "download truncated: " + read + " of " + total + " bytes";
        }
        var joined = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, read);
        var at = 0;
        for (var i = 0; i < chunks.length; i++) {
            java.lang.System.arraycopy(chunks[i], 0, joined, at, chunks[i].length);
            at += chunks[i].length;
        }
        progress(onLine, "downloaded " + label + " (" + Math.floor(read / 1024) + " KB)");
        return joined;
    }

    function extractResolvConf(ctx) {
        var dest = new java.io.File(getProotDir(ctx), "resolv.conf");
        if (dest.isFile()) return;
        try {
            var src = openAppAsset("resolv.conf");
            if (src == null) return;   // optional
            copyToFile(src, dest);
            log("staged resolv.conf");
        } catch (e) {
            warn("failed to stage resolv.conf: " + e);
        }
    }

    function extractBindMounts(ctx) {
        var dest = new java.io.File(getProotDir(ctx), BIND_MOUNTS);
        try {
            var src = openAppAsset(BIND_MOUNTS);
            if (src == null) {
                warn("no bind-mounts.sh in assets; will use defaults");
                return;
            }
            copyToFile(src, dest);
            dest.setExecutable(true, false);
            log("staged bind-mounts.sh");
        } catch (e) {
            warn("failed to stage bind-mounts.sh: " + e);
        }
    }

    /**
     * Put the CLI installer and its guide into the sandbox HOME, on every start.
     *
     * ## Why the sandbox does this rather than an app
     *
     * The CLIs are all reachable as `/root/polyapps/<app>/assets/<cli>`, a path nobody would guess, and
     * measured on device the guest `$PATH` contains only Android paths — so an agent inside the sandbox
     * had no way to discover that `apkmodifier`, `screenops`, `virtdisp` or `webviews` existed at all.
     * They were working and invisible.
     *
     * ## Why every start, like `bind-mounts.sh`
     *
     * These are **configuration and documentation**, not artifacts of an extraction. Writing them only on
     * first run means an edit can never reach a device that was already staged — the same trap
     * `extractBindMounts` documents. Both files are a few KB, so re-staging costs nothing and keeps the
     * asset authoritative.
     *
     * The installer is not run automatically: it writes to `/usr/local/bin`, and doing that behind the
     * user's back on every launch would be a surprise. It reports what it did and is one command to run.
     */
    function stageAgentCli(ctx) {
        var home = getHomeDir(ctx);
        try {
            var installer = openAppAsset("polyquine-clis");
            if (installer == null) {
                warn("no polyquine-clis in assets; the CLIs will not be discoverable");
            } else {
                var dest = new java.io.File(home, "polyquine-clis");
                copyToFile(installer, dest);
                dest.setExecutable(true, false);
                log("staged polyquine-clis");
            }
        } catch (e) {
            warn("failed to stage polyquine-clis: " + e);
        }
        // Both guides and the wrappers are installed by `polyquine-clis` itself, which `ensureCliInstalled` runs
        // below. Staging the markdown from here would put it in `/root` whether or not the CLIs were linked, and
        // split "the CLI story" across two apps.
    }

    /**
     * Run `polyquine-clis` so the CLIs are on `PATH` and both guides are in `/root`, on every sandbox start.
     *
     * ## Why this is automatic now
     *
     * It used to be "one command the agent has to discover and run", on the reasoning that writing to
     * `/usr/local/bin` behind the user's back would be a surprise. Three measurements overturned that:
     *
     *   1. **`/usr/local/bin` lives inside the rootfs**, which tracks Debian `latest`. A rootfs update deletes
     *      every wrapper, and the script — running only on request — would not restore them. The agent would
     *      find 7 working CLIs silently gone, with nothing in the log to explain it.
     *   2. **The "surprise" objection does not apply.** That path is `files/proot/rootfs/usr/local/bin`: private
     *      to this app, invisible to the rest of the device, and not on the host's `PATH` at all.
     *   3. **The guides did not exist until someone ran it.** An agent that never ran it had neither the tools
     *      nor the document saying they existed — a failure with no symptom.
     *
     * Everything the script writes is derived from an asset and overwritten in full, so it is idempotent: the
     * cost is a few hundred bytes of writes per start. `--quiet` suppresses the inventory so this does not print
     * 10 lines into every app's log.
     *
     * ## Why it uses `buildProcessBuilder` rather than `runOnce`
     *
     * `runOnce` calls `ensureStaged` first, and this runs *inside* `ensureStaged` — calling it would recurse.
     * The low-level builder is the same one `runOnce` uses, so the argv prefix, environment and tmp dir are
     * identical; only the staging call is skipped, because the caller has just done it.
     *
     * Failures are reported and swallowed: a broken wrapper must not stop the sandbox from starting, since the
     * agent can still reach the CLIs at their `/root/polyapps/<app>/assets/<cli>` paths.
     */
    function ensureCliInstalled(ctx) {
        if (!isStaged(ctx)) return;
        var home = getHomeDir(ctx);
        var installer = new java.io.File(home, "polyquine-clis");
        if (!installer.isFile()) {
            warn("ensureCliInstalled: no /root/polyquine-clis staged; skipping");
            return;
        }
        try {
            var argv = buildArgvPrefix(ctx, getRunOnceTmpDir(ctx, "cli-install"), false, null);
            argv.add(s("/bin/sh"));
            argv.add(s("/root/polyquine-clis"));
            argv.add(s("--quiet"));
            var marker = "once-cli-install";
            var proc = buildProcessBuilder(ctx, argv, marker).start();
            // stderr on its own thread, for the reason `runOnce` documents: a full stderr pipe blocks proot.
            var errThread = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
                run: function () { drain(proc.getErrorStream(), true, function () { }); }
            }));
            errThread.setDaemon(true);
            errThread.start();
            // stdout carries only the inventory, which `--quiet` already suppressed; drained to avoid a full
            // pipe, not to be read.
            drain(proc.getInputStream(), false, function () { });
            var code = Number(proc.waitFor());
            reapSession(marker);
            if (code === 0) {
                log("ensureCliInstalled: CLIs and guides are in place");
            } else {
                warn("ensureCliInstalled: polyquine-clis exited " + code +
                    "; CLIs stay reachable at /root/polyapps/<app>/assets/<cli>");
            }
        } catch (e) {
            warn("ensureCliInstalled failed: " + e);
        }
    }

    function ensureHome(ctx) {
        var home = getHomeDir(ctx);
        if (!home.exists() && !home.mkdirs()) {
            err("cannot create home dir: " + home);
        }
    }

    function ensureProotTmp(ctx) {
        var tmp = getProotTmpDir(ctx);
        if (!tmp.exists() && !tmp.mkdirs()) {
            err("cannot create proot_tmp dir: " + tmp);
        }
    }

    // ------------------------------------------------------------ argv build

    /**
     * The unpacked per-app directories (`files/polyapps`).
     *
     * Same level as `proot_home`: `HummerAppLoader` unpacks every app archive there, so an
     * agent inside the sandbox can read and rewrite its own apps when this is bound in.
     *
     * The name is duplicated from `HummerAppLoader.APPS_DIR` because this is a script, and it
     * must match: the directory is where every app actually lands.
     */
    function getPolyAppsDir(ctx) {
        return new java.io.File(ctx.getFilesDir(), "polyapps");
    }

    /**
     * Parse one bind entry from bind-mounts.sh: strip quotes, expand the
     * placeholders, and append `-b <target>`.
     *
     * A **missing source is fatal** if passed through: proot refuses the whole command when a
     * `-b` source does not exist, which would turn "this device has no such directory" into
     * "the sandbox will not start". So the source is checked first and the entry skipped with a
     * log line. This matters most for `{{APPS}}`, which is absent until the first app has been
     * unpacked, but it applies to every entry that names a real host path.
     */
    function processBindEntry(ctx, raw, command) {
        var target = s(raw).trim();
        target = target.replace(/^"/, "");
        target = target.replace(/"\s*\)?\s*$/, "");
        target = target.replace(/\)\s*$/, "");
        target = target.trim();
        if (target.length == 0) return;

        target = target.replace(/\{\{HOME\}\}/g, getHomeDir(ctx).getAbsolutePath());
        target = target.replace(/\{\{APPS\}\}/g, getPolyAppsDir(ctx).getAbsolutePath());
        var resolv = new java.io.File(getProotDir(ctx), "resolv.conf");
        if (resolv.isFile()) {
            target = target.replace(/\{\{RESOLV\}\}/g, resolv.getAbsolutePath());
        }
        if (target.indexOf("{{") == 0 && target.lastIndexOf("}}") == target.length - 2) {
            warn("skipping unresolved BIND entry: " + target);
            return;
        }

        // Only the *source* side is verified (`/src:target` or a bare path, which is both).
        var src = target.indexOf(":") > 0 ? target.substring(0, target.indexOf(":")) : target;
        if (src.charAt(0) == "/" && !new java.io.File(src).exists()) {
            log("bind skipped (absent on host): " + src);
            return;
        }

        command.add(s("-b"));
        command.add(s(target));
    }

    /**
     * Paths that make Android's own commands usable inside the guest.
     *
     * `/system` and `/apex` are already in `bind-mounts.sh`, so those two are not
     * the reason this list exists. The ones that matter are the rest: Android's
     * tooling reads package state from `/data`, and several commands resolve
     * vendor libraries through `/vendor`, `/odm`, `/product` and `/system_ext`.
     * Without them present, `pm`/`cmd`/`dumpsys` fail in ways that look like
     * permission problems rather than missing mounts.
     *
     * Bound **read-write** because that is what proot does by default and
     * narrowing it is not possible per-mount here; the guest runs as root inside
     * the sandbox in any case, so this does not grant anything the sandbox did
     * not already have.
     */
    var ANDROID_BIND_PATHS = [
        "/system",
        "/apex",
        "/vendor",
        "/odm",
        "/product",
        "/system_ext",
        "/data"
    ];

    /**
     * The PATH the guest's shell gets when Android commands are enabled.
     *
     * `/system/bin` is what makes bare `getprop`/`pm`/`am`/`toybox` resolve. It is
     * kept **after** the POSIX directories so a rootfs `ls` still wins over the
     * Android one — the guest is a Debian userland first, and silently swapping
     * its core utilities would be a surprising default.
     *
     * The wrappers live in `/usr/local/bin`, which this PATH already lists first,
     * so they take precedence over `/system/bin` without an extra entry.
     *
     * `/root/node/bin` is first because that is where the Node runtime and every
     * globally installed CLI land (the persistent HOME, bind-mounted as `/root`).
     * It has to be on PATH rather than only prepended by a start script: npm's
     * launchers are `#!/usr/bin/env node` scripts, so a CLI run by absolute path
     * still needs `node` resolvable, and a user typing `pi` at a prompt needs the
     * directory to be searched at all. The dsh script already did this export by
     * hand; putting it in the base PATH means every session gets it, and a
     * missing directory is simply skipped.
     */
    var GUEST_PATH_NODE = "/root/node/bin";
    var GUEST_PATH_POSIX = GUEST_PATH_NODE
        + ":/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
    var GUEST_PATH_ANDROID = GUEST_PATH_POSIX + ":/system/bin:/system/xbin";

    /** Host-side PATH for the proot process itself. */
    var HOST_PATH = GUEST_PATH_ANDROID + ":/system/bin";

    /**
     * Where the Android command wrappers live, in the guest's namespace.
     *
     * Deliberately `/usr/local/bin`, not a private directory prepended to PATH.
     * Measured reason: `am` and `pm` are **shell scripts that call `cmd`**, so a
     * wrapper only takes effect while its directory is on PATH — and PATH is easy
     * to lose:
     *
     *     pm path android                     -> works (PATH has the wrappers)
     *     sh -c 'PATH=/system/bin; pm ...'    -> FAILS (PATH replaced)
     *     env -i /system/bin/pm ...           -> FAILS (PATH cleared)
     *     bash -lc 'pm ...'                   -> command not found
     *
     * `/usr/local/bin` is on the rootfs default PATH, on our own
     * `GUEST_PATH_POSIX`, and on Debian's login profile, so putting the wrappers
     * there removes the dependency on the caller preserving anything. It is also
     * the conventional location for locally installed commands, which is what
     * these are.
     */
    var ANDROID_WRAPPER_GUEST_DIR = "/usr/local/bin";

    /**
     * Host directory holding the `ld.config.txt` copy that gets bound as
     * `/linkerconfig`. See [ensureLinkerConfigDir] for why a copy is needed.
     */
    var LINKER_DIR = "linkerconfig";

    /**
     * Shell that makes `am`/`pm`/`cmd`/`dumpsys` work from a PTY session.
     *
     * **Why this is needed.** Those commands fail when their stdin is the
     * session's PTY, which is always the case in the TUI:
     *
     *     am help                      -> cmd: Failure calling service activity:
     *                                     Failed transaction (2147483646)
     *     am help < /dev/null          -> prints the full 400-line help
     *     am help < /dev/tty           -> also works
     *     am help <&-   (stdin closed) -> also works
     *     cat /dev/null | am help      -> also works
     *
     * Measured 3/3 reproducible, in the real session, as the app's own uid. Note
     * `/dev/tty` works while `/dev/pts/N` does not, so this is not simply "a tty
     * is bad" — it is specifically the inherited pty slave.
     *
     * It is **not** a permission problem: the same commands work outside the
     * sandbox as the same uid, and once stdin is redirected they reach the
     * services and return real answers (e.g. `pm list packages` then reports
     * "Shell does not have permission to access user 666" — a genuine permission
     * answer from a service that was successfully contacted).
     *
     * **Why a wrapper file rather than shell functions.** The redirect has to
     * happen per invocation; applying it to the session's stdin would break every
     * interactive program. Functions would only cover shells that support them
     * (`script -c` runs dash, and `export -f` is a bash extension), and — the
     * decisive part — they cannot intercept `pm` exec'ing `cmd`, because that is a
     * direct execve rather than a shell lookup. Only a file on PATH works.
     *
     * The wrapper dispatches on `$0` so one script serves all names, using the
     * POSIX parameter expansion for the basename rather than depending on the
     * `basename` binary.
     */
    function androidWrapperSnippet(wrapperGuestDir) {
        var script = androidWrapperScript();
        return " mkdir -p " + wrapperGuestDir + ";"
            // Remove any previous managed links first: a link left over from a
            // local build or a partial run would otherwise survive alongside the
            // new one and shadow it with stale content.
            + androidWrapperCleanupSnippet(wrapperGuestDir)
            + " printf '" + script + "' > " + wrapperGuestDir + "/hm-wrapper;"
            + " chmod 755 " + wrapperGuestDir + "/hm-wrapper;"
            // Only commands that talk to a system service are shadowed. getprop,
            // toybox, id and the rest are left alone -- they work already, and
            // wrapping them would only add a process.
            + " for __c in am pm cmd dumpsys; do"
            + " ln -sf hm-wrapper " + wrapperGuestDir + "/$__c; done;";
    }

    /**
     * The wrapper's source, with `\n` escapes for `printf`.
     *
     * Three jobs, each fixing a measured failure:
     *
     * 1. **stdin from /dev/null.** Without it these commands fail from a PTY
     *    session with "Failed transaction (2147483646)".
     *
     * 2. **stdout/stderr to a regular file, then relayed.** This is the one that
     *    actually fixes `pm list packages` as typed at a prompt, and it took a
     *    while to find because redirecting stdin *alone* looks like it should be
     *    enough. Measured, from the real session, with the shim on PATH:
     *
     *        pm list packages                  -> exit=2  "Failed transaction"
     *        pm list packages > file 2>&1      -> exit=0  1 line of output
     *        pm list packages > /dev/null      -> exit=0  (the message hidden!)
     *        pm list packages < /dev/null > file -> exit=0
     *
     *    So **stdout is the discriminator**, not stdin: `am`/`pm` are shell scripts
     *    that exec `cmd`, and `cmd` hands its stdout to the system service over
     *    binder so the service can write to it directly. A PTY or a pipe makes
     *    that transaction fail; a regular file succeeds. Confirmed by trying
     *    variants side by side with stdout left on the terminal:
     *
     *        shim redirecting stdin only              -> exit=2
     *        shim redirecting stdout to a file, relay -> exit=0
     *
     *    Note the third line above: `> /dev/null` **hides** the error while still
     *    exiting 0, which is why several of my earlier probes appeared to pass.
     *
     * 3. **`--user 0` for `pm`.** This device reports the current user as **666**
     *    (vivo XSpace — one of three users: 0 机主, 666 XSpace, 999 应用分身), and
     *    with no `--user`, `pm list packages` tries every user and fails with
     *    "Error: Shell does not have permission to access user 666". Scoping to the
     *    user this app belongs to removes it.
     *
     *    `--user` is a **per-subcommand** option, so it must be appended —
     *    `pm --user 0 list packages` is rejected with "Unknown command: --user".
     *    The check runs first so a caller who names a user keeps it.
     *
     * `exec` is gone deliberately: the relay has to run after the command
     * finishes, so the shell cannot replace itself. The cost is that output is
     * buffered until exit rather than streamed, which is fine for these
     * print-and-exit commands and unavoidable given the fd constraint.
     */
    function androidWrapperScript() {
        return "#!/bin/sh\\n"
            + "__hm_c=${0##*/}\\n"
            + "if [ \"$__hm_c\" = pm ]; then\\n"
            + "  case \" $* \" in\\n"
            + "    *\" --user \"*) ;;\\n"
            + "    *\" --user=\"*) ;;\\n"
            + "    *) set -- \"$@\" --user 0 ;;\\n"
            + "  esac\\n"
            + "fi\\n"
            + "__hm_out=$(mktemp)\\n"
            + "/system/bin/$__hm_c \"$@\" < /dev/null > \"$__hm_out\" 2>&1\\n"
            + "__hm_rc=$?\\n"
            + "cat \"$__hm_out\"\\n"
            + "rm -f \"$__hm_out\"\\n"
            + "exit $__hm_rc\\n";
    }

    /**
     * Remove the wrappers, for sessions that did not ask for Android commands.
     *
     * Without this the toggle is only half real: the wrappers live in the rootfs
     * at a directory that is on the POSIX PATH, so once installed they keep
     * shadowing `/system/bin` for every later session — including ones started
     * with the switch off. Measured exactly that: a session started with the
     * toggle off still ran `am help` successfully.
     *
     * Only entries that are **symlinks** are removed, and only ones whose target
     * is our own `hm-wrapper`. A real file a user installed under one of these
     * names is left untouched.
     */
    function androidWrapperCleanupSnippet(wrapperGuestDir) {
        return " for __c in am pm cmd dumpsys; do"
            + " [ -L " + wrapperGuestDir + "/$__c ] &&"
            + " rm -f " + wrapperGuestDir + "/$__c; done;"
            + " [ -f " + wrapperGuestDir + "/hm-wrapper ] &&"
            + " rm -f " + wrapperGuestDir + "/hm-wrapper;";
    }

    /**
     * Private PROOT_TMP_DIR for an interactive session.
     *
     * Interactive sessions get their own directory rather than sharing
     * `proot_tmp`: proot stages loader/temp files there, and the managed DSH
     * sandbox may be running concurrently (they are separate registry entries on
     * purpose). Two proot processes racing on one temp directory is not something
     * worth discovering at runtime.
     */
    /**
     * Per-session proot temp directory, named by the session **marker**.
     *
     * proot stages loader files here, so two concurrent sessions must not share
     * one. The marker rather than the session id: two sessions can share an id
     * over time, and reusing the directory could hand one session the other's
     * staged files.
     */
    function getInteractiveTmpDir(ctx, marker) {
        var dir = new java.io.File(getProotDir(ctx), PROOT_TMP_DIR + "/tui-" + marker);
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    /**
     * proot + bind mounts, up to but not including the program to run.
     *
     * Split out so the interactive path can substitute `script` for `/bin/bash`
     * without duplicating (and drifting from) the bind-mount parsing.
     *
     * [androidCommands] adds [ANDROID_BIND_PATHS] on top of the manifest's
     * `bind-mounts.sh` entries. It is additive rather than a replacement: the
     * script's own mounts (`/dev`, `/proc`, `/sys`, `HOME`) are always needed, and
     * an option that silently dropped them would break the sandbox in ways the
     * caller could not see.
     *
     * [options.noLink2Symlink] omits `--link2symlink`.
     *
     * ## Why that flag has to be optional
     *
     * `--link2symlink` makes proot turn `link()` into a symlink, which some packages
     * need because the underlying filesystem refuses hardlinks across layers. But a
     * tool that verifies its own hardlinks then fails: measured, `uv` aborts with
     * `Failed to install: … failed to hardlink file from <cache> to <venv>` and the
     * whole install stops. Without the flag the same install succeeds — verified by
     * running uv both ways on this device.
     *
     * Default stays **on**, because every existing caller depends on the current
     * behaviour and changing it is not this flag's purpose. A caller that installs
     * Python packages opts out explicitly.
     */
    function buildArgvPrefix(ctx, prootTmp, androidCommands, options) {
        if (!prootTmp.exists()) prootTmp.mkdirs();

        var noLink2Symlink = !!(options && options.noLink2Symlink === true);

        var command = new java.util.ArrayList();
        command.add(s(getProotFile(ctx).getAbsolutePath()));
        if (!noLink2Symlink) {
            command.add(s("--link2symlink"));
        }
        command.add(s("-r"));
        command.add(s(getRootfsDir(ctx).getAbsolutePath()));
        command.add(s("-0"));
        command.add(s("-w"));
        command.add(s("/root"));

        var bindScript = new java.io.File(getProotDir(ctx), BIND_MOUNTS);
        if (bindScript.isFile()) {
            var lines = java.nio.file.Files.readAllLines(bindScript.toPath());
            var inBindBlock = false;
            for (var i = 0; i < lines.size(); i++) {
                var trimmed = s(lines.get(i)).trim();
                if (trimmed.length == 0 || trimmed.charAt(0) == "#") continue;

                if (!inBindBlock && (trimmed.indexOf("BIND=(") == 0 || trimmed.indexOf("BIND+=(") == 0)) {
                    inBindBlock = true;
                    // An entry may start on the same line as the opening paren.
                    var afterParen = trimmed.replace(/^BIND\+?=\(\s*"?/, "");
                    if (afterParen.charAt(0) != ")" && afterParen.length > 0) {
                        processBindEntry(ctx, afterParen, command);
                    }
                    continue;
                }
                if (!inBindBlock) continue;
                if (trimmed == ")") { inBindBlock = false; continue; }
                processBindEntry(ctx, trimmed, command);
            }
        } else {
            command.add(s("-b")); command.add(s("/dev"));
            command.add(s("-b")); command.add(s("/proc"));
            command.add(s("-b")); command.add(s("/sys"));
            command.add(s(getHomeDir(ctx).getAbsolutePath() + ":/root"));
            // Keep the fallback equivalent to the shipped bind-mounts.sh: the apps
            // directory is where an agent finds and rewrites its own apps.
            var appsDir = getPolyAppsDir(ctx);
            if (appsDir.isDirectory()) {
                command.add(s("-b"));
                command.add(s(appsDir.getAbsolutePath() + ":/root/polyapps"));
            }
        }

        // Android system paths, when the caller asked for them. Added after the
        // manifest entries so a duplicate bind is impossible to introduce by
        // editing both (proot tolerates a repeated -b, but the command line stays
        // readable this way).
        if (androidCommands === true) {
            var already = {};
            for (var b = 0; b < command.size(); b++) {
                already[s(command.get(b))] = true;
            }
            for (var a = 0; a < ANDROID_BIND_PATHS.length; a++) {
                var p = ANDROID_BIND_PATHS[a];
                // Only bind what exists on the host: a missing source makes proot
                // fail the whole command, which would turn "this device has no
                // /odm" into "the sandbox will not start".
                if (already[p] === true) continue;
                if (!new java.io.File(p).isDirectory()) {
                    log("android bind skipped (absent on host): " + p);
                    continue;
                }
                command.add(s("-b"));
                command.add(s(p));
            }
        }

        // Add /linkerconfig and resolv.conf unless bind-mounts.sh already did.
        var hasLinker = false, hasResolv = false;
        for (var j = 0; j < command.size(); j++) {
            var arg = s(command.get(j));
            if (arg == "/linkerconfig") hasLinker = true;
            if (arg.indexOf("/etc/resolv.conf") >= 0) hasResolv = true;
        }
        if (!hasLinker) {
            // The host's /linkerconfig cannot be bound directly. Measured: this app
            // may **read** `/linkerconfig/ld.config.txt` but is denied `getattr` on
            // the *directory* itself, so `isDirectory()` is false and the old code
            // silently skipped the mount. Every Android binary then printed
            //
            //     WARNING: linker: failed to find generated linker configuration
            //              from "/linkerconfig/ld.config.txt"
            //
            // on stderr — twice per command, which is what the user saw.
            //
            // Binding our own directory containing a copy fixes it. Measured: 0
            // warnings with either the real 267 KB file or an empty one, and no
            // behaviour change (`getprop` and `am help` identical). The real copy is
            // preferred since it is available and is the faithful thing to mount.
            var linkerDir = ensureLinkerConfigDir(ctx);
            if (linkerDir != null) {
                command.add(s("-b"));
                command.add(s(linkerDir.getAbsolutePath() + ":/linkerconfig"));
            }
        }
        if (!hasResolv) {
            var resolvFile = new java.io.File(getProotDir(ctx), "resolv.conf");
            if (resolvFile.isFile()) {
                command.add(s("-b"));
                command.add(s(resolvFile.getAbsolutePath() + ":/etc/resolv.conf"));
            }
        }
        return command;
    }

    /**
     * A bindable directory holding a usable `ld.config.txt`, or null.
     *
     * Exists because the host's `/linkerconfig` cannot be mounted: this app can
     * read the file inside it but is denied `getattr` on the directory, so proot
     * would be handed a path it cannot resolve as a bind source.
     *
     * The real file is copied when readable. If it is not, an **empty** file is
     * used instead — measured to silence the linker warning just as well, with no
     * effect on `getprop`/`am` output. An empty config is not ideal in principle,
     * but a warning on every Android command is the worse outcome, and the copy is
     * content-addressed by source size so a readable host file is picked up next
     * time without a manual cache bust.
     */
    function ensureLinkerConfigDir(ctx) {
        try {
            var dir = new java.io.File(getProotDir(ctx), LINKER_DIR);
            var dest = new java.io.File(dir, "ld.config.txt");
            var src = new java.io.File("/linkerconfig/ld.config.txt");

            var wantSize = src.isFile() ? src.length() : 0;
            if (dest.isFile() && dest.length() === wantSize && wantSize > 0) {
                return dir;
            }
            // An empty file is a valid outcome, so the `> 0` above means "only
            // reuse a cached non-empty copy when the source is still readable".
            if (dest.isFile() && wantSize === 0 && dest.length() === 0) {
                return dir;
            }

            if (!dir.exists() && !dir.mkdirs()) {
                warn("cannot create " + dir.getAbsolutePath());
                return null;
            }

            if (wantSize > 0) {
                copyFile(src, dest);
                log("linkerconfig copied (" + dest.length() + " bytes)");
            } else {
                // Touch it so the bind source is a directory with the expected file.
                new java.io.FileOutputStream(dest).close();
                log("linkerconfig staged empty (host file unreadable)");
            }
            return dir;
        } catch (e) {
            warn("ensureLinkerConfigDir failed: " + e);
            return null;
        }
    }

    /** Copy [src] to [dest]; small helper so the caller stays readable. */
    function copyFile(src, dest) {
        var input = new java.io.FileInputStream(src);
        try {
            var output = new java.io.FileOutputStream(dest);
            try {
                var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
                var n;
                while ((n = input.read(buf)) > 0) {
                    output.write(buf, 0, n);
                }
            } finally {
                output.close();
            }
        } finally {
            input.close();
        }
    }

    /** Assemble the full proot argv for [sandboxCommand]. */
    function buildArgv(ctx, sandboxCommand) {
        var command = buildArgvPrefix(ctx, getProotTmpDir(ctx));
        command.add(s("/bin/bash"));
        if (sandboxCommand != null) {
            for (var k = 0; k < sandboxCommand.length; k++) {
                command.add(s(sandboxCommand[k]));
            }
        }
        return command;
    }

    /** BOOTCLASSPATH of the host, needed by some binaries inside the sandbox. */
    function getBootClassPath() {
        try {
            var p = new java.lang.ProcessBuilder([s("sh"), s("-c"), s("echo " + String.fromCharCode(36) + "BOOTCLASSPATH")]);
            p.redirectErrorStream(true);
            var started = p.start();
            var rdr = new java.io.BufferedReader(new java.io.InputStreamReader(started.getInputStream()));
            var line = rdr.readLine();
            rdr.close();
            var code = started.waitFor();
            if (code == 0 && line != null && line.length > 0) {
                log("BOOTCLASSPATH=" + line);
                return line;
            }
        } catch (e) {
            warn("getBootClassPath failed: " + e);
        }
        return null;
    }

    /**
     * Environment variable carrying a session's identity into the sandbox.
     *
     * This is how a session's process **tree** is identified later, and the choice
     * is forced by two measurements:
     *
     *   - **`argv` is not inherited.** The session id could be embedded in the
     *     inner command, and it does then appear in proot's and `script`'s argv —
     *     but `bash -i` runs with `argv = ["/bin/bash", "-i"]`, so a scan of
     *     `/proc/<pid>/cmdline` finds proot and script and **misses the shell
     *     entirely** (measured). Killing by argv therefore leaves the actual
     *     terminal process behind.
     *   - **The environment *is* inherited** by every descendant. Verified on
     *     device: `HM_SESSION` is visible in `/proc/<pid>/environ` for proot,
     *     script **and** bash.
     *
     * So the environment is the only place that reaches the whole tree.
     *
     * `Process.pid()` would be the direct route and is **not usable**: it is absent
     * from the platform's API database (`api-versions.xml` for API 31 lists only
     * destroy/destroyForcibly/exitValue/streams/isAlive/waitFor), so Rhino cannot
     * ask a `Process` for its pid.
     */
    var SESSION_ENV = "HM_SESSION";

    function buildProcessBuilder(ctx, argv, sessionMarker) {
        var prootTmp = getProotTmpDir(ctx);
        if (!prootTmp.exists()) prootTmp.mkdirs();

        var pb = new java.lang.ProcessBuilder(argv);
        pb.redirectErrorStream(false);
        var env = pb.environment();
        env.put("PATH", HOST_PATH);
        env.put("HOME", "/root");
        env.put("PROOT_TMP_DIR", prootTmp.getAbsolutePath());
        env.put("TMPDIR", "/tmp");
        env.put("DEBIAN_FRONTEND", "noninteractive");
        env.remove("LD_PRELOAD");
        // Marks this process and every descendant it spawns, so the tree can be
        // found and reaped without knowing any pid up front.
        if (sessionMarker != null) env.put(SESSION_ENV, s(sessionMarker));
        var bcp = getBootClassPath();
        if (bcp != null) env.put("BOOTCLASSPATH", bcp);
        pb.directory(ctx.getFilesDir());
        return pb;
    }

    // ------------------------------------------------------- process tree reaping
    //
    // ## Why this exists
    //
    // A session is not one process. It is a tree:
    //
    //     proot ... /usr/bin/script -qfec "<inner>" /dev/null
    //       └── script -qfec "<inner>" /dev/null
    //             └── bash -i          (or the TUI the inner command exec'd)
    //
    // and **neither of the obvious ways to stop it works** (both measured on
    // device):
    //
    //   - `Process.destroy()` is SIGTERM, and proot **ignores it** — after
    //     `kill -15 <proot>` the proot process was still alive. So `stop()` and
    //     `close(false)` never stopped anything; they only removed the registry
    //     entry, which is why the processes accumulated.
    //   - `Process.destroyForcibly()` is SIGKILL and does kill proot, but script
    //     and bash are then **orphaned** (reparented to init) and keep running.
    //
    // What does work, also measured:
    //
    //   - **Closing the session's stdin.** Our `OutputStream` is `script`'s
    //     stdin; closing it gives the child EOF, and the whole tree exits. This is
    //     the graceful path and needs no pid knowledge.
    //   - **Reaping by session marker** (below), for a process that ignores EOF.
    //
    // ## How the tree is found without a pid
    //
    // `Process.pid()` is not public API here (see [SESSION_ENV]), so the tree is
    // located by scanning `/proc/<pid>/environ` for the session marker. The
    // environment is the only inherited channel that reaches `bash` as well —
    // `argv` does not (measured). `/proc/<pid>/task/<pid>/children` would be
    // cheaper but does not exist on this kernel (measured), so this reads
    // `/proc/<pid>/environ` directly.

    /** Signal numbers, so the intent is readable at the call site. */
    var SIGKILL = 9;

    /** Every pid whose `/proc/<pid>/environ` carries [marker]. */
    function pidsWithSessionMarker(marker) {
        var want = s(SESSION_ENV) + "=" + s(marker);
        var out = [];
        var proc = new java.io.File("/proc");
        var names = proc.list();
        if (names == null) return out;
        var n = arrayLength(names);
        for (var i = 0; i < n; i++) {
            var name = s(names[i]);
            // Only numeric entries are processes; skip everything else in /proc.
            if (!/^[0-9]+$/.test(name)) continue;
            var pid = Number(name);
            // environ is NUL-separated, and it is unreadable for other uids
            // (EACCES) or gone by the time we read it (ENOENT). Both are normal
            // during a scan and simply mean "not ours".
            try {
                var bytes = java.nio.file.Files.readAllBytes(
                    new java.io.File("/proc/" + name + "/environ").toPath());
                var env = new java.lang.String(bytes, "UTF-8");
                if (env.indexOf(want) >= 0) out.push(pid);
            } catch (e) {
                // Not our process, or it exited mid-scan.
            }
        }
        return out;
    }

    /**
     * Sessions still running **outside this app process**, found via `/proc`.
     *
     * ## Why this is needed at all
     *
     * The session registry lives in `SingletonRegistry`, i.e. in the app process's
     * memory. When Android reclaims that process — which it does routinely while the
     * app is backgrounded (measured: `PerfQoS[FreezerPolicy]: enter` followed by
     * `ActivityManager: Start proc`, and a `lowmemorykiller` line for our own uid) —
     * the registry dies with it, **but the sandbox processes do not**: they are
     * separate OS processes and simply get reparented.
     *
     * That combination used to make a detached session unreachable: the user came
     * back, `attachInteractive` consulted the (empty) registry, found nothing, and
     * started a second terminal while the first kept running. Measured: the app was
     * restarted, `attachInteractive` logged "nothing to attach", and a **second**
     * proot tree appeared alongside the orphan.
     *
     * So the registry is treated as a **cache**, and `/proc` as the source of truth.
     * The session marker is already inherited by every descendant (see [SESSION_ENV]),
     * which makes it exactly the durable identifier needed here.
     *
     * Returns a list of `{ marker, pid }`, one per distinct marker. Sorted so the
     * most recently started session (highest serial) comes last, letting a caller
     * pick the newest.
     */
    function findOrphanedSessions() {
        var want = s(SESSION_ENV) + "=";
        var byMarker = {};
        var proc = new java.io.File("/proc");
        var names = proc.list();
        if (names == null) return [];
        var n = arrayLength(names);
        for (var i = 0; i < n; i++) {
            var name = s(names[i]);
            if (!/^[0-9]+$/.test(name)) continue;
            try {
                var bytes = java.nio.file.Files.readAllBytes(
                    new java.io.File("/proc/" + name + "/environ").toPath());
                var env = new java.lang.String(bytes, "UTF-8");
                var at = env.indexOf(want);
                if (at < 0) continue;
                // The value runs to the next NUL.
                var rest = env.substring(at + want.length);
                var end = rest.indexOf("\u0000");
                var marker = (end >= 0) ? rest.substring(0, end) : rest;
                if (marker.length == 0) continue;
                // Only *interactive* sessions are attachable: they carry a
                // `<name>-<serial>` shape. Skip the other two families explicitly.
                //   once-*        one-shot jobs (an installer); not terminals
                //   dsh-managed*  managed servers; they have their own slot registry
                //                 and are not attachable as PTYs
                if (marker.indexOf("once-") == 0) continue;
                if (marker.indexOf(MANAGED_MARKER) == 0) continue;
                if (byMarker[marker] == null) {
                    byMarker[marker] = { marker: marker, pid: Number(name) };
                }
            } catch (e) {
                // Not ours, or gone.
            }
        }
        var out = [];
        for (var k in byMarker) {
            if (byMarker.hasOwnProperty(k)) out.push(byMarker[k]);
        }
        // Newest last: the serial is the trailing number.
        out.sort(function (a, b) {
            return Number(a.marker.split("-").pop()) - Number(b.marker.split("-").pop());
        });
        return out;
    }

    /**
     * Build a registry entry for an orphaned session found in `/proc`.
     *
     * The recovered state is deliberately **partial**, and honest about it: `process`
     * is null (we have pids, not a `Process` handle), so `isAlive` cannot be asked.
     * What we do have is the marker (for reaping), and — crucially — the **input
     * stream**, located through `/proc/<pid>/fd`. That is what lets a returning client
     * type into the terminal it left.
     */
    function recoverOrphanState(sid, found) {
        var state = {
            id: sid,
            marker: found.marker,
            cols: 80,
            rows: 24,
            process: null,
            closed: false,
            cancelled: false,
            recovered: true,
            outputStream: null,
            ctlHostPath: null,
            ctlGuestPath: null,
            queue: new java.util.concurrent.ConcurrentLinkedQueue(),
            queued: new java.util.concurrent.atomic.AtomicInteger(0),
            pumpGen: new java.util.concurrent.atomic.AtomicInteger(0),
            exitCode: new java.util.concurrent.atomic.AtomicReference(null)
        };
        // Reuse the FIFO the original session created, so resize/repaint still work.
        state.ctlGuestPath = "/root/.ptyctl-" + found.marker;
        state.ctlHostPath = new java.io.File(getHomeDir(appContext),
            ".ptyctl-" + found.marker);
        state.outputStream = findStdinOfTree(found.marker);
        log("recovered orphaned session " + sid + " (marker " + found.marker
            + ", stdin " + (state.outputStream == null ? "not found" : "found") + ")");
        return state;
    }

    /**
     * Find the write end of the recovered tree's stdin, via `/proc/<pid>/fd`.
     *
     * The original `OutputStream` belonged to the dead app process, so it cannot be
     * reused. But the pipe still exists: the guest's `script` reads from it, and on
     * Android app storage the fd is a symlink to `pipe:[N]`. Matching proot's stdin
     * to that same pipe number gives a fresh handle onto the live pipe.
     *
     * Returns null when it cannot be found, in which case the recovered session is
     * read-only — the caller still gets the repaint, just not typing.
     */
    function findStdinOfTree(marker) {
        var pids = pidsWithSessionMarker(marker);
        for (var i = 0; i < pids.length; i++) {
            var pid = pids[i];
            try {
                var fdDir = new java.io.File("/proc/" + pid + "/fd");
                var fds = fdDir.list();
                if (fds == null) continue;
                var m = arrayLength(fds);
                for (var j = 0; j < m; j++) {
                    var fd = s(fds[j]);
                    // Only fd 0 is stdin.
                    if (fd !== "0") continue;
                    var target = java.nio.file.Files.readSymbolicLink(
                        new java.io.File("/proc/" + pid + "/fd/" + fd).toPath());
                    var link = s(target);
                    if (link.indexOf("pipe:[") !== 0) continue;
                    // Open the same pipe for writing, through the /proc fd entry: on
                    // Linux this yields a new descriptor on the same pipe object.
                    return new java.io.FileOutputStream("/proc/" + pid + "/fd/" + fd);
                }
            } catch (e) {
                // Wrong pid, or the fd vanished mid-scan.
            }
        }
        return null;
    }

    /**
     * Kill every process carrying [marker], deepest-first, then confirm.
     *
     * Deepest-first matters: killing a parent first orphans its children, and an
     * orphan reparented to init is no longer reachable from the tree — it would
     * simply survive. Depth is approximated by killing repeatedly until nothing
     * matches, which converges for a tree this shallow (3 levels) and needs no
     * parent bookkeeping.
     *
     * Returns the number of processes left, so a caller can report a real failure
     * rather than assume success.
     */
    function reapSession(marker) {
        var rounds = 0;
        var remaining = null;
        // Each pass kills whatever currently matches. If a parent died and left
        // children behind, the next pass finds them (they still carry the marker).
        while (rounds < 5) {
            remaining = pidsWithSessionMarker(marker);
            if (remaining.length == 0) return 0;
            for (var i = 0; i < remaining.length; i++) {
                try {
                    Packages.android.os.Process.sendSignal(remaining[i], SIGKILL);
                } catch (e) {
                    warn("cannot kill pid " + remaining[i] + ": " + e);
                }
            }
            rounds++;
            // Give the kernel a moment to tear the processes down before the next
            // pass; without this the second pass re-finds processes that are
            // already dying and reports a false failure.
            try { java.lang.Thread.sleep(120); } catch (e2) { }
        }
        return pidsWithSessionMarker(marker).length;
    }

    // ------------------------------------------------------------- lifecycle
    //
    // The running process is parked in SingletonRegistry under a stable key, so
    // "only one sandbox ever runs" holds across Activity re-creation and across
    // the apps that use it. A registry entry is a plain holder object, not a
    // thread, so it survives as long as the process does.

    var RUNTIME_KEY = "proot-runtime";

    /**
     * Session marker for a managed server, and the registry key naming its slot.
     *
     * Both derive from the slot name so that several server-running apps (DSH,
     * opencode) can each keep exactly one process without colliding — see [start].
     * An unspecified slot keeps the historical values, so existing callers and any
     * process started by an older build are still recognised.
     */
    var MANAGED_MARKER = "dsh-managed";
    var DEFAULT_SLOT = "dsh";

    function managedName(slot) {
        var n = (slot == null) ? DEFAULT_SLOT : s(slot);
        return n.length == 0 ? DEFAULT_SLOT : n;
    }

    function managedKey(slot) {
        var name = managedName(slot);
        // The default slot keeps the original key so a process started before this
        // change is still seen as running.
        return (name === DEFAULT_SLOT) ? RUNTIME_KEY : (RUNTIME_KEY + ":" + name);
    }

    /**
     * Monotonic counter for session markers, in the process-wide registry.
     *
     * It must **not** live in this closure: the closure is rebuilt on every
     * Activity entry, so a closure-scoped counter restarts at 1 and hands out
     * markers that a still-running session already owns. The registry is the only
     * scope that outlives an Activity.
     */
    var SESSION_SERIAL_KEY = "proot-session-serial";

    function sessionSerial() {
        var n = registry().get(SESSION_SERIAL_KEY);
        n = (n == null) ? 1 : Number(n) + 1;
        registry().put(SESSION_SERIAL_KEY, n);
        return n;
    }

    /**
     * The host's `SingletonRegistry` object.
     *
     * Used to be spelled out as `Packages.io.github.wangmuy.<id>.SingletonRegistry`, which put
     * the application id in a script: a rename then had to touch JS, with the worst failure
     * mode — a missed spot compiles fine and only breaks when that path runs.
     *
     * Two ways in, in this order:
     *
     *  1. the **scope global** `SingletonRegistry`, which `ScriptExecutor` already injects (it is
     *     a general host object, not app-specific), so no package name is involved at all;
     *  2. the injected `HostRefs` helper, for scopes built without that global.
     *
     * The fallback exists because this library is loaded standalone by more than one test, and
     * they set up different scopes: `ProotSessionRegistryTest` injects the global,
     * `ProotRuntimeJsTest` does not. Depending on the global alone made the latter fail with
     * `ReferenceError: "SingletonRegistry" 未定义`. Both are legitimate scopes for this file, so
     * it accepts both — and the package name appears in **no** script either way, which was the
     * whole point of the change.
     */
    function registry() {
        // `typeof` on a Rhino host object that is present yields "object", but on a *missing*
        // name Rhino throws instead of yielding "undefined" in some configurations, so the
        // presence checks are wrapped rather than trusted on their own.
        try {
            if (SingletonRegistry != null) return SingletonRegistry;
        } catch (e) {
            // Not in this scope; try the helper below.
        }
        try {
            return HostRefs.singletonRegistryClass().getField("INSTANCE").get(null);
        } catch (e) {
            throw "SingletonRegistry is not available in this scope: " + e;
        }
    }

    /** The live process holder for [slot], or null when it has not been started. */
    function holder(slot) {
        return registry().get(managedKey(slot));
    }

    /**
     * Whether the managed server in [slot] is running.
     *
     * With no argument this answers the original single-slot question ("is the DSH
     * sandbox up?"), so existing callers keep working; a name asks about that
     * specific server.
     */
    function isRunning(slot) {
        var h = holder(slot);
        if (h == null) return false;
        var p = h.process;
        return p != null && p.isAlive();
    }

    /**
     * Stop the managed server in [slot] (defaulting to the original slot).
     *
     * Reaps by that slot's marker rather than calling `destroy()`: `destroy()` is
     * SIGTERM and proot **ignores** it (measured), so the old implementation logged
     * "stopping sandbox" and left the process running.
     */
    function stop(slot) {
        var key = managedKey(slot);
        var h = holder(slot);
        if (h == null) return;
        log("stopping sandbox '" + managedName(slot) + "'");
        registry().remove(key);
        // Use the marker recorded on the holder; older entries fell back to the
        // bare MANAGED_MARKER, so honour that rather than the derived name.
        var marker = (h.marker != null) ? h.marker : MANAGED_MARKER;
        var left = reapSession(marker);
        if (left > 0) warn("managed sandbox '" + managedName(slot) + "' left " + left + " process(es) after reaping");
    }

    // ------------------------------------------------------------------ spawn

    /**
     * Stage (if needed) and start [sandboxCommand] inside the sandbox, invoking
     * [onLine] per output line and [onExit] with the exit code.
     *
     * **Both callbacks run on a background thread created here**, where Rhino is
     * entered. Nothing calls back into script from a foreign thread, which is
     * what keeps this safe without main-thread marshalling.
     *
     * [slot] names this managed server, defaulting to the original single slot.
     * The slot exists because more than one app now runs a *server* in the sandbox
     * (DSH's web UI and opencode's), and a single global slot made them mutually
     * exclusive in the worst possible way: the second `start()` was **silently
     * ignored** ("sandbox already running"), so the app would then load a URL where
     * nothing was listening. One slot per server name keeps "at most one server of
     * each kind" — which is the property that actually matters — without coupling
     * unrelated apps.
     */
    function start(ctx, sandboxCommand, onLine, onExit, beforeStart, slot) {
        var key = managedKey(slot);
        if (isRunning(slot)) {
            log("sandbox '" + managedName(slot) + "' already running; start() ignored");
            return;
        }
        // Fail loudly on a bad call rather than letting the worker thread throw
        // into the void: a missing callback previously meant the sandbox simply
        // never reported anything back.
        if (typeof onLine != "function") {
            throw new java.lang.IllegalArgumentException("ProotRuntime.start: onLine must be a function");
        }
        if (typeof onExit != "function") {
            throw new java.lang.IllegalArgumentException("ProotRuntime.start: onExit must be a function");
        }
        // Each managed server gets its own process marker, so stopping one cannot
        // reap the other's tree (they are separate proot processes in the same
        // sandbox, and `reapSession` matches on the marker alone).
        var marker = MANAGED_MARKER + "-" + managedName(slot);
        var worker = new JavaAdapter(java.lang.Runnable, {
            run: function () {
                try {
                    // Optional preparation that must not run on the UI thread
                    // (e.g. network downloads): Android throws
                    // NetworkOnMainThreadException otherwise, and this worker is
                    // the natural place for it.
                    if (typeof beforeStart == "function") {
                        beforeStart();
                    }
                    onLine("staging proot sandbox...", false);
                    ensureStaged(ctx, onLine);
                    if (!isStaged(ctx)) {
                        onLine("proot sandbox is not staged (assets/proot missing)", true);
                        onExit(-1);
                        return;
                    }
                    var argv = buildArgv(ctx, sandboxCommand);
                    // argv is a java.util.List (no JS join); build the log line by hand.
                    var pretty = "";
                    for (var i = 0; i < argv.size(); i++) {
                        if (i > 0) pretty += " ";
                        pretty += s(argv.get(i));
                    }
                    onLine("proot command: " + pretty, false);
                    // Tagged so [stop] can reap this tree: proot ignores SIGTERM,
                    // so `Process.destroy()` cannot be relied on to stop it.
                    var proc = buildProcessBuilder(ctx, argv, marker).start();

                    // Publish before draining so a concurrent start() (e.g. the
                    // Activity being recreated) sees it and does not spawn twice.
                    registry().put(key, { process: proc, marker: marker });

                    // Drain both streams; stderr on its own script thread.
                    var errThread = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
                        run: function () { drain(proc.getErrorStream(), true, onLine); }
                    }));
                    errThread.setDaemon(true);
                    errThread.start();

                    onLine("proot shell started", false);
                    drain(proc.getInputStream(), false, onLine);
                    var code = proc.waitFor();
                    log("sandbox '" + managedName(slot) + "' exited with code " + code);
                    registry().remove(key);
                    onExit(code);
                } catch (e) {
                    err("sandbox failed: " + e);
                    registry().remove(key);
                    try { onLine("sandbox failed: " + e, true); } catch (e2) { }
                    try { onExit(-1); } catch (e3) { }
                }
            }
        });
        var t = new java.lang.Thread(worker);
        t.setDaemon(true);
        t.start();
    }

    function drain(stream, isError, onLine) {
        var rdr = null;
        try {
            rdr = new java.io.BufferedReader(new java.io.InputStreamReader(stream));
            var line = rdr.readLine();
            while (line != null) {
                onLine(s(line).replace(/\r+$/, ""), isError);
                line = rdr.readLine();
            }
        } catch (e) {
            warn("stream closed (" + (isError ? "stderr" : "stdout") + "): " + e);
        } finally {
            try { if (rdr != null) rdr.close(); } catch (e2) { }
        }
    }

    /**
     * A private temp directory for [runOnce], namespaced by purpose.
     *
     * proot stages loader/temp files under `PROOT_TMP_DIR`, so two concurrent
     * proot processes must not share one. `runOnce` is deliberately usable while
     * a managed sandbox is running, which makes this a real collision risk rather
     * than a theoretical one.
     */
    function getRunOnceTmpDir(ctx, purpose) {
        var safe = s(purpose).replace(/[^A-Za-z0-9_-]/g, "_");
        var dir = new java.io.File(getProotDir(ctx), PROOT_TMP_DIR + "/once-" + safe);
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    /**
     * Run [argv] in the sandbox once, on the calling thread, and return the exit
     * code. Output is streamed to [onLine].
     *
     * **Deliberately not [start].** `start()` is a process-wide singleton: it
     * refuses to run while another sandbox is alive ("sandbox already running;
     * start() ignored") and parks its process in `SingletonRegistry` for everyone
     * to share. That is right for the DSH server, which must be started only once
     * and reused, and wrong for a one-shot job like an installer: it must run
     * whether or not a server is up, must not be silently skipped, and must not
     * disturb the existing process. So this spawns privately and does not touch
     * the registry.
     *
     * Blocking and network-capable: callers run it off the UI thread.
     *
     * [options.androidCommands] asks for the Android system mounts (`/system`, `/apex`,
     * …) in addition to the manifest's own binds, mirroring the `proot` page's switch.
     * Needed by callers that run a **platform binary** rather than a guest one: without
     * `/system` bound, `/system/bin/app_process` simply does not resolve in the guest
     * (measured — a client script fails with "No such file or directory" even though the
     * file exists on the host). Defaults to false, so existing callers are unaffected.
     *
     * [script] is a **shell script**, run as `bash -lc <script>`. It is added to
     * argv as a single element, so no shell quoting is applied to it: the argv
     * boundary is the quoting. (Passing an array here and joining it would
     * double-quote the whole line and make bash treat it as one absurd command
     * name -- the failure reads
     * `line 1: export PATH=...: No such file or directory`.)
     */
    function runOnce(ctx, purpose, script, onLine, options) {
        if (typeof onLine != "function") {
            throw new java.lang.IllegalArgumentException("ProotRuntime.runOnce: onLine must be a function");
        }
        // Stage before running.
        //
        // `start()` has always done this; `runOnce` did not, on the assumption that a managed sandbox would
        // already be up. That assumption breaks for the one caller that runs *first*: an app whose very first
        // action is an installer. Measured, after clearing app data:
        //
        //     install threw: IOException: Cannot run program ".../proot/proot"
        //
        // The binary had been deleted with the data and never re-extracted, so the process could not even
        // start — and the message names the program, not the cause. Staging here is idempotent and cheap when
        // the tree is already present (`ensureStaged` short-circuits on `isFullyStaged`).
        onLine("staging proot sandbox...", false);
        ensureStaged(ctx, onLine);
        if (!isStaged(ctx)) {
            onLine("proot sandbox is not staged (assets/proot missing)", true);
            return -1;
        }
        var androidCommands = !!(options && options.androidCommands === true);
        // `noLink2Symlink` is passed through because uv verifies its own hardlinks: with the flag on, an
        // install that uses uv aborts with `failed to hardlink file`. Measured both ways on this device.
        var argv = buildArgvPrefix(ctx, getRunOnceTmpDir(ctx, purpose), androidCommands, options);
        argv.add(s("/bin/bash"));
        argv.add(s("-lc"));
        argv.add(s(script));

        var pretty = "";
        for (var i = 0; i < argv.size(); i++) {
            if (i > 0) pretty += " ";
            pretty += s(argv.get(i));
        }
        log("runOnce[" + purpose + "] argv: " + pretty);

        // Tagged with the purpose, so a run that is interrupted (or whose parent
        // dies) can be found and reaped rather than lingering as an orphan.
        var marker = "once-" + purpose;
        var proc = buildProcessBuilder(ctx, argv, marker).start();
        // stderr on its own thread: proot's own warnings arrive there, and a full
        // stderr pipe would otherwise block proot.
        var errThread = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
            run: function () { drain(proc.getErrorStream(), true, onLine); }
        }));
        errThread.setDaemon(true);
        errThread.start();
        drain(proc.getInputStream(), false, onLine);
        var code = Number(proc.waitFor());
        // The command exited, but `bash -lc <script>` may have left children
        // behind (a backgrounded process, or a subshell). Nothing else will reap
        // them once this returns, so do it here.
        reapSession(marker);
        log("runOnce[" + purpose + "] exited with code " + code);
        return code;
    }

    // ------------------------------------------------------- interactive PTY
    //
    // ## Why this is a separate entry point from start()
    //
    // `start()` is for *managed* runs (the DSH boot script): it reads
    // line-at-a-time and pushes each line to a log panel. That contract is wrong
    // for a TUI in two specific ways, both measured on device:
    //
    //   - A TUI redraws in place and its output may contain **no newline at all**
    //     (`printf '\033[2J\033[H...'` — 46 bytes, 0 newlines). `readLine()` never
    //     returns, so the screen stays blank however much data arrives.
    //   - The trailing CR of a PTY is what carriage-return repainting (progress
    //     bars) relies on, and `readLine()` strips it, collapsing redraws into
    //     one long line.
    //
    // So this path delivers **raw bytes** and accepts **stdin**, and it runs the
    // command under a PTY rather than pipes. Those three differences are the
    // whole feature; everything else (staging, bind mounts, proot argv) is shared
    // with `start()`.
    //
    // ## Why `script(1)` provides the PTY
    //
    // A PTY has to be allocated by a process that then stays attached to it.
    // Android's `/dev/ptmx` is world-writable and `/dev` is already bind-mounted
    // into the sandbox, but proot does not allocate a PTY just because its stdin
    // is a pipe. `script` is in the rootfs and does exactly this job, so the
    // command runs as:
    //
    //     proot ... /usr/bin/script -qfec "<command>" /dev/null
    //
    // `-q` quiet (no "Script started" banner), `-f` flush after every write
    // (without it, keystroke echo is buffered until exit — an interactive shell
    // appears frozen), `-e` return the child's exit code.
    //
    // ## Why a control FIFO for resize
    //
    // `script` owns the PTY and exposes no resize API, and the PTY's initial
    // window is **0x0** — a TUI that queries TIOCGWINSZ then draws nothing. So the
    // session carries a FIFO: writing "ROWS COLS" into it makes an in-session
    // reader apply `stty rows R cols C < /dev/tty`, which is the same ioctl a
    // terminal emulator performs on SIGWINCH. Verified on device:
    // `initial=10 20` -> `final=30 90` in one live session.
    //
    // The reader deliberately reads from the FIFO, **not** from the PTY, so it
    // never competes with the child for stdin.

    // ------------------------------------------------------- interactive PTY
    //
    // ## Why session state lives in the process-wide registry
    //
    // It used to live in this closure (`var interactiveSessions = {}` plus a
    // counter). That is wrong for a Rhino app, and it leaked in two ways:
    //
    //   - **The closure is recreated per Activity.** Every `ScriptedActivity`
    //     entry evaluates this script again, giving a fresh map and **a counter
    //     reset to 0**. So the second Activity would call its session "1" again,
    //     and `script -c` would run `rm -f /root/.ptyctl-1; mkfifo ...` — deleting
    //     the *first* session's control FIFO and replacing it with a new inode.
    //     That session's resize reader stays attached to the old inode, so its
    //     resize silently stops working for the rest of its life. Measured: four
    //     launch/back cycles produced four live trees, all on `/root/.ptyctl-1`.
    //   - **Nothing could find an existing session.** `ScriptedActivity.onDestroy`
    //     calls `executor.close()`, which drops the scope; the old state became
    //     unreachable, so re-entering could only spawn another process. Detaching
    //     is deliberate (see `tui/index.js`), but nothing ever reaped the
    //     detached tree.
    //
    // `SingletonRegistry` survives scope and Activity teardown (it is a plain
    // process-level map), which is exactly what `start()` already relies on for
    // its `RUNTIME_KEY`. Sessions now use the same mechanism, one key per id.
    //
    // **Only Java-side state is registered** — the `Process`, its streams and the
    // FIFO path. The JS callbacks (`onBytes`/`onExit`) deliberately stay out: they
    // belong to the scope that created them and are dead once it closes, so
    // storing them would only invite calls into a dead scope (which fail
    // silently).
    //
    // ## Why the caller supplies the id
    //
    // An auto-incrementing id cannot express "the same session" across Activity
    // recreation, which is precisely the case that must be handled. A caller
    // passing a stable name (`"tui"`, `"pi"`) makes the intent explicit, and makes
    // "at most one session per id" enforceable.

    /** Registry key for a session with [id]. */
    function sessionKey(id) {
        return "proot-session:" + s(id);
    }

    /** The registered state for [id], or null. */
    function sessionState(id) {
        return registry().get(sessionKey(id));
    }

    /**
     * Whether a session with [id] exists and has not been ended.
     *
     * A registered session whose process has not appeared yet counts as **running
     * (starting)**, not as absent. That distinction is load-bearing: `state` is
     * registered synchronously but its `process` is published later by the worker,
     * so a check based on `process != null` reports "nothing running" during that
     * window — and a second `startInteractive` then overwrites the entry and
     * spawns a second tree while the first is still about to spawn, orphaning it.
     * Caught by `ProotSessionRegistryTest.restartingAnIdReplacesRatherThanAccumulates`
     * (4 processes left instead of 0).
     */
    function isSessionRunning(id) {
        var st = sessionState(id);
        if (st == null) return false;
        // Cancelled means "ending or ended"; the worker may still be mid-spawn.
        if (st.cancelled === true) return false;
        var p = st.process;
        return p == null || p.isAlive();
    }

    // ------------------------------------------------- output hand-off
    //
    // ## Why the reader no longer calls the script directly
    //
    // The session worker used to read the PTY and call `onBytes` itself. That works
    // only while the scope that created the session is alive, and it made reattaching
    // impossible: `onBytes` belongs to the creating scope, so once
    // `ScriptedActivity.onDestroy` drops that scope, the reader keeps pulling output
    // and handing it to a dead function — the bytes are consumed and lost, and a new
    // client can never see them.
    //
    // So the reader now only **enqueues** into a Java queue on the session state, and
    // whoever is currently attached **drains** it. The reader makes no script calls at
    // all, which is what lets the process outlive its client:
    //
    //     worker thread  -> queue (Java)  -> pump thread -> onBytes (current scope)
    //
    // ## Why reattaching is worth the trouble
    //
    // A TUI holds its state **in the process**, not in the PTY: unsubmitted input
    // lives in the program's own memory. Measured with pi: typing
    // `detachprobe42` without pressing Enter, then changing the PTY size, makes pi
    // repaint the whole screen including that text (190 escape sequences in one
    // burst, `[22;1H[2Kdetachprobe42[7m [7m` — the text back at the same spot with
    // the cursor after it). So keeping the process and forcing a repaint recovers
    // exactly the state a user cares about losing.

    /**
     * Cap on buffered output while nobody is attached, in characters.
     *
     * Without a bound, a detached session running something chatty would grow the
     * heap without limit. Old output is dropped instead: a client that attaches after
     * a long absence gets the most recent screenfuls (what a terminal would still
     * show) rather than the whole history it never asked for.
     */
    var MAX_BUFFERED_CHARS = 262144;

    /**
     * How much output to keep for replaying to a reattached client.
     *
     * Smaller than [MAX_BUFFERED_CHARS] on purpose: that bound protects a *detached* session from
     * growing without limit, while this one bounds how much history is pushed through xterm on
     * attach. The tail is what a terminal would still be showing anyway.
     */
    var MAX_REPLAY_CHARS = 131072;

    /** Append [text] to the session's output queue, dropping oldest over the cap. */
    function offerOutput(state, text) {
        var q = state.queue;
        if (q == null) return;
        q.offer(text);
        // `length()` with parentheses: a Java String's `length` is a method, and the
        // bare property form is the trap documented elsewhere in this file.
        var total = state.queued.addAndGet(text.length());
        while (total > MAX_BUFFERED_CHARS) {
            var dropped = q.poll();
            if (dropped == null) break;
            total = state.queued.addAndGet(-dropped.length());
        }
        // Keep a copy for replay to the next client. See `replayTo`.
        if (state.replay != null) {
            state.replay.add(text);
            // Two bounds on purpose: the queue bound is about a *detached* session's memory, while
            // this one is about how much history a reattach is willing to push through xterm. A
            // smaller cap keeps reattachment fast — the tail is what a terminal would still show.
            state.replayChars.addAndGet(text.length());
            while (Number(state.replayChars.get()) > MAX_REPLAY_CHARS) {
                var old = state.replay.poll();
                if (old == null) break;
                state.replayChars.addAndGet(-old.length());
            }
        }
    }

    /**
     * Hand the retained output to a freshly attached client.
     *
     * This is how the screen comes back after a reattach, and it works for **any** program.
     *
     * The obvious alternatives were all measured and all fail:
     *
     *   - `SIGWINCH` to a full-screen TUI: three processes signalled, zero bytes out. pi redraws on
     *     a real size change only, and the size did not change.
     *   - writing a size change into the guest's control FIFO: its reader never existed, so `open`
     *     blocked forever (see `buildInnerCommand`).
     *   - a carriage return: repaints a shell's prompt, but for a TUI it is submitted input.
     *
     * Replaying the tail of the stream needs no cooperation from the program at all: xterm.js in the
     * client interprets the same escape sequences again and lands on the same screen. A terminal
     * client is destroyed with its Activity, so nothing else can restore what it was showing — the
     * bytes are the only record, and they are already being kept for the detached-queue case.
     */
    function replayTo(state, onBytes) {
        if (state == null || state.replay == null || typeof onBytes != "function") return 0;
        var chunks = [];
        for (var it = state.replay.iterator(); it.hasNext(); ) {
            var chunk = it.next();
            if (chunk != null) chunks.push(chunk);
        }
        if (chunks.length === 0) return 0;
        // **Peeked, not drained.** The buffer has to survive this call: a client can be destroyed and
        // reattached any number of times, and the screen it has to be shown is the same screen each
        // time. Draining worked for the second attach and left the third with nothing — measured as
        // `pushed 26 chars` on the second entry and an empty replay on the third.
        //
        // The buffer stays bounded by `MAX_REPLAY_CHARS`, evicted on the oldest chunk as output
        // arrives, so peeking cannot make it grow.
        var chars = 0;
        for (var i = 0; i < chunks.length; i++) {
            chars += chunks[i].length();
            try { onBytes(chunks[i]); } catch (e) { }
        }
        log("replay: pushed " + chars + " chars of retained output to the new client");
        return chars;
    }

    /**
     * Read [stream] into the session's queue. **Makes no script calls.**
     *
     * Runs on the worker thread and is deliberately independent of any scope, so it
     * stays valid after the creating Activity is destroyed.
     */
    function pumpRawToQueue(stream, state) {
        var input = null;
        try {
            input = new java.io.BufferedInputStream(stream, 8192);
            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
            var n;
            while ((n = input.read(buf, 0, 8192)) > 0) {
                if (n <= 0) break;
                offerOutput(state, new java.lang.String(buf, 0, n, "UTF-8"));
            }
        } catch (e) {
            // Expected on close: the stream is torn down while we are blocked.
            log("raw stream closed: " + e);
        } finally {
            try { if (input != null) input.close(); } catch (e2) { }
        }
    }

    /**
     * Start delivering queued output to [onBytes]/[onExit], in the calling scope.
     *
     * [state.pumpGen] is bumped on attach **and** on detach, so at most one pump is
     * ever live: a detach makes the old pump notice and exit rather than leaving two
     * consumers racing for the same queue.
     */
    function startPump(state, onBytes, onExit) {
        var myGen = state.pumpGen.incrementAndGet();
        var t = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
            run: function () {
                for (;;) {
                    // `poll` with a timeout rather than `take()`: a detach or a process
                    // exit must be noticed within one tick instead of blocking forever.
                    // Non-blocking `poll()` plus a short JS-side sleep, rather than
                    // the timed `poll(long, TimeUnit)` overload.
                    //
                    // Rhino resolves overloads by arity and cannot pick between the
                    // timed overloads from a JS number: the two-argument call failed
                    // at runtime with `EvaluatorException: 找不到方法
                    // ConcurrentLinkedQueue.poll(number,TimeUnit)`, thrown on this
                    // worker thread — which kills the whole app process (measured:
                    // FATAL EXCEPTION on Thread-4 the moment a TUI session started).
                    // The no-argument overload is unambiguous, and a 50 ms tick is
                    // responsiveness enough for noticing a detach or an exit.
                    var chunk = state.queue.poll();
                    if (Number(state.pumpGen.get()) != Number(myGen)) return;
                    if (chunk != null) {
                        state.queued.addAndGet(-chunk.length());
                        try {
                            onBytes(chunk);
                        } catch (e) {
                            warn("session " + state.id + " output delivery failed: " + e);
                        }
                        // Drain whatever else is queued before sleeping, so a burst
                        // (a full-screen repaint is many chunks) is not slowed to one
                        // chunk per tick.
                        continue;
                    }
                    // Exit is reported once the queue has drained, so a client does not
                    // lose the last output before being told the session ended.
                    var code = state.exitCode.get();
                    if (code != null && state.queue.isEmpty()) {
                        try { onExit(Number(code)); } catch (e2) { }
                        return;
                    }
                    // Nothing to deliver: sleep briefly instead of spinning. This is
                    // the only reason the tick exists, so it must actually happen.
                    try { java.lang.Thread.sleep(50); } catch (e3) { }
                }
            }
        }));
        t.setDaemon(true);
        t.start();
        return myGen;
    }

    /**
     * Send `SIGWINCH` to every process of the session — the standard "the window changed, redraw".
     *
     * Nothing is read or written, so there is no FIFO that can block and no input that could be
     * mistaken for a keystroke.
     */
    function signalRepaint(st) {
        var marker = s(st.marker);
        if (marker.length === 0) {
            log("repaint skipped: no marker");
            return false;
        }
        var pids = pidsWithSessionMarker(marker);
        if (pids.length === 0) {
            log("repaint skipped: no process carries marker " + marker);
            return false;
        }
        var sent = 0;
        for (var i = 0; i < pids.length; i++) {
            // Through `kill`, because `android.os.Process.sendSignal` refuses a uid this process does
            // not own and the guest runs under a mapped uid.
            try {
                var p = new java.lang.ProcessBuilder(
                    java.util.Arrays.asList(["kill", "-WINCH", String(pids[i])]))
                    .redirectErrorStream(true).start();
                var ins = p.getInputStream();
                var sink = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 256);
                while (ins.read(sink) > 0) { }
                try { ins.close(); } catch (eC) { }
                if (Number(p.waitFor()) === 0) sent++;
            } catch (eKill) {
                log("repaint: kill failed for " + pids[i] + ": " + eKill);
            }
        }
        log("repaint: sent SIGWINCH to " + sent + "/" + pids.length + " process(es) of " + marker);
        return sent > 0;
    }

    /**
     * Close a session's stdin, which is how the tree is asked to exit.
     *
     * Closing the `OutputStream` that feeds `script` gives the child EOF; the
     * whole tree then exits on its own. Measured to take down proot, script and
     * bash together, immediately.
     */
    function closeSessionInput(st) {
        try {
            if (st.outputStream != null) {
                st.outputStream.close();
                return true;
            }
        } catch (e) {
            log("closing session stdin failed: " + e);
        }
        return false;
    }

    /**
     * End the session with [id]: graceful first, then forceful.
     *
     * Order matters and both steps are needed. EOF handles the normal case with no
     * pid discovery; the reaper covers a process that ignores EOF, and is the only
     * way to clear an already-orphaned tree. `destroy()` is deliberately **not**
     * used: it is SIGTERM, which proot ignores (measured), so it would look like a
     * kill while doing nothing.
     *
     * Safe to call while the session is still starting. `cancelled` is set first,
     * and the worker checks it after `start()` returns, so a spawn that has not
     * happened yet is torn down instead of being left behind — the reaper alone
     * cannot see it, because a process that does not exist yet carries no marker.
     */
    function endSession(id) {
        var st = sessionState(id);
        if (st == null) return false;
        var marker = st.marker;
        st.cancelled = true;

        closeSessionInput(st);
        // Give EOF a moment to work before escalating.
        try { java.lang.Thread.sleep(250); } catch (e) { }

        var left = 0;
        if (marker != null) left = reapSession(marker);
        // Do not clobber a newer session that legitimately took this id while we
        // were reaping: only remove the entry if it is still this one.
        if (sessionState(id) === st) registry().remove(sessionKey(id));
        if (left > 0) warn("session " + id + " left " + left + " process(es) after reaping");
        else log("session " + id + " ended");
        return left == 0;
    }

    /**
     * Start an interactive session and return a handle.
     *
     * @param ctx      app context
     * @param id       caller-chosen session name (e.g. `"tui"`). Must be stable
     *                 across calls that mean "the same session": it is the key the
     *                 session is registered under, and starting an id that is
     *                 already live **ends the old session first** (see below).
     * @param command  argv to run in the sandbox (e.g. ["bash", "-i"]); when
     *                 empty an interactive login-ish bash is started
     * @param onBytes  called with each raw chunk received, as a Java String built
     *                 from the bytes. Chunks are **not** line-delimited: a chunk
     *                 may hold many control sequences, or half of one.
     * @param onExit   called with the exit code when the session ends
     * @param options  { cols, rows, androidCommands } — initial PTY size
     *                 (default 80x24), and whether to mount Android's system paths
     *                 and put `/system/bin` on the guest's PATH
     *
     * Returns { id, cols, rows, write(text), resize(cols, rows), close(),
     * getOutputStream() }.
     *
     * **Restarting an existing id replaces it.** A session whose creating scope is
     * gone cannot be reattached — its callbacks are dead, and a terminal's screen
     * state dies with the WebView — so the honest behaviour is to end it and start
     * fresh, which is also what keeps "at most one session per id" true.
     */
    /**
     * The argv of a session, as a plain JS array, or null when it cannot be compared.
     *
     * Copied rather than referenced: `mCommand` in the TUI app is the array the launcher parsed, and
     * a later mutation there must not change what an already-running session claims to run.
     */
    /**
     * What an empty command means: an interactive shell.
     *
     * Same value `startInteractive` already falls back to when `command` is null, so a caller that
     * omits the argv and a caller that asks for a shell resolve to the same session rather than
     * fighting over one id.
     */
    var DEFAULT_SESSION_COMMAND = ["/bin/bash", "-i"];

    function normalizedCommand(command) {
        if (command == null) return null;
        if (Object.prototype.toString.call(command) !== "[object Array]") {
            // A single string is a one-element argv, which is what a bare `pi` is.
            return [s(command)];
        }
        var out = [];
        for (var i = 0; i < command.length; i++) out.push(s(command[i]));
        return out;
    }

    /**
     * Whether a running session was started with [wanted] argv.
     *
     * Three answers, not two: a session adopted from `/proc` has no recorded argv, and treating
     * "unknown" as "different" would kill a live shell every time the TUI is re-entered after the
     * app process was reclaimed. Unknown therefore counts as compatible, which is the previous
     * behaviour and the non-destructive one.
     */
    function sessionMatchesCommand(state, wanted) {
        if (state == null) return false;
        var have = state.command;
        var want = normalizedCommand(wanted);
        // Only a session whose own argv is unknown is treated as compatible. That is the orphan
        // case: `attachInteractive` recovered it from `/proc`, where the argv is gone, and killing a
        // live shell because its command cannot be read would be the destructive guess.
        //
        // A caller that passes nothing is **not** unknown — it asked for the default shell. Treating
        // that as "matches anything" was the bug: the TUI re-entered from a launcher that sent no
        // command attached to whatever was running, which is exactly the "it is still bash" report.
        if (have == null) return true;
        if (want == null) want = DEFAULT_SESSION_COMMAND.slice(0);
        if (have.length !== want.length) return false;
        for (var i = 0; i < have.length; i++) {
            if (have[i] !== want[i]) return false;
        }
        return true;
    }

    function startInteractive(ctx, id, command, onBytes, onExit, options) {
        if (typeof onBytes != "function") {
            throw new java.lang.IllegalArgumentException("startInteractive: onBytes must be a function");
        }
        if (typeof onExit != "function") {
            throw new java.lang.IllegalArgumentException("startInteractive: onExit must be a function");
        }
        var sid = s(id);
        if (sid.length == 0) {
            throw new java.lang.IllegalArgumentException("startInteractive: id must be a non-empty string");
        }
        // Replace rather than pile up. This is what stops the leak: without it each
        // Activity entry spawns another tree while the previous one keeps running.
        if (isSessionRunning(sid)) {
            log("session " + sid + " already running; ending it before restart");
            endSession(sid);
        }

        var opts = options || {};
        // 80x24 matches a conventional default. The PTY starts at 0x0 regardless
        // and the command below sets these before the child runs.
        var cols = Number(opts.cols) > 0 ? Number(opts.cols) : 80;
        var rows = Number(opts.rows) > 0 ? Number(opts.rows) : 24;
        // Strict `=== true`: a checkbox that arrives as the string "false" (or as
        // undefined) must not enable mounts, because mounting /data changes what
        // the guest can reach.
        var androidCommands = opts.androidCommands === true;

        // Unique per *process*, not per scope: it tags the OS processes so a later
        // call can find and reap this tree even from a different scope. Derived
        // from a process-wide counter, so it never repeats a marker that a
        // still-running tree owns (a closure-scoped counter restarts at 1 on every
        // Activity entry and would).
        var marker = sid + "-" + sessionSerial();
        /**
         * State shared between this handle and the worker thread.
         *
         * One object, held by reference on both sides, so the worker's writes are
         * visible to the caller. Note this is *not* the same as the handle
         * returned below: that handle is a fresh object exposing methods, and any
         * field added to it after construction would not be what the worker
         * mutates. Keeping the mutable state separate is what makes the accessors
         * below correct.
         *
         * It is also registered process-wide, so the accessors work no matter
         * which scope calls them.
         */
        var state = {
            id: sid,
            marker: marker,
            cols: cols,
            rows: rows,
            /**
             * The argv this session was started with, as a plain JS array.
             *
             * Recorded because a session is not interchangeable with another one: `attachInteractive`
             * used to answer "is something running under this id" and nothing else, so entering the
             * TUI from a launcher that asked for `pi` attached to a shell that was already running —
             * the status bar said `pi` while the screen showed a bash prompt, and only `New`
             * (which forces a replace) actually started pi. Measured exactly that way.
             *
             * `null` for a session adopted from `/proc` after the app process restarted: its argv is
             * not recoverable, and a caller comparing against it must treat that as "unknown" rather
             * than "different".
             */
            // The **resolved** argv, not the raw argument.
            //
            // A caller that passes nothing asked for the default shell, so that is what this session
            // is. Recording `null` instead made the session look like an orphan whose argv is
            // unrecoverable, and a null recorded argv is treated as "compatible with anything" (the
            // orphan rule) — which is how a shell session was adopted by a request for `pi` even
            // after `onNewIntent` delivered the right command.
            command: normalizedCommand(command) || DEFAULT_SESSION_COMMAND.slice(0),
            process: null,
            closed: false,
            /**
             * Set by [endSession] when this session is being torn down.
             *
             * The worker checks it after `start()` returns, which is the window
             * where `endSession` cannot do anything itself: the process does not
             * exist yet, so it carries no marker and the reaper cannot see it.
             * Without this check a session ended microseconds after being
             * requested would spawn anyway and run unreaped.
             */
            cancelled: false,
            /** Raw Java stream; published by the worker once the process exists. */
            outputStream: null,
            ctlHostPath: null,
            ctlGuestPath: null,

            /**
             * Output not yet delivered to a client, and its total size in chars.
             *
             * A Java queue on the shared state, so the reader thread can enqueue
             * without entering any Rhino scope. Bounded by [MAX_BUFFERED_CHARS] so a
             * detached session running something chatty cannot grow the heap.
             */
            queue: new java.util.concurrent.ConcurrentLinkedQueue(),
            queued: new java.util.concurrent.atomic.AtomicInteger(0),
            /**
             * Recent output, kept so a reattaching client can be shown the screen again.
             *
             * The queue above is drained by whichever client is attached and holds nothing for the
             * next one; this holds a bounded tail that `replayTo` pushes on attach. Bounded by
             * [MAX_REPLAY_CHARS].
             */
            replay: new java.util.concurrent.ConcurrentLinkedQueue(),
            replayChars: new java.util.concurrent.atomic.AtomicInteger(0),
            /**
             * Generation counter for the output pump.
             *
             * Bumped on attach **and** detach so at most one pump consumes the queue:
             * without it, a reattach would leave the previous pump running, and the
             * two would split the output between a live client and a dead one.
             */
            pumpGen: new java.util.concurrent.atomic.AtomicInteger(0),
            /**
             * Exit code once the process ends, else null.
             *
             * Written by the worker and read by the pump, so the pump can report the
             * exit to whichever client is attached *then* — rather than the worker
             * calling a callback that belonged to a scope which may already be gone.
             */
            exitCode: new java.util.concurrent.atomic.AtomicReference(null)
        };
        registry().put(sessionKey(sid), state);

        var worker = new JavaAdapter(java.lang.Runnable, {
            run: function () {
                try {
                    // `onBytes` writes raw terminal output, which a progress line would corrupt; this path
                    // gets no download progress. It is reached only after `start()` has staged, so the
                    // download has already happened by the time a session starts.
                    ensureStaged(ctx, null);
                    if (!isStaged(ctx)) {
                        onBytes("\r\n[proot sandbox is not staged]\r\n");
                        onExit(-1);
                        return;
                    }

                    var tmpDir = getInteractiveTmpDir(ctx, marker);
                    // The control FIFO is created and read **by the guest**, so
                    // it must be named by a guest path. The host path
                    // (/data/user/0/...) does not exist inside the proot rootfs
                    // — passing it to `script -c` is why the FIFO never appeared.
                    // `{{HOME}}` is bind-mounted as /root, which is writable in
                    // the guest and private to the app.
                    //
                    // Named from the **marker**, not the session id: two sessions
                    // can legitimately share an id over time, and a name derived
                    // from the id alone would make the second `rm -f ...; mkfifo`
                    // replace the first session's FIFO inode, permanently breaking
                    // its resize. The marker is unique per process.
                    var fifoName = ".ptyctl-" + marker;
                    var ctlGuestPath = "/root/" + fifoName;
                    var ctlHostPath = new java.io.File(getHomeDir(ctx), fifoName);
                    state.ctlGuestPath = ctlGuestPath;
                    state.ctlHostPath = ctlHostPath;
                    state.tmpDir = tmpDir;

                    var argv = buildArgvPrefix(ctx, tmpDir, androidCommands);
                    argv.add(s("/usr/bin/script"));
                    argv.add(s("-qfec"));
                    argv.add(s(buildInnerCommand(ctlGuestPath, command, cols, rows, androidCommands)));
                    argv.add(s("/dev/null"));

                    var pretty = "";
                    for (var i = 0; i < argv.size(); i++) {
                        if (i > 0) pretty += " ";
                        pretty += s(argv.get(i));
                    }
                    log("interactive argv: " + pretty);

                    var pb = buildProcessBuilder(ctx, argv, marker);
                    var proc = pb.start();
                    state.process = proc;
                    // Publish the raw Java stream now: this is what a caller
                    // outside this context should use (see writeInteractive).
                    state.outputStream = proc.getOutputStream();

                    // If the session was ended while this worker was still staging
                    // (the process did not exist, so the reaper could not see it),
                    // tear down what was just spawned rather than leaving it.
                    if (state.cancelled === true) {
                        log("session " + sid + " was ended before it spawned; discarding");
                        try { proc.getOutputStream().close(); } catch (e0) { }
                        reapSession(marker);
                        state.closed = true;
                        return;
                    }

                    // stderr is drained on its own thread. Under `script` almost
                    // everything arrives on stdout (the PTY is the child's stdout
                    // and stderr), but proot's own warnings go to stderr and would
                    // otherwise fill the pipe and block proot.
                    var errThread = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
                        run: function () { pumpRawToQueue(proc.getErrorStream(), state); }
                    }));
                    errThread.setDaemon(true);
                    errThread.start();

                    // Raw byte pump into the session's queue. This is the difference
                    // from drain(): a byte-oriented read returns as soon as *anything*
                    // is available, so partial repaints and newline-free output both
                    // reach the client.
                    //
                    // Deliberately does **not** call `onBytes`: keeping the worker free
                    // of script calls is what lets the process outlive the scope that
                    // created it, so a later attach can take over (see the
                    // output hand-off notes above).
                    pumpRawToQueue(proc.getInputStream(), state);

                    var code = Number(proc.waitFor());
                    state.closed = true;
                    // Record the exit for the pump to report instead of calling
                    // `onExit` here: the callbacks belong to whichever client is
                    // attached, and by now that may be a different scope, or none.
                    state.exitCode.set(code);
                    try { deleteRecursively(fifo); } catch (e) { }
                    // Only clean up if this state is still the registered one: a
                    // restart for the same id would have replaced it, and removing
                    // the newer session's entry would make it unreachable.
                    if (sessionState(sid) === state) registry().remove(sessionKey(sid));
                    // The child exited, but its own children may not have: a killed
                    // or EOF'd `script` can leave `bash` behind. Reap by marker so a
                    // finished session cannot leak processes.
                    reapSession(marker);
                    log("interactive session " + sid + " exited with code " + code);
                } catch (e) {
                    err("interactive session failed: " + e);
                    state.closed = true;
                    try { state.exitCode.set(-1); } catch (e5) { }
                    if (sessionState(sid) === state) registry().remove(sessionKey(sid));
                    try { reapSession(marker); } catch (e3) { }
                    try { offerOutput(state, "\r\n[session failed: " + e + "]\r\n"); } catch (e2) { }
                }
            }
        });
        var t = new java.lang.Thread(worker);
        t.setDaemon(true);
        t.start();

        // Attach this caller as the queue's consumer.
        startPump(state, onBytes, onExit);

        return {
            id: sid,
            marker: marker,
            /** True on handles from [attachInteractive]; false for a fresh start. */
            attached: false,
            cols: cols,
            rows: rows,
            /** Send raw input (keystrokes, pastes) to the PTY. */
            write: function (text) { return writeInteractive(sid, text); },
            /** Resize the PTY; the child sees it as a terminal resize. */
            resize: function (c, r) { return resizeInteractive(sid, c, r); },
            /**
             * End the session, or detach when [detach] is true.
             *
             * Detach stops delivering output to **this** caller but leaves the
             * process running, so a later [attachInteractive] can take over the same
             * process. Anything that means "stop" must use `close(false)`.
             */
            close: function (detach) { return closeInteractive(sid, detach === true); },
            /**
             * The raw Java `OutputStream` for this PTY, or null before the
             * process exists.
             *
             * A live getter, not a snapshot: the worker publishes the stream
             * asynchronously, and a copied field would stay null forever. Exposed
             * so a caller in another Rhino context (or plain JVM code) can write
             * input without invoking `write()` — calling a JS function created in
             * one context while inside another silently does nothing.
             */
            getOutputStream: function () { return getInteractiveOutputStream(sid, 0); }
        };
    }

    /**
     * The shell command string handed to `script -c`.
     *
     * It has two jobs, in order:
     *   1. narrow PATH — `script -c` runs through `/bin/sh`, which starts with a
     *      minimal PATH, so tools like `stty` are not found unless set here;
     *   2. set the initial window size (the PTY starts 0x0), then `exec` the child.
     *
     * It used to have a third: start a FIFO reader that applied later resizes. That reader never
     * ran — it was a `while read` loop in the background, and the `exec` on the next line replaced
     * the shell it belonged to. Measured against a live session: no process in the tree held the
     * FIFO and a write probe blocked (`no reader`), so every resize blocked forever in `open`.
     * Later resizes now go through `SIGWINCH` (see `resizeInteractive`), so [ctlGuestPath] is
     * unused and kept only so the signature stays stable for callers.
     *
     * [androidCommands] chooses the guest PATH. This is the piece that actually
     * makes Android commands usable: the mounts only make the binaries *visible*,
     * while `/system/bin` on PATH is what lets `getprop` resolve by name. Without
     * it the same binary works as `/system/bin/getprop` and fails as `getprop`,
     * which is a confusing way to be "not supported".
     *
     * `exec` matters: without it the child is `bash`'s grandchild, so the exit code and signals
     * belong to the wrapper and a TUI's own exit status is lost.
     */
    function buildInnerCommand(ctlGuestPath, command, cols, rows, androidCommands) {
        var path = "PATH=" + (androidCommands === true ? GUEST_PATH_ANDROID : GUEST_PATH_POSIX);
        var child = (command == null || command.length == 0)
            ? "/bin/bash -i"
            : joinCommand(command);
        // Install the wrappers when asked for, and actively remove them when not.
        // The remove branch is what makes the toggle real: they live in a
        // directory that is already on the POSIX PATH, so a stale set would keep
        // shadowing /system/bin in sessions that never asked for Android commands.
        var wrappers = (androidCommands === true)
            ? androidWrapperSnippet(ANDROID_WRAPPER_GUEST_DIR)
            : androidWrapperCleanupSnippet(ANDROID_WRAPPER_GUEST_DIR);
        return path + "; export PATH;"
            // TERM must be set, or a TUI cannot choose colours or capabilities:
            // ncurses and friends look it up to find the terminal's feature
            // database entry, and with it unset they fall back to `dumb`
            // (no colours, no cursor addressing) or refuse to start.
            //
            // `xterm-256color` because the client really is an xterm.js instance
            // — see the tui app — and it advertises the common 256-colour set.
            // Inherited TERM is respected, since a caller may have a reason.
            + " [ -n \"$TERM\" ] || { TERM=xterm-256color; export TERM; };"
            + " stty rows " + rows + " cols " + cols + " < /dev/tty 2>/dev/null;"
            // No control FIFO and no background reader.
            //
            // Both are gone deliberately. The FIFO's reader was a `while read` loop started here and
            // then destroyed by the `exec` on the next line — measured against a live session, no
            // process in the tree held the FIFO and a write probe blocked (`no reader`). Anything
            // writing to it then blocked forever in `open`, which is unrecoverable from Java and was
            // the actual cause of "blank screen until I press Enter". Repaint and resize now use the
            // PTY (a carriage return for a shell) and `SIGWINCH` (for a TUI) instead.
            + " exec " + child;
    }

    /** Quote an argv array into a single shell-safe command string. */
    function joinCommand(command) {
        var out = "";
        for (var i = 0; i < command.length; i++) {
            if (i > 0) out += " ";
            out += "'" + s(command[i]).replace(/'/g, "'\\''") + "'";
        }
        return out;
    }

    // `drainRaw` was removed here: the interactive reader now feeds
    // [pumpRawToQueue], which does the same 8192-byte buffered read but hands the
    // chunks to a Java queue instead of calling into the script. The doc comment
    // that used to sit above it still applies to that read loop, so it moved with
    // the code:
    //
    //   Each chunk is decoded as UTF-8. A multi-byte character split across two
    //   reads would be mangled by per-chunk decoding; that is acceptable because the
    //   client reassembles with a terminal emulator that resynchronises on the next
    //   escape sequence, and holding a partial decode buffer would add latency to
    //   every keystroke. Documented rather than silently assumed.

    /** Write [text] to the session's PTY. Returns false when the session is gone. */
    function writeInteractive(id, text) {
        var st = sessionState(id);
        if (st == null || st.outputStream == null) return false;
        try {
            // `s(text)` is load-bearing: a string built by JS concatenation is a
            // Rhino ConsString, which has no `getBytes` method — the call throws
            // "can't find function getBytes". Coercing to java.lang.String first
            // is what makes this work. The charset is explicit because the
            // platform default is not guaranteed to be UTF-8 and keystrokes can
            // be non-ASCII.
            st.outputStream.write(new java.lang.String(s(text)).getBytes("UTF-8"));
            st.outputStream.flush();
            return true;
        } catch (e) {
            warn("write to session " + id + " failed: " + e);
            return false;
        }
    }

    /**
     * The raw Java `OutputStream` feeding a session's PTY, or null.
     *
     * Provided so callers that live outside this script's Rhino context (a JVM
     * caller, or a test) can write input without invoking a JS function across
     * contexts. A plain `write(bytes)` on the returned stream is all that is
     * needed; the caller is responsible for encoding.
     *
     * Waits briefly for the stream to appear: the session worker stages the
     * sandbox and spawns the process asynchronously, so immediately after
     * `startInteractive` returns the stream legitimately does not exist yet.
     * Blocking here is safe because callers are not the reader thread (that
     * thread is the one publishing it). Returns null if the session never
     * starts.
     */
    function getInteractiveOutputStream(id, timeoutMs) {
        var limit = timeoutMs == null ? 30000 : Number(timeoutMs);
        var waited = 0;
        for (;;) {
            var st = sessionState(id);
            if (st == null) return null;
            if (st.outputStream != null) return st.outputStream;
            if (st.closed) return null;
            // limit <= 0 means "one non-blocking look", which is what the
            // handle's getOutputStream() needs: it must never sleep while called
            // from a UI callback.
            if (limit <= 0 || waited >= limit) return null;
            java.lang.Thread.sleep(50);
            waited += 50;
        }
    }

    /**
     * Resize the PTY by writing "ROWS COLS" into the control FIFO.
     *
     * A FIFO write blocks until a reader is attached, and the in-session reader
     * only starts once `script` has spawned the shell. So the write happens on a
     * short-lived thread: blocking the caller (a UI callback) for however long
     * the session takes to boot would freeze the terminal. A resize that arrives
     * before the reader exists is therefore applied late rather than lost —
     * acceptable because the initial size is already correct via `stty` above.
     */
    function resizeInteractive(id, cols, rows) {
        var st = sessionState(id);
        if (st == null) return false;
        var c = Number(cols), r = Number(rows);
        if (!(c > 0) || !(r > 0)) return false;
        st.cols = c;
        st.rows = r;

        // The size is recorded, and the program is asked to notice it by a **signal**.
        //
        // This used to write two numbers into the guest's control FIFO, whose reader is a
        // `while read` loop. That loop does not exist: measured with a write probe against a live
        // session, `RESULT: no reader (the write is still blocked)`, and no process in the tree held
        // the FIFO at all. Writing therefore blocked forever in `open` — unrecoverable, because Java
        // has no non-blocking `open` for a FIFO and a daemon thread parked there cannot be
        // interrupted, so every repaint and resize after the first wedged.
        //
        // `SIGWINCH` is what a resized terminal actually delivers, and it needs no reader and cannot
        // block. A shell reprints its prompt on it only when the size really changed, which is
        // correct here: this is a genuine resize.
        if (!signalRepaint(st)) {
            log("resize(" + id + "): recorded " + r + "x" + c + " but the signal did not reach it");
            return false;
        }
        log("resize(" + id + "): " + r + "x" + c);
        return true;
    }

    /**
     * End (or detach from) a session.
     *
     * [detach] leaves the process running, which is what an Activity teardown
     * wants: rotating the device must not kill a running TUI. It only drops the
     * registration; a later `startInteractive` with the same id will end the tree
     * it left behind, so detaching does not strand processes forever.
     *
     * Without [detach] the whole tree is torn down by [endSession] — graceful EOF
     * first, then a marker-based reap. This previously called
     * `Process.destroy()`, which **does not stop anything**: it is SIGTERM, and
     * proot ignores it (measured — the proot process survived). That is why
     * repeated Activity entries accumulated live sandboxes.
     */
    function closeInteractive(id, detach) {
        return closeSession(id, detach);
    }

    /**
     * Detach from a session: stop delivering to the caller, leave it running.
     *
     * The registration is **kept**, deliberately. Dropping it looks tidy and is
     * wrong: the tree is still alive, and `isSessionRunning` would then report
     * "nothing running", so the next `startInteractive` with the same id would
     * spawn a second tree beside the first. That is exactly how the leak survived
     * the first fix — the TUI app detaches on every `onDestroy`, so every
     * re-entry added a tree (measured: markers `tui-1` .. `tui-4` and four live
     * proot trees).
     *
     * Keeping the entry is also what makes reattaching possible: it retains the
     * process, the input stream and the buffered output, so a later
     * [attachInteractive] can take the same terminal over.
     *
     * The pump is stopped here, because its callbacks belong to a scope that is
     * about to be destroyed; leaving it running would consume the queue and discard
     * the bytes into a dead scope.
     */
    function detachSession(id) {
        var st = sessionState(id);
        if (st == null) return false;
        st.detached = true;
        // Invalidate the current pump so it stops and leaves the queue intact for
        // whoever attaches next.
        st.pumpGen.incrementAndGet();
        log("session " + id + " detached (still running, " + st.queued.get() + " chars buffered)");
        return true;
    }

    /**
     * Take over a session that is still running and return a fresh handle.
     *
     * This is the "come back to the terminal you left" path. Only the **display** was
     * lost when the previous client went away — the process and everything in it
     * (unsubmitted input included) are untouched — so attaching drains output that
     * accumulated while nobody was listening and then forces a repaint.
     *
     * Returns null when there is nothing to attach to, which is the caller's signal
     * to start a new session instead:
     *   - no session registered under [id], or
     *   - the process has exited (on its own, or reaped by the system).
     *
     * Scrollback from before the detach is **not** recoverable: a terminal emulator
     * keeps that history in the *client*, and the client is what was destroyed. What
     * comes back is the program's current screen, which is what matters for an
     * unfinished prompt.
     */
    function attachInteractive(id, onBytes, onExit, options, command) {
        if (typeof onBytes != "function") {
            throw new java.lang.IllegalArgumentException("attachInteractive: onBytes must be a function");
        }
        if (typeof onExit != "function") {
            throw new java.lang.IllegalArgumentException("attachInteractive: onExit must be a function");
        }
        var sid = s(id);
        var st = sessionState(sid);
        // Why the outcome is logged in one line: this path failed silently for a
        // while, and "nothing to attach" is indistinguishable from "attached but the
        // repaint did nothing" without it. One line naming the decision and the
        // reason is what made the two real bugs (a dead-scope reader, and the
        // registry dying with the app process) visible instead of guesswork.
        var why;
        // The registry is a cache, not the truth. If it has nothing (this app process
        // was restarted while the sandbox kept running), look in /proc for a tree
        // carrying a session marker and adopt it. Without this, a detached session
        // becomes unreachable the moment Android reclaims the app process, and the
        // user silently gets a second terminal instead of the one they left.
        if (st == null) {
            // Adopt only a tree that belongs to **this** id.
            //
            // `findOrphanedSessions` scans every process carrying a session marker and knows nothing
            // about ids — before this filter, asking for `tui-pi` adopted the live `tui-bash-i` tree
            // and registered it under `tui-pi`. The caller then saw "attached" for a session that was
            // never started, no new process appeared, and the bash prompt showed up under the pi
            // label; the real bug only became visible by counting proot trees (2 before and after).
            //
            // The marker is `<id>-<serial>` (see `startInteractive`), so an id match is a prefix
            // match on the marker followed by `-`, which also keeps `tui-bash-i` from matching
            // `tui-bash-i-something`.
            var orphans = findOrphanedSessions();
            var mine = [];
            for (var oi = 0; oi < orphans.length; oi++) {
                var mk = s(orphans[oi].marker);
                if (mk === sid || mk.indexOf(sid + "-") === 0) mine.push(orphans[oi]);
            }
            if (mine.length > 0) {
                var newest = mine[mine.length - 1];
                st = recoverOrphanState(sid, newest);
                registry().put(sessionKey(sid), st);
                why = "adopted orphan " + newest.marker + " found in /proc";
            } else if (orphans.length > 0) {
                why = "no registered session; " + orphans.length + " orphan(s) in /proc belong to "
                    + "other ids";
            } else {
                why = "no registered session and no orphan in /proc";
            }
        } else if (st.cancelled === true) {
            why = "registered session was cancelled";
            st = null;
        } else if (st.process != null && !st.process.isAlive()) {
            why = "registered session's process has exited";
            st = null;
        } else {
            why = "registered session is live (marker " + st.marker + ")";
        }

        if (st == null) {
            log("attach(" + sid + "): declined - " + why);
            return null;
        }

        // A live session is only attachable if it is running **what the caller asked for**.
        //
        // Without this check the TUI re-entered from a launcher that wanted `pi` attached to a shell
        // that was already running: the status bar said `pi`, the screen showed a bash prompt, and
        // only `New` (which forces a replace) actually started pi. The session is still fine — it is
        // just not the one asked for — so this declines and lets the caller start a new one, which
        // `startInteractive` does by ending the old session first.
        // No `command != null` guard here.
        //
        // That guard is what kept the reported bug alive: a launcher that passes no command sends
        // null, the comparison was skipped entirely, and the TUI attached to whatever was already
        // running — "I opened pi and got bash" in the case where the launcher was the bare-terminal
        // path. `sessionMatchesCommand` now resolves null to the default shell itself, so the only
        // session it will adopt is one that is actually a shell.
        if (!sessionMatchesCommand(st, command)) {
            // Report the resolved default, not the raw `null`: "null was asked for" is not what the
            // caller did and reads like a bug in this file rather than a mismatch.
            var wanted = normalizedCommand(command);
            if (wanted == null) wanted = DEFAULT_SESSION_COMMAND.slice(0);
            log("attach(" + sid + "): declined - running " + JSON.stringify(st.command)
                + " but " + JSON.stringify(wanted) + " was asked for");
            return null;
        }

        var opts = options || {};
        if (Number(opts.cols) > 0) st.cols = Number(opts.cols);
        if (Number(opts.rows) > 0) st.rows = Number(opts.rows);
        st.detached = false;

        // Re-resolve the PTY's stdin for **this** attachment.
        //
        // `state.outputStream` is the `Process` stream captured when the session was created. The
        // previous client's `close()` tears it down, and writing to a closed stream fails silently —
        // measured: the repaint nudge reported success while nothing reached the shell, because the
        // stream was dead. Writing a line to the same process's fd 0 through `/proc` **did** work
        // (`echo HELLO` appeared on screen), which is what identified the stream as the problem
        // rather than the shell.
        //
        // `findStdinOfTree` resolves the live fd by marker, so it is correct after any detach.
        var refreshed = findStdinOfTree(s(st.marker));
        if (refreshed != null) {
            st.outputStream = refreshed;
        } else {
            log("attach(" + sid + "): could not re-resolve stdin; input may be dead");
        }

        // Replacement, not addition: the generation bump retires any previous pump
        // so output cannot be split between this client and a dead one.
        st.pumpGen.incrementAndGet();
        startPump(st, onBytes, onExit);
        log("attach(" + sid + "): accepted - " + why
            + "; " + st.queued.get() + " chars buffered");

        // Show the new client the screen it is rejoining.
        //
        // This — not a signal and not a keystroke — is what actually restores the display. A
        // terminal's screen lives in the *client*, and the client was destroyed with its Activity,
        // so the only record is the output stream itself. Every attempt to make the program redraw
        // was measured failing: `SIGWINCH` produced zero bytes for a shell and for pi alike (both
        // repaint only on a real size change), the control FIFO has no reader to receive a size
        // change, and a carriage return is submitted input for a TUI.
        //
        // Replaying the tail needs no cooperation from the program and works for anything: xterm.js
        // interprets the same escape sequences again and ends up on the same screen.
        replayTo(st, onBytes);

        // No "ask the program to redraw" step: `replayTo` above already rebuilt the screen from the
        // bytes this session produced, which is the only thing that works for *both* a shell and a
        // full-screen TUI (measured — see `replayTo`). A signal or a keystroke in addition would only
        // add a redraw the client cannot see: the pump that would carry it is the same one, and the
        // screen is already correct.

        return {
            id: sid,
            marker: st.marker,
            attached: true,
            cols: st.cols,
            rows: st.rows,
            write: function (text) { return writeInteractive(sid, text); },
            resize: function (c, r) { return resizeInteractive(sid, c, r); },
            close: function (detach) { return closeInteractive(sid, detach === true); },
            getOutputStream: function () { return getInteractiveOutputStream(sid, 0); }
        };
    }

    /** [closeInteractive]'s implementation, shared with the id-restart path. */
    function closeSession(id, detach) {
        if (detach) return detachSession(id);
        return endSession(id);
    }

    return {
        ensureStaged: ensureStaged,
        isStaged: isStaged,
        isFullyStaged: isFullyStaged,
        isRunning: isRunning,
        stop: stop,
        start: start,
        runOnce: runOnce,
        startInteractive: startInteractive,
        attachInteractive: attachInteractive,
        getInteractiveOutputStream: getInteractiveOutputStream,
        isSessionRunning: isSessionRunning,
        endSession: endSession,
        closeSession: closeSession,
        reapSession: reapSession,
        getHomeDir: getHomeDir,
        getProotDir: getProotDir,
        getAssetRoot: getAssetRoot,
        // Exported because it is a contract, not an implementation detail: an operator needs to know where
        // the sandbox image comes from, and a test asserts that it is HTTPS and that nothing re-packages the
        // tarball. A re-packaged rootfs would silently add 27 MB back to the APK.
        ROOTFS_URL: ROOTFS_URL,
        PROOT_URL: PROOT_URL
    };
})();
