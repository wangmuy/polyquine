# 脚本化 Android 组件 / Scripted Android components

四类 Android 组件（Activity / Service / Receiver / Provider）由 Kotlin proxy 承载，行为写在 Rhino
JS 里。本文说明**哪个脚本被选中**、**能覆写哪些回调**、以及**跨进程调用做到什么程度**。

Four Android components are hosted by Kotlin proxies whose behavior lives in Rhino JS. This covers
which script gets picked, which callbacks can be overridden, and how far cross-process calls go.

## 选择脚本：三个来源 / Which script runs

`ComponentScript.resolve()` 按固定顺序查找：

```
1. Intent extra   extra_script = "history"
2. Intent action  io.github.wangmuy.polyquine.SCRIPT/history
3. Manifest meta-data   io.github.wangmuy.polyquine.SCRIPT = "history"
```

| 来源 | 动态? | 谁用 |
|---|---|---|
| extra | ✅ 每次调用可不同 | Activity、Service、Receiver |
| action | ✅ 每次调用可不同 | Receiver（唯一现实途径）、带 intent-filter 的 Service |
| meta-data | ❌ 编译期写死 | **Provider 唯一途径**、Activity 的默认值 |

**为什么 action 那个前缀不能省**：无前缀的 action 会和系统 action、调用方自己的 action 撞名。只有
以 `io.github.wangmuy.polyquine.SCRIPT/` 开头的 action 才被识别，斜杠后面就是脚本名：

```java
// 从另一个 app 触发本 app 的 history 脚本
Intent i = new Intent("io.github.wangmuy.polyquine.SCRIPT/history");
i.setPackage("io.github.wangmuy.polyquine");
sendBroadcast(i);
```

**优先级的意义**：显式 extra 压过 action（调用方说得更具体），两者都压过 manifest（静态默认值不能
盖掉动态请求）。顺序错了不会有任何报错——组件照常加载**某个**脚本并运行，所以这条顺序有测试钉住。

### 为什么 Provider 天生不能动态

`ContentProvider.onCreate()` 是系统创建的**第一个**回调，此时没有任何 Intent 可读。所以 provider 的
脚本名只能来自 manifest meta-data，**一个 provider 一个 authority 一条声明**。

能动的部分是 `uri`：每次方法调用都带 URI，脚本据此往下分发。所以一个 provider 脚本可以服务多种
行为——这是「不增加 authority 也能暴露多个 provider」的办法。

## 回调覆盖 / Callbacks

每个回调第一个参数是组件自身；未实现的回调按平台默认值走。

### Activity（Kotlin `ScriptedActivity`，21 个 override）

```
onCreate(activity, savedInstanceState)      onSaveInstanceState(activity, outState)
onStart / onRestart / onResume              onRestoreInstanceState(activity, savedInstanceState)
onPause / onStop / onDestroy                onPostCreate(activity, savedInstanceState)
onBackPressed(activity) -> true 表示已处理    onNewIntent(activity, intent)
onActivityResult(activity, req, res, data)  onConfigurationChanged(activity, newConfig)
onRequestPermissionsResult(activity, code, permissions, results)
onWindowFocusChanged(activity, hasFocus)    onAttachedToWindow / onDetachedFromWindow
onLowMemory / onTrimMemory(activity, level) onUserLeaveHint
```

三个**曾经缺失、后果明显**的：

- **`onNewIntent`** —— `singleTop`/`singleTask` 下复用实例时，这是**唯一**带新 Intent 的回调。缺了它，
  第二次启动静默丢失（不报错，界面还是第一次的内容）。
- **`onRequestPermissionsResult`** —— 缺了它，脚本发起的权限请求永远拿不到结果，只能重复请求，
  而系统会把「已回答」的请求直接抑制掉。
- **`onSaveInstanceState` / `onRestoreInstanceState`** —— 进程被回收后无法恢复。

### Service（`ScriptedService`，10 个 override）

```
onCreate(service)
onStartCommand(service, intent, flags, startId) -> START_STICKY 等
onBind(service, intent) -> IBinder 或 null
onUnbind(service, intent) -> true 表示要 onRebind
onRebind / onTaskRemoved / onDestroy
onLowMemory / onTrimMemory(service, level) / onConfigurationChanged(service, newConfig)
```

- **`onStartCommand` 会切换脚本**：如果新的 Intent 指向另一个脚本，代理会关掉旧 scope、加载新的。
  所以一个 `<service>` 可以先后服务多个脚本。名字没变则不重载（中途拆 scope 会丢脚本期望保留的状态）。
- **`onUnbind` 的返回值必须透传**：返回 `false` 会**永久禁用**该客户端的 `onRebind`，吞掉它等于让
  脚本永远学不到重连。

### Receiver（`ScriptedReceiver`）

```
onReceive(receiver, context, intent)
```

生命周期极短：创建 executor → 加载脚本 → 调用 → 销毁，全在一次回调内。需要活过广播的脚本必须
启动 service，不能把状态留在全局变量里。

### Provider（`ScriptedProvider`，14 个 override）

```
onCreate(provider) -> true                  query / insert / update / delete / getType
bulkInsert(provider, uri, valuesArray)      applyBatch(provider, operations)
openFile(provider, uri, mode) -> ParcelFileDescriptor
openAssetFile / openTypedAssetFile          call(provider, method, arg, extras) -> Bundle
getStreamTypes(provider, uri, filter)       refresh(provider, uri, extras, signal)
```

**`openFile` 是最关键的一个**：`ContentResolver.openInputStream()` 走的正是它。没有它，别的 app 能
查到本 provider 的元数据，**但一个字节都读不到**。

## 跨进程 / Cross-process

### 已经能做的

| 方向 | 手段 | 状态 |
|---|---|---|
| 主动调别人 | `Packages.android.content.Intent` + `startActivity` / `startActivityForResult` | ✅ 生产在用（22 处） |
| 读别人数据 | `getContentResolver().query(...)` | ✅ 生产在用 |
| SAF 文件选择 | `startActivityForResult` + `onActivityResult` | ✅ 生产在用（apkmodifier、filetransfer） |
| 被别人调用 | `ContentProvider.call()` / `openFile()` | ✅ 已实现（本变更新增 `openFile`） |
| 被别人调用 | `Service.onBind` 返回 Binder | ✅ **已验证可行**，见下 |

### 用 JS 手写 IBinder：没有 AIDL 也能做

不需要预定义 `.aidl`。脚本可以继承 `android.os.Binder` 并在 JS 里实现 `onTransact`：

```javascript
var binder = new JavaAdapter(Packages.android.os.Binder, {
    onTransact: function (code, data, reply, flags) {
        // 手工解包：data.readString() / reply.writeString(...)
        reply.writeString("pong:" + code);
        return true;
    }
});
```

**真机已验证**（`ScriptedBinderTest`，4 例）：

- `JavaAdapter(Binder)` 产出的对象**确实是** `IBinder`
- `binder.transact(...)` 会调到 JS 里的 `onTransact`
- JS 往 `reply` Parcel 写入的内容，Kotlin 侧能读回（`"from-js:42"`）
- 不实现 `onTransact` 的裸 `Binder` 子类也可用（有些 API 只想要个不透明句柄）

**代价**：`onTransact` 的 `Parcel` 编解码要手写。这不难但是繁琐，而且没有 AIDL 那样的编译期校验 ——
写错包装顺序只会在跨进程时表现为「读到垃圾」，不是编译错误。

### 一个必须知道的坑：`JavaAdapter` 返回**双重包装**

```
raw      = NativeJavaObject
unwrap() = NativeJavaObject      ← 第一次拆不掉
unwrap() = adapter1              ← 这才是真正的 IBinder 子类
```

所以组件 proxy 里 `callReturns(...) as? IBinder` **永远是 null**，而且没有任何报错。修法是
`callReturnsUnwrapped()`（内部拆到底）。`ScriptExplorer` 已对所有返回框架对象的方法都改用后者：
`onBind`、`query`、`openFile`、`openAssetFile`、`openTypedAssetFile`、`getType`、`getStreamTypes`、
`call`、`applyBatch`、`insert`。

返回基本类型的方法不受影响（拆包对基本类型是 no-op）。

## 缺什么 / What is still missing

- **四个组件都是 `exported=true`**。这是刻意的：脚本化组件存在的理由就是能被别处调用，只能被自己进程
  调用的组件没有意义。代价是 `assets/dsh/` 下的脚本对**任何 app** 可达（一个广播就能触发
  `DshWebViewActivity.js`，而它会启动 proot）。目前**没有任何调用方鉴权**：没有自定义权限、
  没有 `checkCallingPermission`。要收紧时，最小改动是给组件加 `android:permission`（signature 级），
  更细的做法是在 `ComponentScript` 里加脚本白名单。
- **没有按 app 隔离权限**：所有脚本共享本 app 的权限，没有 per-script 沙箱。
- **`Parcel` 编解码手写**：见上，可行但容易错，且只有真机才能验证。
- **Provider 的 authority 是固定的** `${applicationId}.scripted`，不能动态新增。


## The Rhino runtime / Rhino 运行时

Everything below was found by running on device. The theme: this Rhino build on Android differs from the JVM one in a few places where it fails **silently** rather than throwing.

下面全是真机上跑出来的。共同点是：这个 Rhino 构建在 Android 上有几处与 JVM 版不同，而失败方式是**静默的**，不是抛异常。

- 大模型产生的「类 Java」代码用 **Rhino**（`org.mozilla:rhino`）解释执行；Android 上必须 `setInterpretedMode(true)`（不生成 JVM 字节码，ART 无法加载）。Rhino 要求 **minSdk 26**（`compareAndExchange`/invoke-polymorphic，见 #1785，desugar 无法处理）。
- **JavaAdapter / `new Interface({...})` / 继承 Java 类 在 Android 上可用**（已真机验证）：这些形态本来靠 `JavaAdapter.createAdapterCode` 生成 **JVM** 字节码再用 `ClassLoader.defineClass` 加载，ART 加载不了。`DexGeneratedClassLoader` 通过公开 API `Context.setSecurityController` 装上自定义 `SecurityController`，拦截 `JavaAdapter.loadAdapterClass` 拿到的字节码，用 **dalvik-dx** 转成 dex，再反射重建 `BaseDexClassLoader.pathList` 加载 —— **不需要改 Rhino 源码**。
  - 每个 Rhino Context 一个独立 loader。**不能跨 Context 共用一个 loader**：Rhino 的 adapter 类名来自 per-scope 计数器（`adapter1`、`adapter2`…），不同 Context 会重名，同一个 `DexPathList` 上重名会让 ART 解析到先出现的那个 dex，静默返回错误的类（要子类却拿到接口适配器）。
  - **dex 缓存：文件共享、搜索路径 per-instance**。这个区分很关键，而且踩过坑：
    - dex 文件放**共享**的 `codeCache/rhino-dex/`，文件名是**内容寻址**的 `<类名>-<sha256(jvm字节).dex>`。
    - per-instance 的只有 **loader 的搜索路径**（`dexPaths`），不是文件位置。
    - **历史 bug**：目录曾经是 `rhino-dex/<instanceId>/`，于是每个 Context 都拿到全新目录，磁盘缓存**永不命中**——同一个 adapter 被反复 dx 转换。JVM 侧用 3 个 context 实测：旧布局 **3 次转换 / 3 个文件**，改成共享后 **1 次转换 / 1 个文件**。
    - 共享目录**不会**破坏名字唯一性：`adapter1` 在不同 Context 里字节不同 → 哈希不同 → **不同文件**（`adapter1-c5f03b29….dex` vs `adapter1-176b30b9….dex`），各自从自己的搜索路径加载。
    - **为什么跨 Context 能命中**：adapter 类名写进字节码，`generatedClassSerial` 是实例字段、`ClassCache.get(scope)` 是 per-scope，故两个独立 Context 都叫 `adapter1` 且字节相同，内容寻址因而命中。
    - 写入走**临时文件 + rename**（`convertToDex` 要几毫秒，并发读者不能看到半截文件）。临时名是 `<输出名>.<instanceId>.<threadId>.tmp`——**两个都要**：per-instance 的 `lock` 只串行化同一个 loader 内的写入，不同 loader 之间不互斥，而两个 loader 可以跑在同一个线程上（每个 `ScriptedActivity` 回调都在主线程上新进一个 Rhino context）。只用 threadId 会撞同一临时路径。8 线程并发实测：0 错误、最终只剩 1 个 dex、0 个残留 `.tmp`。
    - `DexGeneratedClassLoader.pruneCache()`（14 天，`App.onCreate` 调用）清掉旧版本 adapter 的字节码——共享 + 内容寻址意味着它们否则会永久堆积。
    - `rhino-odex/<instanceId>/` **故意保持 per-instance**：ART 的 oat 写在产生它的 loader 旁边，两个 loader 抢同一目录没收益。
    - **测缓存必须先清缓存**：`DexCacheProbeTest` 每个测量用例都先 `clearDexCache()`，并断言**增量**而不是绝对值。`codeCache` 跨测试、跨进程存活，不清的话「afterFirst 里已经有这个 adapter」会让回归断言**在缓存真的坏掉时照样通过**——这是最危险的一类失效测试。
    - **已真机验证**（vivo V2329A / API 36）：`DexCacheProbeTest` 4/4 通过，打印 `dex reuse: afterFirst=1 afterMore=1`（修复前会是 4），并发用例 `failures=0`、`temps=0`。实际布局是 `code_cache/rhino-dex/adapter1-….dex`（**无子目录**）；`rhino-odex/` 下仍有 per-instance 子目录。
  - `defineClass` 必须由 **`DexClassLoader` 实例**作为 `DexPathList` 构造的第一个参数，不能是外层 holder 对象。
  - dx 的 `minSdkVersion` 要设成 `max(24, SDK_INT)`：默认 13 会拒绝「调用默认接口方法」的字节码。
  - **装配点**：`ScriptExecutor` 的三处入口用 `enterContext` 而非裸 `RhinoContext.enter()`（有 `JavaAdapterProductionPathTest` 兜底）。**但光这样不够**——见下面那条（adapter 被 Java 调用时走 Rhino 自己的 `ContextFactory`）。
  - 脚本里回调 Java 时，参数传进来的 Java `String` 是包装对象，`o === 'rhino'` 为 false，要写 `String(o) === 'rhino'`。
  - 真机回归 15 例（`JavaAdapterDexTest` 12 + `JavaAdapterProductionPathTest` 3）。测试辅助类放 `androidTest`，**别为测试往 `src/main` 加 API**。
- **Rhino scope 不是线程安全的，失败方式是「静默丢写」**（本项目最危险的 bug）：实测两线程往同一 script 数组 append，**40000 次只落 33826 次且不抛异常**；生产形态（后台日志流 + 主线程回调）丢 1/2200。不是理论风险——`ProotRuntime` 从**它自己创建的线程**回调 `onLine`/`onExit`，而主线程同时跑脚本回调。修法：`ScriptExecutor` 所有入口（`callReturns`/`callFunction`）用一把 **scope 锁**串行化，**读函数与调用必须同锁**（属性查找本身也是一次 scope 读）。我先前「跨 context 调用不可靠」的结论**是错的**——同线程跨 context 完全正常，坏的只有**并发**。`ScriptExecutorConcurrencyTest`（12000/12000 精确）+ `RhinoScopeConcurrencyTest`/`RhinoScopeProductionShapeTest`（**故意**用裸 scope 记录 hazard）是那把 `synchronized` 不能删的证据。
- **`DexGeneratedClassLoader.install()` 每次回调都新建 loader，别让它做文件系统操作**：`install()` 在**每次 Rhino context entry** 时运行，new 一个 `Controller`、再 new 一个 loader；loader 构造函数里原本两次 `mkdirs()`，于是**每个脚本回调都做文件系统操作**（线程转储抓到 `ScriptExecutor.callReturns - waiting to lock ... at java.io.File.mkdirs / at DexGeneratedClassLoader.<init>`）。症状是整套测试跑 **43 分钟**并卡死。修法：目录改成**首次使用时才创建**（`dexDir` getter、`odexDir` lazy），**每次仍新建 loader**（隔离必需：同一线程的 Context 会先后承载多个 scope，都叫 `adapter1` 但字节不同，共用 loader 会解析到先出现的 dex）。修完 44 例 **4.4 秒**。
- **`src/main` 里不允许有 app 专属知识**。判断标准：如果一段 Kotlin 提到了某个具体 app 名、脚本名、URL，它就该搬进那个 app 的 JS。现状：
  - 启动器快捷方式只传**通用**的 `EXTRA_ACTION`/`ACTION_START`，然后调页面的 `onLaunchAction` 钩子（`RhinoHummerPageComponent.invokePageFunction`）；**由 `home/page.js` 决定「启动」是什么意思**，Activity 不知道 DSH 的存在。改快捷方式行为只改 JS。
  - `ScriptExecutor.load(scriptName, assetDir)` 的 `assetDir` 默认值 `"dsh"` 只是**assets fallback** 目录（仅当 app 未解压时用）。真正带 `lib/` 与 `dependencies` 的是 `loadAppScript`。
- **`HummerIntentCreator` 不能删**（31 行）：把 Hummer 内置 Navigator 从 SDK 硬编码的 `com.didi.hummer.HummerActivity` 改指向 `HummerPageActivity`，是 SDK 接口实现，无脚本替代方案。
- 四大组件 proxy：Java 类承载组件，脚本实现回调。脚本源在 **`hummerapp-src/dsh/<Name>.js`**（构建生成到 `assets/dsh/<Name>.js`）；脚本名通过 `extra_script` intent extra（Activity/Receiver）或 manifest `meta-data` 键 `io.github.wangmuy.polyquine.SCRIPT`（Service/Provider）指定。proxy 类：
  - `ScriptedActivity`：onCreate/onStart/onResume/onPause/onStop/onDestroy/onBackPressed → JS
  - `ScriptedService`：onCreate/onStartCommand/onBind/onDestroy → JS
  - `ScriptedReceiver`：onReceive → JS（短生命周期，每次 load+close）
  - `ScriptedProvider`：query/insert/update/delete/getType → JS
  - 四者共用 `ScriptExecutor`（load + 注入通用 bridge + call/close）。
- host objects（Kotlin，注入脚本 scope）—— **只剩通用能力，无任何业务/沙箱知识**：
  - `SingletonRegistry`（通用进程级单例注册表；沙箱进程句柄也存这里）
  - `RhinoEngine`（interpreted Context + scope + 注入）
  - `AndroidBridge`（读 asset / 解析 filesDir 下的路径 / 打日志）
  - **全部删除**（已分别移进 `dsh/lib`、`proot/lib`、`filemanager/lib` 的 JS）：`WebViewBridge`、`ProotBridge`、`PRootLoader`、`PRootRuntime`、`TarExtractor`、`FileBridge`。回归 `WebViewHelperJsTest` / `ProotHelperJsTest` / `ProotRuntimeJsTest`。
  - 注意 `hummerapp-src/filemanager/lib/FileBridge.js` 与 `rhinoapp-src/nativefm/lib/FileService.js` **不是重复实现**：前者绑定 Hummer 页面（根固定 `filesDir`），后者给 Rhino 用（根可切换、`Path.startsWith` 做元素级包含）。**文本嗅探启发式必须一致**（512 字节找 NUL）。其余（导出一致性、`onActivityResult` 曾整条缺失）见 **[docs/FILE_MANAGERS.md](docs/FILE_MANAGERS.md)**。
- **Hummer 页面与脚本化组件共用同一条加载链**：`RhinoHummerPageComponent.load()` 调 `ScriptExecutor.loadAppScript`，所以页面也能用到自己 app 的 `lib/` 和 `dependencies` 里的 app。`native_foo` 顶层函数会被自动注册成 `Native.foo`（递归原型链找），**新增桥只改 JS，不用动 Kotlin**。
- **`page.js` 用 `Packages.*` 直调 Android API**：`hummerapp-src/filemanager/lib/FileBridge.js` 就是原来的 Kotlin `FileBridge`，路径穿越校验（canonical path 包含性判断）与 Kotlin 版在 8 个代表性路径上结果完全一致。
- **Rhino 互操作坑：Java 数组/字符串没有 JS 的 `.length`**。`arr.length` 拿到的是个函数，于是 `i < arr.length` **静默地一次都不循环**；`javaString.length + 1` 直接抛「无法将 function length() 转换为 java.lang.Integer」。Java 数组用 `java.lang.reflect.Array.getLength(arr)`，Java 字符串先 `String(x)` 转。这个坑已经让 `deleteRecursively` 什么都不删、`isStaged` 判空失效过。
  - **`.length` 还有第二个变体，更隐蔽**：把 Java 字符串**拼进 JS 源码**时，`"f('" + javaStr + "')"` 会把 `length` 的**函数源码**拼进去 —— 实测拼出 `f('function length() {/* ... */}')`，那是个**语法错误**。而 `evaluateJavascript` 是异步且回调为 null 的，**不会报任何错**。表现是「宿主日志显示字节发出去了，页面却什么都没画，两边都没有错误」。**必须先 `String(x)` 转成 JS 字符串再拼接。**
- **`String(x)` 给的是 JS 字符串原始值，不是 Java String**。所以 `String(someJavaString).getBytes("UTF-8")` **会抛** `TypeError: can't find function getBytes`。要 Java 字符串得用 **`new java.lang.String(x)`**（或显式 `java.lang.String(x)`）。这个坑让 TUI 的**每一个输出块都抛异常**（而 `catch` 把它吞了），症状是「终端完全空白但输入正常」。已用 JVM 探针确认：`String(x).getBytes(...)` 抛，`new java.lang.String(x).getBytes(...)` 正常。
- **不要在 TUI 的输出/输入路径上写空的 `catch {}`**。这个文件里三处静默 `catch`（编码、`evaluateJavascript`、页面自己的 write）把硬失败变成了「白屏、无原因」，排查了很久。现在都改成**只报一次**（带 one-shot 标记，避免刷屏）。
- **终端是 canvas，uiautomator 和截图都读不出文字**。要验证「到底画出来了没有」，用页面暴露的 `window.__tuiDump(tag)` 走一遍 xterm 的 buffer 并把每行打进 logcat（宿主在首个输出块之后自动请求一次）。两个注意点，都踩过：`term.write` 是**异步**的（xterm 在动画帧里解析），立刻 dump 理应为空；**不要在 UI 线程上 `Thread.sleep` 等**，那会挡住排队中的那次 write，让正常的终端看起来是坏的 —— 用 `postDelayed`。另外 `SCREEN` 日志是**多行**的，第一行通常是空的。
- **`ProotHelper.js` 为什么不需要 mainHandler**：旧 `ProotBridge` 必须把每个回调 `post` 到主线程，因为 `PRootRuntime` 从 stream-reader 线程回调 JS，而 JS 函数只能在持有 Rhino Context 的线程上调用（实测：外部线程调用会**死锁**）。新做法**反转方向**：JS 自己 `spawn` 进程、自己在**它创建的**后台线程上跑阻塞读循环，于是不存在 Java→JS 跨线程回调，UI 线程也自然不被阻塞。
  - 代价：`onLine`/`onExit` 现在**在后台线程**触发，UI 操作要自己 `a.runOnUiThread(new JavaAdapter(java.lang.Runnable, {...}))`。
  - JS 陷阱：拼接出的字符串是 Rhino `ConsString`，塞进 `ProcessBuilder` 的 `String[]` 会 `ArrayStoreException`，必须 `String(x)` 转（`ProotHelper.js` 的 `s()`）。
  - 后台线程抛的异常会随线程消失；`ProotRuntime.start` 现在会**入口校验** `onLine`/`onExit` 是函数，否则静默失败会表现成「永久挂起」。
- **`page.js`（Hummer/QuickJS 侧）拿不到 Rhino 的宿主对象**：Rhino 的宿主对象只注入 Rhino scope。所以页面里**用 `Packages.*` 直查文件系统**（例如 `proot/index.js` 判断 Node 是否已装好就是这么做的），不要引用 Rhino 的全局（`ProotRuntime`/`ProotHelper` 等）。要真正跨引擎共享状态得另加 Hummer 桥接。
- **脚本库（`lib/`）**：`ScriptExecutor` 会在求值组件脚本之前，把 `<脚本目录>/lib/*.js`（assets 脚本则是 `assets/dsh/lib/*.js`）按文件名顺序求值进同一个 scope。纯 JS 的业务/工具逻辑放这里，不要新增 Kotlin 桥。**注意同一 app 的组件脚本与页面脚本各用一条链**：`ScriptedActivity` 走 `loadAppScript`，`HummerPageActivity`/`RhinoHummerPageComponent` 也走 `loadAppScript`，两者都能拿到 `lib/` 与 `dependencies`。
- **生成的 fallback 资产（`app/src/main/assets/dsh/` 与 `.../home/`）—— 不要手改，且不在 git 里**：
  - `assets/dsh/` 是**三棵树压平**的结果：`hummerapp-src/dsh/{DshWebViewActivity.js,startDsh.sh}` 放到根、`hummerapp-src/{proot,webkit,dsh}/lib/*.js` 全部**拍平进 `lib/`**（顺序：proot → webkit → dsh，和 `loadAppScript` 的「依赖在前」一致）。**它不只是 dsh 一棵树的拷贝**，改 proot 或 webkit 的 lib 同样会（也必须）重新生成它。
  - 由 `cleanDshAssets`→`syncDshAssets`→`syncDshLibs`（dsh）与 `cleanHomeAssets`→`syncHomeAssets`（home）在 `preBuild` 前完成，**先整目录删除再拷**，所以移动/删除的库不会残留成陈旧资产（残留会让旧全局继续存活）。
  - **已 gitignore**（`.gitignore`），因为它们是产物而非源：以前两边都提交，结果**真的漂移过**——`assets/home/index.js` 停留在 9 月版而源文件 10 月已重写（差 1144 字节），而「哪份生效」取决于构建有没有跑过。取消跟踪前已实测：删掉整个目录再 `:app:assembleDebug`，8 个文件全部字节一致地重新生成。
  - `verifyGeneratedAssets` 钉住这件事：这些目录**不再出现在 git diff 里**，所以源文件被改名/删除不会有任何提示，只会在运行时表现为「某个全局未定义」。该任务缺文件就**直接让构建失败**（已用「临时移走 WebViewHelper.js」验证过会红）。
  - **要改这些行为**：改 `hummerapp-src/` 下的源，不要改这里。
- **Hummer `Switch`**：`new Switch()`，属性 `checked` / `onColor` / `offColor` / `thumbColor`，事件名是 `switch`（`SwitchEvent`，字段 `state`）。
  - **`get checked()` 返回的是 JS 侧缓存**（`this._checked`），**只有 setter 会更新它**。所以用户拨动之后**读回来是旧值**。UI 里必须自己维护状态（`mAndroidEnabled`），或在 `switch` 回调里 **toggle**，不能靠读 `checked`。
- **`enterContext` 不够：adapter 被 Java 调用时走 Rhino 自己的 `ContextFactory`。** 实测同线程两次 `Context.enter()` 是**不同对象**；Chromium 调 `adapter1.onPageFinished` 不经过 `enterContext`，回调里的 `new JavaAdapter` 退回 `DefiningClassLoader`，ART 报 `can't load this type of class file`（**栈里没有 `ScriptExecutor` 帧就是线索**）。修法：`RhinoContextFactory.onContextCreated` 给**每个** Context 装 Controller；`setSecurityController` **拒绝覆盖**，`install` 必须先判空。症状迷惑：**只有反复进出才崩**。回归 `RhinoCallbackContextTest`（3 例），注掉 `installOnEveryContext` 立刻 2 例失败。
- **WebViewClient 的 `shouldOverrideUrlLoading`**（`lib/WebViewHelper.js` 里处理）：它是**具体类**的重载方法（`WebResourceRequest` 与 `String` 两个签名），JavaAdapter 会把同一个 JS 函数绑到**两个**签名上，所以脚本内必须按参数类型分支。实测（API 36，loopback 导航）该回调**根本不会被调用**，因此 helper 只在调用方显式提供时才安装它。
- `DshWebViewActivity.js` 是脚本化组件：stage `startDsh.sh` → 启动 proot（跑 startDsh.sh）→ 检测 stdout 里的 `http://127.0.0.1:3080` → 加载 WebView。**不注入移动端布局适配**（见下条），但**必须注入 ES2024 polyfill**。proot 进程是 `SingletonRegistry` 里的单例，键为 `proot-runtime`，已运行则直接打开不重复启动。
- `openWeb` 按 URL 分流：3080 → `ScriptedActivity`（跑 DshWebViewActivity.js），其余 → `WebViewActivity`。
- **`mobile.css` / `inject.js` 已删，`lib/EarlyPolyfill.js` 必须留着**：前两个只为布局，polyfill 补的是缺失 API。实测华为 NOP-AN00/OCE-AN10（WebView 114 不可升级）缺 5 个，荣耀 157 报 `none`，小米 116 缺 4 个。**逐 API `typeof` 探测，不要版本判断**（厂商 backport、无 `androidx.webkit`、UA 可改写）。必须注在 `onPageStarted`。
- **`verifyWebviewPolyfill`（构建期）**：`webview-apis.cjs` 声明 API→版本，`scan-webview-apis.cjs` 扫 `dsh/`+`lib/`，超线又没补就构建失败。**只覆盖本仓库 JS，不覆盖 npm bundle**。**三档**：`<85` 语法不可解析、补啥都没用；`85..119` polyfill 有效；`≥119` 无需补。**语法不能 polyfill**（Chrome 83 上五 API 全补仍 `SyntaxError`，bundle 里 `??=` x24）。
- **dsh 白屏必须自己报**：`onPageFinished` 只隐进度条时 Chrome 83 上是纯白屏无提示。现在轮询 6 次问 `innerText.length`，全 0 换解释页。判据换过三次、坑全在 **[docs/OPENCODE_OLD_WEBVIEW.md](docs/OPENCODE_OLD_WEBVIEW.md)**（`children.length` 错、立即判断误报、轮询量到自己插入的页、token 重定向致两轮询并发）。
- home 首页**没有 Extract 按钮**：各内部 app 已在自己的运行时里提前解压，首页的 `native_extractDsh` / `prootIsStaged` / `dshExtract` progress slot 均已删除。

### Framework-level pitfalls with the scripted components / 脚本化组件的框架级坑位

These were found while building `screenops` / `virtdisp` but belong to the component framework itself — they apply to any scripted Service or Provider.

这些是在做 `screenops` / `virtdisp` 时撞上的，但属于**组件框架本身** —— 任何脚本化 Service 或 Provider 都适用。

- **`accessibility` 只在 `onServiceConnected` 里注册**，所以**进程活着 ≠ 服务已绑定**。`am force-stop` 会把 `enabled_accessibility_services` 清成 `null` 并解绑；进程被拉起后系统**不会自动重绑**，于是 socket 少了 `accessibility`，CLI 报「needs the accessibility service」——**而设置里看它是“已启用”的**。实测用户**拨一次开关**即可恢复。CLI 提示够用（动作相同），不做状态区分。**排查先查这个**。

- **`ScriptedService.onCreate` 拿不到 Intent，所以绝不能因为「没有脚本名」就 `stopSelf()`**：`--es extra_script` 启动的服务在 `onCreate` 时 Intent 还没来，旧代码 `stopSelf()` 让 Service **8ms 就销毁**，而日志里每一步都显示成功（`foreground ok`），副作用（虚拟屏、launched app）全成孤儿。现在只加载 manifest 能命名的脚本，查不到就等 `onStartCommand` 的 `switchScriptIfRequested`。

- **`Service.runOnUiThread` 在 Rhino 里不可达**（`TypeError: 找不到函数 runOnUiThread`），而 `addView`/`setImageBitmap` 都要主线程 —— 用 `new android.os.Handler(android.os.Looper.getMainLooper()).post(...)`。另：后台线程直接 `addView` 抛 `Can't create handler inside thread ... that has not called Looper.prepare()`，所以「等 bind」放后台、「加窗口」回主线程。

- **Rhino 这个构建禁用了正则字面量**：`/x/` 会在**加载期**抛 `EvaluatorException: 正则表达式不可用。`，整个 handler 加载失败 → 所有 op 不可用，日志只有一句 `handler failed to load`。用字符扫描代替。

- **`ScriptedService` 的 `executor` 必须在 `onCreate` 里初始化**：写成字段初始化会用 `applicationContext`，而那时它还是 null → **第一次启动 Service 必崩 NPE**。同理 `bridgeServer` 不能只存在 Rhino scope 里——每次 `onCreate` 都新建 scope，第二次启动时变量是 null 而 socket 仍被占，报 `Address already in use`；要存 `SingletonRegistry`（Kotlin object）。

- **`ScriptedProvider` 的 app 由每次请求决定，不在 `onCreate`**：provider 无 Intent，而 `ComponentScript.fromManifest` 读的是 **application 级** meta-data，所以「配固定脚本」既绕又脆。现在按 URI 首段取 app，**`call()` 没有 uri 故走 `extras["app"]`**——这是它此前只能服务单一脚本的根因。加载一律走 `loadAppScript`，否则丢 `lib/`/`dependencies`。

- **主线程里 sleep 等 bind 会 ANR**：`onServiceConnected` 的回调投递在主线程，而页面 `onCreate` 也在主线程 —— 在那里 `Thread.sleep` 既不让出 looper 又挡住回调，6 秒后系统 `signal 9` 杀进程（现象是黑屏后闪退，`am start` 同一 Activity 却正常）。`Virtdisp.call()` 现在用 `onMainThread()` 判定，**非主线程才等**；主线程返回 `retry:true`，由页面 `Handler.postDelayed` 异步重试。实测 3.8 秒就绪、0 ANR。**Rhino 的 `Thread.sleep` 不会让出 Android looper**。

- **Rhino 里 `optString()` 返回 Java String，`op === "list"` 恒为 false**：整个 bridge 会静默落到 `unknown op`，看起来像协议不匹配。`virtdisp` 和 `clipboard` 的 bridge 都栽过一次。用 `s(req.optString("op"))`。**另：bridge 曾用 if-chain 白名单只接 5 个 op，其余全落 `unknown op`——已改成整包转发给 `call()`，op 清单的唯一事实源是 `host.expose`。**

- **`handler.js` 里的等待与反射都走统一原语**：`waitFor(poll, timeoutMs, opts)` 切片休眠、可被 interrupt 打断、返回 `{ok,waitedMs,saw}`；`invokeIf`/`invokeStatic`/`findMethod` 按名+元数找成员并**报出是哪个成员失败**（30 处内联 `getMethod` 已改）。裸 `Thread.sleep` 只剩 `waitFor` 内部一处。

## 相关

- `ComponentScript.kt` —— 脚本选择逻辑
- `ScriptExecutor.callReturnsUnwrapped` —— 为什么需要拆包
- `app/src/androidTest/.../ComponentScriptTest.kt` —— 优先级与 action 解析（15 例）
- `app/src/androidTest/.../ScriptedBinderTest.kt` —— JS 手写 IBinder（4 例）
- [APP_DEPENDENCIES.md](APP_DEPENDENCIES.md) —— 应用到应用的依赖
