# Polyquine

English | [中文](README.zh.md)

A **meta app** that hosts coding agents *on the Android device itself*: an agent can rewrite every app inside it, and can also repackage and re-sign the app you are running.

It is not an agent. It is the thing that makes agents editable, and makes the app itself editable.

---

# For users

## What you get

Install one APK and you get a working terminal, several coding agents, a file manager, and a sandbox — all on the phone, none of them requiring root or a PC.

| You want to | Polyquine gives you |
|---|---|
| run **DeepSeek Harness** (`dsh`), `opencode`, `pi` or `hermes` on the phone | one host for all of them, plus a generic terminal (`tui`) |
| give the agent a real Linux shell | proot + Debian bookworm-slim, ~28 MB downloaded on first use |
| have the agent fix its own environment | the agents **are** apps; the agent can edit them |
| let the agent touch the screen | taps, swipes, screen trees, virtual displays — as CLI commands |
| recover from a broken install | the app rebuilds and re-signs its own APK on the device |

## What makes it different

| # | Difference | Why it matters |
|---|---|---|
| 1 | **Several agents, one host** — dsh, opencode, pi, hermes, plus a terminal | No release per agent; a new one is an app, not a rebuild |
| 2 | **The agent can edit the apps it runs in** — all UI is JS source | 18 apps, rewritable in `files/polyapps/` |
| 3 | **Rhino calls Java directly** — native widgets, `Parcel`, `Binder` — and existing Maven SDKs load without a rebuild | No JNI, no codegen, no bridge |
| 4 | **All four Android components are scriptable** — Activity / Service / Provider / Receiver | Real capability, not just a screen |
| 5 | **The app repackages and re-signs itself** on device | Split merge, manifest edit, keystore creation or import, V1+V2+V3 |
| 6 | **The sandbox is a replaceable app** — proot + Debian is JS | 3141 lines; Kotlin has **0** executable references to it |
| 7 | **Two rendering engines coexist** — Hummer declarative / Rhino imperative | Chosen per app by a JSON field |
| 8 | **Shizuku privilege reaches other apps** | Operate outside this app's own sandbox |
| 9 | **Screen control from script** | Taps, trees, virtual displays, multi-display |
| 10 | **A deliberately tiny base declaration** | 3 permissions, 9 components |
| 11 | **Every capability is also a CLI, for the agent inside the sandbox** | 8 commands on `PATH`, installed automatically |

Points 2, 4, 5 and 6 are the structurally unusual ones: together they mean **an agent can change the thing that runs it**, and a mistake is recoverable because the app can build a fresh copy of itself.

**An existing SDK does not need a rebuild either.** `dexify` converts a jar to dex on the device, so a library can
be added to an app without a desktop and without a Gradle dependency. The boundary is deliberate: it does not read POMs and does not download anything — the caller supplies the jar list, because resolving versions and transitive artifacts belongs to whoever is asking. Measured end to end on the phone: OkHttp 4.12 + okio 3.6 + kotlin-stdlib
1.9.24 pulled from Maven Central, converted to 3 dex files (1402 classes), loaded, and `GET https://example.com`
returned **200**. A jar carrying native libraries is refused rather than silently half-added — those have to go through `apkmodifier` so the `.so` lands in `lib/<abi>/` where the platform resolves it.

**Re-signing needs a key, so the app can create or adopt one.** `apkmodifier keystore` covers all three starting
points: `create` for a new identity, `import` for a private key you already have (PEM/DER, PKCS#8 or PKCS#1, with the public half recovered from an RSA key), and `rekey` to re-wrap an existing store — including lifting an entry out of BKS/JKS, which `apksig` cannot read. Supplying the matching certificate matters: a signature is the **pair**, so only an APK signed with the original certificate can replace an installed app, and without it the reply honestly says `"selfSigned": true` rather than implying the result is interchangeable.

## What you need

- **arm64 device.** The proot binary is aarch64 only.
- **Android 8 or newer.** `targetSdk` stays at 28 on purpose: on Android 10+ the app's private directory is `noexec`, so proot cannot `forkAndExec`.
- **No root.** Some optional capabilities (screen control, virtual displays) use [Shizuku](https://shizuku.rikka.app/) instead, which is a normal app rather than root.
- **~28 MB** of rootfs downloaded on first sandbox start. Everything else ships in the APK.

## Install

Build it (below) and install the APK:

```
adb install app/build/outputs/apk/debug/app-debug.apk
```

First launch extracts the bundled apps into `files/polyapps/`; the home page lists them. Tap **Start DSH** to get a shell.

Some devices block `adb install` with an "unknown source" dialog; `tools/install-apk.ps1` handles that case, and `AGENTS.md` explains which devices and why.

---

# For GitHub visitors

## What is inside

**Kotlin** unpacks apps, hosts two JS engines, and resolves dependencies — it knows no app by name. **Everything
else is data:**

```
┌──────────────────────────────────────────────────────┐
│  Polyquine (Kotlin: unpack, engines, dependency      │
│  resolution — knows no app by name)                  │
├──────────────────────────────────────────────────────┤
│  18 apps — all JS source, all rewritable by an agent │
│    home / file managers / agent hosts / tui / sandbox│
└──────────────────────────────────────────────────────┘
```

**Agent hosts** — `dsh` (DeepSeek Harness), `opencode`, `pi`, `hermes` (each a WebView host for its own agent), `tui` (a generic
terminal: embedded xterm.js rendering a real PTY). `pi` installs its agent and hands it to `tui`, because a TUI needs a terminal emulator rather than a WebView.

**The system** — `home` (the launcher itself, not listed as launchable), `proot` (the sandbox runtime, no UI),
`webkit` and `filetransfer` (libraries providing `WebViewHelper` and file transfer to others).

**File managers** — `filemanager` (declarative Hummer UI, SAF import/export, text editing) and `nativefm` (native
widgets via `ListView` + a script-written `BaseAdapter`).

**Device capability** — `shizuku` (commands as Shizuku's privilege), `screenops` (tap / swipe / type / capture /
read-tree on any display, by id), `virtdisp` (virtual displays, plus a floating preview), `clipboard` (write and paste, deliberately never reads back), `webviews` (invisible WebViews exposed as CDP endpoints), `dexify` (jar to dex on the device, so an existing SDK loads without a rebuild), `apkmodifier` (self-modification: merge splits, edit manifest, create or import a signing identity, V1+V2+V3), `android` (the four component types — start an activity, send a broadcast, query a provider, reach a service — where `am`/`content` are refused for the caller's identity).
18 apps with UI, 14 Rhino and 4 Hummer, plus 4 `library` ones with no `index.js` that exist only to provide `lib/`
to others, and `home` is excluded from the launcher's own list.

## The two main lines

- **Sandbox**: aarch64 proot + Debian bookworm-slim. The host unpacks Node 22 into a persistent HOME, then `npm install -g @deepseek-ai/dsh` followed by `dsh web --no-open`, with its Web UI shown in a WebView.
- **App system**: the entire UI layer, including the home page, is JS source on **two engines**. Once installed, editing `files/polyapps/` is enough — no APK rebuild.

They enable each other: the agent works inside the sandbox, and that sandbox is itself an app in the same process.

## Two engines

An app **declares** who renders it — `"render"` in `polyapp.json`, read by `HummerAppLoader.buildLaunchIntent()`.
**Which engine the UI uses is data, not code**: adding an app never touches Kotlin.

- `hummerapp-src/` → **Hummer declarative pages**, rendered by `HummerPageActivity`. Good for ordinary UI.
- `rhinoapp-src/` → **Rhino imperative scripts**, run by `ScriptedActivity`, creating native widgets from `Packages.android.widget.*`. Good for native widgets, WebView or PTY driving — things Hummer cannot express.

Both trees pack into the same `assets/polyapps/*.zip`; directory names must be unique across them.

## Scripted components

All four Android component types are hosted by Kotlin proxies whose behavior lives in JS — `ScriptedActivity` (21 callbacks), `ScriptedService` (10), `ScriptedReceiver` (1), `ScriptedProvider` (14). **The script name comes from the Intent first** — an `extra_script` extra or an action shaped `io.github.wangmuy.polyquine.SCRIPT/<name>`; manifest meta-data is only a fallback, so **adding a script needs no manifest entry and no APK rebuild**.

Cross-process works both ways, and **the Binder path needs no AIDL**: a script builds one with `new JavaAdapter(Packages.android.os.Binder, { onTransact: ... })`, and `onTransact` runs in JS and can read and write a `Parcel`. Details — including the `JavaAdapter` double-wrapping trap — in
**[docs/SCRIPTED_COMPONENTS.md](docs/SCRIPTED_COMPONENTS.md)**.

## The CLIs an agent gets

These exist **for the agent, inside the sandbox** — not for the user, and not for `adb`. An agent working in the proot environment gets a shell and nothing else by default; there is no way for it to know that this app can control a display, drive a WebView, or re-sign an APK. Each capability therefore ships a command, and `polyquine-clis` installs all of them into `/usr/local/bin` so they are on `PATH`:

```
apkmodifier    edit and re-sign this APK        screenops    tap / swipe / type / capture / tree
clipboard      write to and paste from it       virtdisp     create displays, preview one
dexify         jar -> dex on the device         webviews     invisible WebViews, CDP endpoints
rish           any command as uid 0
```

`webviews cdp` starts a perl forwarder (`webviews-cdp-daemon`) that gives one WebView a localhost TCP port, because the app cannot reach its own devtools socket: a connect from inside it succeeds and the peer closes without sending a byte. The forwarder runs **inside the sandbox**, in the foreground — `proot` waits for its whole descendant tree, so a process started there cannot outlive the invocation that started it. It is not installed as a command: it needs `--name` and `--app-pid`, and the pid only exists after asking the app. **[docs/WEBVIEW_CDP.md](docs/WEBVIEW_CDP.md)** has the measurements.

**The problem this solves is discovery.** The scripts ship inside each app, at `/root/polyapps/<app>/assets/<cli>`, and the sandbox's `$PATH` holds only Android paths — so the tools were all working and all invisible. An agent saw a bare shell and had no reason to suspect that a display could be controlled or a library added. One installer fixes that: the same capability is reachable as a command, so an agent can capture a screen, drive a virtual display, add a Java library or re-sign the app **without anyone adding a tool for it**.

**Two things to know before relying on them.** Both were found by installing on an OPPO running Android 17 with no root.

Turn on **"Android system commands"** in the `proot` app first. With it off, `/system_ext` is not mounted, and on some ROMs `app_process` then fails to link at all — measured on the OPPO:

```
CANNOT LINK EXECUTABLE "app_process": library "liboplusplugin.so" not found
```

With the switch on, `getprop ro.product.model` answers `PKC110` from inside the sandbox.

`clipboard`, `webviews`, `apkmodifier` and `dexify` reach their app over a unix socket and need no privilege — measured on the OPPO with `rish` unavailable: `apkmodifier info` answers, and `dexify convert` turned a 19936-byte jar into a 9232-byte dex in 90 ms.

`screenops` can do the same, **if you enable one accessibility service**. `input` and `screencap` need `INJECT_EVENTS` and shell, which no app can hold:

```
input     -> SecurityException: ... requires the INJECT_EVENTS permission
screencap -> Failed to take screenshot
```

An `AccessibilityService` can capture, tap, swipe, read the hierarchy and set text without it. Turn it on once in **Settings > Accessibility > Polyquine** — there is no way to do it from code, deliberately, since it can read every screen. Then, with no Shizuku at all:

```
screenops capture --display 0 --out /root/shot.png  -> {"path":"accessibility","width":1080,"height":2376}
screenops tap --display 0 540 1200                  -> {"path":"accessibility","action":"tap"}
```

The one thing it cannot do is an arbitrary key code: `dispatchGesture` sends a touch path, not a `KeyEvent`. `virtdisp` still needs Shizuku — creating a virtual display is privileged at the API level.

Details and per-CLI prerequisites: **[docs/CLI_FOR_AGENTS.md](docs/CLI_FOR_AGENTS.md)**.

## The sandbox is swappable

proot + Debian is **not** a capability hard-coded in the host; it is a service the `proot` app provides, and anyone may provide it instead:

```jsonc
// hummerapp-src/proot/polyapp.json          // rhinoapp-src/pi/polyapp.json
"provides": ["NodeBootstrap", "ProotRuntime", "TarHelper"]    "inject": ["ProotRuntime", "NodeBootstrap"]
```

The entire sandbox is `hummerapp-src/proot/lib/ProotRuntime.js` — **3141 lines of plain JS** in Rhino, calling Android through `Packages.*`. Kotlin has **no code coupling to it**: all 22 mentions of "proot" in `src/main` are in comments. Every source it fetches is a constant in that file (`BASE_URL`, `PROOT_URL`, `ROOTFS_URL`), so a slow mirror, a dead URL or a proxy is **an edit, not a release** — made on the device, by the agent. The distribution is one asset too (`rootfstargz`), so swapping it changes the distro without touching the build.

| Alternative | What it replaces |
|---|---|
| A real container runtime (if root / kernel features are needed) | proot's userspace `ptrace` interception |
| A different rootfs or distribution | Debian bookworm-slim |
| A remote sandbox (SSH / container API) | local execution |
| A lightweight environment needing no Linux | proot plus a Debian rootfs |

The boundary is the service contract: a replacement must provide `ProotRuntime` (17 exports: staging, non-interactive runs, interactive sessions, paths). A second provider app is also how two agents would get
**different** sandboxes — one rootfs is shared by everything injecting it, since the path comes from `getFilesDir()`.

## Dependencies: two levels, resolved by cordis

```json
{
  "dependencies": ["proot", "webkit"],
  "inject": ["ProotRuntime", "WebViewHelper"],
  "provides": ["ProotHelper"]
}
```

`dependencies` names **apps**; `inject` / `provides` name **services** (cordis vocabulary). Load order comes from
**`DependencyResolver`** on the device's own **QuickJS** — the closure becomes a cordis plugin graph yielding
`order` / `pending` / `missing` / `conflicts`. **Why not Rhino**: every cordis `Context` *is* a `Proxy`, and Rhino stops at ES6; Hummer already ships `libqjs.so`, so nothing native was added. A misspelled name, an unprovided service, a cycle or a duplicate `provides` are all **reported by name**, and when the resolver is unavailable it falls back to a depth-first walk rather than blocking an app from starting. See
**[docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md)**.

## Extensibility and recovery

- Apps (including `home`) are JS source loaded at runtime; editing `files/polyapps/` adds or changes one with no rebuild.
- Page-specific native capability goes in that app's `page.js`; a top-level `native_foo` is registered as `Native.foo` — **adding a bridge never touches Kotlin**.
- **If the home page breaks**: long-press the launcher icon → Start DSH (App Shortcut) to reach the sandbox without it, then have an agent fix `home` and rebuild.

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
│ aarch64 proot + Debian bookworm-slim (rootfs downloaded)      │
└──────────────────────────────────────────────────────────────┘
```

The sandbox occupies a cell in the **app** layer, not the host layer — the structural reason it can be replaced. The name is the same idea twice: **poly**glot because no engine, agent or sandbox is "the" one; **quine** because `apkmodifier` produces a new copy of this very APK.

---

# For developers

## Building

Requires JDK 17 and the Android SDK (`sdk.dir` in `local.properties`).

```
gradlew.bat :app:assembleDebug
```

Output: `app/build/outputs/apk/debug/app-debug.apk`. **Only arm64 devices can run the sandbox.**

Two large assets are generated ahead of time and not committed; they only need rebuilding when upgrading:

- **proot and the Debian rootfs**: `bash proot_build/rebuild-proot.sh` (needs the Android NDK + MSYS bash; see [docs/DSH_ASSETS.md](docs/DSH_ASSETS.md))
- **the cordis bundle**:
  ```
  pwsh -File hummerapp-src/cordis/build-cordis-bundle.ps1 -CordisRoot <cordis checkout>
  ```
  A normal build needs neither Node nor esbuild — the bundle is committed and copied into `assets/cordis/`. The pinned upstream commit is in [hummerapp-src/cordis/README.md](hummerapp-src/cordis/README.md).

## Implementation notes

- Maven AAR: `io.github.didi.hummer:hummer:0.4.7` (AndroidX).
- Some Hummer transitive dependencies only exist in the shut-down JCenter; an Aliyun mirror is used.
- `bannerview` references the old support library, rewritten via `android.enableJetifier=true`.
- **`targetSdk` must stay ≤28**: on Android 10+ the app's private directory is `noexec`, so proot cannot `forkAndExec`.
- App zips are built at build time, with the first 16 hex of the SHA-256 injected into `BuildConfig.POLYAPPS_HASHES`.
- Rhino's `JavaAdapter` needs JVM bytecode converted to dex on ART — see [docs/EXTERNAL_DEX.md](docs/EXTERNAL_DEX.md).

## Testing

There is no lint / CI configuration. Verification is build + on-device (arm64) run + logcat, plus on-device instrumentation tests:

```
adb shell am instrument -w io.github.wangmuy.polyquine.test/androidx.test.runner.AndroidJUnitRunner
```

Omitting `-e class` runs the full suite (currently 191 cases). `:app:connectedDebugAndroidTest` fails on the reference machine because of the install dialog, so install both APKs manually and run `am instrument`.

⚠️ During a full run, periodically bring the app back to the foreground with `am start` — otherwise Android's cached-app freezer freezes the process, which shows up as a **hang, not a failure**.

## Documentation

| Document | Contents |
|---|---|
| [AGENTS.md](AGENTS.md) | **the pitfall list for agents** — easy mistakes, counter-intuitive behavior, how to verify |
| [docs/CLI_FOR_AGENTS.md](docs/CLI_FOR_AGENTS.md) | **the CLI reference an agent reads first**, incl. the two transports |
| [docs/POLYAPPS_FOR_AGENTS.md](docs/POLYAPPS_FOR_AGENTS.md) | **working with polyapps from an agent** — the extracted tree, editing, markers, Rhino/Hummer pitfalls, CLI |
| [docs/SCREEN_CONTROL.md](docs/SCREEN_CONTROL.md) | displays by id, virtual displays, the preview overlay (size, rotation, switching), reading a hierarchy |
| [docs/SCRIPTED_COMPONENTS.md](docs/SCRIPTED_COMPONENTS.md) | the four scripted components: script selection, callback coverage, cross-process |
| [docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md) | two-level dependency declaration, resolver contract, how failures look |
| [docs/PROOT_RUNTIME.md](docs/PROOT_RUNTIME.md) | the sandbox runtime: staging, PATH, session reaping |
| [docs/DSH_ASSETS.md](docs/DSH_ASSETS.md) | how the proot / rootfs assets are built and why |
| [docs/APP_UPDATES.md](docs/APP_UPDATES.md) | semantics of app updates and local edits |
| [docs/APKMODIFIER_APP.md](docs/APKMODIFIER_APP.md) | the self-modifying APK app |
| [docs/DEXIFY.md](docs/DEXIFY.md) | turning a jar into dex on the device |
| [docs/EXTERNAL_DEX.md](docs/EXTERNAL_DEX.md) | loading external dex at runtime |
| [docs/HERMES_APP.md](docs/HERMES_APP.md) | the Hermes Agent app: three patches, one root cause |
| [docs/OPENCODE_APP.md](docs/OPENCODE_APP.md) | opencode app details |
| [docs/PI_APP.md](docs/PI_APP.md) | the pi app: install once, hand off to the TUI, and why the install must self-heal |
| [docs/SHIZUKU_RISH.md](docs/SHIZUKU_RISH.md) | Shizuku / rish dual path and three counter-intuitive constraints |
| [docs/FILE_MANAGERS.md](docs/FILE_MANAGERS.md) | the two file managers, their split of duties and shared heuristics |
| [docs/TUI_SESSION.md](docs/TUI_SESSION.md) | real PTY + terminal emulator, and why both are needed |
| [docs/WEBVIEW_CDP.md](docs/WEBVIEW_CDP.md) | driving a WebView over CDP |
| [docs/APP_LOG_CAPTURE.md](docs/APP_LOG_CAPTURE.md) | capturing this app's logcat on the device: two privilege layers, tag allow-list, and 11 measured pitfalls |

## TODO

1. **Make dependency diagnostics blocking**: `missing` / `conflicts` are reported but not enforced; once there is
   enough on-device data, decide whether to refuse to launch.
2. **Authenticate callers of scripted components**: all four are `exported=true` (deliberately — otherwise a
   component has no reason to be a component), but there is **no authentication**. To tighten, add a signature-level custom permission, or a script allowlist in `ComponentScript`.
3. **A helper layer for `Parcel` marshalling**: writing `onTransact` in JS works, but hand-reading a `Parcel` is
   error-prone and has no compile-time check.
4. **Per-app script permissions**: all scripts share this app's permissions today.
