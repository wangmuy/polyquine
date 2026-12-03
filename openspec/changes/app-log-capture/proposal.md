# Proposal

## Why

An app in this project can only be diagnosed through `adb logcat` from a host machine. Measured on the
device, an app process cannot read logcat itself: `/dev/socket/logdr` exists with `srw-rw-rw-` mode but a
request from the app uid returns `Permission denied`, and the `logcat` binary exits 0 with **zero bytes of
output** rather than an error. The process runs in `u:r:untrusted_app_27`, and every child it spawns —
including `proot` — inherits that same domain, so neither a Rhino subapp nor the sandbox can capture it either.

That leaves the user in a position where "send me the log" means "connect a PC". A device that has su or
Shizuku can already run `logcat`, so the missing piece is not capability but **a way to invoke it from the
device, keep it running across app switches, and get the file out**.

本项目的 app 目前只能从宿主机的 `adb logcat` 排查。设备上实测：app 进程自己读不到 logcat ——
`/dev/socket/logdr` 存在且权限是 `srw-rw-rw-`，但 app uid 访问返回 `Permission denied`；`logcat` 二进制退出码 0
而**输出 0 字节**，不是报错。进程域是 `u:r:untrusted_app_27`，它 fork 出的任何子进程（包括 `proot`）都继承同一
个域，所以 Rhino subapp 或沙箱同样抓不到。

结果是「把日志发给我」等于「接一根 USB 线」。有 su 或 Shizuku 的设备本来就能跑 `logcat`，所以缺的不是能力，
而是**在设备上就地启动它、跨 app 切换不中断、并能把文件取出来**的办法。

## What Changes

- A new `logging` subapp (Rhino) that starts and stops log capture and lists the captured files.
- Capture runs in a **foreground Service**, so leaving the subapp or opening another one does not stop it.
- **Two privilege layers, with an explicit minimum.** The user picks the lowest layer they accept; capture uses
  the highest available layer at or above it. Layer 1 is `su`/root in any form (Magisk, KernelSU, APatch, a
  plain `su` binary). Layer 2 is Shizuku's UserService, reached through the existing `rish`.
- **Availability is probed by running a command, not by checking whether a package is installed.** Measured:
  a device can have Shizuku installed with its service frozen, and can report itself as rooted with no usable
  `su` binary. A probe that trusts either signal produces an empty log file that looks like a captured one.
- **When no layer meets the chosen minimum, capture refuses to start and says what was measured**, passing
  through the layer's own diagnostic rather than reporting a generic failure.
- Log lines are selected by **tag allow-list**, not by process id. WebView runs in its own process (measured
  pid 30723 against the app's 30654), so `--pid` would drop exactly the `chromium` lines that WebView debugging
  needs. Tag filtering is cross-process.
- **One file per Start-to-Stop session**, newest five kept, older ones deleted.
- The file list opens a file by launching `filemanager` at that path; `filemanager` gains an optional
  `extra_initial_path` so it can start somewhere other than `filesDir`.

- 新增 `logging` subapp（Rhino），负责启停日志抓取并列出已抓的文件。
- 抓取跑在**前台 Service** 里，所以离开 subapp 或打开别的 app 都不会中断。
- **两层特权，并有一个明确的下限。** 用户选择能接受的最低层；抓取使用「不低于该层」中可用的最高层。第 1 层是
  任意形式的 `su`/root（Magisk、KernelSU、APatch、普通 `su` 二进制）。第 2 层是 Shizuku 的 UserService，
  经已有的 `rish` 到达。
- **可用性靠真跑命令探测，不看包装没装。** 实测：设备可以装着 Shizuku 而服务被冻结；也可以自称有 root 却没有
  可用的 `su` 二进制。信任任一信号的探测会产出一个**看起来像抓到了**的空文件。
- **没有任何层满足所选下限时，抓取拒绝启动并说明实测到了什么**，透传该层自己的诊断，而不是报一个笼统的失败。
- 日志行按 **tag 白名单**选取，不按进程 id。WebView 跑在独立进程（实测 pid 30723，app 是 30654），
  `--pid` 会丢掉 WebView 调试最需要的 `chromium` 行。tag 过滤是跨进程的。
- **一次 Start 到 Stop 一个文件**，保留最新 5 个，更旧的删除。
- 文件列表点击后**启动 `filemanager` 定位到该路径**；`filemanager` 新增可选入参 `extra_initial_path`，
  以便从 `filesDir` 以外的地方起步。

## Capabilities

### New Capabilities

- `app-log-capture`: how a log-capture session starts and stops on the device, which privilege layers it may
  use and how their availability is established, what it writes, and what it does when no layer is usable.
- `app-log-capture`：设备上如何启停一次日志抓取会话、可以用哪些特权层以及如何确定其可用性、写什么、
  以及没有可用层时做什么。

### Modified Capabilities

- (none) — `filemanager`'s new optional `extra_initial_path` is additive and does not change any existing
  requirement: with the extra absent, behaviour is unchanged. The `logging` app is the only caller.
- （无）—— `filemanager` 新增的可选 `extra_initial_path` 是纯增量，不改变任何既有要求：不传该 extra 时行为不变。
  唯一的调用方是 `logging` app。

## Impact

**New code**

- `rhinoapp-src/logging/` — `polyapp.json`, `index.js` (UI), `lib/` for the probe and capture, and a
  `service.js` for the foreground Service, following `rhinoapp-src/virtdisp/service.js`.
- A build-time step that derives the tag allow-list from the Kotlin `TAG` declarations and ships it as an
  asset, rather than maintaining a hand-written copy.

**Modified code**

- `hummerapp-src/filemanager/page.js` and `index.js` — read an optional `extra_initial_path`.
- `app/src/main/java/.../HummerPageActivity.kt` — forward that extra to the page, alongside the existing
  `extra_app_name`.

**Dependencies**

- Layer 1 needs nothing from this project.
- Layer 2 needs the existing `shizuku` app (`rish`) to be installed, authorized and **not frozen**.
- Capture depends on `proot` only in the sense that `rish` is staged through it; the `logging` app itself
  declares `dependencies: ["proot"]` for that reason.

**New code**

- `rhinoapp-src/logging/` —— `polyapp.json`、`index.js`（UI）、放探测与抓取的 `lib/`，以及前台 Service 的
  `service.js`，参照 `rhinoapp-src/virtdisp/service.js`。
- 一个构建期步骤，把 tag 白名单从 Kotlin 的 `TAG` 声明**派生**出来并作为资产下发，而不是手写一份副本。

**Modified code**

- `hummerapp-src/filemanager/page.js` 与 `index.js` —— 读取可选的 `extra_initial_path`。
- `app/src/main/java/.../HummerPageActivity.kt` —— 把该 extra 转发给页面，与已有的 `extra_app_name` 并列。

**Dependencies**

- 第 1 层不依赖本项目任何东西。
- 第 2 层依赖已有的 `shizuku` app（`rish`）已安装、已授权且**未被冻结**。
- 抓取对 `proot` 的依赖仅在于 `rish` 是经它 stage 的；`logging` app 因此声明 `dependencies: ["proot"]`。

**What this change does not do**

- It does not capture logs on a device with neither su nor a usable Shizuku service, and it does not fall back to
  a partial capture. A partial log that omits chromium was considered and rejected: it would answer "did you get
  the log?" with "yes" while missing the lines a WebView failure lives in.
- It does not add a launcher top-bar control. Discussed and rejected: a single button cannot express "capturing,
  via which layer, how large", and it would make the launcher depend on another app's state.

**本变更不做什么**

- 在既无 su 又无可用 Shizuku 服务的设备上不抓日志，也不退化为部分抓取。曾考虑「不含 chromium 的部分日志」并否决：
  它会让「日志拿到了吗」的答案是「拿到了」，却恰好缺少 WebView 故障所在的那几行。
- 不加首页顶栏控件。讨论后否决：一个按钮表达不了「正在抓 / 走哪层 / 多大」，且会让启动器依赖另一个 app 的状态。
