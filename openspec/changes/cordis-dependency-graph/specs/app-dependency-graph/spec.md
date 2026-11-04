# Spec Delta

## Purpose

Defines how a bundled app declares the services it provides and the services it needs, and how the
launcher validates that graph and reduces it to a load order before evaluating any script. It exists
so a wrong or impossible dependency is reported as a named diagnosis at load time, instead of
surfacing later as an undefined global somewhere else in the app.

规定一个内置 app 如何声明它提供的服务、以及它需要的服务；规定启动器如何在求值任何脚本之前校验该
图并归约为加载顺序。它的存在是为了让「写错或不可能的依赖」在加载时被作为具名诊断报出来，而不是之后
在 app 别处表现为某个全局未定义。

## ADDED Requirements

### Requirement: Dependencies are declared at two levels

`polyapp.json` SHALL support two independent declarations: `dependencies` names **apps**, and
`inject` names **services** in cordis's vocabulary. A `dependencies` name MUST correspond to an app
directory; an `inject` name MUST correspond to a name in some app's `provides`.

`polyapp.json` 必须支持两级独立声明：`dependencies` 指名 **app**，`inject` 用 cordis 词汇指名
**服务**。`dependencies` 的名字必须对应 app 目录；`inject` 的名字必须对应某个 app `provides` 中的
名字。

#### Scenario: Dependency names an existing app

- **WHEN** app `dsh` declares `"dependencies": ["proot"]` and an app directory `proot` exists
- **THEN** the graph contains an app-level edge `dsh -> proot` and no diagnosis is emitted

#### Scenario: Dependency names a missing app

- **WHEN** an app declares a dependency whose app directory does not exist
- **THEN** resolution reports that name in `missing` and the app appears in `pending`
- **AND** the report names the declaring app, so the mistake is locatable without reading every
  manifest

#### Scenario: Service is required but never provided

- **WHEN** an app's `inject` names a service that no app lists in `provides`
- **THEN** resolution reports the service in `missing` even though every app directory exists

#### Scenario: App-level and service-level disagree

- **WHEN** an app lists `"dependencies": ["proot"]` but `inject`s a service that `proot` does not
  `provide`
- **THEN** resolution reports the service as missing, naming the declaring app
- **AND** does not treat the satisfied app-level dependency as making the service available

#### Scenario: Both levels are used together

- **WHEN** app `dsh` declares `"dependencies": ["proot","webkit"]` and
  `"inject": ["ProotRuntime","WebViewHelper"]`, and both apps provide those services
- **THEN** `order` places `proot` and `webkit` before `dsh`
- **AND** neither level is reported as a conflict merely for agreeing with the other

### Requirement: An app is addressable as a service by its own name

Listing an app in `dependencies` SHALL order it as though that app provided a service named after
itself, so an app-level edge imposes load order without requiring a `provides` entry.

把 app 列进 `dependencies` 时，必须按「该 app 提供了一个与自己同名的服务」来排序，从而使 app 级
依赖无需 `provides` 条目即可约束加载顺序。

#### Scenario: Dependency ordering without any provides entry

- **WHEN** app `x` declares `"dependencies": ["y"]` and `y` declares no `provides` at all
- **THEN** `order` places `y` before `x`
- **AND** no diagnosis is emitted for the absence of a `provides` entry

#### Scenario: Self-named service cannot be claimed by another app

- **WHEN** app `y` exists and another app lists `"y"` in its own `provides`
- **THEN** resolution reports a conflict naming both, rather than letting the name resolve ambiguously

### Requirement: Invalid graphs produce a diagnosis, never a partial silent load

Resolution SHALL detect dependency cycles and duplicate provisions, and SHALL report them as named
diagnostics rather than proceeding with an arbitrary order. A cycle or a conflict MUST NOT be
resolved by silently dropping an edge.

/解析必须检测依赖环与重复提供，并作为具名诊断报出，而不是以任意顺序继续。环或冲突绝不能被「静默丢掉
一条边」的方式化解。

#### Scenario: Dependency cycle

- **WHEN** app `a` depends on `b` and `b` depends on `a`
- **THEN** resolution reports the cycle in `conflicts` naming both apps
- **AND** does not silently produce a load order that omits one of them

#### Scenario: Two apps provide the same service

- **WHEN** app `x` and app `y` both list service `S` in `provides`
- **THEN** resolution reports `S` in `conflicts` naming both providers

### Requirement: Resolution considers only the launched app's dependency closure

Resolution SHALL start from the app being launched and include only that app and the apps reachable
from it through `dependencies`. Apps outside that closure MUST NOT participate in resolution, and MUST
NOT produce diagnostics for the launch.

解析必须从被启动的 app 出发，只纳入该 app 以及经 `dependencies` 可达的 app。闭包之外的 app 不得参与
解析，也不得为本次启动产生诊断。

#### Scenario: Unrelated app with a colliding service is not a conflict

- **WHEN** the launched app's closure contains `depA` which provides `SvcX`, and an app outside the
  closure also lists `SvcX` in its `provides`
- **THEN** resolution reports no conflict, because the outside app takes no part in this launch

#### Scenario: Closure follows dependencies transitively

- **WHEN** the launched app declares `dependencies: ["b"]` and `b` declares `dependencies: ["c"]`
- **THEN** `c` is part of the closure even though the launched app never names it directly

#### Scenario: Service needed from outside the closure

- **WHEN** an app inside the closure `inject`s a service that only an app outside the closure provides
- **THEN** resolution reports that service in `missing` rather than pulling the outside app in
- **AND** the diagnostic names the injecting app, so the incomplete `dependencies` list is locatable

### Requirement: Resolution yields an explicit load order

Resolution SHALL produce `order`: the list of apps whose dependencies are satisfiable, arranged so
every app appears after all apps it depends on. Apps with unsatisfiable dependencies SHALL be
excluded from `order` and listed in `pending`.

/解析必须产出 `order`：依赖可满足的 app 列表，并保证每个 app 都排在它依赖的所有 app 之后。
依赖不可满足的 app 必须从 `order` 中排除，并列在 `pending` 中。

#### Scenario: Linear dependency chain

- **WHEN** app `c` depends on `b`, and `b` depends on `a`
- **THEN** `order` places `a` before `b` before `c`

#### Scenario: Diamond dependency

- **WHEN** app `d` depends on `b` and `c`, and both depend on `a`
- **THEN** `order` contains `a` exactly once, before both `b` and `c`

#### Scenario: Unsatisfiable app is excluded but does not block others

- **WHEN** one app has a missing dependency while three others are satisfiable
- **THEN** `order` contains the three satisfiable apps
- **AND** the unsatisfiable app appears in `pending`, not in `order`

### Requirement: Resolution is advisory and never prevents launch

If resolution is unavailable — the resolver's runtime cannot start, the bundled engine cannot be
evaluated, or the result cannot be parsed — the launcher MUST fall back to the pre-existing
depth-first derivation of load order and MUST log that it did so. A resolver failure MUST NOT leave
an app unlaunchable.

/若解析不可用——运行时起不来、内置引擎无法求值、或结果无法解析——启动器必须回退到既有的深度优先
顺序推导，并记录该回退。解析失败绝不能导致 app 无法启动。

#### Scenario: Resolver runtime unavailable

- **WHEN** the resolution runtime cannot be created
- **THEN** the launcher derives order by the previous depth-first method
- **AND** logs that the fallback was taken, including the reason

#### Scenario: Resolver returns malformed output

- **WHEN** the resolver's output cannot be parsed as the expected JSON shape
- **THEN** the launcher treats it as unavailable and falls back, rather than loading nothing

### Requirement: The resolver bundle is a build artifact with a committed source

The resolver's bundled script SHALL be produced by a build step from a pinned upstream source, and
the result SHALL be kept in the app source tree and copied into packaged assets by a build task.
It MUST NOT be hand-edited in the packaged location, and a normal build MUST NOT require the
bundling toolchain.

/解析器的打包脚本必须由构建步骤从固定上游源码产出，结果必须保存在 app 源码树中，并由构建任务拷入
打包资产。不得在打包位置手工修改它；普通构建不得依赖打包工具链。

#### Scenario: Bundle is copied into packaged assets

- **WHEN** the app is packaged
- **THEN** the resolver bundle is present in packaged assets
- **AND** it was copied there by a build task, not placed by hand

#### Scenario: Missing bundle fails the build, not the device

- **WHEN** the resolver bundle is absent from the source tree
- **THEN** the build fails with a message naming the missing file
- **AND** the app is not packaged with a dependency resolver that cannot work

#### Scenario: Regenerating requires the toolchain, building does not

- **WHEN** a developer builds the app without the bundling toolchain installed
- **THEN** the build succeeds using the committed bundle
