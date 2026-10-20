// TarHelper.js
// Extract a `.tar.gz` (the Linux rootfs) using only the JDK's GZIPInputStream
// plus a small pure-JS tar reader. No commons-compress dependency **in this file**.
//
// This used to claim "the proot Hummer app stays free of external dex libraries",
// which was true when written but stopped being true later: `NodeBootstrap.js` moved
// into this same app (with the pi app) and it *does* use commons-compress —
// `TarArchiveInputStream` — to unpack the Node tarball. That is unremarkable on this
// branch, where the library is an ordinary Gradle `implementation` dependency compiled
// into the APK's own dex; what it would have cost on the old branch was a prebuilt
// `.dex` shipped as an app asset. Keeping the two extractors separate is still
// deliberate: this one runs *to create* the sandbox, so it must not depend on anything
// the sandbox provides.
//
// Why not shell out to `tar`: the sandbox is not usable until this extraction has
// produced it, so it cannot be the extractor. And `Runtime.exec("tar")` is not
// available on Android.

var TarHelper = (function () {

    var TAG = "TarHelper";

    /** 512-byte tar block size. */
    var BLOCK = 512;

    function log(msg) {
        Packages.android.util.Log.d(TAG, msg);
    }

    function warn(msg) {
        Packages.android.util.Log.w(TAG, msg);
    }

    /**
     * Read exactly [len] bytes, or null at clean EOF.
     *
     * [len] is coerced to a strict integer: Rhino hands back doubles from
     * `Math.min`, and a non-integral length silently breaks both the array
     * allocation and `InputStream.read(buf, off, len)`.
     */
    function readFully(input, len) {
        var want = toInt(len);
        var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, want);
        var off = 0;
        while (off < want) {
            var n = input.read(buf, off, want - off);
            if (n < 0) {
                if (off == 0) return null;
                throw new java.io.EOFException("truncated stream: wanted " + want + ", got " + off);
            }
            off += n;
        }
        return buf;
    }

    /** Coerce to a plain 32-bit integer (JS numbers are doubles). */
    function toInt(v) {
        return v < 0 ? Math.ceil(v) : Math.floor(v);
    }

    /** True when the 512-byte block is all zeroes (end-of-archive marker). */
    function isZeroBlock(block) {
        for (var i = 0; i < BLOCK; i++) {
            if (block[i] != 0) return false;
        }
        return true;
    }

    /**
     * Decode a NUL-terminated ASCII string from [block] at [off], up to [len].
     * Returns "" when the field is empty.
     */
    function readString(block, off, len) {
        var chars = [];
        for (var i = 0; i < len; i++) {
            var b = block[off + i] & 0xff;
            if (b == 0) break;
            chars.push(String.fromCharCode(b));
        }
        return chars.join("");
    }

    /**
     * Decode a tar numeric field: octal ASCII, possibly space/NUL padded.
     *
     * GNU tar writes base-256 for large values, signalled by the high bit of the
     * first byte; base-256 encoding is handled because a rootfs can contain files
     * above the 8 GiB octal limit only in theory, but some archives use it for
     * timestamps and negative values.
     */
    function readNumber(block, off, len) {
        var first = block[off] & 0xff;
        if ((first & 0x80) != 0) {
            // base-256
            var value = 0;
            for (var i = 0; i < len; i++) {
                value = value * 256 + (block[off + i] & 0xff);
            }
            // Two's complement over (len*8) bits.
            var bits = len * 8;
            var signBit = Math.pow(2, bits - 1);
            if (value >= signBit) value -= Math.pow(2, bits);
            return value;
        }
        var s = readString(block, off, len).replace(/[\s\u0000]/g, "");
        if (s.length == 0) return 0;
        // Parse the octal by hand rather than with parseInt: parseInt on a long
        // octal string is fine here, but doing it digit-by-digit keeps the value
        // an exact small integer and avoids any radix/precision surprises for the
        // 12-digit size field.
        var parsed = 0;
        for (var k = 0; k < s.length; k++) {
            var d = s.charCodeAt(k) - 48;             // '0'
            if (d < 0 || d > 7) return parsed;        // stop at trailing junk
            parsed = parsed * 8 + d;
        }
        return parsed;
    }

    /**
     * Apply the mode bits from the tar header to [file].
     *
     * This matters: proot refuses to run a rootfs whose `/bin/bash` is not
     * executable, and Android has no umask-based preservation of the archived
     * mode. Only the execute bits are honoured — write bits are left to the
     * filesystem, so extraction cannot make files read-only and break later
     * package installs inside the sandbox.
     */
    function applyMode(file, mode) {
        var ownerExec = (mode & 0x40) != 0;
        var groupExec = (mode & 0x08) != 0;
        var otherExec = (mode & 0x01) != 0;
        if (ownerExec || groupExec || otherExec) {
            file.setExecutable(true, false);
        }
    }

    /** True for entry types that carry a file body (regular file, or GNU long name). */
    function isRegular(typeFlag) {
        // '0' or NUL = regular file; '7' = contiguous (treat as regular).
        return typeFlag == "0" || typeFlag == "" || typeFlag == "\u0000" || typeFlag == "7";
    }

    /**
     * Extract the gzipped tar stream [inputStream] into [destDir].
     *
     * Supports the entry types a rootfs actually contains: directories,
     * regular files, symlinks, and hardlinks, plus the GNU long-name/long-link
     * extensions. Device nodes and FIFOs are skipped (creating them needs root
     * and proot emulates them anyway).
     *
     * @return a summary string, for logging by the caller.
     */
    function extract(inputStream, destDir) {
        var gz = new java.util.zip.GZIPInputStream(
            new java.io.BufferedInputStream(inputStream, 65536), 65536);
        var files = 0, dirs = 0, links = 0, skipped = 0;

        var pendingLongName = null;
        var pendingLongLink = null;
        var header = null;

        try {
            while (true) {
                header = readFully(gz, BLOCK);
                if (header == null) break;               // clean EOF
                if (isZeroBlock(header)) {               // end-of-archive
                    break;
                }

                var name = readString(header, 0, 100);
                var mode = readNumber(header, 100, 8);
                var size = readNumber(header, 124, 12);
                var typeFlag = readString(header, 156, 1);
                var linkName = readString(header, 157, 100);

                // ustar prefix field extends the name for paths > 100 chars.
                var prefix = readString(header, 345, 155);
                if (prefix.length > 0) {
                    name = prefix + "/" + name;
                }
                if (pendingLongName != null) {
                    name = pendingLongName;
                    pendingLongName = null;
                }
                if (pendingLongLink != null) {
                    linkName = pendingLongLink;
                    pendingLongLink = null;
                }

                // Body length, rounded up to a whole number of blocks.
                var bodyBlocks = Math.floor((toInt(size) + BLOCK - 1) / BLOCK);

                if (typeFlag == "L") {                   // GNU long name
                    var nb = readFully(gz, bodyBlocks * BLOCK);
                    pendingLongName = readString(nb, 0, size);
                    continue;
                }
                if (typeFlag == "K") {                   // GNU long link name
                    var kb = readFully(gz, bodyBlocks * BLOCK);
                    pendingLongLink = readString(kb, 0, size);
                    continue;
                }

                // Reject absolute paths and `..` traversal: the archive is trusted
                // (we build it), but a wrong join would silently write outside the
                // rootfs and corrupt the app's private storage.
                var rel = name.replace(/^\.\//, "");
                if (rel.length > 0 && (rel.charAt(0) == "/" || rel.indexOf("..") >= 0)) {
                    warn("skipping unsafe entry: " + rel);
                    skipped++;
                    if (bodyBlocks > 0) readFully(gz, bodyBlocks * BLOCK);
                    continue;
                }

                var target = rel.length == 0 ? destDir : new java.io.File(destDir, rel);

                if (typeFlag == "5") {                   // directory
                    target.mkdirs();
                    applyMode(target, mode);
                    dirs++;
                    continue;
                }
                if (typeFlag == "2") {                   // symlink
                    target.getParentFile().mkdirs();
                    deleteIfExists(target);
                    try {
                        java.nio.file.Files.createSymbolicLink(
                            target.toPath(), java.nio.file.Paths.get(linkName));
                        links++;
                    } catch (e) {
                        // Some filesystems refuse symlinks; fall back to a copy of
                        // the link target if it already exists, else skip.
                        var alt = new java.io.File(target.getParentFile(), linkName);
                        if (alt.exists()) {
                            java.nio.file.Files.copy(
                                alt.toPath(), target.toPath(),
                                java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                            links++;
                        } else {
                            skipped++;
                        }
                    }
                    continue;
                }
                if (typeFlag == "1") {                   // hardlink
                    target.getParentFile().mkdirs();
                    deleteIfExists(target);
                    var src = new java.io.File(destDir, linkName.replace(/^\.\//, ""));
                    if (src.exists()) {
                        java.nio.file.Files.copy(
                            src.toPath(), target.toPath(),
                            java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                        links++;
                    } else {
                        // Forward reference: GNU tar allows it, we do not. Skipping
                        // is safe for a rootfs because the real file also appears.
                        skipped++;
                    }
                    continue;
                }
                if (!isRegular(typeFlag)) {              // char/block/fifo: skip body
                    skipped++;
                    if (bodyBlocks > 0) readFully(gz, bodyBlocks * BLOCK);
                    continue;
                }

                // Regular file. Write in fixed-size chunks; every length passed to
                // the JDK must be a real integer, so Math.min's double is floored.
                target.getParentFile().mkdirs();
                var out = new java.io.FileOutputStream(target);
                try {
                    var remaining = toInt(size);
                    while (remaining > 0) {
                        var chunk = remaining < 65536 ? remaining : 65536;
                        var data = readFully(gz, chunk);
                        if (data == null) {
                            throw new java.io.EOFException("truncated file body: " + target.getName());
                        }
                        out.write(data, 0, chunk);
                        remaining -= chunk;
                    }
                } finally {
                    out.close();
                }
                // Consume the block padding after the body.
                var pad = toInt(bodyBlocks * BLOCK - size);
                if (pad > 0) readFully(gz, pad);

                applyMode(target, mode);
                files++;
            }
        } finally {
            try { gz.close(); } catch (e) { }
        }

        var summary = "files=" + files + " dirs=" + dirs + " links=" + links + " skipped=" + skipped;
        log("extracted rootfs: " + summary);
        return summary;
    }

    function deleteIfExists(file) {
        if (file.exists() && !file.delete()) {
            warn("cannot replace existing path: " + file.getAbsolutePath());
        }
    }

    return {
        extract: extract
    };
})();
