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
class, which on ART means Rhino's `JavaAdapter` path — and on **stock** Rhino 1.9.1 that path fails,
measured as:

```
java.lang.UnsupportedOperationException: can't load this type of class file
    at java.lang.ClassLoader.defineClass
    at org.mozilla.javascript.DefiningClassLoader.defineClass
    at org.mozilla.javascript.JavaAdapter.loadAdapterClass
```

The failure is **not specific to `InvocationHandler`**: `ClassFileWriter` emits a JVM class file and
ART refuses to define one, so interfaces, abstract classes and proxy handlers all fail the same way.
An earlier version of this note said the call "produces nothing" with no exception reaching the
caller; that described an older build where the error did not surface, and it misattributed the
cause to the interface. Corrected here.

`android.app.UiAutomationConnection` already implements the interface, so the private constructor
accepts it and no proxy is needed.

dsh-Go 用 `Proxy.newProxyInstance` 实现 `IUiAutomationConnection`。那需要运行时生成代理类，在 ART 上
就是 Rhino 的 `JavaAdapter` 路径 —— 在**原版** Rhino 1.9.1 上这条路径失败，实测为
`can't load this type of class file`（见上方堆栈）。失败**与 `InvocationHandler` 无关**：
`ClassFileWriter` 产出 JVM 字节码，ART 拒绝定义，接口、抽象类、代理 handler 一视同仁。本文早先
写的「什么都不产生、异常不到达调用方」描述的是错误尚未浮出的旧构建，并且把原因错误地归给了接口，
此处更正。平台类已经实现了该接口，私有构造器接受它，不需要代理。

**The branch makes the proxy work too.** `cordis-es-features` moves class definition through
`AndroidRuntimeSupport`, which converts the generated bytes to dex in-engine (see
`tests/testsrc/cordis/ANDROID-INVOCATION-HANDLER.md` in the Rhino tree). The platform class is still
what this design uses: it is simpler, and it works on stock Rhino as well.

**该分支也让代理可用。** `cordis-es-features` 把定义类交给 `AndroidRuntimeSupport`，在引擎内把生成的
字节码转成 dex（见 Rhino 仓库的 `tests/testsrc/cordis/ANDROID-INVOCATION-HANDLER.md`）。本设计仍用
平台类：它更简单，而且在原版 Rhino 上也成立。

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

#### D7.8 Compared with Mika and dsh-Go / 与 Mika、dsh-Go 的对比

Both references build the display the same way this one does — `DisplayManager.createVirtualDisplay`
into an `ImageReader` surface, trusted flags, `OWN_DISPLAY_GROUP` for accessibility visibility — so
the core is not where the differences are. Five differences are worth recording, four of them
things this implementation already matches and one that it **cannot** match.

两个参考实现建屏的方式与这里相同——`createVirtualDisplay` 进 `ImageReader` 的 surface、可信 flags、
`OWN_DISPLAY_GROUP` 保证无障碍可见——所以差别不在核心。有六处差异值得记下，其中五处已对齐，一处
**无法**对齐。

| | Mika | dsh-Go | here |
|---|---|---|---|
| Surface | `ImageReader` | `ImageReader` | `ImageReader` |
| Trusted flags | full set, retry without | reflective, fail hard | full set, retry without |
| `OWN_FOCUS` + `STEAL_TOP_FOCUS_DISABLED` | yes (34+) | no | yes (34+) |
| IME policy | `LOCAL` (0) | `HIDE` (2) | **`LOCAL` (0)** |
| Keep-awake | `userActivity` timer | not needed | **absent — structural, see below** |
| Tree format | structured text | structured text | `uiautomator` XML |

**Why IME policy is `LOCAL`, not `HIDE`.** Mika measured that with `LOCAL` the keyboard appears on
the virtual display and the main screen's focus is untouched, so hiding it buys nothing and costs
the ability to type into a field on the virtual display. dsh-Go's `HIDE` suits a reader that never
enters text. This capability does, so `LOCAL`. Verified here: `ime policy 0 on display <n>`.

**为什么用 `LOCAL` 而不是 `HIDE`。** Mika 实测 `LOCAL` 下键盘出现在虚拟屏、主屏焦点不受影响，所以隐藏
没有收益，却让虚拟屏上的输入框无法打字。dsh-Go 的 `HIDE` 适合只读不写的场景。本能力要写，所以用
`LOCAL`。本机验证：`ime policy 0 on display <n>`。

**Keep-awake cannot be implemented in this process.** This is the one real gap. A display with
`OWN_DISPLAY_GROUP` is its own display group with its own screen-off timer, and injected input is
not user activity — so it sleeps, composition stops, and a capture returns the same frame forever.
Mika fixes that by calling `IPowerManager.userActivity(displayId, ...)` on a 30 s timer, and dsh-Go
never has the problem because no app is left running long enough to hit it.

Driving that timer needs a recurring callback, which needs `TimerTask` (abstract) or `Runnable`,
which needs `JavaAdapter`. **Both fail here** with `UnsupportedOperationException: can't load this
type of class file`, and the throw propagates out of `create`, killing the whole call — measured
twice. The cause is structural: this file runs inside Shizuku's UserService process, started through
`app_process`, so **`App.onCreate` never runs** and `DexGeneratedClassLoader` — the
`SecurityController` that converts Rhino's generated JVM bytecode to dex — is not installed. The
same bytecode-format limit is what fails every adapter in that process, including the proxy handler
the tree reader avoids by using the platform `UiAutomationConnection`.

Mika and dsh-Go do not hit it because their privileged side is **Kotlin**, compiled to ordinary
bytecode; allocating a `TimerTask` there needs no adapter.

**This was wrong, and the correction matters more than the original claim.** The privileged side
*can* install the class loader; the mistake was how the class was looked up. `Class.forName(name)`
inside Rhino resolves through the **boot** loader, not the application's, so it reports
`ClassNotFoundException` for a class that is sitting in `base.apk`:

**这个结论是错的，而纠正比原来的判断更重要。** 特权侧**可以**装上 class loader；错的是查类的方式。
Rhino 里的 `Class.forName(name)` 用 **boot** loader 解析，于是对一个就在 `base.apk` 里的类报
`ClassNotFoundException`：

```javascript
Class.forName("io.github.wangmuy.polyquine.DexGeneratedClassLoader")
// ClassNotFoundException

Class.forName(name, false, app.getClassLoader())
// class io.github.wangmuy.polyquine.DexGeneratedClassLoader
```

`ActivityThread.currentApplication()` already returns an Application whose loader carries the whole
app (measured: `PathClassLoader[DexPathList[[zip file ".../base.apk"]]]`), so passing it is the whole
fix:

`ActivityThread.currentApplication()` 拿到的 Application 本来就带着完整 app 的 loader（实测
`PathClassLoader[DexPathList[[zip file ".../base.apk"]]]`），把它传进去就是全部修法：

```javascript
var C = Class.forName("...DexGeneratedClassLoader", false, app.getClassLoader());
C.getMethod("installOnEveryContext", Context.class).invoke(null, app);
// -> "adapter support: installed"
```

`handler.js` now does that at the top of `main`, before anything can need an adapter. Keep-awake
works: `keep-awake started for display 343 (every 30s)` and `keep-awake poke ok for 343`.

`handler.js` 现在在 `main` 开头就做这件事，早于任何可能需要 adapter 的操作。keep-awake 已经可用：
`keep-awake started for display 343 (every 30s)` 与 `keep-awake poke ok for 343`。

### Two JavaAdapter traps that cost a process each

Once the loader worked, the adapter itself still failed twice, both fatally:

| symptom | cause | fix |
|---|---|---|
| `StackOverflowError`, stack repeating `JavaAdapter.callMethod -> adapter2.toString` | **`toString` must be implemented.** Every method the JS object does not answer routes to a lookup that ends at `toString`, which recurses | define `toString: function () { return "..." }` |
| same recursion again | `new java.util.TimerTask(new JavaAdapter(java.util.TimerTask, {...}))` — `TimerTask` has no such constructor, and the extra wrapping re-enters the lookup | the adapter **is** the TimerTask: `new JavaAdapter(java.util.TimerTask, {...})` |

装载器可用后，adapter 仍然失败了两次，且都是致命的：`toString` 必须实现（未答的方法会路由到它并递归）；以及 `TimerTask` 不能多包一层。

**A third, quieter one**: `String(e)` on a caught `InvocationTargetException` throws
`ClassCastException: InvocationTargetException cannot be cast to java.lang.Error` **from inside the
catch**, which replaces the real error with an unreadable one — this is what made `create` report a
cast failure for several rounds. `describeError` now only uses `String(e)` in a guarded form, and
never reflective calls on the throwable.

还有第三个更安静的坑：对被捕获的 `InvocationTargetException` 调用 `String(e)` 会在 **catch 内部**抛
`ClassCastException`，把真实错误换成一个不可读的——这就是 `create` 连续几轮报 cast 失败的原因。

**Caller-visible consequence**: a display created here sleeps with the system. Taps and captures
work while awake and silently stop afterwards. The workaround is to keep the device's screen on.
Recorded rather than papered over — a quiet `catch` around the adapter would have made `create`
fail with an unrelated message, which is exactly the failure mode that cost a day on the tree
reader.

**keep-awake 在本进程无法实现**——这是唯一真正的缺口。带 `OWN_DISPLAY_GROUP` 的屏自成一组、有自己的
息屏计时，而注入的输入不算用户操作，于是它会睡，画面停止合成、截图永远返回同一帧。Mika 用
`userActivity` 定时器解决；dsh-Go 碰不到，因为它的使用方式不会让屏开那么久。

驱动定时器需要循环回调 → `TimerTask`（抽象）或 `Runnable` → 需要 `JavaAdapter`。**两者在这里都失败**
（`can't load this type of class file`），且异常会冒出来干掉整个 `create` ——实测两次。根因是结构性的：
本文件跑在 Shizuku 的 UserService 进程里（经 `app_process` 启动），**不跑 `App.onCreate`**，所以
`DexGeneratedClassLoader` 没装。同一个「ART 不接受 JVM 字节码」的结构性限制，也是读树那边改用平台
`UiAutomationConnection` 的原因——它同样与具体接口无关。

Mika 和 dsh-Go 碰不到，因为它们特权侧是 **Kotlin**，编译成普通字节码，分配 `TimerTask` 不需要 adapter。

**调用方可见的后果**：这里建的屏会跟着系统睡。醒着时点按和截图正常，睡了之后静默失效。绕法是让设备
屏幕保持常亮。如实记录而不是掩盖——如果用静默 `catch` 包住 adapter，`create` 会以不相干的消息失败，
那正是当初在读树上花掉一天的失效模式。

#### D7.9 What was considered and deliberately not copied / 考虑过但没抄的

- **Mika's structured text tree** (`[3] 按钮 提交（已聚焦）`, region headers, `+` new-element
  marks). Better for a model to read than XML — but it is a *different* contract, and switching would
  break the one thing the current output guarantees: that a `uiautomator` parser works on both. The
  structured form is a rendering decision a caller can make from the XML; the reverse is not true.
- **Mika's bank-card / ID-number redaction.** It guards a channel that forwards screen text to a
  model. This capability returns the tree to a local caller, which already sees the device; redaction
  belongs in whatever forwards it onward.
- **dsh-Go's `HIDE` IME policy** — covered above.
- **Mika's orientation watch** (`DisplayOrientationWatch`, API 34+). It exists because
  `STEAL_TOP_FOCUS_DISABLED` can stop the system honouring a background activity's rotation request.
  This implementation sets the same flag. Rotation is now explicit (`rotate`) rather than watched,
  which covers the caller-driven case; the case the watch covers — an app rotating *itself* on a
  virtual display and the system ignoring it — is still untested here.

- **Mika 的结构化文本树**（`[3] 按钮 提交（已聚焦）`、区域标题、`+` 新元素标记）更适合模型阅读，但那是
  **另一套契约**，切换会破坏当前输出唯一的保证：`uiautomator` 解析器两边通用。结构化形态是调用方可以
  从 XML 自行渲染的决定，反过来不成立。
- **Mika 的银行卡/身份证脱敏**：它守护的是把屏上文本转发给模型的通道。本能力把树返回给本地调用方，
  调用方本来就看得见设备；脱敏属于转发那一环。
- **dsh-Go 的 `HIDE` IME 策略**——见上。
- **Mika 的方向监听**（API 34+）：它存在是因为 `STEAL_TOP_FOCUS_DISABLED` 可能让系统不再采纳后台
  Activity 的转屏请求。本实现设了同一个 flag，所以同一问题可能存在；暂时没做，因为这里的测试没有
  旋转虚拟屏。如果虚拟屏上的旋转变得重要，值得补上。

#### D7.10 Rotating a display, and what follows it / 旋转虚拟屏及其连带影响

`virtdisp rotate <id> <0-3|portrait|landscape|reverse-portrait|reverse-landscape>`.

The command is `wm user-rotation -d <displayId> lock <0..3>`. Two other candidates do not work and
are worth naming so they are not retried: there is no `wm set-user-rotation` subcommand, and
`IWindowManager.setFixedToUserRotation` controls whether an *app-requested* orientation is honoured
— it does nothing for a display with no app driving it.

命令是 `wm user-rotation -d <displayId> lock <0..3>`。另两个候选无效，值得记下以免重试：`wm` 没有
`set-user-rotation` 子命令；`setFixedToUserRotation` 管的是「是否采纳 app 请求的方向」，对没有 app
驱动的屏无效。

Measured, after rotating a 720x1280 display to landscape:

```
display size=1280x720 rotation=1          the display itself rotated
<hierarchy rotation="1">                  the tree reports it
window bounds=Rect(0, 0 - 1280, 720)      the window followed
```

Three things had to be right for that to hold, each wrong in a different way at first:

| what | wrong version | why it looked fine |
|---|---|---|
| rotation source | `window.getRotation()` | `AccessibilityWindowInfo` has no such method; the throw was swallowed and returned 0 |
| XML write | `sb.append(rotationNumber)` | Rhino resolves a JS number to no StringBuilder overload; the throw truncated the XML after line 1 |
| reset between displays | nothing | a `lock N` **outlives** the display that set it and applies to the next one |

That last one is the interesting one: it made an unrelated test fail with "the tree's bounds must be
the virtual display's (720x1280)" because the *next* display came up rotated. It is cleared in
`destroy` rather than `create` — running `wm` inside `create` made the create call itself fail with an
opaque `ClassCastException` from Rhino's interpreter, which is worse than the leak.

最后一条最有意思：它让一个无关测试报「bounds 必须是 720x1280」，因为**下一块**屏起来时是横的。清除放在
`destroy` 而不是 `create`——在 `create` 里跑 `wm` 会让 create 自己以不可读的 `ClassCastException`
失败，比泄漏更糟。
#### D7.11b Is `move` enough, so `finish` is not needed? / 有了 `move`，还需要 `finish` 吗

**Originally answered wrong, then measured.** The first version said `finish` was load-bearing
because a `destroy` right after `move` would arrive while the task was still moving. That reasoning
ignored something: **`move` already polls until the task reports its new display before replying.**
So the window it was supposed to close is closed by `move` itself.

**一开始答错了，后来实测。** 第一版说 `finish` 是必需的，理由是 `move` 之后紧接着 `destroy` 会在任务
还在迁移时到达。这个推理漏了一件：**`move` 自己已经轮询到任务报告新屏才回复。** 所以它本该关上的那个
窗口，`move` 已经关上了。

`VirtdispDestroyAfterMoveTest` measures it: `move` then `destroy` with **no intervening wait**, three
runs, app alive every time.

`VirtdispDestroyAfterMoveTest` 直接测：`move` 之后**不插任何等待**立刻 `destroy`，跑三次，app 每次都活着。

```
move    -> {"taskId":7265,"to":0,"displayId":0,"applied":true}
destroy -> {"ok":true}
after   -> (com.android.settings, 7265, 0)      (was on 993)
```

So `finish` was **simplified by ~1700 characters**: its own straggler-polling loop is gone, and what
remains is a loop over `tasks` calling `move`, then `destroy`.

所以 `finish` **精简了约 1700 字符**：自带的 straggler 轮询循环删掉了，剩下的是遍历 `tasks` 调 `move`，
再 `destroy`。

**Should `finish` exist at all, then?** It stays, but as a convenience rather than a primitive, and
the reason is narrower than the original claim: releasing a display destroys **everything** on it, so
"release this display but keep these packages" is easy to get wrong as a hand-written loop — and the
mistake is silent. `finish` refuses when a package it was told to keep is not on the display; a loop
would skip it and then destroy the app the caller meant to keep.

**那 `finish` 到底该不该有？** 保留，但定位是便利封装而非原语，理由比原来的说法窄得多：释放一块屏会
销毁**其上一切**，所以「释放这块屏但保留这些包」写成手写循环很容易出错，而且错得**静默**。`finish` 在
要保的包不在屏上时会拒绝；手写循环会跳过它，然后把调用方想保住的 app 一起销毁。

| | `move` | `finish` |
|---|---|---|
| acts on | one task id | one display, by package list |
| changes | where a task lives | releases the display |
| waits for the move | **yes** (that is what makes destroy-after safe) | inherits it from `move` |
| releases anything | no | yes |
| refuses on a missing package | n/a | yes |

| | `move` | `finish` |
|---|---|---|
| 作用于 | 一个 task id | 一块屏，按包名列表 |
| 效果 | 改变任务所在屏 | 释放这块屏 |
| 等移动完成 | **等**（这正是 move 后销毁安全的原因） | 从 `move` 继承 |
| 释放什么 | 不释放 | 释放 |
| 包不存在时拒绝 | 不适用 | 是 |

#### D7.12 `finish`: the operation `destroy` cannot be / `finish`：`destroy` 做不到的那件事

Originally listed as "not adopted" alongside Mika's audio muting and clipboard handling, which was
wrong — `finishDisplay` and `moveTask` are about **controlling a display**, not about operating the
user's apps, and this capability had a real gap without them.

原先和 Mika 的音频静音、剪贴板处理一起被列为「未采纳」，这是错的——`finishDisplay` 与 `moveTask` 是
**控制虚拟屏**，不是操作「用户自己的应用」，缺了它们这里有个真实缺口。

The gap: every display here is created with `FLAG_DESTROY_CONTENT_ON_REMOVAL` (needed, because a
released display that leaves its apps running leaks them onto a display nobody owns). So `destroy`
**destroys everything on the display**. A caller done with a display but wanting one of its apps to
survive had no way to say so.

缺口是：这里的屏一律带 `FLAG_DESTROY_CONTENT_ON_REMOVAL`（必需——释放后还留着 app 会泄漏到没人拥有的
屏上）。所以 `destroy` **销毁屏上一切**。调用方想「用完这块屏、但让其中一个 app 活着」无从表达。

`virtdisp finish <id> --keep <pkg>[,...] [--to <displayId>]` moves the named packages first, waits
for them to actually leave, then releases. Measured:

```
finish -> {"ok":true,"moved":[{"package":"com.android.settings","taskId":7025,
           "via":"activity-task-manager"}],"to":0,"destroyed":{"ok":true}}
after finish: settings task=(com.android.settings, 0)   (was on 862)
```

`moveRootTaskToDisplay` is the operation; `am display move-stack` is the fallback, because this
device's `ActivityTaskManager.getService()` is absent (the same reason `launch` falls back to `am`).

**It refuses rather than releasing** when a kept package is not on the display or does not leave in
time. Releasing anyway would destroy the very app the caller asked to keep, and the reply would look
like success — the same class of mistake as a tree read that returns the wrong display.

**若保不住的包不在屏上或没及时离开，它会拒绝而不是照旧释放。** 否则释放会毁掉调用方想保住的 app，而回复
看起来是成功的——和「读错屏的树」同一类错误。

### `tasks`: the read an app cannot do / `tasks`：app 做不到的那个读

`virtdisp tasks` lists every running task with its display. This exists because the first version of
the `finish` test measured the result from the **app** side with `getRunningTasks`, saw the app
missing, and reported that `finish` had destroyed it. `pidof com.android.settings` said otherwise: the
app was alive. Since Android 5 an app-uid `getRunningTasks` returns only the caller's own tasks, so an
app-side check answers "gone" for anything that is running fine.

`virtdisp tasks` 列出每个运行中的任务及其所在屏。这一条来自实测教训：`finish` 的第一版测试用 **app 侧**
的 `getRunningTasks` 测结果，看到 app 不见了，于是报「`finish` 把它毁了」。而 `pidof` 说 app 活着。
Android 5 起 app uid 的 `getRunningTasks` 只返回调用方自己的任务，所以 app 侧检查对任何正常运行的东西
都回答「没了」。

Only the privileged process can answer it, which makes it worth having as an operation rather than a
test helper. Mika splits the same information across `displayOfTask` / `topTaskId` / `packageOfTask`;
one list is cheaper to reason about than three lookups.

只有特权进程能回答，所以它值得是一个操作而非测试辅助。Mika 把同样的信息拆在 `displayOfTask` /
`topTaskId` / `packageOfTask` 三个调用里；一个列表比三次查询更好推理。
#### D7.11 Adopted from the references: `observe`, launch verification / 从两个参考实现采纳的

**`observe` — one call that answers "what is on this display".** dsh-Go's `observe` returns the
foreground package, orientation, screenshot and tree together; Mika exposes `topTaskId` /
`topActivity` / `displayOfTask` separately. The combined form wins for a reason that is not
convenience: the fields are read at **one instant**. Four separate calls can straddle an activity
transition and disagree, and then the caller has to guess which answer was right. Measured reply:

**`observe`——一次调用回答「这块屏上现在是什么」。** dsh-Go 的 `observe` 一并返回前台包、方向、截图和树；
Mika 则把 `topTaskId`/`topActivity` 拆开。合并形式胜出的理由不是省事，而是**同一瞬间**读取：四次分开
的调用可能跨过一次 Activity 切换而互相矛盾，调用方只能猜哪个对。

```json
{"ok":true,"logicalId":"641","rotation":0,"width":720,"height":1280,"portrait":true,
 "topPackage":"com.android.settings",
 "topActivity":"com.android.settings.homepage.SettingsHomepageActivity","taskId":6632,
 "package":"com.android.settings","windows":[...]}
```

The foreground package comes from the **task stack**, not the accessibility tree. That distinction
matters: the tree is the thing that is empty while an app starts, so using it to answer "did the
launch land" reports failure for a launch that is merely early.

前台包取自**任务栈**而非无障碍树。这个区别重要：树正是那个「应用还在启动时为空」的东西，用它回答
「启动落地了吗」会把「还早」报成失败。

**`launch` now verifies it landed.** It used to report `via` and nothing else — which meant a
`pending-intent` launch that put **zero windows** on the display reported success (measured earlier
in this change). It now polls the task stack, and a launch that does not arrive is an error that says
what is actually in front:

**`launch` 现在验证是否真的落地。** 以前只报 `via`，于是「`pending-intent` 在屏上放了零个窗口」也报成功
（本变更早先实测过）。现在轮询任务栈，没落地就是错误，并说明当前前台是谁：

```json
{"ok":false,"via":"am-start-display",
 "error":"launch was accepted via am-start-display but com.android.settings did not reach the
          foreground within 4000 ms (foreground is com.bbk.calendar)"}
```

**Keep-awake moved from a timer to a poke inside `observe`.** The background-timer version worked in
isolation but broke three unrelated tests: a `TimerTask` adapter outlives the scope that created it,
and Rhino names adapters `adapter1` from a per-scope counter, so the next scope asked for a different
class under the same name and ART resolved whichever dex it saw first. Measured: with the timer
enabled, three tests failed with an unrelated `ClassCastException`; disabled, all three passed. So
the poke happens **inside** `observe`, whose lifetime is one call, and the reply carries `poked` /
`pokeDueMs` so a caller that polls naturally keeps the display awake.

**keep-awake 从定时器改成 `observe` 内的一次 poke。** 定时器版本单独跑正常，但破坏三个无关测试：
`TimerTask` adapter 活过了创建它的 scope，而 Rhino 用 per-scope 计数器命名 `adapter1`，于是下一个
scope 用同名要了一个不同的类，ART 解析到先出现的 dex。实测：开着定时器三个测试以一个无关的
`ClassCastException` 失败，关掉全过。所以 poke 放在 **`observe` 内部**，生命周期就是一次调用；回复带
`poked`/`pokeDueMs`，调用方只要轮询就自然保活。

**Adopted after all:** `finishDisplay` / `moveTask` — see D7.12. The first pass put them in this list
by grouping them with Mika's audio and clipboard operations, which was wrong: they control a display,
not the user's apps, and without them there was no way to release a display while keeping one app.

**仍然未采纳：** Mika 的音频静音 / 剪贴板保存还原 / 锁屏与凭据输入，以及 dsh-Go 的 gate-probe。它们的
共同点是**操作设备或用户自己的应用**——静音某个包的音频、覆盖并还原用户剪贴板、在锁屏上代输入凭据——而
本能力只创建和控制自己拥有的显示。理由逐条见 D7.13。

**先把 `finishDisplay`/`moveTask` 移出这个列表：** 第一版把它们和音频、剪贴板归在一起是错的——它们控制
的是显示，不是用户的应用；缺了它们就没有「释放显示但保留一个 app」的路子。见 D7.12。
#### D7.13 What Mika's clipboard and keyguard operations actually do / Mika 的剪贴板与锁屏操作到底是什么

Worth stating precisely, because "clipboard" and "keyguard" sound like small utilities and are not.

值得说清楚，因为「剪贴板」和「锁屏」听起来像小工具，其实不是。

**Clipboard is save-replace-restore, not read/write.** `setClipText(text)` first *saves* whatever the
user had, refusing outright (`CLIP_UNREADABLE`) when it cannot read it — because "read returned empty"
and "there is content but reading was silently blocked" are indistinguishable, and overwriting without
a readable backup cannot be undone. Then it writes, suppressing the system's clipboard preview overlay
so the text is typed rather than seen. `restoreClip()` puts the original back, or clears the clipboard
if it was empty, and **leaves it alone** if the user has since replaced it with something of their own.

**剪贴板是「保存-覆盖-还原」，不是读写。** `setClipText(text)` 先把用户原有的内容**存下来**，读不到就直接
拒绝（`CLIP_UNREADABLE`）——因为「读到空」和「有内容但读取被静默拦截」无法区分，没有可读备份的覆盖无法
撤销。然后写入，并抑制系统的剪贴板预览浮层，让文字是「输入进去的」而不是「被看见的」。`restoreClip()`
把原内容放回，原本为空则清空；若用户期间自己换过内容，则**不动它**。

**Keyguard is credential injection, and it is the one thing here that touches secrets.**
`enterDeviceCredential(kind, bytes)` types the device PIN/password/pattern into the lock screen so the
device can be used without a human. The care taken is the point: the credential never enters a command
line, the clipboard, a screenshot or a log; every key goes only to **SystemUI's focused window**, and
the system refuses the injection when any other window is above the lock screen (an incoming call, a
full-screen notification) — so a key can never land in an app instead of the keyguard. Bytes and chars
are zeroed in a `finally`.

**锁屏是「凭据注入」，也是这里唯一会碰秘密的东西。** `enterDeviceCredential(kind, bytes)` 把设备
PIN/密码/图案打进锁屏，让设备无需人手即可使用。真正的重点是那份谨慎：凭据从不进命令行、剪贴板、截图或
日志；每个按键只投给 **SystemUI 的焦点窗口**，而锁屏之上有其它窗口（来电、全屏通知）时系统会拒绝注入——
所以按键不可能落到 app 而不是锁屏。字节与字符在 `finally` 里清零。

**To answer the obvious question directly: it is *automatic unlocking*, not *raising the unlock
screen*.** There are two different things a caller might want, and Mika only implements the second:

**直接回答那个显然的问题：这是「自动解锁」，不是「拉起解锁界面」。** 调用方可能想要的是两件不同的事，
Mika 只实现了第二件：

| what | who does it | requires the credential |
|---|---|---|
| show the lock screen so a human can unlock | `wm dismiss-keyguard` is the *opposite* (it dismisses) ; simply waking the device shows it | no |
| unlock it without a human | `enterDeviceCredential` types the PIN/password/pattern | **yes** |

The second is what Mika built, and it is why the care around it is so specific: it drives the
keyguard's own input field as SystemUI, so a wrong or partial credential leaves the device locked
exactly as before, and any key that would have gone anywhere else is refused by the system rather
than delivered. `savedClipText()` / the clipboard trio above exist for the same product reason — an
agent driving the user's own phone needs to type into apps without leaving the user's clipboard
changed.

第二件才是 Mika 做的，也解释了为什么它周围的谨慎如此具体：它是以 SystemUI 身份驱动锁屏自己的输入框，
所以错误或不完整的凭据只会让设备保持原样锁定，而任何本该落到别处的按键会被系统拒绝而不是投递。

Note that `wakeDevice` / `dismissDeviceKeyguard` are **not** credential operations: `dismiss` is
`wm dismiss-keyguard`, which only helps when there is no secure lock (with a PIN it just shows the
prompt). That is the milder, credential-free variant, and it is still out of scope here for the same
reason as the rest: this capability owns displays, and the device the user is holding is not one of
them.

注意 `wakeDevice` / `dismissDeviceKeyguard` **不是**凭据操作：`dismiss` 就是 `wm dismiss-keyguard`，
只在没有安全锁时有意义（有 PIN 时它只是把输入界面显示出来）。这是不含凭据的较温和变体，但仍然不在本能力
范围内，理由与其余几条相同：本能力拥有的是显示，而用户手上那台设备不是。

**Where the credential comes from: the user typed it into Mika's own settings screen.** It is not
derived from the lock screen, not reconstructed from anything the system exposes, and not read back
out of the keystore. Mika stores it itself:

**凭据从哪来：用户自己敲进 Mika 的设置页。** 它不是从锁屏推导出来的、不是从系统暴露的任何东西重建的、
也不是从 keystore 里读回来的。Mika 自己存：

| step | what happens |
|---|---|
| the user enters it | on the phone, in Mika's settings, choosing PIN or Password |
| validation | `DeviceCredential.valid`: PIN 4–16 digits, Password 4–64 printable ASCII |
| storage | written to `device-access.bin`, **encrypted**, atomically (temp file + rename) |
| read | decrypted on demand into a `CharArray`, used, then zeroed |
| never | logged, put in a command line, sent off the device, or returned in `toString` |

| 步骤 | 发生什么 |
|---|---|
| 用户输入 | 在手机上、Mika 的设置里，选 PIN 或 Password |
| 校验 | `DeviceCredential.valid`：PIN 4–16 位数字，Password 4–64 位可打印 ASCII |
| 存储 | 写入 `device-access.bin`，**加密**，原子写（临时文件 + rename） |
| 读取 | 按需解密成 `CharArray`，用完清零 |
| 从不 | 记日志、进命令行、传出设备、或出现在 `toString` 里 |

The store keeps only non-secret state in memory (`enabled`, `kind`, `blocked`, `revision`) and never
caches the decrypted value; `credential()` decrypts fresh each time. The `revision` exists so a
credential change invalidates a pending attempt: `beginAttempt` records the revision, and a stale
attempt whose revision no longer matches is refused rather than retried.

存储在内存里只保留非秘密状态（`enabled`/`kind`/`blocked`/`revision`），从不缓存解密后的值；
`credential()` 每次都重新解密。`revision` 的存在是为了让凭据变更作废待执行的尝试：`beginAttempt` 记录
revision，之后 revision 不匹配的旧尝试会被拒绝而不是重试。

So the honest summary: **it is a stored secret the user hands over once**, with the surrounding care
being about minimizing where it can leak. That is precisely why it is not something to add
casually — it turns an app into a holder of the device's unlock credential.

所以要诚实地说：**这是用户一次性交出来、被保存下来的秘密**，周围的谨慎都在于尽量减少它可能泄漏的地方。
这恰恰是它不该被顺手加上的原因——它把一个 app 变成设备解锁凭据的持有者。

**Neither belongs here.** This capability creates displays it owns; it does not drive the device the
user is holding. Injecting a device credential is a fundamentally different authority from placing a
window on a display this project created, and having it available would make the whole capability
requestable for a purpose it was never scoped for. `wakeDevice` / `dismissDeviceKeyguard` are the same
category, one step milder.

**两者都不属于这里。** 本能力创建自己拥有的显示，不驱动用户手上的那台设备。注入设备凭据与「在本项目
创建的显示上放一个窗口」是根本不同的权限，把它放进来会让整个能力可以被请求去做它从未被划定的用途。
`wakeDevice`/`dismissDeviceKeyguard` 属同一类，只是轻一档。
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
