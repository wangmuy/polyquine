// provider.js — apkmodifier over `content call`.
//
// An RPC shim: one method call in, one JSON string out. `content call` renders the reply as
// `Result: Bundle[{value=<json>}]`, so the caller strips a fixed prefix and a fixed two-character
// suffix — that is the whole protocol.
//
// ## Why a Provider and not just the Activity
//
// The Activity is the UI; a Provider has a `Context` but no views and can be reached without
// bringing anything to the foreground. That is what lets an agent drive APK edits from a shell.
//
// ## Why this is not the primary transport for the CLI
//
// Same reason as `virtdisp`: `content` is a shell script that invokes `app_process` relatively and
// therefore needs `/system/bin` on PATH, which is only true when the sandbox's "Android commands"
// switch is on. The CLI uses the bridge socket instead. This file is for callers outside the
// sandbox — `adb shell`, or another app — where that constraint does not apply.
//
// ## Reply shape
//
//   { ok: true, ... }        the operation ran (individual fields carry the result)
//   { ok: false, message }   it failed; `message` is one readable line
//
// Long-running work is CPU- and IO-heavy (ARSCLib re-encodes whole APKs, apksig hashes them), so
// the CLI's timeouts must be generous rather than this file pretending to be fast.

function onCreate(provider) {
    Packages.android.util.Log.i("apkmodifier-provider", "provider ready");
    return true;
}

function reply(obj) {
    var b = new android.os.Bundle();
    b.putString("value", JSON.stringify(obj));
    return b;
}

/** Turn a thrown value into one readable line without assuming a Java Throwable. */
function describe(t) {
    return ApkModifier.describe(t);
}

/** Dispatch one operation. `arg` is the JSON payload. */
function call(provider, method, arg, extras) {
    var opts = {};
    if (arg != null && String(arg).length > 0) {
        try {
            opts = JSON.parse(String(arg));
        } catch (eParse) {
            return reply({ ok: false, message: "bad JSON argument: " + eParse });
        }
    }
    var ctx = provider.getContext();

    try {
        // --- read ---------------------------------------------------------------
        if (method === "manifest-get") {
            return reply({ ok: true, xml: ApkModifier.readManifest(opts.apk) });
        }
        if (method === "app-info") {
            // The paths an agent needs to name its own APKs without knowing the layout.
            var info = ctx.getApplicationInfo();
            return reply({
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
                return reply({ ok: false, message: "manifest-set needs xml or xmlFile" });
            }
            return reply({
                ok: true,
                out: ApkModifier.writeManifest(opts.apk, opts.out, xml),
                signed: false,
                note: "output is unsigned; sign before installing",
            });
        }
        if (method === "manifest-edit") {
            return reply({
                ok: true,
                out: ApkModifier.editManifest(opts.apk, opts.out, opts.packageName, opts.versionName),
                signed: false,
                note: "output is unsigned; sign before installing",
            });
        }
        if (method === "merge") {
            return reply({
                ok: true,
                out: ApkModifier.mergeApks(ctx, opts.splits || null, opts.work, opts.out),
            });
        }
        if (method === "keystore-create") {
            return reply({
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
            return reply({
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
            return reply({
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
            return reply({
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
                return reply({
                    retry: true,
                    ok: false,
                    message: attempt.message,
                    exported: exported.ok ? exported.exported : null,
                    note: exported.ok
                        ? "The APK is already in Downloads if you would rather install it by hand."
                        : null,
                });
            }
            if (attempt && attempt.ok) return reply(attempt);
            if (exported.ok) {
                return reply({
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
            return reply({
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
            return reply(ApkModifier.exportForInstall(ctx, opts.apk));
        }
        if (method === "signature") {
            return reply({ ok: true, signature: ApkModifier.installedSignature(ctx, opts.packageName) });
        }
        if (method === "shizuku") {
            return reply({ ok: true, ready: ApkModifier.shizukuReady(),
                handler: ApkModifier.handlerPath(ctx) });
        }

        return reply({ ok: false, message: "unknown method: " + s(method) });
    } catch (e) {
        Packages.android.util.Log.e("apkmodifier-provider", "method " + method + " failed: " + describe(e));
        return reply({ ok: false, message: describe(e) });
    }
}

/** Coerce to a real `java.lang.String` — a ConsString cannot enter a Bundle cleanly. */
function s(v) {
    return v == null ? "" : String(v);
}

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
