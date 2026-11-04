# Design

## Context / 背景

See `proposal.md` — Why for the problem. This section records only what constrains the approach.

/动机见 `proposal.md` 的「背景」。本节只记录约束方案的事实。

The approach was validated by a throwaway spike before this design was written: a bundled cordis
running on the device's own QuickJS, producing a dependency graph as JSON. Everything below that
says "measured" comes from that spike, run on the target device (vivo V2329A). The spike files were
never product code and are deleted by this change; the measurements are what survives.

本设计写就之前，方案已由一个一次性 spike 验证：打包的 cordis 跑在设备自带的 QuickJS 上，产出依赖图
JSON。下文凡标「实测」者均来自该 spike，在目标机（vivo V2329A）上运行。spike 文件从未是产品代码，
将由本变更删除；留存下来的是这些测量结果。

### Constraints discovered by the spike / Spike 发现的约束

These three are not opinions; they were each hit as a failure and then worked around. A design that
ignores them does not run.

以下三条不是判断，每一条都是先失败、再绕过得来的。忽略它们的设计跑不起来。

1. **Rhino cannot host cordis.** Rhino 1.9.1 tops out at `VERSION_ES6`; cordis needs `?.` (32
   occurrences), `??` (34), `??=` (12), and — decisively — `Proxy`, which every cordis `Context`
   *is* (`context.ts`: `const self = new Proxy(this, ReflectService.handler)`). `Proxy` cannot be
   transpiled or polyfilled away; it is a language-level feature. This is why the graph is computed
   on QuickJS and only the resulting order crosses over.
   / **Rhino 承载不了 cordis。** Rhino 1.9.1 只到 `VERSION_ES6`，而 cordis 需要 `?.`（32 处）、
   `??`（34）、`??=`（12），以及决定性的 `Proxy` —— 每个 cordis `Context` **本身**就是一个 Proxy
   （`context.ts`: `const self = new Proxy(this, ReflectService.handler)`）。`Proxy` 无法通过转译或
   polyfill 消除，它是语言级特性。这就是为什么图在 QuickJS 上算、只有顺序传过来。

2. **QuickJS has no `setTimeout` / `setImmediate`, and the binding exposes no event loop.**
   `JSEngine` offers `createJSContext` / `evaluateJavaScript` / `getProperty` / `callFunction` and
   nothing for driving jobs. Measured: a probe that called `setTimeout` died with
   `ReferenceError: 'setTimeout' is not defined`.
   / **QuickJS 没有 `setTimeout` / `setImmediate`，绑定也没暴露事件循环。**
   `JSEngine` 只有 `createJSContext` / `evaluateJavaScript` / `getProperty` / `callFunction`，没有
   任何驱动任务的东西。实测：调用 `setTimeout` 的探针死于
   `ReferenceError: 'setTimeout' is not defined`。

3. **`Fiber._refresh()` is `async` internally** (`fiber.ts` awaits `Promise.resolve()` and
   `this.inertia`). Calling it once only *schedules* the resolve; measured state stays
   `LOADING`/`PENDING` in the same turn. But cordis only ever waits on **microtasks**, and each
   `evaluateJavaScript` drains the microtask queue on exit. So resolution is
   **one setup + N pumps + one read**, not one call.
   / **`Fiber._refresh()` 内部是 `async`**（`fiber.ts` await `Promise.resolve()` 与 `this.inertia`）。
   调用一次只**调度**解析；实测当轮状态仍是 `LOADING`/`PENDING`。但 cordis 只等 **microtask**，而每次
   `evaluateJavaScript` 退出时会清空 microtask 队列。所以解析是**一次 setup + N 次推进 + 一次读取**，
   不是一次调用。

### What the spike proved / Spike 证明了什么

On device, all three assertions passed:

- ES2020: `optional=7; nullish=fallback; logicAssign=assigned; proxy=trapped:foo,trap=1; reflect=1;
  symbol=sym`
- Bundle evaluates: `Context=function;Service=function;Fiber=function`
- Graph:
  ```json
  {"order":["proot","webkit","filetransfer","dsh","filemanager"],
   "pending":["orphan"],
   "missing":["TypoService"],
   "states":["proot=ACTIVE","webkit=ACTIVE","filetransfer=ACTIVE",
             "dsh=ACTIVE","filemanager=ACTIVE","orphan=PENDING"]}
  ```

`order` is topological (dependencies first) and `missing` recovered the misspelled service — the
exact diagnostic the current DFS cannot produce.

真机上三条断言全部通过。`order` 是拓扑序（依赖在前），`missing` 抓到了拼错的服务名 —— 正是当前
DFS 给不出的诊断。

## Goals / Non-Goals

**Goals**

- Report a misspelled, missing, cyclic, or conflicting dependency as a named diagnosis at load time.
- Derive the load order once, from that validated graph, and let Rhino consume only the order.
- Keep the resolver's failure mode harmless: fallback to what exists today.
- Make the bundle a reproducible build artifact living in the app source tree.

**Non-Goals**

- **Not** hosting apps under cordis. Apps keep shipping `lib/*.js` into one shared Rhino scope; the
  dependency model an app author sees does not change. Cordis is a calculator here, not a container.
  / **不**用 cordis 承载 app。app 仍把 `lib/*.js` 求值进同一个共享 Rhino scope；app 作者看到的依赖
  模型不变。cordis 在这里是计算器，不是容器。
- **Not** making resolution fatal in this change (see `proposal.md` — diagnostics surface only).
- **Not** replacing the DFS. It becomes the fallback and stays covered by its existing tests.
- **Not** transparently re-exporting AppCompat / Gradle deps the way bytebuddy's
  `HummerAppClassLoaderRegistry` does. That is a different branch's mechanism, out of scope here.

## Decisions / 决策

### D1. Run cordis on the device's existing QuickJS, not on a new engine

**Chosen**: the `libqjs.so` that Hummer already ships (616 KB under `hummer-core`'s `jni/`), driven
through `NAPIContext`.

**Alternatives rejected**:

- *Add `io.github.dokar3:quickjs-kt`* — a second QuickJS native library in the same APK, with its own
  `corbaloc`, for a capability the app already has. It does have a nicer API (timeouts,
  `interruptEvaluation`) which is a real loss; `NAPIContext` gives none of that, so the resolver must
  be written to always terminate (see D5).
- *Write our own JNI against Hummer's `.so`* — Hummer's `libqjs.so` is an internal implementation
  detail with no exported JNI surface of its own; `libhummer-napi.so` does not export `JS_Eval`. We
  would be binding to symbols Hummer never promised to keep.

Measured: `NAPIContext.create()` + `evaluateJavaScript` works from an instrumentation test with no
new dependency and no manifest change.

**采用**：Hummer 已经随包提供的 `libqjs.so`（`hummer-core` 的 `jni/` 下 616 KB），通过
`NAPIContext` 驱动。**否决**：引入 `quickjs-kt`（同一个 APK 里两份 QuickJS 原生库，只为一份已有
能力）；自写 JNI（Hummer 的 `.so` 是内部实现，`libhummer-napi.so` 并未导出 `JS_Eval`，绑的是
Hummer 从未承诺保持的符号）。实测：`NAPIContext.create()` + `evaluateJavaScript` 在不新增依赖、
不改 manifest 的情况下可用。

### D2. The resolver emits JSON; only `order` is load-bearing

**Chosen**: one `evaluateJavaScript` returns a JSON string; Kotlin parses it into a data class;
`ScriptExecutor` reads `order`.

**Why not pass objects**: a `NAPIHummerContext` object handed to Rhino previously produced
`InternalError: ... NAPIHummerContext 类型的 JavaScript 值无效`. A string crosses the engine boundary
without touching either engine's object graph. It also makes the resolver's output testable on its
own.

**Shape**:

```json
{ "order": ["proot","webkit","dsh"], "pending": ["x"], "missing": ["Svc"], "conflicts": ["a<->b"] }
```

`order` drives loading. The other three are diagnostics. Unknown keys are ignored so the contract can
grow.

**采用**：一次 `evaluateJavaScript` 返回 JSON 字符串，Kotlin 解析为数据类，`ScriptExecutor` 读
`order`。**不传对象**：`NAPIHummerContext` 对象交给 Rhino 曾报
`InternalError: ... NAPIHummerContext 类型的 JavaScript 值无效`；字符串跨引擎不碰任何一方的对象图，
也让解析器输出可独立测试。

### D3. Resolution is one setup + N pumps + one read

Driven by D2/D3 above (no event loop, async refresh). The Kotlin side issues the sequence; the pump
count is bounded and the loop stops early once `order` + `pending` account for every app.

**Chosen**: a fixed small upper bound (8 pumps) with an early exit, rather than polling until a
deadline. A fixed bound cannot hang; the early exit keeps the common case at 2–3 evaluates.

Measured: setup + 8 pumps + read completes in well under a second for 6 apps.

**采用**：固定小上界（8 次推进）加提前退出，而非轮询到超时。固定上界不会挂住；提前退出让常见情况
只需 2–3 次求值。实测 6 个 app 的 setup + 8 推进 + 读取远低于一秒。

### D4. The bundle lives in `hummerapp-src/cordis/`, not in `assets/`

**Chosen**: `hummerapp-src/cordis/cordis.bundle.js` is the source of truth (committed); a Gradle task
copies it to `assets/cordis/` exactly like `syncDshAssets` / `syncHomeAssets` already do for their
generated assets, and `verifyGeneratedAssets` fails the build when the source is missing.

**Why not place it directly in `assets/`**: `assets/` content in this project is either a build
artifact (`polyapps/*.zip`, `dsh/`, `home/`) or a hand-authored resource, and the project's existing
rule is that generated things live in `hummerapp-src/` and are copied in. Putting a 64 KB generated
blob straight into `assets/` would make it the only generated asset with no source of truth, and
`.gitignore` would then have to special-case it.

**Why commit the bundle at all**: a normal build must not require Node + esbuild. The bundle is
pinned to cordis `4.0.0-rc.12`; regenerating it is an explicit, documented step.

**采用**：`hummerapp-src/cordis/cordis.bundle.js` 是源头（提交）；Gradle 任务把它拷到
`assets/cordis/`，与 `syncDshAssets` / `syncHomeAssets` 的既有做法一致；源码缺失时
`verifyGeneratedAssets` 让构建失败。**不直接放 `assets/`**：本项目的 `assets/` 内容要么是构建产物、
要么是手写资源，既有规则是「生成物放 `hummerapp-src/` 再拷入」；把 64 KB 生成物直接放进 `assets/`
会让它成为唯一没有源头的生成资产，`.gitignore` 还得为它开特例。**提交 bundle**：普通构建不得依赖
Node + esbuild；bundle 固定 cordis `4.0.0-rc.12`，重新生成是显式且有文档的步骤。

### D5. The resolver script must terminate without a timeout facility

`NAPIContext` exposes no evaluation timeout, so a script bug could hang the calling thread. Mitigated
by construction: the pump count is a constant, the resolver never loops on unbounded input, and the
whole sequence runs off the main thread with a bounded wait. A hang is a test failure, not a silent
freeze, because the instrumented test wraps each evaluate in a latch with a timeout.

**采用**：`NAPIContext` 没有求值超时，脚本 bug 可能挂住调用线程。用构造性手段缓解：推进次数是常量、
解析器不对无界输入循环、整段在非主线程且有界等待。挂住会成为测试失败而非静默冻结 —— 探针用带超时的
latch 包住每次求值。

### D6. Two levels of declaration: `dependencies` for apps, `inject` for services

**Chosen**: `polyapp.json` keeps `dependencies` (app names) and gains `inject` (service names, cordis's
own field) and `provides` (services offered). The resolver feeds `inject`/`provides` to cordis
verbatim, and turns each `dependencies` entry into an edge on a synthetic self-named service.

**Why not collapse to `inject` alone**: `dependencies: ["proot"]` says "this app must be installed and
its libraries loaded"; `inject: ["ProotRuntime"]` says "that service must exist". They are not
interchangeable. With only `inject`, two apps offering the same service name leave no way to say which
one is meant; with only `dependencies`, a service-level requirement cannot be expressed at all. Keeping
both also means the twelve existing manifests keep working while `inject`/`provides` are filled in.

**Why not make the manifest itself a cordis plugin file**: `polyapp.json` carries eight fields and only
one of them is about dependency. The rest (`schemaVersion`, `app.version`, `render`, `library`,
`java.libraries`, `java.externalDex`, `assets.root`, `stream`) are consumed by the Gradle packaging
task and by the Activity-selection path, neither of which can evaluate JavaScript. Expressing the file
as a JS plugin would force the build system to run a JS engine to learn how to package an app.

**Why `provides` is declared, not inferred**: a regex over `lib/*.js` is a guess, and it fails exactly
where it matters — services defined conditionally, re-exported, or assigned in a loop. Inference also
cannot distinguish "provides nothing" from "the scanner missed it", which is the ambiguity this change
exists to remove.

**Cost acknowledged**: twelve manifests to annotate, and they can drift from what `lib/` really
defines. Mitigated by a check that every name in `provides` appears as a top-level binding in that
app's `lib/` — a cheap syntactic assertion, not full inference.

**采用**：`polyapp.json` 保留 `dependencies`（app 名），新增 `inject`（服务名，cordis 原生字段）与
`provides`（提供服务）。解析器把 `inject`/`provides` 原样喂给 cordis，并把每条 `dependencies` 变成
一条「指向同名合成服务」的边。**不合并成只有 `inject`**：`dependencies: ["proot"]` 说的是「这个 app
必须安装且其库被加载」，`inject: ["ProotRuntime"]` 说的是「那个服务必须存在」，两者不可互换。只有
`inject` 时，两个 app 提供同名服务就无法指明要哪个；只有 `dependencies` 时，服务级需求根本无法表达。
两级都保留也让 12 个既有 manifest 在补 `inject`/`provides` 期间继续可用。**不把 manifest 本身变成
cordis 插件文件**：`polyapp.json` 有八个字段，只有一个与依赖有关，其余由 Gradle 打包任务与 Activity
选择路径消费，两者都无法执行 JS。把该文件表达为 JS 插件会迫使构建系统为了知道怎么打包 app 而去跑
一个 JS 引擎。**`provides` 手写不推断**：用正则扫 `lib/*.js` 是猜测，且恰好在关键处失效 —— 条件定义、
再导出、循环中赋值的服务都识别不出；推断也无法区分「确实不提供」与「扫描漏了」，而这正是本变更要
消除的歧义。**承认代价**：12 个 manifest 要标注且可能与 `lib/` 实际定义漂移；用「`provides` 里每个
名字必须在该 app `lib/` 中作为顶层绑定出现」这一廉价语法断言缓解。

### D7. Resolve over a dependency **closure**, not over every installed app

**Chosen**: start from the app being launched, walk its `dependencies` transitively to collect a
closure, and feed **only that closure** to cordis. Every app in the closure contributes its `provides`,
its `inject`, and its `dependencies` (translated to `inject` — see below).

**Why a closure and not every installed app**: with all twelve apps in one graph, two apps that happen
to offer the same service name become a `conflicts` diagnostic even when the app being launched cannot
reach either of them. Measured: with only `{target, depA}` in the graph, `depA provides SvcX` resolves
ACTIVE and no conflict is raised, whereas an unrelated app also offering `SvcX` would have produced one.
A conflict is only meaningful among apps that actually take part in this launch.

**Why not narrow to the target's own declarations**: the target often does not `inject` what it
`dependencies` — `tui` declares `dependencies: ["proot"]` and no `inject` at all, while `proot`
supplies `ProotRuntime`. Feeding only the target's own declarations would put one plugin in the graph
and lose the very ordering the resolver exists to compute. The closure is what carries both levels.

**Why `dependencies` still has to be translated**: cordis does not know that field. Measured: a plugin
declaring `dependencies: ['proot']` runs immediately, and `fiber.inject` stays `{}` — the field is
ignored entirely. So each `dependencies` entry becomes an `inject` on a synthetic service named after
that app, and every app implicitly provides a service named after itself. That keeps app-level ordering
without inventing a second dependency mechanism.

**An `inject` reaching outside the closure is a `missing` diagnostic, not an auto-expansion**: if
`proot` injects a service that only `webkit` provides while `webkit` is not in the closure, resolution
reports the service as missing. Auto-expanding would hide a real defect — the app that pulled in `proot`
declared an incomplete `dependencies` list — and would make the closure's contents depend on scripts
rather than on declarations. Reporting it surfaces exactly the mistake the current DFS swallows.

**Sequence**:

```
target app
  -> closure(target)        walk dependencies transitively (app level)
  -> for each app in closure:
       provides     -> cordis provide (plus self-named implicit service)
       inject       -> cordis inject
       dependencies -> cordis inject on the self-named service
  -> one cordis graph -> order / pending / missing / conflicts
```

**采用**：从被启动的 app 出发，沿 `dependencies` 传递求闭包，**只把该闭包**喂给 cordis。闭包里每个
app 贡献它的 `provides`、`inject` 与 `dependencies`（后者翻译成 `inject`）。**用闭包而非全部 app**：
把 12 个 app 放进同一张图时，两个恰好提供同名服务的 app 会变成 `conflicts`，哪怕被启动的 app 根本
够不到它们。实测：图里只有 `{target, depA}` 时 `depA provides SvcX` 正常 ACTIVE 无冲突；若一个无关
app 也提供 `SvcX` 就会报冲突。冲突只有在本轮启动真正参与的 app 之间才有意义。**不能只取目标自身的
声明**：目标常常并不 `inject` 它所 `dependencies` 的东西 —— `tui` 只声明 `dependencies: ["proot"]`
且完全没有 `inject`，而 `proot` 提供 `ProotRuntime`；只喂目标自身的声明会让图里只有一个插件，丢掉
解析器本要计算的顺序。闭包才是同时承载两级的那个东西。**`dependencies` 仍须翻译**：cordis 不认识该
字段。实测：声明 `dependencies: ['proot']` 的插件立即执行，`fiber.inject` 保持 `{}` —— 该字段被完全
忽略。所以每条 `dependencies` 变成「指向同名合成服务」的 `inject`，每个 app 隐式提供与自己同名的
服务，这样在不引入第二套依赖机制的前提下保住 app 级顺序。**`inject` 指向闭包外时是 `missing` 诊断，
不是自动扩展**：若 `proot` inject 的服务只有 `webkit` 提供而 `webkit` 不在闭包里，就报该服务缺失。
自动扩展会掩盖真实缺陷 —— 把 `proot` 拉进来的那个 app 少声明了依赖 —— 并让闭包内容取决于脚本而非
声明。报出来恰好暴露了当前 DFS 吞掉的那个错误。

## Risks / Trade-offs

- **[The bundle drifts from upstream cordis]** → It is pinned and committed, so drift is a deliberate
  act. Regeneration is a documented task, and the resolver's JSON contract is asserted by tests, so a
  bad regeneration fails in CI rather than on a device.
  / **[bundle 与上游 cordis 漂移]** → 已固定版本并提交，漂移是刻意行为。重新生成是有文档的任务，
  解析器 JSON 契约由测试断言，坏的重新生成会在测试阶段失败而非在设备上。
- **[A new failure mode: the resolver itself breaks]** → Mitigated by D2's string boundary and by the
  spec's fallback requirement: any resolver failure degrades to today's DFS with a log line. The
  fallback path is covered by the existing dependency tests, which stay.
  / **[新失败模式：解析器自身坏掉]** → 由字符串边界与规格里的回退要求缓解：任何解析失败都降级到现有
  DFS 并记日志。回退路径由既有依赖测试覆盖，那些测试保留。
- **[Two scopes of truth: manifest `provides` versus real `lib/` bindings]** → The syntactic assertion
  in D6 catches the common case. A service that exists but is unlisted is still only caught at runtime
  by the undefined-global error that existed before; the change strictly improves on that.
  / **[两份真相：manifest 的 `provides` 与实际的 `lib/` 绑定]** → D6 的语法断言覆盖常见情况。
  「存在但未列出」的服务仍只能在运行时被未定义全局错误暴露 —— 与变更前相同，本变更是严格改进。
- **[Per-launch cost]** → One `NAPIContext` plus a 64 KB evaluate per app launch. Measured well under
  a second; cacheable by `(app, manifest hash)` if it ever matters.
  / **[每次启动开销]** → 每个 app 启动一个 `NAPIContext` 加 64 KB 求值。实测远低于一秒；若将来成为
  问题，可按 `(app, manifest hash)` 缓存。
- **[Deleting the spike removes its regression value]** → The spike's assertions are folded into the
  product's instrumented tests (ES2020 availability, bundle evaluates, graph shape), so the knowledge
  is kept and the throwaway files are not.
  / **[删除 spike 会丢回归价值]** → spike 的断言折进产品的仪器测试（ES2020 可用、bundle 可求值、
  图形状），知识保留、一次性文件不保留。

## Migration Plan / 迁移计划

No user-visible migration; the loader behaves the same when the resolver agrees with the DFS.

1. Land the bundle + build task first, with no caller. A missing bundle then cannot affect anything.
2. Add the resolver behind a fallback, logging its output next to the DFS result — shadow mode. Real
   devices then show whether the two agree on the twelve shipped apps.
3. Only after shadow agreement, make `ScriptExecutor` take `order` from the resolver.
4. Add `provides` to the twelve manifests; until then the resolver reports services as missing, which
   shadow mode tolerates.

Rollback at any step is deleting the caller; the bundle and task are inert without one.

无用户可见迁移；解析器与 DFS 结论一致时加载行为不变。**步骤**：先落 bundle 与构建任务（无调用方）→
解析器以影子模式跑（输出与 DFS 并列记录）→ 真机确认两者一致后再让 `ScriptExecutor` 采用 `order` →
补全 12 个 manifest 的 `provides`。任一步回滚都是删掉调用方；bundle 与任务无调用方时是惰性的。

## Open Questions / 未决问题

- **Should `missing` / `conflicts` eventually block launch?** Deferred by the proposal's scope. The
  shadow-mode period is what will answer it: once the graph is known-good on real apps, a blocking
  default becomes safe. Not resolved here because it changes user-visible behaviour and needs evidence.
  / **[`missing` / `conflicts` 最终是否应阻断启动？]** 按 proposal 的范围推迟。影子模式期会回答它：
  图在真实 app 上确认无误后，阻断式默认才是安全的。此处不解决，因为它改变用户可见行为且需要证据。
- **Is per-launch resolution fast enough without caching?** The spike measured 6 apps well under a
  second. Twelve apps with real `inject` graphs is the number that matters, and it is cheaper to
  measure than to guess. Resolution can be cached by manifest hash if it is not.
  / **[每次启动解析是否够快、需要缓存吗？]** spike 实测 6 个 app 远低于一秒。真正要看的是 12 个 app
  的真实图；测量比猜测便宜。若不满足，可按 manifest hash 缓存。
