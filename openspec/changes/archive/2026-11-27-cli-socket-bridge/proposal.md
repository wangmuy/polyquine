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

**改动内容**

- **一个 JS 里的共享传输层**，让每个 CLI 不再各自重写 socket 客户端。今天 `clipboard`、`webviews` 和
  `virtdisp` 各自带着一段 `perl -MIO::Socket::UNIX` heredoc，只在抽象名和请求形状上不同。这正是本项目已经
  修正过四次的「同一事实散落多处」形状。
- **`apkmodifier` 和 `dexify` 获得 socket 桥接**，由它们的 app 侧提供（`index.js` 里的 serve loop），
  于是两者在无 Shizuku 时也能用。
- **一个监听，不是每个 app 一个。** 与其再加两个抽象 socket，桥接被复用到**单一**监听上，按 app 名路由——
  请求里本来就带着它（`--extra app:s:<name>`），所以协议不必改形状，只改地址。
- **传输顺序变成 socket 优先**，在所有两条都有的 CLI 里，因为 socket 是无需特权的那条。`content` 留作
  回退，用于 socket 服务不了的情况（app 的 serve loop 没起来）。
- **`apkmodifier` 的头部注释被修正**，而 `dexify` 的——它是准确的——保留着，作为「在这个 change 让那个
  设计变错之前，它本来是有意为之」的记录。

## Capabilities

### New Capabilities

- `cli-transport`: how a CLI running inside the sandbox reaches a capability that lives in the app process — the
  two transports, which one is tried first, and the contract a bridge must satisfy so that adding a capability
  does not mean adding a listener.

**新增能力**

- `cli-transport`：沙箱内运行的 CLI 如何触达活在 app 进程里的能力——两条传输、先试哪条、以及桥接必须满足
  的契约，使得「新增一个能力」不必「新增一个监听」。

### Modified Capabilities

None. `openspec/specs/` is still empty, so this introduces a capability rather than changing one.

无。`openspec/specs/` 仍为空，所以这是引入能力，而不是修改已有需求。

## Impact

**Code**

**代码**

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

**行为**

- `apkmodifier` 和 `dexify` 在无 Shizuku 的设备上可用，只要它们的 app 被打开过一次。
- 新增一个 CLI 时监听数量不增长。一个监听，按 app 名路由。

**Risk**

- A single listener is a single point of failure: if its serving process dies, every bridged CLI stops at once,
  where today each socket fails independently. Mitigated by the `content` fallback, which is what already covers
  the "app not running" case.
- The serve loop keeps the app process alive for the life of the bridge, which is a battery cost that
  `apkmodifier`'s current comment explicitly cites as the reason not to have one. The trade is accepted because
  the alternative is "does not run at all without Shizuku".

**风险**

- 单一监听是单点故障：它的服务进程一死，所有桥接 CLI 同时停摆，而今天每个 socket 是独立失败的。由 `content`
  回退缓解——它本来就覆盖了「app 没在运行」这种情况。
- serve loop 让 app 进程在整个桥接期间常驻，这是电量成本，而 `apkmodifier` 现有注释正是把它列为「不该有
  serve loop」的理由。这个取舍被接受，因为替代方案是「在无 Shizuku 时完全不能跑」。

**Verification**

- On the unprivileged device: `apkmodifier info`, `dexify list`, `clipboard status` all answer with no `rish`.
- One `grep polyquine- /proc/net/unix` shows a single routing socket rather than one per app.
- Regression: the Shizuku path still works, and `SCREENOPS_TRANSPORT` / `CLIPBOARD_TRANSPORT` /
  `WEBVIEWS_TRANSPORT` still force either route.

**验证**

- 在无特权设备上：`apkmodifier info`、`dexify list`、`clipboard status` 在无 `rish` 时全部有答。
- 一次 `grep polyquine- /proc/net/unix` 只显示一个路由 socket，而不是每个 app 一个。
- 回归：Shizuku 路径仍然工作，且 `SCREENOPS_TRANSPORT` / `CLIPBOARD_TRANSPORT` / `WEBVIEWS_TRANSPORT`
  仍然能强制任一条通道。
