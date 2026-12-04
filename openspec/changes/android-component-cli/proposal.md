# Proposal

## Why

An agent working inside the sandbox cannot start an activity, send a broadcast, query another app's provider, or
reach a service. The shell commands it would reach for are all present on the device and all fail, for a reason that
has nothing to do with the commands themselves:

```
am start -n com.android.settings/.Settings
  SecurityException: Permission Denial: package=com.android.shell does not belong to uid=10426

content query --uri content://settings/system
  SecurityException: getContentProviderExternal() needs ACCESS_CONTENT_PROVIDERS_EXTERNALLY

dumpsys activity
  Permission Denial: missing android.permission.DUMP
```

The sandbox runs as the app's uid (`10426`) in `u:r:untrusted_app_27`. `am` is a shell script that calls
`cmd activity`, and `cmd` presents itself to `ActivityManagerService` as `com.android.shell` — an identity the app's
uid does not hold, so the service refuses before it even reads the intent. `--user 0` does not help (measured), and
neither does fixing PATH (measured: the commands are reachable, and still refused).

The same operations **do** work from the app's own process through ordinary Java APIs. Measured in
`ScriptedActivity`, 26 probes, 20 succeeded — including launching another app, sending explicit broadcasts, and
reading `Settings.Global`/`Secure`/`System`, none of which `am`/`content` can do from the sandbox.

So the capability exists and is unreachable. This change makes it reachable, and states which operations are
available where.

沙箱里的 agent 无法启动 Activity、发广播、查别的 app 的 provider、或触达 service。它会想到的 shell 命令在设备上都存在，
但全部失败，而原因与命令本身无关：`am` 是调用 `cmd activity` 的 shell 脚本，`cmd` 向 `ActivityManagerService`
自称 `com.android.shell`，而沙箱是 app uid `10426`，服务在读 intent 之前就拒绝了。`--user 0` 无效、修 PATH 也无效
（均已实测）。同样的操作从 app 自己的进程里用普通 Java API **是可用的**（26 项实测 20 项成功，包括启动别的 app、
发显式广播、读 `Settings.*`）。能力存在但不可达 —— 本变更让它可达，并说明哪些操作在哪条路径上可用。

## What Changes

- A new `android` CLI inside the sandbox with four component groups:
  `activity` (start / force-stop), `broadcast` (send), `provider` (query / call), `service` (start / bind-check).
- Two execution paths, chosen by the CLI itself:
  - **app process, plain Java APIs** — no privilege, fast, covers most cases;
  - **Shizuku UserService** — only for what the app genuinely lacks permission for, reached by binding a
    UserService rather than through `rish`.
- **Every reply states which path answered** (`"via": "app" | "user-service"`), so an agent can tell "worked" from
  "worked only because privilege was available".
- A failure that needs privilege says so and names it, instead of reporting a transport problem.
- `polyquine-clis` gains the `android` wrapper; the existing `am`/`pm`/`cmd` wrappers stay as they are — they only
  adjust arguments (`pm --user 0`) and still call the real binary, which is the only kind of wrapper that does not
  change semantics.
- Documentation: `CLI_FOR_AGENTS.md` gains one row and one section, and states plainly why `am start` is not the
  route (the identity assertion), so an agent does not retry it.

- 沙箱内新增 `android` CLI，四组组件：`activity`（start / force-stop）、`broadcast`（send）、
  `provider`（query / call）、`service`（start / bind-check）。
- 两条执行路径，由 CLI 自己选择：**app 进程普通 Java API**（无特权、快、覆盖大部分）与
  **Shizuku UserService**（仅用于 app 真的缺权限的，通过绑定 UserService 而非 `rish`）。
- **每个回复都标明走的是哪条路**（`"via": "app" | "user-service"`），让 agent 能区分「做到了」和
  「因为有特权才做到」。
- 需要特权的失败要说清楚并指名缺什么权限，而不是报成传输问题。
- `polyquine-clis` 增加 `android` wrapper；现有 `am`/`pm`/`cmd` wrapper **保持原样** —— 它们只调整参数
  （`pm --user 0`）并仍然调用真二进制，这是唯一不改变语义的 wrapper 形式。
- 文档：`CLI_FOR_AGENTS.md` 增加一行与一节，并明确写出为什么 `am start` 不是可行路径（身份断言），
  避免 agent 反复重试。

## Capabilities

### New Capabilities

- `android-component-cli`: what the `android` CLI can do for each of the four Android component types, which
  execution path answers each operation, how a failure names the privilege it needs, and how the reply reports
  which path was used.
- `android-component-cli`：`android` CLI 对四类 Android 组件各能做什么、每个操作由哪条执行路径回答、
  失败时如何指名所需权限、以及回复如何报告所用的路径。

### Modified Capabilities

- `cli-transport`: the existing spec says every sandbox CLI needs a route that works without Shizuku, or must say
  in its help that it cannot. This change adds a CLI whose **capability** varies by path, not just its transport —
  so the spec needs one added requirement: a CLI whose operations differ by execution path must report which path
  answered, and must not present a privilege-gated operation as unprivileged.
- `cli-transport`：现有 spec 要求每个沙箱 CLI 有不依赖 Shizuku 的通道，或在其帮助里写明做不到。本变更新增的 CLI
  是**能力**随路径变化（不只是传输方式变化），所以需要新增一条要求：操作随执行路径不同的 CLI 必须报告实际回答的路径，
  且不得把需要特权的操作说成无特权的。

## Impact

**New code**

- `rhinoapp-src/android/` — a new Rhino app: `polyapp.json`, `assets/android` (the CLI), `lib/AndroidComponents.js`
  (the Java-API implementation), `provider.js` (the `content call` route for callers that already have `rish`),
  and `index.js` (registers the bridge and starts the socket, following `clipboard`).
- Reuses `BridgeRouter` and the abstract-socket transport already in place; no new Kotlin.

**Modified code**

- `hummerapp-src/proot/assets/proot/polyquine-clis` — install the `android` wrapper, in the existing loop, keeping
  LF line endings.
- `docs/CLI_FOR_AGENTS.md` and `docs/POLYQUINE_*` indexes — one row, one section.

**Dependencies**

- Path 1 (app process) needs nothing.
- Path 2 needs the `shizuku` app to be installed, authorized, and **not frozen**. Measured: a frozen manager
  answers `Request timeout` / `Shizuku 界面进程被系统冻结`, and four consecutive wake attempts failed. The CLI must
  therefore report that state rather than hang, and the app-process path must be tried first so the common case
  never touches Shizuku.

**What this change does not do**

- It does not add `dumpsys`-equivalent introspection. Discussed and excluded: `dumpsys` is a shell tool whose
  outputs are human-formatted text per service, and reproducing them as Java APIs is a per-service effort with no
  shared contract. The specific facts an agent needs (`getRunningTasks`, `getRunningServices`,
  `getRunningAppProcesses`) are already reachable and are exposed as narrow `service` subcommands instead.
- It does not make `am`/`content`/`dumpsys` work. Measured twice: the refusal is on the caller's identity at the
  system service, so no wrapper, PATH change, or argument fix reaches it. Pretending otherwise would be worse than
  the current `command not found`, because the wrapper prints `Starting: Intent {…}` and exits **0** while the
  operation failed.
- It does not cover operations that need a permission this app cannot hold even with Shizuku — for example a
  provider that declares a signature-level read permission.

**本变更不做什么**

- 不做 `dumpsys` 等价的自省。讨论后排除：`dumpsys` 是 shell 工具，各服务的输出是给人读的文本，把它们复刻成 Java API
  是逐服务的工作且没有共享契约。agent 真正需要的几个事实（`getRunningTasks` / `getRunningServices` /
  `getRunningAppProcesses`）已经可达，改为窄的 `service` 子命令暴露。
- 不让 `am`/`content`/`dumpsys` 变得可用。两次实测：拒绝发生在系统服务对调用者身份的检查上，任何 wrapper、PATH
  改动或参数修正都到不了那里。假装可用比现在的 `command not found` 更糟 —— wrapper 会打印
  `Starting: Intent {…}` 并**退出 0**，而操作其实失败了。
- 不覆盖即使有 Shizuku 也拿不到权限的操作 —— 例如声明了 signature 级读权限的 provider。
