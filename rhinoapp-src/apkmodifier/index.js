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

function dp(a, v) {
    return Math.round(v * a.getResources().getDisplayMetrics().density);
}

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
    return new java.io.File(a.getFilesDir(), "hummerapps/apkmodifier/assets/debug.keystore")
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
 * Open a keystore, trying the formats Android actually ships.
 *
 * Android has no JKS provider, and the Android debug keystore is historically BKS
 * while modern keytool writes PKCS12, so both are attempted rather than guessed.
 */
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

function onCreate(a, savedInstanceState) {
    try {
        mRootView = buildUi(a);
        a.setContentView(mRootView);
        log(a, "apkmodifier ready, work=" + workDir(a).getAbsolutePath());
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
