# Proposal

## Why

**English.** An agent running in the polyquine sandbox can drive Android through shell commands and
ADB-free tooling, but it cannot see or operate a **web page**. Anything that is only reachable through
a browser — a web UI, a JS-heavy console, a site behind a login — is opaque to it. The pieces to change
that already exist and were measured on device: a Rhino script can create a WebView, enable WebView
content debugging, and each WebView then appears as an independent CDP target that a process **inside
the proot sandbox** can drive with a hand-rolled perl WebSocket client (§ verified facts below). What
does not exist is anything that manages those WebViews or exposes them in a form an agent tool expects:
a plain `localhost:<port>` CDP endpoint.

**中文.** 跑在 polyquine 沙盒里的 agent 能用 shell 操作 Android，却**看不见也操作不了网页**。凡是只能
通过浏览器到达的东西——网页 UI、JS 控制台、需要登录的站点——对它都是不透明的。改变这一点所需的零件
已经存在，并已在真机实测：Rhino 脚本能创建 WebView、开启 WebView content debugging，每个 WebView
随之成为一个独立的 CDP target，而**proot 沙盒内的进程**用手写的 perl WebSocket 客户端就能驱动它
（见下方已证事实）。缺的是管理这些 WebView、并把它们以 agent 工具所期望的形式——一个普通的
`localhost:<port>` CDP 端点——暴露出来的东西。

## What Changes

**English.**

- Add a **`webviews` rhino app** that owns a table of named headless WebViews. Each is a `1x1`
  fully-transparent `TYPE_APPLICATION_OVERLAY` window, so it is invisible to the user and independent
  of which app is on screen. `create` / `list` / `destroy` are exposed over the existing scripted
  provider (`content call`).
- Add a **`webviews` CLI** (perl, inside the proot sandbox) that talks to that app and, separately,
  speaks CDP to the WebViews directly.
- `destroy` does `removeView` **and** drops the JS reference, so a destroyed WebView leaves neither a
  window nor a target behind.
- Add a **per-WebView TCP CDP port**: `webviews cdp --name <n> [--port <p>]` starts a perl forwarder in the
  sandbox that serves `127.0.0.1:<port>` and forwards it to that WebView's CDP target. The port may be given
  explicitly or allocated automatically. The forwarder is a **foreground** process: it holds a `flock` so a
  second forwarder for the same name is **refused, not reused**, reports the port before it starts serving,
  re-resolves the target on every request — which is what recovers from an app restart — and exits after an
  idle timeout or on `SIGTERM`. It does **not** double-fork: that was tried and is refused by measurement
  (design D11), so the CLI itself backgrounds it with `"$_pl" "$_daemon" $_args &` and reads the port back
  from a state file.

  **Two words above were wrong when first written and are corrected here.** "starts (or reuses)" — the CLI
  fails with `another forwarder already holds '<name>'` rather than reusing one; the `flock` makes a second
  instance impossible by design. "health-checks the app process" — the daemon never probes the app pid; it
  uses it only to name the devtools socket (`webview_devtools_remote_<pid>`) and writes it to the state file.
  Recovery after an app restart comes from re-resolving the target per request, which is the stronger
  property anyway.
- **Session state is shared by all WebViews in the app process.** This is a documented consequence, not
  an oversight: `WebView.setDataDirectorySuffix` is process-wide and cannot be called after
  initialisation (measured: `Can't set data directory suffix: WebView already initialized`), and
  `CookieManager` is a process singleton. Per-WebView isolation would need one process per WebView,
  which is explicitly out of scope for this change.

**中文.**

- 新增 **`webviews` rhino app**，持有一张具名无头 WebView 表。每个都是一个 `1x1`、完全透明的
  `TYPE_APPLICATION_OVERLAY` 窗口，用户看不见，也不依赖当前哪个 app 在前台。`create` / `list` /
  `destroy` 通过现有的 scripted provider（`content call`）暴露。
- 新增 **`webviews` CLI**（perl，跑在 proot 沙盒内），一部分请求那个 app，另一部分直接对 WebView 说 CDP。
- `destroy` 会 `removeView` **并**丢弃 JS 引用，所以销毁后的 WebView 既不留下窗口，也不留下 target。
- 新增**每 WebView 一个 TCP CDP 端口**：`webviews cdp --name <n> [--port <p>]` 启动沙盒内一个 perl
  转发器，服务 `127.0.0.1:<port>` 并把该端口转发到对应 WebView 的 CDP target。端口可显式指定，也可自动
  分配。转发器是**前台**进程：持 `flock`，因此同一名字的第二个转发器会被**拒绝而不是复用**；在开始服务
  之前先报出端口；每次请求都重新解析 target——这正是从 app 重启中恢复的方式；空闲超时或收到 `SIGTERM`
  时退出。它**不做**双 fork：双 fork 试过，实测被否决（见 design D11），所以由 CLI 自己用
  `"$_pl" "$_daemon" $_args &` 把它放到后台，再从状态文件把端口读回来。

  **上面有两处措辞在最初写下时是错的，这里更正。**「启动（或复用）」——CLI 实际上是
  `another forwarder already holds '<name>'` 失败退出，而不是复用；`flock` 让第二个实例在设计上就不
  可能存在。「对 app 进程做健康检查」——转发器从不探测 app 的 pid；它只用 pid 来拼 devtools socket 名
  （`webview_devtools_remote_<pid>`）并写进状态文件。app 重启后的恢复来自每次请求重新解析 target，那本来
  也是更强的性质。
- **同一 app 进程内所有 WebView 共享 session 状态。** 这是记录在案的后果，不是疏忽：
  `WebView.setDataDirectorySuffix` 是进程级的，且在初始化之后无法调用（实测
  `Can't set data directory suffix: WebView already initialized`），`CookieManager` 是进程单例。
  每 WebView 独立隔离需要每 WebView 一个进程，本 change 明确不做。

## Capabilities

### New Capabilities

**English.**

- **`webview-session`**: owns the lifecycle and identity of the WebViews — named creation, listing and
  destruction, plus each WebView's CDP-side identity (its target id) and the app process it lives in
  (the source of the socket name). This is where "destroy leaves nothing behind" and "session cache is
  shared" live as requirements.

- **`webview-cdp-endpoint`**: owns the part of the behaviour that turns one WebView into a
  `localhost:<port>` CDP endpoint — port specification and automatic allocation, starting the resident
  proxy and refusing a duplicate one, exiting it, re-attaching after an app restart, and the protocol
  constraint the proxy must honour (**HTTP/1.1**; sending `Connection: close` is *not* a constraint — the
  endpoint answers it, as Context 3 in the design measures, and only HTTP/1.0 is refused).

**中文.**

- **`webview-session`**：拥有 WebView 的生命周期与身份 —— 具名创建、列出、销毁，以及每个 WebView
  在 CDP 侧的身份（它的 target id）和它所在的 app 进程（socket 名的来源）。「destroy 不留下任何东西」
  与「session 缓存共享」这两条要求就落在这一能力里。

- **`webview-cdp-endpoint`**：拥有把某个 WebView 暴露成 `localhost:<port>` CDP 端点的那部分行为 ——
  端口指定与自动分配、常驻代理的启动与被拒/退出、app 重启后的重新接入，以及代理必须遵守的协议约束
  （**必须发 HTTP/1.1**；`Connection: close` 不是约束——实测带它也应答，被拒绝的只有 HTTP/1.0）。

### Modified Capabilities

**English.** None. The project had no specs before this change.

**中文.** 无。项目此前没有任何 spec。

## Impact

**English.**

- **New code**: `rhinoapp-src/webviews/` (app: `index.js`, `lib/Webviews.js`, `polyapp.json`) and
  `rhinoapp-src/webviews/assets/webviews` (the CLI plus the perl forwarder it starts).
- **Uses, does not change**: the scripted provider transport (`content call`), `SYSTEM_ALERT_WINDOW`
  (already granted and used by `virtdisp`), the proot sandbox runtime, and the existing
  `WebViewHelper` conventions.
- **No Kotlin changes.** Everything runs in the Rhino app plus perl in the sandbox, matching the
  project rule that `src/main` carries no app-specific knowledge.
- **New dependency at runtime**: none beyond what the rootfs already ships (perl 5.036 with
  `IO::Socket::UNIX` / `IO::Socket::INET` / `IO::Select` / `Fcntl` / `POSIX` / `flock`). `JSON::PP`,
  `MIME::Base64`, `Time::HiRes` and `Digest::SHA` are **absent** and must be avoided or hand-rolled.
- **User-visible**: nothing. The WebViews are `1x1` and fully transparent.
- **Known limitation to document**: WebViews in one process share cookies and `localStorage`. Two
  WebViews logged into the same site will interfere with each other.

**中文.**

- **新增代码**：`rhinoapp-src/webviews/`（app：`index.js`、`lib/Webviews.js`、`polyapp.json`），以及
  `rhinoapp-src/webviews/assets/webviews`（CLI 与它启动的 perl 转发器）。
- **使用但不修改**：scripted provider 通道（`content call`）、`SYSTEM_ALERT_WINDOW`（已授权，`virtdisp`
  在用）、proot 沙盒运行时，以及既有的 `WebViewHelper` 约定。
- **不改 Kotlin。** 全部跑在 Rhino app 加沙盒内 perl 里，符合「`src/main` 不携带任何 app 专属知识」的
  项目规则。
- **运行时新增依赖**：rootfs 已带的之外没有新增（perl 5.036，含 `IO::Socket::UNIX` /
  `IO::Socket::INET` / `IO::Select` / `Fcntl` / `POSIX` / `flock`）。`JSON::PP`、`MIME::Base64`、
  `Time::HiRes` 和 `Digest::SHA` **不存在**，必须避免或手写。
- **用户可见变化**：无。WebView 是 `1x1` 且完全透明。
- **需要记录在案的已知限制**：同一进程内的 WebView 共享 cookie 与 `localStorage`。两个 WebView 登录同
  一个站点会互相干扰。
