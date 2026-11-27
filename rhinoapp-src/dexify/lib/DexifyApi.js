// DexifyApi — the operations, independent of how a request arrived.
//
// Extracted from `provider.js` so the bridge socket and the ContentProvider run **the same** code path.
// `provider.js` and `index.js` are separate Rhino scopes, but `lib/*.js` is evaluated into both, which is what
// makes this shared. Same arrangement as `apkmodifier`'s `lib/ApkModifierApi.js`.
//
// Depends on `Dexify` from `lib/Dexify.js`, which is also shared.

(function () {

    function json(obj) { return JSON.stringify(obj); }

    function s(v) {
        return v == null ? "" : String(v);
    }

    /** Turn a thrown value into one readable line without assuming a Java Throwable. */
    function describe(t) {
        if (t == null) return "null";
        try {
            if (t.getMessage != null) return String(t.getClass().getName()) + ": " + String(t.getMessage());
        } catch (e) { }
        return String(t);
    }

    /** Dispatch one operation. `arg` is the JSON payload. Returns a JSON string. */
    function dispatch(ctx, method, arg, extras) {
        var opts = {};
        if (arg != null && String(arg).length > 0) {
            try {
                opts = JSON.parse(String(arg));
            } catch (eParse) {
                return json({ ok: false, reason: "bad-arg",
                    message: "bad JSON argument: " + describe(eParse) });
            }
        }
        var m = s(method);

        try {
            if (m === "convert") {
                return json(Dexify.convert(ctx, {
                    jars: opts.jars,
                    appDir: opts.appDir,
                    name: opts.name,
                }));
            }
            if (m === "native-check") {
                // Ask the question without converting: useful for a caller deciding whether to bother.
                var jars = opts.jars || [];
                var found = [];
                for (var i = 0; i < jars.length; i++) {
                    found = found.concat(Dexify.findNativeEntries(s(jars[i])));
                }
                return json({ ok: true, native: found, count: found.length });
            }
            if (m === "list") {
                return json({ ok: true, files: Dexify.listConverted(ctx, s(opts.appDir)) });
            }
            if (m === "app-dir") {
                // The path an app's files live under, so a caller does not have to build it from the package
                // name and a layout assumption.
                var name = s(opts.app);
                if (name.length === 0) {
                    return json({ ok: false, reason: "bad-arg", message: "app-dir needs an app name" });
                }
                var dir = new java.io.File(new java.io.File(ctx.getFilesDir(), "polyapps"), name);
                return json({ ok: true, appDir: dir.getAbsolutePath(), exists: dir.isDirectory() });
            }

            return json({ ok: false, reason: "unknown-method",
                message: "unknown method '" + m + "'; expected convert, native-check, list or app-dir" });
        } catch (e) {
            Packages.android.util.Log.e("dexify", "method " + m + " failed: " + describe(e));
            return json({ ok: false, reason: "threw", message: describe(e) });
        }
    }

    DexifyApi = {
        dispatch: dispatch,
        describe: describe,
    };
})();
