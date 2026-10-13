# AGENTS.md

在设备本地运行 DeepSeek Harness 的 Android 启动器，UI 层用滴滴 Hummer 框架（JS 页面），沙箱层用 proot + Debian。背景与运行原理见 `README.md`（面向用户）与 `DSH_ASSETS.md`（沙箱资产构建）。本文件只记录 agent 容易踩坑或猜错的点。

## 构建 / 运行

- 需要 JDK 17，Android SDK 路径写在未纳入 git 的 `local.properties`（`sdk.dir`）。
- 构建：`gradlew.bat :app:assembleDebug`（本机是 Windows/MSYS bash，用 `.bat`）。产物 `app/build/outputs/apk/debug/app-debug.apk`。
- 安装：`adb install app/build/outputs/apk/debug/app-debug.apk`。
- 无 lint/CI 配置，不要臆造测试命令。验证靠构建 + 真机（arm64）运行 + logcat；另外有真机回归 `gradlew.bat :app:connectedDebugAndroidTest`（当前覆盖 Rhino JavaAdapter 支持，跑在真实 ART 上，JVM 单测覆盖不了）。

## 关键约束（不要动，除非明确要求）

- **`targetSdk 28` 必须保持 ≤28**（`app/build.gradle`）。API 29+ 起 app 私有目录 `noexec`，`ProcessBuilder` 无法 `forkAndExec` 释放到 `files/` 的 proot 二进制（EACCES）。这是刻意为之，不是遗漏。
- `compileSdk 31`，Java/Kotlin 目标 11（为引入 Rhino 从 1.8 提到 11）。
- `android.enableJetifier=true`（`gradle.properties`）：Hummer 传递依赖 `bannerview` 仍引用旧 support 库，靠 jetifier 重写为 AndroidX。删掉会编译失败。
- `settings.gradle` 里加了**阿里云 JCenter 镜像**：Hummer 0.4.7 部分传递依赖（refresh-layout-kernel、bannerview、relinker）只发布在已关停的 JCenter。不要移除该 repo。
- 仅 arm64 设备可运行沙箱（proot 是静态 arm64）。

## 目录/资产的“提交 vs 生成”边界（`.gitignore`）

以下是**构建产物，不提交**，改代码时不要手动编辑或误以为丢失：
- `app/src/main/assets/hummerapps/*.zip` —— 由 `app/build.gradle` 在构建时从 `hummerapp-src/<name>/` 打包生成，并把每个 zip 的 SHA-256 前 16 hex 写入 `BuildConfig.HUMMER_APPS_HASHES`。**要改 Hummer 应用请改 `hummerapp-src/`，不要改 zip。**
- `app/src/main/assets/proot/proot` 与 `.../rootfstargz` —— 大二进制，由 `proot_build/rebuild-proot.sh` 生成（详见 `DSH_ASSETS.md`）。缺失时 app 仍能构建运行，只是 `Native.startDsh()` 报 "sandbox is not staged"。
- `proot_build/` 下除 `rebuild-proot.sh`、`proot.patch` 外均为可重生成的中间产物。

## Hummer 应用系统（`hummerapp-src/` + Kotlin 桥接）

- 每个应用是一个目录（`home/`、`filemanager/`），入口固定为 `index.js`。构建打包成 zip，首次运行由 `HummerAppLoader` 解压到 `files/hummerapps/<name>/`（按 hash 幂等，改动才重新解压）。
- Hummer 页面统一由单个 `HummerPageActivity` 渲染，靠 `NavPage.url` 区分：绝对路径 → `renderWithFile`，assets 相对路径（仅 home 的 fallback）→ `renderWithAssets`。没有 mode 标志位。
- **Native 桥接按 app root 注册**：见 `HummerPageActivity.appBridges`（map：app 名 → 注册函数）。通用桥接 `registerGenericBridges` 对所有页面生效。新增应用要用到专属 Native 能力时，在此 map 加一项。
- `home` 应用是启动器本身，`listApps` 会把它排除，不作为可加载子应用列出。
- 长任务（DSH 解压/启动）通过全局回调驱动 JS loading 面板：`onProgressStart` / `onProgressLog` / `onProgressDone(slotName, isSuccess, message)`。Kotlin 侧用 `notifyProgress*` 调 JS 全局函数。
- Hummer 坑：修改样式必须**整体重新赋值 `style` 对象**才会触发 Native `setStyle`；直接改 `style.display` 无效（见 `home/index.js` 的 `overlayStyle`）。
- Hummer 内置 `Navigator` 被 `HummerIntentCreator` 重定向到 `HummerPageActivity`，而非 SDK 自带的 `HummerActivity`（在 `App.kt` 里通过 `DefaultNavigatorAdapter` 装配）。
- home 应用从 `files/` 加载失败时会 fallback 到 `assets/home/index.js`（只回退一次）；`assets/home/index.js` 是已知可用副本，改 home 时两处逻辑要一致。

- **dsh agent 可修改或新增任意 Hummer 应用**：改 `hummerapp-src/<name>/` 下的 JS（新增应用就在 `hummerapp-src/` 下建目录 + `index.js`），重新构建后自动打包并按 hash 重新解压生效。`home`（首页）也是可改的应用，用到专属桥接见 `appBridges["home"]`。
- **改坏后的恢复**：若 home 应用改坏导致首页无法进入，可长按桌面图标 → Start DSH（App Shortcut）直接启动 DeepSeek Harness，绕过首页；再用 dsh agent 修复 `hummerapp-src/home/index.js` 后重新构建。

## 沙箱运行时（Rhino 脚本化 + proot）

- 分层落地三层目录：
  - `files/proot/`：`proot`（可执行）、`rootfs/`（解压的 Debian）、`resolv.conf`、`proot_tmp/`、`bind-mounts.sh`（bind 配置）。
  - `files/proot_home/`：独立 HOME，bind 成 `/root`，存放 `.dsh/.npm/.config` 等用户数据，与可替换的 rootfs 分离。
  - `files/dsh/`：`mobileuifix/`（移动端适配文件）。
- 幂等靠 `.staged` marker + 关键产物检查（proot 存在 + `rootfs/bin/bash` 可执行）。若 bash 缺执行位会删除重解。每次启动都会重新 `setExecutable` proot 以对抗 exec 位被清。
- `assets/proot/bind-mounts.sh` 定义 bind-mount（Kotlin **只解析 `BIND=(...)` 数组**）；bind 项支持 `{{HOME}}`/`{{RESOLV}}` 占位符。
- `assets/dsh/startDsh.sh`（在沙箱内跑：装 Node/dsh、`npx @deepseek-ai/dsh web`）。

### 脚本化架构（Rhino，interpreted mode）

- 大模型产生的「类 Java」代码用 **Rhino**（`org.mozilla:rhino`）解释执行；Android 上必须 `setInterpretedMode(true)`（不生成 JVM 字节码，ART 无法加载）。Rhino 要求 **minSdk 26**（`compareAndExchange`/invoke-polymorphic，见 #1785，desugar 无法处理）。
- **JavaAdapter / `new Interface({...})` / 继承 Java 类 在 Android 上可用**（已真机验证）：这些形态本来靠 `JavaAdapter.createAdapterCode` 生成 **JVM** 字节码再用 `ClassLoader.defineClass` 加载，ART 加载不了。`DexGeneratedClassLoader` 通过公开 API `Context.setSecurityController` 装上自定义 `SecurityController`，拦截 `JavaAdapter.loadAdapterClass` 拿到的字节码，用 **dalvik-dx** 转成 dex，再反射重建 `BaseDexClassLoader.pathList` 加载 —— **不需要改 Rhino 源码**。
  - 每个 Rhino Context 一个独立 loader（`install()` 时新建）。**不能跨 Context 共用一个 loader**：Rhino 的 adapter 类名来自 per-scope 计数器（`adapter1`、`adapter2`…），不同 Context 会重名，同一个 `DexPathList` 上重名会让 ART 解析到先出现的那个 dex，静默返回错误的类（要子类却拿到接口适配器）。职责分离见 `DexGeneratedClassLoader` 的类注释。
  - `defineClass` 必须由 **`DexClassLoader` 实例**作为 `DexPathList` 构造的第一个参数，不能是外层 holder 对象。
  - dx 的 `minSdkVersion` 要设成 `max(24, SDK_INT)`：默认 13 会拒绝「调用默认接口方法」的字节码。
  - 装配点：任何会跑脚本代码的地方都要用 `DexGeneratedClassLoader.enterContext(appContext)` 代替裸的 `RhinoContext.enter()`（`ScriptExecutor.loadSource`/`callReturns`/`callFunction`）。漏掉任何一处，那条路径上的 `JavaAdapter` 就会失败（有 `JavaAdapterProductionPathTest` 兜底）。
  - 脚本里回调 Java 时，参数传进来的 Java `String` 是包装对象，`o === 'rhino'` 为 false，要写 `String(o) === 'rhino'`。
  - 真机回归：`:app:connectedDebugAndroidTest`（`JavaAdapterDexTest` 12 例 + `JavaAdapterProductionPathTest` 3 例，共 15 例）。测试自有的辅助类（如被继承的 `ScriptedCounter`）放 `androidTest`，**不要为了测试往 `src/main` 加 API**：androidTest APK 的 ClassLoader 以 app APK 的 ClassLoader 为父，`ScriptExecutor.loadFile(File)` 就是公开入口，够用。
- 四大组件 proxy：Java 类承载组件，脚本实现回调。脚本放 `assets/dsh/<Name>.js`；脚本名通过 `extra_script` intent extra（Activity/Receiver）或 manifest `meta-data` 键 `io.github.wangmuy.dshhumerlauncher.SCRIPT`（Service/Provider）指定。proxy 类：
  - `ScriptedActivity`：onCreate/onStart/onResume/onPause/onStop/onDestroy/onBackPressed → JS
  - `ScriptedService`：onCreate/onStartCommand/onBind/onDestroy → JS
  - `ScriptedReceiver`：onReceive → JS（短生命周期，每次 load+close）
  - `ScriptedProvider`：query/insert/update/delete/getType → JS
  - 四者共用 `ScriptExecutor`（load + 注入通用 bridge + call/close）。
- host bridge（Kotlin，注入脚本 scope）—— **已收敛到最小**：
  - `PRootLoader`（proot staging/paths，`object`，脚本直接 `Packages.…PRootLoader.xxx(appContext)` 调用）
  - `PRootRuntime`（proot 进程：`buildCommand`/`spawn` + 回调无关的 `SandboxProcess` 句柄）
  - `SingletonRegistry`（通用进程级单例注册表）
  - `RhinoEngine`（interpreted Context + scope + 注入）
  - **已删除 `WebViewBridge` 与 `ProotBridge`**：职责都移进 `hummerapp-src/dsh/lib/`（`WebViewHelper.js`、`ProotHelper.js`）。回归测试 `WebViewHelperJsTest`、`ProotHelperJsTest`。
- **`ProotHelper.js` 为什么不需要 mainHandler**（关键设计，改前先读）：旧 `ProotBridge` 必须把每个回调 `post` 到主线程，因为 `PRootRuntime` 从 stream-reader 线程回调 JS，而 JS 函数只能在持有 Rhino Context 的线程上调用（实测：外部线程调用会**死锁**）。新做法**反转方向**：JS 自己 `spawn` 进程、自己在**它创建的**后台线程上跑阻塞读循环，于是不存在 Java→JS 跨线程回调，UI 线程也自然不被阻塞。
  - 代价：`onLine`/`onExit` 现在**在后台线程**触发，UI 操作要自己 `a.runOnUiThread(new JavaAdapter(java.lang.Runnable, {...}))`。
  - JS 陷阱：拼接出的字符串是 Rhino `ConsString`，塞进 `ProcessBuilder` 的 `String[]` 会 `ArrayStoreException`，必须 `String(x)` 转（`ProotHelper.js` 的 `s()`）。
  - 后台线程抛的异常会随线程消失，worker 整体包 try/catch 并回落 `onLine(..., true)`。
- **`page.js`（Hummer/QuickJS 侧）拿不到 Rhino 的宿主对象**：`registerGenericBridges` 是 no-op，`PRootLoader`/`ProotRuntime` 只注入 Rhino scope。页面里不要写 `ProotBridge.xxx`（原 `native_isDshRunning` 就是这种死代码，已删）；要跨引擎用需另加 Hummer 桥接。
- **脚本库（`lib/`）**：`ScriptExecutor` 会在求值组件脚本之前，把 `<脚本目录>/lib/*.js`（assets 脚本则是 `assets/dsh/lib/*.js`）按文件名顺序求值进同一个 scope。纯 JS 的业务/工具逻辑放这里，不要新增 Kotlin 桥。
  - 新增/改动 `hummerapp-src/dsh/lib/*.js` 后，`app/build.gradle` 的 `syncDshAssets` 会同步到 `assets/dsh/`（fallback 路径），记得两处一致。
- **`RhinoContext.enter()` 必须换成 `DexGeneratedClassLoader.enterContext(appContext)`**：`SecurityController` 是 per-Context 状态，Rhino 复用线程本地 Context，回调里重新 `enter()` 拿到的是**没有 SecurityController** 的 Context，`JavaAdapter` 会静默退回 Rhino 默认 `DefiningClassLoader`，在 ART 上报 `UnsupportedOperationException: can't load this type of class file`。这个 bug 只在真机端到端跑 DSH 时才暴露，单测发现不了。
- **WebViewClient 的 `shouldOverrideUrlLoading`**（`lib/WebViewHelper.js` 里处理）：它是**具体类**的重载方法（`WebResourceRequest` 与 `String` 两个签名），JavaAdapter 会把同一个 JS 函数绑到**两个**签名上，所以脚本内必须按参数类型分支。实测（API 36，loopback 导航）该回调**根本不会被调用**，因此 helper 只在调用方显式提供时才安装它。
- `DshWebViewActivity.js` 是脚本化组件：stage `startDsh.sh` → 启动 proot（跑 startDsh.sh）→ 检测 stdout 里的 `http://127.0.0.1:3080` → 加载 WebView 并注入 `mobile.css`/`inject.js`/`early-polyfill.js`。proot 进程是 `SingletonRegistry` 里的单例（key=`proot-runtime`），已运行则直接打开不重复启动。
- `openWeb` 按 URL 分流：3080 → `ScriptedActivity`（跑 DshWebViewActivity.js），其余 → `WebViewActivity`。mobile-UI 三个 assets 在 `app/src/main/assets/` 根目录，优先读 `files/dsh/mobileuifix/` 覆盖副本。

## proot 二进制重建（少见）

`bash proot_build/rebuild-proot.sh`（MSYS bash + Android NDK）。用 NDK clang 交叉编译 termux/proot 静态 arm64（backport 了 `faccessat2`/`clone3`，官方 proot-me arm64 缺这些），并下载 pinned Debian minirootfs。完整前置条件与原理见 `DSH_ASSETS.md`。
