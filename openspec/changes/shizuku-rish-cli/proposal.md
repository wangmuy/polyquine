# Proposal

## Why / 背景

The coding agents that run inside the proot sandbox (`dsh`, `opencode`, `pi`) are confined to the
launcher app's own uid (`10414`, SELinux `u:r:untrusted_app_27`). Measured on device, that uid
**cannot** read another app's private data (`/data/data/com.tencent.mm` → `Permission denied`),
enumerate all packages (`pm list packages` → `Error: Shell does not have permission to access user
666`), take a screenshot (`Capturing failed`), change system settings (empty output), or install an
APK (`Unable to open file`). Every one of those works as shell/root, so the gap is privileged
execution, not tooling.

Shizuku is installed and already running as **uid 0** on the target device, and its `rish` client
turn an ordinary app into a privileged shell. This change gives the sandbox a **CLI** through which
an agent can run commands with Shizuku's privilege — agents already drive `sh -c`, so no new
interface has to be learned.

沙箱里跑的 coding agent（`dsh` / `opencode` / `pi`）被限制在启动器自身的 uid（`10414`，
SELinux `u:r:untrusted_app_27`）。真机实测该 uid **无法**读别的 app 私有数据、枚举全部包、
截屏、改系统设置、安装 APK；这些在 shell/root 下全部可行，所以缺的是**特权执行**，不是工具。

Shizuku 在目标机上已安装、且以 **uid 0** 运行，其 `rish` 客户端能把普通 app 变成特权 shell。
本变更给沙箱一条 **CLI**，让 agent 以 Shizuku 的特权执行命令 —— agent 本来就会用 `sh -c`，
不需要学新接口。

## What Changes / 变更内容

- **New rhino app `shizuku`** (`rhinoapp-src/shizuku/`), rendered by `ScriptedActivity`: a button
  that runs the three-step flow and shows the four authorization states. Its UI is native views
  (`Packages.android.widget.*`), because a rhino app has no Hummer declarative components.
- **Adds `dev.rikka.shizuku:api` + `:provider`** as `implementation` dependencies. Besides the
  permission check/request, this makes the whole Shizuku API reachable from Rhino via
  `Packages.rikka.shizuku.*`, which is the point of the project's dynamic-scripting stance.
- **Declares `rikka.shizuku.ShizukuProvider` in `app/src/main/AndroidManifest.xml`** with
  `android:authorities="${applicationId}.shizuku"`. The `provider` aar does **not** declare it (its
  manifest carries only `uses-permission API_V23` and a meta-data), because `authorities` needs the
  consuming app's id, which an aar cannot know.
- **Installs `rish` at runtime, not from the repo**: the launcher reads
  `assets/rish_shizuku.dex` out of the installed Shizuku APK (`pm path` gives the path; the APK is
  `r--r--r--` under a `drwxrwx--x` `/data/app`, so an ordinary app can read it) and writes it to
  private storage with **mode 400**. A `rish` shell script — adapted from the 882-byte one inside the Shizuku APK, 11034 bytes here — is committed, with the
  `RISH_APPLICATION_ID="PKG"` placeholder resolved.
- **Exposes rish as a CLI inside the sandbox** so `dsh`/`opencode`/`pi` can run
  `rish -c '<command>'`. Staged under the persistent HOME (`files/proot_home`), which is already
  bind-mounted as `/root`, so no new bind mount is needed.
- No breaking changes. / 无破坏性变更。

## Capabilities / 能力

### New Capabilities / 新增能力

- `shizuku-privileged-shell`: obtaining Shizuku's privilege for this app (binder arrival, permission
  check/request, the four authorization states) and exposing it to sandboxed agents as a CLI that
  runs commands with Shizuku's uid.
  <br>为 app 取得 Shizuku 特权（binder 到达、权限检查/申请、四种授权状态），并以 CLI 形式暴露给
  沙箱内的 agent，使其能以 Shizuku 的 uid 执行命令。

### Modified Capabilities / 修改能力

None. The project has no existing specs (`openspec list --specs` is empty), and no existing
capability's requirements change.
<br>无。项目当前没有既有 spec，且没有既有能力的需求发生变化。

## Impact / 影响

- **`app/build.gradle`**: two new `implementation` dependencies (`api`, `provider`; `aidl` and
  `shared` arrive transitively). Verified available on Maven Central, `major=52` bytecode,
  `minCompileSdk=1`, no desugaring needed at `minSdk 26`.
- **`app/src/main/AndroidManifest.xml`**: one `<provider>` element. This is the first entry there
  that names an external product, so `AGENTS.md`'s "no app-specific knowledge in `src/main`" rule
  needs its boundary stated: Shizuku is generic infrastructure (like `SingletonRegistry`), not one
  app's business.
- **`app/src/main/java/...`**: no new Kotlin beyond the manifest — the app is script-only. The
  host-side dex extraction is Rhino JS using `ZipInputStream`.
- **New app tree** `rhinoapp-src/shizuku/` (packaged by the existing two-tree pipeline).
- **`AGENTS.md`**: a short `### shizuku 应用` section plus a full `docs/SHIZUKU_RISH.md`. The budget
  is at 65532/65536 bytes, so the detail must go in `docs/`.
- **Device prerequisites** (documented, not enforceable by us): Shizuku installed and started; this
  app authorized once (a user tap, one time); Shizuku exempt from battery optimization, because the
  vendor freezer drops the binder broadcast otherwise.
