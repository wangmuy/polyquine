# Design

## Context

See `proposal.md` — Why. This section records only what constrains the approach.

动机见 `proposal.md` 的「背景」。本节只记录约束方案的事实。

### Measured before designing / 设计前实测的事实

Everything below was checked on the target device (vivo V2329A, API 36, rooted, Shizuku 13.6.0)
rather than assumed.

以下每一条都在目标机（vivo V2329A，API 36，已 root，Shizuku 13.6.0）上核实过，不是假设。

| Fact | Evidence |
|---|---|
| `createVirtualDisplay` needs signature-level permissions | `CAPTURE_VIDEO_OUTPUT` `prot=signature`; `ADD_TRUSTED_DISPLAY` `prot=signature\|role`; `MANAGE_ACTIVITY_TASKS` `prot=signature\|recents` |
| `cmd display` cannot create a display | `cmd display help` lists no create/add subcommand |
| `input` accepts a display id | `input [<source>] [-d DISPLAY_ID] <command>` |
| `screencap` accepts a display id | `screencap [-ahp] [-d display-id] [FILENAME]` |
| `uiautomator dump` has **no** display argument | `dump [--verbose][file][--compressed]` |
| `uiautomator runtest` can load arbitrary jars, as shell | `uiautomator` runs under uid 2000/0 and takes `<JARS>` |
| `/data/local/tmp` is `shell:shell drwxrwx--x` | so an app uid cannot stage a jar there |
| A filesystem `LocalSocket` crosses the proot boundary | `rish-bridge` connects to `proot_home/bridge/rish.sock` |
| The device's Shizuku backend is root | `adb shell` on this device is `uid=0 u:r:su:s0`, and Shizuku was started with root |
| `uiautomator`'s own engine reaches every display | its dex contains `UiAutomationShellWrapper`, `AccessibilityNodeInfoDumper`, and the symbol `getWindowsOnAllDisplays` |

The last two rows matter for the risk discussion in §Risks and for D7 respectively; neither is about
feasibility of the rest. `UserService` runs as whatever the backend is, so on this device it is uid 0.

最后一行用于 §D7，倒数第二行用于 §Risks；都与其余部分的可行性无关。`UserService` 的身份由后端决定，
本机是 uid 0。

## Goals / Non-Goals

**Goals**

- An agent, from inside the sandbox, can operate any display and own a virtual one.
- The privileged code is the app's data, not APK code.
- The APK-side surface stays screen-agnostic, so a second capability reuses it unchanged.
- Each capability is useful alone: `screenops` on the physical screen without `virtdisp`; `virtdisp`
  without any operator.

**Non-Goals**

- **Not** a general automation framework. There is no element model, no waiting/retry policy, no
  screenshot diffing. Those belong in the JS file, where an agent can write them.
  / **不是**通用自动化框架。没有元素模型、没有等待/重试策略、没有截图差分。那些属于 JS 文件，agent
  可以在那里写。
- **Not** securing the privileged surface. Splitting Java-default from JS-opt-in was considered and
  deferred: this is experimental and the change records the risk rather than mitigating it.
  / **不**对特权面做安全加固。「Java 默认 + JS 显式开启」的分级考虑过并推迟：本变更是实验性的，
  只记录风险，不缓解。
- **Not** replacing `rish`. `rish` stays the way to get a shell; this is the way to keep a privileged
  process alive.
- **Not** MediaProjection. No screen-recording consent dialog; frames come from the virtual display's
  own output, as in both references.

## Decisions

### D1. The privileged process runs Rhino, not compiled Kotlin

**Chosen**: the APK ships a launcher that knows nothing about screens; the privileged process hosts a
Rhino scope running a JS file from the `virtdisp` app.

**Alternatives rejected**:

- *Compile the screen logic into the APK* (what `dsh-Go` and `Mika` do). It works and is simpler, but
  it makes the capability unchangeable by an agent — which contradicts the project's premise. Note this
  is **not** a criticism of those two: their agent loops are fixed, so a fixed tool table is the natural
  shape for them. Polyquine's apps are data, so its privileged code should be too.
  / *把屏逻辑编进 APK*（`dsh-Go` 与 `Mika` 的做法）。可行且更简单，但能力就无法被 agent 改动——与项目
  前提冲突。**这不是批评那两个项目**：它们 agent loop 是固定的，固定工具表是自然形状；Polyquine 的
  app 是数据，特权代码也该是。
- *Put Rhino in the app process and only RPC the primitives*. Rejected because the primitives
  (`createVirtualDisplay`, `UiAutomation`) must be called from the privileged process anyway; splitting
  them across two processes adds a hop without removing the privileged JS.
  / *Rhino 放 app 进程，只 RPC 原语*。否决：原语本身就必须在特权进程里调，拆到两个进程只是多一跳。

**Cost accepted**: a bug in the JS file is a bug in a privileged process. Mitigated only by the file
being one the app owns and the process being restartable.

**代价**：JS 文件里的 bug 就是特权进程里的 bug。唯一的缓解是该文件属于本 app、且进程可重启。

### D2. `bindUserService` rather than `app_process` for the long-lived process

**Chosen**: Shizuku's `UserService` (requires one `.aidl`; the dependency is already `api` + `provider`).

**Why**: `UserService` gives process lifecycle for free — `tag` to recognise the same service,
`version` to force a rebuild on upgrade, a `destroy` callback, and a daemon mode. Managing that by hand
over `app_process` means writing and owning crash-restart, orphan cleanup, and display-leak handling.

**Rejected**: `app_process` (the `rish` mechanism). Kept as the *fallback probe path* only, because
`rish` runs a one-shot process — it can start something but cannot keep it.

**Rejected**: `newProcess`. Upstream marks it "prepare to remove", and it is one-shot by construction.

**采用**：Shizuku 的 `UserService`（只需一个 `.aidl`；依赖已经是 `api` + `provider`）。
**理由**：`UserService` 白送进程生命周期——`tag` 识别同一服务、`version` 在升级时强制重建、`destroy`
回调、daemon 模式。用 `app_process` 自己管，就要自己写并维护崩溃重启、孤儿清理、屏泄漏处理。
**否决**：`app_process`（`rish` 的机制）。只保留为回退探测路径，因为 `rish` 跑的是一次性进程——能启动，
不能保持。**否决**：`newProcess`。上游已标「prepare to remove」，且构造上就是一次性。

### D3. The launcher contract is six methods and never changes

```
int    load(String jsPath, String entryFn, String argsJson)
void   unload(int handle)
String invoke(int handle, String method, String argsJson)
String describe()
void   subscribe(int handle, String event, IKeepAliveCallback cb)
void   unsubscribe(int handle, String event, IKeepAliveCallback cb)
void   destroy()                      // reserved, id 16777114
```

**Why generic `invoke` and not `createDisplay` in the AIDL**: the moment a screen method appears in the
contract, the contract is about screens, and the launcher has to change for the next capability. With
`invoke(handle, method, json)` the business is entirely in the file, and §"a second capability reuses
the launcher" holds.

**为什么是通用 `invoke` 而不是把 `createDisplay` 写进 AIDL**：一旦契约里出现屏的方法，契约就是「关于
屏」的了，下一个能力就得改启动器。用 `invoke(handle, method, json)`，业务完全在文件里，规格里
「第二个能力复用启动器」才成立。

**Why events are part of the contract**: a long-lived privileged capability is asynchronous at heart —
a display can be destroyed by the system, the file can throw later, the process can be going away. A
synchronous `invoke` alone cannot report those, and a caller polling `describe()` would either miss them
or spin.

**为什么事件也在契约里**：常驻特权能力本质是异步的——屏可能被系统销毁、文件可能稍后抛错、进程可能要
退出。只有同步 `invoke` 报不了这些，而轮询 `describe()` 要么漏掉、要么空转。

### D4. Two independent capabilities, with a one-way optional delegation

```
   screenops  --(runtime probe)-->  virtdisp      (optional, only for tree reads)
   screenops   no manifest dependency
```

**Why not a declared dependency**: cordis `inject` has no optional form — an unsatisfied `inject`
parks the whole app in `pending`. Declaring `Virtdisp` would mean `screenops` stops working on the
physical screen whenever Shizuku is unavailable, which is exactly when the accessibility fallback is
most needed.

**为什么不做声明依赖**：cordis 的 `inject` 没有可选形式——未满足的 `inject` 会让整个 app 停在
`pending`。声明 `Virtdisp` 就意味着 Shizuku 不可用时 `screenops` 连物理屏都用不了，而那正是最需要
无障碍兜底的时刻。

**Why the delegation exists at all**: `uiautomator dump` has no `-d`, so the tree of a virtual display
cannot be read from the shell. The privileged process has `UiAutomation`, which can. So the one
operation the fallback path cannot do is the one the privileged capability is best at.

**为什么需要委托**：`uiautomator dump` 没有 `-d`，所以虚拟屏的树无法从 shell 读。特权进程有
`UiAutomation`，可以。兜底路径唯一做不到的操作，正好是特权能力最擅长的。

**Probe must be side-effect free**: it checks whether the process answers, and does not start it. A
`tree` call on the physical screen must not spin up a privileged process as a side effect.

**探测必须无副作用**：只检查进程是否应答，不启动它。对物理屏的 `tree` 调用不得以启动特权进程为副作用。

### D5. Transport: abstract socket first, filesystem socket second

**Chosen**: try `\0<name>` (Linux abstract namespace), fall back to `proot_home/bridge/virtdisp.sock`.

**Why both**: they fail under different conditions, and `rish` already established this pattern — its
own two transports (broadcast vs binder) fail in complementary ways. The abstract namespace avoids a
file node and a stale-socket cleanup problem; the filesystem socket is the one already proven to cross
the proot boundary (`rish.sock`).

**为什么两条都要**：它们的失效条件不同，而 `rish` 已经确立了这个模式——它自己的两条通路（broadcast
与 binder）互补失效。abstract namespace 没有文件节点、没有陈旧 socket 清理问题；文件 socket 是已经
证明能跨 proot 边界的那条（`rish.sock`）。

The socket is created by the privileged process (it outlives any single CLI call), so the CLI is the
client. That is the reverse of `rish-bridge`, where the app process is the server.

socket 由特权进程创建（它比任何一次 CLI 调用活得久），所以 CLI 是 client。这与 `rish-bridge` 相反，
在那里 app 进程是 server。

**Measured correction**: `LocalServerSocket(String)` binds in the **abstract** namespace and creates
**no file node** — the bridge directory stayed empty while the server logged that it was listening. So
the abstract transport is primary, not the fallback, and a filesystem-only reachability check always
reports "missing". The CLI's two attempts are therefore ordered abstract-then-filesystem, and
`status` probes the abstract socket first.

**实测修正**：`LocalServerSocket(String)` 绑定 **abstract** namespace 且**不建文件节点**——服务端记录
「listening」时 bridge 目录是空的。所以 abstract 是主通路、不是回退，而只查文件系统的可达性检查永远
报「没有」。CLI 因此按 abstract→filesystem 顺序尝试，`status` 也先探 abstract。

### D6. Naming: `virtdisp` for the command, full words for directories

The command is short because an agent types it constantly; directories are spelled out because they are
read rarely. `virtdisp` matches the `VIRTUAL_DISPLAY_*` constants people already know, and is
unambiguous — `displays` would imply it manages the physical screen too, which it does not.

命令取短是因为 agent 会频繁输入；目录全拼是因为很少读。`virtdisp` 与人们已知的 `VIRTUAL_DISPLAY_*`
常量一致，且没有歧义——`displays` 会让人以为它也管理物理屏，而它不。

### D7. `virtdisp tree` needs `UiAutomation`, reached through reflection

This is the one operation the design deferred, and it is worth stating exactly what is missing, because
"not implemented" hides three separate problems.

这是设计里唯一被推迟的操作，值得说清缺的到底是什么——「未实现」掩盖了三个独立问题。

#### D7.1 Why nothing cheaper works / 为什么没有更省的办法

| Candidate | Verdict |
|---|---|
| `uiautomator dump -d <id>` | **no such flag** — `dump [--verbose][file][--compressed]` |
| `screencap` + OCR | wrong shape: a caller needs node identity and bounds, not pixels |
| `AccessibilityService.rootInActiveWindow` | reads the **default** display only; it can be non-null and describe the wrong screen |
| `dumpsys window` / `dumpsys activity` | lists windows, gives no hierarchy and no bounds |
| `UiAutomation.getWindowsOnAllDisplays()` | **correct**, and reachable — see below |

The fourth row is the trap: an `AccessibilityService` cannot select a display for window content, so
"read the tree" through it silently answers about the **user's** screen. That is exactly the
failure D4's fallback refuses to commit, and this capability must not commit it either.

第四行是陷阱：`AccessibilityService` 无法为窗口内容选择 display，所以经它「读树」是静默地回答**用户**
那块屏。正是 D4 兜底拒绝犯的错，本能力也不能犯。

#### D7.2 What is reachable, and what four things had to be right / 可达的东西，以及必须做对的四件事

The read works, with `UiAutomation`. Getting there required four details, each of which on its own
made every attempt answer zero windows on **every** display — including the physical one, which is
the signature of a client that never connected.

读取已实现，用 `UiAutomation`。四点缺一不可，每一点单独都会让所有查询对**所有** display 返回零 —
包括物理屏，那是「客户端从未连上」的特征。

| # | Detail / 细节 | Symptom without it / 缺少时的症状 |
|---|---|---|
| 1 | `connectWithTimeout(flags, 3000)`, not `connect()` | `connect()` leaves the client at `id=-1` — created but never connected / `connect()` 让客户端停在 `id=-1` |
| 2 | **`setServiceInfo` with `FLAG_RETRIEVE_INTERACTIVE_WINDOWS`** | `getWindowsOnAllDisplays()` returns an **empty map** — the only required item / 唯一必需项，缺了 map 为空 |
| 3 | A bounded retry (8 s default) | An app launched onto the display needs time to draw: the same call returned `[]` then, 500 ms later, the Settings window at 720x1280 / 窗口需要时间绘制 |

**The constructor form is NOT load-bearing.** Measured over four runs, each with a virtual display
that had a Settings window on it:

**构造器用哪个都行。** 四组实测（每次都有 Settings 窗口在虚拟屏上）：

| constructor / 构造器 | `setServiceInfo` | window map / 窗口 map |
|---|---|---|
| private `(int displayId, Looper, conn)` | yes | `[0, 183]` ✅ |
| public `(Context, createDisplayContext)` | yes | `[0, 184]` ✅ |
| private | no | `[]` ❌ |
| public | no | `[]` ❌ |

`getWindowsOnAllDisplays()` returns every display the client may observe, **not** just the one it is
bound to — so binding to display 0 does not prevent reading display 184. The earlier conclusion that
the private constructor was required was wrong: it was the only form that *happened* to be paired
with a working `setServiceInfo` in those runs.

`getWindowsOnAllDisplays()` 返回该客户端可观察的**所有** display，而非它绑定的那一个——所以绑在
display 0 上不影响读 display 184。先前「必须用私有构造器」的结论是错的：它只是那几轮里恰好与可用的
`setServiceInfo` 同时存在。

The private form is kept anyway, for a smaller reason: it states the intent directly and needs no
`createPackageContext("com.android.shell")` step.

保留私有形式只是因为它更直接地表达意图，且不需要 `createPackageContext("com.android.shell")` 那一步。

After those, `toString()` reads `UiAutomation@5cc47f5[id=330, displayId=123, flags=1]` and the map
contains `[0, 123]`.

四点齐备后，`toString()` 显示 `id=330, displayId=123`，map 含 `[0, 123]`。

#### D7.3 The platform connection, not a dynamic proxy / 用平台连接，不用动态代理

dsh-Go implements `IUiAutomationConnection` with `Proxy.newProxyInstance`. That needs a runtime proxy
class, which on ART means Rhino's `JavaAdapter` path — and
`new JavaAdapter(java.lang.reflect.InvocationHandler, ...)` **produces nothing here**: execution stops
between the log line before it and the one after, with no exception reaching the caller. Measured
twice.

`android.app.UiAutomationConnection` already implements the interface, so the private constructor
accepts it and no proxy is needed.

dsh-Go 用 `Proxy.newProxyInstance` 实现 `IUiAutomationConnection`。那需要运行时生成代理类，在 ART 上
就是 Rhino 的 `JavaAdapter` 路径 —— 而 `new JavaAdapter(InvocationHandler, ...)` 在这里**什么都不产生**：
执行停在它前后的两条日志之间，异常没有到达调用方。而平台类已经实现了该接口，私有构造器接受它，
不需要代理。

#### D7.4 Why the accessibility service cannot do it / 为什么无障碍服务做不到

Measured with the service bound **and** the system's own `dumpsys accessibility` listing
`Display[120]` with an `A11yWindow` under it:

实测（服务已绑定，且系统自己的 `dumpsys accessibility` 列出了 `Display[120]` 及其下的 `A11yWindow`）：

```
Proxy manager state:  Number of proxy connections: 0
2 valid displays: 0, 120
Display[0]   -> 3 A11yWindow entries
Display[120] -> 1 A11yWindow entries
service-facing windowsOnAllDisplays -> [0]     // 只有 display 0
```

The observer exists, there is no proxy, the service is bound — and the service still receives only
display 0. The read therefore goes through `UiAutomation`, whose server-side
`setDisplayTypes(DEFAULT | PROXY)` includes the display, and not through the service.

observer 存在、无代理、服务已绑定 —— 服务侧依然只拿到 display 0。所以读取走 `UiAutomation`
（服务端 `setDisplayTypes(DEFAULT | PROXY)` 包含该 display），不走服务。

#### D7.5 What a caller sees / 调用方看到什么

```
{ ok: true,  path: "automation", package: "com.android.settings", xml: "<?xml ..." }
{ ok: false, error: "display 127 has no window the automation can read (displays seen: 0(1), 127(0))" }
{ ok: false, error: "display 202 has no application window for package \"x\" (application windows with a root: com.android.settings)" }
{ ok: false, error: "no such display: virtual:nope" }
```

`package` selects an application window by package name. **The selection is strict**: a package that
is not present is an error, never a fallback — a fallback would return a well-formed hierarchy of
the wrong screen, which a caller cannot detect from the result. The result names the window it
actually read, so the caller never has to assume the filter was honoured.

`package` 按包名选择应用窗口，用于屏幕上不止一个的情况（页面上的对话框、分屏）。**选择是严格的**：
不存在的包是错误而非回退——回退会返回格式正确但描述错误屏幕的树，调用方无法从结果里发现。返回值带上
实际读到的窗口，调用方不必假定过滤生效。

The XML uses the shape `uiautomator` emits — `class` / `text` / `resource-id` / `content-desc` /
`clickable` / `scrollable` / `enabled` / `bounds` on `<node>` inside `<hierarchy rotation="N">` — so a
caller needs one parser, not two. Measured output: 27011 bytes, 78 nodes, containing
`com.android.settings` and bounds within 720x1280.

XML 采用 `uiautomator` 的形状，调用方只需一套解析器。实测输出 27011 字节、78 个节点，含
`com.android.settings` 与 720x1280 内的 bounds。

#### D7.6 A covered window is not reachable in fullscreen / 全屏下被覆盖的窗口读不到

Measured on the reference device (API 36). A = `com.android.settings` launched first, B =
`com.bbk.calendar` launched on top of the same virtual display:

| state / 状态 | `windows for <id>` | result / 结果 |
|---|---|---|
| A alone / 只有 A | size **1**, `[0] type=1 root=com.android.settings` | reads / 读到 |
| B on top / B 在最前 | size **1**, `[0] type=1 root=com.bbk.calendar` | default read follows B / 默认读 B |
| ask for A / 指定 A | size 1, only calendar | `{"ok":false,"error":"...no application window for package \"com.android.settings\" (application windows with a root: com.bbk.calendar)"}` |

In fullscreen the window manager keeps **one** application window per display, so A that is merely
covered is gone from `getWindowsOnAllDisplays()` and no package selection can reach it.

全屏模式下窗口管理器每个 display 只保留**一个**应用窗口，所以仅被覆盖的 A 从
`getWindowsOnAllDisplays()` 里消失，任何包名筛选都到不了它。

**dsh-Go behaves the same.** It reads the same list (`all.get(displayId)` filtered to
`TYPE_APPLICATION`) and its `roots` list is exactly as long as that list, so with one window it has
one candidate. Its `clearCache()` makes no difference — measured with it added, the list is still
size 1. The difference between the two implementations is **not** about covered windows; it is that
dsh-Go materialises every window's root up front while this one walks and stops at the match, which
is only observable when several windows exist.

**dsh-Go 表现相同。** 它读同一个列表，`roots` 长度就等于该列表长度，所以一个窗口时它也只有一个候选。
`clearCache()` 不改变这一点——实测带上它列表仍是 size 1。两者的差别**不在**被覆盖窗口上，而在
dsh-Go 一次性取全部 root、本实现边走边停；那只在**确实有多个窗口**时才可观察。

#### D7.7 Freeform gives two live windows, and both are readable / freeform 下两个窗口都能读

D7.6 is a **fullscreen** limitation, not a `UiAutomation` one. The windowing mode decides how many
application windows the window manager keeps, and therefore how many the reading path can see.
Measured with A = `com.android.settings`, B = `com.bbk.calendar` on the same virtual display:

D7.6 是**全屏模式**的限制，不是 `UiAutomation` 的。窗口模式决定窗口管理器保留几个应用窗口，也就决定
读取路径能看到几个。实测（同一虚拟屏，A = `com.android.settings`，B = `com.bbk.calendar`）：

| windowing mode / 窗口模式 | `windows` | result / 结果 |
|---|---|---|
| fullscreen (1) | **1** | `[0] focused=true root=B` — B replaced A / B 替换了 A |
| split-primary (3) | **1** | no observable effect here / 该模式在此无可观察效果 |
| split-secondary (4) | **1** | no observable effect here / 同上 |
| **freeform (5)** | **2** | `[0] focused=true root=B`, `[1] focused=false root=A` — **A readable / A 可读** |

With freeform, `package: "com.android.settings"` returns A's hierarchy even though B is focused, and
the result lists both windows:

freeform 下即使 B 有焦点，指定 A 仍返回 A 的树，且结果里列出两个窗口：

```json
{"ok": true, "package": "com.android.settings", "path": "automation",
 "windows": [{"package": "com.bbk.calendar",    "layer": 1, "focused": true},
             {"package": "com.android.settings", "layer": 0, "focused": false}],
 "xml": "<?xml ..."}
```

So the package filter is load-bearing rather than decorative: it is what turns a two-window display
into a choice. `launch` therefore takes `windowingMode` and passes it to `am start --windowingMode`.

所以 `package` 筛选是真正起作用的：它把「屏幕上两个窗口」变成「可以选一个」。因此 `launch` 接受
`windowingMode` 并传给 `am start --windowingMode`。

**Requirements and gotchas / 前提与注意**

- `enable_freeform_support=1` must be set (`settings put global enable_freeform_support 1`). With it
  off, `--windowingMode 5` is accepted but the second app still replaces the first.
- The window list settles over a second or two. Measured: a read immediately after the second launch
  saw `windows=2` once and a single window on the next call. Polling a fresh freeform display should
  retry, not treat one read as final.
- `am supports-split-screen-multi-window` returns `true` on this device, yet modes 3/4 produced no
  second window on the virtual display. Freeform is the mode that works here.

- 必须设 `enable_freeform_support=1`，否则 `--windowingMode 5` 被接受但第二个 app 仍替换第一个。
- 窗口列表需要一两秒才稳定。实测第二次启动后立即读，一次得到 `windows=2`、下一次只有一个窗口。
  轮询新 freeform 屏幕应当重试，不要拿一次读取当最终结果。
- `am supports-split-screen-multi-window` 在本机返回 `true`，但模式 3/4 在虚拟屏上没有产生第二个
  窗口。freeform 才是这里可用的模式。

## Risks / Trade-offs

- **[The privileged process runs JS, so the privileged surface is agent-writable]** → On this device
  that surface is uid 0. `rish` already gives agents shell commands; this widens it from "commands an
  agent constructs" to "code an agent rewrites". Not mitigated in this change — recorded, and the
  delayed mitigation is a Java-default/JS-opt-in split behind the same AIDL, which D3 already makes
  possible without a contract change.
  / **[特权进程跑 JS，所以特权面可被 agent 改写]** → 本机该面是 uid 0。`rish` 已经给了 agent shell
  命令；这里把面从「agent 构造的命令」扩大为「agent 可改写的代码」。本变更不缓解——只记录，推迟的缓解
  是同一 AIDL 背后的「Java 默认 / JS 显式开启」分级，D3 已使那不需要改契约。

- **[`uiautomator dump` cannot read a virtual display]** → D7 covers it. Until D7 is implemented the
  operation reports that it is not implemented, which is honest; the alternative (delegating to
  `uiautomator` and returning the physical screen's tree) would be the silent-redirect failure D4
  refuses.
  / **[`uiautomator dump` 读不了虚拟屏]** → D7 覆盖。D7 实现前该操作如实报告未实现；另一种做法（委托给
  `uiautomator` 并返回物理屏的树）正是 D4 拒绝的静默重定向。

- **[D7's `UiAutomation` is a device-wide exclusive resource]** → `connect()` fails when another
  automation client holds it, and the failure is not distinguishable from "the device is busy" without
  saying so. The requirement is to report the contention rather than an empty tree. This replaced the
  earlier `@hide` risk: probing showed the chain is public API (`UiAutomationConnection` ctor,
  `UiAutomation(Looper, conn)`, `getWindowsOnAllDisplays`, `AccessibilityWindowInfo.getDisplayId`), so
  nothing hidden is load-bearing.
  / **[D7 的 `UiAutomation` 是全设备独占资源]** → 另一个自动化客户端持有时 `connect()` 会失败，而
  不说明的话这个失败与「设备忙」无法区分。要求是报告这个争用，而不是返回空树。这条取代了早先的
  `@hide` 风险：实测表明链路是公开 API，没有隐藏符号承重。

- **[The accessibility fallback is a different code path with different semantics]** → Some operations
  behave subtly differently (a gesture is injected by the service rather than by `input`). The result
  reports which path served the request, so a caller can tell rather than guess.
  / **[无障碍兜底是另一条代码路径，语义有差异]** → 某些操作行为略有不同（手势由服务注入而非 `input`）。
  结果会报告本次由哪条路径完成，调用方可判断而不必猜。

- **[Shizuku may be frozen or not running]** → Measured as a real condition (the `rish` docs record
  timeouts caused by the manager app being frozen). Both transports report "not running" distinctly
  from "running but unreachable", and the capability degrades to the accessibility path, which needs no
  Shizuku.
  / **[Shizuku 可能被冻结或未运行]** → 实测为真实情况（`rish` 文档记录了 manager 被冻结导致的超时）。
  两条通路都把「未运行」与「在跑但不可达」分开报告，能力降级到不需要 Shizuku 的无障碍路径。

- **[Two new apps, and a new Java surface in the APK]** → `screenops` and `virtdisp` are additive: no
  existing app's `dependencies` names them, so nothing existing changes behaviour.
  / **[两个新 app，以及 APK 里新增的 Java 面]** → `screenops` 与 `virtdisp` 是纯新增：没有任何既有
  app 的 `dependencies` 指向它们，所以既有行为不变。

- **[`AGENTS.md` is at its size limit]** → 65536 bytes. Implementing anything new needs that file
  trimmed first; the new detail goes to `docs/SCREEN_CONTROL.md`.
  / **[`AGENTS.md` 已到大小上限]** → 65536 字节。实施任何新内容前需先精简该文件；新细节放
  `docs/SCREEN_CONTROL.md`。

## Migration Plan

None needed: both capabilities are new apps that no existing app depends on. Install order does not
matter; if `virtdisp` is absent, `screenops` works on the physical display and reports the rest as
unavailable.

无需迁移：两个能力都是新 app，没有既有 app 依赖它们。安装顺序无关；`virtdisp` 缺席时 `screenops` 在
物理屏上可用，其余报为不可用。

## Open Questions

- **How long should a display survive an unresponsive CLI?** A display owned by the privileged process
  outlives any single invocation by design, so a caller that crashes without destroying leaks it until
  the process exits. Whether to add an idle timeout is deferred — the process exit path already covers
  the common case, and a timeout would need a policy for "still in use".
  / **[CLI 无响应时 display 该活多久？]** 屏按设计就比任何单次调用活得久，所以调用方崩溃而未销毁时会
  泄漏到进程退出。是否加空闲超时推迟——进程退出已覆盖常见情况，而超时需要一个「仍在使用」的判据。

- **Should `screenops` share the launcher for its own privileged fast path?** Today it shells out via
  `rish`. Going through the launcher would remove the `uiautomator` gap (it could use `UiAutomation`
  directly) at the cost of requiring `virtdisp`'s process for operations that currently work without
  it. Deferred until the delegation path is measured.
  / **[`screenops` 是否该共用启动器以获得自己的特权快路径？]** 目前它经 `rish` 执行 shell。走启动器能
  消除 `uiautomator` 的缺口（可直接用 `UiAutomation`），代价是当前不需要特权进程的操作也要依赖它。
  推迟到委托路径实测之后再定。
