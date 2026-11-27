# Design

## Context

Everything below was measured on an unprivileged OPPO (Android 17, no root), with the CLIs installed into the
sandbox and `rish` unavailable because Shizuku was not authorized.

以下全部在无 root 的 OPPO（Android 17）上实测，CLI 已装进沙箱，`rish` 因 Shizuku 未授权而不可用。

**The two transports, and what each actually needs.**

**两条通道，以及各自真正需要什么。**

```
content call  -> getContentProviderExternal() -> ACCESS_CONTENT_PROVIDERS_EXTERNALLY (prot=signature)
                                                 measured: SecurityException from uid=10086
socket        -> a unix socket the app publishes  -> no privilege at all
```

**Which CLIs have a socket today.**

**今天哪些 CLI 有 socket。**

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

**三个 CLI 各自带着自己的 socket 客户端。** `clipboard`、`webviews` 和 `virtdisp` 各自内嵌一段
`perl -MIO::Socket::UNIX` heredoc，彼此只在抽象名和请求形状上不同。之所以用 `perl`，是因为 rootfs 不带
`python3`，而 `perl-base` 在 Debian 里是 `Essential: yes`，且 toybox 的 `nc` 没有 `-U`。这正是本项目已经
修正过四次的「同一事实写三遍」形状。

**A single listener is possible because the request already names its target.** The provider path passes
`--extra app:s:<name>`; the socket path can carry the same field in the JSON line. So routing does not need a new
protocol, only a new address.

**单一监听之所以可行，是因为请求里已经带了目标名。** provider 路径传的是 `--extra app:s:<name>`；socket 路径
可以在 JSON 行里带同一个字段。所以路由不需要新协议，只需要新地址。

## Goals / Non-Goals

**Goals**

- `apkmodifier` and `dexify` work with no Shizuku.
- Adding a bridged CLI does not add a listening socket.
- One implementation of the socket client, in one language, in one file.
- `apkmodifier`'s help stops describing a fallback it does not have.

**目标**

- `apkmodifier` 和 `dexify` 在没有 Shizuku 时也能用。
- 新增一个桥接 CLI 不新增一个监听 socket。
- socket 客户端只有一份实现、一种语言、一个文件。
- `apkmodifier` 的帮助不再描述一个它并没有的回退。

**Non-Goals**

- Replacing the provider route. It stays, because it is the one that works when the app's serve loop is not up.
- Making `screenops`'s tap/key/capture work unprivileged. That is not a transport question — `input` and
  `screencap` refuse at the permission level — and it is the subject of its own change.
- Changing the provider's own protocol or its `app` extra.

**非目标**

- 取代 provider 通道。它保留，因为它是在 app 的 serve loop 没起来时仍能工作的那条。
- 让 `screenops` 的 tap/key/capture 在无特权下工作。这不是传输问题——`input` 和 `screencap` 在权限层面
  就拒绝——它是另一个 change 的主题。
- 改动 provider 自己的协议或它的 `app` extra。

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

*说明：* 它是 shell 函数而不是二进制，因为 CLI 是 `/system/bin/sh` 脚本，而且必须也能在宿主上跑以便调试
（见 `CLI_FOR_AGENTS.md` 的「包装器为什么存在」），一个编译好的辅助程序需要每个 ABI 一个二进制。

### D4 — Socket first, provider as fallback

The order flips for every CLI that has both. The socket needs no privilege; the provider does. On a device
without Shizuku the old order spent a failed call before every successful one, and any caller reading only the
first reply saw a failure.

对每个两条都有的 CLI，顺序反过来了。socket 不需要特权，provider 需要。在没有 Shizuku 的设备上，旧顺序在每次
成功调用之前都要先花一次失败的调用，而任何只读第一个回复的调用方看到的就是失败。

The cost is that the app must be running — which is already true of the capability itself, since it lives in that
process. The provider stays as the fallback for the one case it wins: the app is up but its serve loop is not.

代价是 app 必须在运行——而这对能力本身早已成立，因为它就活在那个进程里。provider 留作回退，用于它真正能赢的
那种情况：app 起来了，但它的 serve loop 没起来。

### D5 — Forcing a route stays

`CLIPBOARD_TRANSPORT`, `WEBVIEWS_TRANSPORT`, `SCREENOPS_TRANSPORT` already exist. `APKMODIFIER_TRANSPORT` and
`DEXIFY_TRANSPORT` join them, same values (`socket` / `content`). Without these, diagnosing "which route failed"
requires editing the script on the device.

`CLIPBOARD_TRANSPORT`、`WEBVIEWS_TRANSPORT`、`SCREENOPS_TRANSPORT` 已经存在。`APKMODIFIER_TRANSPORT` 和
`DEXIFY_TRANSPORT` 加入它们，取值相同（`socket` / `content`）。没有这些变量，要诊断「哪条通道失败了」就得
在设备上改脚本。

## Risks / Trade-offs

**One listener is a shared failure point.** Today each socket fails independently; after this change a crash in
the router stops every bridged CLI at once. The provider fallback covers most of it, but the router is now code
that must not have a single-point bug. Mitigation: the router does nothing but parse a line, switch on `app`, and
call a function — every decision stays in the app's own handler.

**单一监听是一个共享的失败点。** 今天每个 socket 独立失败；改动之后，路由器里的一次崩溃会同时停掉所有桥接
CLI。provider 回退覆盖了大部分，但路由器现在是「不能有单点 bug」的代码。缓解方式：路由器只做解析一行、
按 `app` 分发、调用一个函数这三件事——所有决策都留在各 app 自己的 handler 里。

**Keeping the app process alive is a real cost, and the current code argues against it.** `apkmodifier`'s header
says a resident socket "would add a process to keep alive for no benefit". That argument was correct when the
provider worked everywhere; it is not correct when half the installs have no Shizuku. The trade is recorded rather
than silently reversed.

**让 app 进程常驻是真实成本，而现有代码正是反对它的。** `apkmodifier` 的头部写着常驻 socket「会多一个进程要
保活，却没有任何收益」。那个论证在 provider 到处都能用时是对的；但当一半的安装没有 Shizuku 时它就是错的。
这个取舍被记录下来，而不是悄悄反转。

**`perl` is a dependency, and it is a shell-level one.** The rootfs ships it because Debian marks `perl-base`
`Essential: yes`, and `CLI_FOR_AGENTS.md` already records the PATH trap (`sh -c` does not have `/usr/bin`). The
shared client must use the absolute path, not `perl`.

**`perl` 是一个依赖，而且是 shell 层面的。** rootfs 带它是因为 Debian 把 `perl-base` 标为 `Essential: yes`，
而 `CLI_FOR_AGENTS.md` 已经记录了 PATH 陷阱（`sh -c` 的 PATH 里没有 `/usr/bin`）。共享客户端必须用绝对
路径，不能用裸 `perl`。
