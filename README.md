# Local Android DeepSeek Harness Hummer Launcher

一个在 Android 设备本地（on-device）运行 DeepSeek Harness 的启动器，UI 层基于滴滴 Hummer 跨端框架。

核心思路：应用内置 proot + Debian Linux 沙箱，首次运行时由宿主侧下载并解压 Node 22 到沙箱的持久 HOME，再在沙箱内 `npm install -g @deepseek-ai/dsh` 并拉起 `dsh web --no-open`，然后用 WebView 打开其 Web UI（http://127.0.0.1:3080），并注入移动端适配的 CSS/JS。全程在设备本地完成，不依赖 Termux 或外部应用。

## 功能

1. DeepSeek Harness 本地启动器（核心）
   - 首页 Start DSH 按钮（或 App Shortcut）启动 proot + Debian bookworm-slim 沙箱。
   - 首次运行由宿主侧下载并解压 Node 22（`proot/lib/NodeBootstrap.js`，直接从 APK 内的 zip 流式解压到持久 HOME），再 `npm install -g @deepseek-ai/dsh`，最后 `dsh web --no-open`。
   - 就绪后自动打开 http://127.0.0.1:3080 的 WebView。
   - loading 面板实时滚动显示沙箱日志（node 下载进度 / npm / dsh 输出）。
   - 移动端 UI 适配文件注入 DshWebViewActivity，支持从 files/dsh/mobileuifix/ 覆盖。

2. Hummer 应用系统（UI 层）
   - 首页扫描 `files/polyapps` 列出可加载的应用。当前打包的有 `filemanager`（Hummer 页面版文件管理器）、`nativefm`（Rhino 原生控件版文件管理器）和 `dsh`（DSH 组件脚本）；`home` 是启动器自身，`proot` 是沙箱运行时，两者都不作为可加载项列出。
   - **两种 UI 引擎并存**，由应用自己声明：`hummerapp-src/` 下的应用是 Hummer 声明式页面（`HummerPageActivity` 渲染），`rhinoapp-src/` 下的应用是 Rhino 脚本直接创建 Android 原生控件（`ScriptedActivity` 运行）。两棵树打进同一套 `assets/polyapps/*.zip`，由 `HummerAppLoader` 统一解压。详见 [AGENTS.md](AGENTS.md)。
   - 每个应用由源目录在构建时打包 zip，首次运行解压（SHA-256 幂等）。删掉源目录后重新构建，对应的 zip 也会被清掉。
   - 应用间的依赖在 `polyapp.json` 里**分两级声明**：`dependencies` 指名 app，`inject` / `provides` 指名服务。加载顺序由一个 **cordis 依赖解析器**在设备自带的 QuickJS 上算出（失败时回退到深度优先遍历），被依赖 app 的 `lib/*.js` 先求值进同一个 scope（proot app 的沙箱运行时就是这样做 dsh app 用的）。
     - 写错的依赖名、无人提供的服务、依赖环、重复的 `provides` 会被**具名报出来**，而不是静默跳过让 app 在别处炸成「某个全局未定义」。详见 **[docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md)**。

3. 文件管理器（两个实现，便于对比）
   - `filemanager`：Hummer 页面，声明式 JS UI，含 SAF 导入导出与文本编辑。
   - `nativefm`：**Rhino 脚本 + Android 原生控件**（`ListView` + 脚本写的 `BaseAdapter`），浏览 `files/`、进入目录、查看文本文件。用来验证「用 Rhino 直接写原生 UI」这条路。

4. 完全自定义整个 App（Hummer 特性）
   - 整个 UI 层（含首页 home、文件管理器等所有应用）都是 JS 源码，运行时直接加载 `files/polyapps/`。
   - 安装后可修改/新增任意 Hummer 应用，无需重新编译 App，即可完全自定义整个 App 的界面与行为。

## 应用可扩展性与容错

- Hummer 应用（包括首页 home）是 JS 源码直接运行（无需编译 bundle），app 安装后可直接修改 `files/polyapps/` 目录，新增或修改应用（含首页 home）。
- 首页（home）本身也是一个 Hummer 应用，可被 agent 修改。
- 若应用改坏导致首页无法进入，可长按桌面图标 → Start DSH（App Shortcut）直接启动 DeepSeek Harness，无需经过首页，便于恢复。
- 注入 dsh web 的移动端适配文件（mobile.css / inject.js / early-polyfill.js）也可直接修改，位于 `files/dsh/mobileuifix/`，无需重新编译 App。


## 架构

- UI 层：Hummer 框架（运行时由 Android 客户端注入），页面为 JS；另有 **Rhino 原生 UI** 一路（`rhinoapp-src/`），用 JS 直接创建 Android 控件。
- 页面容器：`HummerPageActivity` 按 `NavPage.url` 渲染；页面的 Native 能力写在该应用自己的 `page.js` 里（`native_foo` 会自动注册成 `Native.foo`），**新增桥不需要改 Kotlin**。
- 引擎选择：应用在 `polyapp.json` 里用 `"render"` 声明由谁渲染（`hummer` 默认 / `rhino`），`HummerAppLoader.buildLaunchIntent()` 据此选择 Activity。**UI 层用什么引擎是数据，不是代码。**
- 沙箱层：proot 由独立的 **proot Hummer app** 承载（`hummerapp-src/proot/`），其 `lib/ProotRuntime.js` + `lib/TarHelper.js` 在 Rhino（interpreted mode）里直接调 Android/JDK API 完成 staging、tar 解压、启动与输出读取。dsh app 通过 `dependencies: ["proot"]` 复用这套运行时。**`src/main` 里没有任何 proot 代码**。
- 依赖解析：`DependencyResolver` 把一个 app 的依赖闭包表达成 **cordis 插件图**，在设备自带的 **QuickJS**（Hummer 已随包提供 `libqjs.so`，无新增原生依赖）上求值，产出 `order` / `pending` / `missing` / `conflicts` 四组 JSON 给 Rhino 侧按序加载。用 QuickJS 而不是 Rhino 是硬约束：cordis 的每个 `Context` 本身就是一个 `Proxy`，而 Rhino 只到 ES6。
- 沙箱资产：`hummerapp-src/proot/assets/proot/` 由 `proot_build/rebuild-proot.sh` 生成（**见 [docs/DSH_ASSETS.md](docs/DSH_ASSETS.md)**：为什么自编译、为什么必须静态链接、为什么 patch 只改构建侧）。

## 技术要点

- Maven AAR：io.github.didi.hummer:hummer:0.4.7（AndroidX，androidx.appcompat:1.1.0）。
- 部分传递依赖只在 JCenter，走阿里云镜像 maven.aliyun.com/repository/jcenter。
- bannerview 引用旧 support 库，用 android.enableJetifier=true 重写为 AndroidX。
- targetSdk 保持 28（Android 10+ 私有目录 noexec，proot 无法 forkAndExec）。
- Hummer 应用 zip 构建时打包，注入 SHA-256 前 16 hex 到 BuildConfig.POLYAPPS_HASHES。

## 构建

要求：JDK 17、Android SDK（local.properties 的 sdk.dir）。

    gradlew.bat :app:assembleDebug

产物：app/build/outputs/apk/debug/app-debug.apk。

proot 二进制与 Debian rootfs 已生成好、不入 git；只有在**升级 proot 或换 rootfs** 时才需要重建：`bash proot_build/rebuild-proot.sh`（需要 Android NDK + MSYS bash，前置条件见 [docs/DSH_ASSETS.md](docs/DSH_ASSETS.md)）。

依赖解析器用的 cordis bundle 也**已提交**（`hummerapp-src/cordis/cordis.bundle.js`），构建时由 `syncCordisAssets` 拷进 `assets/cordis/`。**普通构建不需要 Node 或 esbuild** —— 只有在**升级 cordis** 时才需要重新生成：

    pwsh -File hummerapp-src/cordis/build-cordis-bundle.ps1 -CordisRoot <cordis 检出目录>

固定的上游 commit 与验证方法见 [hummerapp-src/cordis/README.md](hummerapp-src/cordis/README.md)。

## 运行

    adb install app/build/outputs/apk/debug/app-debug.apk

首次启动解压 assets/polyapps/*.zip 到 files/polyapps/；首页列出应用，点 Start DSH（或 App Shortcut）启动 DeepSeek Harness。

## TODO

1. **Hummer app 对接任意 Android 组件做跨进程调用（easy）**：对接任意 Intent / ContentProvider / Broadcast / Service(Binder)，实现跨进程调用。
2. **Hummer app 应用内对接调用任意 Android 接口（hard）**：在应用内直接对接调用任意 Android 接口（Android API）。
