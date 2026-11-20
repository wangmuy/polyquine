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
- Add a **per-WebView TCP CDP port**: `webviews cdp --name <n> [--port <p>]` starts (or reuses) a
  background perl daemon in the sandbox that forwards `127.0.0.1:<port>` to that WebView's CDP target.
  The port may be given explicitly or allocated automatically. The daemon double-forks, holds a
  `flock`, health-checks the app process, re-resolves the target when the app restarts, and exits
  after an idle timeout.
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
- 新增**每 WebView 一个 TCP CDP 端口**：`webviews cdp --name <n> [--port <p>]` 启动（或复用）沙盒内
  一个后台 perl daemon，把 `127.0.0.1:<port>` 转发到该 WebView 的 CDP target。端口可显式指定，也可
  自动分配。daemon 双 fork、持 `flock`、对 app 进程做健康检查、app 重启后重新解析 target、空闲超时退出。
- **同一 app 进程内所有 WebView 共享 session 状态。** 这是记录在案的后果，不是疏忽：
  `WebView.setDataDirectorySuffix` 是进程级的，且在初始化之后无法调用（实测
  `Can't set data directory suffix: WebView already initialized`），`CookieManager` 是进程单例。
  每 WebView 独立隔离需要每 WebView 一个进程，本 change 明确不做。

## Capabilities

### New Capabilities

- **`webview-session`**: 拥有 WebView 的生命周期与身份 —— 具名创建、列出、销毁，以及每个 WebView
  在 CDP 侧的身份（target id）与它所在的 app 进程（socket 名）。This is where "destroy leaves
  nothing behind" and "session cache is shared" live as requirements.

- **`webview-cdp-endpoint`**: 拥有把某个 WebView 暴露成 `localhost:<port>` CDP 端点的那部分行为 ——
  端口指定与自动分配、常驻代理的启动/复用/退出、app 重启后的重新接入，以及代理必须遵守的协议约束
  （HTTP/1.1、不得发送 `Connection: close`）。

### Modified Capabilities

无。项目此前没有任何 spec。

## Impact

**English.**

- **New code**: `rhinoapp-src/webviews/` (app: `index.js`, `lib/Webviews.js`, `polyapp.json`) and
  `rhinoapp-src/webviews/assets/webviews` (the CLI plus its perl daemon).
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
