# polyquine CLIs

**Read this first if you are an agent working inside the sandbox.** These are the tools available to
you, beyond the usual shell. All of them run in the proot sandbox, all print one JSON object, and all
exit non-zero on failure.

If a command below says `command not found`, run `polyquine-clis` once — it writes wrappers into
`/usr/local/bin` and reports whether that directory is on `PATH`.

**Why the wrappers exist, and why the scripts keep an Android shebang.** Each CLI starts with
`#!/system/bin/sh` — a *host* path — even though these tools are meant to be used here, in the sandbox. That
looks like a mistake and is not: the same file has to be runnable from two places.

| Where | How it is run | Which interpreter |
|---|---|---|
| in the sandbox, as `clipboard ...` | `/usr/local/bin/clipboard`, installed by `polyquine-clis` | `exec /bin/sh <script> "$@"` — the guest's `sh` |
| on the host, for debugging | `adb shell` / `run-as ... sh ./assets/clipboard` | `/system/bin/sh` — the host's `sh` |

A symlink in `/usr/local/bin` would **not** work: it would hand the file to the kernel with its
`#!/system/bin/sh` intact, and that interpreter does not exist inside the guest. The wrapper names the guest's
`sh` explicitly, which is what makes one file serve both. (The failure is misleading when it happens —
`can't create temporary file : No such file or directory`, a message about the interpreter rather than about a
temp file.)

So: never change these shebangs to `#!/bin/sh` without deciding that host-side debugging can go. The wrapper is
the seam, and it is deliberate.

---

## What each one is for

| CLI | Does | Route | Needs `rish` |
|---|---|---|---|
| `android` | start an activity, send a broadcast, query a provider, reach a service — the four Android component types | socket | **no** for most; **yes** for protected broadcasts, providers whose permissions this app lacks, and launching onto a display this app does not own |
| `clipboard` | write to and paste from the clipboard (never reads it back) | socket | no |
| `webviews` | invisible WebViews, each exposed as a CDP endpoint | socket | no |
| `apkmodifier` | edit this app's APK: manifest, sign, install | socket | no |
| `dexify` | turn a jar into dex, so a Java library can be added | socket | no |
| `screenops` | tap/swipe/type/capture/read-tree on any display | socket | **no**, if the accessibility service is enabled |
| `virtdisp` | create and own virtual displays | socket | **yes** to create; **no** to launch onto one it owns |
| `rish` | run any command as uid 0 | — | is the privilege |

**Two of the refusals are Android's permission model, not this project's design.** `input` and `screencap` require
`INJECT_EVENTS` and shell; measured on an unprivileged OPPO (Android 17):

```
input tap 540 1200 -> SecurityException: ... requires the INJECT_EVENTS permission
screencap -p       -> Failed to take screenshot
```

`screenops` therefore has a second backend: an `AccessibilityService` that can capture, dispatch gestures, read
the hierarchy and set text with no such permission. Enable it once in **Settings > Accessibility > Polyquine**;
there is no API to do it programmatically. With it on, and `rish` unavailable:

```
screenops capture --display 0 --out /root/shot.png
  -> {"ok":true,"path":"accessibility","out":"/root/shot.png","width":1080,"height":2376}
screenops tap --display 0 540 1200
  -> {"ok":true,"path":"accessibility","action":"tap"}
```

The one thing it cannot do is an **arbitrary key code**: `dispatchGesture` sends a touch path, not a `KeyEvent`,
so only the global actions (back / home / recents / notifications) are available through it. `screenops key 66`
still needs `rish`, and says so.

`input` 与 `screencap` 的拒绝是 Android 权限模型，不是本项目的问题。`screenops` 因此有无障碍后端；开一次设置里
的开关即可，无需 Shizuku。唯一做不到的是任意 key code。

The "Needs `rish`" column is about **reaching the capability from inside the sandbox**, which is not the same
question as whether the capability itself needs privilege. `dexify` is the clearest case: converting a jar is
file IO plus `dalvik-dx` and needs nothing, but the only way in used to be `content call`, which needs
`ACCESS_CONTENT_PROVIDERS_EXTERNALLY` (`prot=signature`) — so the CLI could not run at all on a device without
Shizuku. Measured on an unprivileged OPPO (Android 17):

```
rish -c true     -> rish-bridge: bridge not running
dexify list      -> {"ok":true,"files":[]}                                  (over the socket)
dexify convert   -> {"ok":true,"classes":35,"methods":533,"elapsedMs":90}   (over the socket)
apkmodifier info -> {"ok":true,"packageName":"io.github.wangmuy.polyquine",…}
```

---

## How these reach the app: two transports, and why one needs `rish`

Most of these talk to a capability that lives in an app process. There are two routes, and knowing which
one is in play saves a lot of confusion when something fails.

**Provider (`content call`).** Some capabilities expose an Android `ContentProvider` (authority
`<package>.scripted`). The shape is a single request and a single reply:

```sh
rish -c 'content call --uri content://io.github.wangmuy.polyquine.scripted/dexify/call \
  --method list --extra app:s:dexify'
# Result: Bundle[{value={"ok":true,"files":[]}}]
```

**This route requires `rish`.** Not because of anything in this project: `content call` asks
`IActivityManager` for a *provider from outside the app*, and that path requires
`android.permission.ACCESS_CONTENT_PROVIDERS_EXTERNALLY`, which is `prot=signature`. Measured — the app's
own uid is refused even when the provider belongs to the same app:

```
SecurityException: Permission Denial: Do not have permission in call getContentProviderExternal()
  from pid=…, uid=10426 requires android.permission.ACCESS_CONTENT_PROVIDERS_EXTERNALLY
```

`rish -c` runs the same command as uid 0 and is allowed. So:

- **with `rish` authorized** → the provider works, and it needs no resident process;
- **without `rish`** → the provider is unreachable from here, and the CLI falls back to the socket.

**Socket.** The capability publishes a unix socket and a process to serve it. This needs **no privilege**
at all, so it is the route that always works — and the one that requires the app to be running with its
bridge up.

**Which route each CLI tries first, and why it changed.**

Every CLI that has both now tries the **socket first**. The order used to be provider-first, on the argument that
a request/response call needs no resident process. That optimises for a failure mode this project does not have
and pays for one it does: on a device without Shizuku every single call spent a failed `content call` before
succeeding. Measured on an unprivileged OPPO (Android 17):

```
content call  -> SecurityException: ... from uid=10086 requires ACCESS_CONTENT_PROVIDERS_EXTERNALLY
socket        -> {"ok":true,"service":true,"writable":true,"verified":true}
```

The cost of socket-first is that the app must be running — but the capability lives in that process, so every
other way in has the same requirement.

**One listener, routed by app.** `apkmodifier`, `dexify`, `clipboard` and `webviews` all answer on the single
abstract socket `polyquine-bridge`, and the request names its target:

```json
{"app":"dexify","method":"list","arg":{"appDir":"…"}}
```

`BridgeRouter` (Kotlin, in `SingletonRegistry`) owns the socket and routes by `app`; each app registers a handler
from its `index.js`. That is why adding a capability does not add a socket — otherwise every one needs a name, a
serve loop and a place in `polyquine-clis`.

**`virtdisp` keeps its own socket** (`polyquine-virtdisp`), because its request shape is `{"op":…}` with no `app`
field and because a display outlives the call that created it. `webviews` answers on both while the migration is
in progress. `screenops` uses the shared client only to talk to `virtdisp`.

The shared client is `cli-bridge`, installed to `/usr/local/lib/polyquine/cli-bridge` by `polyquine-clis`. It
reports three outcomes — `ok`, `down`, `timeout` — deliberately kept distinct, because collapsing "nobody is
listening" into "failed" is what makes a transport fault look like a capability fault.

`APKMODIFIER_TRANSPORT=content`, `DEXIFY_TRANSPORT=content`, `SCREENOPS_TRANSPORT=socket`,
`CLIPBOARD_TRANSPORT=content` and `WEBVIEWS_TRANSPORT=content|socket` force a route, for comparing the two.

---

## `android` — the four Android component types

```
android activity start   --package PKG [--activity CLS] [--action A] [--data URI]
android activity start   --component PKG/CLS
android activity force-stop --package PKG
android broadcast send   --action A [--package PKG] [--receiver CLS]
android provider query   --uri URI [--projection C1,C2] [--where W] [--limit N]
android service start    --service CLS [--package PKG]
android service list     [--what tasks|services|processes|all]
android ping
```

One JSON object on stdout. Exit 0 ran, 1 refused or failed, 2 bad usage, 126 the `android` app is not
reachable — open it once.

### Why not `am start`, `content query`, `dumpsys`

They are all present on the device and all fail, and no argument fixes them. Measured in the sandbox
(uid 10426, `u:r:untrusted_app_27`):

```
am start -n com.android.settings/.Settings
  SecurityException: Permission Denial: package=com.android.shell does not belong to uid=10426
content query --uri content://settings/system
  SecurityException: getContentProviderExternal() needs ACCESS_CONTENT_PROVIDERS_EXTERNALLY
dumpsys activity
  Permission Denial: missing android.permission.DUMP
```

`am` is a shell script that calls `cmd activity`, and `cmd` tells ActivityManagerService it is
`com.android.shell`. The refusal happens at the service, on the caller's identity, before the intent is read —
so `--user 0` changes nothing (measured) and making `/system/bin` reachable changes nothing (measured: reachable,
still refused). A wrapper cannot fix this, and one that pretends to is worse than `command not found`: measured,
`am start` under the wrappers prints `Starting: Intent { … }`, throws, and exits **0**.

This CLI reaches the app's own process instead, where the same operations work through ordinary Java APIs.
Measured in that process: 26 probes, 20 succeeded.

### What needs privilege, and what does not

| operation | without privilege | with the privileged path |
|---|---|---|
| `activity start` (own or another app) | works | — |
| `activity start` on an unexported activity | refused | works |
| explicit / custom broadcast | works | — |
| protected system broadcast (`BOOT_COMPLETED`) | `reason: "protected"` | works |
| `provider query` on `Settings.*`, `media`, this app's own | works | — |
| `provider query` on a provider needing a permission this app lacks (e.g. contacts) | `reason: "needs-permission"` + the name | works |
| `activity force-stop` another app | needs `KILL_BACKGROUND_PROCESSES` | — |
| `service start` — only this app's own services | works | — |

### Launching onto a display

`android activity start --package X --display N` puts an app on a display by id. **A display this app owns needs no
privilege** — measured, `SafeActivityOptions.checkPermissions()` exempts a caller whose package matches
`DisplayInfo.ownerUid`, and `virtdisp`'s displays are created by this app, so the owner recorded is this package.
Display 0 is never gated either. Any other display id is refused, and the reply names
`android.permission.INTERNAL_SYSTEM_WINDOW`.

Creating a display still needs Shizuku. Only the launch step got cheaper.

### Every reply says which path answered

`"via": "app"` or `"via": "user-service"`. That is not decoration: privilege is a **different** capability set, not
a superset — measured in this project, a uid-0 service can write the clipboard but cannot read it back, because AMS
has no process record for an `app_process` service. So "ok" has two meanings, and a device that only allows the
second will start refusing the same call when Shizuku freezes.

### The `reason` tokens are chosen for the next step

```
not-found          fix the component name — privilege would not help
not-exported       only privilege could reach it
needs-permission   the reply names the permission
protected          the platform reserves this broadcast
bad-request        fix the call
not-supported      refused by the platform by design (another app's service)
```

Privilege is attempted **only** for `not-exported` and `denied`. A `not-found` is reported as-is: a second attempt
would fail the same way and would suggest the name was fine.

### Exit codes are not evidence

Measured: `content query` prints `Error while accessing provider` and exits **0**. This CLI decides success from the
parsed reply, never from a sub-command's exit status, and you should do the same.

## `clipboard` — write and paste

It never returns clipboard content. There is no `get`, deliberately: the clipboard holds whatever the user
copied, which includes passwords.

```sh
clipboard status                 # is it writable, and can a write be verified?
clipboard put "hello"            # write and confirm
clipboard paste                  # paste into the focused editor
clipboard putpaste "hello"       # write then paste — the common case
clipboard replace "hello"        # select-all, then paste
```

Verification needs the app to hold window focus: Android denies clipboard *reads* to an unfocused app, so
`put` can report `"wrote":true,"confirmed":false` and that is not a failure — it means "written, could not
read it back". Bring the app to the front (or just paste) when confirmation matters.

---

## `webviews` — drive a browser page

The most broadly useful one: it gives you a real browser engine, so you can load a page, run JavaScript
in it, and read the result.

```sh
webviews create --name page --url https://example.com
webviews cdp --name page &          # serves; prints {"port":9222,...}
curl -s http://127.0.0.1:9222/json/list     # one target: the page you created
```

Then open `ws://127.0.0.1:<port>/devtools/page/<id>` and speak CDP, exactly as with Chrome.

- The WebViews are **invisible** (1×1, transparent) and survive switching apps, so the target stays
  alive while you work elsewhere.
- The port is bound to the **name**, not to a target id, so recreating the WebView keeps the port valid.
- `webviews cdp` runs in the **foreground** — background it yourself. It dies when the sandbox exits,
  which is the same lifetime you have.
- Other commands: `list`, `targets`, `destroy --name`, `app-pid`, `status`, `cdp-probe`.
- **All WebViews in one process share cookies and `localStorage`.** Two logins to the same site
  interfere.

---

## `apkmodifier` — change this app and reinstall it

For when the change needs more than editing a JS file — a new component, a permission, a different
package name.

```sh
apkmodifier info                        # where the installed APK is, its signature
apkmodifier merge --out /root/m.apk
apkmodifier manifest get --apk /root/m.apk            # XML to stdout
apkmodifier manifest edit --apk /root/m.apk --out /root/e.apk --version-name 2.0
apkmodifier keystore create --out /root/k.p12 --store-pass p --alias a --key-pass p
apkmodifier sign --apk /root/e.apk --out /root/s.apk --keystore /root/k.p12 --store-pass p --alias a --key-pass p
apkmodifier install --apk /root/s.apk
```

Points that will otherwise cost you a round trip or two:

- **Paths are translated for you.** Write `/root/...`; the CLI converts it to what the app can open.
  Relative paths do **not** work (the app's working directory is `/`, read-only).
- **`install` must be signed with the key of the installed copy.** A different key is refused with
  `INSTALL_FAILED_UPDATE_INCOMPATIBLE` and both digests in the reply — that is a correct answer, not a
  bug. `keystore rekey` converts a JKS/BKS store into the PKCS12 that signing needs.
- There is **no built-in key** and no default password, by design.
- `install` may reply `{"ok":false,"retry":true}` on the first call after a reboot; run it again.

---

## `screenops` — operate a display

```sh
screenops displays                                  # ids, in both forms
screenops tree     --display 0                      # view hierarchy as XML
screenops capture  --display 0 --out /root/s.png
screenops tap      --display 0 540 1200
screenops swipe    --display 0 540 1600 540 400 300
screenops text     --display 0 "hello"
screenops key      --display 0 back
```

- **Two id spaces, and they are not interchangeable.** `input` takes the small *logical* id (0 = main
  screen); `screencap` takes the 19-digit *unique* token. `displays` reports both, and `--display`
  accepts either.
- `--settle <ms>` delays before capturing: a capture taken immediately after a tap can return the
  *previous* frame, which looks like the tap did nothing.
- `--stable` captures until two frames match, for the same reason.
- Reading the tree of a **virtual** display needs no privilege; everything that touches a real screen
  does.

---

## `virtdisp` — virtual displays

```sh
virtdisp create --width 720 --height 1600 --dpi 320    # -> {"id":"virtual:...","logicalId":"690"}
virtdisp launch <id> --package com.example.app
virtdisp tree   <id>
virtdisp tasks
virtdisp move   <taskId> --to <displayId>
virtdisp destroy <id>
```

- `virtdisp` needs its **app opened once** per boot to start the service it talks to. Until then every
  command answers `no bridge: ... open the virtdisp app once`. That is a state, not an error you can
  retry past.
- Give the app a moment after `launch`: a launch that reports success can still have no window, and
  `tree` is how you tell (`frame` present vs absent).
- `tree` sees more windows in **freeform** mode than fullscreen; `--windowing-mode 5` on `launch`.

---

## `rish` — uid 0

```sh
rish -c 'id'                        # uid=0(root)
rish -c 'pm list packages | head'
```

Needs the **shizuku** app opened once (it installs `rish`) and, after a reboot, its bridge started from
the app's `START BRIDGE` button. `no bridge` / `bridge not running` means that has not been done.

Rhino's own scripts must not set `LD_LIBRARY_PATH` around `rish` — it segfaults.

---

## `dexify` — add a Java library

For when what you need is not more JS but a **library**. Java dependencies used to require a desktop build;
they no longer do.

```sh
dexify app-dir --app <name>                       # where that app's files are
dexify convert --app <name> --jar a.jar --jar b.jar
dexify list    --app <name>
```

Then reopen the app — `ExternalDexLoader` loads `<app>/dex/*.dex`, and `Packages.com.foo.Bar` reaches its
classes.

Points that will otherwise cost a round trip:

- **Pass every jar the library needs**, including its dependencies. Conversion does not resolve references,
  so a class using another jar's type converts fine and only fails when that type is actually touched.
- **A `.so` inside a jar is refused.** A native library loaded from app storage cannot resolve platform
  libraries — measured, `dlopen failed: library "libandroid.so" not found`. Rebuild the APK instead, which
  puts the file in `lib/<abi>/`; `dexify --help` states the route.
- **Getting the jar**: the sandbox has no `curl`/`wget`, but `node` is there and its `https` is enough.

Measured end to end: OkHttp 4.12 + okio + kotlin-stdlib downloaded from Maven Central on the device,
converted (1402 classes, 3 dex), loaded, and used for a real `GET https://example.com` that returned 200.

Full detail, including why `minSdkVersion` must be raised and how splitting works: `docs/DEXIFY.md`.

## Editing this app without any of the above

Most changes need none of these CLIs. Every app is plain JS on disk:

```
/root/polyapps/<app>/index.js      # loaded from disk on next open
/root/polyapps/<app>/lib/*.js      # evaluated before index.js
/root/polyapps/<app>/polyapp.json  # render mode, dependencies, injected globals
```

Edit the files, then **reopen the app** — no rebuild, no APK, no signing. Measured: a one-line edit
followed by a restart changed what the app displayed.

Reach for `apkmodifier` only when the change is outside JS: manifest, permissions, components, package
name.

---

## See also

Developer-facing detail lives in `docs/`: `WEBVIEW_CDP.md`, `APKMODIFIER_APP.md`, `DEXIFY.md`, `SCREEN_CONTROL.md`,
`SHIZUKU_RISH.md`, `APP_UPDATES.md`.
