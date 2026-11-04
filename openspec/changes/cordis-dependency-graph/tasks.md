# Tasks

## 1. Bundle: build it from a pinned source, keep it in the app tree / 打包：从固定源构建，存入 app 源码树

- [x] 1.1 Create `hummerapp-src/cordis/` with a `README.md` recording the exact cordis commit/tag
      (`4.0.0-rc.12`) and the esbuild command used, plus a `build-cordis-bundle.ps1` that regenerates
      the bundle from a cordis checkout. Verify: running it against `E:\project\ai\cordis` reproduces
      a byte-identical `cordis.bundle.js` (or, if not byte-identical, the diff is inspected and the
      README explains why). / 建 `hummerapp-src/cordis/`，README 记录 cordis 版本与 esbuild 命令，
      附 `build-cordis-bundle.ps1`。验证：对 `E:\project\ai\cordis` 运行可复现 bundle。

- [x] 1.2 Generate `hummerapp-src/cordis/cordis.bundle.js` as an ES2020 IIFE exposing `__cordis`, and
      commit it. Verify: the file is a single IIFE with no `import`/`export` statements, and
      contains `Proxy` / `Reflect` / `??` (i.e. it targeted ES2020, not ES5) — checked by grep.
      / 生成 ES2020 IIFE 的 `cordis.bundle.js`（暴露 `__cordis`）并提交。验证：单一 IIFE、无
      `import`/`export`、含 `Proxy`/`Reflect`/`??`。

- [x] 1.3 Add a Gradle `syncCordisAssets` task (Copy) and wire it like `syncDshAssets`: it copies
      `hummerapp-src/cordis/cordis.bundle.js` into `assets/cordis/cordis.bundle.js`, runs before
      packaging, and `verifyGeneratedAssets` fails the build with a message naming the file when the
      source is missing. Verify: delete the source, build, confirm the build fails naming it; restore,
      build, confirm `assets/cordis/cordis.bundle.js` exists and `polyapps` zips are unaffected.
      / 加 `syncCordisAssets`（Copy）并按 `syncDshAssets` 方式接入：拷到 `assets/cordis/`、打包前运行、
      源缺失时 `verifyGeneratedAssets` 让构建失败并指名文件。验证：删源→构建失败；恢复→构建通过且
      `assets/cordis/` 就位。

- [x] 1.4 Confirm the bundle is covered by the same "generated asset" rules as `assets/dsh/` — i.e.
      `.gitignore` does not track `assets/cordis/` but does track `hummerapp-src/cordis/*.js`. Verify:
      `git status --short` after a build shows no `assets/cordis/` entry, and `git ls-files
      hummerapp-src/cordis` lists the bundle. / 确认 bundle 遵循与 `assets/dsh/` 相同的生成资产规则。
      验证：构建后 `git status` 无 `assets/cordis/`；`git ls-files` 列出源码树里的 bundle。

## 2. Resolver: compute the graph on QuickJS / 解析器：在 QuickJS 上算图

- [x] 2.1 Add `DependencyResolver.kt` with a `resolve(context, appName): ResolveResult?` that creates a
      `NAPIContext`, evaluates the bundle, then runs the pump sequence from `design.md` D3 (bounded
      pump count, early exit), returning a parsed `ResolveResult(order, pending, missing, conflicts)`.
      Verify: an instrumented test on a synthetic graph asserts `order` is topological and `missing`
      names the unsatisfiable service. / 加 `DependencyResolver.kt`：建 `NAPIContext`、求值 bundle、
      按 D3 推进、返回 `ResolveResult`。验证：仪器测试断言拓扑序与 `missing`。

- [x] 2.2 Compute the dependency closure of the launched app (transitive over `dependencies`)
      and build the plugin graph from **only** that closure: feed `inject` and `provides` verbatim,
      and turn each `dependencies` entry into an edge on a synthetic service named after that app so
      an app-level dependency orders without a `provides` entry. Verify: a test whose closure holds
      `depA provides SvcX` asserts ACTIVE with no conflict while an out-of-closure app also offering
      `SvcX` stays out of the result; a second test declares transitive `dependencies` with no
      `provides` anywhere and asserts the order is still correct.
      / 求被启动 app 的依赖闭包（沿 `dependencies` 传递），只用该闭包建插件图：`inject`/`provides`
      原样传入；每条 `dependencies` 变为指向「同名合成服务」的边，使 app 级依赖无需 `provides` 即可
      约束顺序。验证：闭包内 `depA provides SvcX` 断言 ACTIVE 且无冲突，闭包外同样 offers `SvcX` 的
      app 不出现在结果里；另一测试在完全无 `provides` 的传递依赖上断言顺序仍正确。

- [x] 2.5 Verify an `inject` that resolves only outside the closure is reported as `missing`, not
      silently satisfied by pulling the outside app in. Verify: a test where `proot` (in closure)
      injects a service provided only by `webkit` (not in closure) asserts `missing` names that
      service and `pending` contains `proot`.
      / 验证「只在闭包外可满足的 `inject`」报为 `missing`，而不是把闭包外的 app 拉进来静默满足。
      验证：闭包内 `proot` inject 一个只由闭包外 `webkit` 提供的服务，断言 `missing` 含该服务、
      `pending` 含 `proot`。

- [x] 2.3 Ensure every evaluate in the resolver sequence is bounded by a latch timeout, so a script
      bug fails the test instead of hanging the runner. Verify: a deliberately infinite-looping script
      fed to the resolver makes the test fail with a timeout message rather than hanging.
      / 确保每次求值都有 latch 超时，脚本 bug 成为测试失败而非挂住。验证：死循环脚本触发超时失败。

- [x] 2.4 Document the resolver's JSON contract in `docs/APP_DEPENDENCIES.md`, including the shape,
      the meaning of each field, and the fact that unknown keys are ignored. Verify: the documented
      shape matches the data class field-for-field. / 在 `docs/APP_DEPENDENCIES.md` 记录 JSON 契约。
      验证：文档与数据类逐字段一致。

## 3. Wire it in: shadow mode, then adopt / 接入：先影子模式，再采用

- [x] 3.1 Run the resolver alongside the existing DFS in `ScriptExecutor.loadAppScript`, logging both
      orders and any disagreement, without changing which order is used. Verify: on device, launching
      the twelve bundled apps logs a resolver order and a DFS order for each, and the app still runs.
      / 在 `ScriptExecutor` 里让解析器与既有 DFS 并列运行、记录两者顺序与分歧，但不改变实际使用的
      顺序。验证：真机启动 12 个 app 时各自记录两份顺序，app 仍正常运行。

- [x] 3.2 After the orders agree on all twelve apps, switch `loadAppScript` to take `order` from the
      resolver, keeping the DFS as the documented fallback. Verify: a test that forces the resolver to
      fail asserts the DFS order is used and a fallback log line is emitted.
      / 12 个 app 顺序一致后，`loadAppScript` 改用解析器的 `order`，DFS 保留为回退。验证：强制解析器
      失败的测试断言使用 DFS 顺序并记录回退。

- [x] 3.3 Add `inject` and `provides` to all twelve `polyapp.json` files: `provides` from the
      top-level bindings each app's `lib/` actually defines, `inject` from the globals its scripts
      actually read from other apps. Add a check that every `provides` name is a top-level binding in
      that app's `lib/`, and that every `inject` name is provided by some app. Verify: the check
      passes on all twelve, and fails when a name is deliberately misspelled in one manifest.
      / 为 12 个 `polyapp.json` 补 `inject` 与 `provides`：`provides` 依据 `lib/` 实际顶层绑定，
      `inject` 依据脚本实际从其他 app 读取的全局名。加检查：`provides` 的名字须是该 app `lib/` 的
      顶层绑定，`inject` 的名字须被某个 app 提供。验证：12 个全过；故意改错一个名字会失败。

- [x] 3.4 Delete the spike (`CordisSpikeTest.kt`, `app/src/androidTest/assets/cordis.bundle.js`,
      `spike-cordis/`) after its assertions live in the product's tests. Verify: full instrumented
      suite passes with those files gone. / 产品测试接管断言后删除 spike。验证：删除后全量仪器测试通过。

## 4. Integration verification / 集成验证

- [x] 4.1 Full instrumented suite green on device, including the pre-existing dependency and
      extraction tests, which must not have been weakened to accommodate the resolver. Verify:
      `am instrument` reports no failures and the dependency-extraction tests still run their original
      assertions. / 真机全量仪器测试通过，既有的依赖与解压测试未被削弱。验证：无失败且原断言仍在。

- [x] 4.2 Launch every bundled app on device and confirm each renders; compare the resolver's order
      for each against the order the app's scripts actually needed (from logs). Verify: twelve apps
      launch, no `undefined` global errors, no fallback taken. / 真机启动全部 app 确认渲染；解析器顺序
      与实际所需一致。验证：12 个 app 启动、无未定义全局错误、无回退。

- [x] 4.3 Measure resolution cost on device for all twelve apps and record it in
      `docs/APP_DEPENDENCIES.md`; if it exceeds a few hundred milliseconds, add manifest-hash caching.
      Verify: the recorded number comes from a real run, not an estimate.
      / 真机测量 12 个 app 的解析耗时并记入文档；若超过几百毫秒则加 manifest-hash 缓存。验证：数字来自
      真实运行而非估算。

## Workflow follow-up

- Archive the change once the resolver has run in shadow mode on a real device without disagreement.
- After archive, decide (as a separate change) whether `missing` / `conflicts` should block launch —
  that needs the shadow-mode evidence this change produces.
