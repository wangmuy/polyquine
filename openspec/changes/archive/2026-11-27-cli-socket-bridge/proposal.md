# Proposal — CLI socket bridge

## Why

Six of this project's CLIs exist to be called **from inside the sandbox**, by an agent that has a shell and nothing
else. Every one of them has to reach a capability that lives in the app process, and there are two ways to do it.
One of them works without any privilege. Half the CLIs cannot use it.

Measured on an unprivileged OPPO (Android 17), with the CLIs installed and the sandbox running:

```
clipboard status   -> {"ok":true,"service":true,"writable":true,"verified":true}     socket
clipboard put      -> {"ok":true,"wrote":true,"confirmed":true}                      socket

apkmodifier info   -> content call failed (exit 1):
                      CANNOT LINK EXECUTABLE "app_process": ...
dexify list        -> {"ok":false,"reason":"usage", ...}                             content only
content call       -> SecurityException: ... from uid=10086 requires
                      ACCESS_CONTENT_PROVIDERS_EXTERNALLY
```

`content call` needs `ACCESS_CONTENT_PROVIDERS_EXTERNALLY`, which is `prot=signature`; the app's own uid can never
hold it, so the provider route only works when `rish` is authorized. A unix socket needs **no privilege at all**.
`clipboard`, `webviews`, `screenops` and `virtdisp` publish one. **`apkmodifier` and `dexify` do not** — so on a
device without Shizuku they cannot be used at all, which contradicts why they are CLIs in the first place.

`apkmodifier`'s own header is actively misleading about this: it says "Without `rish` the socket below is the route
that works", and there is no socket below. The file mentions one only in comments.

上表实测于无 root 的 OPPO / Android 17。六成 CLI 的设计目的是给沙箱内的 agent 调用，但其中两个在无 Shizuku
的设备上**完全不可用**——而这正是它们被做成 CLI 的原因。`apkmodifier` 的注释还写着「没有 rish 时走下面的
socket」，而下面没有 socket。

## What Changes

- **A shared transport layer in JS, so each CLI stops re-implementing the socket client.** Today `clipboard`,
  `webviews` and `virtdisp` each carry their own `perl -MIO::Socket::UNIX` heredoc, differing only in the abstract
  name and the request shape. That is the same "one fact in several places" shape this project has already fixed
  four times.
- **`apkmodifier` and `dexify` gain a socket bridge**, provided by their app side (a serve loop in `index.js`), so
  both work with no Shizuku.
- **One listener, not one per app.** Rather than adding two more abstract sockets, the bridges are multiplexed onto
  a **single** listener that routes by app name — the request already carries it (`--extra app:s:<name>`), so the
  protocol does not have to change shape, only its address.
- **Transport order becomes socket-first** in every CLI that has both, because the socket is the one that works
  unprivileged. `content` stays as the fallback for the case the socket cannot serve (the app's serve loop is not
  up).
- **`apkmodifier`'s header comment is corrected**, and `dexify`'s — which is accurate — stays as the reason the
  design was deliberate before this change made it wrong.

## Capabilities

### New Capabilities

- `cli-transport`: how a CLI running inside the sandbox reaches a capability that lives in the app process — the
  two transports, which one is tried first, and the contract a bridge must satisfy so that adding a capability
  does not mean adding a listener.

### Modified Capabilities

None. `openspec/specs/` is still empty, so this introduces a capability rather than changing one.

无。`openspec/specs/` 仍为空，所以这是引入能力，而不是修改已有需求。

## Impact

**Code**

| File | Change |
|---|---|
| `rhinoapp-src/lib/cli-bridge.js` (new) | one socket client, shared by every CLI: request, reply, timeout, and the "bridge not running" message |
| `rhinoapp-src/apkmodifier/assets/apkmodifier` | socket transport added; `app_call` gains the same two-route shape the others have |
| `rhinoapp-src/apkmodifier/index.js` | serve loop for the bridge, routing to the same handlers the provider uses |
| `rhinoapp-src/dexify/assets/dexify` | same |
| `rhinoapp-src/dexify/index.js` | same |
| `rhinoapp-src/clipboard/assets/clipboard` | reuse the shared client instead of its own heredoc |
| `rhinoapp-src/webviews/assets/webviews` | same |
| `rhinoapp-src/screenops/assets/screenops` | same for its `ask_virtdisp` / provider paths |

**Behaviour**

- `apkmodifier` and `dexify` work on a device with no Shizuku, as long as their app has been opened once.
- The number of listeners does not grow when a CLI is added. One listener, routed by app name.

**Risk**

- A single listener is a single point of failure: if its serving process dies, every bridged CLI stops at once,
  where today each socket fails independently. Mitigated by the `content` fallback, which is what already covers
  the "app not running" case.
- The serve loop keeps the app process alive for the life of the bridge, which is a battery cost that
  `apkmodifier`'s current comment explicitly cites as the reason not to have one. The trade is accepted because
  the alternative is "does not run at all without Shizuku".

**Verification**

- On the unprivileged device: `apkmodifier info`, `dexify list`, `clipboard status` all answer with no `rish`.
- One `grep polyquine- /proc/net/unix` shows a single routing socket rather than one per app.
- Regression: the Shizuku path still works, and `SCREENOPS_TRANSPORT` / `CLIPBOARD_TRANSPORT` /
  `WEBVIEWS_TRANSPORT` still force either route.
