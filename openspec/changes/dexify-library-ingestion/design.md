# Design

> **English + 简体中文.** Each section appears in English first, then in Chinese under the same heading.
> **双语。** 每节先英文、后中文，标题共用。

## Context

See `proposal.md` — Why. Three measured facts shape everything below.

**The conversion API is already inside the APK.** `dalvik-dx` 16.0.1 is a runtime dependency, used by
`DexGeneratedClassLoader.convertToDex` to turn Rhino's generated adapter classes into dex. That method is
the working reference; its call sequence is:

```kotlin
DexOptions().apply { minSdkVersion = maxOf(24, Build.VERSION.SDK_INT) }
DexFile(dexOptions)
DirectClassFile(bytes, "<name>.class", false) + setAttributeFactory(StdAttributeFactory.THE_ONE)
CfTranslator.translate(DxContext(), cf, bytes, cfOptions, dexOptions, dexFile)
dexFile.add(classDef)
dexFile.toDex(null, false)
```

`minSdkVersion` is not optional dressing: dx defaults to 13, and with the default it rejects bytecode that
invokes a default interface method — which Kotlin and modern Java emit routinely.

**Verified on device this session.** A hand-built 69-byte `.class` became 280 bytes of dex
(`magic 6465780a30333800` = `dex\n038\0`) that `DexClassLoader` then loaded. A real Maven artifact
(`lifecycle-livedata-2.0.0`, 10245 bytes) converted 3 classes with **0 failures** and its
`androidx.lifecycle.ComputableLiveData` loaded — even though the jar references Android types it does not
contain. That is the property the whole capability rests on: conversion does not resolve dependencies.

**The sandbox has no download tools.** Measured: no `curl`, no `wget`, no `unzip`, no perl HTTPS module.
What it does have is `node` — required by dsh/opencode/pi — and node's `https` downloaded
`okhttp-4.12.0.pom` (HTTP 200, 1816 bytes) from Maven Central. So fetching is possible without adding
anything to the rootfs.

**The device's signing key is not on the build machine.** Installed signature `26136e93`; every keystore
available here is `43a7cc53`. This does not affect conversion, but it blocks the APK-rebuild route until
one reinstall establishes a matching baseline.

**中文（Context）。** 触发点见 `proposal.md` 的 Why。以下三条实测事实决定了全部设计。

**转换 API 已经在这个 APK 里。** `dalvik-dx` 16.0.1 是运行时依赖，`DexGeneratedClassLoader.convertToDex`
用它把 Rhino 生成的适配器类转成 dex。那条调用序列就是可用的参照：

```kotlin
DexOptions().apply { minSdkVersion = maxOf(24, Build.VERSION.SDK_INT) }
DexFile(dexOptions)
DirectClassFile(bytes, "<name>.class", false) + setAttributeFactory(StdAttributeFactory.THE_ONE)
CfTranslator.translate(DxContext(), cf, bytes, cfOptions, dexOptions, dexFile)
dexFile.add(classDef)
dexFile.toDex(null, false)
```

`minSdkVersion` 不是可有可无的装饰：dx 默认 13，而在默认值下它会**拒绝**调用默认接口方法的字节码 ——
Kotlin 与现代 Java 经常产出这种字节码。

**本次已在真机验证。** 手写的 69 字节 `.class` 变成 280 字节 dex
（`magic 6465780a30333800` = `dex\n038\0`），`DexClassLoader` 随后成功加载。一个真实 Maven 产物
（`lifecycle-livedata-2.0.0`，10245 字节）转换 3 个类、**0 失败**，其 `androidx.lifecycle.ComputableLiveData`
成功加载 —— 尽管该 jar 引用了它并不包含的 Android 类型。整个能力就建立在这条性质上：转换不解析依赖。

**沙盒里没有下载工具。** 实测：没有 `curl`、没有 `wget`、没有 `unzip`、没有 perl 的 HTTPS 模块。但有
`node` —— dsh/opencode/pi 都要求它 —— 而 node 的 `https` 从 Maven Central 下载到了
`okhttp-4.12.0.pom`（HTTP 200，1816 字节）。所以不必往 rootfs 里加东西就能取文件。

**设备上的签名密钥不在构建机上。** 已安装签名 `26136e93`；这里所有可用的 keystore 都是 `43a7cc53`。
这不影响转换，但在有一次重装建立匹配基线之前，会挡住重打包路线。

## Goals / Non-Goals

**Goals:**

- One command that turns a set of jars into loadable dex under an app's `dex/` directory.
- Correct behaviour at the platform's method-count limit: split, never truncate.
- Preserve non-class entries, so a library that reads its own resources still works.
- Make the native-library boundary impossible to miss.

**Non-Goals:**

- Dependency resolution from POM metadata. The caller supplies the jar list; reading a POM is a solved
  problem for an agent and a source of version-conflict logic we do not want to own.
- Adding native libraries. Out of scope by measurement, not by choice — see D4.
- Obtaining the jars. Downloading is the caller's step (node is available); `dexify` converts what it is
  given.

**中文（Goals / Non-Goals）。**

**目标：** 一条命令把一组 jar 转成可加载的 dex，放进某个 app 的 `dex/` 目录；在平台方法数上限处行为正确
（拆分而非截断）；保留非 class 条目，使读自己资源的库仍能用；让原生库这条边界不可能被忽略。

**非目标：** 不解析 POM 元数据 —— 由调用方给出 jar 列表；读 POM 对 agent 是已解决的问题，而版本冲突逻辑
是我们不想接手的。不加入原生库 —— 这是实测结论而非取舍，见 D4。不负责获取 jar —— 下载是调用方的步骤
（有 node），`dexify` 只转换交给它的东西。

## Decisions

### D1: Conversion runs in the app process, not in the shell

`dexify` the CLI is a thin shell front end; the conversion happens in the app's Rhino scope, because that
is where `com.android.dx.*` is reachable. The CLI passes jar paths, the app converts and writes the dex.

Alternative considered: a standalone conversion tool in the rootfs. Rejected — no JVM there, and shipping
one would duplicate a 2 MB dx already inside the APK.

Consequence: like `apkmodifier`, the CLI needs the provider or bridge to reach the app. Unlike
`apkmodifier`, it needs **no privilege** — the work is file IO plus dx, both ordinary app capabilities. So
it stays independent of Shizuku, which was the stated requirement.

**中文（D1）。** 转换发生在 app 进程的 Rhino scope 里，因为 `com.android.dx.*` 在那里可达；CLI 是薄前端。
考虑过的替代方案：在 rootfs 里做一个独立转换工具 —— 否决，那里没有 JVM，而 APK 里已有一个 2 MB 的 dx。
后果：和 `apkmodifier` 一样，CLI 需要 provider 或 bridge 才能到达 app；但与 `apkmodifier` 不同，它**不需要
特权** —— 转换只是文件 IO 加 dx，都是普通 app 能力。因此它与 Shizuku 解耦，这正是既定要求。

### D2: `DexOptions.minSdkVersion` is set to at least 24

Stated separately because it is the single easiest way to get a conversion that fails on valid input.
dx's default of 13 rejects `invokeinterface` on a default method, and the error names the bytecode rather
than the setting. Use `max(24, SDK_INT)`, matching `DexGeneratedClassLoader`.

**中文（D2）。** 单独列出，因为这是最容易得到「有效输入却转换失败」的一个点。dx 默认 13 会拒绝
`invokeinterface` 默认方法，而报错指向字节码、不指向该设置。用 `max(24, SDK_INT)`，与
`DexGeneratedClassLoader` 一致。

### D3: Split at the method limit; never drop classes

One `DexFile` accumulates `ClassDefItem`s. When `dexFile.toDex()` would exceed the platform's 65536
method-reference limit, the conversion starts a second `DexFile` and continues there. Output is
`<name>.dex`, `<name>.2.dex`, …

Alternative considered: `DexMerger` to force everything into one file. Rejected as a *default* because it
cannot help when the limit is genuinely exceeded — it would just fail later with a less clear error. It
remains the right tool if a caller wants to merge already-split output.

No Kotlin change is needed: `ExternalDexLoader.activate(ctx, cx, dexFiles: List<File>, odex)` already takes
a list, and `DexClassLoader` resolves across the whole `DexPathList`.

Ordering is by the sequence the caller passed, and within a jar by entry order. Two files defining the same
class would resolve to the first, which is why D6 records what produced what.

**中文（D3）。** 一个 `DexFile` 累积 `ClassDefItem`；当再加一个类会超出平台 65536 方法引用上限时，开启新的
`DexFile` 继续。产物为 `<name>.dex`、`<name>.2.dex`……。

考虑过的替代方案：用 `DexMerger` 强行合成一个文件 —— 不作为默认，因为上限真的超了它也无能为力，只会
以更晦涩的错误失败。若调用方想合并已拆分产物，它仍是正确工具。

不需要改 Kotlin：`ExternalDexLoader.activate(ctx, cx, dexFiles: List<File>, odex)` 本来就收列表，而
`DexClassLoader` 在整个 `DexPathList` 上解析。

顺序按调用方传入的次序，jar 内部按条目顺序。两个文件定义同名类时解析到第一个 —— 这正是 D6 记录
「谁产生了谁」的原因。

### D4: A native library is reported, never silently dropped

Measured, and this is the finding that fixes the boundary:

| Attempt | Result |
| --- | --- |
| `System.loadLibrary("<name>")` for a library in the APK | `UnsatisfiedLinkError: dlopen failed: library "libqjs.so" not found` — this APK has `extractNativeLibs=false`, so `nativeLibraryDir` is empty and packaged libraries are not on the search path |
| `System.load("/data/.../files/libc++_shared.so")` — no platform dependencies | **loaded** |
| `System.load("/data/.../files/libyoga.so")` — needs `libandroid.so` | `dlopen failed: library "libandroid.so" not found: needed by .../libyoga-runtime.so` |

The third row is the important one. `dlopen` **reached the file and read its dependency list**, so loading
from app storage is not blocked by directory policy — the app targets 28, which predates the restriction.
What fails is resolving a platform library: the namespace created for an absolute-path load does not expose
`libandroid.so`, even though `System.loadLibrary("android")` succeeds from the app's default namespace.

So: a native library with no platform dependency **could** load at runtime; one that needs
`libandroid.so`, `libEGL.so`, `libaaudio.so` and friends cannot. Rather than have `dexify` guess which kind
it is, it reports the entries and states that the APK rebuild is the reliable route. Silent omission would
produce a runtime `UnsatisfiedLinkError` with no link back to the conversion.

**中文（D4）。** 实测，而这条正是划出边界的那一条：

| 尝试 | 结果 |
| --- | --- |
| `System.loadLibrary("<名>")` 加载 APK 内的库 | `UnsatisfiedLinkError: dlopen failed: library "libqjs.so" not found` —— 这个 APK 是 `extractNativeLibs=false`，`nativeLibraryDir` 为空，打包进去的库不在搜索路径上 |
| `System.load("/data/.../files/libc++_shared.so")` —— 无平台依赖 | **成功加载** |
| `System.load("/data/.../files/libyoga.so")` —— 需要 `libandroid.so` | `dlopen failed: library "libandroid.so" not found: needed by .../libyoga-runtime.so` |

第三行才是关键。`dlopen` **读到了文件并读出了它的依赖列表**，所以从 app 存储加载并不被目录策略阻止 ——
app 的 targetSdk 是 28，早于那条限制。失败的是解析平台库：为绝对路径加载创建的那个 namespace 不暴露
`libandroid.so`，尽管从 app 默认 namespace 调 `System.loadLibrary("android")` 是成功的。

所以：无平台依赖的原生库**理论上**可以在运行时加载；而需要 `libandroid.so`、`libEGL.so`、`libaaudio.so`
这类库的不行。与其让 `dexify` 去猜是哪种，不如报告条目并说明重打包 APK 才是可靠路线。静默丢弃会产生一个
运行时 `UnsatisfiedLinkError`，且没有任何线索指回转换过程。

### D5: Non-class entries go to `dex/resources/`, matching the existing convention

`ensureAppDex` in `app/build.gradle` already copies them there and appends the directory to the
classloader's path, for a measured reason: ARSCLib reads `frameworks/android/*.apk` from its own jar, and
without them the failure is `No resource found for version: 0` — a message that does not mention resources
being missing. `ExternalDexLoader.RESOURCES_DIR` is the same name, so the convention already exists and
`dexify` reuses it rather than inventing a second one.

**中文（D5）。** `app/build.gradle` 里的 `ensureAppDex` 已经把非 class 条目复制到那里，并把该目录追加到
classloader 的搜索路径上，理由也是实测的：ARSCLib 从自己的 jar 里读 `frameworks/android/*.apk`，缺了就报
`No resource found for version: 0` —— 那条消息完全不提资源缺失。`ExternalDexLoader.RESOURCES_DIR` 是同
一个名字，所以约定已经存在，`dexify` 复用它而不是另发明一套。

### D6: A record of what produced the dex

Beside the output, write the input identities and a content fingerprint. `ensureAppDex` does the same with
a `specFile` holding the coordinate. Without it, converting a newer jar leaves the old dex in place and
nothing detects the mismatch — the app would load a version nobody asked for.

**中文（D6）。** 在产物旁写下输入标识与内容指纹。`ensureAppDex` 用一个存坐标的 `specFile` 做同样的事。
没有它，转换一个新版 jar 后旧 dex 仍留在原地，且没有任何东西会发现不一致 —— app 就会加载一个没人要的版本。

### D7: Verification uses OkHttp with kotlin-stdlib, with a defined fallback

Target: `okhttp-4.12.0`, `okio-jvm`, `kotlin-stdlib` — three jars, which also exercises the multi-jar path
and Kotlin metadata at runtime.

Rated risk: OkHttp's `AndroidPlatform` probes `android.os.Build` reflectively. Reflection through
`Class.forName` uses the **boot** loader here and cannot see app dex (documented in `ExternalDexLoader`),
so a library doing that will behave differently than on a normal app. If OkHttp fails for that reason the
finding is recorded and the verification falls back to a pure-Java library (Gson, then jsoup) to prove the
conversion path independently of the platform-detection question. The fallback proves less, which is why it
is a fallback and not the plan.

**中文（D7）。** 目标：`okhttp-4.12.0`、`okio-jvm`、`kotlin-stdlib` —— 三个 jar，顺带覆盖多 jar 路径与运行时
Kotlin 元数据。

已识别风险：OkHttp 的 `AndroidPlatform` 会反射探测 `android.os.Build`。这里的 `Class.forName` 走 **boot**
加载器、看不到 app dex（`ExternalDexLoader` 已记录），所以这样做的库行为会与普通 app 不同。如果 OkHttp 因
此失败，会记录该发现并退回到纯 Java 库（先 Gson、再 jsoup）以独立证明转换路径。降级只证明更少的东西，
所以它是降级而非计划。

**结果（实现后补记）：降级未发生。** 三个 jar 转成 3 个 dex（1402 类），
`Packages.okhttp3.OkHttpClient` 解析为 `[JavaClass ...]`，`GET https://example.com` 返回 **200**。
`AndroidPlatform` 用了系统 TLS 栈并正常完成 —— D7 提出的风险没有成立。

### D8: One reinstall establishes the signing baseline

Not a design choice so much as a prerequisite: the APK-rebuild route (D4's fallback for native libraries,
and `apkmodifier`'s `install`) needs a key that matches the installed copy. Nothing on this machine matches
`26136e93`, so one reinstall of the current build moves the device to `43a7cc53`, which the project's
committed `assets/debug.keystore` does match. Cost: app data, so the sandbox and polyapps are re-extracted.

**中文（D8）。** 这更像前提而非设计选择：重打包路线（D4 对原生库的退路，以及 `apkmodifier` 的 `install`）
需要一个与已安装副本匹配的密钥。本机上没有任何东西匹配 `26136e93`，所以重装一次当前构建能把设备移到
`43a7cc53` —— 那是项目内已提交的 `assets/debug.keystore` 所匹配的。代价是 app 数据，沙盒与 polyapps 都会
重新解压。

**实测结果：** 重装后设备、构建产物与该 keystore 三者一致于 `7aa154ba`（即
`D:\Users\11102377\.android\debug.keystore`，由 `gradlew signingReport` 确认 —— 不是 `USERPROFILE` 下那个）。
设备报告的 `26136e93` 是 PackageManager 自己的摘要、不是证书指纹，拿它比对永远对不上。

## Risks / Trade-offs

- **A library doing `Class.forName` on its own classes may misbehave** → It would be using the boot loader,
  which cannot see app dex. No mitigation short of patching the library; record it as a known limitation if
  it appears during verification.
- **Method-limit splitting is decided per `DexFile`, not predicted** → The split point depends on dx's own
  accounting, so the number of output files is only known after conversion. Report it in the reply rather
  than promising a count.
- **Conversion does not validate against the runtime API level** → A jar compiled against a newer SDK can
  reference a method removed from this device's platform, and that only appears at call time. Conversion
  cannot check this; the verification step is what catches it, for the libraries actually tested.
- **Native libraries are refused, not handled** → A caller with such a library must use `apkmodifier`, which
  means signing and reinstalling. Accepting this is the stated trade: the alternative is a runtime crash
  with no diagnosis.
- **dx is deprecated in favour of d8** → It is what already ships and is already proven here for a single
  class. d8 would be a build-tools dependency with no on-device presence.

**中文（Risks）。**

- **对自身类使用 `Class.forName` 的库可能出问题** → 它用的是 boot 加载器，看不到 app dex。除了改库，没有
  缓解手段；若验证中出现，记为已知限制。
- **方法数拆分按 `DexFile` 判定，不是预估** → 拆点取决于 dx 自己的记账，所以输出文件数只有转换后才知道。
  直接在回复里报告，而不是承诺一个数字。
- **转换不针对运行时 API 级别做校验** → 针对较新 SDK 编译的 jar 可能引用本设备平台已移除的方法，那只在调用
  时出现。转换无法检查这一点；验证步骤才是在实际测过的库上抓到它的地方。
- **原生库被拒绝而非被处理** → 持有这类库的调用方必须用 `apkmodifier`，意味着签名并重装。接受这一点是已
  声明的取舍：替代方案是运行时崩溃且无从诊断。
- **dx 已被 d8 取代** → 但它是已经在包里、且在这里已被证明能处理单个类的东西。d8 会是 build-tools 依赖，
  在设备上并不存在。

## Migration Plan

1. Reinstall the current build once, to align the device's signing key with the project's keystore (D8).
   Rollback: none needed; the previous state was already unusable for reinstalls.
2. Add the `dexify` app and CLI. No existing behaviour changes, so nothing to migrate.
3. Verify with OkHttp; fall back per D7 if needed.

**中文（Migration Plan）。**

1. 重装一次当前构建，把设备的签名密钥对齐到项目的 keystore（D8）。回滚：不需要；之前的状态对重装而言
   本来就已经不可用。
2. 加入 `dexify` app 与 CLI。没有既有行为改变，所以没有要迁移的东西。
3. 用 OkHttp 验证；必要时按 D7 降级。

## Open Questions

- The exact naming for the split files (`name.2.dex` vs `name-2.dex`) is cosmetic and can follow whatever
  `ExternalDexLoader` sorts most predictably. Decide during implementation, not here.
- Whether `dexify` should offer a "merge these already-converted dex files" mode using `DexMerger`. Useful
  but not required by any requirement above; defer until a caller wants it.

**中文（Open Questions）。**

- 拆分文件的确切命名（`name.2.dex` 还是 `name-2.dex`）是外观问题，可以跟随 `ExternalDexLoader` 排序最可预测
  的形式。实现时决定，不在这里定。**（实现结果：采用 `name.dex` / `name.2.dex`，数字后缀天然按序排列，
  零填充或哈希命名都不具备这个性质。）**
- `dexify` 是否应提供一个用 `DexMerger` 的「合并这些已转换 dex」模式。有用，但上面没有任何需求要求它；
  等调用方需要时再做。
