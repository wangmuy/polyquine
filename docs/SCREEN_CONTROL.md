# Screen control / 屏幕控制

Two capabilities, deliberately **not** tied together:

两个能力，刻意**不**互相绑定：

| | `screenops` | `virtdisp` |
|---|---|---|
| What it does / 做什么 | operate on **any** display by id / 按 id 操作**任意** display | create and own a **virtual** display / 创建并持有**虚拟**屏 |
| Needs privilege / 需要特权 | no, it degrades / 否，会降级 | **yes** / **是** |
| Needs Shizuku / 需要 Shizuku | no / 否 | yes / 是 |
| App / 应用 | `rhinoapp-src/screenops/` | `rhinoapp-src/virtdisp/` |
| CLI | `screenops` | `virtdisp` |

`screenops` can operate on a display `virtdisp` created, and `virtdisp` is useful to a caller that
never touches `screenops`. Neither declares the other in `polyapp.json`.

`screenops` 可以操作 `virtdisp` 创建的屏；`virtdisp` 对从不碰 `screenops` 的调用方也有用。
两者都不在 `polyapp.json` 里声明对方。

---

## Why privilege is unavoidable / 为什么绕不开特权

Measured on the target device, every permission `createVirtualDisplay` needs is signature-level:

在目标机上实测，`createVirtualDisplay` 需要的权限全部是 signature 级：

```
CAPTURE_VIDEO_OUTPUT     prot=signature
ADD_TRUSTED_DISPLAY      prot=signature|role
INTERNAL_SYSTEM_WINDOW   prot=signature|recents
MANAGE_ACTIVITY_TASKS    prot=signature|recents
```

An app uid cannot hold them, so the code that creates a display **must** run as shell or root. That
is why `virtdisp` is not just a library: it needs a privileged process.

普通 app uid 拿不到，所以建屏的代码**必须**以 shell 或 root 运行。这就是 `virtdisp` 不只是一个库的原因。

There is also no shell command to lean on — `cmd display` has no create/add subcommand:

也没有 shell 命令可以借用——`cmd display` 没有 create/add 子命令：

```
$ cmd display help
Display manager commands:
  help / show-notification / set-brightness / ...
  (no create, no add)
```

---

## Two id spaces, and they are not interchangeable / 两套 id，不可互换

This is the single easiest thing to get wrong here.

这是这里最容易搞错的一件事。

```
dumpsys SurfaceFlinger --display-id   ->  Display 4630946650788219011
screencap -d <that>                   ->  works          / 可以
input     -d <that>                   ->  IllegalArgumentException: Invalid display ID
input     -d 0                        ->  works          / 可以
dumpsys display                       ->  DisplayViewport{... displayId=0,
                                            uniqueId='local:4630946650788219011', ...}
```

| Command / 命令 | Wants / 要 |
|---|---|
| `screencap -d` | the **unique id** (19-digit display token) / **unique id**（19 位 display token） |
| `input -d` | the **logical display id** (small index) / **逻辑 display id**（小整数） |
| `uiautomator dump` | nothing — it has **no** `-d` / 什么都不接受——它**没有** `-d` |

**Ids are strings, end to end.** A display token is 19 digits, past `Number.MAX_SAFE_INTEGER`
(`9007199254740991`), so `Number("4630946650788219011")` silently becomes `4630946650788219000` and
every command then refuses it. Measured, and it looks like "the display vanished" rather than "a
number was rounded".

**id 全程是字符串。** display token 是 19 位，超出 `Number.MAX_SAFE_INTEGER`，所以
`Number("4630946650788219011")` 会静默变成 `4630946650788219000`，之后所有命令都拒绝它。实测过，
症状像「屏消失了」而不是「数字被舍入」。

`ScreenOps.displays()` reports both forms per display (`id` and `logicalId`), and each operation
picks the one its command accepts.

`ScreenOps.displays()` 为每个 display 报告两种形式（`id` 与 `logicalId`），每个操作选用它的命令接受的那个。

---

## `screenops` / 屏操作

### Two paths / 两条路径

```
             privileged (rish, any display)      accessibility (physical only)
screencap -d ✓                                   takeScreenshot        ✓ (API 30+)
input     -d ✓                                   dispatchGesture       ✓
uiautomator  ✓ (physical only, no -d)            rootInActiveWindow    ✓
```

Each operation tries privileged first, then accessibility, and the result says which served it:

每个操作先试特权路径，再试无障碍，结果里说明由哪条服务：

```js
{ ok: true,  path: "privileged",    ... }
{ ok: true,  path: "accessibility", ... }
{ ok: false, path: "none", message: "..." }
```

When neither can run, the message names **what is missing** rather than saying "failed":

两条都不行时，消息说明**缺什么**，而不是说「失败」：

```
"no shell privilege, and the accessibility service is not enabled (Settings > Accessibility)"
```

### The rule the fallback must obey / 降级必须遵守的规则

**Never redirect to another display.** The accessibility path reaches only the physical one, so a
request for a virtual display fails:

**绝不重定向到别的屏。** 无障碍路径只触达物理屏，所以虚拟屏的请求直接失败：

```json
{"ok": false, "path": "accessibility",
 "message": "display 1234 requires the privileged path: the accessibility fallback reaches only
             the physical display (4630946650788219011)"}
```

Acting on the user's screen instead is the one failure worse than doing nothing, because it looks
like success while touching something the caller did not name.

在用户屏上动作是唯一比「什么都不做」更糟的失败——它看起来像成功，却碰了调用方没指定的东西。

### The tree gap and delegation / 读树的缺口与委托

**Status / 状态**: `virtdisp tree` is **not implemented yet**; `design.md` §D7 records what it needs.
Until then the operation fails with an explicit reason rather than returning an empty tree.
`virtdisp tree` **尚未实现**；`design.md` §D7 记录了它需要什么。在那之前该操作带明确原因失败，而不是
返回空树。


`uiautomator dump` has no `-d`, so a virtual display's tree cannot be read from the shell. The
privileged process hosting `virtdisp` has `UiAutomation`, so `screenops tree` **delegates** there
when:

`uiautomator dump` 没有 `-d`，所以虚拟屏的树无法从 shell 读。托管 `virtdisp` 的特权进程有
`UiAutomation`，于是 `screenops tree` 在下面条件满足时**委托**给它：

- the display is not physical, **and** / 该 display 不是物理屏，**且**
- the privileged process answers — discovered by a **side-effect-free probe** that reads a
  descriptor file, never starts the process / 特权进程应答——通过**无副作用探测**发现：读一个描述文件，
  **绝不**启动进程

A `tree` on the physical screen must never spawn a privileged process as a side effect.

对物理屏的 `tree` 绝不能以启动特权进程为副作用。

---

## `virtdisp` / 虚拟屏

### Three layers / 三层

```
APK side (generic, screen-agnostic)
  IKeepAlive.aidl           load / unload / invoke / describe / subscribe / unsubscribe
                                                 + destroy() = 16777114
  IKeepAliveCallback.aidl   onEvent (oneway)
  KeepAliveService          hosts a Rhino scope, forwards invoke and events
  UserServiceBinder         the Shizuku bind (Kotlin, because the callback is asynchronous)
        ^  Shizuku.bindUserService  ->  runs as shell/root
        |
app side (the JS an agent can rewrite)
  rhinoapp-src/virtdisp/host/handler.js    exposes create / destroy / list / launch / tree
  rhinoapp-src/virtdisp/lib/Virtdisp.js    the client + the bridge socket server
        ^  socket
        |
CLI (inside the proot sandbox)
  virtdisp create / destroy / list / launch / status
```

### The AIDL contract never changes / AIDL 契约永不改变

Six methods, none of which mention a screen:

六个方法，没有一个提到屏：

```
int    load(jsPath, entryFn, argsJson)
void   unload(handle)
String invoke(handle, method, argsJson)
String describe()
void   subscribe(handle, event, callback)
void   unsubscribe(handle, event, callback)
void   destroy()                      // reserved, id 16777114
```

`invoke(handle, method, json)` is what keeps it generic: the moment `createDisplay` appears in the
contract, the contract is about screens and the next capability needs a new launcher.

`invoke(handle, method, json)` 是保持通用的关键：一旦 `createDisplay` 出现在契约里，契约就是「关于屏」的，
下一个能力就得换启动器。

`destroy() = 16777114` is **required**, not optional: it is the transaction id the Shizuku server
uses to ask the process to stop. Without it, `unbindUserService(..., kill=true)` cannot stop the
process and it lingers. Taken from the upstream demo's `IUserService.aidl`.

`destroy() = 16777114` 是**必需**的：这是 Shizuku server 用来要求进程停止的事务 id。没有它
`unbindUserService(..., kill=true)` 停不掉进程，它会赖着。来自上游 demo 的 `IUserService.aidl`。

### Two traps that cost the most time / 最花时间的两个坑

**1. The bind callback is on the main thread.**

**1. 绑定回调在主线程。**

The first implementation called `bindUserService` and then waited on a latch for
`onServiceConnected`. That deadlocks: the caller is Rhino in `onCreate` — main thread — and so is the
callback. Measured symptom: the privileged process started fine and as root,

第一版调了 `bindUserService` 然后等 latch。这必然死锁：调用方是 `onCreate` 里的 Rhino（主线程），
回调也在主线程。实测症状是：特权进程正常以 root 起来了，

```
root  10758  io.github.wangmuy.polyquine:virtdisp
ShizukuServiceStarter: starting service .../KeepAliveService
ShizukuServiceStarter: send binder to moe.shizuku.privileged.api in user 0
```

…and then a 15 s timeout with the process alive and no binder. So binding is **asynchronous and
non-blocking**: `request()` returns immediately, and a first call legitimately answers
`{retry: true}`.

……然后 15 秒超时，进程活着但没有 binder。所以绑定是**异步非阻塞**的：`request()` 立刻返回，首次调用
合法地返回 `{retry: true}`。

**2. `android:process` on the service breaks it.**

**2. 在 service 上写 `android:process` 会破坏它。**

Shizuku starts the component itself in the process it creates. Giving the manifest its own
`android:process=":virtdisp"` made Android try to start that process under the app uid first, and
`onServiceConnected` then never fired. The process name comes from
`UserServiceArgs.processNameSuffix` instead.

Shizuku 自己在它创建的进程里启动组件。在 manifest 里写 `android:process=":virtdisp"` 会让 Android 先以
app uid 尝试启动那个进程，于是 `onServiceConnected` 再也不回调。进程名应来自
`UserServiceArgs.processNameSuffix`。

### The handler runs as root / handler 以 root 运行

Verified on device:

真机验证：

```
KeepAlive/handler.js: [virtdisp] ready (uid=0)
KeepAliveService: load: handle=1 path=.../virtdisp/host/handler.js entry=main
                     operations=[tree, create, destroy, launch, list]
```

And it really creates a display:

而且真的建出了屏：

```json
{"id": "virtual:io.github.wangmuy.polyquine,0,polyquine-virtdisp,0",
 "logicalId": "2", "width": 540, "height": 960}
```

### The security surface, stated plainly / 明说安全面

**The file that runs in the privileged process is one an agent can rewrite. On this device that
process is uid 0.**

**特权进程里跑的文件是 agent 可改写的。本机那个进程是 uid 0。**

This is a deliberate consequence of the project's premise (apps are data), not an oversight. The
existing `rish` already gives an agent shell commands; this widens the surface from "commands an
agent constructs" to "code an agent rewrites". Two mitigations were considered and **deferred**:

这是项目前提（app 即数据）的有意结果，不是疏忽。现有的 `rish` 已经给了 agent shell 命令；这里把面从
「agent 构造的命令」扩大为「agent 可改写的代码」。两个缓解手段考虑过并**推迟**：

- split the privileged path into "Java default + JS opt-in", behind the same AIDL — the contract
  already permits it without a change
- a script allowlist, or a signature-level permission on the bridge socket

- 把特权路径分成「Java 默认 + JS 显式开启」，同一份 AIDL 背后——契约已经允许，不需要改
- 脚本白名单，或给 bridge socket 加 signature 级权限

Until then: **treat anything that can write `files/polyapps/virtdisp/host/handler.js` as root.**

在那之前：**把任何能写 `files/polyapps/virtdisp/host/handler.js` 的东西当作 root。**

---

## CLI / 命令行

Both print one JSON object on stdout.

两者都在 stdout 打印一个 JSON 对象。

```
screenops displays                        list display ids / 列出 display id
screenops tree     --display <id>         view hierarchy as XML / 视图树
screenops capture  --display <id> [--out <file>]
screenops tap      --display <id> <x> <y>
screenops swipe    --display <id> <x1> <y1> <x2> <y2> [--ms <n>]
screenops text     --display <id> <text>
screenops key      --display <id> <back|home|recents|notifications|enter|...>

virtdisp create  [--width N] [--height N] [--dpi N] [--name S]
virtdisp destroy <id>
virtdisp list
virtdisp launch  <id> --package <pkg> [--activity <cls>]
virtdisp status
```

Exit codes / 退出码:

```
0    ran / 已执行
1    ran and failed / 执行但失败
2    bad usage / 用法错误
125  no such display / 无此 display
126  privileged path unreachable / 特权路径不可达
127  still starting, retry / 正在启动，稍后重试
```

### `screenops` is hybrid / `screenops` 是混合的

Most operations are one shell command, so they run directly through `rish` — no app round trip.
`tree` on a virtual display is the exception, because only `UiAutomation` can read it.

多数操作就是一条 shell 命令，所以直接经 `rish` 跑，不绕 app。虚拟屏的 `tree` 是例外，因为只有
`UiAutomation` 能读。

### `virtdisp` talks to the app / `virtdisp` 与 app 通信

It **cannot** create a display itself (see "Why privilege is unavoidable"), so it sends a JSON
request to a socket the app's `Virtdisp.js` serves. The transport is the **abstract namespace**
(`@polyquine-virtdisp`), with a filesystem socket under `proot_home/bridge/` as a second attempt.

它**不能**自己建屏（见「为什么绕不开特权」），所以把 JSON 请求发到 app 的 `Virtdisp.js` 提供的
socket。传输用 **abstract namespace**（`@polyquine-virtdisp`），第二选择是
`proot_home/bridge/` 下的文件 socket。

**The transport reason is measured**: `LocalServerSocket(String)` binds in the **abstract**
namespace on Android and creates **no file node** — the bridge directory stayed empty while the
server logged that it was listening. A filesystem-only check therefore always says "missing".

**这个选择是实测出来的**：`LocalServerSocket(String)` 在 Android 上绑定 **abstract** namespace 且
**不产生文件节点**——服务端记录「listening」时 bridge 目录是空的。只查文件系统的检查因此永远说「没有」。

**The socket is per-uid.** Connecting from a different uid (`adb shell`, uid 0) is refused by
SELinux even though `/proc/net/unix` shows `@polyquine-virtdisp`. Run the CLI **inside the proot
sandbox**, where it has the app's uid — that is where it is meant to run anyway.

**socket 是 per-uid 的。** 从别的 uid（`adb shell`，uid 0）连接会被 SELinux 拒绝，尽管
`/proc/net/unix` 里能看到 `@polyquine-virtdisp`。CLI 要在 **proot 沙箱内**运行，那里才是它的目标环境。

---

## Verifying / 验证

On device / 真机:

```
adb shell am instrument -w -e class io.github.wangmuy.polyquine.ScreenOpsJsTest \
    io.github.wangmuy.polyquine.test/androidx.test.runner.AndroidJUnitRunner
adb shell am instrument -w -e class io.github.wangmuy.polyquine.ScreenOpsDeviceTest ...
adb shell am instrument -w -e class io.github.wangmuy.polyquine.KeepAliveServiceTest ...
adb shell am instrument -w -e class io.github.wangmuy.polyquine.VirtdispPrivilegedTest ...
```

`VirtdispPrivilegedTest` **skips** (returns early with a log line) when Shizuku is not running: a red
test on a machine without Shizuku says nothing about the code, and a silently passing one says less.
Its assertions on `uid` are the point — an app-uid process would pass everything else and still be
unable to create a display.

`VirtdispPrivilegedTest` 在 Shizuku 未运行时**跳过**（打一行日志后返回）：在没有 Shizuku 的机器上测试
变红说明不了代码问题，静默通过说明的更少。它对 `uid` 的断言是关键——app uid 的进程能通过其他所有断言，
却仍然建不了屏。

⚠️ The cached-app freezer applies: during a full run, `am start` the app periodically, or the process
freezes and looks like a hang rather than a failure.

⚠️ 会撞上 cached-app freezer：跑全量时要周期性 `am start`，否则进程冻结，表现得像卡死而不是失败。

---

## `virtdisp tree`: what it needs / 读虚拟屏的树需要什么

Design: `openspec/changes/rhino-screen-control/design.md` §D7.

设计见 `openspec/changes/rhino-screen-control/design.md` §D7。

### Nothing cheaper works / 没有更省的办法

| Candidate | Why not |
|---|---|
| `uiautomator dump -d` | the flag does not exist — `dump [--verbose][file][--compressed]` |
| `screencap` + OCR | wrong shape: a caller needs node identity and bounds, not pixels |
| `AccessibilityService.rootInActiveWindow` | reads the **default** display; can be non-null and describe the wrong screen |
| `dumpsys window` | lists windows, no hierarchy, no bounds |

The third row is the trap: it would "work" and answer about the **user's** screen.

第三行是陷阱：它会「能用」，然后回答的是**用户**那块屏。

### The chain / 链路

The device's own `uiautomator` gets its engine from framework classes a privileged process can reflect.
Its dex contains `UiAutomationShellWrapper` and `AccessibilityNodeInfoDumper`, and the symbol
`getWindowsOnAllDisplays`.

设备自带的 `uiautomator` 用的就是特权进程能反射到的框架类。它的 dex 里有 `UiAutomationShellWrapper`
与 `AccessibilityNodeInfoDumper`，以及 `getWindowsOnAllDisplays`。

```
new android.app.UiAutomationConnection()               public class
  + UiAutomationShellWrapper.connect()                 @hide, reflection
  -> android.app.UiAutomation
  -> getWindowsOnAllDisplays() : SparseArray<AccessibilityWindowInfo>
  -> window.getDisplayId()  -> pick the target            API 30+
  -> window.getRoot()       -> AccessibilityNodeInfo
  -> serialize to the same XML uiautomator emits
```

Two of those steps are `@hide`, which is the real risk: a build that renames them breaks the read. The
requirement is therefore to fail **with the missing class name**, not with an empty tree.

其中两步是 `@hide`，这是真实风险：改名的构建会让读取失效。所以要求是**带上缺失的类名**失败，而不是
返回空树。

### The distinction that matters / 关键区分

**An empty tree and an unreadable tree must not look the same.**

**空树与读不了的树不能长得一样。**

A caller that gets `{}` cannot tell "the screen is blank" from "this build cannot read it". The first is
a normal screen; the second is a bug report. So every failure names its cause, and a display with nothing
on it says so in words.

拿到 `{}` 的调用方分不清「屏是空的」与「这个构建读不了」。前者是正常屏，后者是 bug 报告。所以每个失败
都说明原因，而空屏用文字讲清楚。
