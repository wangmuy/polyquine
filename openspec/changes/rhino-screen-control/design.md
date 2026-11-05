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

The last row matters for the risk discussion in §Risks, not for feasibility: `UserService` runs as
whatever the backend is, so on this device it is uid 0.

最后一行影响 §风险，不影响可行性：`UserService` 的身份由后端决定，本机是 uid 0。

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

### D6. Naming: `virtdisp` for the command, full words for directories

The command is short because an agent types it constantly; directories are spelled out because they are
read rarely. `virtdisp` matches the `VIRTUAL_DISPLAY_*` constants people already know, and is
unambiguous — `displays` would imply it manages the physical screen too, which it does not.

命令取短是因为 agent 会频繁输入；目录全拼是因为很少读。`virtdisp` 与人们已知的 `VIRTUAL_DISPLAY_*`
常量一致，且没有歧义——`displays` 会让人以为它也管理物理屏，而它不。

## Risks / Trade-offs

- **[The privileged process runs JS, so the privileged surface is agent-writable]** → On this device
  that surface is uid 0. `rish` already gives agents shell commands; this widens it from "commands an
  agent constructs" to "code an agent rewrites". Not mitigated in this change — recorded, and the
  delayed mitigation is a Java-default/JS-opt-in split behind the same AIDL, which D3 already makes
  possible without a contract change.
  / **[特权进程跑 JS，所以特权面可被 agent 改写]** → 本机该面是 uid 0。`rish` 已经给了 agent shell
  命令；这里把面从「agent 构造的命令」扩大为「agent 可改写的代码」。本变更不缓解——只记录，推迟的缓解
  是同一 AIDL 背后的「Java 默认 / JS 显式开启」分级，D3 已使那不需要改契约。

- **[`uiautomator dump` cannot read a virtual display]** → Delegation (D4) covers it when `virtdisp` is
  present; without it, `tree` on a virtual display fails with a message saying so, rather than
  returning the physical screen's tree.
  / **[`uiautomator dump` 读不了虚拟屏]** → `virtdisp` 在场时由委托（D4）覆盖；不在场时虚拟屏的
  `tree` 失败并说明原因，而不是返回物理屏的树。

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

- **[`AGENTS.md` is at its size limit]** → 65535/65536 bytes. Implementing this needs that file trimmed
  first; the new detail goes to `docs/SCREEN_CONTROL.md`.
  / **[`AGENTS.md` 已到大小上限]** → 65535/65536 字节。实施前需先精简该文件；新细节放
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
