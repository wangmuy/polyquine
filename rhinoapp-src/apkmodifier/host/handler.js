// apkmodifier's privileged handler — **only** what needs uid 0.
//
// ## Why so little lives here
//
// Reading and editing a manifest, creating a keystore, and signing are all ordinary file work: the
// app's own uid can do them, and it does (see `lib/ApkModifier.js`, called from `provider.js`). The
// one operation that genuinely needs privilege is `pm install`, because `INSTALL_PACKAGES` is
// signature-level and no app can hold it.
//
// So this handler is deliberately tiny. Putting the APK operations here as well would have been
// easier to write and worse to own: every one of them would then depend on Shizuku being granted and
// on a second process being alive, for no benefit.
//
// ## Why its own tag
//
// The host is reached through `UserServiceBinder.request(ctx, TAG, ...)`, and the tag names the
// process (`processNameSuffix`). `apkmodifier` uses `apkmod`; `virtdisp` uses `virtdisp`. They are
// separate processes with separate handlers, so one app being broken, restarted, or uninstalled
// cannot take the other's privileged channel with it — which is the whole point of keeping the two
// capabilities apart.
//
// ## Contract
//
// Exposed as `install`. `main(host)` registers it; the host forwards one JSON string in, one JSON
// string out. Everything returns `{ ok, ... }` and never throws across the binder boundary.

var apkmod = (function () {

    function log(msg) {
        Packages.android.util.Log.i("apkmod-handler", String(msg));
    }

    function s(v) {
        return v == null ? "" : String(v);
    }

    /** Run a command as this process's uid (0, courtesy of Shizuku) and collect its output. */
    function run(argv, timeoutMs) {
        var p = java.lang.Runtime.getRuntime().exec(argv);
        var out = readAll(p.getInputStream());
        var err = readAll(p.getErrorStream());
        var code = Number(p.waitFor());
        return { exit: code, stdout: out, stderr: err };
    }

    /**
     * Read a stream fully.
     *
     * `readAllBytes()` is API 33+ and this project's minSdk is 26, so a buffer loop is required.
     * The buffer must be a real `byte[]`, built through reflection: a JS array cannot be passed to
     * `read(byte[])`.
     */
    function readAll(stream) {
        var bos = new java.io.ByteArrayOutputStream();
        var buf = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
        try {
            var n;
            while ((n = stream.read(buf)) > 0) bos.write(buf, 0, n);
            return String(bos.toString("UTF-8"));
        } finally {
            try { stream.close(); } catch (e) { }
        }
    }

    /**
     * The signing certificate digest of an installed package, as the platform reports it.
     *
     * Used only to make an install failure legible: when the package manager refuses with
     * `INSTALL_FAILED_UPDATE_INCOMPATIBLE`, the useful fact is *which* key the installed app has, and
     * only the platform knows that. Returns null when the package is not installed.
     */
    function installedSignature(pkg) {
        var r = run(["sh", "-c", "dumpsys package " + s(pkg) + " 2>/dev/null | grep -m1 'signatures='"], 15000);
        var m = r.stdout;
        if (m == null || m.length === 0) return null;
        var at = m.indexOf("signatures:[");
        if (at < 0) return null;
        var close = m.indexOf("]", at);
        if (close < 0) return null;
        return m.substring(at + "signatures:[".length, close);
    }

    /** True when the package with this name is installed for the current user. */
    function isInstalled(pkg) {
        var r = run(["sh", "-c", "pm list packages " + s(pkg) + " 2>/dev/null"], 15000);
        return r.stdout.indexOf("package:" + s(pkg)) >= 0;
    }

    /**
     * Install an APK.
     *
     * `pm install -r` keeps the app's data; `-t` allows a test-only APK (this launcher is built
     * debug). `-d` is deliberately **not** passed: a downgrade is almost always a mistake here, and
     * silently allowing it would mask a wrong version bump.
     *
     * On failure the reply carries the package manager's own line plus the installed app's signature
     * digest, because `signatures do not match` on its own leaves the caller with no next step.
     */
    function install(opts) {
        var apk = s(opts.apk);
        if (apk.length === 0) return JSON.stringify({ ok: false, message: "install needs apk" });

        var file = new java.io.File(apk);
        if (!file.isFile()) {
            return JSON.stringify({ ok: false, message: "no such file: " + apk });
        }

        var pkg = s(opts.package);
        var before = pkg.length > 0 ? installedSignature(pkg) : null;
        var hadApp = pkg.length > 0 ? isInstalled(pkg) : false;

        var started = new java.util.Date().getTime();
        var r = run(["pm", "install", "-r", "-t", apk], 180000);
        var elapsed = new java.util.Date().getTime() - started;
        log("install " + apk + " -> exit " + r.exit + " in " + elapsed + " ms");

        var combined = s(r.stdout) + s(r.stderr);
        var ok = r.exit === 0 && combined.indexOf("Success") >= 0;

        var reply = {
            ok: ok,
            exit: r.exit,
            elapsedMs: elapsed,
            stdout: s(r.stdout).trim(),
            stderr: s(r.stderr).trim(),
            package: pkg,
            replaced: hadApp,
        };

        if (ok) {
            if (pkg.length > 0) reply.installedSignature = installedSignature(pkg);
            return JSON.stringify(reply);
        }

        // Explain the one failure whose message does not say what to do about it.
        if (combined.indexOf("INSTALL_FAILED_UPDATE_INCOMPATIBLE") >= 0
            || combined.indexOf("signatures do not match") >= 0) {
            reply.reason = "signature-mismatch";
            reply.installedSignature = before;
            reply.message = "the APK is signed with a different key than the installed app; "
                + "sign it with the installed app's key to update in place, or uninstall first "
                + "(the app's data is lost)";
        } else if (combined.indexOf("INSTALL_FAILED_VERSION_DOWNGRADE") >= 0) {
            reply.reason = "version-downgrade";
            reply.message = "the APK's versionCode is lower than the installed one; raise it";
        } else if (combined.indexOf("INSTALL_PARSE_FAILED_NO_CERTIFICATES") >= 0) {
            reply.reason = "unsigned";
            reply.message = "the APK has no signature; run `sign` before install";
        } else {
            reply.reason = "other";
            reply.message = combined.trim().length > 0 ? combined.trim() : "pm install failed";
        }
        return JSON.stringify(reply);
    }

    /**
     * Adapt one operation to the host's calling convention: **JSON string in, JSON string out**.
     *
     * `IKeepAlive.invoke(int handle, String method, String argsJson)` passes the method name and the
     * argument **separately**, so each operation is registered under its own name and never has to
     * carry a discriminator inside the payload. The first attempt wrapped everything in one function
     * and called `invoke(handle, body)` with two arguments; Rhino reported
     * `InternalError: 找不到方法 "IKeepAlive.invoke(...)"`, which reads like a missing method but was
     * an arity mismatch.
     *
     * `install` already produces a JSON string (it has to describe its failures in detail), so it is
     * passed through instead of being stringified twice.
     */
    function jsonOp(fn, returnsJsonString) {
        return function (argsJson) {
            var opts = {};
            if (argsJson != null && String(argsJson).length > 0) {
                try {
                    opts = JSON.parse(String(argsJson));
                } catch (e) {
                    return JSON.stringify({ ok: false, message: "bad JSON: " + e });
                }
            }
            try {
                return returnsJsonString ? fn(opts) : JSON.stringify(fn(opts));
            } catch (e) {
                log("operation threw: " + e);
                return JSON.stringify({ ok: false, message: String(e) });
            }
        };
    }

    /** The installed signing digest, so a caller can compare it before attempting an update. */
    function signatureOf(opts) {
        return { ok: true, package: s(opts.package), signature: installedSignature(opts.package) };
    }

    /** Report the process identity — the caller's only direct evidence that this really is uid 0. */
    function pingIdentity(opts) {
        return { ok: true, uid: String(run(["id", "-u"], 10000).stdout).trim() };
    }

    return {
        installOp: jsonOp(install, true),
        signatureOp: jsonOp(signatureOf, false),
        pingOp: jsonOp(pingIdentity, false),
    };
})();

/**
 * Entry point the host calls: `main(host)`, then one `host.expose` per operation.
 *
 * The names here are the `method` argument of `IKeepAlive.invoke`, so the Kotlin side never needs
 * to know what this capability does.
 */
function main(host) {
    host.expose("install", apkmod.installOp);
    host.expose("signature", apkmod.signatureOp);
    host.expose("ping", apkmod.pingOp);
}
