# Design

## Context

See `proposal.md` — Why. This section records only the measured facts that determined the shape, because each one
closed off an option that looked obviously right beforehand.

参见 `proposal.md` 的 Why。本节只记录决定了方案形状的实测事实，因为每一条都关掉了一个事先看来显然正确的选项。

```text
Measured on: vivo V2329A / Android 16 / API 36.  TUI session: uid 10426, u:r:untrusted_app_27

  am start -n com.android.settings/.Settings
    SecurityException: Permission Denial:
      package=com.android.shell does not belong to uid=10426
    -> --user 0 makes no difference (measured)
    -> making /system/bin reachable makes no difference (measured: reachable, still refused)

  content query --uri content://settings/system
    SecurityException: getContentProviderExternal()
      needs ACCESS_CONTENT_PROVIDERS_EXTERNALLY  (protectionLevel signature)

  dumpsys activity
    Permission Denial: missing android.permission.DUMP

  service call SurfaceFlinger 1008 i32 1
    Result: Parcel(Error: 0xffff... "Operation not permitted")

  cmd activity get-config      OK      <- app uid can use `cmd` for some subcommands
  cmd package list packages    OK
  service list                 OK      Found 479 services
  getprop                      OK
```

The decisive one is the first: `am` is a shell script that calls `cmd activity`, and `cmd` presents itself to
`ActivityManagerService` as `com.android.shell`. The refusal happens at the service, on the caller's identity, before
the intent is read. That is why neither a wrapper nor a PATH change can reach it.

决定性的是第一条：`am` 是调用 `cmd activity` 的 shell 脚本，`cmd` 向 `ActivityManagerService` 自称
`com.android.shell`。拒绝发生在服务端、检查调用者身份的地方，在读取 intent 之前。所以 wrapper 和改 PATH 都到不了那里。

## Goals / Non-Goals

**Goals**

- Make activity start, broadcast send, provider query, and service operations reachable from the sandbox.
- Require no privilege for the cases that do not need it.
- Make every reply say which path answered, so "worked" and "worked because of privilege" are distinguishable.
- Make a refused operation name the permission, so the agent's next step is obvious.

**Non-Goals**

- Reproducing `dumpsys`. Its output is per-service human text; there is no shared contract to implement against.
- Making `am`/`content`/`dumpsys` themselves work. Measured twice; the refusal is upstream of anything a wrapper
  controls.
- Covering providers that declare signature-level read permissions.

**目标**

- 让 Activity 启动、广播发送、Provider 查询、Service 操作在沙箱内可达。
- 不需要特权的场景不引入特权。
- 每个回复都说明哪条路径回答，使「做到了」与「因为有特权才做到」可区分。
- 被拒绝的操作要指名权限，让 agent 的下一步显而易见。

**非目标**

- 复现 `dumpsys`。它的输出是逐服务的人读文本，没有可实现的共享契约。
- 让 `am`/`content`/`dumpsys` 本身可用。两次实测；拒绝发生在 wrapper 控制不到的上游。
- 覆盖声明 signature 级读权限的 provider。

## Decisions

### Decision 1: A new `android` CLI, not a rewritten `am` wrapper

`am` takes dozens of flags that exist for a shell tool and have no meaning on the Java path:

```
start-activity [-D] [-N] [-W] [-P <FILE>] [--start-profiler <FILE>] [--sampling INTERVAL]
        [--clock-type <TYPE>] [--streaming] [--profiler-output-version NUMBER]
        [-R COUNT] [-S] [--track-allocation] [--user <USER_ID> | current] [--suspend] <INTENT>
```

A wrapper that intercepted `am` and routed it through the socket would have to re-implement that argument grammar —
and then either drop the flags (so it is not `am`) or implement profiling and debugging over a JSON request (which
the Java path does not offer). Either way an agent that "knows `am`" would be learning a different tool under a
familiar name.

*Alternative considered:* keep the `am` name and translate. Rejected on the argument grammar above, and on the reply
format: `am` answers in human text and the six existing CLIs answer in JSON, so a translating wrapper has to pick
one and be wrong for the other audience.

*Alternative considered:* extend `virtdisp launch`, which already starts activities. Rejected because it only targets
a virtual display and needs privilege; the common case is "start an app on the main display, no privilege".

**决策 1：新增 `android` CLI，而不是重写 `am` wrapper。** `am` 有几十个为 shell 工具而设、在 Java 路径上没有意义的
标志。拦截 `am` 并转 socket 的 wrapper 要么重实现那套参数语法，要么丢参数（那就不是 `am` 了）。agent「知道 `am`」
反而会在熟悉的名字下学到另一个工具。曾考虑扩展现有的 `virtdisp launch`，但它只能投向虚拟屏且需要特权。

### Decision 2: The app process is the first path for every operation

Measured in `ScriptedActivity`, 26 probes, 20 succeeded. The relevant ones:

| operation | app process |
|---|---|
| `startActivity` to another app | OK |
| `startActivity` by explicit component | OK |
| unexported activity | `ActivityNotFoundException` (not a permission error) |
| explicit broadcast to own receiver | OK |
| implicit broadcast, own action | OK |
| protected system broadcast | `SecurityException: not allowed` |
| `Settings.Global` / `Secure` / `System` read | OK |
| `ContentResolver.query` on the app's own provider | OK |
| `media` provider query | OK |
| `contacts` provider query | `SecurityException` (needs `READ_CONTACTS`) |
| `getRunningTasks` / `getRunningAppProcesses` / `getRunningServices` | OK, but each returns **1** — only itself |
| `killBackgroundProcesses` | needs `KILL_BACKGROUND_PROCESSES` |

The important row is the *first* one: the operation `am start` was wanted for works here, with no privilege at all.
So the common case never touches Shizuku — which matters because Shizuku was measured to freeze unpredictably.

**决策 2：app 进程是每个操作的第一条路径。** 实测 26 项 20 项成功。最关键的一行是第一条：`am start` 想要的操作在这里
无需任何特权就能用。所以常见场景永远不碰 Shizuku —— 这很重要，因为实测 Shizuku 会不可预测地冻结。

### Decision 3: The privileged path is a bound UserService, not `rish`

`rish` reaches uid 0 but through a broadcast fallback that a frozen manager eats. Measured during this exploration:
four consecutive wake attempts all answered

```
Request timeout. The connection between the current app ... and Shizuku app may be blocked ...
rish: Shizuku 界面进程被系统冻结，广播被丢弃，命令没有执行。
```

A bound UserService has the same identity without the broadcast hop. `README` precedent: `virtdisp` starts activities
from a UserService through `IActivityTaskManager.startActivityAsUser(callingPackage = "com.android.shell")`, which is
the identity `am` fails to present — available to uid 0 and, by measurement, sufficient for the launch.

**One measured caveat, and it is why path 1 comes first:** uid 0 cannot do everything the app can.
`clipboard`'s history records a UserService that could *write* the clipboard but not read it back —
`SecurityException: Unable to find app for caller ... (pid=...) when getting primary clip`, because `AMS` has no
process record for an `app_process` service. Privilege is not a superset; it is a different set.

**决策 3：特权路径用绑定的 UserService，不用 `rish`。** `rish` 能到 uid 0，但走广播回退，被冻结的管理器会吃掉
（本次实测连续 4 次唤醒失败）。绑定的 UserService 身份相同但少了广播这一跳。先例：`virtdisp` 在 UserService 里用
`startActivityAsUser(callingPackage="com.android.shell")` 启动 Activity —— 正是 `am` 无法呈现的那个身份。
**一条实测告诫**：uid 0 做不到 app 能做的一切。`clipboard` 的历史记录了一个能写不能读的 UserService，因为 `AMS`
没有 `app_process` service 的进程记录。特权不是超集，是另一个集合。

### Decision 4: The reply carries the path, because "ok" is not the whole answer

A capability that sometimes needs privilege and sometimes does not has two different meanings of success, and an
agent debugging a device should know which it got:

```json
{"ok": true, "via": "app",          "component": "com.android.settings/.Settings"}
{"ok": true, "via": "user-service", "component": "com.android.settings/.Settings"}
```

The first says the device permits this. The second says it permits it only with Shizuku awake — which is a fact
about the device worth carrying, because the same call will fail later if Shizuku freezes.

**决策 4：回复携带路径。** 有时需要特权、有时不需要的能力，其「成功」有两种含义，调试设备的 agent 应当知道拿到的是哪种。
第一条说明设备允许；第二条说明只有 Shizuku 醒着才允许 —— 这是关于设备的、值得传递的事实，因为 Shizuku 一旦冻结，
同样的调用就会失败。

### Decision 5: `rc=0` is not success, and the CLI must not rely on it

Measured in the sandbox:

```
content query  ->  rc=0, stdout "Error while accessing provider:settings"
dumpsys        ->  rc=0, stdout "Permission Denial: can't dump ActivityManager ..."
```

The shell commands report failure on stdout and exit 0. So the CLI cannot wrap them and pass the exit code through —
it has to decide success from the answer it parsed. The same applies to the Java path: a `SecurityException` is
caught and turned into `{"ok": false, ...}`, never into a zero exit with an error string.

**决策 5：`rc=0` 不等于成功，CLI 不得依赖它。** shell 命令把失败写在 stdout 上并以 0 退出。所以 CLI 不能包一层再透传
退出码 —— 它必须从解析到的答案判断成功。Java 路径同理：`SecurityException` 被捕获并转成 `{"ok": false, ...}`，
绝不变成「退出 0 + 错误字符串」。

### Decision 6: The wrappers stay, and stay dumb

`polyquine-clis` already installs `am`/`pm`/`cmd`/`dumpsys` wrappers under the `androidCommands` toggle. They do one
thing — `pm` gets `--user 0` appended, stdin is `/dev/null`, stdout goes to a file and is relayed — and then call the
real binary. That is the only form of wrapper that does not change semantics, and it is kept.

What it must not become: a wrapper that pretends `am` works. Measured, the current `androidCommands=true` state is
**worse** than `command not found`:

```
Starting: Intent { cmp=... }        <- looks like progress
Exception occurred while executing  <- failed
rc=0                                <- and says success
```

So the toggle keeps its meaning as "make the reachable commands reachable", and the new CLI is separate.

**决策 6：wrapper 保留，但保持简单。** 现有 wrapper 只做一件事（`pm` 补 `--user 0`、stdin 接 `/dev/null`、
stdout 落文件再转发），然后调用真二进制。这是唯一不改变语义的 wrapper 形式，予以保留。
它**不得**变成假装 `am` 可用的东西：实测当前的 `androidCommands=true` 比 `command not found` 更糟 ——
打印 `Starting: Intent {...}`、抛异常、然后以 0 退出。

## Risks / Trade-offs

**Risk: an operation succeeds on one device and fails on another, because the app-uid path depends on the target's
export and permissions.** → The reply names which path answered and which permission was missing, so a difference
between devices shows up as a named permission rather than as "works here, not there".

**Risk: Shizuku freezes mid-session, so a second identical call fails.** → Path 1 is tried first, so the freeze only
affects operations that needed privilege anyway; and the freeze is reported as what it is (`frozen`, not `not
installed`).

**Risk: `getRunningTasks`/`getRunningServices` return only this app's own entries** (measured: 1 each, where the
privileged path would see all). → The reply states the visible count and, when it is 1, says the list is limited to
this app rather than presenting "1 task" as the device's task count.

**Risk: the CLI's help grows to the point an agent does not read it.** → Four groups, one verb or two each, and the
help states why `am` is not the route in one sentence rather than explaining the identity assertion.

**发现（实现期间实测）：往本 app 自己的虚拟屏启动应用，也不需要特权。** 这一条推翻了 design 初稿的隐含假设——
当时以为「虚拟屏启动 = 特权」。实测 `SafeActivityOptions.checkPermissions()` 对 `DisplayInfo.ownerUid` 匹配的调用方
放行，而虚拟屏由本 app 的 UserService 创建，owner 记的是本包名；app uid `u0a426` 与 owner uid `0` 不同，检查仍然通过，
因为比对解析的是**包名**。三种情形：本 app 的屏存在 -> app 进程成功；屏不存在 -> `SecurityException` 点名
`INTERNAL_SYSTEM_WINDOW`；display 0 -> 从不设门禁。**建屏仍需特权**（四个 signature 权限未变），变便宜的只有「启动」
这一步。`virtdisp launch` 因此改成先走 app 进程，只在被权限拒绝时落到特权路径；带 `windowingMode` 的直接走特权，
因为 `ActivityOptions` 里没有任务管理器路线认得的等价物。详见 `docs/SCREEN_CONTROL.md` 的
"Launching onto a display we own needs no privilege"。
**风险：某个操作在一台设备成功、另一台失败，因为 app-uid 路径取决于目标的导出性与权限。**
→ 回复会说明走了哪条路径、缺哪个权限，所以设备差异表现为一个具名权限，而不是「这里行那里不行」。

**风险：Shizuku 会话中途冻结，导致第二次相同调用失败。** → 先走路径 1，所以冻结只影响本来就需要特权的操作；
且冻结会如实报告为 `frozen` 而非 `not installed`。

**这一条在实现时被实测修正了，值得记下来。** 原本的假设是"冻结的 manager 会让特权路径失败"，实测不是：
`am force-stop moe.shizuku.privileged.api` 之后，`shizuku_server`（由 root 启动）照旧运行，`probe` 仍然在 677 ms
内回答 `{"ok":true,"state":"connected"}`。这反而是 design 里那条主张的实证 —— `rish` 走广播、会被冻结的 manager
吃掉，而绑定的 UserService 直达 server、不受影响。真正无法在本机构造的是"binder 彻底不可达"，因为没有 root 去停
server。所以验证改为"等待有上界"：实测 `stub ready after 600 ms`，上限 `BIND_WAIT_MS = 4000`，最坏 4 秒、永不无限挂住。

**风险：`getRunningTasks`/`getRunningServices` 只返回本 app 的条目**（实测各 1 条，而特权路径能看到全部）。
→ 回复会说明可见条数，并在只有 1 条时说明列表限于本 app，而不是把「1 个任务」当作设备的任务总数呈现。

## Migration Plan

Additive; no existing behaviour changes.

1. Land the CLI and its app, with path 1 only. Exercise the measured-OK operations on a device with no Shizuku — the
   point is that they work there.
2. Add path 2 behind the same commands, and confirm the reply's `via` changes with the path.
3. Add the `android` wrapper to `polyquine-clis` (LF endings — a CRLF here was measured to break a shell script with
   `$'\r': command not found`), and one row to `CLI_FOR_AGENTS.md`.
4. Verify on a device **without** Shizuku that path-1 operations still answer, and that path-2 operations name the
   missing privilege instead of hanging.

Rollback: remove the app directory and the wrapper line. Nothing else depends on it.

## Open Questions

- Whether `service` should offer `bind` (hold a connection and call methods) or only `start` plus a liveness check.
  Deferrable: binding means holding state across CLI invocations, which none of the existing CLIs do.
- Whether provider `call` (as opposed to `query`) is worth exposing. It needs the target's own AIDL knowledge per
  provider, so it may be better as a per-provider CLI than as a generic verb.

- `service` 是否应提供 `bind`（保持连接并调用方法），还是只做 `start` 加存活检查。可延后：绑定的意思是跨 CLI 调用保留
  状态，而现有 CLI 都不这么做。
- Provider 的 `call`（相对于 `query`）是否值得暴露。它需要逐 provider 的 AIDL 知识，可能更适合做成专用 CLI 而不是
  通用动词。
