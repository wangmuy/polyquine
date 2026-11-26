# Polyquine

English | [中文](README.zh.md)

A **meta app** that hosts arbitrary coding agents *on the Android device itself*: an agent can rewrite every app inside it, and can also repackage and re-sign the app you are running.

## What makes it different

Most of these are things no other Android app does; the rest are done here in a way that removes a build step.

| # | Difference | Where it shows up |
|---|---|---|
| 1 | **Several coding agents, one host** — dsh, opencode, pi, hermes, plus a generic terminal | No release per agent; a new one is an app, not a rebuild |
| 2 | **The agent can edit the apps it runs in** — all app UI is JS source | 18 apps (12 Rhino + 6 Hummer), all rewritable in `files/polyapps/` |
| 3 | **Rhino calls Java directly** — native widgets, `Parcel`, `Binder` from script | No JNI, no codegen, no bridging layer |
| 4 | **All four Android component types are scriptable** — Activity / Service / Provider / Receiver | Real capability, not just a screen: background work, IPC, intent dispatch |
| 5 | **The app can repackage and re-sign itself** on the device | `apkmodifier`: split merge, manifest edit, V1+V2+V3 |
| 6 | **The sandbox is a replaceable app** — proot + Debian is JS, not host code | 3141 lines of `ProotRuntime.js`; Kotlin has **0** executable references to it |
| 7 | **Two rendering engines coexist** — Hummer declarative / Rhino imperative | Chosen per app by a JSON field, never by Kotlin |
| 8 | **Shizuku privilege reaches other apps** | `shizuku`, `screenops`, `virtdisp` operate outside this app's own sandbox |
| 9 | **Screen control from script** — taps, trees, virtual displays, multi-display | `screenops` by display id; `virtdisp` owns virtual displays |
| 10 | **A deliberately tiny base declaration** — 3 permissions, 9 components | `INTERNET`, `FOREGROUND_SERVICE`, `SYSTEM_ALERT_WINDOW`; anything more is added by repackaging, per build |
| 11 | **Capabilities are also CLIs, on the sandbox `PATH`** | 8 of them: `screenops`, `virtdisp`, `webviews`, `clipboard`, `apkmodifier`, `dexify`, `rish`, `webviews-cdp-daemon` |

Points 2, 4, 5 and 6 are the ones that are structurally unusual: they mean **an agent can change the thing that
runs it**, and a mistake is recoverable because the app can build a fresh copy of itself.

**Point 11 is the one that changes how an agent works, so it gets a concrete list.**

Every capability an app exposes is *also* a command inside the sandbox, installed into `/usr/local/bin`:

```
apkmodifier    edit and re-sign this APK            screenops    tap / swipe / type / capture / tree
clipboard      write to and paste from it           virtdisp     create displays, preview one
dexify         jar -> dex on the device             webviews     invisible WebViews, CDP endpoints
rish           any command as uid 0                 webviews-cdp-daemon
```

This is what `polyquine-clis` sets up, and the reason it exists is worth recording: the tools were **all
working and all invisible**. An agent inside the sandbox sees only Android paths on `$PATH`, `/root` holds no
README, and the scripts sat at `/root/polyapps/<app>/assets/<cli>` — a path nobody would guess. One command
writes two-line wrappers (`exec /bin/sh <script> "$@"`; a symlink does not work, because each CLI's shebang
is `#!/system/bin/sh` — a host path that does not exist inside the guest, so executing through the link fails
with a message about a temporary file rather than about the interpreter).

So the practical difference: an agent can capture a screen, drive a virtual display, add a Java library or
re-sign the app **without anyone adding a tool for it** — the capability and the command are the same thing.

**Point 6 is worth two concrete consequences, because "replaceable" sounds theoretical until it is not.**

Every source the sandbox fetches from is a constant in a JS file, not a decision baked into the APK:

```javascript
// hummerapp-src/proot/lib/ProotRuntime.js
var BASE_URL   = "https://nodejs.org/dist/" + NODE_VERSION + "/";        // Node 22
var PROOT_URL  = "https://github.com/ahmed-alnassif/proot/releases/..."; // the ptrace binary
var ROOTFS_URL = "https://raw.githubusercontent.com/debuerreotype/..."; // Debian bookworm-slim
```

**When a mirror is slow, a URL stops resolving, or the network needs a proxy, that is an edit, not a release.**
The usual failure — an upstream release moves and the app can no longer bootstrap — is fixable on the device, by
the agent, in the app that hosts the agent. The same is true one level up: `npm install -g @deepseek-ai/dsh` runs
inside the sandbox, so a registry mirror is configured where npm already expects it.

And the distribution itself is one asset, `rootfstargz`, extracted to `rootfs/`. Swapping it changes the distro
without touching Kotlin or the build — which is what makes the alternatives in the next section plausible rather
than aspirational:

- a smaller or newer Debian, or a different distribution entirely, for a device where 28 MB of rootfs is too much
- a rootfs pre-loaded with a particular toolchain, for an agent whose job always needs it
- a different provider app, which is how two agents would get different sandboxes: the path comes from
  `getFilesDir()`, so one rootfs is shared by everything that injects `ProotRuntime` — a second sandbox means a
  second app providing the same two services, not a setting

That last one is the honest limit of the current implementation: swapping what the sandbox *is* takes one asset,
while running two different sandboxes side by side takes another app.

## The name

**polyquine** comes from **polyglot quine** — a program that is valid in several languages and reproduces its own source. Both halves are literal here:

- **poly** = neutrality across engines, agents and sandboxes. Two rendering engines coexist (Hummer declarative / Rhino imperative), several coding agents sit side by side with a general-purpose terminal, and even the sandbox itself is just a replaceable app. None of them is "the" one.
- **quine** = `apkmodifier` produces **a new copy of this very APK** — self-modification, repackaging, V1+V2+V3 signing.

## Why

The usual way to run an agent on mobile is "one app per agent". That means a release for every new agent, and no foothold at all for an agent that rewrites its own runtime.

Polyquine inverts it: **the host is generic, the apps are data.**

```
┌──────────────────────────────────────────────────────┐
│  Polyquine (Kotlin: unpack, engines, dependency      │
│  resolution — knows no app by name)                  │
├──────────────────────────────────────────────────────┤
│  18 apps — all JS source, all rewritable by an agent │
│    home / file managers / agent hosts / tui / sandbox│
└──────────────────────────────────────────────────────┘
```

So the agents running in the sandbox (`dsh` / `opencode` / `pi`) **are themselves apps** — one can rewrite its own environment, and if it breaks the home app, `apkmodifier` can build a fresh copy of the APK.

## The sandbox is swappable

This deserves its own section, because it determines what the project can grow into.

**proot + Debian is not a capability hard-coded in the host; it is a service that the `proot` app provides.**

```jsonc
// hummerapp-src/proot/polyapp.json
"provides": ["NodeBootstrap", "ProotRuntime", "TarHelper"]

// Whoever needs a sandbox injects it — rather than "calling the host"
// rhinoapp-src/pi/polyapp.json
"inject": ["ProotRuntime", "NodeBootstrap"]
```

The entire sandbox is `hummerapp-src/proot/lib/ProotRuntime.js` — **3141 lines of plain JS**, running in Rhino, calling Android through `Packages.*`. Kotlin has **no code coupling to it**: all 22 mentions of "proot" in `src/main` are in comments, not one line of executable code references it.

That means another app can provide the same services and replace the whole sandbox:

| Alternative | What it replaces |
|---|---|
| A real container runtime (if root / kernel features are needed) | proot's userspace `ptrace` interception |
| A different rootfs or distribution | Debian bookworm-slim |
| A remote sandbox (SSH / container API) | local execution |
| A lightweight environment that needs no Linux | proot plus a Debian rootfs, downloaded once (27 MB) |

**The boundary for replacement is the service contract.** A new app must provide the same two services:

- **`ProotRuntime`** — 17 exports in four groups: staging (`ensureStaged` / `isStaged` / `isFullyStaged`), non-interactive runs (`start` / `stop` / `runOnce`), interactive sessions (`startInteractive` / `attachInteractive` / `getInteractiveOutputStream` / `isSessionRunning` / `endSession` / `closeSession` / `reapSession`), and paths (`getHomeDir` / `getProotDir` / `getAssetRoot`).
- **`NodeBootstrap`** — 4 exports: `ensure` / `isReady` / `nodeDir` / `NODE_VERSION`.

Callers (`dsh` / `opencode` / `pi` / `shizuku` / `tui`) switch over by editing one line of `dependencies` — they only know service names, not proot.

This is also the most concrete reading of the **poly** half of the name: not "supports several engines", but "even the sandbox implementation can be replaced by an app".

## The two main lines

- **Sandbox** (current implementation): aarch64 proot + Debian bookworm-slim (the rootfs is downloaded on first use). The host unpacks Node 22 into a persistent HOME, then `npm install -g @deepseek-ai/dsh` followed by `dsh web --no-open` inside the sandbox, with its Web UI (http://127.0.0.1:3080) shown in a WebView that gets mobile CSS/JS injected. No Termux, no external app.
- **App system**: the entire UI layer (including the home page) is JS source, split into **18 apps** running on **two JS engines** (Hummer declarative / Rhino imperative). Once installed, editing `files/polyapps/` is enough — no APK rebuild.

The two lines enable each other: the agent works inside the sandbox, and that sandbox is itself an app in the same process.

## The apps

The home page scans `files/polyapps/` for launchable apps. There are 18 in source; two are `library` apps with no entry point, and `home` is the launcher itself, so the grid shows 15:

| App | Engine | Role |
|---|---|---|
| `home` | Hummer | **the launcher itself**, not listed as launchable |
| `dsh` | Hummer | WebView host and startup flow for DeepSeek Harness |
| `opencode` | Rhino | WebView host for opencode (a Bun-compiled native ELF) |
| `pi` | Rhino | installs [pi](https://github.com/earendil-works/pi) and hands it to `tui` |
| `tui` | Rhino | generic terminal: embedded xterm.js, renders TUIs from a real PTY |
| `shizuku` | Rhino | runs commands with Shizuku's privilege for sandbox agents (`rish -c`) |
| `proot` | Hummer | **the sandbox runtime**, no UI entry point |
| `webkit` | Hummer (library) | shared `WebViewHelper`, reused by dsh and tui |
| `filetransfer` | Hummer (library) | shared file-transfer capability |
| `filemanager` | Hummer | declarative file manager (SAF import/export, text editing) |
| `nativefm` | Rhino | native-widget file manager (`ListView` + a script-written `BaseAdapter`) |
| `hermes` | Rhino | WebView host for [Hermes Agent](https://hermes-agent.nousresearch.com/) (installed from a git checkout) |
| `apkmodifier` | Rhino | self-modification: merge splits, read/write the manifest, V1+V2+V3 signing |
| `dexify` | Rhino | turns a jar into dex on the device, so a library can be added without a rebuild |
| `screenops` | Rhino | tap / swipe / type / capture / read-tree on **any** display, by id |
| `virtdisp` | Rhino | creates and owns virtual displays, and shows one in a floating preview (needs Shizuku's privilege) |
| `webviews` | Rhino | invisible WebViews, each exposed as a standard CDP (DevTools) endpoint |
| `clipboard` | Rhino | writes to and pastes from the clipboard; deliberately never reads it back |

Apps with `library: true` have no `index.js`, never appear on the home page, and exist only to provide `lib/` to others.

## Two engines

An app **declares** who renders it — `"render"` in `polyapp.json`, which `HummerAppLoader.buildLaunchIntent()` reads to pick the Activity. **Which engine the UI layer uses is data, not code**: adding an app never touches Kotlin.

- `hummerapp-src/` → **Hummer declarative pages**, rendered by `HummerPageActivity`. Good for ordinary UI.
- `rhinoapp-src/` → **Rhino imperative scripts**, run by `ScriptedActivity`, creating native widgets straight from `Packages.android.widget.*`. Good when you need native widgets, or need to drive a WebView / PTY — things Hummer cannot express.

Both trees are packed into **the same** `assets/polyapps/*.zip`, and `HummerAppLoader` unzips, hashes and idempotently re-extracts them uniformly. Directory names must be unique across the two trees.

## Scripted components

All four Android component types are hosted by Kotlin proxies whose behavior lives in JS, so an app can offer **real Android capability**, not just draw a screen.

| Component | Callbacks | How the script is chosen |
|---|---|---|
| `ScriptedActivity` | 21 | intent extra or action |
| `ScriptedService` | 10 | intent extra or action (can switch scripts mid-life) |
| `ScriptedReceiver` | 1 | intent extra or **action** (best suited to dynamic dispatch) |
| `ScriptedProvider` | 14 | manifest meta-data (there is no Intent at `onCreate`) |

**The script name is taken from the Intent first** — either the `extra_script` extra or an action shaped `io.github.wangmuy.polyquine.SCRIPT/<name>`; the manifest meta-data is only a fallback. This means **adding a script needs no manifest entry and no APK rebuild** — the caller names it in its Intent.

**Cross-process works in both directions**:

- calling out: `Packages.android.content.Intent` + `startActivity` / `getContentResolver().query(...)`, already used in production code
- being called: `ContentProvider.call()` / `openFile()`, plus the Binder returned by `Service.onBind`

The last one **needs no AIDL**: a script builds a usable IBinder with `new JavaAdapter(Packages.android.os.Binder, { onTransact: ... })`, and `onTransact` runs in JS and can read/write a `Parcel`. Verified on device.

Details (including the `JavaAdapter` double-wrapping trap) are in **[docs/SCRIPTED_COMPONENTS.md](docs/SCRIPTED_COMPONENTS.md)**.

## Dependencies: two levels, resolved by cordis

Inter-app dependencies live in `polyapp.json`, **at two levels**:

```json
{
  "dependencies": ["proot", "webkit"],
  "inject": ["ProotRuntime", "WebViewHelper"],
  "provides": ["ProotHelper"]
}
```

- `dependencies` names **apps**: they must be installed, and their `lib/*.js` must be evaluated into the same scope.
- `inject` / `provides` name **services** (cordis vocabulary).

Load order is computed by **`DependencyResolver`** on the device's own **QuickJS**: the launched app's dependency closure is expressed as a cordis plugin graph, yielding four JSON lists — `order` / `pending` / `missing` / `conflicts` — of which Rhino consumes only `order`.

**Why not compute it in Rhino**: every cordis `Context` *is* a `Proxy`, and Rhino stops at ES6. QuickJS implements ES2020 and Hummer already ships `libqjs.so` — so nothing native was added.

A misspelled dependency name, a service nobody provides, a cycle, or a duplicate `provides` are all **reported by name** instead of being silently skipped and left to blow up elsewhere as "some global is undefined". When the resolver is unavailable it falls back to the depth-first walk and **never blocks an app from starting**. See **[docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md)**.

## Extensibility and recovery

- Apps (including `home`) are JS source loaded at runtime; editing `files/polyapps/` after install adds or changes an app with no APK rebuild.
- The home page is itself an app and can be rewritten by an agent. Page-specific native capability goes in that app's `page.js`; a top-level `native_foo` is registered automatically as `Native.foo` — **adding a bridge never touches Kotlin**.
- **Recovering from a broken home page**: long-press the launcher icon → Start DSH (App Shortcut) to reach the sandbox without the home page, then have an agent fix `home` and rebuild.
- dsh web adapts to mobile on its own, so the mobile-adaptation files (`mobile.css` / `inject.js` / `early-polyfill.js`) were removed along with the code that injected them.

## Architecture

```
┌──────────────────────────────────────────────────────────────┐
│  Home page / apps (JS, loaded at runtime from files/polyapps) │
├───────────────────────────┬──────────────────────────────────┤
│ Hummer engine (QuickJS)   │ Rhino engine (interpreted)       │
│ HummerPageActivity        │ ScriptedActivity                 │
│ declarative pages         │ native widgets / WebView / PTY   │
├───────────────────────────┴──────────────────────────────────┤
│ HummerAppLoader: unpack, hash, idempotency, pick Activity     │
│ DependencyResolver: cordis on QuickJS → load order            │
├──────────────────────────────────────────────────────────────┤
│ proot app (lib/ProotRuntime.js + TarHelper + NodeBootstrap)   │
├──────────────────────────────────────────────────────────────┤
│ aarch64 proot + Debian bookworm-slim (rootfs downloaded)       │
└──────────────────────────────────────────────────────────────┘
```

- **Page container**: `HummerPageActivity` renders by `NavPage.url` — absolute paths go through `renderWithFile`, asset-relative ones through `renderWithAssets`.
- **Sandbox layer**: there is **no proot code in `src/main`**. proot is a separate app whose `lib/ProotRuntime.js` does staging, tar extraction, spawning and output reading from Rhino by calling Android/JDK APIs directly. Note that in the diagram it occupies a cell in the **app** layer, not the host layer — which is the structural reason it can be replaced (see "The sandbox is swappable" above).
- **Sandbox assets**: `hummerapp-src/proot/assets/proot/` is produced by `proot_build/rebuild-proot.sh`. Why it is self-compiled, why it must be statically linked, and why the patch only touches build flags — see **[docs/DSH_ASSETS.md](docs/DSH_ASSETS.md)**.

### Implementation notes

- Maven AAR: `io.github.didi.hummer:hummer:0.4.7` (AndroidX).
- Some Hummer transitive dependencies only exist in the shut-down JCenter; an Aliyun mirror is used.
- `bannerview` references the old support library, rewritten via `android.enableJetifier=true`.
- **`targetSdk` must stay ≤28**: on Android 10+ the app's private directory is `noexec`, so proot cannot `forkAndExec`.
- App zips are built at build time, with the first 16 hex of the SHA-256 injected into `BuildConfig.POLYAPPS_HASHES`.
- Rhino's `JavaAdapter` needs JVM bytecode converted to dex on ART — see **[docs/EXTERNAL_DEX.md](docs/EXTERNAL_DEX.md)**.

## Building

Requires JDK 17 and the Android SDK (`sdk.dir` in `local.properties`).

```
gradlew.bat :app:assembleDebug
```

Output: `app/build/outputs/apk/debug/app-debug.apk`.

**Only arm64 devices can run the sandbox** (proot is an aarch64 binary).

Two large assets are generated ahead of time and not committed; they only need rebuilding when upgrading:

- **proot and the Debian rootfs**: `bash proot_build/rebuild-proot.sh` (needs the Android NDK + MSYS bash; see [docs/DSH_ASSETS.md](docs/DSH_ASSETS.md))
- **the cordis bundle** (used by the dependency resolver):
  ```
  pwsh -File hummerapp-src/cordis/build-cordis-bundle.ps1 -CordisRoot <cordis checkout>
  ```
  **A normal build needs neither Node nor esbuild** — the bundle is committed and copied into `assets/cordis/` by `syncCordisAssets`. The pinned upstream commit is in [hummerapp-src/cordis/README.md](hummerapp-src/cordis/README.md).

## Running

```
adb install app/build/outputs/apk/debug/app-debug.apk
```

First launch extracts `assets/polyapps/*.zip` into `files/polyapps/`; the home page lists the apps. Tap Start DSH (or use the App Shortcut) to start DeepSeek Harness.

On the target device (vivo, `targetSdk 28`) `adb install` is blocked by an "unknown source" dialog; use the ready-made script:

```
pwsh -File tools/install-apk.ps1 -Apk app/build/outputs/apk/debug/app-debug.apk
```

## Documentation

| Document | Contents |
|---|---|
| [AGENTS.md](AGENTS.md) | **the pitfall list for agents** — easy mistakes, counter-intuitive behavior, how to verify |
| [docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md) | two-level dependency declaration, resolver contract, how failures look |
| [docs/SCRIPTED_COMPONENTS.md](docs/SCRIPTED_COMPONENTS.md) | the four scripted components: script selection, callback coverage, cross-process |
| [docs/DSH_ASSETS.md](docs/DSH_ASSETS.md) | how the proot / rootfs assets are built and why |
| [docs/APP_UPDATES.md](docs/APP_UPDATES.md) | semantics of app updates and local edits |
| [docs/OPENCODE_APP.md](docs/OPENCODE_APP.md) | opencode app details |
| [docs/SHIZUKU_RISH.md](docs/SHIZUKU_RISH.md) | Shizuku / rish dual path and three counter-intuitive constraints |
| [docs/FILE_MANAGERS.md](docs/FILE_MANAGERS.md) | the two file managers, their split of duties and shared heuristics |
| [docs/EXTERNAL_DEX.md](docs/EXTERNAL_DEX.md) | loading external dex at runtime |
| [docs/APKMODIFIER_APP.md](docs/APKMODIFIER_APP.md) | the self-modifying APK app |
| [docs/DEXIFY.md](docs/DEXIFY.md) | turning a jar into dex on the device |
| [docs/HERMES_APP.md](docs/HERMES_APP.md) | the Hermes Agent app: three patches, one root cause |
| [docs/PROOT_RUNTIME.md](docs/PROOT_RUNTIME.md) | the sandbox runtime: staging, PATH, session reaping |
| [docs/TUI_SESSION.md](docs/TUI_SESSION.md) | real PTY + terminal emulator, and why both are needed |
| [docs/SCREEN_CONTROL.md](docs/SCREEN_CONTROL.md) | displays by id, virtual displays, the preview overlay (size, rotation, switching), reading a hierarchy |
| [docs/WEBVIEW_CDP.md](docs/WEBVIEW_CDP.md) | driving a WebView over CDP |
| [docs/CLI_FOR_AGENTS.md](docs/CLI_FOR_AGENTS.md) | **the CLI reference an agent reads first**, incl. the two transports |

## Tests

There is no lint / CI configuration. Verification is build + on-device (arm64) run + logcat, plus on-device instrumentation tests:

```
adb shell am instrument -w io.github.wangmuy.polyquine.test/androidx.test.runner.AndroidJUnitRunner
```

Omitting `am instrument`'s `-e class` runs the full suite (currently 191 cases). `:app:connectedDebugAndroidTest` fails on this machine because of the install dialog, so install both APKs manually and run `am instrument`.

⚠️ During a full run, periodically bring the app back to the foreground with `am start` — otherwise Android's cached-app freezer freezes the process, which shows up as a **hang, not a failure**.

## TODO

1. **Make dependency diagnostics blocking**: `missing` / `conflicts` are reported but not enforced today; once there is enough on-device data, decide whether to refuse to launch.
2. **Authenticate callers of scripted components**: all four components are `exported=true` (deliberately — otherwise a component has no reason to be a component), but there is **no authentication**: any app can send a broadcast that runs a script from `assets/dsh/`. To tighten, add a signature-level custom permission, or a script allowlist in `ComponentScript`.
3. **A helper layer for `Parcel` marshalling**: writing `onTransact` in JS is proven to work, but reading and writing `Parcel` by hand is error-prone and has no compile-time check. A thin wrapper could turn the common "read/write a few fields" case into something declarative.
4. **Per-app script permissions**: all scripts share this app's permissions today; there is no per-script sandbox.
