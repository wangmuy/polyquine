// scan-webview-apis.cjs — what modern WebView APIs does the dsh web client's own source reach for?
//
// ## Scope, stated honestly
//
// This reads the JS **this repository ships** — `hummerapp-src/dsh/`, and the shared `lib/` trees it is built
// from. It does **not** read the dsh client bundle, because that bundle is fetched at install time by
// `npm install -g @deepseek-ai/dsh` and is not in the repository. So the scan answers:
//
//   "Is our own host code using anything the polyfill does not patch?"
//
// and it cannot answer "is the npm client using anything new?". That gap is real and is why
// `verifyWebviewPolyfill` also checks that the polyfill's report line exists at all: on a device, the report
// prints what was actually applied, so a new client requirement shows up as a *missing* API in that log rather
// than as a blank page with no explanation.
//
// Being explicit about the boundary matters here. A scanner that quietly covered only half the problem would be
// worse than none, because it would produce a green check that reads as "the client is covered".
//
// ## Why literal string scanning, and why that is defensible
//
// Minified and hand-written JS both spell these APIs as literals — `Promise.withResolvers`, `.toSorted(`. There
// is no `Promise["with" + "Resolvers"]` in practice: bundlers do not synthesise these names, and a dynamic
// lookup of a standard builtin would be a bug of its own. Literal scanning finds what is there and reports what
// it found; it does not claim to be a parser.

"use strict";

const fs = require("fs");
const path = require("path");
const { CATALOGUE, TESTED_FLOOR } = require("./webview-apis.cjs");

/** Directories whose JS ends up running in the dsh WebView. */
const DEFAULT_ROOTS = ["hummerapp-src/dsh", "hummerapp-src/proot/lib", "hummerapp-src/webkit/lib"];

function walk(dir, out) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
        return out;
    }
    for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
            if (e.name === "node_modules" || e.name === "assets") continue;
            walk(full, out);
        } else if (e.isFile() && e.name.endsWith(".js")) {
            // **Exclude the polyfill itself.**
            //
            // `EarlyPolyfill.js` contains every API name as a literal, because that is what a polyfill is. Scanning
            // it reported all seven as "used by the client", which is a false positive that would have made this
            // check meaningless — it can never fail, since the file it must agree with is always in the input.
            // Measured: before this exclusion the report claimed `.toReversed(` and `.toSpliced(` were used in the
            // polyfill, when the polyfill only mentions them in a comment saying it does *not* patch them.
            if (e.name === "EarlyPolyfill.js") continue;
            out.push(full);
        }
    }
    return out;
}

/**
 * Scan `roots` for every catalogue entry's literal form.
 *
 * Returns `{ hits: [{ api, polyfilled, files: [...] }], scanned: n }`. Only non-empty hits are kept, so an
 * unused API does not clutter the report.
 */
function scan(repoRoot, roots) {
    const dirs = (roots || DEFAULT_ROOTS).map((r) => path.join(repoRoot, r));
    const files = [];
    for (const d of dirs) walk(d, files);

    const byApi = new Map();
    for (const file of files) {
        let text;
        try {
            text = fs.readFileSync(file, "utf8");
        } catch (_) {
            continue;
        }
        for (const entry of CATALOGUE) {
            if (!text.includes(entry.js)) continue;
            const rel = path.relative(repoRoot, file).split(path.sep).join("/");
            if (!byApi.has(entry.api)) {
                byApi.set(entry.api, { api: entry.api, polyfilled: entry.polyfilled, known: entry.known, files: [] });
            }
            const hit = byApi.get(entry.api);
            if (!hit.files.includes(rel)) hit.files.push(rel);
        }
    }
    return { hits: Array.from(byApi.values()), scanned: files.length };
}

/**
 * Turn a scan into a verdict.
 *
 * The rule, and why it is this rule:
 *
 *   * An API that is **polyfilled** is fine — whatever the client does, the runtime patch covers it.
 *   * An API that is **not polyfilled** is a failure **only if it needs a version above `TESTED_FLOOR`**. Below
 *     the floor it has always been present, so a client using it is not a portability problem on any device this
 *     project has tested.
 *   * An API above the floor that is not polyfilled is exactly the bug this task exists for: it works on the
 *     developer's phone and fails on a HarmonyOS 4.2 device with no explanation.
 *
 * `partialImplementations` is reported, never failed: BCD records `AbortSignal.timeout` as present from 103 with
 * different behaviour, and refusing to build over a behaviour note would just get the check disabled.
 */
function verdict(hits, floor) {
    const problems = [];
    const notes = [];
    for (const hit of hits) {
        if (hit.polyfilled) continue;
        if (hit.known > floor) {
            problems.push({
                api: hit.api,
                needs: hit.known,
                floor,
                files: hit.files,
            });
        }
    }
    for (const entry of CATALOGUE) {
        if (!entry.partial) continue;
        const used = hits.find((h) => h.api === entry.api);
        if (used) {
            notes.push(`${entry.api} is used (${used.files.join(", ")}) and has a partial implementation in ` +
                `Chrome ${entry.partial[0]}-${entry.partial[1]}; behaviour differs from ${entry.known}+`);
        }
    }
    return { problems, notes };
}

function main(argv) {
    const repoRoot = argv[2] || path.resolve(__dirname, "..", "..");
    const { hits, scanned } = scan(repoRoot);
    const { problems, notes } = verdict(hits, TESTED_FLOOR);

    console.log(`scanned ${scanned} JS file(s) under ${DEFAULT_ROOTS.join(", ")}`);
    console.log(`tested WebView floor: ${TESTED_FLOOR}`);
    if (hits.length === 0) {
        console.log("no catalogued API referenced");
    } else {
        for (const hit of hits) {
            const tag = hit.polyfilled ? "polyfilled" : `needs ${hit.known}`;
            console.log(`  ${hit.api.padEnd(30)} ${tag.padEnd(14)} ${hit.files.join(", ")}`);
        }
    }
    for (const note of notes) console.log(`  note: ${note}`);

    if (problems.length > 0) {
        for (const p of problems) {
            console.error(`FAIL ${p.api}: needs Chrome ${p.needs} > tested floor ${p.floor}, ` +
                `and EarlyPolyfill.js does not patch it. Used in: ${p.files.join(", ")}`);
        }
        return 1;
    }
    console.log("OK");
    return 0;
}

if (require.main === module) {
    process.exit(main(process.argv));
}

module.exports = { scan, verdict, DEFAULT_ROOTS };
