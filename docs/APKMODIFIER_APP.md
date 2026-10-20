# apkmodifier 应用（`rhinoapp-src/apkmodifier/`）

自修改 / 重打包当前 app 的 APK。三个操作：**合并 split**、**读写 AndroidManifest.xml**、**V1+V2+V3 重新签名**。

从 `feature/javaparser-bytebuddy` 分支移植。**移植的核心不是搬代码，而是换掉整条机制** —— 见下。

## 旧分支怎么做的，以及为什么这里全都不需要

旧分支的应用是**四个 Java 类**（`ApkMerger` / `ManifestEditor` / `ApkReSigner` / `ApkModifierActivity`）+ 一个 Java 页面桥（`page.java`），靠：

- `hummerapp.json` 的 **`java.libraries`** 让 launcher 在**设备上编译**这些 Java 源码；
- **`externalDex: ["lib/arsclib.dex"]`** 提供 ARSCLib（构建时用 `compileOnly` + 自写 `generateDependencyDex` 任务产出 dex）；
- 每个操作**起第二个 Activity**（`am_op=merge|editManifest|...`），结果经 `onActivityResult` 回传 —— 于是 `ScriptedActivity` 要有 `EXTRA_SCRIPT_DIR`、`EXTRA_SCRIPT_DEPS` 这一整套多脚本加载机制。

**本分支一条都不需要**，因为 Rhino 能直接 `Packages.com.reandroid.*`：

- ARSCLib / apksig 变成**普通 Gradle `implementation` 依赖**（见 `app/build.gradle` 的注释），没有设备端 dex 生成、没有 `externalDex`、没有 `DexClassLoader` 反射。
- Java 能内联调用 → 操作就是**一个函数调用**，跑在 worker 线程上。没有第二个 Activity、没有 `am_op` extra、没有结果回传管线可写错。
- 整个应用 = **一个** `index.js`（UI + 三个操作）。

顺带删掉了旧app自带的两样东西：

- **`lib/frameworks/android-31.apk`（188 KB）**：ARSCLib **自己就打包了**框架 APK（`frameworks/android/android-31.apk`，与旧文件同尺寸），`setLoadDefaultFramework(true)` + `initializeAndroidFramework(31)` 直接用它。
- `assets/apksigner.dex`：apksig 现在是依赖。

## 三条踩坑记录（都是真机实测）

- **`View`/`Text`/`Button` 在 rhino 应用里不存在**。那是 Hummer 页面（`hummerapp-src/`）的声明式组件；rhino 应用要用 `Packages.android.widget.*` **建原生控件**。写错不会在加载时报错，而是运行时 `ReferenceError: "View" 未定义`。范式见 `rhinoapp-src/nativefm/index.js`。
- **视图只能在主线程改**。在 worker 线程里 `setText` 抛 `CalledFromWrongThreadException: Expected: main Calling: Thread-2`。所以 `run()` 的 body 只做重活并**返回**结果，写视图放到主线程的完成回调里（`run(a, op, body, onSuccessUi)`）。
- **错误处理不能假设 Java `Throwable`**。脚本里 catch 到的是 Rhino `EcmaError`，它**没有** `getCause()` —— 在错误处理里调它会抛 `找不到函数 getCause`，把真正的失败盖掉并让 worker 线程崩掉。`describe()` 因此先 `unwrap()`、再判 `instanceof java.lang.Throwable`。

## 验证

`ApkModifierJsTest`（4 例）**直接调脚本函数**，因为真正会坏的是库/ART/Rhino 的边界，而不是 UI 接线：

```
mergeApks       -> universal.apk 16 969 839 bytes（630 条目，含 manifest/resources.arsc/4 个 dex）
readManifest    -> 2391 chars（android:* 属性已解析成名字 → 框架表真的加载了）
writeManifest   -> 2391 -> 2398 chars，改的 versionName 回读仍在
signApk         -> signed.apk 44 216 146 bytes（keystore opened as PKCS12）
```

**两处「断言写错」的教训，值得记下来：**

- 一开始断言 merge 产物「不小于 base.apk」，结果 17 MB < 44 MB 而失败。但产物其实是**有效的**：ARSCLib 重新压缩后小很多。改成断言**结构**（manifest / resources.arsc / classes.dex 都在、条目数 > 100），因为「该有的条目都在」才是真正要保证的性质，体积不是。
- 一开始给脚本传了个自定义 `TestHost` 包装类，脚本报 `找不到函数 getApplicationInfo`。**这不是应用 bug** —— 同一操作在 UI 上跑得通。原因是 Rhino 的 `javaToJS` 只暴露能反射到的成员，而私有 Kotlin 包装类不行。直接传 `android.content.Context`（它本身就有脚本用到的四个方法）即可。

两者的共同点：**测试挂了先怀疑测试**，而「UI 能跑、测试不能跑」正是区分应用 bug 与测试 bug 的关键信号。
