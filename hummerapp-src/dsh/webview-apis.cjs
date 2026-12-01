// webview-apis.cjs — what the dsh web client needs from WebView, and where that requirement comes from.
//
// ## What this file is for
//
// A build-time check (`verifyWebviewPolyfill`) answers one question: **does `lib/EarlyPolyfill.js` still cover
// every modern API that the dsh bundle reaches for?** That is a question a build can answer and a runtime probe
// cannot, because the failure mode it prevents is silent: dsh ships a new release, starts calling an API the
// polyfill does not patch, and the only symptom is a blank page on old WebViews — which is exactly the shape of
// the bug that took a whole session to find (see `docs/OPENCODE_OLD_WEBVIEW.md`).
//
// ## Why the version numbers are looked up, not written down
//
// Hard-coding "Promise.withResolvers needs 119" in two files is the same "one fact in two places" mistake this
// project has already corrected four times (`AGENTS.md`, "单一事实源"). The numbers here come from
// `@mdn/browser-compat-data` when it is available, and are *asserted* against a small local copy so the build
// fails if the data source and the assumption drift apart.
//
// ## Why this does not replace the runtime `typeof` probes
//
// Static data describes **Chrome upstream**, not the specific WebView build on the device. Three things it
// cannot know, all measured:
//
//   1. **Vendors backport.** The whole reason the polyfill probes rather than gates on a version.
//   2. **Partial implementations.** BCD records `AbortSignal.timeout` as `103` *and* `124` because the 103–123
//      version aborts with `AbortError` instead of `TimeoutError`. A table keyed on the first version says
//      "supported" and is wrong about behaviour — see `partialImplementations` below.
//   3. **Whether the bundle actually calls it.** That is what the source scan is for, and even that only sees
//      literal strings; the runtime probe is the only thing that sees the real engine.
//
// So the layering is: this file + the scanner decide *what to check*; `EarlyPolyfill.js` decides *what to patch*
// at runtime; the log line from `DshWebViewActivity.js` reports which of those actually happened.

"use strict";

const fs = require("fs");
const path = require("path");

/**
 * The floor this project has actually tested. Every API that exists at or below this version must either be
 * polyfilled or be something the client does not use.
 *
 * Measured, in `docs/OPENCODE_OLD_WEBVIEW.md` and `docs/SCREEN_CONTROL.md`:
 *
 *   HUAWEI NOP-AN00 / OCE-AN10   HarmonyOS 4.2, Android 12   com.huawei.webview 114.0.5.302
 *   HUAWEI EML-AL00              Android 10                 com.huawei.webview 132.0.6.309
 *   HONOR ELZ-AN00               MagicOS 8, Android 14      com.google.android.webview 157.0.8103.38
 *
 * 114 is the lowest seen and it is **not upgradable** on HarmonyOS 4.2 (`dumpsys webviewupdate` lists one
 * provider). Lower versions are accounted for by the polyfill's own probes, not by this number.
 */
const TESTED_FLOOR = 114;

/**
 * API catalogue. `bcd` is the path into `@mdn/browser-compat-data`; `known` is the version recorded here and
 * asserted against BCD when it is present, so a data-source change or a typo fails the build instead of
 * quietly changing the answer.
 *
 * `polyfilled` says which of these `EarlyPolyfill.js` patches. An entry with `polyfilled: false` that shows up in
 * a source scan is a build failure: it means the client needs something we deliberately do not provide.
 */
const CATALOGUE = [
    { api: "Promise.withResolvers", js: "Promise.withResolvers", bcd: "javascript.builtins.Promise.withResolvers", known: 119, polyfilled: true },
    { api: "AbortSignal.any", js: "AbortSignal.any", bcd: "api.AbortSignal.any_static", known: 116, polyfilled: true },
    { api: "Array.fromAsync", js: "Array.fromAsync", bcd: "javascript.builtins.Array.fromAsync", known: 121, polyfilled: true },
    { api: "Object.groupBy", js: "Object.groupBy", bcd: "javascript.builtins.Object.groupBy", known: 117, polyfilled: true },
    { api: "Map.groupBy", js: "Map.groupBy", bcd: "javascript.builtins.Map.groupBy", known: 117, polyfilled: true },

    // Deliberately not polyfilled — see the "Not polyfilled, on purpose" comment in EarlyPolyfill.js. Listed so
    // the scanner can tell "the client needs it and we do not patch it" from "the client does not need it".
    { api: "Array.prototype.toReversed", js: ".toReversed(", bcd: "javascript.builtins.Array.toReversed", known: 110, polyfilled: false },
    { api: "Array.prototype.toSorted", js: ".toSorted(", bcd: "javascript.builtins.Array.toSorted", known: 110, polyfilled: false },
    { api: "Array.prototype.toSpliced", js: ".toSpliced(", bcd: "javascript.builtins.Array.toSpliced", known: 110, polyfilled: false },
    { api: "Array.prototype.with", js: ".with(", bcd: "javascript.builtins.Array.with", known: 110, polyfilled: false },
    { api: "Array.prototype.findLast", js: ".findLast(", bcd: "javascript.builtins.Array.findLast", known: 97, polyfilled: false },
    { api: "Array.prototype.at", js: ".at(", bcd: "javascript.builtins.Array.at", known: 92, polyfilled: false },
    { api: "Object.hasOwn", js: "Object.hasOwn", bcd: "javascript.builtins.Object.hasOwn", known: 93, polyfilled: false },
    { api: "structuredClone", js: "structuredClone", bcd: "api.structuredClone", known: 98, polyfilled: false },
    { api: "crypto.randomUUID", js: "randomUUID", bcd: "api.Crypto.randomUUID", known: 92, polyfilled: false },

    // 103–123 is a **partial** implementation (`AbortError` instead of `TimeoutError`), so this one is recorded
    // with both numbers. Anything keyed on "first version" would call 114 supported and be wrong.
    { api: "AbortSignal.timeout", js: "AbortSignal.timeout", bcd: "api.AbortSignal.timeout_static", known: 124, partial: [103, 123], polyfilled: false },
];

/** APIs whose behaviour changed inside a supported range. A static table must not claim these as "fine". */
const PARTIAL = CATALOGUE.filter((e) => e.partial);

/**
 * Syntax the client's bundle uses that a WebView must be able to **parse**.
 *
 * ## Why this list exists separately from the API list
 *
 * An API gap is recoverable: `EarlyPolyfill.js` can define the missing function before the bundle runs. A syntax
 * gap is not. The engine parses the whole script before executing any of it, so one `??=` in a 1 MB bundle means
 * the file never runs — no polyfill, no shim, no fallback. Measured on a HUAWEI EML-AL00 forced to
 * `com.google.android.webview 83.0.4103.106`:
 *
 *     early polyfill for http://127.0.0.1:3080/: Promise.withResolvers,AbortSignal.any,
 *       Array.fromAsync,Object.groupBy,Map.groupBy          <- all five applied
 *     Uncaught SyntaxError: Unexpected token '='            <- and the page still never started
 *       source: http://127.0.0.1:3080/ (50)
 *       source: http://127.0.0.1:3080/assets/index-Ciz7DZxv.js (2)
 *
 * Scanned that bundle: `??=` ×24, `||=` ×1, `&&=` ×1 in `index-Ciz7DZxv.js`, plus `??=` ×2 / `||=` ×5 in
 * `vendor-BUMdD3V7.js`. Logical assignment is Chrome 85, so WebView 83 cannot run this client **regardless of
 * what the polyfill does** — which is worth knowing before spending time on a device.
 *
 * ## The consequence for the version floor
 *
 * There are therefore two floors, and the higher one wins:
 *
 *   API floor   = max(known) across CATALOGUE = 121  (Array.fromAsync)   — recoverable by polyfill
 *   Syntax floor = max(known) across SYNTAX   =  85  (logical assignment) — NOT recoverable
 *
 * Below 85 the honest answer is "this device cannot run the client", not "let us try more polyfills". Between 85
 * and the API floor the polyfill is what makes it work, which is the case every HarmonyOS 4.2 device (114) is in.
 */
const SYNTAX = [
    { name: "logical assignment (??= ||= &&=)", js: /\?\?=|\|\|=|&&=/g, known: 85 },
    { name: "optional chaining (?.)", js: /\?\./g, known: 80 },
    { name: "nullish coalescing (??)", js: /[^?]\?\?[^=]/g, known: 80 },
    { name: "class static block", js: /static\s*\{/g, known: 94 },
    { name: "top-level await", js: /^\s*await\s/m, known: 89 },
];

// **Neither floor is "max over the whole table".**
//
// That was the first attempt and both numbers were wrong, in the direction that matters:
//
//   SYNTAX_FLOOR came out 94 because the table lists class static blocks, which this client does not use;
//   API_FLOOR came out 124 because the table lists `AbortSignal.timeout`, which `EarlyPolyfill` does not patch
//   and the client never calls.
//
// A floor is a property of **what is actually used**, not of what is catalogued — cataloguing an API so the
// scanner can recognise it must not raise the bar for everything else. So the floor is computed from a scan.
//
// The one exception is a syntax or API that is *required* to exist at all: `SYNTAX_FLOOR` needs a floor even
// before a scan runs (the build task may be invoked on a tree whose bundle is not committed), so it takes the max
// over syntax entries only — those are all forms a real bundle is expected to contain, and the caller narrows it
// with the scan.

/** The lowest WebView that can parse every syntax form in the table. A conservative upper bound; the scan narrows it. */
const SYNTAX_FLOOR_MAX = SYNTAX.reduce((max, s) => Math.max(max, s.known), 0);

/** The lowest WebView that has every catalogued API natively. An upper bound, used only in reports. */
const API_FLOOR_MAX = CATALOGUE.reduce((max, e) => Math.max(max, e.known), 0);

/**
 * The floor for a concrete scan: the highest requirement among the entries actually found, or 0 if none.
 *
 * `hits` is the scanner's output (`[{ api, known }]`). For syntax the caller passes its own shape.
 */
function requiredFloor(hits) {
    let needs = 0;
    let worst = null;
    for (const hit of hits || []) {
        if (typeof hit.known !== "number") continue;
        if (hit.known > needs) {
            needs = hit.known;
            worst = hit;
        }
    }
    return { needs, worst };
}

/** Load BCD if the build environment has it; return null when it does not (the check then uses `known`). */
function loadBcd() {
    const candidates = [
        "@mdn/browser-compat-data",
        path.join(__dirname, "node_modules", "@mdn", "browser-compat-data"),
    ];
    for (const c of candidates) {
        try {
            return require(c);
        } catch (_) {
            /* try the next one */
        }
    }
    return null;
}

function bcdVersion(bcd, dotted) {
    let node = bcd;
    for (const part of dotted.split(".")) {
        node = node && node[part];
    }
    if (!node || !node.__compat) return null;
    const support = node.__compat.support;
    for (const key of ["webview_android", "chrome"]) {
        const raw = support[key];
        if (!raw) continue;
        const first = Array.isArray(raw) ? raw.find((e) => e && e.version_added !== false) : raw;
        if (first && typeof first.version_added === "string") {
            const major = parseInt(first.version_added, 10);
            if (!isNaN(major)) return major;
        }
    }
    return null;
}

module.exports = {
    TESTED_FLOOR, CATALOGUE, PARTIAL,
    SYNTAX, SYNTAX_FLOOR_MAX, API_FLOOR_MAX, requiredFloor,
    loadBcd, bcdVersion,
};
