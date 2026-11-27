# Design

## Context

Everything below was measured on an unprivileged OPPO (Android 17, no root), with the CLIs installed into the
sandbox and `rish` unavailable because Shizuku was not authorized.

**The two transports, and what each actually needs.**

```
content call  -> getContentProviderExternal() -> ACCESS_CONTENT_PROVIDERS_EXTERNALLY (prot=signature)
                                                 measured: SecurityException from uid=10086
socket        -> a unix socket the app publishes  -> no privilege at all
```

**Which CLIs have a socket today.**

| CLI | socket | provider | consequence without Shizuku |
|---|---|---|---|
| `virtdisp` | yes | — | works |
| `clipboard` | yes | yes | works (now socket-first) |
| `webviews` | yes | yes | works (now socket-first) |
| `screenops` | yes (tree via virtdisp) | yes | `displays` works; tap/key/capture do not |
| `apkmodifier` | **no** | yes | **cannot run at all** |
| `dexify` | **no** | yes | **cannot run at all** |

**Three CLIs already carry their own socket client.** `clipboard`, `webviews` and `virtdisp` each embed a
`perl -MIO::Socket::UNIX` heredoc that differs only in the abstract name and the request shape. `perl` is used
because the rootfs ships no `python3` while `perl-base` is `Essential: yes` in Debian, and toybox's `nc` has no
`-U`. That is the same "one fact written three times" shape this project has already corrected four times.

**A single listener is possible because the request already names its target.** The provider path passes
`--extra app:s:<name>`; the socket path can carry the same field in the JSON line. So routing does not need a new
protocol, only a new address.

## Goals / Non-Goals

**Goals**

- `apkmodifier` and `dexify` work with no Shizuku.
- Adding a bridged CLI does not add a listening socket.
- One implementation of the socket client, in one language, in one file.
- `apkmodifier`'s help stops describing a fallback it does not have.

**Non-Goals**

- Replacing the provider route. It stays, because it is the one that works when the app's serve loop is not up.
- Making `screenops`'s tap/key/capture work unprivileged. That is not a transport question — `input` and
  `screencap` refuse at the permission level — and it is the subject of its own change.
- Changing the provider's own protocol or its `app` extra.

## Decisions

### D1 — One listener, routed by app name

A single abstract socket, `polyquine-bridge`, serves every bridged app. The request is one JSON line carrying
`{"app": "<name>", "method": "<name>", ...}`; the listener looks up the handler by `app` and dispatches.

*Alternative considered:* one socket per app, matching what exists today for `clipboard` / `webviews` /
`virtdisp`. Rejected because the count grows with the number of capabilities, and each new one needs a name, a
descriptor file, a serve loop and a place in `polyquine-clis`. Routing by a field the request already carries
costs one switch statement.

*Compatibility:* the three existing sockets keep working. They are not removed by this change — `virtdisp`'s is
load-bearing (a display outlives the call) and `clipboard`'s is what its CLI already speaks. The new listener is
additive; migrating the existing three onto it is a separate decision with no user-visible benefit yet.

### D2 — The serve loop lives in each app, the routing in one place

Each app that publishes a bridge starts a serve loop in its `index.js` and registers a handler. The **router
itself is Kotlin-side** (`SingletonRegistry` + one server), because:

- a socket server must survive the Rhino scope, exactly like `bridgeServer` in `Virtdisp.js`, which is why that
  one is already in `SingletonRegistry`;
- if each app started its own server, the "one listener" requirement would be violated by construction.

So: `BridgeRouter` (Kotlin) owns the socket. Apps register a JS handler with it at startup. A request carries
`app` + `method` + `arg`; the router calls the registered JS function and returns its JSON.

*Alternative considered:* a JS-only router in one app, with the others reached over their own sockets. Rejected —
that is two hops and reintroduces the per-app listeners.

### D3 — The client is one shell function, not three heredocs

`perl -MIO::Socket::UNIX` opens the socket; the wrapper is the same three lines in every CLI. It moves into a
sourced file the CLIs already have on `PATH` (`/root/polyapps/<app>/assets/`), with the abstract name and
per-call timeout as arguments.

*Note:* this is a shell function rather than a binary because the CLIs are `/system/bin/sh` scripts that must also
run on the host for debugging (see `CLI_FOR_AGENTS.md`, "why the wrappers exist"), and a compiled helper would
need one binary per ABI.

### D4 — Socket first, provider as fallback

The order flips for every CLI that has both. The socket needs no privilege; the provider does. On a device
without Shizuku the old order spent a failed call before every successful one, and any caller reading only the
first reply saw a failure.

The cost is that the app must be running — which is already true of the capability itself, since it lives in that
process. The provider stays as the fallback for the one case it wins: the app is up but its serve loop is not.

### D5 — Forcing a route stays

`CLIPBOARD_TRANSPORT`, `WEBVIEWS_TRANSPORT`, `SCREENOPS_TRANSPORT` already exist. `APKMODIFIER_TRANSPORT` and
`DEXIFY_TRANSPORT` join them, same values (`socket` / `content`). Without these, diagnosing "which route failed"
requires editing the script on the device.

## Risks / Trade-offs

**One listener is a shared failure point.** Today each socket fails independently; after this change a crash in
the router stops every bridged CLI at once. The provider fallback covers most of it, but the router is now code
that must not have a single-point bug. Mitigation: the router does nothing but parse a line, switch on `app`, and
call a function — every decision stays in the app's own handler.

**Keeping the app process alive is a real cost, and the current code argues against it.** `apkmodifier`'s header
says a resident socket "would add a process to keep alive for no benefit". That argument was correct when the
provider worked everywhere; it is not correct when half the installs have no Shizuku. The trade is recorded rather
than silently reversed.

**`perl` is a dependency, and it is a shell-level one.** The rootfs ships it because Debian marks `perl-base`
`Essential: yes`, and `CLI_FOR_AGENTS.md` already records the PATH trap (`sh -c` does not have `/usr/bin`). The
shared client must use the absolute path, not `perl`.
