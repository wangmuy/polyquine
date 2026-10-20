# 运行时加载外部 dex（`ExternalDexLoader`）

**默认做法仍然是普通 Gradle 依赖**：`implementation` 把库编进 APK 自己的 dex，脚本用 `Packages.*` 直接可达。本文讲的是一条**例外**路径：库不进主 dex，而是以**独立 `.dex` 文件**存在，运行时装进 Rhino 的类加载器。

用途有两个：

1. 只有某一个 app 需要的库，不必让所有 app 共用主 dex 都背上它（apkmodifier 的 ARSCLib + apksig 约 2.9 MB 就是这么搬出去的）。
2. **为「下载 dex 再加载」预演**：对加载器而言，dex 文件的**来源无关紧要** —— 打包在 assets 里和从网上下载下来，走的是同一段代码。

## 机制：Rhino 从 `Context.getApplicationClassLoader()` 解析 `Packages.*`

这是整个方案的支点，结论是**从 Rhino 1.9.1 的字节码里读出来的**，不是猜的：

```
NativeJavaTopPackage.<init>(String)
  -> Context.getApplicationClassLoader()
Context.getApplicationClassLoader()
  -> this.applicationClassLoader ?: getFactory().getApplicationClassLoader() ?: ...
```

所以只要在一个 Context 上装一个能看见该 dex 的 `DexClassLoader`，`Packages.com.foo.Bar` 就能解析到类。

用 **per-context** 的 `Context.setApplicationClassLoader`，而不是 factory 的 `initApplicationClassLoader`，有两个实测原因：factory 那个**只能调一次**（第二次抛 `IllegalStateException`），而且是全局的；per-context 的可以反复设置 —— 一个会随会话增长的注册表需要的正是后者。

## 三个必须避开的坑（都是真机实测）

### 1. 装在一个 Context 上**不够** —— 而且失败得很安静

实测同一线程两次 `Context.enter()` 返回**不同对象**。于是一份「加载脚本的 Context 上装了 loader」在**之后调用该脚本函数**的 Context 上并不存在，`Packages.com.foo.Bar` 会退化成惰性 `JavaPackage` 对象：

```
加载脚本的 Context: identity=73814673   loader=DexClassLoader[...]     ← 装在这里
之后调用的 Context: identity=165643766  loader=PathClassLoader[...]    ← 但函数在这里跑
同一对象？false
后一个 Context 解析 => [JavaPackage com.reandroid.apk.ApkBundle]      ← 退化了
```

**这个错误极具误导性**：报错是

```
TypeError: [JavaPackage com.reandroid.apk.ApkBundle] 不是函数，它是 object。
```

—— 类名是对的，`new` 之前引用它也不报错，唯一线索是**外壳**（`JavaPackage` 而不是 `JavaClass`）。

这和 `RhinoContextFactory` 早就处理的 `SecurityController` 是**同一个陷阱**，所以用同样的办法解决：`ExternalDexLoader` 把 dex 记成**进程级**的，factory 在 `onContextCreated` 里给 Rhino 创建的**每个** Context 都装上。回归见 `ExternalDexLoaderTest`（5 例），**变异验证**：把 factory 里那次调用注掉 → 5 例里 **2 例立刻失败**。

### 2. `d8` 只转类，**不转资源**

ARSCLib 用 `Class.getResourceAsStream("/frameworks/android/android-31.apk")` 读它**自己 jar 里**的 Android 框架 APK。`d8` 只产出 class，这些文件就没了，运行时报：

```
java.io.IOException: No resource found for version: 0
```

—— 这个信息既没提 ARSCLib，也没提资源。

所以构建时把 jar 里**非 class 条目**（跳过 `META-INF/`）复制到 `dex/resources/`，并由 `ExternalDexLoader` 把这个目录**追加到 `DexPathList` 的路径上**：`DexPathList` 对**目录**条目按资源根处理，于是库自己的 `getResourceAsStream` 调用**不用改**就能工作。

> 坑：这个目录是**所有 dex 共用**的，所以**不能**每个库都 `deleteDir()` 一次 —— 我第一版这么写，结果只剩最后一个库的 1 个文件（前一个库的 15 个 framework 全被删了）。现在只在缺失时补，不从清理。

**只有「会读自身 jar 内文件」的库需要这一步**；纯类的库不需要。

### 3. dex 放哪里：`filesDir` 和 `codeCacheDir` **都行**

`DexClassLoader` 要一个文件路径，而 asset 不是文件，所以总得先落盘。实测两者都能加载：

```
direct DexClassLoader.loadClass(com.reandroid.apk.ApkModule) = true   （filesDir 与 codeCacheDir 都是 true）
```

本实现用 `codeCacheDir`（约定俗成的位置，也是 ART 优化输出的常规去处），但**不需要为了「能不能写」而特意拷到 cache** —— `targetSdk 28` 下 `filesDir` 同样可用。

另外注意 `java.lang.Class.forName` **仍然找不到**这些类（实测 `ClassNotFoundException`）：它走的是 **boot** 加载器，**不看** Context 的 application classloader。需要反射的地方要用 `ExternalDexLoader.loaderFor(...)` 或 `Packages.*`，别用 `Class.forName`。

## 构建侧的两个约束

- **必须在配置期生成**，不能做成 task。打包循环（写 `assets/hummerapps/*.zip` 并把 hash 写进 `BuildConfig`）是**配置期**代码，task 太晚 —— 干净构建会**静默**打出一个不含 dex 的 zip。代价是不能用 `android.sdkDirectory`（`android {}` 还没求值，用了会报 `compileSdkVersion is not specified`），所以 SDK 路径**自己解析**：`local.properties` 的 `sdk.dir` → `ANDROID_HOME` → `ANDROID_SDK_ROOT`。
- **新鲜度用 spec 文件**（内容是 Maven 坐标），不是时间戳 —— 和 `proot_home/.pi_installed`、各 app 的 `.staged` 同一套做法：改版本会重新生成，而不是留着旧的。spec **在 dex 落盘之后**才写，中断不会留下「声称做完了」的标记。
- 打包时会**跳过点号开头的文件**，否则 `dex/.arsclib.spec` 会被打进 zip，坐标一变就改变 zip hash、触发一次无谓的重新解压。
- `verifyAppDex`（挂在 `preBuild`）钉住「该有 dex 的 app 确实有」，失败信息指向 `ensureAppDex`：这些 dex 是 **gitignore 的构建产物**，缺了在 git diff 里看不出来，只会在设备上表现为 `Packages.*` 解析不到类。

## 验证

`ExternalDexLoaderTest`（5 例）与 `ApkModifierJsTest`（4 例）在真机上共同证明：ARSCLib/apksig **不在** APK 自己的 dex 里（`Class.forName` = false，且直接扫 APK 的 `classes*.dex` 也找不到），但四条操作全部正常：

```
mergeApks      -> universal.apk 16 845 717 bytes
readManifest   -> 2391 chars（framework 资源可达，所以 XML 能解码）
signApk        -> signed.apk 44 214 976 bytes（keystore opened as PKCS12）
后一个 Context 解析 => [JavaClass com.reandroid.apk.ApkModule]
静态调用        => THREW FileNotFoundException: No such file: ... （真的把类用起来了）
```

Android 自身的 `_V_DynamicLoadDetectManager` 也会为这两个 dex 打 `reportDexLoaded`，是旁证。
