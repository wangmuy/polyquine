# Design

## Context

See `proposal.md` — Why. This section records only the measured facts that shaped the approach, because each
one invalidated an assumption that looked obviously true beforehand.

参见 `proposal.md` 的 Why。本节只记录塑造了方案的那些实测事实，因为每一条都推翻了一个事先看来显然成立的假设。

```text
+------------------------------------------------------------------+
|  Measured on: vivo V2329A / Android 16 / API 36                  |
|  app uid 10426, domain u:r:untrusted_app_27                      |
+------------------------------------------------------------------+

  /dev/socket/logdr     srw-rw-rw-   <- looks world-writable
  app uid access        Permission denied (SELinux on top of mode)

  logcat as app uid     exit 0, ZERO bytes of output
                        <- the worst shape of failure: it "succeeds"

  app process           u:r:untrusted_app_27:s0:c170,c257,c512,c768
  proot child           u:r:untrusted_app_27:s0:c170,c257,c512,c768
                        <- children inherit the domain; sandbox gives nothing

  adb shell             u:r:su:s0        can read logcat
  which su              NO_SU            (7 paths checked, 6 common + KSU/AP)
                        <- "the device is rooted" != "the app can use su"

  Shizuku package       installed
  Shizuku service       frozen
  rish -c id            "socket exists but nothing is listening (stale node)"
                        "the Shizuku manager app is frozen, so no command ran"
                        <- "installed" != "usable"

  app pid               30654
  WebView pid           30723
                        <- --pid would drop chromium's lines exactly
```

Two consequences drive the whole design: capture cannot be done by the app reading logcat itself under **any**
in-app execution path, and every availability signal a user would consider authoritative can be false.

两个后果驱动整个设计：在任何 app 内的执行路径下，app 自己都读不到 logcat；而用户会当作权威的每一个可用性信号
都可能为假。

## Goals / Non-Goals

**Goals**

- Capture on a device that has su or a usable Shizuku, with no host machine involved.
- Keep capturing across app switches.
- Fail loudly and specifically when nothing is usable, rather than producing an empty file.
- Keep the tag allow-list derived from source so it cannot drift.

**Non-Goals**

- Capturing on a device with neither su nor a usable Shizuku. Rejected rather than approximated — see Decision 4.
- Splitting a session's file by size. One session, one file, per the chosen retention rule.
- Reading logcat without privilege. Established as impossible in-app; see Context.
- A launcher control. Rejected — see Decision 6.

**目标**

- 在有 su 或可用 Shizuku 的设备上抓取，不接宿主机。
- 跨 app 切换不中断。
- 没有可用层时**明确且具体地**失败，而不是产出空文件。
- tag 白名单从源码派生，不会漂移。

**非目标**

- 既无 su 又无可用 Shizuku 的设备上的抓取。否决而非近似 —— 见决策 4。
- 按大小切分会话文件。一次会话一个文件，遵守所选保留规则。
- 无特权读 logcat。已确立在 app 内不可能；见 Context。
- 启动器控件。已否决 —— 见决策 6。

## Decisions

### Decision 1: Capture runs in a foreground Service, not in the app's page or an Activity

A plain `startService` process is reclaimed almost immediately on this ROM — the precedent in
`rhinoapp-src/virtdisp/service.js` records a window that "flashes and disappears" without `startForeground`.
Capture has the same shape: the user starts it, then leaves to reproduce the problem, which is precisely when the
process would be backgrounded.

*Alternative considered:* host the capture loop in the logging app's `index.js`. Rejected — closing the app would
end capture, which is the one thing the feature must survive.

*Alternative considered:* a plain `ScriptedService` without `startForeground`. Rejected for the reason above.

**Consequence:** `startForeground` needs a `NotificationChannel` on API 26+, and **silently fails without one** —
recorded in `service.js` already. The logging service must create the channel before its first `startForeground`.

### 决策 1：抓取跑在前台 Service 里，不在页面或 Activity 里

普通 `startService` 的进程在这个 ROM 上几乎立刻被回收 —— `rhinoapp-src/virtdisp/service.js` 的先例记着：没有
`startForeground` 时窗口「闪一下就没了」。抓取是同一形状：用户启动它，然后离开去复现问题，而那正是进程会被切到
后台的时刻。

*已考虑的替代：* 把抓取循环放在 logging app 的 `index.js` 里。否决 —— 关闭 app 就结束抓取，而这恰是本功能必须
存活的一件事。

*已考虑的替代：* 普通 `ScriptedService` 不调 `startForeground`。因上一条否决。

**后果：** `startForeground` 在 API 26+ 需要一个 `NotificationChannel`，而且**没有 channel 时会静默失败** ——
`service.js` 里已记录这一点。logging 服务必须在第一次 `startForeground` 之前建好 channel。

### Decision 2: Availability is probed by executing a command, never by inspecting state

Both user-visible signals were false on the reference device, in opposite directions: Shizuku installed but
frozen, and root available through `adb` but with no `su` the app can run. A probe therefore runs the layer's own
command and checks the reported identity:

```text
layer 1:  su -c id            expect uid=0         timeout 5s
          paths: /system/bin/su /system/xbin/su /sbin/su /su/bin/su
                 /debug_ramdisk/su /data/adb/ksu/bin/su /data/adb/ap/bin/su
                 plus PATH lookup

layer 2:  rish -c id          expect uid=0 or uid=2000   timeout 10s
```

5 s on layer 1 because Magisk-style managers show a grant prompt a human must tap; a shorter timeout reports
"unavailable" for a layer the user is about to approve. 10 s on layer 2 because `rish` legitimately takes seconds
when it is working, and the timeout has to be long enough to distinguish slow from frozen.

*Alternative considered:* check `pm list packages` for Shizuku, or `ro.build.type`/`su`-path existence for root.
Rejected — both are exactly the signals measured to be misleading.

### 决策 2：可用性靠真跑命令探测，绝不看状态

两个用户可见的信号在参考设备上都是假的，而且方向相反：Shizuku 装着但被冻结；`adb` 有 root 但 app 跑不到 `su`。
所以探测真跑该层自己的命令并检查报告的身份：

```text
第 1 层:  su -c id            期望 uid=0          超时 5s
          路径: /system/bin/su /system/xbin/su /sbin/su /su/bin/su
                /debug_ramdisk/su /data/adb/ksu/bin/su /data/adb/ap/bin/su
                外加 PATH 查找

第 2 层:  rish -c id          期望 uid=0 或 uid=2000   超时 10s
```

第 1 层 5 秒，因为 Magisk 类管理器会弹一个要人点的授权框，超时太短会把用户马上要批准的一层报成「不可用」。
第 2 层 10 秒，因为 `rish` 正常工作时本来就要几秒，超时必须长到能区分「慢」和「冻结」。

*已考虑的替代：* 用 `pm list packages` 查 Shizuku，或用 `ro.build.type`/`su` 路径存在性查 root。否决 ——
这两个正是实测中被证明会误导的信号。

### Decision 3: Tag allow-list, because process-id filtering drops WebView

Measured: the app process is pid 30654 and its WebView is pid 30723. `logcat --pid=<app>` would exclude every
`chromium` line, which is the line class that WebView debugging needs most — and WebView is where recent failures
(`OCPAGE`, `EarlyPolyfill failed`, the `出了点问题` error boundary) have lived.

Tag filtering is cross-process: a tag string matches wherever it is logged. So the allow-list can include
`chromium` alongside the app's own tags and see both.

*Alternative considered:* capture everything and filter later. Rejected — the volume is large and the retained
count is small, so noise would push out signal.

**Derivation, not transcription.** The project has been bitten four times by "two hand-maintained copies of one
fact" (`AGENTS.md`, "单一事实源"). A hand-written tag list would be the fifth. The list is therefore derived at
build time by scanning the Kotlin `TAG` declarations.

The scan needs a filter, not just a regex: a naive match over `const val *TAG* = "..."` in this tree also captures
`".staged"`, a file-marker constant that is not a log tag. The extractor must exclude non-log constants — the
practical rule is to accept a value only when `Log.*` is called with that `TAG` identifier in the same file.

### 决策 3：用 tag 白名单，因为按进程 id 过滤会丢掉 WebView

实测：app 进程是 pid 30654，它的 WebView 是 pid 30723。`logcat --pid=<app>` 会排除每一行 `chromium`，而那正是
WebView 调试最需要的一类行 —— 而近期故障（`OCPAGE`、`EarlyPolyfill failed`、`出了点问题` 错误边界）就在那里。

tag 过滤是跨进程的：一个 tag 字符串在哪儿打的都能匹配。所以白名单可以把 `chromium` 和 app 自己的 tag 并列，
两者都能看到。

*已考虑的替代：* 全量抓、之后再过滤。否决 —— 体量大而保留数量少，噪声会把信号挤掉。

**派生，不是抄写。** 本项目已经因为「同一个事实两份手工副本」被咬了四次（`AGENTS.md`「单一事实源」）。
手写 tag 列表会是第五次。所以列表在构建期扫 Kotlin 的 `TAG` 声明派生。

扫描需要过滤，不只是正则：在这棵树上对 `const val *TAG* = "..."` 做朴素匹配还会抓到 `".staged"`，那是个文件
标记常量、不是日志 tag。提取器必须排除非日志常量 —— 实用判据是：只有当同一个文件里用那个 `TAG` 标识符调用过
`Log.*` 时才接受该值。

### Decision 4: No partial layer — refuse instead of degrading

An in-process `tee` was designed and rejected. It would wrap ~131 `Log.*` call sites so the app keeps a second
copy of its own log lines without any privilege. It works, and it captures nothing from chromium, because
chromium logs from its own process and never calls into this app's Kotlin.

That failure mode is subtle in the worst way: the user asks "did you get the log?", gets a file, and the file is
missing exactly the lines a WebView fault lives in. A refusal is more useful than a plausible-looking partial file.

*Alternative considered:* three layers (su → Shizuku → tee) with tee as the floor, showing the layer in the output.
Rejected on the user's decision after the 131-site cost and the chromium gap were both measured.

**Consequence:** the app must be explicit that capture is unavailable rather than silently doing something weaker.

### 决策 4：不做部分层 —— 拒绝而非降级

曾设计并否决了一个进程内 `tee`。它会包住约 131 处 `Log.*` 调用点，让 app 无需任何特权就留一份自己的日志。
它能用，但**抓不到 chromium 的任何一行**，因为 chromium 从它自己的进程打日志，从不调用本 app 的 Kotlin。

这个失败模式以最糟的方式隐蔽：用户问「日志拿到了吗」，得到一份文件，而文件恰好缺了 WebView 故障所在的行。
拒绝比一份看起来像样的部分文件更有用。

*已考虑的替代：* 三层（su → Shizuku → tee）以 tee 为下限，并在输出里标注层。在 131 处改动和 chromium 缺口都被
实测之后，按用户决定否决。

**后果：** app 必须明确表达「抓取不可用」，而不是静默做一件更弱的事。

### Decision 5: One file per session, retain five

A file is created at Start and closed at Stop. On Stop, if more than five captured files exist, the oldest are
deleted until five remain. The size cap is therefore a function of session length, not of the writer.

*Alternative considered:* split at a size threshold (e.g. rotate at 10 MB). Rejected by the user's choice; it also
makes "which file covers the failure?" ambiguous, since one session would span several files.

**Trade-off accepted:** a long session produces one large file, and a user who captures five sessions today loses
yesterday's log. The interface must show each file's size and time span so the retained window is visible rather
than discovered as a deletion.

### 决策 5：一次会话一个文件，保留五个

Start 时建文件，Stop 时关闭。Stop 时若已抓文件超过五个，删最旧的直到剩五个。所以体积上限是会话时长的函数，
而不是写入方的函数。

*已考虑的替代：* 按体积阈值切分（例如 10 MB 轮转）。按用户选择否决；它还会让「哪个文件覆盖了那次故障」变得含糊，
因为一次会话会跨好几个文件。

**接受的取舍：** 长会话产生一个大文件；今天抓了五次的用户会丢掉昨天的日志。界面必须显示每个文件的大小与时间范围，
让保留窗口可见，而不是以「被删了」的形式被发现。

### Decision 6: No launcher control

A single top-bar button cannot express capturing / which layer / how large, and it would make `home` depend on
another app's live state — the two apps would then have to agree on how "capturing" is represented. The launcher is
a grid of apps that each own their own state; keeping that boundary is worth more than one saved tap.

*Alternative considered:* a status dot in `home`'s top bar that deep-links into the logging app. Rejected by the
user for the same dependency reason.

### 决策 6：不加启动器控件

一个顶栏按钮表达不了「正在抓 / 走哪层 / 多大」，而且会让 `home` 依赖另一个 app 的实时状态 —— 两个 app 从而必须就
「正在抓」如何表示达成一致。启动器是一组各自拥有自己状态的 app；守住这条边界比省一次点击更值。

*已考虑的替代：* `home` 顶栏一个状态点，点进去深链到 logging app。按用户决定以同一依赖理由否决。

### Decision 7: `filemanager` gains an optional starting path rather than the logging app previewing files

The logging app can list and open files; it should not also become a log viewer. `filemanager` already renders
text files with Edit and Export, and already exports through SAF — reusing it means zero new export code.

The change to `filemanager` is additive: `HummerPageActivity` already forwards `extra_app_name`, and forwards
`extra_initial_path` the same way. Absent the extra, `filemanager` opens at `filesDir` exactly as before.

### 决策 7：给 `filemanager` 加可选起始路径，而不是让 logging app 自己预览

logging app 可以列出和打开文件；它不该同时变成一个日志查看器。`filemanager` 已经在渲染文本文件（Edit/Export），
也已经通过 SAF 导出 —— 复用它意味着**零新的导出代码**。

对 `filemanager` 的改动是纯增量：`HummerPageActivity` 已经转发 `extra_app_name`，用同样方式转发
`extra_initial_path`。不传该 extra 时，`filemanager` 仍从 `filesDir` 起步，与之前完全一致。

## Risks / Trade-offs

**Risk: the tag allow-list omits a tag whose lines are needed.**
→ Derived at build time from source, so a new tag is present without anyone remembering. The residual gap is a tag
declared in a form the extractor does not recognise; the extractor's failure must be visible (log the derived
count at build time) rather than silent.

**Risk: a layer reports available, then dies mid-session.**
→ The session must detect the writer's exit and surface it, rather than leaving the UI saying "capturing" over a
dead process. The Stop path must still close and keep whatever was written.

**Risk: five retained files are too few to reach the event being investigated.**
→ Accepted per the user's choice. Mitigate by showing the retained files' time span, so the window is visible
before the user starts a session that will push out what they need.

**Risk: a long session produces a file large enough to be awkward to open in `filemanager`.**
→ Accepted: one file per session. The size is displayed while capturing, so the user can stop and start.

**Risk: `startForeground` silently fails without a channel.** → Create the channel before the first call; the
precedent in `service.js` already records this failure mode.

**风险：tag 白名单漏掉某个需要的 tag。**
→ 构建期从源码派生，新 tag 不需要谁记得就在里面。残余缺口是「以提取器不认识的写法声明的 tag」；提取器的失败
必须**可见**（构建时打印派生出的条数），而不是静默。

**风险：某层报告可用，会话中途死掉。**
→ 会话必须检测写入方退出并呈现出来，而不是让界面在死进程上继续显示「正在抓」。Stop 路径仍必须关闭并保留已写的部分。

**风险：保留五个文件不足以覆盖要查的那次事件。**
→ 按用户选择接受。缓解：显示保留文件的时间范围，让用户在启动一个会挤掉所需文件的会话**之前**就看到窗口。

**风险：长会话产生的文件在 `filemanager` 里打开很费劲。**
→ 接受：一次会话一个文件。抓取过程中显示体积，用户可自行停止再开始。

**风险：没有 channel 时 `startForeground` 静默失败。** → 第一次调用前建好 channel；`service.js` 的先例已记录该
失败模式。

## Migration Plan

Additive. A new app directory plus an optional extra on `filemanager`.

1. Land the tag-list derivation and confirm the generated list contains the expected entries (and excludes
   `.staged`). Without this the feature captures nothing useful, and the failure is a short file rather than an
   error.
2. Land `filemanager`'s `extra_initial_path` with the fallback path unchanged, and verify launching without the
   extra still opens at `filesDir`.
3. Land the logging app. Its service and probe can be exercised on a device with su, and on one with only
   Shizuku, and on this reference device where both are currently unusable — that last case is the refusal path
   and must be seen, not assumed.

Rollback: remove the app directory. `filemanager`'s extra is optional, so it needs no rollback — an absent extra is
the pre-change behaviour.

## Open Questions

- Whether to show the log tail live inside the logging app while capturing. Deferrable: the file is readable
  through `filemanager` during capture, so this is a convenience, not a requirement.
- Whether the retained-file window should be counted in files or in age. Currently files (five), per the user's
  choice; switching to age would not change any requirement in `spec.md`.

- 是否在抓取时于 logging app 内实时显示日志尾部。可延后：抓取期间文件已可通过 `filemanager` 读到，所以这是便利，
  不是要求。
- 保留窗口按文件数还是按时间计。目前按文件数（五个），依用户选择；改成按时间不会改变 `spec.md` 里的任何要求。
