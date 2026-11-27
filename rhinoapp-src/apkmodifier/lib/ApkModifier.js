// ApkModifier — the APK operations, with no UI.
//
// ## Why this is separate from `index.js`
//
// `index.js` is the Activity: fields, buttons, panels, a log view. The operations underneath
// (merge, manifest round-trip, keystore, sign) never needed any of that — their only use of the
// Activity was `getApplicationInfo()` and a `Log.i` call whose argument they ignored. Keeping them
// in the Activity meant they were reachable **only** by a person tapping buttons, which is exactly
// the limit that made "the agent edits its own APK" impossible.
//
// This file is that same code with the UI dependency dropped, so a Provider (which has a `Context`
// but no views) can call it. `index.js` will call into it too, so there is one implementation
// rather than two that drift.
//
// ## What a caller gets
//
// Every function returns its result and throws on failure; the caller decides how to report it.
// Nothing here touches a view, and nothing here assumes it runs on the UI thread — but the
// underlying ARSCLib/apksig work is CPU- and IO-heavy, so callers should stay off the main thread.

var ApkModifier = (function () {

    function log(msg) {
        Packages.android.util.Log.i("ApkModifier", String(msg));
    }

    /**
     * Coerce to a string, treating null and undefined as `""`.
     *
     * **Defined here, not imported.** This file used to rely on `provider.js` having declared `s` in the same
     * Rhino scope, which was true only while both lived in one script. Measured after the operations moved to
     * `lib/ApkModifierApi.js`: `keystore create` failed with `ReferenceError: "s" 未定义` because the *provider*
     * still had its own copy while this file — loaded into the same scope but evaluated first — did not.
     *
     * A helper this file needs belongs in this file. `ApkModifierApi.js` keeps its own copy for the same reason:
     * `lib/*.js` are evaluated in name order, so neither can assume the other ran first.
     */
    function s(v) {
        return v == null ? "" : String(v);
    }

    /** One readable line from a thrown value, Java `Throwable` or Rhino error alike. */
    function describe(t) {
        if (t == null) return "unknown error";
        try {
            if (t instanceof java.lang.Throwable) {
                var m = t.getMessage();
                return (m == null || String(m).length === 0) ? String(t.getClass().getName()) : String(m);
            }
        } catch (e) { }
        try {
            return String(t);
        } catch (e2) {
            return "unprintable error";
        }
    }

    /** A `java.io.File` from a path string, refusing an empty one early. */
    function file(path, what) {
        if (path == null || String(path).length === 0) throw "missing " + what + " path";
        return new java.io.File(String(path));
    }

    /** Copy [src] to [dst], replacing it. */
    function copyFile(src, dst) {
        var input = new java.io.FileInputStream(src);
        try {
            var output = new java.io.FileOutputStream(dst);
            try {
                var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 65536);
                var n;
                while ((n = input.read(buf)) > 0) output.write(buf, 0, n);
            } finally {
                output.close();
            }
        } finally {
            input.close();
        }
    }

    /**
     * Load an APK with a resource table that can resolve `@string/...` and friends.
     *
     * Without the framework resources, ARSCLib cannot re-encode a manifest whose attributes point
     * at resources, and the failure is `No resource found for version: 0` rather than anything
     * about the actual problem.
     */
    function loadApkWithFramework(path) {
        var module = Packages.com.reandroid.apk.ApkModule.loadApkFile(new java.io.File(String(path)));
        // Without the framework resources ARSCLib cannot resolve `@string/...` and fails to
        // decode the manifest at all: measured `IOException: Can not decode without package`.
        // The version is pinned rather than taken from the device because this is the resource
        // table bundled with ARSCLib; a mismatch only affects resource *display* names.
        module.setLoadDefaultFramework(true);
        module.initializeAndroidFramework(new java.lang.Integer(31));
        return module;
    }

    /**
     * Merge a split APK set into one universal APK.
     *
     * [splits] is an array of paths; the base APK must be first. `null` means "this app's own
     * installed APKs", which is what the UI used and what an agent updating itself wants.
     */
    function mergeApks(context, splitPaths, workDir, outPath) {
        var work = file(workDir, "work directory");
        if (!work.exists() && !work.mkdirs()) throw "cannot create work dir: " + work;

        var paths = [];
        if (splitPaths == null) {
            var info = context.getApplicationInfo();
            paths.push(String(info.sourceDir));
            var splits = info.splitSourceDirs;
            if (splits != null) {
                for (var i = 0; i < java.lang.reflect.Array.getLength(splits); i++) {
                    paths.push(String(splits[i]));
                }
            }
        } else {
            for (var j = 0; j < splitPaths.length; j++) paths.push(String(splitPaths[j]));
        }
        if (paths.length === 0) throw "merge: no input APKs";

        // Copy first: ApkBundle keeps file references, and reading them out of the live app
        // directory while the package manager may be touching it is how half-written reads happen.
        var staged = [];
        var dir = new java.io.File(work, "splits");
        if (!dir.exists() && !dir.mkdirs()) throw "cannot create " + dir;
        for (var k = 0; k < paths.length; k++) {
            var dst = new java.io.File(dir, "part" + k + ".apk");
            copyFile(new java.io.File(paths[k]), dst);
            staged.push(dst);
        }
        log("merge: staged " + staged.length + " apk(s) into " + dir);

        var outFile = new java.io.File(String(outPath));
        var parent = outFile.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) throw "cannot create " + parent;

        // One APK means nothing to merge: copy it and be done.
        //
        // Measured on device: `splitSourceDirs` is empty (`splits=0`), so this is the path every install
        // on this device takes. Going through ApkBundle for a single input would only add a way to fail.
        if (staged.length === 1) {
            copyFile(staged[0], outFile);
            log("merge: single APK, copied to " + outFile + " (" + outFile.length() + " bytes)");
            return outFile.getAbsolutePath();
        }

        // Several APKs: add them as **modules** and write the base one back out.
        //
        // `ApkBundle`'s API had to be discovered by trying calls, because reflecting over it is closed off
        // (Rhino's `Packages.X` is a class wrapper, not a `java.lang.Class`, so `getMethods()` is
        // unavailable). What that established, on this ARSCLib build:
        //
        //   addApkFile(File)   no such method   <- the original code called this, hence the TypeError
        //   addApk(File)       no such method
        //   getBaseApk()       no such method
        //   writeApk(...)      no such method
        //   addModule(ApkModule)  accepted
        //   getModules()       works, returns a Collection
        //
        // So the bundle takes loaded modules, not files. Writing via the base `ApkModule` uses the same
        // `module.writeApk(out)` call that the manifest path already relies on.
        var bundle = new Packages.com.reandroid.apk.ApkBundle();
        var modules = [];
        for (var m = 0; m < staged.length; m++) {
            var mod = Packages.com.reandroid.apk.ApkModule.loadApkFile(staged[m]);
            bundle.addModule(mod);
            modules.push(mod);
        }
        var count = modules.length;
        log("merge: added " + count + " module(s) to the bundle");
        if (count === 0) throw "merge: no modules were added";

        // The base APK is index 0 by construction: `staged[0]` is `ApplicationInfo.sourceDir`, the rest
        // come from `splitSourceDirs`.
        modules[0].writeApk(outFile);
        log("merge: wrote " + outFile + " (" + outFile.length() + " bytes)");
        return outFile.getAbsolutePath();
    }

    /** The APK's `AndroidManifest.xml`, decoded to XML text. */
    function readManifest(inPath) {
        var module = loadApkWithFramework(String(inPath));
        try {
            var manifest = module.getAndroidManifest();
            if (manifest == null) throw "no AndroidManifest in " + inPath;
            var writer = new java.io.StringWriter();
            var serializer = Packages.com.reandroid.xml.XMLFactory.newSerializer(writer);
            manifest.serialize(serializer);
            serializer.flush();
            var xml = String(writer.toString());
            if (xml.length === 0) throw "serialize produced empty xml";
            log("readManifest: " + inPath + " -> " + xml.length + " chars");
            return xml;
        } finally {
            try { module.close(); } catch (e) { }
        }
    }

    /**
     * Re-encode edited manifest XML into binary AXML and write a new APK.
     *
     * The output is **unsigned** — `setApkSignatureBlock(null)` drops the original signature
     * because any edit invalidates it. Callers must sign before installing.
     */
    function writeManifest(inPath, outPath, editedXml) {
        if (editedXml == null || String(editedXml).length === 0) throw "empty manifest xml";

        var module = loadApkWithFramework(String(inPath));
        try {
            var original = module.getAndroidManifest();
            if (original == null) throw "no AndroidManifest in " + inPath;

            // Reuse the original PackageBlock: typed attribute values and resource references
            // are resolved against it, so `@string/app_name` keeps working.
            var edited = new Packages.com.reandroid.arsc.chunk.xml.AndroidManifestBlock();
            edited.setPackageBlock(original.getPackageBlock());
            var parser = Packages.com.reandroid.xml.XMLFactory.newPullParser(String(editedXml));
            edited.parse(parser);
            edited.refresh();

            module.setManifest(edited);
            module.setApkSignatureBlock(null);
            var out = new java.io.File(String(outPath));
            module.writeApk(out);
            log("writeManifest: wrote " + out);
            return out.getAbsolutePath();
        } finally {
            try { module.close(); } catch (e) { }
        }
    }

    /** Structured edit of just the package name and/or versionName; empty means "leave as is". */
    function editManifest(inPath, outPath, newPkg, newVName) {
        var module = Packages.com.reandroid.apk.ApkModule.loadApkFile(new java.io.File(String(inPath)));
        try {
            var manifest = module.getAndroidManifest();
            if (manifest == null) throw "no AndroidManifest in " + inPath;
            if (newPkg != null && String(newPkg).length > 0) manifest.setPackageName(String(newPkg));
            if (newVName != null && String(newVName).length > 0) manifest.setVersionName(String(newVName));
            manifest.refresh();

            module.setApkSignatureBlock(null);
            var out = new java.io.File(String(outPath));
            module.writeApk(out);
            log("editManifest: wrote " + out + " pkg=" + manifest.getPackageName());
            return out.getAbsolutePath();
        } finally {
            try { module.close(); } catch (e) { }
        }
    }

    /**
     * Create a usable signing keystore (PKCS12).
     *
     * `keytool` is not on Android and BouncyCastle is not on this app's classpath, so the
     * certificate is assembled from `sun.security.x509` — present via the platform's BouncyCastle
     * integration, but hidden API, so every call goes through reflection.
     *
     * Measured trap: `X509CertInfo.set("algorithmID", ...)` needs a **`CertificateAlgorithmId`
     * wrapper**, not a bare `AlgorithmId`; the latter throws
     * `CertificateException: AlgorithmId class type invalid`.
     */
    /**
     * Create a usable signing keystore (PKCS12).
     *
     * Body reused verbatim from the Activity, which is where it was measured: keytool is not
     * on Android and BouncyCastle is not on this app's classpath, so the certificate is
     * assembled from `sun.security.x509` — hidden API, hence reflection for every call.
     */
    function createKeystore(outPath, ksPass, alias, keyPass, cn, org, validityDays, keySize) {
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
        log("keystore: generated RSA-" + bits + " key pair");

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
        log("keystore: subject=[" + javaSubject + "] class="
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
        log("keystore: self-signed certificate for " + javaSubject);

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
        log("keystore: wrote " + out.getAbsolutePath()
                + " (" + out.length() + " bytes), alias=" + alias);
        return out.getAbsolutePath();
    }

    /** Sign with V1+V2+V3. Output of `writeManifest` is unsigned, so this is mandatory. */
    function signApk(inPath, outPath, ksPath, ksPass, alias, keyPass) {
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

        log("sign: wrote " + out + " (" + out.length() + " bytes)");
        return out.getAbsolutePath();
    }

    function loadKeyStore(ksPath, ksPass) {
        var pass = (ksPass == null || ksPass.length == 0)
            ? null : new java.lang.String(ksPass).toCharArray();
        var types = ["PKCS12", "BKS"];
        var last = null;
        for (var i = 0; i < types.length; i++) {
            var ins = null;
            try {
                var ks = java.security.KeyStore.getInstance(types[i]);
                ins = new java.io.FileInputStream(new java.io.File(ksPath));
                ks.load(ins, pass);
                log(null, "keystore opened as " + types[i]);
                return ks;
            } catch (e) {
                last = e;
            } finally {
                if (ins != null) try { ins.close(); } catch (e2) { }
            }
        }
        throw "cannot open keystore (tried PKCS12/BKS): " + describe(last);
    }

    // ------------------------------------------------------------------ existing key material
    //
    // ## Why this is not just "the other half of createKeystore"
    //
    // `createKeystore` starts from `KeyPairGenerator`, so the private key is always new. These two
    // operate on a key the caller already has, which changes what can fail: the key may be PEM or
    // DER, PKCS#1 or PKCS#8, it may or may not come with a certificate, and the certificate may or
    // may not match it. Each of those is checked here rather than surfacing later as an opaque
    // apksig error.
    //
    // ## The certificate rule, which cannot be worked around
    //
    // A signature is (private key, certificate). apksig verifies that the certificate's public key
    // belongs to the private key doing the signing, so a keystore built from a key **without** its
    // original certificate has to self-sign a new one — and an APK signed that way will not update an
    // APK signed with the old certificate, even though the private key is identical. That is why
    // `--cert` exists and why the reply says which case happened: it is the difference between "this
    // replaces my installed app" and "this needs an uninstall first".

    /** Strip PEM armour and decode to bytes. Accepts bare base64 too. */
    function pemToBytes(text) {
        var body = s(text);
        var out = "";
        var lines = body.split("\n");
        for (var i = 0; i < lines.length; i++) {
            var line = s(lines[i]).replace(/\r/g, "");
            // Every armour line starts with dashes; anything else is payload.
            if (line.indexOf("-----") === 0) continue;
            out += line;
        }
        return java.util.Base64.getMimeDecoder().decode(new java.lang.String(out));
    }

    /**
     * Load a private key from DER bytes.
     *
     * Tries PKCS#8 first, then PKCS#1.
     *
     * PKCS#8 is what `openssl pkcs8` and modern tools emit and what `PKCS8EncodedKeySpec` reads.
     * PKCS#1 (`-----BEGIN RSA PRIVATE KEY-----`, the `openssl genrsa` default until recently) is a
     * different ASN.1 shape that Java has no public spec class for, so it is wrapped into a PKCS#8
     * envelope here — the two differ only by a small header, not by the numbers inside.
     */
    function loadPrivateKey(bytes, algorithm) {
        var alg = algorithm == null || s(algorithm).length === 0 ? "RSA" : s(algorithm);
        var kf = java.security.KeyFactory.getInstance(alg);
        try {
            return kf.generatePrivate(new java.security.spec.PKCS8EncodedKeySpec(bytes));
        } catch (ePkcs8) {
            log("private key is not PKCS#8 (" + describe(ePkcs8) + "), wrapping as PKCS#1");
            return kf.generatePrivate(
                new java.security.spec.PKCS8EncodedKeySpec(pkcs1ToPkcs8(bytes, alg)));
        }
    }

    /**
     * Wrap a PKCS#1 `RSAPrivateKey` / `ECPrivateKey` DER body into a PKCS#8 `PrivateKeyInfo`.
     *
     * PKCS#8 is:
     *
     *     PrivateKeyInfo ::= SEQUENCE {
     *       version             INTEGER (0),
     *       privateKeyAlgorithm AlgorithmIdentifier,
     *       privateKey          OCTET STRING   -- the PKCS#1 body, verbatim
     *     }
     *
     * so this builds the outer SEQUENCE and drops the original body in as the OCTET STRING. No
     * ASN.1 library is on the classpath, hence the hand-assembled DER: every length here is short
     * enough for the one- or two-byte form, and this checks that rather than assuming it.
     */
    function pkcs1ToPkcs8(pkcs1, algorithm) {
        var algOid = algorithm === "EC"
            // 1.2.840.10045.2.1 ecPublicKey, with 1.2.840.10045.3.1.7 prime256v1 as the curve.
            ? [0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
               0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]
            // 1.2.840.113549.1.1.1 rsaEncryption, with an explicit NULL parameter.
            : [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];

        var algSeq = derWrap(0x30, algOid);
        var octets = derWrap(0x04, pkcs1);
        var version = [0x02, 0x01, 0x00];

        var content = concatBytes(version, algSeq);
        content = concatBytes(content, octets);
        return derWrap(0x30, content);
    }

    /** DER TLV with a definite length in the short or extended form. */
    function derWrap(tag, body) {
        var n = body.length;
        var header;
        if (n < 0x80) {
            header = [tag, n];
        } else if (n < 0x100) {
            header = [tag, 0x81, n];
        } else if (n < 0x10000) {
            header = [tag, 0x82, (n >> 8) & 0xff, n & 0xff];
        } else {
            // A key this large is not a key; refuse rather than emit a malformed envelope.
            throw "DER body too large to wrap: " + n + " bytes";
        }
        var out = new Array(header.length + n);
        for (var i = 0; i < header.length; i++) out[i] = header[i];
        for (var j = 0; j < n; j++) out[header.length + j] = body[j];
        return out;
    }

    function concatBytes(a, b) {
        var out = new Array(a.length + b.length);
        for (var i = 0; i < a.length; i++) out[i] = a[i];
        for (var j = 0; j < b.length; j++) out[a.length + j] = b[j];
        return out;
    }

    /** Parse one or more X.509 certificates from PEM or DER bytes. */
    function loadCertificates(bytes) {
        var cf = java.security.cert.CertificateFactory.getInstance("X.509");
        var stream = new java.io.ByteArrayInputStream(bytes);
        var list = cf.generateCertificates(stream);
        if (list == null || list.isEmpty()) {
            throw "no certificate found in the supplied file";
        }
        var chain = [];
        for (var it = list.iterator(); it.hasNext(); ) chain.push(it.next());
        return chain;
    }

    /**
     * Whether [cert] certifies [privateKey].
     *
     * The check apksig will make anyway, done here so a mismatch is reported as a mismatch instead of
     * as a signature that "did not verify".
     */
    function keyMatchesCertificate(privateKey, cert) {
        var pub = cert.getPublicKey();
        var alg = s(privateKey.getAlgorithm());
        if (alg === "RSA") {
            // Compare the **byte encodings**, not the `BigInteger` objects.
            //
            // `java.util.Arrays.equals` has no `(BigInteger, BigInteger)` overload; passing the
            // objects made Rhino report `找不到方法 Arrays.equals(...)`, which the old `catch`
            // swallowed into `return false` — so a perfectly valid key and certificate were reported
            // as mismatched. `toByteArray()` gives the same big-endian form on both sides.
            //
            // `BigInteger.equals` would also work, but only when both values came from the same
            // implementation; the private key is `OpenSSLRSAPrivateCrtKey` and the public one is
            // `OpenSSLRSAPublicKey`, so comparing bytes avoids depending on that.
            var sameModulus = java.util.Arrays.equals(
                privateKey.getModulus().toByteArray(), pub.getModulus().toByteArray());
            var sameExponent = java.util.Arrays.equals(
                privateKey.getPublicExponent().toByteArray(), pub.getPublicExponent().toByteArray());
            if (!sameModulus || !sameExponent) {
                log("key/certificate mismatch: modulus equal=" + sameModulus
                    + " exponent equal=" + sameExponent);
            }
            return sameModulus && sameExponent;
        }
        // EC has no public exponent to compare, and the encoded public point is only available from
        // the certificate, so the algorithm is all that can be checked without a curve comparison.
        // apksig makes the real verification at signing time.
        return s(pub.getAlgorithm()) === alg;
    }

    /**
     * Build a self-signed certificate for [privateKey].
     *
     * Same `sun.security.x509` route as `createKeystore`, and the same reflection constraints (see
     * the notes there): every `Class` comes from `Class.forName`, and the subject must be a real
     * `java.lang.String`.
     */
    function selfSignedCert(privateKey, publicKey, cn, org, validityDays) {
        var CN = "sun.security.x509.";
        var cString = java.lang.Class.forName("java.lang.String");
        var cObject = java.lang.Class.forName("java.lang.Object");
        var cBigInteger = java.lang.Class.forName("java.math.BigInteger");
        var cDate = java.lang.Class.forName("java.util.Date");
        var cPublicKey = java.lang.Class.forName("java.security.PublicKey");
        var cPrivateKey = java.lang.Class.forName("java.security.PrivateKey");

        function javaInt(v) { return new java.lang.Integer(Number(v)); }

        var days = Number(validityDays) > 0 ? Number(validityDays) : 10000;
        var infoClass = java.lang.Class.forName(CN + "X509CertInfo");
        var info = infoClass.getConstructor().newInstance();
        var set = infoClass.getMethod("set", cString, cObject);

        set.invoke(info, "version", java.lang.Class.forName(CN + "CertificateVersion")
                .getConstructor(java.lang.Class.forName("java.lang.Integer").getField("TYPE").get(null))
                .newInstance(javaInt(2)));
        set.invoke(info, "serialNumber", java.lang.Class.forName(CN + "CertificateSerialNumber")
                .getConstructor(cBigInteger)
                .newInstance(java.math.BigInteger.valueOf(java.lang.System.currentTimeMillis())));

        // The CertificateAlgorithmId wrapper is required; a bare AlgorithmId throws
        // "AlgorithmId class type invalid".
        var algName = s(privateKey.getAlgorithm()) === "EC" ? "SHA256withECDSA" : "SHA256withRSA";
        var algorithmId = java.lang.Class.forName(CN + "AlgorithmId")
                .getMethod("get", cString).invoke(null, algName);
        set.invoke(info, "algorithmID", java.lang.Class.forName(CN + "CertificateAlgorithmId")
                .getConstructor(java.lang.Class.forName(CN + "AlgorithmId"))
                .newInstance(algorithmId));

        // A real java.lang.String, built by StringBuilder — a Rhino ConsString does not survive
        // X500Name's re-parse.
        var sb = new java.lang.StringBuilder();
        sb.append(new java.lang.String("CN="));
        sb.append(new java.lang.String(s(cn)));
        var orgText = s(org);
        if (orgText != null && orgText.length > 0) {
            sb.append(new java.lang.String(", O="));
            sb.append(new java.lang.String(orgText));
        }
        var subject = sb.toString();
        var name = java.lang.Class.forName(CN + "X500Name")
                .getConstructor(cString).newInstance(subject);
        set.invoke(info, "issuer", name);
        set.invoke(info, "subject", name);

        var now = java.lang.System.currentTimeMillis();
        set.invoke(info, "validity", java.lang.Class.forName(CN + "CertificateValidity")
                .getConstructor(cDate, cDate)
                .newInstance(new java.util.Date(now - 86400000),
                             new java.util.Date(now + days * 86400000)));
        set.invoke(info, "key", java.lang.Class.forName(CN + "CertificateX509Key")
                .getConstructor(cPublicKey).newInstance(publicKey));

        var certClass = java.lang.Class.forName(CN + "X509CertImpl");
        var cert = certClass.getConstructor(infoClass).newInstance(info);
        certClass.getMethod("sign", cPrivateKey, cString).invoke(cert, privateKey, algName);
        log("keystore: self-signed certificate " + subject);
        return cert;
    }

    /**
     * Build a PKCS12 keystore from key material the caller already has.
     *
     * Returns `{ out, selfSigned, certificateCount }` so the caller can say which of the two Android
     * cases applies: a supplied certificate means the signature can match an existing installation,
     * a self-signed one means it cannot.
     */
    function importKeystore(opts) {
        var o = opts || {};
        var keyPath = s(o.keyPath);
        if (keyPath.length === 0) throw "importKeystore: keyPath is required";
        var outPath = s(o.out);
        if (outPath.length === 0) throw "importKeystore: out is required";
        var alias = s(o.alias);
        if (alias.length === 0) throw "importKeystore: alias is required";

        var keyBytes = readBytes(keyPath);
        if (keyBytes.length === 0) throw "importKeystore: key file is empty: " + keyPath;
        // PEM or DER: PEM always starts with a dash, so the two paths are kept apart for a clearer
        // log rather than for correctness.
        var keyDer = looksLikePem(keyBytes) ? pemToBytes(new java.lang.String(keyBytes, "UTF-8"))
                                           : keyBytes;
        var privateKey = loadPrivateKey(keyDer, o.algorithm);
        log("keystore: loaded " + s(privateKey.getAlgorithm()) + " private key from " + keyPath);

        var chain = null;
        var selfSigned = false;

        var certPath = s(o.certPath);
        if (certPath.length > 0) {
            var certBytes = readBytes(certPath);
            if (certBytes.length === 0) throw "importKeystore: certificate file is empty: " + certPath;
            var certDer = looksLikePem(certBytes)
                ? pemToBytes(new java.lang.String(certBytes, "UTF-8")) : certBytes;
            chain = loadCertificates(certDer);
            // apksig signs with chain[0]; a mismatch there is the failure that looks like a corrupted
            // APK later, so it is refused here.
            if (!keyMatchesCertificate(privateKey, chain[0])) {
                throw "the certificate does not match the private key: its public key belongs to a "
                    + "different key pair, so signing with this pair would produce an APK the "
                    + "platform rejects";
            }
            log("keystore: using the supplied certificate chain (" + chain.length + " cert(s))");
        } else {
            // No certificate: self-sign one from the key's own public half.
            var publicKey = publicKeyOf(privateKey);
            chain = [selfSignedCert(privateKey, publicKey, o.cn == null ? "Polyquine" : o.cn,
                o.org, o.validityDays)];
            selfSigned = true;
            log("keystore: no certificate supplied, self-signed one from the given key");
        }

        var ks = java.security.KeyStore.getInstance("PKCS12");
        ks.load(null, null);
        var arr = java.lang.reflect.Array.newInstance(java.security.cert.Certificate, chain.length);
        for (var i = 0; i < chain.length; i++) arr[i] = chain[i];
        ks.setKeyEntry(alias, privateKey,
            new java.lang.String(keyPassOf(o)).toCharArray(), arr);

        writeKeyStore(ks, outPath, s(o.storePass));
        verifyKeyStore(outPath, s(o.storePass), alias, keyPassOf(o));
        return { out: outPath, selfSigned: selfSigned, certificateCount: chain.length };
    }

    /** PKCS12 key password falls back to the store password, matching keytool. */
    function keyPassOf(o) {
        var kp = o.keyPass == null ? "" : s(o.keyPass);
        return kp.length > 0 ? kp : s(o.storePass);
    }

    /**
     * The public key belonging to [privateKey].
     *
     * For RSA the CRT private key carries the modulus and public exponent, so it can be rebuilt
     * exactly. For EC the private key is a scalar and the point has to come from the certificate,
     * which Java does not expose as a public key — so an EC key must be accompanied by its
     * certificate. Reported as such rather than failing obscurely.
     */
    function publicKeyOf(privateKey) {
        var alg = s(privateKey.getAlgorithm());
        if (alg !== "RSA") {
            throw "cannot derive a " + alg + " public key from the private key alone; "
                + "supply the certificate with --cert";
        }
        var kf = java.security.KeyFactory.getInstance("RSA");
        // Every Class comes from Class.forName: `.class` is not reachable from Rhino (a JavaClass
        // exposes static members, not a `class` field).
        var cBigInteger = java.lang.Class.forName("java.math.BigInteger");
        var spec = java.lang.Class.forName("java.security.spec.RSAPublicKeySpec")
            .getConstructor(cBigInteger, cBigInteger)
            .newInstance(privateKey.getModulus(), privateKey.getPublicExponent());
        return kf.generatePublic(spec);
    }

    /**
     * Copy an entry from one keystore to another, optionally changing the passwords.
     *
     * This is how a keystore gets a new password, and how an entry is lifted out of a BKS/JKS store
     * into PKCS12 (what apksig reads).
     */
    function rekeyKeystore(opts) {
        var o = opts || {};
        var inPath = s(o.inPath);
        var outPath = s(o.out);
        if (inPath.length === 0) throw "rekeyKeystore: inPath is required";
        if (outPath.length === 0) throw "rekeyKeystore: out is required";

        var from = loadKeyStore(inPath, s(o.inStorePass));
        var alias = s(o.alias);
        if (alias.length === 0) {
            var aliases = from.aliases();
            if (!aliases.hasMoreElements()) throw "the source keystore has no entries";
            alias = s(aliases.nextElement());
            log("keystore: no alias given, using " + alias);
        }
        if (!from.containsAlias(alias)) {
            throw "the source keystore has no alias " + alias;
        }

        var inKeyPass = s(o.inKeyPass);
        if (inKeyPass.length === 0) inKeyPass = s(o.inStorePass);
        var key = from.getKey(alias, new java.lang.String(inKeyPass).toCharArray());
        if (key == null) throw "alias " + alias + " has no private key";
        var chain = from.getCertificateChain(alias);
        if (chain == null || chain.length === 0) {
            throw "alias " + alias + " has no certificate chain";
        }

        var outPass = s(o.storePass);
        var outKeyPass = s(o.keyPass);
        if (outKeyPass.length === 0) outKeyPass = outPass;

        var ks = java.security.KeyStore.getInstance("PKCS12");
        ks.load(null, null);
        ks.setKeyEntry(alias, key, new java.lang.String(outKeyPass).toCharArray(), chain);
        writeKeyStore(ks, outPath, outPass);
        verifyKeyStore(outPath, outPass, alias, outKeyPass);

        return { out: outPath, alias: alias, certificateCount: chain.length };
    }

    /** Read a file into a Java byte array; empty (not null) when it does not exist. */
    function readBytes(path) {
        var f = new java.io.File(s(path));
        if (!f.isFile()) return java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 0);
        var ins = new java.io.FileInputStream(f);
        try {
            var bos = new java.io.ByteArrayOutputStream();
            var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
            var n;
            while ((n = ins.read(buf)) > 0) bos.write(buf, 0, n);
            return bos.toByteArray();
        } finally {
            try { ins.close(); } catch (e) { }
        }
    }

    /** Whether these bytes are PEM text: they begin with a dash (or whitespace then a dash). */
    function looksLikePem(bytes) {
        for (var i = 0; i < bytes.length && i < 8; i++) {
            var b = bytes[i] & 0xff;
            if (b === 0x2d) return true;          // '-'
            if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) continue;
            return false;
        }
        return false;
    }

    function writeKeyStore(ks, outPath, storePass) {
        var out = new java.io.File(outPath);
        var parent = out.getParentFile();
        if (parent != null && !parent.isDirectory()) parent.mkdirs();
        var fos = new java.io.FileOutputStream(out);
        try {
            ks.store(fos, new java.lang.String(storePass).toCharArray());
        } finally {
            try { fos.close(); } catch (e) { }
        }
        log("keystore: wrote " + out.getAbsolutePath() + " (" + out.length() + " bytes)");
    }

    /** Read the written store back, so "written" is not mistaken for "usable". */
    function verifyKeyStore(path, storePass, alias, keyPass) {
        var back = loadKeyStore(path, storePass);
        if (!back.containsAlias(alias)) throw "keystore written but alias " + alias + " is missing";
        var k = back.getKey(alias, new java.lang.String(keyPass).toCharArray());
        if (k == null) throw "keystore written but the key cannot be read back";
        var chain = back.getCertificateChain(alias);
        if (chain == null || chain.length === 0) {
            throw "keystore written but alias " + alias + " has no certificate";
        }
        return true;
    }

    // ------------------------------------------------------------------ privileged operations
    //
    // ## Why a separate process
    //
    // `pm install` needs `INSTALL_PACKAGES`, which is signature-level: no app can hold it. The only
    // way to reach it from here is Shizuku's UserService, which runs as uid 0.
    //
    // ## Why its own tag
    //
    // `UserServiceBinder.request(ctx, tag, ...)` keys the binding by tag and uses it as the process
    // name suffix, so `apkmod` here and `virtdisp` there are **different processes with different
    // handlers**. One app breaking, restarting or being uninstalled cannot take the other's
    // privileged channel with it. That is why this does not reuse virtdisp's service, even though
    // that one already runs as root and would have worked.
    //
    // ## Why binding on demand is enough
    //
    // The CLI runs inside the proot sandbox, and proot is a **child of the app's main process**
    // (measured: `proot` PPID == the app pid). So a CLI invocation proves the app process is alive,
    // and it can start the bind itself — there is no "you must open the app first" state. The bind
    // is asynchronous because Shizuku delivers `onServiceConnected` on the main thread; a caller on
    // a background thread may wait for it, a caller on the main thread must not.

    /** Name of the handler inside this app's directory. */
    var HANDLER_REL = "host/handler.js";

    /** Shizuku UserService tag. Distinct from virtdisp's on purpose — see above. */
    var PRIV_TAG = "apkmod";

    var privService = null;
    var privHandle = -1;

    function appDir(ctx) {
        // The extracted app directory: `files/polyapps/apkmodifier`. The handler is loaded from a
        // plain path by `KeepAliveService`, so it has to be a real file, not an asset.
        var dir = ctx.getFilesDir();
        return new java.io.File(new java.io.File(dir, "polyapps"), "apkmodifier");
    }

    function handlerPath(ctx) {
        return new java.io.File(appDir(ctx), HANDLER_REL).getAbsolutePath();
    }

    /** Whether Shizuku is granted. `permissionState()` returns an object, not a string. */
    function shizukuReady() {
        try {
            if (typeof ShizukuHelper === "undefined" || !ShizukuHelper) return false;
            var st = ShizukuHelper.permissionState();
            return (st && st.state) === "granted";
        } catch (e) {
            return false;
        }
    }

    function onMainThread() {
        try {
            return java.lang.Thread.currentThread() === android.os.Looper.getMainLooper().getThread();
        } catch (e) {
            return true;
        }
    }

    /** Start the bind, or return the connected service. Never blocks. */
    function ensureBound(ctx) {
        if (privService != null && privHandle >= 0) {
            var alive = false;
            try { alive = privService.asBinder().pingBinder(); } catch (ePing) { alive = false; }
            if (alive) return privService;
            // A cached stub outlives the process behind it; `pingBinder()` is the honest check.
            log("ensureBound: cached stub is dead, rebinding");
            privService = null;
            privHandle = -1;
            try { Packages.io.github.wangmuy.polyquine.UserServiceBinder.INSTANCE.unbind(PRIV_TAG, false); } catch (eUn) { }
        }
        if (!shizukuReady()) {
            log("ensureBound: Shizuku is not granted");
            return null;
        }
        try {
            var keeper = Packages.io.github.wangmuy.polyquine.UserServiceBinder;
            var binding = keeper.INSTANCE.request(ctx, PRIV_TAG, 1);
            if (binding == null) return null;
            var stub = binding.service.get();
            if (stub == null) return null;   // still binding; not an error
            var h = Number(stub.load(handlerPath(ctx), "main", "{}"));
            if (h < 0) {
                log("ensureBound: handler failed to load at " + handlerPath(ctx));
                keeper.INSTANCE.unbind(PRIV_TAG, false);
                return null;
            }
            privService = stub;
            privHandle = h;
            log("ensureBound: handle=" + privHandle);
            return privService;
        } catch (e) {
            log("ensureBound threw: " + describe(e));
            return null;
        }
    }

    /**
     * Call the privileged handler with [payload].
     *
     * Off the main thread a pending bind is waited out (the callback needs the main thread); on the
     * main thread the call returns `{ ok:false, retry:true }` instead, because sleeping there would
     * block the very callback being waited for and the system kills the process for it.
     */
    function privileged(ctx, payload) {
        for (var attempt = 0; attempt < 2; attempt++) {
            var service = ensureBound(ctx);
            if (service == null && shizukuReady() && !onMainThread()) {
                var until = new java.util.Date().getTime() + 8000;
                while (service == null && new java.util.Date().getTime() < until) {
                    try { java.lang.Thread.sleep(150); } catch (eS) { break; }
                    service = ensureBound(ctx);
                }
            }
            if (service == null) {
                if (!shizukuReady()) {
                    return { ok: false, reason: "no-shizuku",
                        message: "Shizuku is not granted; install needs its uid-0 UserService" };
                }
                if (onMainThread()) {
                    return { ok: false, retry: true,
                        message: "privileged process still binding; ask again from a background thread" };
                }
                continue;
            }
            try {
                // `invoke(int handle, String method, String argsJson)` — three arguments, and the
                // method name is its own argument. Calling it as `invoke(handle, json)` reported
                // `InternalError: 找不到方法 "IKeepAlive.invoke(...)"`, which reads like the method is
                // missing but is really an arity mismatch.
                var method = String(payload.op);
                var argsJson = JSON.stringify(payload);
                var raw = service.invoke(privHandle, method, argsJson);
                var text = raw == null ? "" : String(raw);
                if (text.length === 0) {
                    return { ok: false, reason: "empty-reply",
                        message: "the handler returned nothing for '" + method
                            + "'; did host.expose() register it?" };
                }
                return JSON.parse(text);
            } catch (eInvoke) {
                log("privileged invoke threw: " + describe(eInvoke));
                // The service may have died between the ping and the call.
                privService = null;
                privHandle = -1;
            }
        }
        return { ok: false, reason: "unreachable",
            message: "the privileged process did not answer (is Shizuku running?)" };
    }

    /** Signing certificate digest of an installed package, or null when it is not installed. */
    function installedSignature(ctx, pkg) {
        var r = privileged(ctx, { op: "signature", package: String(pkg) });
        return r && r.ok ? r.signature : null;
    }

    /** Install [apkPath], replacing the app with the same package name and keeping its data. */
    function install(ctx, apkPath, pkg) {
        return privileged(ctx, { op: "install", apk: String(apkPath),
            package: pkg == null ? "" : String(pkg) });
    }

    /**
     * Put a signed APK where the **person** can tap it, and report that location.
     *
     * ## Why this instead of asking for a shell
     *
     * The in-process install goes through Shizuku's uid-0 UserService, and on this ROM that path dies:
     * `com.vivo.framework.securitydetect.DynamicLoadDetectManager` calls `android.os.Trace.endSection`,
     * which needs a native method the spawned `app_process` cannot resolve, so the app process is killed
     * and the provider returns `DeadObjectException`.
     *
     * The first fallback suggested running `pm install` from a root shell. That works, but it needs a
     * host connection — which defeats the point of an app that is supposed to be usable on the phone
     * alone.
     *
     * ## What was measured
     *
     * Copying to `/data/local/tmp` is not available to an ordinary app:
     *
     *   `/data/local/tmp`  is `drwxrwx--x shell shell`  -> EACCES
     *
     * But two locations are writable **without any storage permission**, and both are reachable by a
     * file manager:
     *
     *   `getExternalFilesDir(null)`  `/storage/emulated/0/Android/data/<pkg>/files`  -> wrote, len=2
     *   `/sdcard/Download`           `drwxrws--- u0_a0 media_rw`                    -> wrote, and
     *                                                                                 MediaStore listed it
     *                                                                                 after a scan broadcast
     *
     * `WRITE_EXTERNAL_STORAGE` is **not** granted, and neither write needed it. `Download` is preferred
     * because it is the place a person actually looks, and because the installer reads it as a different
     * app — a path under another app's `Android/data` is restricted on Android 11+.
     *
     * The MediaStore scan broadcast matters: without it the file exists but does not appear in the
     * Downloads UI on some ROMs.
     *
     * Returns `{ok, exported, command, ...}`. `command` is still included for anyone who prefers the
     * shell route, but it is no longer the only way out.
     */
    function exportForInstall(ctx, apkPath) {
        var src = new java.io.File(String(apkPath));
        if (!src.isFile()) {
            return { ok: false, reason: "missing-apk", message: "no such file: " + src.getAbsolutePath() };
        }

        var name = src.getName();
        var errors = [];

        // Preferred: Download, where a person looks. Falls back to the app's own external dir, which is
        // always writable but hidden from some file managers on newer Android.
        var candidates = [];
        candidates.push(new java.io.File("/sdcard/Download"));
        try {
            var ext = ctx.getExternalFilesDir(null);
            if (ext != null) candidates.push(ext);
        } catch (eExt) { }

        for (var i = 0; i < candidates.length; i++) {
            var dir = candidates[i];
            if (!dir.isDirectory() && !dir.mkdirs()) continue;
            var dst = new java.io.File(dir, name);
            try {
                copyFile(src, dst);
                // `copyFile` preserves the source bytes; readability is what the installer needs.
                try { dst.setReadable(true, false); } catch (ePerm) { }
                scanIntoMediaStore(ctx, dst);
                log("exportForInstall: " + dst.getAbsolutePath() + " (" + dst.length() + " bytes)");
                return {
                    ok: true,
                    exported: dst.getAbsolutePath(),
                    bytes: dst.length(),
                    // Kept so a caller that prefers the shell route has it, not as the only path.
                    command: "pm install -r -t " + dst.getAbsolutePath(),
                    note: "Open the file manager or Downloads app and tap " + name
                        + " to install it. Android will ask you to confirm.",
                };
            } catch (eCopy) {
                errors.push(dir.getAbsolutePath() + ": " + describe(eCopy));
            }
        }

        return {
            ok: false,
            reason: "export-failed",
            message: "no writable location was found for the APK",
            tried: errors,
        };
    }

    /**
     * Ask MediaStore to index a file we just wrote.
     *
     * Without this the file exists on disk but does not show up in the Downloads/Files UI on some ROMs —
     * measured: after the broadcast, `content query content://media/external/downloads` listed it.
     * A failure here is not fatal; the file is already there and a file manager browsing the folder will
     * still see it.
     */
    function scanIntoMediaStore(ctx, file) {
        try {
            var intent = new android.content.Intent("android.intent.action.MEDIA_SCANNER_SCAN_FILE");
            intent.setData(android.net.Uri.fromFile(file));
            ctx.sendBroadcast(intent);
        } catch (e) {
            log("media scan broadcast failed (harmless): " + describe(e));
        }
    }

    return {
        describe: describe,
        copyFile: copyFile,
        mergeApks: mergeApks,
        readManifest: readManifest,
        writeManifest: writeManifest,
        editManifest: editManifest,
        createKeystore: createKeystore,
        importKeystore: importKeystore,
        rekeyKeystore: rekeyKeystore,
        loadKeyStore: loadKeyStore,
        signApk: signApk,
        install: install,
        exportForInstall: exportForInstall,
        installedSignature: installedSignature,
        shizukuReady: shizukuReady,
        handlerPath: handlerPath,
    };
})();
