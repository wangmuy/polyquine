# Proposal

## Why / 背景

App dependencies are declared in `polyapp.json` (`dependencies: ["proot", "webkit"]`) and resolved
by a depth-first walk in `ScriptExecutor.collectDependencyLibraries`. That walk has three failure
modes, all silent, all discovered only at runtime:

1. **A misspelled dependency name is ignored.** `fileLibrarySources()` returns an empty list for a
   directory that does not exist, and `readDependencies()` swallows every exception into
   `emptyList()`. `"dependencies": ["proot-typo"]` loads nothing and logs nothing; the app then
   fails much later with "ProotRuntime is not defined", far from the actual mistake.
2. **A dependency cycle is accepted.** The walk logs a warning and continues, so an impossible
   graph produces a load order that happens to work for some entry points.
3. **A global-name collision is invisible.** Every app's `lib/*.js` is evaluated into one shared
   Rhino scope, so a later definition silently overrides an earlier one. That is a deliberate
   feature (it lets a dependent app override a helper) but nothing can detect an accidental clash.

The launcher's premise is that agents rewrite its apps. An agent that renames a service or writes
`dependecies` gets no feedback at all — the app just stops working somewhere else.

Cordis, the plugin framework at the core of DeepSeek Harness, models exactly this: a plugin declares
`inject: [...]`, and cordis **defers** it until those services exist rather than failing. The set of
deferred plugins is therefore a machine-readable answer to "what is missing", which is precisely the
diagnostic the current walk cannot produce.

应用依赖在 `polyapp.json` 里声明（`dependencies: ["proot", "webkit"]`），由
`ScriptExecutor.collectDependencyLibraries` 做深度优先遍历解析。该遍历有三个失败模式，全部静默、
全部只能在运行时发现：

1. **依赖名写错会被忽略。** 目录不存在时 `fileLibrarySources()` 返回空列表，而
   `readDependencies()` 把所有异常吞成 `emptyList()`。`"dependencies": ["proot-typo"]`
   什么也不加载、什么也不报；app 之后在别处炸出「ProotRuntime is not defined」，离真正的错误很远。
2. **循环依赖被接受。** 遍历只打一行 warning 就继续，于是非法图会产生一个「恰好对某些入口可用」的
   加载顺序。
3. **全局名冲突不可见。** 每个 app 的 `lib/*.js` 都求值进同一个 Rhino scope，后定义者静默覆盖先
   定义者。这是刻意的特性（允许依赖方覆盖 helper），但无法检测意外的撞名。

本启动器的前提就是 agent 会改写它的 app。agent 重命名一个服务、或把 `dependencies` 拼错之后，得不到
任何反馈 —— app 只是在别处坏掉。

Cordis 是 DeepSeek Harness 的核心插件框架，它对这件事的建模正是：插件声明 `inject: [...]`，
cordis 会**挂起**它直到那些服务出现，而不是报错。于是「被挂起的插件集合」就是「缺什么」的
机器可读答案 —— 恰好是当前遍历给不出的诊断。

## What Changes / 变更内容

- **Declare dependencies at two levels, in cordis's vocabulary.** `polyapp.json` keeps
  `dependencies` (apps that must be present) and gains `inject` (services needed) and `provides`
  (services offered). The dependency graph is then expressed as a cordis plugin graph in a QuickJS
  instance, with `inject`/`provides` consumed as-is.
  / 两级声明依赖，使用 cordis 的词汇：`polyapp.json` 保留 `dependencies`（必须存在的 app），新增
  `inject`（所需服务）与 `provides`（提供服务的）。依赖图随后在 QuickJS 实例里用 cordis 插件图
  表达，`inject`/`provides` 原样被 cordis 消费。

- **Bundle cordis to a single ES2020 IIFE file**, built by an esbuild task and checked into
  `hummerapp-src/cordis/` (source of truth), then copied into `assets/` by a Gradle task in the same
  way `syncDshAssets` / `syncHomeAssets` already work. The bundle is **not** hand-placed in
  `assets/`. / 把 cordis 打成单个 ES2020 IIFE 文件，由 esbuild 任务生成并存放在
  `hummerapp-src/cordis/`（源头），再由 Gradle 任务按 `syncDshAssets` / `syncHomeAssets` 的既有模式
  拷进 `assets/`。**不**手工放进 `assets/`。

- **A dependency resolver on QuickJS that emits JSON.** It runs cordis on the device's own QuickJS
  (`libqjs.so`, already shipped by Hummer — no new native dependency), settles the fibers across a
  few `evaluateJavaScript` calls, and returns
  `{"order": [...], "pending": [...], "missing": [...], "conflicts": [...]}`.
  / 在 QuickJS 上的依赖解析器，产出 JSON。用设备自带的 QuickJS（Hummer 已随包提供 `libqjs.so`，
  无新增原生依赖）跑 cordis，跨数次 `evaluateJavaScript` 推进 fiber，返回
  `{"order": [...], "pending": [...], "missing": [...], "conflicts": [...]}`。

- **Rhino consumes `order` and nothing else.** `ScriptExecutor` keeps its current evaluate-loop; it
  only takes the load order from the resolver instead of computing it. If the resolver fails for any
  reason, the existing DFS is used and a warning is logged, so a broken bundle can never make an app
  unlaunchable. / Rhino 只消费 `order`。`ScriptExecutor` 保留现有的求值循环，只是加载顺序改由解析器
  给出。解析器任何原因失败时回退到现有 DFS 并打 warning —— 损坏的 bundle 绝不能让 app 起不来。

- **Diagnostics surface, not a blocking gate** (initial scope). `missing` / `pending` / `conflicts`
  are logged and exposed for the home page; they do not yet refuse to launch. Making them fatal is a
  follow-up once the resolver has run on real devices for a while.
  / 诊断只呈现、不阻断（初版范围）。`missing` / `pending` / `conflicts` 记录并暴露给首页，暂不拒绝
  启动。等解析器在真机上跑一段时间后再改为致命。

- **No change to the app-authoring model.** Apps still ship `lib/*.js` evaluated into one shared
  scope. Cordis is used to *compute and check* the graph, not to host the apps.
  / 不改变 app 编写模型。app 仍然提供 `lib/*.js` 求值进同一个共享 scope。cordis 只用来**计算与校验**
  依赖图，不用来承载 app 本身。

## Capabilities / 能力

### New Capabilities / 新增能力

- `app-dependency-graph`: declares how app dependencies are expressed, validated before load, and
  reduced to a load order; covers the two-level `dependencies`/`inject`/`provides` model, the
  resolver's JSON contract, cycle and missing-dependency detection, and the fallback behaviour when
  resolution is unavailable.
  / 声明 app 依赖如何表达、加载前如何校验、如何归约为加载顺序；覆盖
  `dependencies`/`inject`/`provides` 两级模型、解析器 JSON 契约、环与缺依赖检测、以及解析不可用时的
  回退行为。

### Modified Capabilities / 修改的能力

- None. No `openspec/specs/` capability currently describes dependency handling, so this introduces
  a new capability rather than changing an existing requirement.
  / 无。`openspec/specs/` 目前没有任何能力描述依赖处理，因此这是新增能力而非修改既有需求。

## Impact / 影响

- **New build step**: an esbuild task producing `hummerapp-src/cordis/cordis.bundle.js`, plus a
  `verifyGeneratedAssets`-style check that it exists before packaging. The toolchain (Node + esbuild)
  becomes a build-time requirement for regenerating the bundle — but **not** for ordinary builds,
  because the bundle is committed.
  / **新增构建步骤**：esbuild 任务产出 `hummerapp-src/cordis/cordis.bundle.js`，外加
  `verifyGeneratedAssets` 风格的存在性检查。重新生成 bundle 需要 Node + esbuild；
  **普通构建不需要**，因为 bundle 已提交。

- **New runtime path**: `DependencyResolver` (Kotlin) drives `NAPIContext`; `polyapp.json` gains
  `provides`; `ScriptExecutor` takes its order from the resolver with a DFS fallback.
  / **新增运行时路径**：`DependencyResolver`（Kotlin）驱动 `NAPIContext`；`polyapp.json` 新增
  `provides`；`ScriptExecutor` 从解析器取顺序并保留 DFS 回退。

- **Twelve `polyapp.json` files** gain `inject` and `provides` arrays derived from what each app's
  `lib/` actually exports and what its scripts actually use.
  / **12 个 `polyapp.json`** 新增 `inject` 与 `provides` 数组，内容由各 app `lib/` 实际导出及其脚本
  实际使用的全局名推导。

- **Device cost**: one `NAPIContext` per resolution, ~64 KB bundle, resolved once per app launch and
  cacheable. Measured in the spike: setup + 8 pumps + read complete in well under a second.
  / **设备开销**：每次解析一个 `NAPIContext`、约 64 KB bundle、每次启动解析一次且可缓存。Spike 实测：
  setup + 8 次推进 + 读取，明显不到一秒。

- **Upstream dependency**: the bundle pins cordis `4.0.0-rc.12`. Regenerating it requires the cordis
  source tree; the committed bundle keeps normal builds independent of that.
  / **上游依赖**：bundle 固定 cordis `4.0.0-rc.12`。重新生成需要 cordis 源码树；已提交的 bundle
  让普通构建不依赖它。

- **Not affected**: `targetSdk 28`, the Rhino interpreter, the proot sandbox, the Hummer renderer.
  / **不受影响**：`targetSdk 28`、Rhino 解释器、proot 沙箱、Hummer 渲染器。
