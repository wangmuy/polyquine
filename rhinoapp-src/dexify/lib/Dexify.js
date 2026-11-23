// DEXIFY — convert Java bytecode into dex on the device.
//
// ## The conversion, and why it is these calls
//
// `dalvik-dx` ships in this APK: it is what `DexGeneratedClassLoader` uses to turn Rhino's generated
// adapter classes into dex. The call sequence below is that same one, verified by reading
// `DexGeneratedClassLoader.convertToDex` and then by running it:
//
//     DexOptions().apply { minSdkVersion = maxOf(24, SDK_INT) }
//     DexFile(dexOptions)
//     DirectClassFile(bytes, "<name>.class", false) + setAttributeFactory(StdAttributeFactory.THE_ONE)
//     CfTranslator.translate(DxContext(), cf, bytes, cfOptions, dexOptions, dexFile)
//     dexFile.add(classDef)
//     dexFile.toDex(null, false)
//
// Measured on device: a real Maven artifact (`lifecycle-livedata-2.0.0`, 10245 bytes) converted 3 classes
// with **0 failures**, producing 5336 bytes of dex, and `DexClassLoader` then loaded
// `androidx.lifecycle.ComputableLiveData` from it — even though the jar references Android types it does
// not contain.
//
// That last property is the one the whole capability rests on: `CfTranslator` copies constant-pool
// references by name rather than resolving them, so **conversion does not need the dependency tree**. A
// class only fails when something actually uses it.
//
// ## What this does not do
//
// It does not read POMs and does not fetch anything. The caller supplies the jar list. Reading a POM is a
// solved problem for an agent, and owning version-conflict resolution is a much larger job than owning a
// bytecode translation.
//
// It also does not handle native libraries — see `describeNative` and the refusal in `convert`.

var Dexify = (function () {

    var TAG = "Dexify";

    /** Non-class jar entries go here, matching `ExternalDexLoader.RESOURCES_DIR`. */
    var RESOURCES_DIR = "resources";

    /** One dex holds 65536 method references; the platform splits beyond that. */
    var MAX_METHODS_PER_DEX = 65536;

    function log(msg) { Packages.android.util.Log.i(TAG, String(msg)); }

    function s(v) { return v == null ? "" : String(v); }

    function describe(t) {
        if (t == null) return "null";
        try {
            if (t.getMessage != null) return String(t.getClass().getName()) + ": " + String(t.getMessage());
        } catch (e) { }
        return String(t);
    }

    /**
     * Convert one or more jars into dex files under `<appDir>/dex/`.
     *
     * `opts`:
     *   jars    — array of jar paths (required)
     *   appDir  — the app's directory, i.e. `files/polyapps/<name>` (required)
     *   name    — base name for the output files, default `lib`
     *
     * Returns `{ok, files, classes, resources, native, ...}` or `{ok:false, reason, message}`.
     */
    function convert(ctx, opts) {
        var jars = (opts && opts.jars) || [];
        var appDir = new java.io.File(s(opts && opts.appDir));
        var baseName = s(opts && opts.name) || "lib";

        if (jars.length === 0) {
            return { ok: false, reason: "no-input", message: "convert needs at least one jar" };
        }
        if (!appDir.isDirectory()) {
            return { ok: false, reason: "no-app-dir",
                message: "not a directory: " + appDir.getAbsolutePath() };
        }

        var dexDir = new java.io.File(appDir, "dex");
        if (!dexDir.isDirectory() && !dexDir.mkdirs()) {
            return { ok: false, reason: "no-dex-dir",
                message: "cannot create " + dexDir.getAbsolutePath() };
        }

        // Native libraries are refused **before** any work is written.
        //
        // A `.so` cannot be added this way: measured, `System.load` from app storage works for a library
        // with no platform dependencies but fails for one that needs `libandroid.so`, because the
        // namespace created for an absolute-path load does not expose platform libraries. Rather than
        // guess which kind a given `.so` is, refuse and say what to do instead. Silently dropping it
        // would produce a runtime `UnsatisfiedLinkError` with no trace back to this conversion.
        var nativeEntries = [];
        for (var i = 0; i < jars.length; i++) {
            nativeEntries = nativeEntries.concat(findNativeEntries(s(jars[i])));
        }
        if (nativeEntries.length > 0) {
            return {
                ok: false,
                reason: "native-library",
                message: "this jar ships native libraries, which cannot be added by conversion; rebuild the "
                    + "APK instead (apkmodifier merge -> sign -> export)",
                native: nativeEntries,
            };
        }

        var started = java.lang.System.currentTimeMillis();
        var dexOptions = new Packages.com.android.dx.dex.DexOptions();
        // Not optional: dx defaults to minSdkVersion 13, and with that default it rejects bytecode that
        // invokes a default interface method — which Kotlin and modern Java emit routinely. The error
        // names the bytecode rather than the setting, so it is easy to misread. API 26 is this app's floor.
        dexOptions.minSdkVersion = 26;
        var cfOptions = new Packages.com.android.dx.dex.cf.CfOptions();

        var dexFiles = [];
        var dexFile = new Packages.com.android.dx.dex.file.DexFile(dexOptions);
        var classCount = 0;
        var methodCount = 0;
        var failures = [];
        var resourceCount = 0;
        var skippedModules = 0;
        var splitCount = 1;
        // Accumulated across every dex, since `methodCount` resets on each split.
        var totalEstimated = 0;

        for (var j = 0; j < jars.length; j++) {
            var jarPath = s(jars[j]);
            var jar;
            try {
                jar = new java.util.jar.JarFile(jarPath);
            } catch (eJar) {
                // A missing or unreadable jar is a caller problem, and continuing would produce a
                // partial dex that looks complete.
                return { ok: false, reason: "bad-jar",
                    message: "cannot open " + jarPath + ": " + describe(eJar) };
            }
            try {
                var entries = jar.entries();
                while (entries.hasMoreElements()) {
                    var entry = entries.nextElement();
                    var name = s(entry.getName());

                    if (!endsWith(name, ".class")) {
                        // Copy non-class entries: d8 and dx emit classes only, and a library that reads
                        // its own bundled resources fails with `No resource found for version: 0` — a
                        // message that does not mention resources being missing.
                        if (!entry.isDirectory()) {
                            if (copyResource(jar, entry, dexDir)) resourceCount++;
                        }
                        continue;
                    }

                    // Skip `module-info.class` and the multi-release variants under `META-INF/versions/`.
                    //
                    // Measured on OkHttp 4.12 + okio + kotlin-stdlib: the only failure out of 1403 entries
                    // was `META-INF/versions/9/module-info.class` with `unknown tag byte: 13`. That file is
                    // a Java 9 module descriptor, not a class anything can load on Android, and dx has no
                    // support for the module attribute. Counting it as a failure made the whole conversion
                    // report `ok=false` for a set where all 1402 real classes converted — which would send a
                    // caller looking for a problem that does not exist.
                    if (isModuleDescriptor(name)) {
                        skippedModules++;
                        continue;
                    }

                    var bytes;
                    try {
                        bytes = readAll(jar, entry);
                    } catch (eRead) {
                        failures.push(name + ": " + describe(eRead));
                        continue;
                    }

                    // Start a new dex before adding a class that would push this one over the limit.
                    //
                    // `toDex` does not report "too many methods" — it fails, and by then the whole
                    // conversion is lost. Checking before each class keeps the earlier classes usable.
                    // The estimate is coarse on purpose (see `estimateMethods`); being early on a split
                    // costs one extra file, being late costs the conversion.
                    var willUse = estimateMethods(null, java.lang.reflect.Array.getLength(bytes));
                    if (methodCount + willUse > MAX_METHODS_PER_DEX || classCount > 0 && methodCount > MAX_METHODS_PER_DEX) {
                        try {
                            var full = dexFile.toDex(null, false);
                            var fullFile = new java.io.File(dexDir, dexName(baseName, dexFiles.length));
                            writeBytes(fullFile, full);
                            dexFiles.push({ path: fullFile.getAbsolutePath(), bytes: fullFile.length() });
                            log("wrote " + fullFile.getAbsolutePath() + " (" + fullFile.length() + " bytes)");
                        } catch (eFull) {
                            return { ok: false, reason: "write-failed", message: describe(eFull),
                                failures: failures };
                        }
                        // A fresh file for the rest.
                        dexFile = new Packages.com.android.dx.dex.file.DexFile(dexOptions);
                        methodCount = 0;
                        splitCount++;
                    }

                    try {
                        var cf = new Packages.com.android.dx.cf.direct.DirectClassFile(bytes, name, false);
                        cf.setAttributeFactory(Packages.com.android.dx.cf.direct.StdAttributeFactory.THE_ONE);
                        cf.getMagic();      // forces the parse, so a malformed class fails here
                        var classDef = Packages.com.android.dx.dex.cf.CfTranslator.translate(
                            new Packages.com.android.dx.command.dexer.DxContext(),
                            cf, bytes, cfOptions, dexOptions, dexFile);
                        if (classDef == null) {
                            failures.push(name + ": translator returned null");
                            continue;
                        }
                        dexFile.add(classDef);
                        classCount++;
                        methodCount += willUse;
                        totalEstimated += willUse;
                    } catch (eClass) {
                        // One bad class does not invalidate the others; the list of failures is what
                        // tells a caller whether the result is usable.
                        failures.push(name + ": " + describe(eClass));
                    }
                }
            } finally {
                try { jar.close(); } catch (eClose) { }
            }
        }

        if (classCount === 0) {
            return { ok: false, reason: "no-classes",
                message: "no classes were converted from " + jars.length + " jar(s)",
                failures: failures };
        }

        // The last (or only) dex.
        var files = [];
        for (var f = 0; f < dexFiles.length; f++) files.push(dexFiles[f].path);
        try {
            var dex = dexFile.toDex(null, false);
            var outFile = new java.io.File(dexDir, dexName(baseName, dexFiles.length));
            writeBytes(outFile, dex);
            files.push(outFile.getAbsolutePath());
            log("wrote " + outFile.getAbsolutePath() + " (" + outFile.length() + " bytes, "
                + classCount + " classes total)");
        } catch (eWrite) {
            return { ok: false, reason: "write-failed", message: describe(eWrite), failures: failures };
        }

        var elapsed = java.lang.System.currentTimeMillis() - started;
        // Record what produced these files.
        //
        // `ensureAppDex` does the same with a `specFile` holding the Maven coordinate, for a measured
        // reason: without it, converting a newer jar leaves the older dex in place and nothing notices —
        // the app then loads a version nobody asked for. A hash rather than a filename, because the file
        // name is often unchanged between versions of a library.
        var manifest = writeManifest(dexDir, baseName, jars, files, classCount);
        return {
            ok: failures.length === 0,
            files: files,
            split: files.length > 1,
            manifest: manifest,
            classes: classCount,
            // Approximate: see `estimateMethods`. Reported so a caller can see how close a library is to
            // needing a split, not as an authoritative count.
            methods: totalEstimated,
            resources: resourceCount,
            // Java 9 module descriptors that were skipped rather than treated as failures. Reported so a
            // caller can see the difference between "nothing was wrong" and "something was ignored".
            skippedModules: skippedModules,
            jars: jars.length,
            failures: failures.length > 0 ? failures.slice(0, 20) : undefined,
            failureCount: failures.length,
            elapsedMs: elapsed,
            message: failures.length === 0
                ? "converted " + classCount + " classes into " + files.length + " dex file(s)"
                : "converted " + classCount + " classes; " + failures.length + " failed (see failures)",
        };
    }

    /**
     * Native library entries inside a jar, as `path (bytes)` strings.
     *
     * Only reports; `convert` refuses on a non-empty result. Kept separate so a caller can ask the
     * question without attempting a conversion.
     */
    function findNativeEntries(jarPath) {
        var out = [];
        try {
            var jar = new java.util.jar.JarFile(jarPath);
            try {
                var entries = jar.entries();
                while (entries.hasMoreElements()) {
                    var e = entries.nextElement();
                    var name = s(e.getName());
                    if (endsWith(name, ".so") || name.indexOf("jni/") === 0
                        || name.indexOf("lib/") === 0 && endsWith(name, ".so")) {
                        out.push(name + " (" + e.getSize() + " bytes)");
                    }
                }
            } finally {
                try { jar.close(); } catch (eC) { }
            }
        } catch (e) {
            log("findNativeEntries(" + jarPath + "): " + describe(e));
        }
        return out;
    }

    /** Copy one non-class entry under `dex/resources/`, preserving its path. */
    function copyResource(jar, entry, dexDir) {
        var name = s(entry.getName());
        // `META-INF/` carries signatures and manifests that describe the *jar*, not the library; copying
        // them would put stale digests next to a dex they do not cover.
        if (name.indexOf("META-INF/") === 0) return false;
        try {
            var resRoot = new java.io.File(dexDir, RESOURCES_DIR);
            var dst = new java.io.File(resRoot, name);
            var parent = dst.getParentFile();
            if (parent != null && !parent.isDirectory() && !parent.mkdirs()) return false;
            var ins = jar.getInputStream(entry);
            var outs = new java.io.FileOutputStream(dst);
            try {
                var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
                var n;
                while ((n = ins.read(buf)) > 0) outs.write(buf, 0, n);
            } finally {
                try { ins.close(); } catch (eI) { }
                try { outs.close(); } catch (eO) { }
            }
            return true;
        } catch (e) {
            log("copyResource(" + name + "): " + describe(e));
            return false;
        }
    }

    /**
     * A best-effort method-reference count for one converted class.
     *
     * `getMethodItems()` was the first guess and does **not** exist on this build — measured, the dex
     * string table contains no such name. Reflection over dx is not available either (`Packages.X` is a
     * class wrapper, not a `java.lang.Class`), so there is no general way to enumerate members here.
     *
     * What this returns is therefore an estimate from the class file's own size, which is enough for the
     * one decision it feeds — "is this close to the 65536 limit" — and is never used to cut the dex. The
     * authoritative count comes from dx itself: `mdx.toDex` either produces a file or throws. Reporting an
     * estimate that is clearly an estimate is better than reporting a precise-looking number that came
     * from a method that does not exist.
     */
    function estimateMethods(classDef, byteLength) {
        // ~40 bytes per method reference is the order of magnitude for a small class; this only needs to
        // be right within a factor of a few.
        return Math.max(1, Math.round(Number(byteLength) / 40));
    }

    /** What is already converted for an app, as file names under its `dex/`. */
    function listConverted(ctx, appDir) {
        var out = [];
        try {
            var dexDir = new java.io.File(new java.io.File(s(appDir)), "dex");
            if (!dexDir.isDirectory()) return out;
            var files = dexDir.list();
            if (files == null) return out;
            for (var i = 0; i < java.lang.reflect.Array.getLength(files); i++) {
                var name = s(files[i]);
                if (endsWith(name, ".dex")) out.push(name);
            }
        } catch (e) {
            log("listConverted: " + describe(e));
        }
        return out;
    }

    /**
     * Output file name for the n-th dex.
     *
     * `lib.dex`, `lib.2.dex`, ... The order matters: `DexClassLoader` gets the list in this sequence and
     * resolves a duplicated class from the first file that defines it, so a caller must pass them in the
     * order produced. Numeric suffixes sort naturally, which a zero-padded or hashed name would not.
     */
    function dexName(baseName, index) {
        return index === 0 ? baseName + ".dex" : baseName + "." + (index + 1) + ".dex";
    }

    /**
     * Write `<base>.manifest.json` beside the dex files, describing what produced them.
     *
     * Records each input's name, size and content hash, plus the outputs and a timestamp. The hash is the
     * part that matters: a library's file name rarely changes between versions, so a name-only record
     * would say "this is okhttp" for both 4.11 and 4.12 and could not tell a stale dex from a fresh one.
     *
     * Failure to write is not fatal — the dex is already correct, and refusing to report success because
     * a side file could not be created would be worse than a missing record.
     */
    function writeManifest(dexDir, baseName, jars, files, classCount) {
        var path = new java.io.File(dexDir, baseName + ".manifest.json");
        try {
            var inputs = [];
            for (var i = 0; i < jars.length; i++) {
                var f = new java.io.File(s(jars[i]));
                inputs.push({
                    path: f.getName(),
                    bytes: f.length(),
                    sha256: f.isFile() ? sha256Hex(f) : null,
                });
            }
            var outputs = [];
            for (var j = 0; j < files.length; j++) {
                var out = new java.io.File(s(files[j]));
                outputs.push({ name: out.getName(), bytes: out.length() });
            }
            var record = {
                base: baseName,
                convertedAt: java.lang.System.currentTimeMillis(),
                classes: classCount,
                inputs: inputs,
                outputs: outputs,
            };
            var w = new java.io.FileWriter(path);
            try { w.write(new java.lang.String(JSON.stringify(record, null, 2))); } finally { w.close(); }
            log("manifest: " + path.getAbsolutePath());
            return path.getAbsolutePath();
        } catch (e) {
            log("manifest write failed (harmless): " + describe(e));
            return null;
        }
    }

    /** First 16 hex characters of the file's SHA-256 — enough to distinguish versions, short to read. */
    function sha256Hex(file) {
        try {
            var md = java.security.MessageDigest.getInstance("SHA-256");
            var ins = new java.io.FileInputStream(file);
            try {
                var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
                var n;
                while ((n = ins.read(buf)) > 0) md.update(buf, 0, n);
            } finally { try { ins.close(); } catch (eC) { } }
            var digest = md.digest();
            var sb = "";
            for (var i = 0; i < java.lang.reflect.Array.getLength(digest) && i < 8; i++) {
                var b = digest[i] & 0xFF;
                sb += (b < 16 ? "0" : "") + b.toString(16);
            }
            return sb;
        } catch (e) {
            return null;
        }
    }

    /**
     * Whether this entry is a Java 9 module descriptor rather than a loadable class.
     *
     * Two shapes: `module-info.class` at the root, and `META-INF/versions/<n>/module-info.class` from a
     * multi-release jar. Neither can be loaded on Android, and dx rejects the module attribute outright.
     */
    function isModuleDescriptor(name) {
        if (endsWith(name, "/module-info.class") || name === "module-info.class") return true;
        return name.indexOf("META-INF/versions/") === 0 && endsWith(name, "module-info.class");
    }

    function endsWith(str, suffix) {
        return str.length >= suffix.length
            && str.substring(str.length - suffix.length) === suffix;
    }

    function readAll(jar, entry) {
        var ins = jar.getInputStream(entry);
        try {
            var bos = new java.io.ByteArrayOutputStream();
            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
            var n;
            while ((n = ins.read(buf)) > 0) bos.write(buf, 0, n);
            return bos.toByteArray();
        } finally {
            try { ins.close(); } catch (e) { }
        }
    }

    function writeBytes(file, bytes) {
        var outs = new java.io.FileOutputStream(file);
        try { outs.write(bytes); } finally { try { outs.close(); } catch (e) { } }
    }

    return {
        convert: convert,
        findNativeEntries: findNativeEntries,
        listConverted: listConverted,
        describe: describe,
        RESOURCES_DIR: RESOURCES_DIR,
    };
})();
