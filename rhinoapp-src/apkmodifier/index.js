// apkmodifier/index.js
// Repack / re-sign this app's own APK, driving two Java libraries straight from Rhino.
//
// `render: "rhino"`, so `Load` starts this file directly as the activity's script, and
// the UI is built from **native Android views** via `Packages.android.widget.*`.
// Hummer's declarative components (`View`, `Text`, `Button`) belong to the other app
// type (Hummer pages) and are not defined here — referencing them throws
// `ReferenceError: "View" is not defined` at run time, not at load time.
//
// ## What this port changes
//
// The app came from the `javaparser-bytebuddy` branch, where its logic lived in four
// **Java** classes that the launcher compiled on device (`java.libraries`) against an
// `externalDex` copy of ARSCLib, and where each operation was dispatched by an Intent
// to a second activity (`am_op=...`) whose result came back through
// `onActivityResult`. None of that machinery exists on this branch — and none of it is
// needed:
//
//   - ARSCLib and apksig are ordinary Gradle dependencies now, so `Packages.*` reaches
//     them directly. No on-device dex, no `externalDex`, no reflection through
//     `DexClassLoader`.
//   - Because Java is callable inline, an operation is just a function call on a
//     worker thread. There is no second activity, no `am_op` extra, and no result
//     plumbing to get wrong.
//   - ARSCLib **bundles the Android framework APKs** it needs
//     (`frameworks/android/android-3x.apk`), so the 188 KB hand-extracted
//     `android-31.apk` the old app shipped is unnecessary; `setLoadDefaultFramework`
//     + `initializeAndroidFramework` pick the bundled one.
//
// ## The three operations
//
//   1. merge          base.apk + every split -> one universal APK (ARSCLib ApkBundle)
//   2. read/edit/write AndroidManifest.xml (binary AXML <-> XML text round trip)
//   3. V1+V2+V3 re-sign with a keystore (apksig)
//
// Each runs on a background thread: merging and signing a multi-MB APK takes seconds,
// and doing it inline would freeze the UI.

var ACCENT = '#6A5ACD';

var mRootView = null;
var mBusy = false;
var mLogText = null;
var mLogLines = [];
var mHint = null;
var mFields = {};

/**
 * SAF request codes.
 *
 * `ScriptedActivity` forwards `onActivityResult` to `onActivityResult(activity, requestCode,
 * resultCode, data)`, so a single hook can serve several pickers as long as the codes differ.
 */
var REQ_PICK_KEYSTORE = 3001;
// A picker whose result is handled by a callback rather than a fixed destination.
var REQ_PICK_GENERIC = 3002;

/** SAF `ACTION_CREATE_DOCUMENT`: exporting the signed APK to a user-chosen place. */
var REQ_EXPORT_APK = 3003;

/** What the SAF export is copying, consumed in `onActivityResult` — the picker runs in another Activity,
 *  so there is nowhere else to keep it. */
var pendingExportPath = null;
/** Callbacks waiting for REQ_PICK_GENERIC, one per launched picker. */
var pendingPickers = [];

/** Where a SAF-picked keystore is copied to, so `KeyStore.load(FileInputStream)` can read it. */
function importedKeystorePath(a) {
    return new java.io.File(new java.io.File(a.getFilesDir(), "apkmodifier"), "imported.keystore")
            .getAbsolutePath();
}

function dp(a, v) {
    return Math.round(v * a.getResources().getDisplayMetrics().density);
}

/**
 * Java String -> JS string, and null-safe.
 *
 * Needed because several Java APIs here take or return `java.lang.String`, and a Rhino
 * `ConsString` from concatenation is not one of those (it has no `getBytes`, and mixing the
 * two produces errors that point at the wrong place).
 */
function s(v) { return v == null ? null : String(v); }

function color(s) {
    return Packages.android.graphics.Color.parseColor(s);
}

/** Files land here; kept out of the app's own dirs so nothing we generate is loadable. */
function workDir(a) {
    var d = new java.io.File(a.getFilesDir(), "apkmodifier");
    if (!d.isDirectory()) d.mkdirs();
    return d;
}

function workPath(a, name) {
    return new java.io.File(workDir(a), name).getAbsolutePath();
}

/** Bundled debug keystore, extracted alongside the other app assets. */
function defaultKeystore(a) {
    return new java.io.File(a.getFilesDir(), "polyapps/apkmodifier/assets/debug.keystore")
        .getAbsolutePath();
}

function log(a, msg) {
    Packages.android.util.Log.i("ApkModifier", String(msg));
}

/** One field's current text by key, '' when unknown. */
function fv(key) {
    var f = mFields[key];
    if (f == null) return '';
    var t = f.getText();
    return t == null ? '' : String(t);
}

/**
 * Turn a thrown value into one readable line.
 *
 * Deliberately does **not** assume a Java `Throwable`. A script error caught here is a
 * Rhino `EcmaError`, which has no `getCause()` — calling it threw
 * `TypeError: 找不到函数 getCause` from inside the error handler, which buried the real
 * failure and crashed the worker thread. Every Java call is therefore guarded, and the
 * cause chain is only walked when the object really is a `Throwable`.
 */
function describe(t) {
    if (t == null) return "(null)";
    var out;
    try {
        out = String(t);
    } catch (e) {
        out = "(unprintable)";
    }
    // Rhino's Java exception wrapper exposes the real Throwable here.
    try {
        if (t.unwrap != null) {
            var un = t.unwrap();
            if (un != null) t = un;
        }
    } catch (e) { }

    var isThrowable = false;
    try {
        isThrowable = t instanceof java.lang.Throwable;
    } catch (e) { }
    if (!isThrowable) return out;

    var parts = [];
    var cur = t;
    var depth = 0;
    while (cur != null && depth++ < 5) {
        try {
            var line = String(cur.getClass().getSimpleName());
            var m = cur.getMessage();
            if (m != null && String(m).length > 0) line += ": " + m;
            parts.push(line);
            cur = cur.getCause();
        } catch (e) {
            break;
        }
    }
    return parts.length == 0 ? out : parts.join("; cause: ");
}

// ─────────────────────────── operations ───────────────────────────
//
// These run on the worker thread and return the produced path, or throw. The caller
// reports success/failure to the UI.

/**
 * Merge `base.apk` plus all split APKs into one universal APK.
 *
 * ARSCLib's `ApkBundle` handles the manifest and resource merging (including
 * de-duplication) — the manual alternative is an enormous amount of AXML/ARSC work.
 */
function mergeApks(a, work, out) {
    var srcs = [];
    var base = a.getApplicationInfo().sourceDir;
    if (base != null) srcs.push(String(base));
    var splits = a.getApplicationInfo().splitSourceDirs;
    if (splits != null) {
        // Java array: `.length` is a function, so use the reflective length.
        var n = java.lang.reflect.Array.getLength(splits);
        for (var i = 0; i < n; i++) {
            if (splits[i] != null) srcs.push(String(splits[i]));
        }
    }

    var wd = new java.io.File(work);
    if (!wd.isDirectory()) wd.mkdirs();
    // ApkBundle.loadApkDirectory merges everything in the directory, so copy the inputs
    // in first and never merge the output back in on a re-run.
    var staged = 0;
    for (var j = 0; j < srcs.length; j++) {
        var src = new java.io.File(srcs[j]);
        var dst = new java.io.File(wd, src.getName());
        if (String(src.getAbsolutePath()) == String(dst.getAbsolutePath())) continue;
        copyFile(src, dst);
        staged++;
    }
    log(a, "merge: staged " + staged + " apk(s) into " + work);

    var bundle = new Packages.com.reandroid.apk.ApkBundle();
    try {
        bundle.loadApkDirectory(wd);
        var merged = bundle.mergeModules();
        // Its original signature covers a different set of entries now, so drop it;
        // the sign step re-signs.
        merged.setApkSignatureBlock(null);
        var outFile = new java.io.File(out);
        merged.writeApk(outFile);
        log(a, "merge: wrote " + outFile + " (" + outFile.length() + " bytes)");
        return outFile.getAbsolutePath();
    } finally {
        try { bundle.close(); } catch (e) { }
    }
}

function copyFile(src, dst) {
    var ins = new java.io.FileInputStream(src);
    var outs = new java.io.FileOutputStream(dst);
    try {
        var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
        var n;
        while ((n = ins.read(buf)) > 0) outs.write(buf, 0, n);
    } finally {
        ins.close();
        outs.close();
    }
}

/**
 * Load an APK with the Android framework resources available.
 *
 * Without a framework table ARSCLib cannot resolve framework attribute ids (`android:*`)
 * to names and fails with "Can not decode without package". ARSCLib ships the framework
 * APKs internally, so `setLoadDefaultFramework(true)` is enough; naming a version keeps
 * the output stable across ARSCLib upgrades.
 */
function loadApkWithFramework(path) {
    var module = Packages.com.reandroid.apk.ApkModule.loadApkFile(new java.io.File(path));
    module.setLoadDefaultFramework(true);
    module.initializeAndroidFramework(new java.lang.Integer(31));
    return module;
}

/** Decode the binary AndroidManifest.xml into XML text. */
function readManifest(a, inPath) {
    var module = loadApkWithFramework(inPath);
    try {
        var manifest = module.getAndroidManifest();
        if (manifest == null) throw "no AndroidManifest in " + inPath;
        var writer = new java.io.StringWriter();
        var serializer = Packages.com.reandroid.xml.XMLFactory.newSerializer(writer);
        manifest.serialize(serializer);
        serializer.flush();
        var xml = String(writer.toString());
        if (xml.length == 0) throw "serialize produced empty xml";
        log(a, "readManifest: " + inPath + " -> " + xml.length + " chars");
        return xml;
    } finally {
        try { module.close(); } catch (e) { }
    }
}

/** Re-encode edited XML text back into binary AXML and write a new APK. */
function writeManifest(a, inPath, outPath, editedXml) {
    if (editedXml == null || editedXml.length == 0) throw "empty manifest xml";

    var module = loadApkWithFramework(inPath);
    try {
        var original = module.getAndroidManifest();
        if (original == null) throw "no AndroidManifest in " + inPath;

        // Reuse the original PackageBlock: typed attribute values and resource
        // references are resolved against it.
        var edited = new Packages.com.reandroid.arsc.chunk.xml.AndroidManifestBlock();
        edited.setPackageBlock(original.getPackageBlock());
        var parser = Packages.com.reandroid.xml.XMLFactory.newPullParser(editedXml);
        edited.parse(parser);
        edited.refresh();

        module.setManifest(edited);
        module.setApkSignatureBlock(null);
        var out = new java.io.File(outPath);
        module.writeApk(out);
        log(a, "writeManifest: wrote " + out);
        return out.getAbsolutePath();
    } finally {
        try { module.close(); } catch (e) { }
    }
}

/**
 * Structured edit of just the package name and/or versionName.
 *
 * Cheaper and far safer than a full XML round trip when those are the only changes;
 * empty arguments mean "leave as is".
 */
function editManifest(a, inPath, outPath, newPkg, newVName) {
    var module = Packages.com.reandroid.apk.ApkModule.loadApkFile(new java.io.File(inPath));
    try {
        var manifest = module.getAndroidManifest();
        if (manifest == null) throw "no AndroidManifest in " + inPath;
        if (newPkg != null && newPkg.length > 0) manifest.setPackageName(newPkg);
        if (newVName != null && newVName.length > 0) manifest.setVersionName(newVName);
        manifest.refresh();

        module.setApkSignatureBlock(null);
        var out = new java.io.File(outPath);
        module.writeApk(out);
        log(a, "editManifest: wrote " + out + " pkg=" + manifest.getPackageName());
        return out.getAbsolutePath();
    } finally {
        try { module.close(); } catch (e) { }
    }
}

/**
 * Create a new **usable** signing keystore at [outPath] (PKCS12).
 *
 * `keytool` is not on Android, and BouncyCastle is not on this app's classpath, so the
 * certificate is assembled from `sun.security.x509` — which *is* present (provided by the
 * platform's BouncyCastle integration; verified on device). Those classes are hidden API, so
 * everything goes through reflection rather than direct references, which would not compile
 * against the SDK.
 *
 * Measured trap: `X509CertInfo.set("algorithmID", ...)` needs a
 * **`CertificateAlgorithmId` wrapper**, not a bare `AlgorithmId`. Passing the latter throws
 * `CertificateException: AlgorithmId class type invalid`.
 *
 * The result is opened again and the key read back before returning: a keystore that cannot
 * sign is worse than no keystore, because the failure would surface much later, at signing
 * time, with a message about the APK rather than the keystore.
 */
function createKeystore(a, outPath, ksPass, alias, keyPass, cn, org, validityDays, keySize) {
    var CN = "sun.security.x509.";
    var password = new java.lang.String(ksPass).toCharArray();
    var keyPw = new java.lang.String(keyPass == null || keyPass.length == 0 ? ksPass : keyPass)
            .toCharArray();
    var bits = Number(keySize) > 0 ? Number(keySize) : 2048;
    var days = Number(validityDays) > 0 ? Number(validityDays) : 10000;

    // Every `Class` argument has to come from `Class.forName`.
    //
    // `java.lang.String.class` does **not** work in Rhino: a JavaClass exposes static members,
    // not `.class`, so it throws `InternalError: Java 类 "java.lang.String" 没有名为 "class" 的
    // 公共实例字段或方法`. The same holds for every other type used in a reflection signature.
    var cString = java.lang.Class.forName("java.lang.String");
    var cObject = java.lang.Class.forName("java.lang.Object");
    var cBigInteger = java.lang.Class.forName("java.math.BigInteger");
    var cDate = java.lang.Class.forName("java.util.Date");
    var cPublicKey = java.lang.Class.forName("java.security.PublicKey");
    var cPrivateKey = java.lang.Class.forName("java.security.PrivateKey");

    /**
     * Rhino numbers are doubles.
     *
     * Reflection matches parameter types exactly, so passing a JS `2` to a constructor that
     * wants `int` fails with `argument 1 has type int, got java.lang.Double`. Every primitive
     * argument therefore has to be boxed explicitly.
     */
    function javaInt(v) { return new java.lang.Integer(Number(v)); }

    // ---- key pair
    var kpg = java.security.KeyPairGenerator.getInstance("RSA");
    kpg.initialize(bits);
    var kp = kpg.generateKeyPair();
    log(a, "keystore: generated RSA-" + bits + " key pair");

    // ---- certificate info
    var infoClass = java.lang.Class.forName(CN + "X509CertInfo");
    var info = infoClass.getConstructor().newInstance();
    var set = infoClass.getMethod("set", cString, cObject);

    set.invoke(info, "version", java.lang.Class.forName(CN + "CertificateVersion")
            .getConstructor(java.lang.Class.forName("java.lang.Integer").getField("TYPE").get(null))
            .newInstance(javaInt(2)));

    var serialNumber = java.math.BigInteger.valueOf(java.lang.System.currentTimeMillis());
    set.invoke(info, "serialNumber", java.lang.Class.forName(CN + "CertificateSerialNumber")
            .getConstructor(cBigInteger).newInstance(serialNumber));

    // The wrapper is required; see the note above.
    var algorithmId = java.lang.Class.forName(CN + "AlgorithmId")
            .getMethod("get", cString).invoke(null, "SHA256withRSA");
    var certAlgorithmId = java.lang.Class.forName(CN + "CertificateAlgorithmId")
            .getConstructor(java.lang.Class.forName(CN + "AlgorithmId"))
            .newInstance(algorithmId);
    set.invoke(info, "algorithmID", certAlgorithmId);

    /**
     * Build the subject with **Java** string operations all the way.
     *
     * This is the subtle part, and it cost several failed attempts. `X500Name(String)` parses
     * its argument and rejects anything it cannot read as canonical `CN=..., O=...` with
     * `IOException: Incorrect AVA format` — but the string *prints* correctly in a log line
     * either way, so the failure looks like a parsing problem when it is a **type** problem:
     * a JS string built by `+` concatenation is a Rhino `ConsString`, and handing it to a
     * constructor that then re-parses it does not survive the conversion. `StringBuilder`
     * guarantees a real `java.lang.String` because `toString()` can only return one.
     */
    var sb = new java.lang.StringBuilder();
    sb.append(new java.lang.String("CN="));
    sb.append(new java.lang.String(s(cn)));
    var orgText = s(org);
    if (orgText != null && orgText.length > 0) {
        sb.append(new java.lang.String(", O="));
        sb.append(new java.lang.String(orgText));
    }
    var javaSubject = sb.toString();
    log(a, "keystore: subject=[" + javaSubject + "] class="
            + javaSubject.getClass().getName());

    var name = java.lang.Class.forName(CN + "X500Name")
            .getConstructor(cString).newInstance(javaSubject);
    set.invoke(info, "issuer", name);
    set.invoke(info, "subject", name);

    var now = java.lang.System.currentTimeMillis();
    set.invoke(info, "validity", java.lang.Class.forName(CN + "CertificateValidity")
            .getConstructor(cDate, cDate)
            .newInstance(new java.util.Date(now - 86400000),
                         new java.util.Date(now + days * 86400000)));

    set.invoke(info, "key", java.lang.Class.forName(CN + "CertificateX509Key")
            .getConstructor(cPublicKey).newInstance(kp.getPublic()));

    // ---- self-sign
    var certClass = java.lang.Class.forName(CN + "X509CertImpl");
    var cert = certClass.getConstructor(infoClass).newInstance(info);
    certClass.getMethod("sign", cPrivateKey, cString)
            .invoke(cert, kp.getPrivate(), "SHA256withRSA");
    log(a, "keystore: self-signed certificate for " + javaSubject);

    // ---- store as PKCS12 (what modern keytool writes, and what apksig reads)
    var ks = java.security.KeyStore.getInstance("PKCS12");
    ks.load(null, null);
    var chain = java.lang.reflect.Array.newInstance(
            java.security.cert.Certificate, 1);
    chain[0] = cert;
    ks.setKeyEntry(s(alias), kp.getPrivate(), keyPw, chain);

    var out = new java.io.File(outPath);
    var parent = out.getParentFile();
    if (parent != null && !parent.isDirectory()) parent.mkdirs();
    var fos = new java.io.FileOutputStream(out);
    try {
        ks.store(fos, password);
    } finally {
        fos.close();
    }

    // ---- prove it is usable before reporting success
    var check = loadKeyStore(out.getAbsolutePath(), ksPass);
    if (!check.containsAlias(s(alias))) {
        throw "keystore written but alias " + alias + " is missing";
    }
    if (check.getKey(s(alias), keyPw) == null) {
        throw "keystore written but the key cannot be read back";
    }
    log(a, "keystore: wrote " + out.getAbsolutePath()
            + " (" + out.length() + " bytes), alias=" + alias);
    return out.getAbsolutePath();
}

/**
 * Re-sign with V1+V2+V3 using `ksPath`, writing to `outPath`.
 *
 * `setDebuggableApkPermitted(true)` is required: apksig refuses to sign an APK marked
 * `android:debuggable` unless asked, and this launcher is built debug.
 */
function signApk(a, inPath, outPath, ksPath, ksPass, alias, keyPass) {
    var ks = loadKeyStore(ksPath, ksPass);
    if (alias == null || alias.length == 0) {
        var aliases = ks.aliases();
        if (aliases.hasMoreElements()) alias = String(aliases.nextElement());
    }
    if (alias == null || alias.length == 0) throw "keystore has no aliases";

    var privateKey = ks.getKey(alias,
        keyPass == null ? null : new java.lang.String(keyPass).toCharArray());
    var chain = ks.getCertificateChain(alias);
    if (chain == null) throw "no certificate chain for alias " + alias;

    var certs = new java.util.ArrayList();
    var cn = java.lang.reflect.Array.getLength(chain);
    for (var i = 0; i < cn; i++) certs.add(chain[i]);

    var scBuilder = new Packages.com.android.apksig.ApkSigner.SignerConfig.Builder(
        "CERT", privateKey, certs);
    var signerConfig = scBuilder.build();
    var configs = new java.util.ArrayList();
    configs.add(signerConfig);

    var builder = new Packages.com.android.apksig.ApkSigner.Builder(configs);
    builder.setV1SigningEnabled(true);
    builder.setV2SigningEnabled(true);
    builder.setV3SigningEnabled(true);
    builder.setDebuggableApkPermitted(true);
    builder.setInputApk(new java.io.File(inPath));
    var out = new java.io.File(outPath);
    builder.setOutputApk(out);
    builder.build().sign();

    log(a, "sign: wrote " + out + " (" + out.length() + " bytes)");
    return out.getAbsolutePath();
}

/**
 * Open a keystore, trying every format Android has shipped — and report **all** the failures.
 *
 * ## Why three formats, and why the order
 *
 * `JKS` first: it is what the Android debug keystore actually is, and what `keytool` wrote by default before
 * JDK 9. Android has no JKS *provider* registered by name on every release, but `KeyStore.getInstance("JKS")`
 * resolves through BouncyCastle on the versions where PKCS12 is weakest.
 *
 * `PKCS12` second: what `keytool` writes by default from JDK 9 on.
 *
 * `BKS` last: an older Android-specific format some tooling still produces.
 *
 * ## The bug this fixes
 *
 * On Android 12 (HUAWEI NOP-AN00, API 31) a plain `keytool -genkeypair` PKCS12 file failed with
 * `java.io.IOException: Wrong version of key store`, and only `BKS`'s error was reported because the loop
 * kept `last` alone. The file's own OIDs explain it: `2.16.840.1.101.3.4.1.42` (AES-256-CBC) plus
 * HmacSHA256 and PBKDF2 — modern JDK encryption that the platform's PKCS12 implementation does not know.
 * The same keystore opens fine on Android 16 and 17, so this is a **version** problem, not a corrupt file,
 * and it would hit any user who generates a keystore on a current desktop JDK and deploys to an older device.
 *
 * `JKS` first is also the cheapest mitigation for it: a JKS file carries its own integrity check and no
 * PBKDF2 parameters, so it opens on every API level this app supports.
 *
 * ## Why every error is reported
 *
 * Reporting only the last attempt is what made the original failure unreadable: it named `Wrong version of
 * key store` from BKS while the useful answer (PKCS12 could not read an AES-256 keystore) was discarded.
 * A caller that gets one message cannot tell "wrong password" from "unsupported format".
 */
function loadKeyStore(ksPath, ksPass) {
    var pass = (ksPass == null || ksPass.length == 0)
        ? null : new java.lang.String(ksPass).toCharArray();
    var types = ["JKS", "PKCS12", "BKS"];
    var failures = [];
    for (var i = 0; i < types.length; i++) {
        var ins = null;
        try {
            var ks = java.security.KeyStore.getInstance(types[i]);
            ins = new java.io.FileInputStream(new java.io.File(ksPath));
            ks.load(ins, pass);
            log(null, "keystore opened as " + types[i]);
            return ks;
        } catch (e) {
            failures.push(types[i] + ": " + describe(e));
        } finally {
            if (ins != null) try { ins.close(); } catch (e2) { }
        }
    }
    throw "cannot open keystore " + ksPath + " (tried " + types.join("/") + "): " + failures.join(" | ");
}

// ─────────────────────────── UI (native Android views) ───────────────────────────

function label(a, text, size, textColor, bold) {
    var t = new Packages.android.widget.TextView(a);
    t.setText(text);
    t.setTextSize(size);
    t.setTextColor(color(textColor));
    if (bold) t.setTypeface(null, Packages.android.graphics.Typeface.BOLD);
    return t;
}

/** A titled, collapsible card: tapping the header toggles the body. */
function makePanel(a, title, expanded) {
    var card = new Packages.android.widget.LinearLayout(a);
    card.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    card.setBackgroundColor(color('#FFFFFF'));
    var p = dp(a, 12);
    card.setPadding(p, dp(a, 10), p, dp(a, 10));
    var lp = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
    lp.setMargins(dp(a, 12), dp(a, 10), dp(a, 12), 0);
    card.setLayoutParams(lp);

    var header = label(a, '', 15, ACCENT, true);
    card.addView(header);

    var body = new Packages.android.widget.LinearLayout(a);
    body.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    card.addView(body);

    var isOpen = expanded === true;
    function render() {
        header.setText((isOpen ? '\u25BC ' : '\u25B6 ') + title);
        body.setVisibility(isOpen
            ? Packages.android.view.View.VISIBLE : Packages.android.view.View.GONE);
    }
    header.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function (v) { isOpen = !isOpen; render(); }
    }));
    render();

    return { card: card, body: body };
}

/** Label + single-line EditText, registered so an action can read it back by key. */
function addField(a, parent, key, text, value, placeholder) {
    parent.addView(label(a, text, 12, '#666666', false));

    var input = new Packages.android.widget.EditText(a);
    input.setHint(placeholder == null ? '' : placeholder);
    if (value != null && String(value).length > 0) input.setText(String(value));
    input.setTextSize(13);
    input.setTextColor(color('#222222'));
    input.setSingleLine(true);
    // A plain background colour so the box is legible on the white card.
    input.setBackgroundColor(color('#F0F0F5'));
    var p = dp(a, 8);
    input.setPadding(p, p, p, p);
    parent.addView(input);

    mFields[key] = input;
    return input;
}

function addButton(a, parent, text, onTap) {
    var b = new Packages.android.widget.Button(a);
    b.setText(text);
    b.setTextSize(13);
    b.setTextColor(color('#FFFFFF'));
    b.setBackgroundColor(color(ACCENT));
    var lp = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
    lp.setMargins(0, dp(a, 8), 0, 0);
    b.setLayoutParams(lp);
    b.setOnClickListener(new JavaAdapter(Packages.android.view.View.OnClickListener, {
        onClick: function (v) { onTap(); }
    }));
    parent.addView(b);
    return b;
}

function appendLog(line) {
    mLogLines.push(line);
    if (mLogLines.length > 60) mLogLines.shift();
    if (mLogText != null) mLogText.setText(mLogLines.join('\n'));
}

function setHint(msg, isError) {
    if (mHint == null) return;
    mHint.setText(msg);
    mHint.setBackgroundColor(color(isError ? '#FFE4E6' : '#FFF8D6'));
    mHint.setTextColor(color(isError ? '#B00020' : '#333333'));
}

/**
 * Run [body] on a background thread, then report to the UI on the main thread.
 *
 * Heavy work must not run inline: merging and signing touch multi-MB APKs. Rhino
 * callbacks from a worker thread are safe here because ScriptExecutor serializes
 * script access with a scope lock — but Android views may only be touched from the
 * thread that built them, so anything that writes to a view has to happen in
 * [onSuccessUi] instead (measured: doing it in [body] throws
 * `CalledFromWrongThreadException`).
 *
 * [onSuccessUi] optionally turns the worker's result into the message shown; returning
 * a string from it replaces the default message.
 */
function run(a, op, body, onSuccessUi) {
    if (mBusy) {
        setHint('有操作正在进行，请稍候', true);
        return;
    }
    mBusy = true;
    setHint(op + ' 进行中…', false);
    appendLog('[' + op + '] 开始');

    var worker = new java.lang.Thread(new JavaAdapter(java.lang.Runnable, {
        run: function () {
            var result = null;
            var error = null;
            try {
                result = body();
            } catch (e) {
                error = describe(e);
                log(a, op + " failed: " + e);
            }
            var fResult = result;
            var fError = error;
            a.runOnUiThread(new JavaAdapter(java.lang.Runnable, {
                run: function () {
                    mBusy = false;
                    var message = fResult == null ? "" : String(fResult);
                    if (fError == null && onSuccessUi != null) {
                        // A view update that fails should surface as this operation's
                        // failure, not kill the UI callback.
                        try {
                            var replaced = onSuccessUi(fResult);
                            if (replaced != null) message = String(replaced);
                        } catch (e2) {
                            fError = describe(e2);
                            log(a, op + " ui step failed: " + e2);
                        }
                    }
                    if (fError == null) {
                        setHint('成功 [' + op + ']: ' + message, false);
                        appendLog('[' + op + '] 成功: ' + message);
                        Packages.android.widget.Toast.makeText(a, op + ' 成功',
                            Packages.android.widget.Toast.LENGTH_SHORT).show();
                    } else {
                        setHint('失败 [' + op + ']: ' + fError, true);
                        appendLog('[' + op + '] 失败: ' + fError);
                        Packages.android.widget.Toast.makeText(a, op + ' 失败',
                            Packages.android.widget.Toast.LENGTH_LONG).show();
                    }
                }
            }));
        }
    }));
    worker.setDaemon(true);
    worker.start();
}

function buildUi(a) {
    var root = new Packages.android.widget.LinearLayout(a);
    root.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    root.setBackgroundColor(color('#F5F6FA'));

    var title = label(a, 'APK Modifier', 20, '#FFFFFF', true);
    title.setGravity(Packages.android.view.Gravity.CENTER);
    title.setBackgroundColor(color(ACCENT));
    var tp = dp(a, 16);
    title.setPadding(tp, tp, tp, tp);
    root.addView(title);

    mHint = label(a, '就绪：等待操作', 12, '#333333', false);
    mHint.setBackgroundColor(color('#FFF8D6'));
    var hp = dp(a, 10);
    mHint.setPadding(hp, hp, hp, hp);
    var hlp = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
    hlp.setMargins(dp(a, 12), dp(a, 8), dp(a, 12), 0);
    mHint.setLayoutParams(hlp);
    root.addView(mHint);

    var scroll = new Packages.android.widget.ScrollView(a);
    var slp = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT, 0, 1.0);
    scroll.setLayoutParams(slp);
    var column = new Packages.android.widget.LinearLayout(a);
    column.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    scroll.addView(column);
    root.addView(scroll);

    // ---- 1. merge
    var p1 = makePanel(a, '1. 提取并合并 APK (universal)', true);
    addField(a, p1.body, 'mWork', 'workPath (合并工作目录)', workPath(a, 'merge_work'), null);
    addField(a, p1.body, 'mOut', 'outPath (输出 apk)', workPath(a, 'universal.apk'), null);
    addButton(a, p1.body, '提取并合并', function () {
        run(a, 'merge', function () {
            return mergeApks(a, fv('mWork') || workPath(a, 'merge_work'),
                fv('mOut') || workPath(a, 'universal.apk'));
        });
    });
    column.addView(p1.card);

    // ---- 2. manifest
    var p2 = makePanel(a, '2. 查看 / 编辑 Manifest', true);
    addField(a, p2.body, 'eIn', 'inPath (输入 apk)', workPath(a, 'universal.apk'), null);
    addField(a, p2.body, 'eOut', 'outPath (输出 apk)', workPath(a, 'edited.apk'), null);
    addButton(a, p2.body, '读取 Manifest 到编辑框', function () {
        run(a, 'readManifest', function () {
            return readManifest(a, fv('eIn') || workPath(a, 'universal.apk'));
        }, function (xml) {
            // Touching a view from the worker thread throws
            // CalledFromWrongThreadException, so the box is filled here, in the
            // main-thread completion callback.
            mFields['manifestBox'].setText(xml);
            return xml.length + ' 字符';
        });
    });
    p2.body.addView(label(a, 'AndroidManifest.xml (可编辑)', 12, '#666666', false));
    var box = new Packages.android.widget.EditText(a);
    box.setHint('点“读取 Manifest 到编辑框”载入…');
    box.setTextSize(11);
    box.setTextColor(color('#222222'));
    box.setBackgroundColor(color('#FFFFFF'));
    box.setGravity(Packages.android.view.Gravity.TOP);
    box.setMinLines(8);
    box.setVerticalScrollBarEnabled(true);
    mFields['manifestBox'] = box;
    p2.body.addView(box);
    addButton(a, p2.body, '导出编辑后的 Manifest', function () {
        run(a, 'writeManifest', function () {
            var t = mFields['manifestBox'].getText();
            return writeManifest(a, fv('eIn') || workPath(a, 'universal.apk'),
                fv('eOut') || workPath(a, 'edited.apk'), t == null ? '' : String(t));
        });
    });
    p2.body.addView(label(a, '或：结构化快捷编辑（留空则不改）', 12, '#999999', false));
    addField(a, p2.body, 'ePkg', '新包名 (可选)', '', '如 io.example.modified');
    addField(a, p2.body, 'eVer', '新 versionName (可选)', '', '如 9.9.9');
    addButton(a, p2.body, '结构化改包名/版本并导出', function () {
        run(a, 'editManifest', function () {
            return editManifest(a, fv('eIn') || workPath(a, 'universal.apk'),
                fv('eOut') || workPath(a, 'edited.apk'), fv('ePkg'), fv('eVer'));
        });
    });
    column.addView(p2.card);

    // ---- 3. sign
    var p3 = makePanel(a, '3. 打包并重新签名', true);
    addField(a, p3.body, 'sIn', 'inPath (待签 apk)', workPath(a, 'edited.apk'), null);
    addField(a, p3.body, 'sOut', 'outPath (签名输出)', workPath(a, 'signed.apk'), null);
    addField(a, p3.body, 'sKs', 'ksPath (keystore 路径)', defaultKeystore(a), null);

    // Pick an existing keystore from anywhere SAF can reach. The bytes are copied into the
    // app's own directory: `loadKeyStore` opens a **File**, and a content URI is not one, so a
    // picked file has to be materialised before it can be used.
    addButton(a, p3.body, '从文件选择 keystore（SAF）', function () {
        var intent = new Packages.android.content.Intent(
                Packages.android.content.Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Packages.android.content.Intent.CATEGORY_OPENABLE);
        // `*/*` rather than a keystore MIME type: `.keystore`/`.jks`/`.p12` files are usually
        // reported as application/octet-stream, and filtering by type hides them.
        intent.setType('*/*');
        // Pin the AOSP picker. On this device `ACTION_OPEN_DOCUMENT` resolves to **two**
        // activities — `com.android.documentsui.picker.PickActivity` and vivo's own
        // `com.android.filemanager.selector.view.SelectorHomeActivity` — and the vendor one is
        // the default. It does not behave like a document picker: its row tap and its "open"
        // button both launch a *viewer* (an `intentresolver` chooser) instead of returning a
        // URI, so the result never arrives.
        //
        // The component is set unconditionally, without a `resolveActivity` pre-check: that
        // check returns the *default* handler (the vendor one), so testing it and then
        // clearing the component again on "not found" defeats the whole point. If AOSP's
        // picker is absent, `startActivityForResult` throws and is retried implicitly below.
        var picker = new Packages.android.content.ComponentName(
                "com.android.documentsui", "com.android.documentsui.picker.PickActivity");
        intent.setComponent(picker);
        try {
            a.startActivityForResult(intent, REQ_PICK_KEYSTORE);
        } catch (e) {
            log(a, 'AOSP picker unavailable, falling back to the default: ' + e);
            intent.setComponent(null);
            a.startActivityForResult(intent, REQ_PICK_KEYSTORE);
        }
    });

    addButton(a, p3.body, '新建 keystore（生成新密钥）', function () {
        showCreateKeystoreDialog(a);
    });
    // The two below are about key material the user already has. Kept next to "新建" because they
    // are alternative ways to arrive at "a keystore the sign step can use", and the panel is where
    // that choice is made.
    addButton(a, p3.body, '导入已有私钥 → keystore', function () {
        showImportKeystoreDialog(a);
    });
    addButton(a, p3.body, '转换 keystore / 改口令', function () {
        showRekeyKeystoreDialog(a);
    });

    addField(a, p3.body, 'sKsPass', 'ksPass (keystore 口令)', 'android', null);
    addField(a, p3.body, 'sAlias', 'alias (密钥别名)', 'androiddebugkey', '留空取第一个');
    addField(a, p3.body, 'sKeyPass', 'keyPass (密钥口令)', 'android', null);
    addButton(a, p3.body, '打包并签名', function () {
        run(a, 'sign', function () {
            return signApk(a, fv('sIn') || workPath(a, 'edited.apk'),
                fv('sOut') || workPath(a, 'signed.apk'),
                fv('sKs') || defaultKeystore(a), fv('sKsPass'), fv('sAlias'), fv('sKeyPass'));
        });
    });

    // Publish the signed APK somewhere the user can tap it.
    //
    // The in-app install cannot run on this device — the uid-0 UserService is killed by a vendor security
    // component — so the only route that needs no host connection is "put the file where the user can
    // reach it". SAF is what makes that possible: the picker lets the user choose Downloads, a cloud
    // folder, or anything else, and the system grants this app write access to the chosen destination for
    // exactly that one file. No storage permission is involved, which is why this works on a build that
    // declares none.
    //
    // Deliberately a button rather than a provider method: `ACTION_CREATE_DOCUMENT` needs
    // `startActivityForResult`, and a ContentProvider has no Activity to start it from. The result comes
    // back through `onActivityResult` below.
    addButton(a, p3.body, '导出已签名 APK（SAF，可安装）', function () {
        var src = fv('sOut') || workPath(a, 'signed.apk');
        var f = new java.io.File(String(src));
        if (!f.isFile()) {
            setHint('没有可导出的 APK: ' + f.getAbsolutePath(), true);
            return;
        }
        try {
            var intent = new Packages.android.content.Intent(
                Packages.android.content.Intent.ACTION_CREATE_DOCUMENT);
            intent.addCategory(Packages.android.content.Intent.CATEGORY_OPENABLE);
            // The MIME type decides which picker entries are offered; the installer needs this one for
            // the file to be recognised as an APK once the user taps it.
            intent.setType('application/vnd.android.package-archive');
            intent.putExtra(Packages.android.content.Intent.EXTRA_TITLE,
                new java.lang.String(f.getName()));
            pendingExportPath = f.getAbsolutePath();
            a.startActivityForResult(intent, REQ_EXPORT_APK);
            setHint('请选择保存位置（选「下载」即可在文件管理器里看到）', false);
        } catch (eExport) {
            pendingExportPath = null;
            setHint('无法打开保存对话框: ' + describe(eExport), true);
        }
    });
    column.addView(p3.card);

    mLogText = label(a, 'work dir: ' + workDir(a).getAbsolutePath()
        + '\n就绪。点标题展开各操作的参数。', 11, '#333333', false);
    mLogText.setBackgroundColor(color('#FFFFFF'));
    var lp = new Packages.android.widget.LinearLayout.LayoutParams(
        Packages.android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
        Packages.android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
    lp.setMargins(dp(a, 12), dp(a, 12), dp(a, 12), dp(a, 12));
    mLogText.setLayoutParams(lp);
    mLogText.setPadding(dp(a, 10), dp(a, 10), dp(a, 10), dp(a, 10));
    column.addView(mLogText);

    return root;
}

/**
 * Publish every operation over the bridge socket, so a CLI in the sandbox can reach this app **without `rish`**.
 *
 * `provider.js` already had the right shape — one method in, one JSON string out — and its own header said the
 * socket was meant to be the CLI's primary route ("This file is for callers outside the sandbox"). It just was
 * never wired. `dispatch` there takes a `Context` instead of a `Provider`, so both transports now run the same
 * code and cannot drift.
 *
 * Registered on `onCreate` rather than lazily: the socket has to exist before a CLI looks for it, or the first
 * call after every app start reads "nobody is listening" — exactly the confusion this removes.
 */
function registerBridge(a) {
    try {
        if (typeof registerBridgeHandler !== "function") {
            log(a, "bridge: host has no registerBridgeHandler; socket route unavailable");
            return;
        }
        var ok = registerBridgeHandler("apkmodifier", function (method, arg) {
            // `arg` arrives as text (or null); the shared dispatch parses it itself, so it is passed straight
            // through. `a` is the Activity, which is a `Context`; the shared dispatch takes a Context, so the same
            return ApkModifierApi.dispatch(a, method, arg, null);
        });
        log(a, "bridge: registered apkmodifier handler -> " + ok + " (ctx=" + (a != null) + ")");
    } catch (e) {
        log(a, "bridge: registration failed: " + describe(e));
    }
}

function onCreate(a, savedInstanceState) {
    try {
        mRootView = buildUi(a);
        a.setContentView(mRootView);
        log(a, "apkmodifier ready, work=" + workDir(a).getAbsolutePath());
        registerBridge(a);
    } catch (e) {
        // Surface construction failures on screen: the app otherwise shows a blank
        // window and the reason exists only in logcat.
        log(a, "buildUi failed: " + e);
        var t = new Packages.android.widget.TextView(a);
        t.setText("apkmodifier 初始化失败:\n" + describe(e));
        t.setTextColor(color('#B00020'));
        t.setPadding(dp(a, 16), dp(a, 16), dp(a, 16), dp(a, 16));
        a.setContentView(t);
    }
}

// ─────────────────────────── keystore: create / import ───────────────────────────

/**
 * Dialog that collects what a keystore needs, then generates it.
 *
 * Fields are prefilled with values that are **known to work** with `signApk`: PKCS12, a 2048
 * bit RSA key and matching store/key passwords. An empty password is rejected rather than
 * defaulted, because PKCS12 does not accept one and the failure would surface later, at
 * signing time.
 */
function showCreateKeystoreDialog(a) {
    var box = new Packages.android.widget.LinearLayout(a);
    box.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    var pad = dp(a, 12);
    box.setPadding(pad, pad, pad, pad);
    var dialogFields = {};

    function row(key, labelText, value, hint) {
        box.addView(label(a, labelText, 12, '#666666', false));
        var input = new Packages.android.widget.EditText(a);
        input.setText(String(value));
        if (hint != null) input.setHint(hint);
        input.setTextSize(13);
        input.setSingleLine(true);
        dialogFields[key] = input;
        box.addView(input);
    }

    row('name', '文件名 (写入 assets/)', 'my-release.keystore', null);
    row('pass', '口令 (keystore / key 共用)', 'android', null);
    row('alias', 'alias', 'mykey', null);
    row('cn', 'CN (常用名)', 'Android Release', null);
    row('org', 'O (组织，可空)', 'DSH', null);
    row('days', '有效期 (天)', '10000', null);

    function read(key) {
        var t = dialogFields[key].getText();
        if (t == null) return '';
        // `.toString()` gives a real `java.lang.String`; `String(t)` would give a JS string,
        // and the difference is not cosmetic — see the note on the subject below.
        return t.toString();
    }

    new Packages.android.app.AlertDialog.Builder(a)
        .setTitle('新建 keystore')
        .setView(box)
        .setPositiveButton('创建', new JavaAdapter(
                Packages.android.content.DialogInterface.OnClickListener, {
            onClick: function(dialog, which) {
                var name = read('name');
                var pass = read('pass');
                if (name.length === 0) { setHint('文件名不能为空', true); return; }
                if (pass.length === 0) {
                    // PKCS12 has no concept of an empty password; refusing here beats a
                    // confusing failure at signing time.
                    setHint('口令不能为空（PKCS12 要求）', true);
                    return;
                }
                var target = keystoreAssetPath(a, name);
                run(a, 'createKeystore', function() {
                    return createKeystore(a, target, pass, read('alias'), pass,
                            read('cn'), read('org'), read('days'), 2048);
                }, function(path) {
                    // Point the sign step at the new keystore and fill in its credentials, so
                    // the app is immediately usable without retyping anything.
                    setFieldValue('sKs', path);
                    setFieldValue('sKsPass', pass);
                    setFieldValue('sAlias', read('alias'));
                    setFieldValue('sKeyPass', pass);
                    return path;
                });
            }
        }))
        .setNegativeButton('取消', null)
        .show();
}

// ─────────────────────── keystore: import an existing key ───────────────────────
//
// Two dialogs, both about key material the user already has:
//   showImportKeystoreDialog — wrap a private key (+ optional certificate) into PKCS12
//   showRekeyKeystoreDialog  — copy an entry into a new PKCS12 with new passwords
//
// They are separate from `showCreateKeystoreDialog` because the outcome is different in a way the
// user has to understand: generating produces a new identity, importing reproduces an existing one —
// and only an import **with the original certificate** can update an already-installed app. The
// panel tells them which case happened instead of leaving it to be discovered at install time.

/**
 * Copy a `content://` URI into the app's own directory and return the path.
 *
 * `loadKeyStore` and the key loader both need a real `File`; `KeyStore.load` cannot read a content
 * URI, and a temporary grant would not survive a restart.
 */
function materialisePickedFile(a, uri, destDir, fallbackName) {
    var name = fallbackName;
    try {
        var cursor = a.getContentResolver().query(uri, null, null, null, null);
        if (cursor != null) {
            try {
                var idx = cursor.getColumnIndex("_display_name");
                if (idx >= 0 && cursor.moveToFirst()) {
                    var shown = cursor.getString(idx);
                    if (shown != null && String(shown).length > 0) {
                        name = String(shown).replace(/^.*[\\\/]/, '');
                    }
                }
            } finally { try { cursor.close(); } catch (eC) { } }
        }
    } catch (eName) {
        log(a, 'could not read the picked name, using ' + name + ': ' + eName);
    }

    var dir = new java.io.File(destDir);
    if (!dir.isDirectory()) dir.mkdirs();
    var dest = new java.io.File(dir, name);

    var input = a.getContentResolver().openInputStream(uri);
    if (input == null) throw 'cannot open the picked file';
    var out = new java.io.FileOutputStream(dest);
    var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
    var total = 0, n;
    try {
        while ((n = input.read(buf)) > 0) { out.write(buf, 0, n); total += Number(n); }
    } finally {
        try { out.close(); } catch (e) { }
        try { input.close(); } catch (e) { }
    }
    log(a, 'picked file copied: ' + dest.getAbsolutePath() + ' (' + total + ' bytes)');
    return dest.getAbsolutePath();
}

/** A read-only row showing a path that a SAF pick fills in. */
function addPathRow(a, parent, key, labelText, hint) {
    var value = label(a, '（未选择）', 11, '#999999', false);
    mFields[key] = value;
    parent.addView(label(a, labelText, 12, '#666666', false));
    parent.addView(value);
    return value;
}

function showImportKeystoreDialog(a) {
    var box = new Packages.android.widget.LinearLayout(a);
    box.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    var pad = dp(a, 12);
    box.setPadding(pad, pad, pad, pad);
    var f = {};
    var picked = { key: null, cert: null };

    function row(key, text, value, hint) {
        box.addView(label(a, text, 12, '#666666', false));
        var input = new Packages.android.widget.EditText(a);
        input.setText(String(value));
        if (hint != null) input.setHint(hint);
        input.setTextSize(13);
        input.setSingleLine(true);
        f[key] = input;
        box.addView(input);
    }
    function read(key) {
        var t = f[key].getText();
        return t == null ? '' : t.toString();
    }
    function pathRow(key, text) {
        var v = label(a, '（未选择）', 11, '#999999', false);
        f[key] = v;
        box.addView(label(a, text, 12, '#666666', false));
        box.addView(v);
    }
    function pickButton(text, onUri) {
        addButton(a, box, text, function () {
            pickDocument(a, onUri);
        });
    }

    pathRow('keyFile', '私钥文件（必选；PEM 或 DER，PKCS#8 或 PKCS#1）');
    pickButton('选择私钥文件…', function (uri) {
        picked.key = materialisePickedFile(a, uri,
            new java.io.File(workDir(a), 'keys').getAbsolutePath(), 'private.key');
        f['keyFile'].setText(picked.key);
        f['keyFile'].setTextColor(color('#222222'));
    });

    pathRow('certFile', '证书文件（可选；强烈建议提供，见下）');
    pickButton('选择证书文件…', function (uri) {
        picked.cert = materialisePickedFile(a, uri,
            new java.io.File(workDir(a), 'keys').getAbsolutePath(), 'cert.pem');
        f['certFile'].setText(picked.cert);
        f['certFile'].setTextColor(color('#222222'));
    });
    box.addView(label(a,
        '提供原证书 → 签名与原来一致，可覆盖安装。\n'
        + '不提供 → 用该私钥自签一个证书：私钥相同，但签名不同，\n'
        + '覆盖安装会被系统拒绝（需先卸载，数据会丢失）。',
        11, '#8A6D3B', false));

    row('out', '输出 keystore 路径', new java.io.File(
        new java.io.File(a.getFilesDir(), "polyapps/apkmodifier"), 'assets/imported.keystore')
        .getAbsolutePath(), null);
    row('pass', '口令 (keystore / key 共用)', 'android', null);
    row('alias', 'alias', 'imported', null);
    row('cn', 'CN（仅自签证书时使用）', 'Android Release', null);
    row('org', 'O（可空）', '', null);
    row('days', '有效期 (天)', '10000', null);

    new Packages.android.app.AlertDialog.Builder(a)
        .setTitle('导入已有私钥 → keystore')
        .setView(box)
        .setPositiveButton('导入', new JavaAdapter(
                Packages.android.content.DialogInterface.OnClickListener, {
            onClick: function (dialog, which) {
                var keyPath = picked.key;
                if (keyPath == null || keyPath.length === 0) {
                    setHint('先选择私钥文件', true);
                    return;
                }
                var pass = read('pass');
                if (pass.length === 0) {
                    setHint('口令不能为空（PKCS12 要求）', true);
                    return;
                }
                var outPath = read('out');
                var certPath = picked.cert;
                var alias = read('alias');
                var cn = read('cn');
                var org = read('org');
                var days = read('days');
                run(a, 'importKeystore', function () {
                    var r = ApkModifier.importKeystore({
                        keyPath: keyPath,
                        certPath: certPath == null ? '' : certPath,
                        out: outPath,
                        alias: alias,
                        storePass: pass,
                        keyPass: pass,
                        cn: cn,
                        org: org,
                        validityDays: Number(days),
                    });
                    // Encode the two facts the UI has to report; a plain object cannot cross the
                    // worker/main boundary in this engine, so a string does.
                    return r.out + '\u0000' + (r.selfSigned ? '1' : '0')
                        + '\u0000' + r.certificateCount;
                }, function (result) {
                    var parts = String(result).split('\u0000');
                    setFieldValue('sKs', parts[0]);
                    setFieldValue('sKsPass', pass);
                    setFieldValue('sAlias', alias);
                    setFieldValue('sKeyPass', pass);
                    if (parts[1] === '1') {
                        return '已导入 ' + parts[0] + '（自签证书：私钥相同但签名不同，'
                            + '覆盖安装需先卸载）';
                    }
                    return '已导入 ' + parts[0] + '（沿用原证书，签名与原来一致）';
                });
            }
        }))
        .setNegativeButton('取消', null)
        .show();
}

function showRekeyKeystoreDialog(a) {
    var box = new Packages.android.widget.LinearLayout(a);
    box.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);
    var pad = dp(a, 12);
    box.setPadding(pad, pad, pad, pad);
    var f = {};
    var picked = { inPath: null };

    function row(key, text, value, hint) {
        box.addView(label(a, text, 12, '#666666', false));
        var input = new Packages.android.widget.EditText(a);
        input.setText(String(value));
        if (hint != null) input.setHint(hint);
        input.setTextSize(13);
        input.setSingleLine(true);
        f[key] = input;
        box.addView(input);
    }
    function read(key) {
        var t = f[key].getText();
        return t == null ? '' : t.toString();
    }

    box.addView(label(a, '源 keystore（必选；也用于把 BKS/JKS 转成 PKCS12）', 12, '#666666', false));
    var inLabel = label(a, '（未选择）', 11, '#999999', false);
    f['inPath'] = inLabel;
    box.addView(inLabel);
    addButton(a, box, '选择源 keystore…', function () {
        pickDocument(a, function (uri) {
            picked.inPath = materialisePickedFile(a, uri,
                new java.io.File(workDir(a), 'keys').getAbsolutePath(), 'source.keystore');
            inLabel.setText(picked.inPath);
            inLabel.setTextColor(color('#222222'));
        });
    });

    row('inPass', '源 keystore 口令', '', '必填');
    row('inKeyPass', '源 key 口令', '', '留空则同源口令');
    row('alias', 'alias', '', '留空取第一个');
    row('out', '输出 keystore 路径', new java.io.File(
        new java.io.File(a.getFilesDir(), "polyapps/apkmodifier"), 'assets/rekeyed.keystore')
        .getAbsolutePath(), null);
    row('pass', '新 keystore 口令', 'android', '必填');
    row('keyPass', '新 key 口令', '', '留空则同新 keystore 口令');

    new Packages.android.app.AlertDialog.Builder(a)
        .setTitle('转换 keystore / 改口令')
        .setView(box)
        .setPositiveButton('转换', new JavaAdapter(
                Packages.android.content.DialogInterface.OnClickListener, {
            onClick: function (dialog, which) {
                var inPath = picked.inPath;
                if (inPath == null || inPath.length === 0) {
                    setHint('先选择源 keystore', true);
                    return;
                }
                var inPass = read('inPass');
                if (inPass.length === 0) {
                    setHint('源 keystore 口令不能为空', true);
                    return;
                }
                var newPass = read('pass');
                if (newPass.length === 0) {
                    setHint('新口令不能为空', true);
                    return;
                }
                var outPath = read('out');
                var alias = read('alias');
                var inKeyPass = read('inKeyPass');
                var newKeyPass = read('keyPass');
                run(a, 'rekeyKeystore', function () {
                    var r = ApkModifier.rekeyKeystore({
                        inPath: inPath,
                        inStorePass: inPass,
                        inKeyPass: inKeyPass,
                        out: outPath,
                        alias: alias,
                        storePass: newPass,
                        keyPass: newKeyPass,
                    });
                    return r.out + '\u0000' + r.alias;
                }, function (result) {
                    var parts = String(result).split('\u0000');
                    setFieldValue('sKs', parts[0]);
                    setFieldValue('sKsPass', newPass);
                    setFieldValue('sAlias', parts[1]);
                    setFieldValue('sKeyPass', newKeyPass.length > 0 ? newKeyPass : newPass);
                    return '已转换 ' + parts[0] + '（alias=' + parts[1] + '）';
                });
            }
        }))
        .setNegativeButton('取消', null)
        .show();
}

/**
 * Open the AOSP document picker and hand the chosen URI to [onUri].
 *
 * The component is pinned for the reason documented on the sign panel's picker: on this device
 * `ACTION_OPEN_DOCUMENT` defaults to vivo's own file manager, whose rows launch a *viewer* instead of
 * returning a URI, so the result never arrives.
 */
function pickDocument(a, onUri) {
    var intent = new Packages.android.content.Intent(
            Packages.android.content.Intent.ACTION_OPEN_DOCUMENT);
    intent.addCategory(Packages.android.content.Intent.CATEGORY_OPENABLE);
    intent.setType('*/*');
    var picker = new Packages.android.content.ComponentName(
            "com.android.documentsui", "com.android.documentsui.picker.PickActivity");
    intent.setComponent(picker);
    pendingPickers.push(onUri);
    try {
        a.startActivityForResult(intent, REQ_PICK_GENERIC);
    } catch (e) {
        log(a, 'AOSP picker unavailable, falling back to the default: ' + e);
        intent.setComponent(null);
        a.startActivityForResult(intent, REQ_PICK_GENERIC);
    }
}

/** Where a generated keystore goes: `files/polyapps/apkmodifier/assets/<name>`. */
function keystoreAssetPath(a, name) {
    var clean = String(name).replace(/^.*[\\\/]/, '');   // no directory traversal
    if (clean.length === 0) clean = 'my-release.keystore';
    var dir = new java.io.File(new java.io.File(a.getFilesDir(),
            "polyapps/apkmodifier"), "assets");
    if (!dir.isDirectory()) dir.mkdirs();
    return new java.io.File(dir, clean).getAbsolutePath();
}

/** Set a `addField`-registered input's text by key. */
function setFieldValue(key, value) {
    var f = mFields[key];
    if (f != null) f.setText(String(value));
}

/**
 * SAF returned with a keystore.
 *
 * The picked `content://` URI is **copied into the app's own directory** before use:
 * `loadKeyStore` needs a real `File`, and `KeyStore.load` cannot read a content URI. Copying
 * also makes the choice stable — a temporary URI grant would not survive a restart.
 */
function onActivityResult(a, requestCode, resultCode, data) {
    var code = Number(requestCode);

    // SAF export of the signed APK.
    //
    // The picker returns a destination URI; copying into it is the whole job, and it is done with the
    // ContentResolver rather than by path — the destination may be a cloud provider with no filesystem
    // path at all. A zero-byte result is the failure to watch for: it means `openOutputStream` produced a
    // stream that was never written, which looks like success everywhere except the file's size.
    if (code === REQ_EXPORT_APK) {
        var srcPath = pendingExportPath;
        pendingExportPath = null;
        if (Number(resultCode) !== Number(Packages.android.app.Activity.RESULT_OK) || data == null) {
            setHint('已取消导出', false);
            return;
        }
        var destUri = data.getData();
        if (destUri == null) {
            setHint('没有拿到目标 URI', true);
            return;
        }
        if (srcPath == null) {
            setHint('导出源已丢失，请重新签名后再导出', true);
            return;
        }
        var srcFile = new java.io.File(String(srcPath));
        if (!srcFile.isFile()) {
            setHint('源文件不存在: ' + srcPath, true);
            return;
        }
        var written = -1;
        try {
            var ins = new java.io.FileInputStream(srcFile);
            var outs = a.getContentResolver().openOutputStream(destUri);
            if (outs == null) {
                setHint('无法写入所选位置', true);
                return;
            }
            try {
                var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
                var total = 0;
                var n;
                while ((n = ins.read(buf)) > 0) {
                    outs.write(buf, 0, n);
                    total += Number(n);
                }
                written = total;
            } finally {
                try { ins.close(); } catch (eIn) { }
                try { outs.close(); } catch (eOut) { }
            }
        } catch (eCopy) {
            setHint('导出失败: ' + describe(eCopy), true);
            return;
        }
        if (written <= 0) {
            // A silent zero-byte file is the failure mode this check exists for; reporting the byte
            // count makes it visible instead of looking like a successful export of an empty APK.
            setHint('导出结果为 0 字节，请重试', true);
            return;
        }
        setHint('已导出 ' + written + ' 字节。在文件管理器里找到它，点开即可安装。', false);
        log(a, "exported " + written + " bytes to " + destUri);
        return;
    }

    // A picker launched by `pickDocument`: hand the URI to whoever asked for it.
    if (code === REQ_PICK_GENERIC) {
        var cb = pendingPickers.shift();
        if (cb == null) return;
        if (Number(resultCode) !== Number(Packages.android.app.Activity.RESULT_OK) || data == null) {
            setHint('已取消选择文件', false);
            return;
        }
        var uri = data.getData();
        if (uri == null) {
            setHint('没有拿到文件 URI', true);
            return;
        }
        try {
            cb(uri);
            setHint('已选择文件', false);
        } catch (ePick) {
            setHint('读取所选文件失败: ' + describe(ePick), true);
        }
        return;
    }

    if (code !== REQ_PICK_KEYSTORE) return;

    if (Number(resultCode) !== Number(Packages.android.app.Activity.RESULT_OK) || data == null) {
        setHint('已取消选择 keystore', false);
        return;
    }
    run(a, 'importKeystore', function() {
        var uri = data.getData();
        if (uri == null) throw 'no uri';

        var dest = new java.io.File(importedKeystorePath(a));
        var parent = dest.getParentFile();
        if (parent != null && !parent.isDirectory()) parent.mkdirs();

        var input = a.getContentResolver().openInputStream(uri);
        if (input == null) throw 'cannot open the picked file';
        var out = new java.io.FileOutputStream(dest);
        var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
        var total = 0, n;
        try {
            while ((n = input.read(buf)) > 0) {
                out.write(buf, 0, n);
                total += Number(n);
            }
        } finally {
            try { out.close(); } catch (e) { }
            try { input.close(); } catch (e) { }
        }
        log(a, 'keystore: imported ' + total + ' bytes -> ' + dest.getAbsolutePath());
        return dest.getAbsolutePath() + '\u0000' + total;
    }, function(result) {
        var parts = String(result).split('\u0000');
        setFieldValue('sKs', parts[0]);
        return '已导入 ' + parts[0] + ' (' + parts[1] + ' 字节)';
    });
}
