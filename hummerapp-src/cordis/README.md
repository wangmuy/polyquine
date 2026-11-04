# cordis bundle / cordis 打包产物

`cordis.bundle.js` is a single-file ES2020 IIFE build of the cordis core package, used by
`DependencyResolver` to compute the app dependency graph on the device's own QuickJS.

`cordis.bundle.js` 是 cordis core 包的单文件 ES2020 IIFE 产物，供 `DependencyResolver` 在设备自带的
QuickJS 上计算 app 依赖图。

## Why a committed bundle / 为什么提交产物

A normal build must not require Node and esbuild. `cordis.bundle.js` is committed so the app builds on
a machine with only the Android SDK; regenerating it is a deliberate act, done by
`build-cordis-bundle.ps1`.

普通构建不得依赖 Node 与 esbuild。`cordis.bundle.js` 已提交，因此在只有 Android SDK 的机器上也能
构建；重新生成是刻意行为，由 `build-cordis-bundle.ps1` 完成。

## Pinned upstream / 固定的上游

| | |
|---|---|
| repository / 仓库 | `https://github.com/cordiverse/cordis` |
| checkout used / 使用的检出 | `E:\project\ai\cordis` |
| commit / 提交 | `2bca2278451bc5914a91c6d658658b7905dd87d3` |
| commit date / 日期 | 2026-11-02 |
| commit subject / 主题 | `fix(core): honor listener removal in active dispatch snapshots (#242)` |
| package version / 包版本 | `4.0.0-rc.12` (`packages/core`) |

The commit is recorded because a tag would not be enough: `4.0.0-rc.12` is a pre-release whose content
can move. If the bundle is regenerated from a different commit, update this table in the same commit.

记录 commit 是因为 tag 不够：`4.0.0-rc.12` 是预发布版本，其内容可能变动。若从不同 commit 重新生成，
须在同一次提交里更新此表。

## How the bundle is produced / 产物如何生成

```powershell
pwsh -File hummerapp-src/cordis/build-cordis-bundle.ps1 -CordisRoot E:\project\ai\cordis
```

The script copies `packages/core/src/*.ts` into a scratch directory, installs the two runtime
dependencies (`cosmokit`, `@standard-schema/spec`) and `esbuild`, then bundles to a single ES2020 IIFE
with `--global-name=__cordis`. The scratch directory is temporary; only the resulting
`cordis.bundle.js` is kept.

脚本把 `packages/core/src/*.ts` 拷进临时目录，安装两个运行时依赖（`cosmokit`、
`@standard-schema/spec`）与 `esbuild`，再打成单个 ES2020 IIFE，`--global-name=__cordis`。临时目录
用后即弃，只保留生成的 `cordis.bundle.js`。

### Why ES2020 and not ES5

The device engine is QuickJS 2021-03-27, which implements ES2020. Down-levelling to ES5 would be
pointless work and would break cordis anyway: every cordis `Context` **is** a `Proxy`, a language
feature no transpiler can remove. See `design.md` D1.

设备引擎是 QuickJS 2021-03-27，实现 ES2020。降到 ES5 既是无用功也会破坏 cordis：每个 cordis
`Context` **本身就是** `Proxy`，这是任何转译器都无法消除的语言特性。见 `design.md` D1。

### What the bundle must NOT contain

- No `import` / `export` statements — `NAPIContext.evaluateJavaScript` has no module loader. Verify
  with `Select-String -Pattern '\b(import|export)\s' cordis.bundle.js`.
- No references to Node built-ins (`fs`, `path`, `process`). cordis core does not use them; if a future
  version does, the bundle will fail at evaluation time and the README needs revisiting.

- 不得含 `import` / `export` —— `NAPIContext.evaluateJavaScript` 没有模块加载器。
- 不得引用 Node 内置模块。cordis core 目前不用它们；若将来版本引入，产物会在求值时报错。

## How it reaches the APK / 如何进入 APK

```
hummerapp-src/cordis/cordis.bundle.js     <- this file, committed / 本文件，已提交
        |  Gradle task: syncCordisAssets (Copy)
        v
app/src/main/assets/cordis/cordis.bundle.js   <- generated, gitignored / 生成物
```

`verifyGeneratedAssets` fails the build when this source is missing, so a packaged APK never carries a
resolver that cannot work. The task and the check live in `app/build.gradle`, alongside the existing
`syncDshAssets` / `syncHomeAssets` pair, which follow the same pattern.

源码缺失时 `verifyGeneratedAssets` 让构建失败，因此打包出来的 APK 绝不会带一个无法工作的解析器。
任务与检查都在 `app/build.gradle`，与既有的 `syncDshAssets` / `syncHomeAssets` 并列，遵循同一模式。

## Verifying a regenerated bundle / 验证重新生成的产物

1. Size should be around 63 KB. A large change means the upstream dependency graph moved — inspect
   the diff before committing. / 大小应在 63 KB 左右。大幅变化说明上游依赖图变了，提交前先看 diff。
2. `Select-String -Pattern '__cordis' cordis.bundle.js` must find the global name. /
   必须能找到全局名。
3. Run the instrumented tests: `CordisSpikeTest`-derived cases assert ES2020 availability, that the
   bundle evaluates, and that a graph comes out. A bad regeneration fails there, not on a device. /
   跑仪器测试：断言 ES2020 可用、产物可求值、能算出图。坏的重新生成会在这里失败。
