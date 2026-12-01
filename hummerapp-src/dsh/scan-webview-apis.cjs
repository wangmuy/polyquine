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
const { CATALOGUE, SYNTAX, SYNTAX_FLOOR_MAX, TESTED_FLOOR, requiredFloor } = require("./webview-apis.cjs");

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
 * Remove `//` and slash-star comments, leaving string literals intact.
 *
 * Deliberately conservative: it walks the text once, tracking whether it is inside a quote, a template literal or
 * a comment. That is enough for this project's JS (which is hand-written, not minified) and it is what makes the
 * syntax half of the check mean "this code cannot be parsed" rather than "this file mentions an operator".
 *
 * Regex literals are not handled — a `/` inside one could be mistaken for a comment start. The cost of that
 * mistake is a missed detection in the syntax half, not a false failure, and this repository's scripts do not use
 * regex literals in the paths scanned (Rhino's build rejects them outright; see AGENTS.md).
 */
function stripComments(src) {
    let out = "";
    let i = 0;
    let quote = null;
    while (i < src.length) {
        const ch = src[i];
        const next = src[i + 1];
        if (quote) {
            // **String and template contents are blanked, not kept.**
            //
            // Kept first, and measured: `var s = 'a ??= b'` reported `logical assignment needs 85 ×1` even though
            // the operator is only data. Blanking also prevents a string from accidentally satisfying an API
            // literal's presence test. The delimiters are kept so the structure stays balanced.
            if (ch === "\\") {
                out += "xx";
                i += 2;
                continue;
            }
            if (ch === quote) {
                quote = null;
                out += ch;
                i++;
                continue;
            }
            out += ch === "\n" ? "\n" : "x";
            i++;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            quote = ch;
            out += ch;
            i++;
            continue;
        }
        if (ch === "/" && next === "/") {
            while (i < src.length && src[i] !== "\n") i++;
            continue;
        }
        if (ch === "/" && next === "*") {
            i += 2;
            while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
            i += 2;
            continue;
        }
        out += ch;
        i++;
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
    const bySyntax = new Map();
    for (const file of files) {
        let text;
        try {
            text = fs.readFileSync(file, "utf8");
        } catch (_) {
            continue;
        }
        const rel = path.relative(repoRoot, file).split(path.sep).join("/");

        for (const entry of CATALOGUE) {
            if (!text.includes(entry.js)) continue;
            if (!byApi.has(entry.api)) {
                byApi.set(entry.api, { api: entry.api, polyfilled: entry.polyfilled, known: entry.known, files: [] });
            }
            const hit = byApi.get(entry.api);
            if (!hit.files.includes(rel)) hit.files.push(rel);
        }

        // Syntax is scanned the same way, but the consequence differs: an API hit may be recoverable by
        // `EarlyPolyfill`, a syntax hit never is. Reported separately so the verdict can say which kind it is.
        //
        // **Comments are stripped first.** Without this the check fires on prose: a comment in
        // `DshWebViewActivity.js` explains that "`??=` is syntax, and the engine parses the whole script before
        // running it", and the scanner reported `logical assignment needs 85 ×1` against a file that contains no
        // such operator. A false positive here is worse than useless — it makes the report untrustworthy, and the
        // natural response is to ignore it rather than to fix anything.
        const code = stripComments(text);
        for (const form of SYNTAX) {
            const n = (code.match(form.js) || []).length;
            if (n === 0) continue;
            if (!bySyntax.has(form.name)) {
                bySyntax.set(form.name, { name: form.name, known: form.known, count: 0, files: [] });
            }
            const hit = bySyntax.get(form.name);
            hit.count += n;
            if (!hit.files.includes(rel)) hit.files.push(rel);
        }
    }
    return {
        hits: Array.from(byApi.values()),
        syntax: Array.from(bySyntax.values()),
        scanned: files.length,
    };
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
function verdict(hits, floor, syntaxHits) {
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
    // Syntax is **not** a problem against the tested floor, because every tested device parses it. It becomes a
    // problem only if a syntax form is newer than the floor, which would mean our own code cannot run on the
    // oldest device this project supports — and, unlike an API, no polyfill could fix that.
    const syntaxProblems = [];
    for (const s of syntaxHits || []) {
        if (s.known > floor) {
            syntaxProblems.push({ name: s.name, needs: s.known, floor, count: s.count, files: s.files });
        }
    }
    return { problems, syntaxProblems, notes };
}

/**
 * The three bands, and why the report names one explicitly.
 *
 *   webview < syntaxFloor          the client cannot be parsed — no polyfill helps, say so and stop
 *   syntaxFloor <= webview < apiFloor   the polyfill is what makes it work (HarmonyOS 4.2 / 114 is here)
 *   webview >= apiFloor            nothing to patch (`none` in the runtime report)
 */
function bands(syntaxFloor, apiFloor) {
    return { syntaxFloor, apiFloor };
}

function main(argv) {
    const repoRoot = argv[2] || path.resolve(__dirname, "..", "..");
    const { hits, syntax, scanned } = scan(repoRoot);
    const { problems, syntaxProblems, notes } = verdict(hits, TESTED_FLOOR, syntax);

    console.log(`scanned ${scanned} JS file(s) under ${DEFAULT_ROOTS.join(", ")}`);
    console.log(`tested WebView floor: ${TESTED_FLOOR}`);

    if (hits.length === 0) {
        console.log("API: none of the catalogued APIs referenced");
    } else {
        console.log("API:");
        for (const hit of hits) {
            const tag = hit.polyfilled ? "polyfilled" : `needs ${hit.known}`;
            console.log(`  ${hit.api.padEnd(30)} ${tag.padEnd(14)} ${hit.files.join(", ")}`);
        }
    }

    // Report syntax on its own line, because its consequence differs: an API gap is recoverable, a syntax gap is
    // not. Printed even when empty so the report cannot be misread as "this check does not cover syntax".
    if (syntax.length === 0) {
        console.log("SYNTAX: none requiring > ES2019");
    } else {
        console.log("SYNTAX (a gap here cannot be polyfilled):");
        for (const s of syntax) {
            console.log(`  ${s.name.padEnd(34)} needs ${String(s.known).padEnd(4)} x${String(s.count).padEnd(4)} ${s.files.join(", ")}`);
        }
    }

    for (const note of notes) console.log(`  note: ${note}`);

    let failed = false;
    for (const p of problems) {
        console.error(`FAIL ${p.api}: needs Chrome ${p.needs} > tested floor ${p.floor}, ` +
            `and EarlyPolyfill.js does not patch it. Used in: ${p.files.join(", ")}`);
        failed = true;
    }
    for (const s of syntaxProblems) {
        console.error(`FAIL syntax ${s.name}: needs Chrome ${s.needs} > tested floor ${s.floor}. ` +
            `No polyfill can fix this — the engine must parse the script before it runs. Used in: ${s.files.join(", ")}`);
        failed = true;
    }
    if (failed) return 1;

    // The floor the oldest supported device must satisfy. `syntaxFloor` is what makes this client *runnable*;
    // `apiFloor` is what makes it *fully featured* without patching. Stated together so a reader does not mistake
    // the lower number for the whole requirement.
    // Both floors are 0 when nothing is found, and "below 0 is unrunnable" is nonsense. Say the useful thing
    // instead: with no syntax requirement there is no syntax floor at all.
    const { needs: syntaxFloor } = requiredFloor(syntax.map((s) => ({ known: s.known })));
    const { needs: apiFloor } = requiredFloor(hits.map((h) => ({ known: h.known })));
    if (syntaxFloor === 0 && apiFloor === 0) {
        console.log("bands: nothing required — no syntax forms or APIs above ES2019 found in this scan");
    } else {
        const low = syntaxFloor === 0 ? "no syntax floor" : `< ${syntaxFloor} unrunnable (syntax)`;
        console.log(`bands: ${low} | ${syntaxFloor}..${apiFloor} polyfill required | >= ${apiFloor} nothing to patch`);
    }
    console.log("OK");
    return 0;
}

if (require.main === module) {
    process.exit(main(process.argv));
}

module.exports = { scan, verdict, DEFAULT_ROOTS };
