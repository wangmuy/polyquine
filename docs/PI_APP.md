# pi 应用 / The pi app

`rhinoapp-src/pi/` — 装一次 [pi](https://github.com/earendil-works/pi)，然后把它交给 `tui` app 跑。

`rhinoapp-src/pi/` — installs [pi](https://github.com/earendil-works/pi) once, then hands it to the `tui` app.

**pi 是 TUI，所以这个 app 不渲染它。** 它只做两件事：装一次（带进度界面），以及在 `pi` 命令上打开 TUI。

**pi is a TUI, so this app does not render it.** It does two things: install once (with a progress view), and open
the TUI on the `pi` command.

---

## 为什么分成两个 app / Why two apps

一个 TUI 必须由**真终端模拟器**渲染 —— 一次全屏重绘是 46 字节、**0 个换行**，位置**就是**那条转义序列，
解释它就是在写终端模拟器（详见 [TUI_SESSION.md](TUI_SESSION.md)）。在 pi 里再写一个终端只会得到**第二个更差的终端**。

A TUI has to be rendered by a real terminal emulator — a full-screen repaint is 46 bytes with **zero newlines**;
the positioning *is* the escape sequence, so interpreting it means writing a terminal emulator (see
[TUI_SESSION.md](TUI_SESSION.md)). A second terminal inside `pi` would just be a worse one.

所以分工是：

- **`pi`** —— 安装器 + 启动器。没有 PTY，没有 xterm。
- **`tui`** —— 拥有真 PTY + xterm.js，也拥有会话的生命周期。

`pi/index.js` 装完之后 `startActivity` 把 tui 推上栈，然后 **`finish()` 自己**（`startActivity` 是 *push*，
不退掉 pi 的话返回栈就多一层）。

So the split is: `pi` installs and launches; `tui` owns the PTY, xterm.js and the session lifetime. After
installing, `index.js` pushes the TUI and then **finishes itself** — `startActivity` *pushes*, so leaving `pi`
alive would add an extra layer to the back stack.

---

## `polyapp.json` / The manifest

```json
{
  "schemaVersion": 1,
  "app": { "name": "pi", "version": "1.0.0" },
  "render": "rhino",
  "dependencies": ["proot"],
  "inject": ["ProotRuntime", "NodeBootstrap"],
  "provides": ["PiInstaller"],
  "java": { "libraries": [], "externalDex": [] }
}
```

**`dependencies: ["proot"]`，故意不依赖 `dsh`。** pi 与 DeepSeek Harness 毫无关系；让一个依赖另一个，会把两个
无关工具通过**一份共享的 Node 安装**耦合在一起。Node 运行时来自 proot app 的 `NodeBootstrap`，两边各自用已有的
`proot` 依赖就够了。

**`dependencies: ["proot"]`, deliberately not `dsh`.** pi has nothing to do with DeepSeek Harness, and making one
depend on the other would couple two unrelated tools through a **shared Node install**. The Node runtime comes from
the proot app's `NodeBootstrap`; each side uses its existing `proot` dependency.

---

## 安装 / Installation

```javascript
// lib/PiInstaller.js
var PACKAGE = "@earendil-works/pi-coding-agent";
code = ProotRuntime.runOnce(appContext, "pi-install", script, onLine);
```

### 为什么用 `runOnce` 而不是 `start` / Why `runOnce`, not `start`

`ProotRuntime.start()` 是**按 slot 的单例**：DSH 的 web server 在跑时，第二次 `start()` 只打一行
`sandbox already running; start() ignored` 就返回，**什么都没做**。

`ProotRuntime.start()` is a **per-slot singleton**: while the DSH web server is running, a second `start()` logs
`sandbox already running; start() ignored` and returns having done nothing.

装 pi 必须：**无论有没有 server 在跑都能装**、**绝不被静默跳过**、**不打扰正在跑的那个**。所以用
`ProotRuntime.runOnce()` —— 它起一个私有的、短命的 proot 进程。

Installing pi must work **whether or not a server is up**, must **never be silently skipped**, and must **not
disturb a running one**. Hence `ProotRuntime.runOnce()`, which spawns a private, short-lived proot process.

> 长驻服务该用哪个，见 [POLYAPPS_FOR_AGENTS.md](POLYAPPS_FOR_AGENTS.md) 第十节。

### 标记只在验证之后才写 / The marker is written only after verifying

```
/root/.pi_installed        <- 内容是安装的 package spec
```

**它只在确认 `node/bin/pi` 存在之后才写**，所以一次中断的安装会**重试**，而不是在坏树上留个标记让之后永远不修。

**It is written only after confirming `node/bin/pi` exists**, so an interrupted install retries rather than leaving
a marker over a broken tree that never gets repaired.

**记录 spec 而不是时间戳**，所以改 `PACKAGE` 会**重新安装**，而不是静默留着旧版本。

**It records the spec, not a timestamp**, so changing `PACKAGE` re-installs instead of silently keeping the old
version.

### 安装必须能自愈：`rm -f /root/node/bin/pi` 是必需的 / The install must self-heal

`npm install -g` 把 `pi` 建为**属于 root 的软链**（沙箱内是 fake root）。若安装中途断网或被杀，**软链还在而包目录没了**，
npm 会拒绝覆盖：

`npm install -g` creates `pi` as a **root-owned symlink** (fake root inside the sandbox). If the install is
interrupted — network loss, killed — **the symlink remains while the package directory is gone**, and npm refuses
to overwrite:

```
npm error code EEXIST: file already exists
npm error path /root/node/bin/pi
```

更麻烦的是**宿主删不掉它**：app uid 执行 `unlink` 会 `Permission denied`（文件属于 root）。**只有 proot 内部
（fake root）能删**，所以自愈命令必须写在安装脚本里 —— 否则一次断网就让用户**永久卡住**。

Worse, the **host cannot delete it**: `unlink` from the app uid gives `Permission denied` (the file belongs to
root). **Only inside proot (fake root) can it be removed**, so the self-heal has to live in the install script —
otherwise one dropped connection leaves the user **permanently stuck**.

### Node 版本要求 / The Node requirement

pi 要求 **Node >= 22.19**。沙箱里的 `NodeBootstrap` 提供 **v24.22.3**（v24 LTS Krypton），所以运行时要求本来
就满足 —— 这个 app 只管包本身。

> **注**：`lib/PiInstaller.js` 的注释里仍写着 `v22.23.2`，那是 `NodeBootstrap` 升级到 v24 之前的版本。
> 实际版本的事实源是 `proot/lib/NodeBootstrap.js` 的 `NODE_VERSION`。

pi requires **Node >= 22.19**. The sandbox's `NodeBootstrap` supplies **v24.22.3** (v24 LTS Krypton), so the
runtime requirement is already met and this app only deals with the package.

> **Note**: the comment in `lib/PiInstaller.js` still says `v22.23.2`, which predates the `NodeBootstrap` upgrade
> to v24. The single source of truth for the version is `NODE_VERSION` in `proot/lib/NodeBootstrap.js`.

---

## loading 界面为什么是原生控件 / Why the loading view is native controls

装 Node 和装 pi 都是**分钟级**网络操作。界面显示标题、进度条和**实时滚动的 npm 输出**。

Installing Node and installing pi are both **multi-minute** network operations. The view shows a title, a progress
bar, and **live-scrolling npm output**.

- **npm 的输出速度会把布局卡住**，所以按帧合并刷新（`mUpdateScheduled` 一个标记 + `post` 一次）。

  **npm's output rate would stall the layout**, so updates are coalesced per frame (one `mUpdateScheduled` flag
  plus a single `post`).

- **所有网络工作都在后台线程**（`NetworkOnMainThreadException`），只有视图更新和最后的 `startActivity` 用
  `runOnUiThread`。

  **All network work is on a background thread** (`NetworkOnMainThreadException`); only view updates and the final
  `startActivity` use `runOnUiThread`.

---

## 坑：cached-app freezer 会把长安装冻在半路 / Pitfall: the cached-app freezer

`am instrument` 把进程切到后台后，进程会变成 `do_freezer_trap`（vivo），分钟级的下载/解压**在半路被冻结** ——
实测两次停在 **8MB/54MB** 的下载处和**解压 4000 文件**处。

After `am instrument` puts the process in the background it becomes `do_freezer_trap` (on vivo), and a multi-minute
download/extract is **frozen mid-way** — measured stopping twice, at an **8 MB / 54 MB** download and while
**unpacking 4000 files**.

**这不是代码 bug**，但它解释了「手动跑通、脚本跑不通」。真机前台 Activity 不受影响 —— **别把长安装放在会被切后台的
路径里**。

**This is not a code bug**, but it explains "works by hand, fails under a script". A foreground Activity on a real
device is unaffected — **do not put a long install on a path that will be backgrounded**.

详见 [../AGENTS.md](../AGENTS.md) 的「跑全量测试时注意」。

See also the freezer note in [../AGENTS.md](../AGENTS.md).

---

## 相关 / Related

| 文档 | 内容 |
|---|---|
| [TUI_SESSION.md](TUI_SESSION.md) | 真 PTY + 终端模拟器；`startInteractive` 的会话语义 |
| [PROOT_RUNTIME.md](PROOT_RUNTIME.md) | `start` / `runOnce` / `startInteractive` 的区别与沙箱细节 |
| [POLYAPPS_FOR_AGENTS.md](POLYAPPS_FOR_AGENTS.md) | 长驻服务该用 `start` 还是 `runOnce`；slot 单例 |
| [APP_DEPENDENCIES.md](APP_DEPENDENCIES.md) | `dependencies` / `inject` / `provides` 的解析 |
