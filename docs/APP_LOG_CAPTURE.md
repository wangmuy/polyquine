# App log capture

Captures this app's logcat to a file **on the device**, with no host machine, and keeps capturing while the user
switches between apps. Implemented as the `logging` app (`rhinoapp-src/logging/`).

在设备上把本应用的 logcat 抓到文件里，不需要宿主机，并且切换 app 时继续抓取。由 `logging` app
（`rhinoapp-src/logging/`）实现。

## Why an app process cannot do it itself

Measured on vivo V2329A / Android 16 / API 36, app uid `u0_a426`:

```
/dev/socket/logdr      srw-rw-rw-      <- looks world-writable
app uid open           Permission denied (SELinux on top of the mode)

logcat -d as app uid   exit code 0, ZERO bytes of output
                       ^ the worst shape: it "succeeds"
```

The domain is `u:r:untrusted_app_27:s0:c170,c257,c512,c768`, and **every child inherits it** — `proot` was measured
in the identical domain. So neither a Rhino subapp nor the sandbox can read logcat, and `READ_LOGS` is a `signature`
permission that a sideloaded app can never hold.

在 vivo V2329A / Android 16 / API 36、app uid `u0_a426` 上实测：

```
/dev/socket/logdr      srw-rw-rw-      <- 看起来人人可写
app uid 打开            Permission denied（SELinux 叠加在权限位之上）

app uid 跑 logcat -d   退出码 0、输出 0 字节
                       ^ 最糟的形状：它「成功」了
```

域是 `u:r:untrusted_app_27:...`，而**每个子进程都继承它** —— 实测 `proot` 就在完全相同的域里。所以无论是 Rhino
subapp 还是沙箱都读不到 logcat，而 `READ_LOGS` 是 `signature` 权限，侧载应用永远拿不到。

## The two layers

| Layer | What it is | Identity measured |
|---|---|---|
| 1 | `su` in any form (Magisk / KernelSU / APatch / plain binary) | `uid=0(root)`, `u:r:su:s0` |
| 2 | Shizuku **UserService**, bound directly via `IKeepAlive` | `uid=0(root)`, `u:r:su:s0` |

Layer 1 wins whenever it is available, regardless of the user's floor: it does not depend on another app's service
being awake. The floor only decides whether layer 2 is acceptable — see **The floor is not a preference**.

第 1 层可用时永远优先，无论用户的下限选的是什么：它不依赖另一个 app 的服务是否醒着。下限只决定第 2 层是否可接受 ——
见**下限不是偏好**。

### Why the UserService, and not `rish`

`rish` reaches the same identity, but through a **broadcast fallback** that a frozen Shizuku manager eats. Measured:

```
rish-bridge: socket exists but nothing is listening (stale node).
rish: Shizuku 界面进程被系统冻结，广播被丢弃，命令没有执行。
rish: the Shizuku manager app is frozen, so no command ran.
```

It also spawns a JVM per command. Capture is one long-lived read, so the binder transport is the right one: one
binding, and `destroy()` reaches the actual `logcat`.

`rish` 能到同一身份，但要走一条**广播回退**路径，而被冻结的 Shizuku 管理器会把它吃掉。实测输出如上。它还每条命令起一个
JVM。抓取是一次长读，所以 binder 传输才对：一次绑定，`destroy()` 能直接到达真正的 `logcat`。

## Availability is probed, never assumed

Both signals a user would consider authoritative were false on the reference device, in opposite directions:

| Signal | Truth |
|---|---|
| "Shizuku is installed" | service was **frozen**; nothing ran |
| "the device is rooted" (`adb shell` = `u:r:su:s0`) | **no `su`** at any of 7 paths |

So each layer is established by running its own command:

```
layer 1   su -c id           require uid=0        5 s timeout
          paths: /system/bin/su /system/xbin/su /sbin/su /su/bin/su
                 /debug_ramdisk/su /data/adb/ksu/bin/su /data/adb/ap/bin/su  + PATH

layer 2   IKeepAlive.report  require uid=0        binding is asynchronous
```

The 5 s on layer 1 is not arbitrary: a Magisk-style manager shows a grant prompt a human must tap, and a shorter
timeout reports "unavailable" for a layer the user is about to approve.

用户会当作权威的两个信号在参考设备上都是假的，而且方向相反（见上表）。所以每层都靠真跑自己的命令来确定。第 1 层的
5 秒不是随便定的：Magisk 类管理器会弹一个要人点的授权框，超时太短会把用户马上要批准的一层报成「不可用」。

## The floor is not a preference

The radio group is **"lowest acceptable layer"**, and the direction is easy to get backwards. Measured once:

```javascript
if (minimum <= 2 && userService.ok)     // minimum = 1 means "su only"
                                        // 1 <= 2 is true -> layer 2 ran
```

The setting appeared to be ignored, and the capture succeeded through a channel the user had explicitly excluded.
The values are now named (`ACCEPT_SU_ONLY` / `ACCEPT_SHIZUKU`) and compared by equality.

单选框是**「最低可接受层」**，方向很容易搞反。实测错过一次（见上）：设置看起来被忽略，抓取通过了一条用户明确排除的通道
完成了。现在这两个值有名字（`ACCEPT_SU_ONLY` / `ACCEPT_SHIZUKU`），用相等比较。

## Tag allow-list, derived not written

Lines are selected with `logcat -s <tag>:V ...`, **never `--pid`**: WebView renders in its own process (measured
pid 30723 against the app's 30654), so pid filtering drops exactly the `chromium` lines WebView debugging needs.
Tag filtering is cross-process.

The list is generated at **build configuration time** by `tools/derive-log-tags.cjs`, which scans
`app/src/main/java/**/*.kt` for `const val *TAG* = "..."` and keeps only values the same file passes to `Log.*`.
That rule — not a name pattern — is what excludes `".staged"` (a file-marker constant in `HummerAppLoader.kt`).

`chromium` is the one hand-written entry, and it is written next to the reason.

行用 `logcat -s <tag>:V ...` 选取，**绝不用 `--pid`**：WebView 跑在自己的进程里（实测 pid 30723，app 是 30654），
pid 过滤会丢掉 WebView 调试最需要的 `chromium` 行。tag 过滤是跨进程的。

列表在**构建配置期**由 `tools/derive-log-tags.cjs` 生成，它扫 `app/src/main/java/**/*.kt` 里的
`const val *TAG* = "..."`，只保留同一文件传给 `Log.*` 的值。是这条规则（不是名字匹配）排除了 `".staged"`
（`HummerAppLoader.kt` 里的文件标记常量）。`chromium` 是唯一手写的条目，写的时候就写在理由旁边。

**Why configuration time:** the polyapps packaging is configuration-phase code (it has to be, because it writes
`BuildConfig.POLYAPPS_HASHES`). A task generating this file at execution time would run *after* the zip was
written — the asset would be missing on a clean checkout's first build and present on the second. That is the same
trap `docs/APP_UPDATES.md` records for the generated fallback assets.

**为什么是配置期：** polyapps 打包是配置期代码（必须是，因为它要写 `BuildConfig.POLYAPPS_HASHES`）。做成执行期的
task 会在 zip 写完之后才跑 —— 干净检出后的第一次构建缺这个资产，第二次才有。这与 `docs/APP_UPDATES.md` 记录的
fallback 资产是同一个陷阱。

## One file per session, newest five

`files/proot_home/logs/app-<yyyyMMdd-HHmmss>.log`. Start creates it, Stop closes it, and beyond five the oldest are
deleted by **modification time**. Measured: 7 files → `capture stopped, ... kept 5 file(s)`, oldest three gone.

The list shows each file's size and timestamp so the retained window is visible **before** a session pushes out
what the user still needs.

`files/proot_home/logs/app-<yyyyMMdd-HHmmss>.log`。Start 创建、Stop 关闭，超过五个按**修改时间**删最旧。实测：
7 个文件 → `kept 5 file(s)`，最旧三个被删。

列表显示每个文件的大小与时间戳，让保留窗口在会话挤掉用户还需要的东西**之前**就可见。

## Who cleans up when the app dies

A capture writer is a process. When the app that asked for it goes away, something has to stop that process — and
the obvious candidates are all wrong. This section records what was measured, because each wrong answer looked
reasonable until it was run.

一次抓取的写入方是个进程。发起它的 app 消失后，必须有东西停掉那个进程 —— 而几个显而易见的候选方案**全是错的**。
本节记录实测，因为每个错误答案在被真正跑之前都看起来很合理。

### What does *not* work

**`onDestroy` / `destroy()` never runs.** Shizuku reclaims a UserService by killing the process, not by calling
back into it. `KeepAliveService.destroy()` does contain full cleanup — `unload` every handle, then `exitProcess(0)`
— and its log line **never appears** when the app dies:

```
KeepAliveService: destroy: releasing N instance(s) and exiting    <- never emitted
```

`Shizuku 回收 UserService 的方式是杀进程，不是回调。` KeepAliveService.destroy() 里确实有完整清理，
但 app 崩溃时那行日志**从未出现**。

**A shell `trap` is bypassed.** Measured directly:

```
SIGTERM to the wrapper  ->  trap fires, child dies   ✅
SIGKILL to the wrapper  ->  trap bypassed, child survives as ppid 1   ❌
```

Shizuku uses the second. A `trap` is therefore not a cleanup mechanism here — it cannot observe the signal that
actually arrives.

**`linkToDeath` does not see the app.** The binder caller of the UserService is **Shizuku**, not the app:

```
app --(Shizuku.bindUserService)--> Shizuku server --(holds)--> KeepAliveService
                                          ^^^ this is the caller, and it does not die
```

So the death of the app is invisible to the UserService's binder.

**A Java thread dies with its process.** A monitor started inside the UserService is in the process that gets killed
first, so it cannot act.

### What does work: an independent supervisor, plus a reap at load

Two mechanisms, each covering what the other cannot.

**1. `guard.sh` — a supervisor that does not need a parent.** `start` spawns
`sh -c '<guard>' sh <appPid> <logcat…>`; the guard starts `logcat`, then polls the app's main pid every 2 s and
kills the writer when it disappears. Measured: within 1 s of `kill -9` on the app, both the guard and `logcat` are
gone and the file has stopped growing.

It is a **shell process, not a Java thread**, precisely because it must outlive the UserService.

The poll checks `/proc/<pid>/cmdline` against the package name, not just `kill -0`: a pid is reused, and a recycled
one would read as "the app is still here" forever.

**2. `reapOrphans` at handler load — for the case the guard cannot cover.** A guard killed by hand leaves the
writer behind, and a writer started by an older build has no guard at all. Both are handled the next time a
UserService is born: `main()` reaps before exposing any operation.

**This belongs at load, not at `start`.** The first version reaped on `start`, which was wrong three ways:

| Wrong | Why it matters |
|---|---|
| timing | covers only "the user presses Start again" — never pressing it leaves the writer running forever |
| responsibility | a new session should not answer for an old one's leftovers |
| observability | it ran where a failure had no visible consequence, which is exactly why its first version was silently broken |

That last point is not hypothetical. The first `reapOrphans` matched on the **output path** — and a `logcat`
started with `redirectOutput(File)` has no path in its argv, because redirection is shell syntax:

```
logcat -v threadtime -s AppManifest:V ... chromium:V      <- no output path anywhere
```

so `pkill -f <log path>` matched nothing, and the code looked like it had run. Moving it to load time is what made
the bug visible at all: a load-time failure takes the whole handler down with a `ReferenceError` instead of passing
quietly.

`reapOrphans` and `stopTree` therefore match on a **marker tag** the writer carries in its own argv.
`MARKER_PREFIX + <session timestamp>`, e.g. `__polyquine_capture_1796282161666:V`. `-s` accepts any tag and a tag
nothing logs under simply never matches, so the marker costs nothing and changes no captured line.

### The process tree, and where the monitoring lives

```
app process                                    <- monitored, holds no cleanup duty
UserService  (io.github.wangmuy.polyquine:logging)
  └── sh guard                                 <- monitors; survives the app
        └── logcat                             <- the writer
```

**Monitoring runs entirely inside the UserService's process tree, never in the app.** The app's only role is to ask
for a capture and to ask for it to stop; if it disappears without asking, the guard acts on its own.

监控完全跑在 UserService 的进程树里，**从不放在 app 里**。app 只负责请求开始/停止；它若没请求就消失，guard 自己行动。

### 三个机制的分工

| Scenario | Handled by | Measured |
|---|---|---|
| user presses Stop | `stopTree()` by marker | ✅ reaped, file stopped |
| app killed, UserService killed with it | `guard` (survives, sees the app gone) | ✅ within 1 s |
| guard itself killed / writer from an older build | `reapOrphans()` when the next handler loads | ✅ |

## Export

No new code: select a file and it opens `filemanager` at that path (via `extra_initial_path`), which already
renders text files and exports through SAF.

没有新代码：选中文件会在该路径打开 `filemanager`（经 `extra_initial_path`），它本来就会渲染文本文件并通过 SAF 导出。

## Layout

```
rhinoapp-src/logging/
├── polyapp.json            render: rhino, dependencies: ["proot"]
├── index.js                Activity UI: floor radio, Start/Stop, file list
├── service.js              ScriptedService entry: startForeground then probe
├── host/capture.js         runs INSIDE the UserService: guard, logcat, reap, report
├── assets/logcat-tags.txt  generated by tools/derive-log-tags.cjs
└── lib/
    ├── LogLayers.js        the two probes and the floor decision
    ├── LogUserService.js   binds IKeepAlive, calls host/capture.js
    ├── LogStore.js         paths, naming, tag list, prune
    └── LogCaptureService.js  the state machine shared by index.js and service.js
```

The writer is not a plain `logcat` process: `start` wraps it in a `sh` guard that outlives the app (see **Who cleans
up when the app dies**), and gives it a `__polyquine_capture_<ts>` marker tag in its argv so the guard, `stop`, and
`reapOrphans` can all find it again by command line.


## The foreground Service serves both start forms

`startService` and `startForegroundService` are **not** two manifest entries — `startForeground` is a runtime
call. They differ in obligation: the latter requires `startForeground` within ~5 s or the system kills the service
with `did not then call Service.startForeground()`. So `service.js` opens `onStartCommand` with an unconditional
`goForeground` **before** anything slow or fallible, exactly as `rhinoapp-src/virtdisp/service.js` does.

The placeholder notification says "Checking privilege layer..." and is replaced once the probe answers. Probing
first cannot work: layer 1's timeout is 5 s on its own, and the UserService binding is asynchronous (measured:
first attempt `state=binding`, success seconds later).

`startService` 与 `startForegroundService` **不是**两个 manifest 条目 —— `startForeground` 是运行期调用。两者差别在
义务：后者要求约 5 秒内调 `startForeground`，否则系统会以 `did not then call Service.startForeground()` 杀掉服务。
所以 `service.js` 的 `onStartCommand` 第一件事就是无条件 `goForeground`，在任何慢的或可能失败的事**之前**，与
`rhinoapp-src/virtdisp/service.js` 完全一致。

占位通知显示「Checking privilege layer...」，探测出结果后替换。先探测行不通：第 1 层自己的超时就是 5 秒，而
UserService 绑定是异步的（实测第一次 `state=binding`，几秒后才成功）。

## Pitfalls measured while building this

Each of these was a real failure, not a review finding.

### 1. `onStart` is a reserved name in `ScriptedActivity`

`ScriptedActivity` maps the Android lifecycle onto same-named **top-level** functions, so
`onCreate` / `onStart` / `onResume` / `onPause` / `onStop` / `onDestroy` / `onBackPressed` are all taken. A capture
function named `onStart` was invoked by `Activity.onStart` on every screen appearance, so the app showed its refusal
dialog before the user pressed anything. Measured stack:

```
ScriptedActivity.onStart(ScriptedActivity.kt:108)
org.mozilla.javascript.Interpreter$DoNew.execute
```

Hence `startCapture` / `stopCapture`.

`ScriptedActivity` 把 Android 生命周期映射到**同名顶层函数**，所以这七个名字都已被占用。一个叫 `onStart` 的抓取函数
被 `Activity.onStart` 在每次界面出现时调用，于是用户在按任何按钮之前就看到了拒绝对话框（实测栈见上）。故改名
`startCapture` / `stopCapture`。

### 2. `host.expose` is the contract, the return value is ignored

`IKeepAlive.invoke` looks the method up in an operations map that `load` builds from `host.expose(name, fn)` calls
(`KeepAliveService.Instance.operations`). Returning an object from `main` does nothing:

```
load: handle=1 path=.../probe.js entry=main operations=[report]
invoke: 'report' is not exposed by ...probe.js     <- the object was returned, not exposed
```

`IKeepAlive.invoke` 在一个 operations 映射里查方法，该映射由 `load` 从 `host.expose(name, fn)` 调用构建
（`KeepAliveService.Instance.operations`）。从 `main` 返回对象没有任何作用（实测见上）。

### 3. `Packages.X.Y.class` does not exist in Rhino

A `Packages.x.Y` reference is a *class wrapper* exposing static members, so `.class` throws
`InternalError: Java 类 "..." 没有名为 "class" 的公共实例字段或方法`. `Class.forName` is not the fix either — it
uses the boot loader and cannot see this app's classes.

Use `intent.setClassName(packageName, name)`. Measured **twice** in this change: first for `ScriptedService`, then
again for `HummerPageActivity` in `openInFilemanager` — the second one is the reminder that knowing the rule once
does not stop you writing it again.

`Packages.x.Y` 是暴露静态成员的*类包装器*，所以 `.class` 会抛（见上）。`Class.forName` 也不行 —— 它走 boot 加载器，
看不到本 app 的类。用 `intent.setClassName(packageName, name)`。本变更里**踩了两次**：先是 `ScriptedService`，
后来是 `openInFilemanager` 里的 `HummerPageActivity` —— 第二次提醒你：知道这条规则一次，不等于不会重写一遍。

### 4. A `log` helper is not injected into a Service

`ScriptedService` injects only `service` and `HostRefs`; `ScriptedActivity` injects `activity` and `HostRefs`. The
`log` in `index.js` is that file's own helper. A `lib/` file shared by both cannot borrow it:

```
ReferenceError: "log" 未定义。 (LogCaptureService.js#90)
    at script.goForeground(...)
    at ScriptedService.onStartCommand(ScriptedService.kt:185)
```

That aborted the start **after** `startForeground` had succeeded, leaving a notification over a capture that never
began. Each lib that logs now defines its own.

`ScriptedService` 只注入 `service` 和 `HostRefs`；`ScriptedActivity` 注入 `activity` 和 `HostRefs`。`index.js` 里的
`log` 是那个文件自己的辅助函数。两者共用的 `lib/` 文件借不到它（实测见上）。它在 `startForeground` 已成功**之后**
中断了启动，留下一条通知覆盖着从未开始的抓取。现在每个会打日志的 lib 都自带一个。

### 5. `JavaAdapter` **does** work here — my first diagnosis was wrong

The first capture design piped logcat through a `BufferedReader` on a `java.lang.Thread` so it could also emit
`line` events. It failed:

```
java.lang.UnsupportedOperationException: can't load this type of class file
    at java.lang.ClassLoader.defineClass
    at org.mozilla.javascript.DefiningClassLoader.defineClass
    at org.mozilla.javascript.JavaAdapter.loadAdapterClass
```

I concluded "`app_process` cannot define classes at runtime, so no `Runnable`, therefore no background thread."
**That was wrong about the cause.** `javax.script` cannot define classes here; Rhino can, once its
`SecurityController` is installed.

**The real cause is one line missing in `KeepAliveService`.** `JavaAdapter` routes generated bytecode through the
context's `SecurityController`. This project already solved that with `DexGeneratedClassLoader.install(cx, ctx)`,
which sets a dx-backed controller so bytes take the path JVM → dex → `DexPathList` instead of
`ClassLoader.defineClass`. `RhinoContextFactory.onContextCreated` applies it to every context Rhino creates
**through the factory**. `KeepAliveService` does not use the factory — it calls `Context.enter()` directly — so its
contexts have **no** `SecurityController` and `JavaAdapter` falls back to the default `DefiningClassLoader`, whose
`defineClass` ART rejects.

Measured after installing it in the UserService's context:

```
{
  "packageName": "io.github.wangmuy.polyquine",
  "ctx":         "android.app.Application",
  "classLoader": "dalvik.system.PathClassLoader[DexPathList[[zip file \".../base.apk\"]...]]",
  "codeCacheDir":"/data/user/0/.../code_cache",
  "installed":   "ok",
  "adapterOk":   "built adapter1",
  "threadRan":   "yes"
}
```

So `JavaAdapter` and background threads **work** inside a UserService. The `Context` is reachable from
`ActivityThread.currentActivityThread().getApplication()` — `AppGlobals.getInitialApplication()` returns null under
`app_process`, which is why it is not enough on its own.

**The implementation still uses redirection, deliberately.** Not because a thread is impossible, but because the
file is the source of truth for size and preview either way, and redirection has one less moving part. A `line`
event stream stays available as a known-possible option (`docs/../design.md`, Open Questions). What must not
survive is the **wrong reason**.

**Lesson worth keeping:** the stack trace named `DefiningClassLoader`, which is Rhino's *fallback*, not the only
loader it can use. Reading it as "class definition is impossible" skipped the question "which loader, and why that
one?" — and this project already had the answer in `DexGeneratedClassLoader`.

第一个抓取设计把 logcat 通过 `BufferedReader` 接在 `java.lang.Thread` 上，以便同时发 `line` 事件。它失败了（栈见上）。

我当时得出结论「`app_process` 无法在运行时定义类，所以没有 `Runnable`，也就没有后台线程」。**这个结论在归因上错了。**
这里不能定义类的不是 `app_process`，而是**没装 `SecurityController` 的 Rhino context**。

**真正的原因是 `KeepAliveService` 少了一行。** `JavaAdapter` 把生成的字节码交给 context 的 `SecurityController`。
本项目早已解决：`DexGeneratedClassLoader.install(cx, ctx)` 装一个 dx 支撑的 controller，字节码走
JVM → dex → `DexPathList` 而不是 `ClassLoader.defineClass`。`RhinoContextFactory.onContextCreated` 会给 Rhino
**经工厂创建**的每个 context 装上它。`KeepAliveService` 不用工厂 —— 它直接调 `Context.enter()` —— 所以它的
context **没有** `SecurityController`，`JavaAdapter` 退回默认 `DefiningClassLoader`，而它的 `defineClass` 被 ART 拒绝。

装上之后实测（JSON 见上）：`installed: ok`、`adapterOk: built adapter1`、`threadRan: yes`。所以 UserService 里
`JavaAdapter` 和后台线程**是能用的**。`Context` 可以从
`ActivityThread.currentActivityThread().getApplication()` 拿到 —— `AppGlobals.getInitialApplication()` 在
`app_process` 下返回 null，单靠它不够。

**实现仍然选择重定向，这是有意的**：不是线程做不到，而是文件本来就要作为大小与预览的真源，重定向少一个活动部件。
`line` 事件流保留为「已知可行」的选项（见 design 的 Open Questions）。必须消失的是**错误的理由**。

**值得留着的教训：** 栈里写的是 `DefiningClassLoader`，那是 Rhino 的**回退**加载器，不是唯一能用的加载器。把它读成
「类定义不可能」跳过了「用的是哪个 loader、为什么是那个」—— 而这个项目早就在 `DexGeneratedClassLoader` 里备好了答案。

### 6. Rhino here has no RegExp support

`KeepAliveService` creates its Rhino `Context` with `optimizationLevel = -1` and no `RegExpProxy`, so **any regex
literal fails the whole file at load time**:

```
org.mozilla.javascript.EvaluatorException: 正则表达式不可用。
    at org.mozilla.javascript.ScriptRuntime.checkRegExpProxy
    at org.mozilla.javascript.CodeGenerator.generateRegExpLiterals
```

`node --check` passes — this is a Rhino capability, not a syntax error. It surfaced as "handler failed to load",
i.e. the layer looked unavailable rather than the script being wrong. `String.replace(/.../g, ...)` was replaced
with `split`/`join`.

`KeepAliveService` 用 `optimizationLevel = -1` 创建 Rhino `Context` 且未装 `RegExpProxy`，所以**任何正则字面量都会让
整个文件加载失败**（实测见上）。`node --check` 会通过 —— 这是 Rhino 的能力缺失，不是语法错。它表现为「handler
加载失败」，即看起来是层不可用而不是脚本写错。`String.replace(/.../g, ...)` 已换成 `split`/`join`。

### 7. `ProcessBuilder` needs `String[]`, and a Rhino array holds `ConsString`

```javascript
["a", "b"].concat(spec)     // elements are ConsString (a rope)
new ProcessBuilder(that)    // ArrayStoreException: ConsString cannot be stored in String[]
```

Every process spawn builds a real Java array element by element (`javaArgv` in `capture.js` and `LogLayers.js`).
The failure crossed the binder as an opaque `JavaException`, so it read as a start refusal with no visible cause.

每个进程启动都逐元素构造真正的 Java 数组（`capture.js` 与 `LogLayers.js` 里的 `javaArgv`）。该失败跨 binder 时变成
一个不透明的 `JavaException`，所以看起来是「启动被拒绝」而没有可见原因。

### 8. `destroy()` on a shell handle kills the shell, not the writer

The first redirect form was `sh -c 'logcat … > file'`. `destroy()` on that handle kills the **shell**:

```
stop reported    capture stopped, 23616 bytes
six seconds later file was 25915 and still growing
ps: logcat -v threadtime -s ... > /data/.../app-....log     <- alive
```

`pkill -f <path>` was added to chase it and did not reliably match — the path is only in the command line because
that form happens to put it there, which turned out to matter later (see **Who cleans up when the app dies**).

Two changes followed, and both are load-bearing:

1. **`pb.redirectOutput(File)` on `logcat` itself**, so the handle *is* the writer and `destroy()` reaches it.
2. **A `sh` guard around it anyway**, because the app dying is a case no in-process handle can cover. The guard is
   the shell again — but now deliberately, as a supervisor, not accidentally as a quoting device.

所以现在的形态是「有意的 shell 包装」，与最初那个「无意的 shell 包装」不同：前者是监控者，后者只是引号工具。
两者的区别在 **Who cleans up when the app dies** 一节。

### 8b. `pkill -f <output path>` matches nothing with `redirectOutput`

A direct consequence of fix (1), and the reason the first `reapOrphans` was a silent no-op:

```
logcat -v threadtime -s AppManifest:V ... chromium:V     <- argv, with no output path
```

`redirectOutput(File)` passes the file through a `ProcessBuilder` API, not through the command line, so the path
never appears in `/proc/<pid>/cmdline`. Any pattern built from the log path matches zero processes — and `pkill`
answers 1 for "matched nothing", which reads exactly like "there was nothing to reap".

Fixed by giving every writer a `__polyquine_capture_<timestamp>` marker **tag** in its argv. `-s` accepts any tag,
a tag nothing logs under never matches, so it changes no output and costs nothing. The `killByMarker` helper logs
`pkill`'s exit code for the same reason: "reaped nothing" and "the reap did not run" must not look identical.

`redirectOutput(File)` 让输出路径不再出现在命令行里（它走 API，不走 shell 重定向），所以任何基于日志路径的
`pkill -f` 都匹配不到东西 —— 而 `pkill` 对「没匹配到」返回 1，读起来就像「本来就没有需要清理的」。
修法是给每个写入方在 argv 里加一个 `__polyquine_capture_<ts>` marker **tag**。
### 9. `Color.rgb(...)` rendered yellow on white

Three secondary-text colours were written as `Color.rgb(110,110,110)` and rendered **yellow** in a screenshot. The
calls were replaced with `Color.parseColor("#6E6E6E")` — one literal that parses to the intended grey.

三处次要文字颜色写成 `Color.rgb(110,110,110)`，截图里渲染成了**黄色**。已改为 `Color.parseColor("#6E6E6E")` ——
一个能解析成目标灰色的字面量。

### 10. The asset is under the app's own `assets/`, not proot's

`ProotRuntime.getAssetRoot(ctx)` points at **proot's** assets. The tag list lives at
`files/polyapps/logging/assets/logcat-tags.txt`, so reading through the proot root reported it missing on every start
and capture silently fell back to `["chromium"]` alone.

`ProotRuntime.getAssetRoot(ctx)` 指向 **proot 的**资产。tag 列表在 `files/polyapps/logging/assets/logcat-tags.txt`，
所以经 proot 根读取每次都说缺失，抓取静默退化成只有 `["chromium"]`。

### 11. `stateOf` read before the request says `not-requested`

`LogUserService.run` performs the binding request itself, so reading `UserServiceBinder.stateOf(tag)` **before**
calling it reports `not-requested` while the binding it then starts is `binding`:

```
probeUserService: error=not bound state=not-requested r.state=binding
```

`pending` never became true, so the first Start after a cold launch refused with "cannot capture" while the binding
was merely in flight — the app looked broken once and fine afterwards. The authoritative state is `r.state`, read
after requesting.

`LogUserService.run` 自己发起绑定请求，所以在调用它**之前**读 `stateOf(tag)` 会报 `not-requested`，而它随后启动的绑定
是 `binding`（实测见上）。`pending` 因此永不为真，冷启动后第一次 Start 会在绑定其实正在进行时报「无法抓取」——
app 看起来坏一次然后就好。权威状态是 `r.state`，在请求之后读。
