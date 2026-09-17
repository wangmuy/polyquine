# AGENTS.md

在设备本地运行 DeepSeek Harness 的 Android 启动器，UI 层用滴滴 Hummer 框架（JS 页面），沙箱层用 proot + Debian。背景与运行原理见 `README.md`（面向用户）与 `DSH_ASSETS.md`（沙箱资产构建）。本文件只记录 agent 容易踩坑或猜错的点。

## 构建 / 运行

- 需要 JDK 17，Android SDK 路径写在未纳入 git 的 `local.properties`（`sdk.dir`）。
- 构建：`gradlew.bat :app:assembleDebug`（本机是 Windows/MSYS bash，用 `.bat`）。产物 `app/build/outputs/apk/debug/app-debug.apk`。
- 安装：`adb install app/build/outputs/apk/debug/app-debug.apk`。
- 无单元测试、无 lint/CI 配置，不要臆造测试命令。验证靠构建 + 真机（arm64）运行 + logcat。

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
- **JavaAdapter / `new Interface({...})` / 继承类 在 Android 上不可用**：它们依赖 `DefiningClassLoader` 生成字节码。JS↔Java 回调必须用 Rhino `Function` 直接调用。
- 四大组件 proxy：Java 类承载组件，脚本实现回调。脚本放 `assets/dsh/<Name>.js`；脚本名通过 `extra_script` intent extra（Activity/Receiver）或 manifest `meta-data` 键 `io.github.wangmuy.dshhumerlauncher.SCRIPT`（Service/Provider）指定。proxy 类：
  - `ScriptedActivity`：onCreate/onStart/onResume/onPause/onStop/onDestroy/onBackPressed → JS
  - `ScriptedService`：onCreate/onStartCommand/onBind/onDestroy → JS
  - `ScriptedReceiver`：onReceive → JS（短生命周期，每次 load+close）
  - `ScriptedProvider`：query/insert/update/delete/getType → JS
  - 四者共用 `ScriptExecutor`（load + 注入通用 bridge + call/close）。
- host bridge（Kotlin，注入脚本 scope）：
  - `PRootLoader`（proot staging）、`PRootRuntime`（具体类，proot 进程 + lambda 回调）
  - `ProotBridge`（把 JS Function 桥接到 PRootRuntime，单例 + 主线程 marshalling）
  - `WebViewBridge`（WebViewClient/ChromeClient 桥接到 JS 回调 + mobile-UI 文件）
  - `SingletonRegistry`（通用进程级单例注册表，`computeIfAbsent`）
  - `RhinoEngine`（interpreted Context + scope + 注入）
- `DshWebViewActivity.js` 是脚本化组件：stage `startDsh.sh` → 启动 proot（跑 startDsh.sh）→ 检测 stdout 里的 `http://127.0.0.1:3080` → 加载 WebView 并注入 `mobile.css`/`inject.js`/`early-polyfill.js`。proot 进程是 `SingletonRegistry` 里的单例（key=`proot-runtime`），已运行则直接打开不重复启动。
- `openWeb` 按 URL 分流：3080 → `ScriptedActivity`（跑 DshWebViewActivity.js），其余 → `WebViewActivity`。mobile-UI 三个 assets 在 `app/src/main/assets/` 根目录，优先读 `files/dsh/mobileuifix/` 覆盖副本。

## proot 二进制重建（少见）

`bash proot_build/rebuild-proot.sh`（MSYS bash + Android NDK）。用 NDK clang 交叉编译 termux/proot 静态 arm64（backport 了 `faccessat2`/`clone3`，官方 proot-me arm64 缺这些），并下载 pinned Debian minirootfs。完整前置条件与原理见 `DSH_ASSETS.md`。
