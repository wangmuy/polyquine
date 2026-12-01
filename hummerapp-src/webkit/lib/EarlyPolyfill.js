// EarlyPolyfill.js — the JavaScript APIs this project's WebView apps need and the device's engine may lack.
//
// ## Who uses it
//
// It lives in `webkit` because that is the one dependency every WebView-hosted app declares:
// `dsh`, `opencode`, `hermes` and `tui` all list `"dependencies": ["proot", "webkit"]`. Each injects it from its
// own `onPageStarted`. Keeping it in `dsh/lib` meant only dsh could see it, which is exactly how `opencode` came
// to ship a client that could not run on WebView 116 — measured there, its `onPageStarted` was empty and the
// page's own error boundary reduced the failure to "出了点问题".
//
// ## Why this file exists again
//
// It was deleted together with `mobile.css` and `inject.js` when dsh web started adapting to mobile
// layouts by itself. That was a **layout** judgement, and it was correct for layout — but it dropped the
// only mechanism that could patch a **missing API**, which is a different problem with a different cause.
//
// The same gap hit a second app. On a Xiaomi Mi 10 Ultra (`com.google.android.webview 116`) `opencode`'
// client found four of these APIs `undefined` and died inside its own error boundary — the user saw only
// "出了点问题 / 版本：1.19.5", with nothing in logcat. Sharing this file through `webkit` is what closes that.
//
// Measured on a HUAWEI NOP-AN00 (HarmonyOS 4.2, Android 12) whose only WebView provider is
// `com.huawei.webview 114.0.5.302`:
//
//     EXC: Uncaught TypeError: Promise.withResolvers is not a function
//     EXC: Uncaught (in promise) TypeError: AbortSignal.any is not a function
//     CONSOLE: [connection] connection lost, retry #1 … #46
//
// The dsh client never connects, so "选择工作区" opens a menu whose only entry ("添加工作区…") is inert and
// nothing happens on tap. The user sees "a button that does nothing"; the cause is two missing globals.
//
// Chrome 114 is what that ROM ships and it **cannot be upgraded** — `dumpsys webviewupdate` lists
// `com.huawei.webview` as the sole provider and `com.android.chrome` / `com.google.android.webview` are not
// installed, so there is no newer provider to switch to. The page's requirements (Chrome 119+ for
// `Promise.withResolvers`, 116+ for `AbortSignal.any`) therefore have to be met from the host side.
//
// ## Why it must run before the page's own scripts
//
// Injecting after load does not work — measured: applying this same code through CDP on an already-loaded
// page made all four APIs report `function`, and the next `Page.reload` put them back to `undefined`,
// because the document (and its globals) are replaced. It has to be in place at `onPageStarted`, i.e. as an
// `evaluateJavascript` on the new document before the app bundle executes.
//
// ## What is polyfilled, and what is deliberately not
//
// Only what the app actually calls and what has a faithful small implementation. A wrong polyfill is worse
// than a missing one: it turns "this browser is too old" into "this feature silently misbehaves".
//
//   * `Promise.withResolvers` — the exact ES2024 contract; no behaviour to get wrong.
//   * `AbortSignal.any` — real signal composition, honouring an already-aborted input and `{once:true}`
//     listeners, so an abort propagates once and not repeatedly.
//   * `Array.fromAsync`, `Object.groupBy`, `Map.groupBy` — included because they are the same ES2024 batch
//     and the client bundle may reach for any of them; all three are short and total.
//
// Not polyfilled, on purpose: `ReadableStream.from`, `Array.prototype.toSorted`/`toReversed`/`toSpliced`/`with`,
// `Set.prototype` methods. Each has a subtlety (stream cancellation, sort stability) that a hand-rolled version
// would get wrong invisibly — a wrong polyfill turns "browser too old" into "feature silently misbehaves", which
// is worse than failing loudly. If a future dsh release needs one, it will fail loudly and this list is where to
// add it.
//
// **This list was once used to argue that opencode was fine, and that was wrong.** The reasoning "no client
// references these" is only true of the dsh client; `opencode` builds its own WebView from
// `rhinoapp-src/opencode/index.js` and its bundle uses `.toReversed()` five times and `.toSpliced()` twice. On
// WebView 114 that throws during module init and opencode renders its own error page — which is what got
// misdiagnosed as an upstream version mismatch for a while (see `docs/OPENCODE_OLD_WEBVIEW.md`). The lesson is
// about scope, not about these four methods: "no client needs it" has to be checked against **every** bundle
// that runs in this WebView, not just the one this file serves.
//
// The function returns a shape report, so the host can log whether the patch was needed. That is the line
// that distinguishes "this device is fine" from "this device was patched", which is the difference between
// a bug report that can be acted on and one that cannot.
//
// ## Why the probes stay per-API, and there is no version gate
//
// The obvious alternative is "if WebView < 119 then patch". It is wrong in both directions and cannot be
// implemented reliably here:
//
//   * a version number is not a feature list. Vendors backport APIs (routine on the ROMs this project targets)
//     and occasionally drop them, so a version gate patches devices that do not need it and skips devices that do;
//   * there is no trustworthy version to read. `WebViewCompat.getCurrentWebViewPackage()` needs
//     `androidx.webkit`, which this project does not depend on, and `WebSettings.getUserAgentString()` means
//     parsing `Chrome/114` out of a string the vendor can rewrite;
//   * the probes are already idempotent and cost a handful of property lookups. On a modern WebView all five
//     are true and nothing is assigned.
//
// ## Three devices, measured
//
// | device | OS | WebView | report |
// |---|---|---|---|
// | HUAWEI NOP-AN00 | HarmonyOS 4.2 / Android 12 | `com.huawei.webview 114.0.5.302` | all five patched |
// | HUAWEI OCE-AN10 | HarmonyOS 4.2 / Android 12 | `com.huawei.webview 114.0.5.302` | all five patched |
// | HONOR ELZ-AN00 | MagicOS 8.0.0 / Android 14 | `com.google.android.webview 157.0.8103.38` | `none` |
//
// The third row is the one that justifies the probes: Chrome 157 has every API natively, so the script must
// leave it completely alone — and it does, reporting `none` rather than claiming a patch. A version gate would
// have had to be exactly right about 157 to achieve the same nothing.

// Kept under the old name as well: `DshWebViewActivity.js` called this `dshEarlyPolyfill()` until the helper moved
// here, and a stale copy of that script can outlive an upgrade (the app tree is only re-extracted when its zip
// hash changes). An alias costs one line and turns a would-be `TypeError: not a function` into working code.
var dshEarlyPolyfill = earlyPolyfill;

function earlyPolyfill() {
    return "(function() {"
        + "var applied = [];"
        + "if (typeof Promise.withResolvers !== 'function') {"
        + "  Promise.withResolvers = function() {"
        + "    var resolve, reject;"
        + "    var promise = new Promise(function(res, rej) { resolve = res; reject = rej; });"
        + "    return { promise: promise, resolve: resolve, reject: reject };"
        + "  };"
        + "  applied.push('Promise.withResolvers');"
        + "}"
        + "if (typeof AbortSignal.any !== 'function') {"
        + "  AbortSignal.any = function(signals) {"
        + "    var ctrl = new AbortController();"
        + "    function onAbort(e) { ctrl.abort(e.target.reason); }"
        + "    for (var i = 0; i < signals.length; i++) {"
        + "      var s = signals[i];"
        + "      if (s.aborted) { ctrl.abort(s.reason); break; }"
        + "      s.addEventListener('abort', onAbort, { once: true });"
        + "    }"
        + "    return ctrl.signal;"
        + "  };"
        + "  applied.push('AbortSignal.any');"
        + "}"
        + "if (typeof Array.fromAsync !== 'function') {"
        + "  Array.fromAsync = function(iterable) {"
        + "    return (async function() {"
        + "      var out = [];"
        + "      for await (var v of iterable) out.push(v);"
        + "      return out;"
        + "    })();"
        + "  };"
        + "  applied.push('Array.fromAsync');"
        + "}"
        + "if (typeof Object.groupBy !== 'function') {"
        + "  Object.groupBy = function(items, cb) {"
        + "    var r = Object.create(null);"
        + "    var i = 0;"
        + "    for (var it of items) {"
        + "      var k = cb(it, i++);"
        + "      (r[k] = r[k] || []).push(it);"
        + "    }"
        + "    return r;"
        + "  };"
        + "  applied.push('Object.groupBy');"
        + "}"
        + "if (typeof Map.groupBy !== 'function') {"
        + "  Map.groupBy = function(items, cb) {"
        + "    var r = new Map();"
        + "    var i = 0;"
        + "    for (var it of items) {"
        + "      var k = cb(it, i++);"
        + "      if (!r.has(k)) r.set(k, []);"
        + "      r.get(k).push(it);"
        + "    }"
        + "    return r;"
        + "  };"
        + "  applied.push('Map.groupBy');"
        + "}"
        + "return applied.length === 0 ? 'none' : applied.join(',');"
        + "})()";
}
