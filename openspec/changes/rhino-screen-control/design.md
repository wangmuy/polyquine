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

#### D7.2 What is actually reachable / 实际可达的东西

The device's own `uiautomator` gets its engine from the same framework classes a privileged process can
reflect. Its dex contains:

设备自带的 `uiautomator` 用的就是特权进程能反射到的框架类。它的 dex 里有：

```
com/android/uiautomator/core/UiAutomationShellWrapper     connect / disconnect / getUiAutomation
                                                          getWindowsOnAllDisplays  <-- 关键
com/android/uiautomator/core/AccessibilityNodeInfoDumper  节点树序列化
android/app/UiAutomationConnection                        公开类，IUiAutomationConnection 的实例
android/app/IUiAutomationConnection                       公开 AIDL
```

So the chain is:

```
new UiAutomationConnection()                       // 公开 API
  + UiAutomationShellWrapper.connect()             // @hide，反射
  -> UiAutomation                                  // 公开对象
  -> getWindowsOnAllDisplays()  : SparseArray<AccessibilityWindowInfo>
  -> window.getDisplayId()      -> 选中目标 display       (API 30+)
  -> window.getRoot()           -> AccessibilityNodeInfo
  -> 自行序列化成 XML（与 uiautomator 同形）
```

Two of those steps are `@hide`, which is why this is reflection rather than an API call. That is a
real risk, dealt with in D7.4.

其中两步是 `@hide`，所以这是反射而不是 API 调用。这是真实风险，见 D7.4。

#### D7.3 The XML must match `uiautomator`'s shape / XML 必须与 uiautomator 同形

`uiautomator` uses `AccessibilityNodeInfoDumper`, which emits `class` / `text` / `content-desc` /
`clickable` / `scrollable` / `enabled` / `bounds` on `<node>` inside `<hierarchy rotation="N">`. A
caller that already parses `uiautomator dump` output must be able to parse this one, or every consumer
needs two parsers. So the serializer is written by hand, not invented:

`uiautomator` 用 `AccessibilityNodeInfoDumper`，在 `<hierarchy rotation="N">` 里的 `<node>` 上输出
`class` / `text` / `content-desc` / `clickable` / `scrollable` / `enabled` / `bounds`。已经解析
`uiautomator dump` 输出的调用方必须也能解析这份，否则每个消费方都要两套解析器。所以序列化是照着写，
不是自己发明。

Depth-capped at 80 like `uiautomator` does, because a pathological tree would otherwise exhaust the
stack inside a callback — and a stack overflow there takes the privileged process down, killing every
display it owns.

深度上限 80，与 `uiautomator` 一致，因为病态的树会在回调里耗尽栈——而栈溢出会带走特权进程，连带杀掉它
持有的所有屏。

#### D7.4 What can fail, and what it must look like / 可能怎么失败，以及失败该长什么样

| Failure | Symptom without care | Required behaviour |
|---|---|---|
| `@hide` class renamed on some Android version | `NoSuchMethodException` swallowed → empty tree | report unavailable **with the class name that was not found** |
| Connection refused (another UiAutomation active) | empty tree | report "another automation client is active" |
| Display has nothing on it | empty tree | report "no active window on display N", not a blank hierarchy |
| Serializer hits a node type it mishandles | partial XML | still return what it walked, and mark it `truncated: true` |

The distinction that matters throughout: **an empty tree and an unreadable tree must not look the
same.** A caller that gets `{}` cannot tell "the screen is blank" from "this build cannot read it", and
the second one is a bug report while the first is a normal screen.

贯穿始终的关键区分：**空树与读不了的树不能长得一样。** 拿到 `{}` 的调用方分不清「屏是空的」和
「这个构建读不了」，而后者是 bug 报告、前者是正常屏。

#### D7.5 Scope: this is `virtdisp`'s operation only / 范围：只属于 virtdisp

`screenops tree` already delegates here (D4). This design does **not** add a second path in
`screenops`: two implementations of the same read would drift, and the delegating call already reports
`path: "delegated"` so a caller knows which one answered.

`screenops tree` 已经委托到这里（D4）。本设计**不**在 `screenops` 里加第二条路径：同一读取的两份实现
会漂移，而委托调用已经报告 `path: "delegated"`，调用方知道是谁答的。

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

- **[D7 depends on two `@hide` symbols staying put]** → `UiAutomationConnection` and
  `UiAutomationShellWrapper.connect` are not API. A build that renames them breaks the read, and the
  requirement is to fail with the missing class name rather than an empty tree. The alternative —
  writing a screen reader from scratch — is not available: `AccessibilityService` cannot address a
  display.
  / **[D7 依赖两个 `@hide` 符号不变]** → `UiAutomationConnection` 与
  `UiAutomationShellWrapper.connect` 不是 API。改名的构建会让该读取失效，而要求是带上缺失的类名失败，
  而不是返回空树。另一条路——自己写读屏器——不存在：`AccessibilityService` 无法指定 display。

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
