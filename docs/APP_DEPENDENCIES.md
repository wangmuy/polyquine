# App 依赖：两级声明与解析 / App dependencies: two levels, and how they are resolved

一个 app 需要另一个 app 的东西时，写在 `polyapp.json` 里。这份文档说明**怎么写**、**怎么被解析**、
以及**出错时你会看到什么**。

When one app needs something from another, it says so in `polyapp.json`. This document covers how to
write that, how it is resolved, and what you see when it is wrong.

## 两级声明 / Two levels

```json
{
  "app": { "name": "dsh", "version": "2.0.0" },
  "dependencies": ["proot", "webkit"],
  "inject": ["ProotRuntime", "WebViewHelper"],
  "provides": ["DshPage"],
  "render": "hummer",
  "java": { "libraries": [], "externalDex": [] }
}
```

| 字段 | 指名什么 | 含义 |
|---|---|---|
| `dependencies` | **app 名** | 「这些 app 必须安装，它们的 `lib/` 要加载」 |
| `inject` | **服务名** | 「我需要这些服务存在」 |
| `provides` | **服务名** | 「我的 `lib/` 定义了这些全局标识符」 |

`dependencies` | **apps** | "these apps must be installed and their `lib/` loaded"
`inject` | **services** | "these services must exist"
`provides` | **services** | "my `lib/` defines these globals"

### 为什么两级都要 / Why both

它们说的不是一回事：

```json
// tui：只要 proot 在场，不直接用它任何服务
{ "dependencies": ["proot"] }

// dsh：要 proot 的运行时服务
{ "dependencies": ["proot"], "inject": ["ProotRuntime"] }
```

- 只有 `dependencies` 时，无法表达「我需要这个**服务**」——服务可能由依赖的依赖提供
- 只有 `inject` 时，无法表达「我需要这个 **app** 在场」，也无法在两个 app 提供同名服务时指明要哪个

`dependencies` 也会参与排序，但它被翻译成「指向同名合成服务」的 `inject`（见下），所以两级最后都
汇入 cordis 一张图。

## 解析流程 / How resolution works

```
被启动的 app
     |
     | 1. 求闭包：沿 dependencies 传递展开
     v
{ target, proot, webkit, ... }
     |
     | 2. 每个 app 变成一个 cordis 插件
     |      provides     -> ctx.provide(...)   （另加一个与自己同名的隐式服务）
     |      inject       -> inject
     |      dependencies -> inject（指向同名合成服务）
     v
cordis 图（QuickJS）
     |
     | 3. 推进 fiber 直到稳定
     v
{ order, pending, missing, conflicts }
```

### 闭包是关键 / The closure matters

**只看闭包，不看全部已安装的 app。** 否则两个恰好提供同名服务的 app 会报冲突，哪怕被启动的 app
根本够不到它们。

Only the closure is considered. Otherwise two apps that happen to offer the same service name collide
even when the launched app can reach neither.

### 为什么在 QuickJS 上算 / Why QuickJS

每个 cordis `Context` **本身就是一个 `Proxy`**，而 `Proxy` 是转译器无法消除的语言特性。Rhino 只到
ES6，承载不了；QuickJS 实现 ES2020，且 Hummer 已随包提供 `libqjs.so`。

Every cordis `Context` **is** a `Proxy`, a language feature no transpiler can remove. Rhino stops at
ES6; QuickJS implements ES2020 and Hummer already ships it.

### 为什么跨多次 evaluate / Why several evaluates

实测两条约束：

1. 该绑定没有 `setTimeout` / `setImmediate`，`JSEngine` 也没暴露事件循环
2. `Fiber._refresh()` 内部是 `async`，调用一次只是调度

但 cordis 只等 **microtask**，而每次 `evaluateJavaScript` 退出会清空 microtask 队列。所以是
**一次 setup + 若干次推进 + 一次读取**。

> ⚠️ **`scriptId` 必须传空字符串。** `NAPIContext.evaluateJavaScript` 在 `scriptId` 非空时按 id
> 缓存**编译后的字节码**，于是后续每次都在跑第一次的脚本（实测：八次推进全返回 `SETUP_OK`）。
> 这是一个很难查的坑 —— 它不报错，只是**所有后续调用都执行了错误的脚本**。
>
> Pass an **empty** `scriptId`. A non-empty one makes `NAPIContext` cache compiled bytecode by id, so
> every later call re-runs the first script. Measured: eight pumps all returned `SETUP_OK`.

## 输出契约 / The output contract

```json
{
  "order":     ["proot", "webkit", "dsh"],
  "pending":   ["orphan"],
  "missing":   ["TypoService"],
  "conflicts": ["Dup: x & y"]
}
```

| 字段 | 含义 | 谁用 |
|---|---|---|
| `order` | 实际激活顺序，依赖在前 | **加载器唯一依赖的字段** |
| `pending` | `inject` 未满足、因而未激活的 app | 诊断 |
| `missing` | 无人提供的服务名，或不存在的 app 名 | 诊断 |
| `conflicts` | 环，或重复的 `provides` | 诊断 |

- **`order` 来自 `apply` 被调用的顺序**，不是 fiber 数组顺序。两者不同：声明 `[target, mid, dep]`
  实测激活为 `[dep, target, mid]`，因为 fiber 只在 `inject` 满足后才 `apply`。
- 未知字段会被忽略，契约可以增长。
- `order` comes from the order `apply` ran, **not** the fiber array. Declaring `[target, mid, dep]`
  measured activation `[dep, target, mid]`.

## 出错时看到什么 / What you see when it is wrong

### 依赖名写错

```json
"dependencies": ["proot-typo"]
```

```
missing:   ["proot-typo"]
pending:   ["dsh"]
```

**这正是本机制存在的理由。** 旧的深度优先遍历在这里什么都不报：`fileLibrarySources` 对不存在的目录
返回空列表，`readDependencies` 把所有异常吞成 `emptyList()`，于是 app 在别处炸出
「ProotRuntime is not defined」，离真正的错误很远。

This is the reason the mechanism exists. The previous walk said nothing here — a missing directory
yielded an empty list and the app failed later with "some global is not defined".

### 服务只在闭包外可满足

```
target dependencies: [dep-a]
dep-a  inject: ["Needed"]
provider provides: ["Needed"]     <- 但 target 没依赖 provider
```

```
missing: ["Needed"]
pending: ["dep-a"]
```

**不自动把 provider 拉进来。** 自动扩展会掩盖真实缺陷 —— 依赖 `dep-a` 的那个 app 少声明了依赖 ——
并让闭包内容取决于脚本而非声明。

The provider is **not** pulled in automatically. Auto-expanding would hide a real defect: the app that
depended on `dep-a` declared an incomplete `dependencies` list.

### 环与重复提供

```
conflicts: ["Dup: x & y"]     // 两个 app 都 provides Dup
```

## 解析失败时会怎样 / When resolution fails

**不会阻止 app 启动。** 解析器返回 null 时，加载器回退到既有的深度优先顺序并记录一行日志。

A resolver failure never prevents launch: it falls back to the previous depth-first order and logs
that it did so. A broken resolver must not be able to make an app unlaunchable.

## 给 app 作者的话 / For app authors

1. **`provides` 要写全。** 不是「大概有」，而是「我的 `lib/` 顶层定义了什么」。
   List what your `lib/` actually defines at top level.
2. **`inject` 写服务名，不写 app 名。** 要 app 在场用 `dependencies`。
   `inject` takes service names; use `dependencies` for "I need that app present".
3. **`dependencies` 要传递完整。** 你依赖 `proot`，而 `proot` 的 `inject` 指向 `webkit` 的服务时，
   你也必须依赖 `webkit` —— 否则会报 `missing`，且不会自动补救。
   If something you depend on injects a service, depend on the app that provides it too.

## 相关 / Related

- `hummerapp-src/cordis/README.md` —— bundle 的来源、固定的上游 commit、如何重新生成
- `openspec/changes/cordis-dependency-graph/design.md` —— 设计决策与实测证据
- `docs/APP_UPDATES.md` —— app 更新与本地修改（与依赖无关，同样涉及 `polyapp.json`）

## 实测性能 / Measured cost

真机（vivo V2329A）实测，来自 `DependencyResolver` 的 `took Nms for M app(s)` 日志：

| 场景 | 闭包大小 | 耗时 |
|---|---|---|
| 首次解析（`home`） | 1 | **337 ms** |
| 后续解析（`opencode`） | 3 | **43 ms** |

首次偏慢是类加载与 JIT 的一次性成本；稳定后单次解析在几十毫秒量级，远低于「需要缓存」的门槛
（几百毫秒）。因此**暂不加 manifest-hash 缓存** —— 加了只是多一份要失效的状态。

Measured on device: the first resolution costs ~337 ms (class loading + JIT), subsequent ones ~43 ms
for a 3-app closure. Well under the few-hundred-millisecond threshold that would justify caching, so
no cache is added — a cache would just be more state to invalidate.

采样方式 / How it was measured:

```bash
adb logcat -c && adb shell am start -n <pkg>/.HummerPageActivity
# 点开目标 app 后：
adb logcat -d | grep "took .*ms"
```