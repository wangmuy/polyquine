# Proposal

## Why

**English.** An agent working inside the sandbox can change this app's own JS, but it cannot **add a new
Java library**. Every Java dependency must currently be converted to dex on a desktop by `ensureAppDex` in
`app/build.gradle` and baked into the APK, so "add OkHttp" or "add a JSON parser" means going back to a
development machine — exactly the dependency this project exists to remove.

**中文。** 跑在沙盒里的 agent 能改这个 app 自己的 JS，却**加不了新的 Java 库**。目前每个 Java 依赖都必须
在桌面由 `app/build.gradle` 里的 `ensureAppDex` 转成 dex 再打进 APK，所以「加 OkHttp」「加个 JSON 解析器」
都意味着回到开发机 —— 而这正是本项目要消除的依赖。

**English.** The pieces are already present and were verified on device: `dalvik-dx` ships in the APK, and
`CfTranslator` + `DexFile` turn Java bytecode into a loadable dex (measured: a real Maven jar of 10245
bytes converted to 5336 bytes of dex, `DexClassLoader` then loaded a class from it). What is missing is a
CLI that exposes this, so an agent can do it from the sandbox.

**中文。** 零件本来就齐：`dalvik-dx` 已在 APK 里，`CfTranslator` + `DexFile` 能把 Java 字节码转成可加载的
dex（实测：一个 10245 字节的真实 Maven jar 转出 5336 字节 dex，`DexClassLoader` 随后成功加载了其中的类）。
缺的只是一个把这个能力暴露出来的 CLI，让 agent 能在沙盒里完成。

## What Changes

**English.**

- Add a **`dexify` CLI**, independent of Shizuku, that converts one or more `.jar` files into dex under an
  app's `dex/` directory, ready for `ExternalDexLoader` to activate.
- Emit **a single dex by default**, splitting into `name.dex`, `name.2.dex`, … only when the 65536
  method-reference limit requires it. `ExternalDexLoader.activate` already accepts a list, so no Kotlin
  change is needed for the split case.
- Copy non-class jar entries into `dex/resources/`, matching the convention already used by
  `ensureAppDex`. Without this, a library that reads its own bundled resources fails at runtime with
  `No resource found for version: 0`.
- **Detect and report `.so` files in a jar rather than dropping them.** This is the one thing `dexify`
  must refuse to do silently: a native library cannot be added this way, and a silent drop turns into a
  runtime `UnsatisfiedLinkError` with no traceable cause.
- Record what was converted (jar coordinates and content hash) beside the output, so a re-conversion does
  not silently load a stale dex.
- Verify end to end with **OkHttp + okio + kotlin-stdlib**, including Kotlin metadata at runtime, since
  Kotlin-based libraries are now the common case.

**中文。**

- 新增 **`dexify` CLI**，不依赖 Shizuku，把一到多个 `.jar` 转成某个 app `dex/` 目录下的 dex，供
  `ExternalDexLoader` 加载。
- **默认输出单个 dex**，只有当 65536 方法引用上限确实需要时才拆成 `name.dex`、`name.2.dex`……。
  `ExternalDexLoader.activate` 本来就收一个列表，所以拆分场景**不需要改 Kotlin**。
- 把 jar 里的非 class 条目复制到 `dex/resources/`，沿用 `ensureAppDex` 已有的约定。不这么做的话，读自己
  打包资源的库会在运行时报 `No resource found for version: 0`。
- **检测并报告 jar 里的 `.so`，而不是丢掉**。这是 `dexify` 唯一必须拒绝静默处理的东西：原生库无法用这种
  方式加入，而静默丢弃会变成运行时的 `UnsatisfiedLinkError`，且无法追溯原因。
- 在产物旁边记录转换来源（jar 坐标与内容哈希），避免重新转换后静默加载了过期的 dex。
- 用 **OkHttp + okio + kotlin-stdlib** 做端到端验证，包括运行时 Kotlin 元数据 —— Kotlin 库现在是常态。

**English.** Not in scope, and stated as a boundary rather than an omission: **a native library that
depends on a platform library cannot be added this way** and needs an APK rebuild through `apkmodifier`.

**中文。** 不在范围内，而且这是**边界**不是遗漏：**依赖平台库的原生库无法用这种方式加入**，需要经
`apkmodifier` 重打包 APK。

## Capabilities

**English.**

### New Capabilities

- `library-ingestion`: converting Java bytecode into dex on device and making it reachable from an app's
  Rhino scope — deciding what can be added this way, what cannot, and how the result is verified.

### Modified Capabilities

None. The project has no archived specs yet — every capability so far lives inside an unarchived change —
so there is nothing whose requirements this change alters. The APK-rebuild route for a native library is
described here as a boundary of `library-ingestion` rather than as a separate capability, because the
`apkmodifier` app already implements that route; only its *use* is new information.

**中文。**

### 新增能力

- `library-ingestion`：在设备上把 Java 字节码转成 dex，并让 app 的 Rhino scope 能访问到 —— 决定哪些库
  可以这样加、哪些不行、以及结果如何验证。

### 修改的既有能力

无。项目目前还没有已归档的 specs —— 此前每个能力都在一个未归档的 change 里 —— 所以没有需要改动需求的
既有能力。原生库的重打包路线在这里写成 `library-ingestion` 的一条**边界**，而不是单独的能力，因为
`apkmodifier` 这个 app 早已实现那条路线；新增的只是**如何使用它**这一信息。

## Impact

**English.**

- **New**: `rhinoapp-src/dexify/` (app that hosts the conversion), `rhinoapp-src/dexify/assets/dexify`
  (the CLI), and an entry in `polyquine-clis` so the sandbox can find it.
- **Modified**: `rhinoapp-src/apkmodifier/` may need a way to place a native library under `lib/<abi>`
  before signing, since that is the only route for a library with platform dependencies.
- **Depends on** `ExternalDexLoader` (unchanged) and `dalvik-dx` (already a dependency).
- **No new privileges**: the conversion is pure file work, so `dexify` does not touch Shizuku. Rebuilding
  an APK for a native library still does.
- The device's installed signing key does not match any key on the build machine (`26136e93` vs
  `43a7cc53`), so the rebuild route needs one reinstall to establish a matching baseline.

**中文。**

- **新增**：`rhinoapp-src/dexify/`（承载转换的 app）、`rhinoapp-src/dexify/assets/dexify`（CLI），以及
  `polyquine-clis` 里的一条，让沙盒能找到它。
- **改动**：`rhinoapp-src/apkmodifier/` 可能需要具备「签名前把原生库放进 `lib/<abi>`」的能力，因为那是
  带平台依赖的库唯一的路线。
- **依赖** `ExternalDexLoader`（未改动）与 `dalvik-dx`（已是既有依赖）。
- **不新增特权**：转换是纯文件操作，所以 `dexify` 不碰 Shizuku。为原生库重打包 APK 仍然需要。
- 设备上已安装的签名密钥与构建机上的任何密钥都不匹配（`26136e93` 对 `43a7cc53`），所以重打包路线需要
  重装一次来建立匹配的基线。
