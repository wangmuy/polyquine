# Proposal

## Why

**English.** The app hosts several coding agents already — dsh, opencode, pi — each as a Web UI served on
loopback from inside the proot sandbox and rendered by a WebView. Hermes Agent is the next one a user would
expect to find there, and unlike the others it has **no npm package**: it installs from a git checkout with
`uv`, and its Web UI is served by a long-lived *gateway* rather than by a command that prints a URL and
blocks.

**中文。** 本应用已经承载了 dsh、opencode、pi 等 coding agent，它们都在 proot 沙盒里把 Web UI 挂在
loopback 上，由 WebView 渲染。Hermes Agent 是用户会期待的下一个，而且它与前几者不同：**没有 npm 包**，
要从 git checkout 用 `uv` 安装；Web UI 由一个常驻的 *gateway* 提供，而不是由「打印 URL 然后阻塞」的命令
提供。

**English.** A spike has already established what it takes, and found three obstacles that are not
documentation problems but properties of this device. Each was measured, and each has a fix:

**中文。** 一次 spike 已经摸清了需要什么，并发现三个障碍——它们不是文档问题，而是本设备的固有属性。每个
都实测过，每个都有解法：

| Obstacle 障碍 | Measurement 实测 | Fix 解法 |
| --- | --- | --- |
| `--link2symlink` breaks uv | `error: Failed to hardlink file …` → `pm install failed` | do not pass it 不传该参数 |
| `HOME` is `/` | `HERMES_HOME` lands on `/.hermes` | set `HOME=/root` |
| Loopback peer check | gateway `os.getuid()=0`, WebView is app uid `10426` → always unequal | one-line patch 一行 patch |

**English.** The third is the interesting one. Hermes mints a one-use launch ticket, and the ticket is only
spendable by a connection whose owning uid matches the gateway's — a check that exists because the ticket
crosses a browser launcher's argv. On Android the WebView *can never* satisfy it. Hermes already has the
right code path for platforms where that check is impossible (macOS, the BSDs, WSL); it just does not
select it here.

**中文。** 第三条是关键。Hermes 会发一次性 launch ticket，而该 ticket 只能被「socket 属主 uid 与 gateway
相同」的连接消费——这个检查存在的原因是 ticket 要经过浏览器启动器的 argv。在 Android 上 WebView
**永远**满足不了它。Hermes 本来就为「无法做此检查的平台」（macOS、BSD、WSL）写了正确的代码路径，只是
在这里没被选中。

**English.** End-to-end verified before writing this proposal: staged install with the patch in the middle,
gateway up, ticket minted by `hermes webapp --no-open`, and a WebView loading the launch URL renders the
real workspace — `bodyLen=819`, `#root` populated, WebSocket `ESTABLISHED`. **No token injection is needed.**

**中文。** 写本提案前已端到端验证：分阶段安装并在中间插入 patch、gateway 起、用 `hermes webapp --no-open`
mint ticket、WebView 加载 launch URL —— 渲染出真实工作区：`bodyLen=819`、`#root` 有内容、WebSocket
`ESTABLISHED`。**无需注入 token。**

## What Changes

**English.**

- Add a **`hermes` app** (`rhinoapp-src/hermes/`), `render: "rhino"`, depending on `proot` and `webkit` — the
  same shape as `opencode`, so the WebView and sandbox plumbing is reused rather than rebuilt.
- Add an **installer** that runs `install.sh` **stage by stage**, inserting the one-line patch between
  `repository` and `venv`. `install.sh --stage` is an official interface (`--manifest` lists the stages), so
  no fork of the installer and no edited copy of it is needed.
- Add a **gateway supervisor**: `hermes gateway run` in the foreground as the sandbox's process, because
  proot has no systemd and `gateway install` is not available.
- Add the **launch flow**: mint a ticket with `hermes webapp --no-open`, hand it to the WebView as
  `/webapp/launch#ticket=…`, and let the page perform its own exchange and redirect.

**中文。**

- 新增 **`hermes` app**（`rhinoapp-src/hermes/`），`render: "rhino"`，依赖 `proot` 与 `webkit` —— 与
  `opencode` 同构，复用现有 WebView 与沙盒管线，不重造。
- 新增**安装器**，**逐阶段**运行 `install.sh`，在 `repository` 与 `venv` 之间插入那一行 patch。
  `install.sh --stage` 是官方接口（`--manifest` 列出阶段），所以既不用 fork 安装器，也不用改一份副本。
- 新增 **gateway 守护**：把 `hermes gateway run` 以前台方式作为沙盒的进程，因为 proot 没有 systemd、
  `gateway install` 不可用。
- 新增**启动流程**：用 `hermes webapp --no-open` mint ticket，以 `/webapp/launch#ticket=…` 交给 WebView，
  由页面自己完成兑换与跳转。

## Capabilities

**English.**

### New Capabilities

- `agent-webapp-hosting`: hosting a non-npm agent whose Web UI is served by a long-lived local gateway,
  including installing it from source in stages and signing a WebView into it without a desktop browser.

### Modified Capabilities

None. The sandbox (`proot`) and WebView (`webkit`) capabilities are used as they are.

**中文。**

### 新增能力

- `agent-webapp-hosting`：承载一个「没有 npm 包、Web UI 由常驻本地 gateway 提供」的 agent，包括分阶段
  从源码安装，以及在无桌面浏览器的前提下把 WebView 签入进去。

### 修改的既有能力

无。沙盒（`proot`）与 WebView（`webkit`）能力按原样使用。

## Impact

**English.**

- **New**: `rhinoapp-src/hermes/` (app, installer, launcher, helper), an entry in `polyquine-clis` is **not**
  needed — this app has no CLI, unlike `apkmodifier`/`dexify`.
- **Disk**: the checkout is 616 MB, `~/.hermes` and the uv-managed runtime add more; measured 1.5 GB total
  after `products`. This is the largest app in the project and worth stating before someone installs it on a
  full device.
- **Patch durability**: `hermes update` runs `git pull` and may conflict with or drop the patch; the
  installer must therefore be **idempotent** and re-check on every launch.
- **Not a dependency of anything**: an API key is the user's own business — the UI is usable and
  authenticates, but a conversation needs `hermes auth`/`hermes setup`, exactly as with the other agents.

**中文。**

- **新增**：`rhinoapp-src/hermes/`（app、安装器、启动器、helper）。**不需要** `polyquine-clis` 条目 ——
  本 app 没有 CLI，与 `apkmodifier`/`dexify` 不同。
- **磁盘**：checkout 616 MB，加 `~/.hermes` 与 uv 管理的运行时；`products` 之后实测总计 1.5 GB。这是本项目
  最大的 app，值得在用户空间不足时先说清楚。
- **patch 持久性**：`hermes update` 会 `git pull`，可能冲突或丢掉 patch；因此安装器必须**幂等**，并在每次
  启动时复查。
- **不是任何东西的依赖**：API key 是用户自己的事 —— UI 可用且能通过认证，但对话需要 `hermes auth` /
  `hermes setup`，与其他 agent 一致。
