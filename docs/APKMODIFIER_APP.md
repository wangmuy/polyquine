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

## keystore：新建与导入

签名面板除了手填 `ksPath`，还有两个按钮：**新建 keystore** 和 **从文件选择 keystore（SAF）**。两者完成后都会把 `ksPath` / `ksPass` / `alias` / `keyPass` 自动填好，所以不用再手抄一遍。

### 为什么不用 `keytool`

Android 上没有 `keytool`，BouncyCastle 也不在这个 app 的 classpath 上。但 **`sun.security.x509` 是存在的**（平台自带的 BouncyCastle 集成提供），所以证书是用它组装的——全程**反射**，因为这些是隐藏 API，直接引用编译不过。

用 PKCS12 存，`apksig` 能直接读。

### 三个反射坑，每个都卡了一轮

**① `algorithmID` 要 `CertificateAlgorithmId` 包装类型**，不是裸 `AlgorithmId`：

```
CertificateException: AlgorithmId class type invalid
```

**② 所有 `Class` 参数必须 `Class.forName(...)`**，不能写 `java.lang.String.class`：

```
InternalError: Java 类 "java.lang.String" 没有名为 "class" 的公共实例字段或方法
```

Rhino 的 JavaClass 只暴露静态成员，没有 `.class`。同一函数里还有：

- `new Integer(2)` 而不是 `2` —— Rhino 数字是 double，反射按**精确类型**匹配：
  ```
  IllegalArgumentException: argument 1 has type int, got java.lang.Double
  ```
- `java.lang.System.currentTimeMillis()`，裸 `System` 报 `ReferenceError`

**③ subject 用 `StringBuilder` 拼，不要用 JS 的 `+`**

这条最隐蔽，代价也最大。失败信息是：

```
IOException: Incorrect AVA format
```

看起来是 DN 格式写错了，但把同一个字符串打进日志完全正常（`CN=Android Release, O=DSH`）。**真正的原因是类型**：JS 的 `+` 得到 Rhino `ConsString`，而 `X500Name(String)` 会**重新解析**它，转换过程中就坏了。`new java.lang.String(jsString)` 也救不回来；只有 `StringBuilder.toString()` 保证是真正的 `java.lang.String`。

同理，`EditText.getText()` 返回 `Editable`，要用 `t.toString()` 而不是 `String(t)`。

### 「可用」的判据是能签出 APK

生成完会**重新打开 keystore、读回私钥**才报成功——一个不能签名的 keystore 比没有更糟，因为失败会拖到签名那一步，报的还是 APK 相关的错。

实测（真机）：

```
keystore: subject=[CN=Android Release, O=DSH] class=java.lang.String
keystore: self-signed certificate for CN=Android Release, O=DSH
keystore: wrote .../assets/my-release.keystore (2439 bytes), alias=mykey
sign: wrote .../apkmodifier/signed.apk (75332540 bytes)
```

### SAF 导入：必须钉住 AOSP 的选择器

这台设备上 `ACTION_OPEN_DOCUMENT` 能解析到**两个** Activity：

- `com.android.documentsui.picker.PickActivity`（AOSP）
- `com.android.filemanager.selector.view.SelectorHomeActivity`（vivo，是默认）

vivo 那个**不是文档选择器**：点行和点「打开」都会去**打开**文件（弹 `intentresolver` 让选应用），永远不返回 URI，所以回调收不到任何东西。

修法是 `intent.setComponent(...)` 明确指定 AOSP 那个，且**不要**先 `resolveActivity` 判断——那返回的是默认（vivo）的，判断完再清空组件就白做了。组件不存在时 `startActivityForResult` 抛异常，catch 里回退到隐式 intent。

拿到 URI 后还要**把字节拷进 app 私有目录**：`loadKeyStore` 用的是 `KeyStore.load(FileInputStream)`，content URI 不是 File，而且临时授权活不过重启。

实测：

```
keystore: imported 4339 bytes -> .../files/apkmodifier/imported.keystore
```

### 踩坑记录：改完没生效，是因为解压缓存

调试这一轮时改了 `apkmodifier/index.js` 却发现设备上还是旧代码。原因不是构建，而是 **`HummerAppLoader` 的 `.staged` 还是旧 hash**——我用的启动方式（`monkey -p ... LAUNCHER`）没让 `App.onCreate` 跑到 `ensureExtracted`。改用 `am start -n <pkg>/.HummerPageActivity` 后日志立刻出现：

```
app 'apkmodifier' marker 'c697e798e8d628cf' != source hash '201aa740519d89f7', will re-extract
```

判断「设备上跑的是不是新代码」可靠的做法是比对**字节数**（源 42868 vs 设备 41555），而不是 `grep`（旧文件里恰好也可能有某个词）。