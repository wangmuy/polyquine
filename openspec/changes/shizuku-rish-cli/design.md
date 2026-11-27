# Design

## Context / 背景

See `proposal.md` — Why. The constraints below are all **measured on the target device**
(vivo V2329A, API 36, arm64, Shizuku 13.6.0 running as **uid 0**); each one changes a decision, so
none are assumed.

See `proposal.md` — Why。以下约束全部**真机实测**（vivo V2329A / API 36 / arm64 / Shizuku 13.6.0，
以 **uid 0** 运行），每一条都影响决策，没有假设。

- The sandbox shares the app's uid **and** SELinux domain (`u:r:untrusted_app_27`), so anything the
  app can do, the agent already can. There is no "hand privilege to the sandbox" problem — only
  "make this uid privileged".
  <br>沙箱与 app **同 uid、同 SELinux 域**，所以 app 能做的 agent 已能做。不存在「把特权传给沙箱」
  的问题，只有「让这个 uid 变特权」。
- An installed APK is **readable** by an ordinary app: the APK is `r--r--r--` and `/data/app` is
  `drwxrwx--x`, i.e. others hold `x` (traverse) but not `r` (list). `pm path` supplies the exact
  path. Verified by reading the ZIP magic and extracting `rish_shizuku.dex` from the real app domain.
  <br>已安装 APK 对普通 app **可读**：`/data/app` 是 `drwxrwx--x`（others 有 `x` 无 `r`），`pm path`
  给出确切路径。已实测在真实 app 域读出 ZIP magic 并抽出 dex。
- Shizuku pushes its binder to a package whose **`requestedPermissions` contain**
  `moe.shizuku.manager.permission.API_V23` (`BinderSender.sendBinder`). That permission is declared
  by the `provider` aar, so depending on it is what makes this app eligible.
  <br>Shizuku 只向**声明了** `API_V23` 权限的包推 binder，该权限由 `provider` aar 声明。
- `Shizuku.checkSelfPermission()` **throws** when no binder has arrived; it does not return DENIED.
  <br>无 binder 时 `checkSelfPermission()` **抛异常**，不返回 DENIED。

## Goals / Non-Goals / 目标与非目标

**Goals:**
- One CLI, callable by an agent that only knows `sh -c`, that runs commands as Shizuku's identity.
- The app's UI can state precisely which of the four stages is blocking.
- The whole Shizuku API becomes reachable from Rhino (`Packages.rikka.shizuku.*`) for later scripts.

**目标：**
- 一个 CLI，任何只会 `sh -c` 的 agent 都能调用，以 Shizuku 的身份运行命令。
- app 的界面能准确说出四个阶段里是哪一个卡住了。
- 整个 Shizuku API 都能从 Rhino 里够到（`Packages.rikka.shizuku.*`），供后续脚本使用。

**Non-Goals:**
- Not implementing `ShizukuBinderWrapper` system-service calls (install/getUsers) in this change.
  `rish` covers command execution, which is what agents need; the wrapper is a separate capability
  and needs no new plumbing once the binder is available.
- Not creating a `UserService`. Its value is running *our* Java at uid 0; the only reason it was
  considered was reading Shizuku's APK, which needs no privilege at all.
- Not making authorization automatic. It is one user tap, once.

**非目标：**
- 本次不做 `ShizukuBinderWrapper` 的系统服务调用（install/getUsers）。`rish` 已覆盖命令执行，那才是
  agent 需要的；wrapper 是另一项能力，等 binder 可用之后它不需要任何新的管线。
- 不建 `UserService`。它的价值是以 uid 0 跑*我们的* Java；当初唯一考虑它的理由是读 Shizuku 的 APK，
  而读那个完全不需要特权。
- 不把授权做成自动的。它只需要用户点一下，且只点一次。

## Decisions / 决策

### D1. Depend on `api` + `provider` as `implementation`, not `compileOnly`

Both reasons the requester gave depend on this: the permission check needs the binder (so `provider`
is required for eligibility), and `implementation` is what puts `rikka.shizuku.*` on the runtime
classpath where **Rhino's `Packages.*` can reach it**.

需求方给的两个理由都依赖于这一点：权限检查需要 binder（所以要 `provider` 才有资格），而
`implementation` 正是把 `rikka.shizuku.*` 放进运行时 classpath、让 **Rhino 的 `Packages.*` 能够到它**的
那个配置。

*Alternative:* `compileOnly` + runtime dex loading (the pattern already used for ARSCLib/apksig in
`apkmodifier`). Rejected — it buys nothing here (no dex-size argument, the aars are ~60 KB total) and
costs the Rhino reachability that is the point.

*替代方案：* `compileOnly` + 运行时 dex 加载（`apkmodifier` 里对 ARSCLib/apksig 已经用过的那套）。
否决 —— 在这里它一点好处也没有（没有 dex 体积的考虑，四个 aar 一共约 60 KB），却要付出 Rhino 可达性
这个恰恰是本意的代价。

Verified: `api`'s `Shizuku.class` is `major=52` (Java 8), all four aars are on Maven Central with
`minCompileSdk=1`, and `aidl`/`shared` arrive transitively, so no desugaring is needed at
`minSdk 26`.

已验证：`api` 的 `Shizuku.class` 是 `major=52`（Java 8），四个 aar 都在 Maven Central 上且
`minCompileSdk=1`，`aidl`/`shared` 是传递依赖自己来的，所以在 `minSdk 26` 下不需要 desugaring。

### D2. Declare `ShizukuProvider` directly in `app/src/main/AndroidManifest.xml`

The `provider` aar's manifest contains only `uses-permission API_V23` and a meta-data — **no
`<provider>`** — because `android:authorities` must be `${applicationId}.shizuku`, which an aar
cannot know. So it cannot be merged from the dependency and must be written.

`provider` aar 的清单里只有 `uses-permission API_V23` 和一条 meta-data —— **没有 `<provider>`** —— 因为
`android:authorities` 必须是 `${applicationId}.shizuku`，而 aar 不可能知道这个值。所以它不能从依赖里
合并进来，必须手写。

*Alternative:* a build-time-injected manifest sourceSet. Technically possible, but it hides a 5-line
declaration behind build logic for one component. Also considered: skipping the provider entirely —
`rish` gets its binder by **broadcast**, not through a provider, so it would work — but then
`checkSelfPermission()` has no binder and the requester's two reasons collapse.

*替代方案：* 用构建期注入的 manifest sourceSet。技术上可行，但那是为一个组件把 5 行声明藏到构建逻辑后面。
也考虑过：干脆不要 provider —— `rish` 是靠**广播**拿 binder 的，不走 provider，所以那样也能工作 —— 但那样
`checkSelfPermission()` 就没有 binder，需求方给的两个理由同时落空。

*Consequence:* this is the first product name in `src/main`. Recorded as a boundary in the proposal:
Shizuku is generic infrastructure here (like `SingletonRegistry`), not one app's business.

*后果：* 这是 `src/main` 里出现的第一个产品名。已在 proposal 里记为一条边界：Shizuku 在这里是通用基础设施
（和 `SingletonRegistry` 一样），不是某一个 app 的业务。

### D3. Obtain `rish` from the installed Shizuku APK at runtime; commit only the adapted script

The dex is a Shizuku build artifact that changes with Shizuku versions; committing it would silently
drift from the user's installed version. Extraction is an ordinary file read (`Context` is enough —
`ZipInputStream` over `assets/rish_shizuku.dex`), needs no permission, and is done **before**
requesting authorization so the client is already in place when the user taps Allow.

dex 是 Shizuku 的构建产物，随 Shizuku 版本变化；把它提交进仓库就会与用户实际安装的版本悄悄漂移。抽取只是
一次普通的文件读（有 `Context` 就够 —— `ZipInputStream` 读 `assets/rish_shizuku.dex`），不需要任何权限，
并且在请求授权**之前**完成，这样用户点「允许」时客户端已经在位了。

*Alternative:* commit the dex. Simpler, but pins a third-party binary and cannot detect an
incompatible Shizuku upgrade.

*替代方案：* 把 dex 提交进来。更简单，但会把一个第三方二进制钉死，且无法发现一次不兼容的 Shizuku 升级。

### D4. Stage the client under the persistent HOME, not via a new bind mount

`files/proot_home` is already bind-mounted as `/root`, so placing `rish/` there makes it appear in the
sandbox with **zero** change to `bind-mounts.sh`. Verified that `/root/rish/` is visible in-guest.

`files/proot_home` 本来就被 bind-mount 成 `/root`，所以把 `rish/` 放在那里，就能让它在沙箱里出现，而对
`bind-mounts.sh` **零**改动。已验证 `/root/rish/` 在 guest 内可见。

### D5. Drive the flow from Rhino, with no new Kotlin

The app is script-only like every other rhino app. Dex extraction, the binder wait, the permission
call and the self-check are all reachable from Rhino (`java.util.zip.ZipInputStream`,
`Packages.rikka.shizuku.Shizuku.*`). The result listener is a `JavaAdapter`.

这个 app 和其他 rhino app 一样是纯脚本的。dex 抽取、等 binder、权限调用、自检，全都能从 Rhino 够到
（`java.util.zip.ZipInputStream`、`Packages.rikka.shizuku.Shizuku.*`）。结果回调是一个 `JavaAdapter`。

## Risks / Trade-offs / 风险与取舍

- **A writable dex makes ART abort** (`Aborted`, exit 134) because it tries to write an odex into the
  root-owned `/data/dalvik-cache`. → The client is `chmod 400` after extraction. This is exactly why
  Shizuku's own `rish` script does the same. (Measured: 600 → `Aborted`, 400 → runs.)
  <br>**dex 可写会让 ART abort**（`Aborted`，exit 134），因为它会试图往 root 所有的
  `/data/dalvik-cache` 里写 odex。→ 抽取后把客户端 `chmod 400`。Shizuku 自己的 `rish` 脚本做同样的事，
  原因就是这个。（实测：600 → `Aborted`，400 → 能跑。）
- **Setting `LD_LIBRARY_PATH` segfaults the child** (exit 139). The intuitive response to
  `library "libnativeloader.so" not found` is to add it, and that is the trap: Android's linker
  resolves libraries through per-namespace rules in `/linkerconfig/ld.config.txt`, and overriding the
  path lets it bind mismatched copies (`/system` `app_process` against `/apex` `libart`). → Never set
  it; ensure `/linkerconfig` is bound instead. (Measured with the same dex: with → 139, without → OK.)
  <br>**设 `LD_LIBRARY_PATH` 会让子进程 segfault**（exit 139）。看到
  `library "libnativeloader.so" not found` 的直觉反应就是把它设上，而那正是陷阱：Android 的 linker 按
  `/linkerconfig/ld.config.txt` 里的 per-namespace 规则解析库，一旦覆盖路径，它就会绑到不匹配的副本上
  （`/system` 的 `app_process` 对 `/apex` 的 `libart`）。→ 绝不设它；改为确保 `/linkerconfig` 被绑定。
  （用同一个 dex 实测：设了 → 139，不设 → OK。）
- **The vendor freezer drops the binder broadcast.** Logged as
  `Skip deliver broadcast[...REQUEST_BINDER] to frozen app[moe.shizuku.privileged.api]`. This is the
  single most likely field failure and it looks like an authorization problem. → The binder wait is
  explicit and its timeout message names battery optimization, matching Shizuku's own wording.
  <br>**厂商的 freezer 会丢掉 binder 广播。** 日志是
  `Skip deliver broadcast[...REQUEST_BINDER] to frozen app[moe.shizuku.privileged.api]`。这是现网最可能
  出现的单一故障，而且它看起来像授权问题。→ 等 binder 是显式的一步，其超时消息会点名电池优化，措辞与
  Shizuku 自己的一致。
- **`checkSelfPermission()` throws instead of denying** when the binder is absent. → The wait-for-binder
  stage precedes it, and the UI reports "binder missing" as its own state, never as "denied"
  (a lessons-already-learned repeat of this project's "silent failure" class of bug).
  <br>**binder 缺失时 `checkSelfPermission()` 抛异常而不是返回拒绝。** → 等 binder 的那一步在它之前，
  界面把「binder 没来」报成独立状态，绝不报成「被拒绝」（这是本项目「静默失败」那类 bug 的又一次重复，
  属于早该吸取的教训）。
- **One JVM per command.** `app_process` starts ART each invocation (hundreds of ms). Acceptable for
  an agent's one-command-at-a-time usage; documented as unsuitable for tight loops.
  <br>**每条命令一个 JVM。** `app_process` 每次调用都要启动一遍 ART（数百毫秒）。对 agent「一次一条命令」
  的用法可以接受；已记为不适合紧密循环。
- **Authorization is not automatable.** One user tap is required once. Cannot be avoided; the app
  reports it as a prerequisite rather than hiding it.
  <br>**授权无法自动化。** 需要用户点一次，且只点一次。这躲不掉；app 把它报成一个前置条件，而不是把它藏起来。
