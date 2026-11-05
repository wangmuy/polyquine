# Proposal

## Why / 背景

Polyquine 的 agent 现在只能操作自己：它能在沙箱里跑命令、能读写文件，但**看不见也点不了任何 Android 界面**。而屏幕上正在发生的往往正是任务的目标——装一个应用、走一遍登录流程、在某个没有 API 的 app 里取一条数据。

两条参考实现（`dsh-Go`、`Mika`）都解决过这个问题，而它们的技术选择出奇一致：

| | dsh-Go | Mika |
|---|---|---|
| 建屏 | `DisplayManager.createVirtualDisplay` | 同上 |
| 输出 | `ImageReader` 的 Surface | 同上 |
| 身份 | shell/root（Shizuku、root、自连 ADB） | shell/root（无线调试配对） |
| 读树 | a11y / 特权进程里的 `UiAutomation` | 同上 |
| 输入 | `input -d` / `InputManager.injectInputEvent` | 同上 |

它们的共同前提是 **`createVirtualDisplay` 需要的权限全部是 signature 级**（实测：`CAPTURE_VIDEO_OUTPUT` `prot=signature`，`ADD_TRUSTED_DISPLAY` `prot=signature|role`），普通 app uid 拿不到。所以这件事**只能在一段以 shell/root 身份运行的代码里做**。

Polyquine 已经有了这段代码的入口——`rish` 能以 uid 0 跑 `app_process`。缺的是**在那里面跑什么**，以及**怎么让它常驻**。

Polyquine's agent can only operate on itself today: it runs commands in the sandbox and reads files, but it **cannot see or touch any Android UI**. Yet the screen often *is* the target — installing an app, walking a login flow, reading data out of an app with no API.

Both reference implementations solved this, and their technical choices agree: a **VirtualDisplay** created from a **shell/root process**, an `ImageReader` for output, a11y or `UiAutomation` for the tree, and `input`/`InputManager` for events. The common prerequisite is that **every permission `createVirtualDisplay` needs is signature-level** (measured: `CAPTURE_VIDEO_OUTPUT` `prot=signature`, `ADD_TRUSTED_DISPLAY` `prot=signature|role`), so an ordinary app uid cannot do it — it has to happen in code running as shell or root.

Polyquine already has the entry point: `rish` runs `app_process` as uid 0. What is missing is *what to run in there*, and *how to keep it alive*.

## What Changes / 变更内容

- **Two independent capabilities, deliberately not tied together.**
  / **两个独立能力，刻意不互相绑定。**

  - **`screenops`** — operate on **any** display: read the tree, capture, tap, swipe, type, send keys, inject gestures. Takes a `displayId` and does not care where that display came from. / 对**任意** display 操作：读树、截图、点按、滑动、输入、按键、注入手势。接收 `displayId`，不关心这个屏从哪来。
  - **`virtdisp`** — provide a **virtual** display: create, destroy, list, launch an app onto it. / 提供**虚拟**屏：创建、销毁、列举、把 app 启动上去。

  They meet only where it helps: `screenops` may **delegate tree reads to `virtdisp`** when it is reachable, because `uiautomator dump` has no `-d` and cannot read a virtual display's hierarchy. That delegation is a runtime probe, **not** a declared dependency — `virtdisp` being absent must not stop `screenops` from working on the main screen. / 两者只在有用处相接：`screenops` 在 `virtdisp` 可达时**可以把读树委托给它**，因为 `uiautomator dump` 没有 `-d`，读不了虚拟屏的树。这个委托是**运行时探测，不是声明的依赖**——`virtdisp` 缺席不能让 `screenops` 在主屏上失效。

- **A privileged Rhino host.** The code that runs as shell/root is not Kotlin compiled into the APK; it is **a Rhino scope in the privileged process**, running a JS file that lives in the `virtdisp` app and can therefore be rewritten by an agent. / **一个特权 Rhino 宿主。** 以 shell/root 跑的不是编进 APK 的 Kotlin，而是**特权进程里的一个 Rhino scope**，跑的是 `virtdisp` app 里的一个 JS 文件——因此可被 agent 改写。

  This is the part that differs from both references, and it is the point: `dsh-Go` and `Mika` expose fixed tool tables because their agent loops are fixed. Polyquine's premise is that apps are data, so the privileged code is data too. / 这是与两个参考实现不同的地方，也是重点：`dsh-Go` 和 `Mika` 暴露固定工具表，因为它们的 agent loop 是固定的。Polyquine 的前提是 app 即数据，所以特权代码也是数据。

- **A generic privileged launcher inside the APK.** The only Kotlin/Java added to the APK is a launcher that knows nothing about screens: it loads a JS file into a Rhino scope, exposes a privileged host object, and forwards `invoke` calls and events. Its AIDL contract (`load` / `unload` / `invoke` / `describe` / `subscribe` / `unsubscribe`) never changes when the capability does. / **APK 里的通用特权启动器。** APK 唯一新增的 Kotlin/Java 是一个不認識任何屏概念的启动器：把 JS 文件载入 Rhino scope、注入特权 host 对象、转发 `invoke` 与事件。它的 AIDL 契约（`load` / `unload` / `invoke` / `describe` / `subscribe` / `unsubscribe`）不随能力变化。

- **Two CLIs usable from inside the proot sandbox**, so an agent drives them like any other command. / **两个可在 proot 沙箱内使用的 CLI**，agent 像用普通命令一样驱动它们。

- **Two transports between CLI and the privileged process** — a Linux abstract-namespace socket first (fast, no file node), falling back to a filesystem socket under `proot_home/bridge/` (the path `rish.sock` already proves works across the proot boundary). / **CLI 与特权进程之间的两条通路**——优先 abstract namespace socket（快、无文件节点），回退到 `proot_home/bridge/` 下的文件 socket（`rish.sock` 已证明这条路跨 proot 边界可用）。

- **A virtual display's hierarchy, read through an automation connection that can address it.** This
  was the one operation the first pass left unimplemented, and `design.md` §D7 now records exactly what
  it needs: `uiautomator dump` has no display argument, an accessibility service cannot select one, and
  the only thing that can is `UiAutomation` — reached from the privileged process through two `@hide`
  symbols the device's own `uiautomator` uses. The requirement is not merely "read the tree" but "an
  unreadable tree must never look like an empty one", because a caller cannot tell a blank screen from a
  broken reader.
  / **虚拟屏的视图树，通过可按 display 指定的自动化连接读取。** 这是第一轮唯一未实现的操作，
  `design.md` §D7 记录了它确切的依赖：`uiautomator dump` 没有 display 参数，无障碍服务无法指定，
  唯一能做的是 `UiAutomation`——从特权进程经两个 `@hide` 符号到达，设备自带的 `uiautomator` 用的
  就是它们。要求不只是「读树」，而是「读不了的树不能看起来像空树」，因为调用方分不清空屏与坏掉的读取器。

## Capabilities / 能力

### New Capabilities / 新增能力

- `screen-ops`: operating on a display by id — tree, capture, tap, swipe, text, key, gesture — including the two implementation paths (privileged shell commands, and an accessibility fallback) and the rule for which displays each can reach. / `screen-ops`：按 id 操作 display——读树、截图、点按、滑动、输入、按键、手势——含两条实现路径（特权 shell 命令、无障碍兜底）以及各自能触达哪些屏。
- `virtual-display`: creating and owning a VirtualDisplay from a privileged process, the privileged JS host that runs there, the launcher AIDL contract, and the CLI. / `virtual-display`：在特权进程里创建并持有一个 VirtualDisplay、运行在其中的特权 JS 宿主、启动器的 AIDL 契约、以及 CLI。

### Modified Capabilities / 修改的能力

- None. `openspec/specs/` has no capability describing screen access, and neither app nor dependency behaviour changes for existing apps. / 无。`openspec/specs/` 没有描述屏访问的能力，既有 app 的行为也不变。

## Impact / 影响

- **Two new Rhino apps**: `rhinoapp-src/screenops/` and `rhinoapp-src/virtdisp/`, each `provides` one service. Neither is in another app's `dependencies`, so nothing existing changes. / **两个新 Rhino app**：`rhinoapp-src/screenops/` 与 `rhinoapp-src/virtdisp/`，各 `provides` 一个服务。两者都不在任何既有 app 的 `dependencies` 里，因此既有行为不变。

- **New Java in the APK** (the launcher only) plus **`buildFeatures { aidl = true }`** and two `.aidl` files. The project currently has zero AIDL. / **APK 新增 Java**（仅启动器）加 **`buildFeatures { aidl = true }`** 与两个 `.aidl`。项目当前没有任何 AIDL。

- **New privileged process**, started through Shizuku's `bindUserService`. Requires the user to have granted Shizuku permission; without it, `virtdisp` is unavailable and `screenops` degrades to the accessibility path on the main screen. / **新增特权进程**，通过 Shizuku 的 `bindUserService` 启动。需要用户已授权 Shizuku；没有它 `virtdisp` 不可用，`screenops` 降级为无障碍主屏路径。

- **A security surface worth stating plainly**: the privileged process runs JS from an app directory, so **that JS executes as shell or root**. On this device Shizuku's backend is root, so it is uid 0. Polyquine's existing `rish` already gives agents shell commands; this widens the surface from "commands an agent constructs" to "code an agent can rewrite". Recorded here rather than mitigated here — the change is experimental and the project has no other users. / **一个需要明说的安全面**：特权进程跑的是 app 目录下的 JS，**那份 JS 以 shell 或 root 身份执行**。本机的 Shizuku 后端是 root，所以是 uid 0。Polyquine 现有的 `rish` 已经给了 agent shell 命令；这里把面从「agent 构造的命令」扩大为「agent 可改写的代码」。此处只记录、不缓解——本变更是实验性的，且项目没有其他用户。

- **Two `@hide` symbols** (`android.app.UiAutomationConnection`,
  `com.android.uiautomator.core.UiAutomationShellWrapper.connect`) become load-bearing for the virtual
  display's tree. They are not API, so a build that renames them breaks the read — which is why the
  task list starts by probing for them rather than by using them.
  / **两个 `@hide` 符号**（`android.app.UiAutomationConnection`、
  `com.android.uiautomator.core.UiAutomationShellWrapper.connect`）成为虚拟屏读树的承重件。它们不是
  API，改名的构建会让该读取失效——所以任务清单以探测它们开始，而不是直接使用。

- **`AGENTS.md` is at 65535/65536 bytes**, so implementing this needs space freed in that file first; new detail goes to `docs/`. / **`AGENTS.md` 已 65535/65536 字节**，实施时须先在该文件腾出空间；新细节放 `docs/`。
