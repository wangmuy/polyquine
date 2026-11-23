// provider.js — dexify over `content call`.
//
// ## Why a provider rather than a bridge
//
// The work is short-lived: read some jars, write a dex, reply. There is no resident state to keep and no
// long-lived process to lose, so a request/response transport is the right shape — the same reasoning
// `apkmodifier` uses, and the opposite of `virtdisp`, whose displays outlive the call that made them.
//
// ## Why it needs no privilege
//
// Conversion is file IO plus `dalvik-dx`, both ordinary app capabilities. Nothing here touches Shizuku, so
// the whole capability keeps working when that service is unavailable — which is the state this device
// spends most of its time in.
//
// ## Reply shape
//
//   { ok: true, ... }            the operation ran (fields carry the result)
//   { ok: false, reason, ... }   it failed; `reason` is a stable token, `message` is for a human
//
// Nothing throws across the binder.

function onCreate(provider) {
    Packages.android.util.Log.i("dexify-provider", "provider ready");
    return true;
}

/** One JSON string in a Bundle, which is the whole provider protocol. */
function reply(obj) {
    var b = new android.os.Bundle();
    b.putString("value", JSON.stringify(obj));
    return b;
}

/** Dispatch one operation. `arg` is the JSON payload; `extras` carries the app name. */
function call(provider, method, arg, extras) {
    var opts = {};
    if (arg != null && String(arg).length > 0) {
        try {
            opts = JSON.parse(String(arg));
        } catch (eParse) {
            return reply({ ok: false, reason: "bad-arg",
                message: "bad JSON argument: " + describe(eParse) });
        }
    }
    var ctx = provider.getContext();
    var m = s(method);

    try {
        if (m === "convert") {
            return reply(Dexify.convert(ctx, {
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
            return reply({ ok: true, native: found, count: found.length });
        }
        if (m === "list") {
            return reply({ ok: true, files: Dexify.listConverted(ctx, s(opts.appDir)) });
        }
        if (m === "app-dir") {
            // The path an app's files live under, so a caller does not have to build it from the package
            // name and a layout assumption.
            var name = s(opts.app);
            if (name.length === 0) {
                return reply({ ok: false, reason: "bad-arg", message: "app-dir needs an app name" });
            }
            var dir = new java.io.File(new java.io.File(ctx.getFilesDir(), "polyapps"), name);
            return reply({ ok: true, appDir: dir.getAbsolutePath(), exists: dir.isDirectory() });
        }

        return reply({ ok: false, reason: "unknown-method",
            message: "unknown method '" + m + "'; expected convert, native-check, list or app-dir" });
    } catch (e) {
        Packages.android.util.Log.e("dexify-provider", "method " + m + " failed: " + describe(e));
        return reply({ ok: false, reason: "threw", message: describe(e) });
    }
}

/** Turn a thrown value into one readable line without assuming a Java Throwable. */
function describe(t) {
    if (t == null) return "null";
    try {
        if (t.getMessage != null) return String(t.getClass().getName()) + ": " + String(t.getMessage());
    } catch (e) { }
    return String(t);
}

function s(v) {
    return v == null ? "" : String(v);
}
