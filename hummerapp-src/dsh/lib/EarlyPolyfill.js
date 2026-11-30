// early-polyfill.js — the JavaScript APIs the dsh web UI needs and this WebView lacks.
//
// ## Why this file exists again
//
// It was deleted together with `mobile.css` and `inject.js` when dsh web started adapting to mobile
// layouts by itself. That was a **layout** judgement, and it was correct for layout — but it dropped the
// only mechanism that could patch a **missing API**, which is a different problem with a different cause.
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
// Not polyfilled, on purpose: `ReadableStream.from`, `Array.prototype.toSorted`/`toReversed`/`with`,
// `Set.prototype` methods. None is referenced by the parts of the client that were failing, and each has a
// subtlety (stream cancellation, sort stability) that a hand-rolled version would get wrong invisibly. If a
// future dsh release needs one, it will fail loudly and this list is where to add it.
//
// The function returns a shape report, so the host can log whether the patch was needed. That is the line
// that distinguishes "this device is fine" from "this device was patched", which is the difference between
// a bug report that can be acted on and one that cannot.

function dshEarlyPolyfill() {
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
