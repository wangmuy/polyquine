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

**Accessibility is tried first**, then the privileged path, and the result says which served it:

**先试无障碍**，再试特权路径，结果里说明由哪条服务：

```js
{ ok: true,  path: "accessibility", ... }
{ ok: true,  path: "privileged",    ... }
{ ok: false, message: "needs either the accessibility service (...) or rish (...)" }
```

The order is not arbitrary. The accessibility route needs **no privilege**, while the privileged route needs an
authorization the user may not have given. Trying `rish` first means every call on an unprivileged device spends
a failure before succeeding, and a caller that reads only the first reply sees a failure.

顺序不是随意的。无障碍不需要任何特权，而特权路径需要用户可能没给的授权。先试 `rish` 意味着无特权的设备上每次
调用都先失败一次，而只读第一个回复的调用方看到的就是失败。

`key` is the exception, and per code rather than per backend: the four global actions go to the service,
everything else to `rish`, because `dispatchGesture` cannot send a `KeyEvent` — asking it about `KEYCODE_A` would
be a round trip whose only possible answer is "cannot".

`key` 是例外，且按 key 而非按后端分流：四个全局动作走服务，其余走 `rish`。

When neither can run, the message names **what is missing** rather than saying "failed":

两条都不行时，消息说明**缺什么**，而不是说「失败」：

```
"needs either the accessibility service (Settings > Accessibility > Polyquine) or rish (Shizuku authorized)"
```

Naming only one of them sends the user to change the wrong setting: "no shell privilege" cannot be fixed by
enabling the service, and "service not enabled" cannot be fixed by authorizing Shizuku.

只点名一个会把用户引去改错的设置项。

### The one-time toggle, and why it cannot be automated

An `AccessibilityService` must be enabled by the user in Settings. There is no API to do it, by design — the
service can read every screen, so the grant is deliberately not something an app can take for itself.

`AccessibilityService` 必须由用户在设置里启用。没有 API 可以代做，这是刻意的：它能读每一屏，所以这个授权不是
app 能自己拿的。

What the service may do, and what it may not:

| | accessibility | notes |
|---|---|---|
| capture | ✓ API 30+ | `takeScreenshot`; protected windows report `secure`, never a black file |
| tap / swipe / long-press | ✓ | `dispatchGesture`; **a non-default display needs API 30+** (`setDisplayId`) |
| back / home / recents / notifications | ✓ | `performGlobalAction` |
| arbitrary key code | ✗ | `dispatchGesture` sends a touch path, not a `KeyEvent` → needs `input keyevent` |
| hierarchy | ✓ default display | `rootInActiveWindow`; a virtual display still needs the `virtdisp` delegation |
| set text | ✓ | `ACTION_SET_TEXT`; refuses when no field has focus |

A gesture the platform **cancelled** is reported as a failure, not as success:

```json
{"ok":false,"reason":"not-delivered","display":99,
 "message":"the platform cancelled the gesture on display 99 (no such display, or nothing to receive it)"}
```

`dispatchGesture` returned `true` for display 99 and `onCancelled` then fired — so `completed`, not the return
value, decides the answer. Measured; a caller reading only `ok` would have believed the tap landed.

**What API 29 cannot do, and how it says so.** Measured on a HUAWEI EML-AL00 (Android 10, API 29):

    capture -> {"ok":false,"reason":"unsupported",
                "message":"takeScreenshot needs API 30; this device is API 29"}
    tap     -> {"ok":true,"path":"accessibility"}                     (default display: fine)
    tap (display 99) -> {"ok":false,"reason":"unsupported-display",
                "message":"aiming a gesture at display 99 needs API 30+ (this device is API 29)"}

`GestureDescription.Builder.setDisplayId` is **API 30+** and is not a link-time error — calling it on 29 throws
`NoSuchMethodError` at runtime, which used to kill the whole gesture before a single point was dispatched. The
service now refuses by name instead, following the same rule as the rest of this document: never silently act on
the default display when a different one was asked for.

**Both refusals used to be reported as "the accessibility service is not enabled".** The service was enabled, bound
and answering `tree` on the same call path; the CLI was discarding the answer and printing a fixed sentence. Every
command that tries the service and then falls back now carries the service's own reason into the message —
`— takeScreenshot needs API 30; this device is API 29` — because a hint that names the wrong cause sends the user to
change a setting that is already correct.

**API 29 上做不到什么，以及它怎么说明。** 实测于 HUAWEI EML-AL00（Android 10 / API 29）：

    capture -> {"ok":false,"reason":"unsupported","message":"takeScreenshot needs API 30; this device is API 29"}
    tap     -> {"ok":true,"path":"accessibility"}                    （默认屏：正常）
    tap (display 99) -> {"ok":false,"reason":"unsupported-display",
                "message":"aiming a gesture at display 99 needs API 30+ (this device is API 29)"}

`GestureDescription.Builder.setDisplayId` 是 **API 30+**，而且是**运行期**的 `NoSuchMethodError` 而非链接期
错误 —— 在 29 上一调用，整个手势在第一个点落下之前就崩了。现在服务按名字拒绝，遵循本文档其余部分同一条
规则：要的是别的屏，就绝不悄悄改成默认屏。

**这两个拒绝原本都被报成「无障碍服务未启用」。** 服务当时是启用、已绑定、并且在同一条调用路径上还能答
`tree`；是 CLI 把答案丢了、换成一句固定文案。现在每条「先试服务、再降级」的命令都会把服务自己的原因带进
消息 —— `— takeScreenshot needs API 30; this device is API 29` —— 因为把原因说错的提示，会让用户去改一个
本来就正确的设置。

被平台取消的手势报失败而非成功 —— `completed` 而不是返回值决定答案。

### Two grants per ROM, and one of them fails silently / 每台 ROM 两个授权，其中一个失败时不出声

Screen control needs **two** grants on a stock device, and they are granted in different places:

| grant | what breaks without it | how it is given |
|---|---|---|
| accessibility service | `tap` / `swipe` / `key` / `capture` / `tree` all refuse | Settings → Accessibility (user only) |
| `SYSTEM_ALERT_WINDOW` | `virtdisp`'s preview and **`webviews`' overlay fail to attach** | Settings → special app access, or `appops set` |
| `ACCESS_CONTENT_PROVIDERS_EXTERNALLY` | the `content call` fallback | `rish` only (uid 0) |

The second one is the trap. Its failure message names neither the permission nor the fix:

```json
{"ok":false,"reason":"attach-failed",
 "message":"android.view.WindowManager$BadTokenException: Unable to add window ... permission denied for window type 2038"}
```

`2038` is `TYPE_APPLICATION_OVERLAY`; "permission denied" is `SYSTEM_ALERT_WINDOW` being `default` rather than
`allow`. Measured on an HONOR ELZ-AN00 (MagicOS 8.0.0, Android 14): `webviews create` failed this way until
`appops set <pkg> SYSTEM_ALERT_WINDOW allow`, after which the same call returned `{"ok":true,...}`. `screenops`
tap/capture were failing on that device for the **other** reason — the accessibility service had simply never been
enabled — and both were resolved without a code change, which is the point: a report of "N capabilities broken"
was two missing grants.

**`appops set` does not work on every ROM.** `allow` took on MagicOS 8 and on HarmonyOS 4.2 and on vivo's Funtouch;
the OPPO refused it (`uid 2000 does not have MANAGE_APP_OPS_MODES`), so the toggle has to be flipped by hand there.
Check the state before diagnosing a failure:

```sh
adb shell appops get <pkg> SYSTEM_ALERT_WINDOW     # want: allow
adb shell dumpsys accessibility | grep capabilities=161
```

The reverse reading matters too: **a missing grant looks like a broken feature**, not like a missing grant. Both
of the failures above produced messages that name their own mechanism (`window type 2038`, `the accessibility
service is not enabled`) and neither names the setting that fixes it.

**每台 ROM 上要两个授权，给的地方还不一样。**

| 授权 | 缺了会怎样 | 怎么给 |
|---|---|---|
| 无障碍服务 | `tap` / `swipe` / `key` / `capture` / `tree` 全部拒绝 | 设置 → 无障碍（只能用户来） |
| `SYSTEM_ALERT_WINDOW` | `virtdisp` 预览与 **`webviews` 的浮窗都挂不上去** | 特殊应用权限，或 `appops set` |
| `ACCESS_CONTENT_PROVIDERS_EXTERNALLY` | `content call` 回退 | 只有 `rish`（uid 0） |

第二个是坑。它的报错既不说权限、也不说怎么修：

```json
{"ok":false,"reason":"attach-failed",
 "message":"android.view.WindowManager$BadTokenException: Unable to add window ... permission denied for window type 2038"}
```

`2038` 是 `TYPE_APPLICATION_OVERLAY`；"permission denied" 就是 `SYSTEM_ALERT_WINDOW` 处于 `default` 而不是
`allow`。在 HONOR ELZ-AN00（MagicOS 8.0.0 / Android 14）上实测：`webviews create` 一直这样失败，直到
`appops set <pkg> SYSTEM_ALERT_WINDOW allow`，之后同一条调用返回 `{"ok":true,...}`。那台机器上 `screenops`
的 tap/capture 是**另一个**原因失败的 —— 无障碍服务压根没启用 —— 两个都不改代码就解决了，这正是重点：
一份「N 个能力坏了」的报告，其实是两个没给的授权。

**`appops set` 不是每台 ROM 都管用。** MagicOS 8、HarmonyOS 4.2、vivo 的 Funtouch 都接受；OPPO 拒绝
（`uid 2000 does not have MANAGE_APP_OPS_MODES`），那里只能手动拨开关。诊断失败前先看状态：

```sh
adb shell appops get <pkg> SYSTEM_ALERT_WINDOW     # 期望: allow
adb shell dumpsys accessibility | grep capabilities=161
```

反过来读同样重要：**缺授权看起来像功能坏了**，不像缺授权。上面两个失败的报错都点出了自己的机制
（`window type 2038`、`the accessibility service is not enabled`），而都没有点出该去改哪个设置。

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

**Status / 状态**: implemented, through a display-scoped `UiAutomation`. (`screenops tree` delegates
here — see below.)
**已实现**，通过按 display 的 `UiAutomation`。（`screenops tree` 委托到这里，见下文。）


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

### The vendor freezer looks exactly like a hang / 厂商 freezer 看起来和卡死一模一样

**English.** vivo's `QuickFrozen` (and the AOSP cached-app freezer it builds on) suspends a backgrounded
process by putting it in a cgroup freezer. A frozen process cannot receive a Binder reply, so a test that is
waiting on one waits forever. The tell is in `ps`:

```
7857  io.github.wangmuy.polyquine        do_freezer_trap   <- the test process, frozen
8433  io.github.wangmuy.polyquine:vd-tree-empty2  do_epoll_wait    <- the service, alive, answering
```

**中文。** vivo 的 `QuickFrozen`（基于 AOSP 的 cached-app freezer）把后台进程放进 cgroup freezer 挂起。
被冻结的进程收不到 Binder 回复，所以等待回复的测试会一直等。判断依据在 `ps` 里（见上）。

**English.** This cost a long time to find because everything upstream says the code worked: the service
logged its final answer (`tree: gave up after 6 attempt(s)`), closed its automation, and the caller simply
never saw it. Killing the service did not help either, because the frozen process was the *test*, not the
service. The same failure has four plausible-looking wrong explanations — Shizuku's Binder, `UiAutomation`
exclusivity, the virtual display, `am instrument` teardown — and it is none of them.

**中文。** 这个坑花了很久，因为上游一切都在说代码是好的：服务把最终答案打进日志
（`tree: gave up after 6 attempt(s)`）、关掉 automation，而调用方就是收不到。杀服务也没用——被冻的是
**测试进程**，不是服务。这个现象有四个看着都合理的错误解释——Shizuku 的 Binder、`UiAutomation` 独占、
虚拟屏、`am instrument` 收尾——一个都不是。

**English.** `VirtdispTreeTest` failed 2 of 6 in a full run and passed individually, which is the shape a
freezer bug always takes: the first test keeps the process busy, the second one waits (`anEmptyDisplay` polls
a blank display for 2 s) and gets suspended mid-wait. Measured with a keep-alive loop:

```
am start 每 4 秒           → OK (6 tests)
不加保活                   → 第一个过，第二个起全部挂起
```

**中文。** `VirtdispTreeTest` 全量跑 2/6 失败、单独跑通过——这是 freezer 问题的典型形状：第一个测试让
进程保持忙碌，第二个在等待中被挂起（`anEmptyDisplay` 要在空屏上轮询 2 秒）。实测：

```
每 4 秒 am start            → OK (6 tests)
不加保活                    → 第一个过，第二个起全部挂起
```

**English.** So any run that drives the privileged path needs a keep-alive:

```sh
# one terminal
while true; do adb shell am start -n io.github.wangmuy.polyquine/.HummerPageActivity; sleep 4; done
# another
adb shell am instrument -w io.github.wangmuy.polyquine.test/androidx.test.runner.AndroidJUnitRunner
```

**中文。** 所以任何驱动特权路径的测试都需要保活：

```sh
# 终端一
while true; do adb shell am start -n io.github.wangmuy.polyquine/.HummerPageActivity; sleep 4; done
# 终端二
adb shell am instrument -w io.github.wangmuy.polyquine.test/androidx.test.runner.AndroidJUnitRunner
```

**English.** This applies to a real device with a vendor power manager. AOSP alone does not freeze
instrumented processes this aggressively, so do not conclude from an AOSP emulator that the tests are fine.

**中文。** 这只在有厂商电源管理的真机上出现。纯 AOSP 不会这样激进地冻结被 instrument 的进程，所以
**不要**用 AOSP 模拟器通过就认为测试没问题。

---

## `virtdisp tree`: how it works / 读虚拟屏的树是怎么做到的

Design: `openspec/changes/rhino-screen-control/design.md` §D7.

设计见 `openspec/changes/rhino-screen-control/design.md` §D7。

### Four things had to be right / 四件事缺一不可

Each of these, on its own, made every read answer zero windows on **every** display — including the
physical one, which is the signature of a client that never connected.

每一点单独都会让所有查询对**所有** display 返回零——包括物理屏，那是「客户端从未连上」的特征。

```
1. connectWithTimeout(flags, 3000), not connect()
      connect() leaves the client at id=-1: created, never connected.

2. setServiceInfo(... FLAG_RETRIEVE_INTERACTIVE_WINDOWS)      <-- the only required item
      without it getWindowsOnAllDisplays() returns an EMPTY map.

3. a bounded retry
      an app launched onto the display needs time to draw: the same call returned [] and then,
      500 ms later, the Settings window at 720x1280.
```

**Which constructor is used does not matter.** Four runs, each with a virtual display carrying a
Settings window:

| constructor | setServiceInfo | window map |
|---|---|---|
| private `(int displayId, Looper, conn)` | yes | `[0, 183]` |
| public `(Context, createDisplayContext)` | yes | `[0, 184]` |
| private | no | `[]` |
| public | no | `[]` |

`getWindowsOnAllDisplays()` returns every display the client may observe, not just the one it is
bound to — so binding to display 0 does not prevent reading display 184. The private form is kept
only because it states the intent directly and skips a `createPackageContext` step.

**构造器用哪个都行。** 四组实测，每次虚拟屏上都有 Settings 窗口：

| 构造器 | `setServiceInfo` | 窗口 map |
|---|---|---|
| 私有 `(int displayId, Looper, conn)` | 有 | `[0, 183]` |
| 公开 `(Context, createDisplayContext)` | 有 | `[0, 184]` |
| 私有 | 无 | `[]` |
| 公开 | 无 | `[]` |

`getWindowsOnAllDisplays()` 返回该客户端可观察的**所有** display，而非它绑定的那一个——所以绑在
display 0 上不影响读 display 184。保留私有形式只是因为它更直接，且省掉一次
`createPackageContext`。

### Why the platform connection and not a proxy / 为什么用平台连接而不是代理

dsh-Go writes `IUiAutomationConnection` with `Proxy.newProxyInstance`. That needs a runtime proxy
class, which on ART means Rhino's `JavaAdapter` path. On **stock** Rhino 1.9.1 that path is broken,
and the earlier note here described it as "produces nothing". That wording was wrong about the
mechanism and is corrected below; the conclusion — use the platform class — still stands for stock
Rhino.

`android.app.UiAutomationConnection` already implements the interface, so the private constructor
takes it directly, with no adapter involved.

dsh-Go 用 `Proxy.newProxyInstance` 写 `IUiAutomationConnection`。那需要运行时生成代理类，在 ART 上
就是 Rhino 的 `JavaAdapter` 路径。**原版** Rhino 1.9.1 上这条路径是坏的，本文原先描述的「什么都不
产生」对机制的判断是错的，下面更正；但「用平台类」这个结论对原版 Rhino 依然成立。平台类已实现该
接口，私有构造器直接接受，全程不涉及 adapter。

#### What actually fails / 真正的失败点

Measured on the device with a stock Rhino 1.9.1 and no embedder hook installed:

实测（设备、原版 Rhino 1.9.1、未安装任何宿主钩子）：

```
java.lang.UnsupportedOperationException: can't load this type of class file
    at java.lang.ClassLoader.defineClass
    at org.mozilla.javascript.DefiningClassLoader.defineClass
    at org.mozilla.javascript.JavaAdapter.loadAdapterClass
    at org.mozilla.javascript.JavaAdapter.getAdapterClass
    at org.mozilla.javascript.JavaAdapter.js_createAdapter
```

So the engine does **not** fall silent, and the failure is **not about `InvocationHandler`**.
`ClassFileWriter` emits a **JVM class file**, and ART refuses to define one. Every adapter is
affected identically — interfaces, abstract classes, and a script handler passed to
`Proxy.newProxyInstance` — because the problem is the bytecode format, not the target type. The
older "silent stop" observation predates this error surfacing; the important part is that the cause
is mechanical and shared by all adapters.

引擎**不是**静默失败，失败也**与 `InvocationHandler` 无关**：`ClassFileWriter` 产出的是 **JVM 字节码**，
ART 拒绝定义它。所有 adapter 一模一样地受影响——接口、抽象类、传给 `Proxy.newProxyInstance` 的脚本
handler——因为问题在字节码格式，不在目标类型。更早观察到的「静默停止」是这条错误尚未浮出的版本；
真正要紧的是：原因机械且所有 adapter 共有。

#### It is fixable, and the current branch fixes it / 它可以修，且当前分支已修

`DexGeneratedClassLoader` (see `DexGeneratedClassLoader.kt`) intercepts the generated bytes through
`SecurityController.createLoader` and converts them with `dx`. With that hook installed the measured
result is a working handler:

`DexGeneratedClassLoader`（见 `DexGeneratedClassLoader.kt`）通过 `SecurityController.createLoader`
拦下生成的字节码并用 `dx` 转换。装上该钩子后实测得到可用的 handler：

```
isIH=true|proxy=proxied
```

The `cordis-es-features` branch of Rhino now does the same conversion **inside the engine**, so an
embedder no longer has to install a hook: `JavaAdapter` routes class definition through
`AndroidRuntimeSupport`, which uses an embedder-installed converter, a converter named by the
`org.mozilla.javascript.dex.converter` system property, or the built-in `DxClassConverter` (reflective
`dx`; used automatically when `dx` is on the runtime classpath). No converter → an explicit error
naming the missing piece, instead of `can't load this type of class file`.

Rhino 的 `cordis-es-features` 分支现在**在引擎内部**做同样的转换，宿主不再需要自己装钩子：
`JavaAdapter` 把定义类这件事交给 `AndroidRuntimeSupport`，它依次尝试宿主安装的转换器、
`org.mozilla.javascript.dex.converter` 系统属性指定的类、内置的 `DxClassConverter`（反射调用
`dx`，运行时 classpath 上有 `dx` 时自动启用）。没有可用转换器时给出明确错误，而不是
`can't load this type of class file`。

A dynamic `InvocationHandler` is therefore available on that branch. This document still specifies
the platform `UiAutomationConnection`, because it is simpler and works on both stock and patched
Rhino; the proxy is no longer *impossible*, only unnecessary.

因此在该分支上动态 `InvocationHandler` 是可用的。本文仍规定用平台 `UiAutomationConnection`，
因为它更简单且在原版与修补版 Rhino 上都成立；代理不再是**不可能**，只是**不必要**。

### Why not the accessibility service / 为什么不用无障碍服务

Measured with the service bound **and** the system's own dump listing the display:

实测（服务已绑定，且系统自己的 dump 列出了该 display）：

```
Proxy manager state:  Number of proxy connections: 0
2 valid displays: 0, 120
Display[0]   -> 3 A11yWindow entries
Display[120] -> 1 A11yWindow entries
service-facing windowsOnAllDisplays -> [0]      // only display 0
```

The observer exists, there is no proxy, the service is bound — and the service still receives only
display 0. So the read goes through `UiAutomation`, whose server-side
`setDisplayTypes(DEFAULT | PROXY)` includes it.

observer 存在、无代理、服务已绑定——服务侧依然只拿到 display 0。所以读取走 `UiAutomation`，其服务端
`setDisplayTypes(DEFAULT | PROXY)` 包含该 display。

**Consequence / 后果**: `screenops`'s accessibility fallback reaches only the physical display. It
still serves `tree` on the physical screen without Shizuku, but a virtual display's tree needs the
privileged process.

**`screenops` 的无障碍兜底只覆盖物理屏。** 它在无 Shizuku 时仍能读物理屏的树，但虚拟屏的树需要特权
进程。

### What a caller sees / 调用方看到什么

```json
{"ok": true,  "path": "automation", "xml": "<?xml ...<hierarchy rotation="0">..."}
{"ok": false, "error": "display 127 has no window the automation can read (displays seen: 0(1), 127(0))"}
{"ok": false, "error": "no such display: virtual:nope"}
```

The XML uses `uiautomator`'s shape — `class` / `text` / `resource-id` / `content-desc` / `clickable` /
`scrollable` / `enabled` / `bounds` on `<node>` inside `<hierarchy rotation="N">` — so one parser
handles both sources. Measured: 27011 bytes, 78 nodes, containing `com.android.settings` and bounds
inside 720x1280.

XML 采用 `uiautomator` 的形状，一套解析器可处理两种来源。实测 27011 字节、78 个节点，含
`com.android.settings` 与 720x1280 内的 bounds。

### Selecting which window to read / 选择读哪个窗口

A display can carry more than one application window — a dialog over a page, split screen, an app
that opened its own activity. `package` picks one by package name:

一个 display 上可能不止一个应用窗口：页面上的对话框、分屏、应用自己开的 Activity。`package` 按包名选：

```js
Virtdisp.tree(ctx, id, { package: "com.android.settings" })
```

```sh
virtdisp tree <id> --package com.android.settings
```

**Only the focused application window is offered by the platform.** Measured with A =
`com.android.settings` launched first and B = `com.bbk.calendar` on top of the same display:
`getWindowsOnAllDisplays()` reports **one** application window, the focused one, so a covered A is
gone from the list. Selecting A then refuses rather than substituting B.

**平台只提供有焦点的那个应用窗口。** 实测：A = `com.android.settings` 先启动，B =
`com.bbk.calendar` 盖在上面，`getWindowsOnAllDisplays()` 只返回**一个**应用窗口（有焦点的），被覆盖
的 A 不在列表里。此时指定 A 会拒绝，而不是拿 B 顶替。

dsh-Go behaves the same way — it reads the same list and its candidate count equals that list's
length. What differs is only that it materialises every window's root up front; with one window that
is indistinguishable.

dsh-Go 表现相同——它读同一个列表，候选数就等于列表长度。差别仅在于它一次性取全部 root；一个窗口时
无法区分。

**How many windows the platform offers depends on the windowing mode.** Measured with A =
`com.android.settings` and B = `com.bbk.calendar` on one virtual display:

**平台提供几个窗口取决于窗口模式。** 实测（同一虚拟屏，A = `com.android.settings`，B =
`com.bbk.calendar`）：

| mode | `windows` | can read A behind B? |
|---|---|---|
| fullscreen | 1 | no — B replaced A |
| split (3/4) | 1 | no — mode had no observable effect here |
| **freeform (5)** | **2** | **yes** |

So a covered app is unreachable **in fullscreen**, and reachable **in freeform**. dsh-Go behaves the
same way: it reads the same window list, so it sees one window in fullscreen too.

所以被覆盖的 app 在**全屏**下读不到、在 **freeform** 下能读到。dsh-Go 表现相同——它读同一个窗口列表，
全屏下同样只看到一个。

Freeform needs `settings put global enable_freeform_support 1`; `launch` takes `windowingMode` and
passes it to `am start --windowingMode`. The window list settles over a second or two, so poll rather
than trusting a single read.

freeform 需要 `settings put global enable_freeform_support 1`；`launch` 接受 `windowingMode` 并传给
`am start --windowingMode`。窗口列表需要一两秒稳定，应当轮询而不是只读一次。

## The two CLIs

Both ship a `-h` / `--help` that goes to **stdout** (a usage error goes to stderr, so it cannot be
mistaken for program output). They are shell scripts, so they begin with `#!/system/bin/sh` and
must have LF endings — a CR makes the shebang `/system/bin/sh\r` and the script dies with
`bad interpreter`, which reads as "the CLI is missing".

两个 CLI 都有 `-h` / `--help`，输出到 **stdout**（用法错误才走 stderr）。它们是 shell 脚本，必须是 LF
行尾——CR 会让 shebang 变成 `/system/bin/sh\r`，脚本死于 `bad interpreter`，看起来像「CLI 不存在」。

```sh
screenops displays                     # logical ids
screenops tree     --display <id>
screenops capture  --display <id> [--out <file>]
screenops tap      --display <id> <x> <y>
screenops swipe    --display <id> <x1> <y1> <x2> <y2> [--ms <n>]
screenops text     --display <id> <text>
screenops key      --display <id> <back|home|recents|notifications|enter|delete|tab|escape|N>

virtdisp create  [--width N] [--height N] [--dpi N] [--name S]
virtdisp destroy <id>
virtdisp list
virtdisp status
virtdisp launch  <id> --package <pkg> [--activity <cls>] [--windowing-mode N]
virtdisp tree    <id> [--package <pkg>] [--wait MS]
virtdisp rotate  <id> <0-3|portrait|landscape|reverse-portrait|reverse-landscape>
virtdisp tasks
virtdisp move    <taskId> --to <displayId>
virtdisp finish  <id> [--keep <pkg>[,<pkg>...]] [--to <displayId>]
virtdisp observe <id> [--wait MS] [--xml]
virtdisp preview [<id>] [--scale F] [--max-width N] [--max-height N] [--orientation S]
virtdisp preview --stop
```

**`preview` sizes itself against the physical screen, and shows the display you name.**

The overlay cap is a fraction of the **physical** display — 55% by default, `--scale` to change it, and
`--max-width` / `--max-height` for an absolute cap that wins over the scale. Fraction-of-physical rather than
fraction-of-previewed because the window floats over the user's screen: 60% of a 4K virtual display would
cover the phone. Measured on a 1080×2400 screen:

```
(no flags)                        -> 594x1152 (bar 96)     1080*0.55 = 594
--scale 0.8                       -> 864x1632               594 -> 864, then 864*1280/720 + 96
--scale 0.8 --max-width 500       -> 500x985                the cap wins
--orientation landscape           -> creates 1280x720, window 594x430
```

`--orientation` swaps the created buffer's width and height **before** creation. It is deliberately not a
rotation afterwards: `wm user-rotation lock` outlives the display that set it and applies to the next one, and
issuing `wm` from inside `create` throws an opaque `ClassCastException`. `rotate` remains the way to change a
live display.

`<id>` names an existing display and the preview **shows it**; without an id the service creates one. An id
naming nothing owned is **refused**, not replaced — a window quietly showing something else is worse than one
that reports what it could not find.

**The title bar is three controls, and it has a fixed height.**

A floating preview bar is not a settings screen. Six controls — arrow, display name, `operate`, `size`, `↻`,
`X` — do not fit a 198 dp window: measured, the display name was squeezed to `w=0` and disappeared entirely.
They were also the wrong six, since `drag` / `operate` / `size` are three mutually exclusive answers to "what
does a touch on the picture do".

The bar is therefore:

    [display 682 ▾]   [drag ▾]   [x]

  - the first lists the displays the app owns
  - the second lists `drag` / `operate` / `size`, plus `rotate` — rotate acts on the display rather than being a
    mode, so it sits in the same list but leaves the mode alone
  - the third closes

Measured: `chooser x=5 w=237  mode x=252 w=237  close x=499 w=90`, evenly spread with nothing clipped.

**Two regressions shaped this, both measured rather than guessed.**

The bar's height is pinned and its text never wraps. With the old children taking 540 of the bar's 594 px, the
label was left 54 px, `"display 682 ▾"` wrapped to **13 lines**, and because the bar lays children out with
`MATCH_PARENT` height it grew to 567 px — 49% of a 1152 px window — squeezing the picture into the lower half.
`barH=567 (expected 96)` in logcat was the tell.

The controls also have to *look* like controls. A first attempt stepped the block colour only from `#1B2230` to
`#252E3D` — 1.17:1, which on a phone reads as no background at all, and the report was exact: "the X button
lost its background". The surfaces are now `#44536A` (2.04:1 on the bar) with glyphs at `#DDE3EA` (6.04:1 on the
block), which also fixed a `CheckBox` whose vertical padding had been left at the platform default and was
clipping its own glyph.

The `bar layout:` log line is **kept on purpose**. An overlay has no accessibility node, so that line is the
only way to tell a wrong bar height from a wrong picture size from outside the app.

**A chooser closes three ways.** The panel is a second overlay window (an `AlertDialog` from a Service throws
`BadTokenException`), and it sets `FLAG_WATCH_OUTSIDE_TOUCH` alongside `FLAG_NOT_FOCUSABLE` — without the
former, `ACTION_OUTSIDE` never arrives and the panel cannot be dismissed by tapping away. So:

  - pressing the button that opened it closes it
  - tapping the picture closes it
  - tapping anywhere else closes it via `ACTION_OUTSIDE`

The toggle needed a grace window, because `ACTION_OUTSIDE` fires on the button's own press: the panel closed on
the way down and the tap handler reopened it on the way up. A close younger than 350 ms is now treated as part
of the gesture still in progress.

**The window resizes by a corner handle, and rotates in place.**

The bottom-right corner carries a drag handle, shown only in `size` mode — visible permanently it covers part of
the previewed app, which is the wrong default. It sets a scale and the height follows the **display's** ratio,
so one gesture cannot distort the picture. That is also why it is a child of a `FrameLayout` rather than a
region of the picture: the picture already means "drag the window" or "inject into the display" depending on
mode, and a third meaning keyed on proximity to an edge is the ambiguity that makes an overlay feel broken. As a
third row of the vertical `rootView` it laid out below the window entirely (`t=1623` against `parentH=1152`) and
could never be touched. Measured in use: a 120 px drag took the width 594 → 713 with the ratio held at 0.5623
against 720/1280 = 0.5625.

`rotate` (in the mode list) calls `wm user-rotation lock N`, so the display turns **in place**; an app already
running on it keeps running and receives a configuration change. Measured with `com.android.settings` on the
display: its pid was `[3384 5515]` before and after, and `dumpsys` reported `cur=1280x720` afterwards while the
overlay went to `594x334`. That is the difference from `--orientation`, which sizes a *new* display at creation
time: use `--orientation` for a preview that has not started, and `rotate` for one that is running.

All geometry — the window's `LayoutParams`, the picture's `LayoutParams`, `mViewW/mViewH` and `mDispW/mDispH` —
is written by one `applyGeometry()`. Writing those at their own call sites is what produced the `rotate` size
bug: the picture looked right while every injected tap landed transposed.

**One window, a chooser for the rest.** This ROM refuses a second `TYPE_APPLICATION_OVERLAY` from one app
(measured: both come back `mForceHideNonSystemOverlayWindow=true`, `mPolicyVisibility=false`), so the display
chooser retargets the picture without rebuilding the window. Measured: `chooser opened with 2 display(s)` then
`switched 523 -> 524`, one overlay window still attached.

**The panel and the overlay share one privileged process.** Corrected here because this document previously
said otherwise: both use the same Shizuku UserService tag (`"virtdisp"`), and `UserServiceBinder` keys its
bindings by tag, so `ps` shows one `:virtdisp` before and after both. `owned` used to be a per-scope literal
and `main()` runs again for every op, which is what produced the `owned: 0` reading that was mistaken for a
second process. It now lives in `SingletonRegistry`, so any part of the app sees every display.

**`move` and `finish` are layered, not duplicates.** `move <taskId> --to <id>` moves one task and
releases nothing; `finish` releases a display. `finish` cannot be replaced by "move then destroy":
`moveRootTaskToDisplay` returns as soon as the transaction is accepted, so releasing right after can
arrive while the task is mid-move, and `FLAG_DESTROY_CONTENT_ON_REMOVAL` then takes the app that was
just moved. `finish` polls until the kept packages really report another display, and refuses
otherwise. Measured between two **virtual** displays — the case `finish` never exercised, since it
only ever moved to display 0:

```
tasks -> settings taskId=7143 on display 924
move 7143 --to 925
      -> {"ok":true,"taskId":7143,"to":925,"via":"activity-task-manager",
          "displayId":925,"applied":true}
tasks -> settings taskId=7143 on display 925
```

**`move` 与 `finish` 是分层关系，不是重复。** `move <taskId> --to <id>` 挪一个任务、不释放任何东西；
`finish` 释放一整块屏。`finish` 不能被「先 move 再 destroy」替代：`moveRootTaskToDisplay` 在事务被受理
时就返回，紧接着释放会在任务还在迁移途中到达，`FLAG_DESTROY_CONTENT_ON_REMOVAL` 就吃掉了刚挪走的 app。
`finish` 会轮询直到要保的包确实报告了另一块屏，否则拒绝。实测两块**虚拟**屏之间的移动——`finish` 从未
覆盖的情形，因为它只往 0 号屏挪。

**`finish` exists because `destroy` destroys everything on the display.** Every display here carries
`FLAG_DESTROY_CONTENT_ON_REMOVAL` (a released display that left its apps running would leak them onto a
display nobody owns), so there was no way to be done with a display and let one of its apps survive.
`finish <id> --keep <pkg>...` moves the named packages to `--to` (default: the main display), waits for
them to actually leave, then releases. Measured:

```
finish -> {"ok":true,"moved":[{"package":"com.android.settings","taskId":7025,
           "via":"activity-task-manager"}],"to":0,"destroyed":{"ok":true}}
after finish: settings task=(com.android.settings, 0)    (was on the virtual display)
```

It **refuses** rather than releasing when a kept package is not there or does not leave in time —
releasing anyway would destroy the app the caller asked to keep, and the reply would look like success.

**`finish` 的存在原因是 `destroy` 会销毁屏上一切。** 这里的屏一律带 `FLAG_DESTROY_CONTENT_ON_REMOVAL`
（释放后还留着 app 会泄漏到没人拥有的屏上），所以没法「用完这块屏、但让其中一个 app 活着」。
`finish <id> --keep <pkg>...` 把指定包挪到 `--to`（默认主屏），等它们真的离开，再释放。若某个要保的包不在
屏上或没及时离开，它会**拒绝**而不是照旧释放——否则就毁掉了调用方想保住的那个 app，而回复看起来是成功的。

**`tasks` is the read an app cannot do.** It lists every running task with its display. An app-uid
`getRunningTasks` returns only the caller's own tasks (since Android 5), so an app-side check answers
"gone" for anything that is running fine — that mistake made a `finish` look like it had destroyed the
app it was told to keep, while `pidof` showed it alive.

**`tasks` 是 app 做不到的那个读。** 它列出每个运行中的任务及其所在屏。app uid 的 `getRunningTasks`
（Android 5 起）只返回调用方自己的任务，所以 app 侧检查对任何正常运行的东西都回答「没了」——正是这个错误
让一次 `finish` 看起来毁掉了它被要求保住的 app，而 `pidof` 显示它活着。

**Two id spaces, and `--display` accepts either.** A logical id is a small number (`0` = main
screen); a unique id is a 19-digit token. `screencap -d` wants the token, `input -d` wants the
logical id, and `uiautomator dump` has no `-d` at all. `displays` now reports **both**, and every
command resolves the pair before running.

**Treating them as one was a real bug**, not a documentation gap — three defects from one root. The
default-screen test compared a unique id (from `screencap -h`) against the caller's logical id, so it
never matched and `tree --display 0` reported "not the default display" on the main screen itself.
`capture` fed the logical id to `screencap -d`, which wants the token. And `screencap -h` writes to
**stderr** while the code discarded stderr, so the default-screen token was never readable and
`displays` failed outright without privilege.

**两个 id 空间，`--display` 两种都收。** 逻辑 id 是小数字（`0` 是主屏），unique id 是 19 位 token。
`screencap -d` 要 token，`input -d` 要逻辑 id，而 `uiautomator dump` 根本没有 `-d`。`displays` 现在
**两种都报**，每个命令运行前先把这一对解析出来。

**把它们当成同一个是真实 bug**，不是文档疏漏——同一个根因导致三处缺陷：默认屏判定拿
`screencap -h` 的 unique id 去比调用方给的逻辑 id，永远不相等，于是 `tree --display 0` 在**主屏自己**
上报「不是默认屏」；`capture` 把逻辑 id 喂给要 token 的 `screencap -d`；而 `screencap -h` 写到
**stderr** 而代码把 stderr 丢了，所以默认屏 token 从来读不到，`displays` 在无特权时直接失败。

**`rotate` uses `wm user-rotation -d <id> lock <n>`.** Measured after rotating a 720x1280 display to
landscape: the display becomes 1280x720, `<hierarchy rotation="1">` says so, and the window's bounds
follow (`Rect(0, 0 - 1280, 720)`). A rotation lock **outlives** the display that set it and applies
to the next one, so `destroy` clears it — that leak once made an unrelated test fail on its bounds
assertion. `rotate` also **records the display's new size**; before that fix `list` kept reporting
720x1280 for a display `dumpsys` said was 1280x720, and the preview sized itself from the stale value.

**`rotate` 用 `wm user-rotation -d <id> lock <n>`。** 实测把 720x1280 的屏转成横屏后：屏变 1280x720、
`<hierarchy rotation="1">`、窗口 bounds 跟着变成 `Rect(0, 0 - 1280, 720)`。旋转锁**会活过**设置它的
那块屏并作用到下一块，所以 `destroy` 会清掉它——这个泄漏曾让一个无关测试在 bounds 断言上失败。
`rotate` 现在还会**记录屏的新尺寸**；修之前 `list` 一直报 720x1280，而 `dumpsys` 说是 1280x720，预览就
按那个过期值算宽高比。
(`"path":"delegated","delegated_to":"virtdisp"`); when it is not, the error names both ways
forward. Delegation is a **probe, not a dependency** — `screenops` never starts `virtdisp`, and it
works on the main screen with `virtdisp` absent.

**`screenops tree` 对非默认屏会委托。** `uiautomator dump` 没有 `-d`，所以默认屏直接读；其他屏只能靠绑定
到它的 `UiAutomation`，那归 `virtdisp` 所有。可达时委托并在结果里标出；不可达时错误里给出两条出路。
委托是**探测，不是依赖**——`screenops` 从不启动 `virtdisp`，`virtdisp` 缺席时主屏照常工作。

Because of that split, **privilege is checked per command**: the delegating path needs only the
socket, so requiring `rish` up front would make the one operation that can work without it fail for
lack of it.

也正因为这个分叉，**权限按命令检查**：委托路径只需要 socket，若在入口就要求 `rish`，唯一不需要它的操作
反而会因为它失败。
**The selection is strict.** Naming a package that is not on the display is an error, never a
fallback to some other app:

**选择是严格的。** 指定了屏幕上没有的包是错误，绝不回退到别的 app：

```json
{"ok": false, "error": "display 202 has no application window for package \"com.example.not.running\" (application windows with a root: com.android.settings)"}
```

That strictness is the point. A fallback would return a well-formed hierarchy describing the wrong
screen — the one failure a caller cannot detect from the result. Without `package` the first
application window with a root is read, which is what a single-app display has.

严格的理由：回退会返回一棵**格式完全正确但描述错误屏幕**的树——这是调用方无法从结果里发现的失败。
不传 `package` 时读第一个有 root 的应用窗口，单应用屏幕就是这个情况。

The result names the window it actually read, so a caller never has to assume the filter was honoured:

返回结果带上实际读到的窗口，调用方不必假定过滤生效了：

```json
{"ok": true, "path": "automation", "package": "com.android.settings", "xml": "<?xml ..."}
```

`waitMs` (default 8000, `0` for a single attempt) bounds the retry loop described above.

`waitMs`（默认 8000，`0` 表示只试一次）界定上面那个重试循环。

### `UiAutomation` is device-wide exclusive / `UiAutomation` 是全设备独占

Only one may be registered at a time. A second attempt reports
`UiAutomation not connected`, which is contention rather than a display problem — the consequence for
tests is that one left registered makes every later read fail, so `VirtdispTreeTest` retries through
it.

同时只能有一个。第二次尝试会报 `UiAutomation not connected`，那是争用而非 display 问题——对测试的
后果是一个残留的实例会让之后所有读取失败，所以 `VirtdispTreeTest` 会重试越过它。

## Pitfalls the implementation records / 实现里踩出来的坑

Each of these cost real debugging time. Written as "what looked right, and what happened instead".

下面每一条都花了真实排查时间。写法是「什么看起来是对的，实际发生了什么」。

- **无障碍服务还是这个 app 的保命符**（**仅在 vivo V2329A/API 36 实测，未跨 ROM 验证**）：只改这个开关，`oom_score_adj` 在 `100`（`state=BFGS`，`system` 绑定它）与 `430`（`LAST`）之间跳；故本机不必为保活加前台 Service。**换设备先量** `cat /proc/<pid>/oom_score_adj`（回桌面后），`900+` 才需要。
- **`accessibility` 只在 `onServiceConnected` 里注册**，所以**进程活着 ≠ 服务已绑定**。`am force-stop` 会把 `enabled_accessibility_services` 清成 `null` 并解绑；进程被拉起后系统**不会自动重绑**，于是 socket 少了 `accessibility`，CLI 报「needs the accessibility service」——**而设置里看它是“已启用”的**。实测用户**拨一次开关**即可恢复。CLI 提示够用（动作相同），不做状态区分。**排查先查这个**。
- **API 29：`capture` 与非默认屏手势不可用，且必须如实报错**：`takeScreenshot` 与 `setDisplayId` 都是 **API 30+**，
  后者在 29 上是**运行期** `NoSuchMethodError`，调用即崩。**这两个拒绝原本都被报成「无障碍未启用」**——是 CLI 丢了
  `_r` 的真话；现在各分支都传真实原因（实测 HUAWEI EML-AL00 默认屏全正常，非默认屏返回 `unsupported-display`）。
- **display id 用字符串**：token 19 位，超出 `Number.MAX_SAFE_INTEGER`。
- **`screencap -d` 要 unique id，`input -d` 要逻辑 id**。
- **`bindUserService` 回调在主线程**：`onCreate` 等 latch 必超时。
- **service 不能写 `android:process`**：Shizuku 自己起进程，写了不回调。
- **读虚拟屏的树，关键是 `setServiceInfo(FLAG_RETRIEVE_INTERACTIVE_WINDOWS)`**（缺了 map 为空），需 `connectWithTimeout`。**构造器私有或公开都行**。
- **`handler.js` 的 `JavaAdapter` 要先装 loader**：跑在 Shizuku UserService（`app_process` 起），不跑 `App.onCreate`，`Class.forName` 走 **boot** loader —— 必须传 `app.getClassLoader()`。另有 `toString` 必须实现、`TimerTask` 不能多包一层。
- **`virtdisp tree` 能读几个窗口取决于窗口模式**：fullscreen 只 1 个（被覆盖的读不到）；**freeform 有 2 个、后台的也能读**（需 `enable_freeform_support=1`，CLI `--windowing-mode 5`）。split(3/4) 无效果。
- **两个 CLI 的 `--help` 走 stdout、必须 LF 行尾**（CR 让 shebang 变 `/system/bin/sh\r`，死于 `bad interpreter`）。**`screenops tree` 对非默认屏委托 virtdisp**，委托是**探测不是依赖**。回归 `ScreenControlCliTest`。
- **CLI 的 socket 通道用 perl 开，不是 python3**：rootfs 镜像**没有** `python3`（`proot_build/debian-rootfs.tar.gz` 里 `usr/bin/python3` 不存在），而 `perl-base` 是 Debian 的 `Essential: yes`，`IO::Socket::UNIX` 随它一起装。**`perl` 在 PATH 上与否取决于 shell**：`bash -lc`（登录）的 PATH 含 `/usr/bin`，`perl` 找得到；`sh -c`（非登录）的 PATH 是 **Android 路径**、没有 `/usr/bin`，`perl not found`。所以三个 CLI 都用 `find_perl()` 优先取 `/usr/bin/perl` 绝对路径。**toybox `nc` 不行**：没有 `-U`，`-f` 只开设备节点。
- **CLI 首次用前必须跑一次 `/root/polyquine-clis`**（装 `cli-bridge` + 链 CLI 到 `/usr/local/bin` + 指南到 `/root/`）。没跑前全报「app not reachable」——`cli-bridge` 缺失时 CLI 静默跳过 `source`。
- **vivo 上 `run-as` 写文件受限、`/data/local/tmp` 不可执行**：`run-as cp` 与 heredoc 都报 `Permission denied`。可行做法：`run-as <pkg> sh -c "echo '<base64>' | base64 -d > files/proot_home/x.sh"`——`files/proot_home` **就是**沙箱的 `/root`，proot 里传 `/root/x.sh` 即可。
- **沙箱内 `content call` 必须经 `rish`**。两关叠加：① `content` 是 shell 脚本、相对调 `app_process`，PATH 无 `/system/bin` 就 `inaccessible`（绝对路径也救不了）；② `getContentProviderExternal()` 要 **`ACCESS_CONTENT_PROVIDERS_EXTERNALLY`（`prot=signature`）**，**app uid 永远不满足**（实测 app uid 报 `SecurityException`，`rish -c` 返回 `Bundle[{value=…}]`）。故 `screenops`/`clipboard`/`dexify`/`apkmodifier`/`webviews` 都**provider 优先、socket 兜底**。另：`/linkerconfig` 缺失不只 warning，它让 `app_process` 类工具报 `libnativeloader.so not found`（库在 `/system/art/lib64`），`ensureLinkerConfigDir` 已处理。
- **`virtdisp preview` 用前台 Service + `TYPE_APPLICATION_OVERLAY`，不用 Activity**：`am startservice` 不夺屏（`am start` 会）。窗口靠 `startForeground` 存活——**光 `startService` 的进程会被立刻回收**。`SYSTEM_ALERT_WINDOW` 要 `appops set <pkg> ... allow`。
- **`ScriptedService.onCreate` 拿不到 Intent，所以绝不能因为「没有脚本名」就 `stopSelf()`**：`--es extra_script` 启动的服务在 `onCreate` 时 Intent 还没来，旧代码 `stopSelf()` 让 Service **8ms 就销毁**，而日志里每一步都显示成功（`foreground ok`），副作用（虚拟屏、launched app）全成孤儿。现在只加载 manifest 能命名的脚本，查不到就等 `onStartCommand` 的 `switchScriptIfRequested`。
- **`Service.runOnUiThread` 在 Rhino 里不可达**（`TypeError: 找不到函数 runOnUiThread`），而 `addView`/`setImageBitmap` 都要主线程 —— 用 `new android.os.Handler(android.os.Looper.getMainLooper()).post(...)`。另：后台线程直接 `addView` 抛 `Can't create handler inside thread ... that has not called Looper.prepare()`，所以「等 bind」放后台、「加窗口」回主线程。
- **浮窗透传不能用 `FLAG_NOT_TOUCHABLE`**：它作用于整个窗口，连控制条一起废掉 —— 按一次「pass」窗口就再也关不掉（实测）。改为让**画面**放弃触摸（`onTouch` 返回 false + `setClickable(false)`）。
- **浮窗拖动有三个顺序陷阱**：`setPictureDrag` 必须在 `mOverlayView` 赋值**之后**（否则早退、listener 没装上）；容器**不能** `setClickable(true)`（会拦截画面拒绝的触摸，透传下控制条也拖不动）；控制条的 label 也要装拖动（它 `weight=1` 占满空间，否则可拖区域只剩按钮间几像素）。
- **`ImageReader` 在这台 ROM 上只收到第一帧**（连续探测 `TFFFF`，同时刻 `screencap` 有 47KB；`createVirtualDisplay` 的 surface 只在初始化时生效一次）。**取帧主路径是 `screencap`**，tick 1200ms。**`screencap -d` 只认 19 位数字 token**：logical id 报 `not valid`，`getUniqueId()` 报 `Out of range`，只有从 `dumpsys SurfaceFlinger --display-id` 按 uniqueId 解析的才行。
- **`dumpsys` 从 Service 进程 fork 出来看不到虚拟屏状态**：`window windows`/`displays`/`activity activities` 都返回 0，同一命令从 `adb shell`(uid 0) 返回 1。判断「屏渲染好了没」**用 `frame` 有没有帧**（走 screencap）。预览延迟 13s → 0.8s。
- **Rhino 这个构建禁用了正则字面量**：`/x/` 会在**加载期**抛 `EvaluatorException: 正则表达式不可用。`，整个 handler 加载失败 → 所有 op 不可用，日志只有一句 `handler failed to load`。用字符扫描代替。
- **判断虚拟屏有没有画面看截图字节数**：纯色 `screencap -d <uid>` 约 **6358 字节**，有内容约 **148704 字节**。这比读任务列表可靠——`launch` 走 `pending-intent` 时会「报成功但零窗口」，此时**有 task 无 window**。
- **`ScriptedService` 的 `executor` 必须在 `onCreate` 里初始化**：写成字段初始化会用 `applicationContext`，而那时它还是 null → **第一次启动 Service 必崩 NPE**。同理 `bridgeServer` 不能只存在 Rhino scope 里——每次 `onCreate` 都新建 scope，第二次启动时变量是 null 而 socket 仍被占，报 `Address already in use`；要存 `SingletonRegistry`（Kotlin object）。
- **`ScriptedProvider` 的 app 由每次请求决定，不在 `onCreate`**：provider 无 Intent，而 `ComponentScript.fromManifest` 读的是 **application 级** meta-data，所以「配固定脚本」既绕又脆。现在按 URI 首段取 app，**`call()` 没有 uri 故走 `extras["app"]`**——这是它此前只能服务单一脚本的根因。加载一律走 `loadAppScript`，否则丢 `lib/`/`dependencies`。
- **主线程里 sleep 等 bind 会 ANR**：`onServiceConnected` 的回调投递在主线程，而页面 `onCreate` 也在主线程 —— 在那里 `Thread.sleep` 既不让出 looper 又挡住回调，6 秒后系统 `signal 9` 杀进程（现象是黑屏后闪退，`am start` 同一 Activity 却正常）。`Virtdisp.call()` 现在用 `onMainThread()` 判定，**非主线程才等**；主线程返回 `retry:true`，由页面 `Handler.postDelayed` 异步重试。实测 3.8 秒就绪、0 ANR。**Rhino 的 `Thread.sleep` 不会让出 Android looper**。
- **Rhino 里 `optString()` 返回 Java String，`op === "list"` 恒为 false**：整个 bridge 会静默落到 `unknown op`，看起来像协议不匹配。`virtdisp` 和 `clipboard` 的 bridge 都栽过一次。用 `s(req.optString("op"))`。**另：bridge 曾用 if-chain 白名单只接 5 个 op，其余全落 `unknown op`——已改成整包转发给 `call()`，op 清单的唯一事实源是 `host.expose`。**
- **`handler.js` 里的等待与反射都走统一原语**：`waitFor(poll, timeoutMs, opts)` 切片休眠、可被 interrupt 打断、返回 `{ok,waitedMs,saw}`；`invokeIf`/`invokeStatic`/`findMethod` 按名+元数找成员并**报出是哪个成员失败**（30 处内联 `getMethod` 已改）。裸 `Thread.sleep` 只剩 `waitFor` 内部一处。
- **`UiAutomation` 全设备独占**：残留实例让后续读取报 `not connected`。**且 `KeepAliveService.invoke` 是 Binder 方法，多线程可并发进入**——`ConcurrentHashMap` 只保护 map 结构，不保护共享的 Rhino scope。已加 `scopeLock` 串行化；变异验证：去掉锁 480 次并发只落 172 次，**无异常**。回归 `KeepAliveConcurrencyTest`。
- **keep-awake 只在屏自成一组时做**：否则 poke 会让用户主屏也不灭；`displayGroupId` 读不到时按建屏 flag 判断。旋转用 `wm user-rotation -d <id> lock <n>`，受理后可能被丢弃，需重发。
