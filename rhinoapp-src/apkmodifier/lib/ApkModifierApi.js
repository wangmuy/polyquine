// apkmodifier-api — the operations, independent of how a request arrived.
//
// Extracted from `provider.js` so that the bridge socket and the ContentProvider run **the same** code path.
// Both scripts are loaded into their own Rhino scope, so `index.js` cannot call `provider.js`'s `dispatch`
// directly — but `lib/*.js` is evaluated into both, which is what makes this shared.
//
// Depends on `ApkModifier` from `lib/ApkModifier.js`, which is also shared.

(function () {

    function json(obj) { return JSON.stringify(obj); }

    function s(v) { return v == null ? "" : String(v); }

    /** The split APK paths, as a plain JS array (Java arrays have no `.length` in Rhino). */
    function describeSplits(info) {
        var out = [];
        var splits = info.splitSourceDirs;
        if (splits == null) return out;
        var n = java.lang.reflect.Array.getLength(splits);
        for (var i = 0; i < n; i++) out.push(String(splits[i]));
        return out;
    }

    /** Read a UTF-8 text file into a string. */
    function readTextFile(path) {
        var rdr = new java.io.BufferedReader(
            new java.io.InputStreamReader(new java.io.FileInputStream(String(path)), "UTF-8"));
        var sb = new java.lang.StringBuilder();
        try {
            var line;
            var first = true;
            while ((line = rdr.readLine()) != null) {
                if (!first) sb.append("\n");
                sb.append(line);
                first = false;
            }
        } finally {
            rdr.close();
        }
        return String(sb.toString());
    }

    /** Turn a thrown value into one readable line without assuming a Java Throwable. */
    function describe(t) { return ApkModifier.describe(t); }

function dispatch(ctx, method, arg, extras) {
    var opts = {};
    if (arg != null && String(arg).length > 0) {
        try {
            opts = JSON.parse(String(arg));
        } catch (eParse) {
            // Plain object rather than `reply()`, which builds a Bundle: the bridge returns text, and a Bundle
            // would be a second shape for the same answer.
            return JSON.stringify({ ok: false, message: "bad JSON argument: " + eParse });
        }
    }

    try {
        // --- read ---------------------------------------------------------------
        if (method === "manifest-get") {
            return json({ ok: true, xml: ApkModifier.readManifest(opts.apk) });
        }
        if (method === "app-info") {
            // The paths an agent needs to name its own APKs without knowing the layout.
            var info = ctx.getApplicationInfo();
            return json({
                ok: true,
                packageName: String(ctx.getPackageName()),
                baseApk: String(info.sourceDir),
                splitApks: describeSplits(info),
                dataDir: String(ctx.getApplicationInfo().dataDir),
                filesDir: String(ctx.getFilesDir().getAbsolutePath()),
            });
        }

        // --- write --------------------------------------------------------------
        if (method === "manifest-set") {
            // `xml` may be inline or a path; a path avoids pushing a large string through
            // `content call` (which has argument size limits that are easy to hit).
            var xml = opts.xml;
            if ((xml == null || String(xml).length === 0) && opts.xmlFile != null) {
                xml = readTextFile(opts.xmlFile);
            }
            if (xml == null || String(xml).length === 0) {
                return json({ ok: false, message: "manifest-set needs xml or xmlFile" });
            }
            return json({
                ok: true,
                out: ApkModifier.writeManifest(opts.apk, opts.out, xml),
                signed: false,
                note: "output is unsigned; sign before installing",
            });
        }
        if (method === "manifest-edit") {
            return json({
                ok: true,
                out: ApkModifier.editManifest(opts.apk, opts.out, opts.packageName, opts.versionName),
                signed: false,
                note: "output is unsigned; sign before installing",
            });
        }
        if (method === "merge") {
            return json({
                ok: true,
                out: ApkModifier.mergeApks(ctx, opts.splits || null, opts.work, opts.out),
            });
        }
        if (method === "keystore-create") {
            return json({
                ok: true,
                out: ApkModifier.createKeystore(
                    opts.out,
                    opts.storePass,
                    opts.alias,
                    opts.keyPass,
                    opts.cn || "Polyquine",
                    opts.org || "Polyquine",
                    opts.validityDays == null ? 10000 : opts.validityDays,
                    opts.keySize == null ? 2048 : opts.keySize),
            });
        }
        if (method === "sign") {
            return json({
                ok: true,
                out: ApkModifier.signApk(opts.apk, opts.out, opts.keystore,
                    opts.storePass, opts.alias, opts.keyPass),
            });
        }

        // --- key material the caller already has -----------------------------------
        //
        // Separate from `keystore-create` on purpose: that one generates a key, these two take one.
        // Both reply with `selfSigned`, because that is the fact a caller needs in order to know
        // whether the resulting signature can replace an installed app.
        if (method === "keystore-import") {
            imported = ApkModifier.importKeystore({
                keyPath: opts.keyPath,
                certPath: opts.certPath,
                out: opts.out,
                alias: opts.alias,
                storePass: opts.storePass,
                keyPass: opts.keyPass,
                cn: opts.cn,
                org: opts.org,
                validityDays: opts.validityDays,
                algorithm: opts.algorithm,
            });
            return json({
                ok: true,
                out: imported.out,
                selfSigned: imported.selfSigned,
                certificateCount: imported.certificateCount,
            });
        }
        if (method === "keystore-rekey") {
            rekeyed = ApkModifier.rekeyKeystore({
                inPath: opts.inPath,
                inStorePass: opts.inStorePass,
                inKeyPass: opts.inKeyPass,
                out: opts.out,
                alias: opts.alias,
                storePass: opts.storePass,
                keyPass: opts.keyPass,
            });
            return json({
                ok: true,
                out: rekeyed.out,
                alias: rekeyed.alias,
                certificateCount: rekeyed.certificateCount,
            });
        }

        // --- privileged -----------------------------------------------------------
        //
        // Only install needs uid 0. It goes through this app's **own** UserService (tag
        // `apkmod`), not virtdisp's: the two capabilities share no privileged process, so one
        // cannot break the other. If the bind has not finished this replies `retry: true` —
        // the CLI re-asks, which is cheaper than making every call block.
        if (method === "install") {
            // Export **first**, before attempting the in-app install.
            //
            // The order is not cosmetic. On this ROM the uid-0 UserService route does not merely fail —
            // it kills the process (`DynamicLoadDetectManager` -> `Trace.nativeIsTagEnabled` ->
            // `UnsatisfiedLinkError`), so a fallback written *after* the attempt never runs: measured,
            // `install` returned `DeadObjectException` and the exported file was never produced.
            //
            // Doing the copy first means the APK is already in Downloads whatever happens next. The
            // attempt then runs as a bonus: on a device where it works, nothing is lost.
            var exported = ApkModifier.exportForInstall(ctx, opts.apk);
            var attempt = ApkModifier.install(ctx, opts.apk, opts.packageName);
            // A `retry` is the normal "service still binding" state; pass it through untouched so the
            // caller's documented retry loop keeps working, but say the file is already available.
            if (attempt && attempt.retry) {
                return json({
                    retry: true,
                    ok: false,
                    message: attempt.message,
                    exported: exported.ok ? exported.exported : null,
                    note: exported.ok
                        ? "The APK is already in Downloads if you would rather install it by hand."
                        : null,
                });
            }
            if (attempt && attempt.ok) return json(attempt);
            if (exported.ok) {
                return json({
                    ok: false,
                    reason: "install-needs-manual-step",
                    message: (attempt && attempt.message) ? attempt.message : "the in-app install failed",
                    exported: exported.exported,
                    bytes: exported.bytes,
                    command: exported.command,
                    note: exported.note,
                });
            }
            // Export failed too; report both, since the second explains why no fallback exists.
            return json({
                ok: false,
                reason: "install-failed",
                message: (attempt && attempt.message) ? attempt.message : "the in-app install failed",
                exportError: exported.message,
                tried: exported.tried,
            });
        }
        // Publish the APK for a manual install without attempting one. Useful when the caller already
        // knows the in-app route cannot work and only wants the file placed.
        if (method === "export") {
            return json(ApkModifier.exportForInstall(ctx, opts.apk));
        }
        if (method === "signature") {
            return json({ ok: true, signature: ApkModifier.installedSignature(ctx, opts.packageName) });
        }
        if (method === "shizuku") {
            return json({ ok: true, ready: ApkModifier.shizukuReady(),
                handler: ApkModifier.handlerPath(ctx) });
        }

        return json({ ok: false, message: "unknown method: " + s(method) });
    } catch (e) {
        Packages.android.util.Log.e("apkmodifier-provider", "method " + method + " failed: " + describe(e));
        return json({ ok: false, message: describe(e) });
    }
}

    ApkModifierApi = {
        dispatch: dispatch,
        describe: describe,
    };
})();
