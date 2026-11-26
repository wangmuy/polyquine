# Polyquine

[English](README.md) | 中文

一个**在 Android 设备本地**承载任意 coding agent 的元应用（meta app）：agent 可以改写它内部的每一个应用，也能重新打包并重新签名它自己。

## 与众不同之处 / What makes it different

下面几条里，多数是这个 app 独有的；其余的则是换了一种做法，从而**去掉了一个构建步骤**。

| # | 不同之处 | 体现在哪 |
|---|---|---|
| 1 | **多个 coding agent，一个宿主** —— dsh、opencode、pi、hermes，外加一个通用终端 | 不用为每个 agent 发一次版；新 agent 是**一个 app**，不是重新编译 |
| 2 | **agent 能改自己运行其上的那些 app** —— 所有 app 的 UI 都是 JS 源码 | 18 个 app（12 个 Rhino + 6 个 Hummer），全部可在 `files/polyapps/` 里改写 |
| 3 | **Rhino 直接调 Java** —— 原生控件、`Parcel`、`Binder` 都能从脚本里用 | 无需 JNI、无需代码生成、无需桥接层 |
| 4 | **四种 Android 组件全都可脚本化** —— Activity / Service / Provider / Receiver | 不只是画个界面，而是真能力：后台任务、IPC、intent 分发 |
| 5 | **应用能在设备上给自己重打包、重新签名** | `apkmodifier`：合并 split、改 manifest、V1+V2+V3 |
| 6 | **沙箱是一个可替换的 app** —— proot + Debian 是 JS，不是宿主代码 | `ProotRuntime.js` 3141 行；Kotlin 对它有 **0** 行可执行引用 |
| 7 | **两套渲染引擎并存** —— Hummer 声明式 / Rhino 命令式 | 由 app 的一个 JSON 字段决定，从不经过 Kotlin |
| 8 | **Shizuku 特权可以触达本 app 之外** | `shizuku`、`screenops`、`virtdisp` 操作的是自身沙箱以外的东西 |
| 9 | **从脚本控制屏幕** —— 点击、层级树、虚拟屏、多屏 | `screenops` 按 display id 操作；`virtdisp` 拥有虚拟屏 |
| 10 | **基础声明刻意做到极小** —— 3 个权限、9 个组件 | `INTERNET`、`FOREGROUND_SERVICE`、`SYSTEM_ALERT_WINDOW`；要多什么，按需重打包时再加 |
| 11 | **这些能力同时是 CLI，就在沙箱 `PATH` 上** | 共 8 个：`screenops`、`virtdisp`、`webviews`、`clipboard`、`apkmodifier`、`dexify`、`rish`、`webviews-cdp-daemon` |

其中第 2、4、5、6 条是结构上真正少见的部分：它们意味着**agent 可以改变「运行它自己的那个东西」**，
而改坏了也能恢复 —— 因为这个 app 能重新构建出自己的一份副本。

**第 11 条改变的是 agent 的工作方式，所以要给出具体清单。**

每个 app 暴露的能力，在沙箱里同时**也是一条命令**，装在 `/usr/local/bin`：

```
apkmodifier   改并重签这个 APK          screenops          点击 / 滑动 / 输入 / 截图 / 层级树
clipboard     写入和粘贴                virtdisp           建屏、预览其中一块
dexify        设备上把 jar 转 dex       webviews           隐形 WebView，带 CDP 端点
rish          以 uid 0 跑任意命令        webviews-cdp-daemon
```

这是 `polyquine-clis` 干的事，而它为什么存在值得记下来：这些工具当时**全都能用，也全都看不见**。沙箱里的
agent，`$PATH` 上只有 Android 路径，`/root` 里没有 README，脚本躺在 `/root/polyapps/<app>/assets/<cli>` ——
一个没人猜得到的路径。一条命令写好两行 wrapper（`exec /bin/sh <script> "$@"`；符号链接不行，因为每个 CLI 的
shebang 是 `#!/system/bin/sh`，那是**宿主**路径，guest 里不存在，于是通过链接执行会报一条关于临时文件的错，
而不是关于解释器）。

所以实际差别是：agent 可以截图、驱动虚拟屏、加一个 Java 库、或者重签这个 app，**而不需要谁先为它加一个工具**
—— 能力与命令是同一样东西。

**第 6 条值得展开成两个具体后果，因为「可替换」在变成具体之前听起来只是口号。**

沙箱要下载的每一个来源，都是 JS 文件里的一个常量，而不是烘进 APK 的决定：

```javascript
// hummerapp-src/proot/lib/ProotRuntime.js
var BASE_URL   = "https://nodejs.org/dist/" + NODE_VERSION + "/";        // Node 22
var PROOT_URL  = "https://github.com/ahmed-alnassif/proot/releases/..."; // ptrace 二进制
var ROOTFS_URL = "https://raw.githubusercontent.com/debuerreotype/..."; // Debian bookworm-slim
```

**镜像慢、链接失效、或者网络需要代理时，那是一次修改，不是一次发版。** 常见的那种故障 —— 上游发了新版、
链接搬家、app 再也起不来 —— 可以在设备上修，由 agent 来修，而且就修在承载这个 agent 的那个 app 里。
往上再一层同理：`npm install -g @deepseek-ai/dsh` 是在沙箱里跑的，所以换 npm 源就是配在 npm 本来就认的地方。

再往上一层，发行版本身只是一个 asset `rootfstargz`，解压到 `rootfs/`。换掉它就是换发行版，不碰 Kotlin、
不碰构建 —— 这才让下一节那些「可替换方案」不是空想：

- 更小或更新的 Debian，甚至换一个发行版，用于 28 MB rootfs 都嫌多的设备
- 预装某套工具链的 rootfs，用于「这个 agent 的活永远需要它」的场景
- 换一个 provider app，这才是两个 agent 各用一套沙箱的办法：路径来自 `getFilesDir()`，所以注入
  `ProotRuntime` 的所有使用者共用一份 rootfs —— 想要第二套沙箱，得再写一个提供同样两个 service 的 app，
  而不是改一个设置

最后这条是当前实现的诚实边界：换掉沙箱**是什么**只需要换一个 asset，而**同时跑两套不同沙箱**需要另一个 app。

## 名字 / The name

**polyquine** 取自 **polyglot quine** —— 一个在多种语言里都合法、并且能复现出自己源码的程序。拆开看，两半在这里都是字面的：

- **poly** = 引擎、agent 与沙箱的中立性。两套渲染引擎（Hummer 声明式 / Rhino 命令式）并存，多个 coding agent（`dsh` / `opencode` / `pi`）与一个通用终端（`tui`）并列，连沙箱本身都只是一个可替换的 app。没有哪个是「主」的。
- **quine** = `apkmodifier` 会产出一份**这个 APK 自己的新副本** —— 自修改、重打包、V1+V2+V3 签名。

## 为什么 / Why

移动端跑 agent 的常规做法是「一个 App 服务一个 agent」。那样每加一个 agent 就要再发一次版，而**能改写自己运行环境的 agent**根本没有落脚点。

Polyquine 反过来：**宿主是通用的，app 是数据。**

```
┌──────────────────────────────────────────────────────┐
│  Polyquine（Kotlin：解压、引擎、依赖解析 —— 不认识任何 app）│
├──────────────────────────────────────────────────────┤
│  18 个 app —— 全部是 JS 源码，可被 agent 改写           │
│    首页 / 文件管理器 / 各 agent 宿主 / 终端 / 沙箱 ...    │
└──────────────────────────────────────────────────────┘
```

于是沙箱里跑的 agent（`dsh` / `opencode` / `pi`）**本身也是 app** —— 它能改写自己所在的环境，改坏了还能用 `apkmodifier` 重新打包一份出来。

## 沙箱是可替换的 / The sandbox is swappable

这一点值得单独说，因为它决定了这个项目能长成什么样。

**proot + Debian 不是硬编码在宿主里的能力，而是 `proot` 这个 app 提供的服务。**

```jsonc
// hummerapp-src/proot/polyapp.json
"provides": ["NodeBootstrap", "ProotRuntime", "TarHelper"]

// 谁需要沙箱，就 inject 它 —— 而不是"调用宿主"
// rhinoapp-src/pi/polyapp.json
"inject": ["ProotRuntime", "NodeBootstrap"]
```

整个沙箱实现是 `hummerapp-src/proot/lib/ProotRuntime.js` —— **3141 行纯 JS**，跑在 Rhino 里，用 `Packages.*` 直接调 Android API。Kotlin 侧对 proot **没有任何代码耦合**（`src/main` 里 22 处提及全在注释中，没有一处可执行代码引用它）。

这意味着可以用另一个 app 提供同名服务，替换掉整个沙箱：

| 可能的替代 | 换掉什么 |
|---|---|
| 真正的容器运行时（如需 root / 内核特性） | proot 的用户态 ptrace 拦截 |
| 另一套 rootfs 或发行版 | Debian bookworm-slim |
| 远程沙箱（SSH / 容器 API） | 本地执行 |
| 不需要 Linux 的轻量执行环境 | proot + Debian rootfs，首次使用下载一次（27 MB） |

**替换的边界是服务契约。** 新 app 需要提供同样两个服务：

- **`ProotRuntime`** —— 17 个导出，可归为四组：staging（`ensureStaged` / `isStaged` / `isFullyStaged`）、非交互执行（`start` / `stop` / `runOnce`）、交互会话（`startInteractive` / `attachInteractive` / `getInteractiveOutputStream` / `isSessionRunning` / `endSession` / `closeSession` / `reapSession`）、路径（`getHomeDir` / `getProotDir` / `getAssetRoot`）。
- **`NodeBootstrap`** —— 4 个导出：`ensure` / `isReady` / `nodeDir` / `NODE_VERSION`。

调用方（`dsh` / `opencode` / `pi` / `shizuku` / `tui`）改一行 `dependencies` 就切换过去了 —— 它们只认服务名，不认 proot。

反过来说，**这也是 `poly` 那一半最实在的体现**：不是「支持多种引擎」这种程度的中立，而是**连沙箱实现都能被一个 app 顶替**。

## 两条主线

- **沙箱**（当前实现）：aarch64 proot + Debian bookworm-slim（rootfs 首次使用下载），宿主侧把 Node 22 解压进持久 HOME，沙箱内 `npm install -g @deepseek-ai/dsh` 后拉起 `dsh web --no-open`，再用 WebView 打开其 Web UI（http://127.0.0.1:3080）并注入移动端适配。全程不依赖 Termux 或任何外部应用。
- **应用系统**：整个 UI 层（含首页）都是 JS 源码，分 **18 个应用**，跑在**两套 JS 引擎**上（Hummer 声明式 / Rhino 命令式）。装好之后可直接改 `files/polyapps/` 里的源码，无需重新编译 APK。

两者相互成全：agent 在沙箱里干活，而这个沙箱本身是同一个应用里的一个 app。

## 应用一览

首页按目录扫描 `files/polyapps/` 列出可启动的应用。源码里共 18 个；其中 2 个是 `library`（无入口），`home` 是启动器自身，所以网格上是 15 个：

| 应用 | 引擎 | 作用 |
|---|---|---|
| `home` | Hummer | **启动器自身**，不列为可启动项 |
| `dsh` | Hummer | DeepSeek Harness 的 WebView 宿主与启动流程 |
| `opencode` | Rhino | opencode 的 WebView 宿主（Bun 编译的原生 ELF） |
| `pi` | Rhino | 安装 [pi](https://github.com/earendil-works/pi) 并交给 `tui` 运行 |
| `tui` | Rhino | 通用终端：内嵌 xterm.js，用真 PTY 渲染 TUI |
| `shizuku` | Rhino | 以 Shizuku 特权执行命令给沙箱 agent（`rish -c`） |
| `proot` | Hummer | **沙箱运行时**，不自带 UI 入口 |
| `webkit` | Hummer (library) | 共享 `WebViewHelper`，供 dsh / tui 复用 |
| `filetransfer` | Hummer (library) | 共享文件传输能力 |
| `filemanager` | Hummer | 声明式 UI 文件管理器（含 SAF 导入导出与文本编辑） |
| `nativefm` | Rhino | 原生控件文件管理器（`ListView` + 脚本写的 `BaseAdapter`） |
| `hermes` | Rhino | [Hermes Agent](https://hermes-agent.nousresearch.com/) 的 WebView 宿主（从 git checkout 安装） |
| `apkmodifier` | Rhino | 自修改 / 重打包自己的 APK（合并 split、读写 manifest、V1+V2+V3 签名） |
| `dexify` | Rhino | 在设备上把 jar 转成 dex，不重新构建就能给 app 加库 |
| `screenops` | Rhino | 按 id 在**任意**显示屏上 tap / swipe / 输入 / 截图 / 读树 |
| `virtdisp` | Rhino | 创建并持有虚拟显示屏，并把其中一块显示在悬浮预览窗里（需 Shizuku 特权） |
| `webviews` | Rhino | 看不见的 WebView，每个暴露成标准 CDP（DevTools）端点 |
| `clipboard` | Rhino | 写入与粘贴剪贴板；**刻意不提供读取** |

`library: true` 的 app 没有 `index.js`，不出现在首页，只为其他 app 提供 `lib/`。

## 两套引擎

应用**自己声明**由谁渲染 —— `polyapp.json` 里的 `"render"`，`HummerAppLoader.buildLaunchIntent()` 据此选择 Activity。**UI 层用什么引擎是数据，不是代码**，新增一个应用不需要动 Kotlin。

- `hummerapp-src/` → **Hummer 声明式页面**，`HummerPageActivity` 渲染。适合常规界面。
- `rhinoapp-src/` → **Rhino 命令式脚本**，`ScriptedActivity` 运行，直接用 `Packages.android.widget.*` 创建原生控件。适合需要原生控件、或要驱动 WebView / PTY 这类 Hummer 表达不了的东西。

两棵树打进**同一套** `assets/polyapps/*.zip`，`HummerAppLoader` 一视同仁地解压、hash、幂等重解压。目录名在两棵树之间必须唯一。

## 脚本化组件

四类 Android 组件都由 Kotlin proxy 承载、行为写在 JS 里，所以**应用能提供真正的 Android 能力**，不是只能画界面。

| 组件 | 回调 | 脚本怎么选 |
|---|---|---|
| `ScriptedActivity` | 21 个 | intent extra 或 action |
| `ScriptedService` | 10 个 | intent extra 或 action（可中途切换脚本） |
| `ScriptedReceiver` | 1 个 | intent extra 或 **action**（最适合动态分发） |
| `ScriptedProvider` | 14 个 | manifest meta-data（`onCreate` 时没有 Intent） |

**脚本名优先从 Intent 取**，`extra_script` 或形如 `io.github.wangmuy.polyquine.SCRIPT/<name>` 的 action 都行；manifest 里的 meta-data 只是兜底。这意味着**加一个脚本不需要加 manifest 条目、不需要重新编译 APK**——调用方在 Intent 里指名即可。

**跨进程两个方向都通**：

- 主动调别人：`Packages.android.content.Intent` + `startActivity` / `getContentResolver().query(...)`，生产代码已在用
- 被别人调：`ContentProvider.call()` / `openFile()`，以及 `Service.onBind` 返回的 Binder

最后一项**不需要 AIDL**：脚本用 `new JavaAdapter(Packages.android.os.Binder, { onTransact: ... })` 就能造出一个可用的 IBinder，`onTransact` 在 JS 里执行、能读写 `Parcel`。已真机验证。

细节（含 `JavaAdapter` 的双重包装坑）见 **[docs/SCRIPTED_COMPONENTS.md](docs/SCRIPTED_COMPONENTS.md)**。
## 依赖：两级声明 + cordis 解析

应用间依赖写在 `polyapp.json` 里，**分两级**：

```json
{
  "dependencies": ["proot", "webkit"],
  "inject": ["ProotRuntime", "WebViewHelper"],
  "provides": ["ProotHelper"]
}
```

- `dependencies` 指名 **app**：它们必须安装，其 `lib/*.js` 要求值进同一个 scope。
- `inject` / `provides` 指名**服务**（cordis 的词汇）。

加载顺序由 **`DependencyResolver`** 在设备自带的 **QuickJS** 上算出：把被启动 app 的依赖闭包表达成 cordis 插件图，产出 `order` / `pending` / `missing` / `conflicts` 四组 JSON，Rhino 侧只消费 `order`。

**为什么不用 Rhino 算**：cordis 的每个 `Context` 本身就是一个 `Proxy`，而 Rhino 只到 ES6。QuickJS 实现 ES2020，且 Hummer 已随包提供 `libqjs.so` —— 所以没有新增任何原生依赖。

写错的依赖名、无人提供的服务、依赖环、重复的 `provides` 会被**具名报出来**，而不是静默跳过、让 app 在别处炸成「某个全局未定义」。解析器不可用时回退到深度优先遍历，**绝不阻止 app 启动**。详见 **[docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md)**。

## 可扩展性与容错

- 应用（含首页 `home`）是 JS 源码直接运行，装好后可直接改 `files/polyapps/`，新增或修改应用都无需重新编译 APK。
- 首页本身也是应用，可被 agent 改写。页面专属的 Native 能力写在该应用的 `page.js` 里，`native_foo` 会自动注册成 `Native.foo` —— **新增桥不需要改 Kotlin**。
- **改坏首页的恢复**：长按桌面图标 → Start DSH（App Shortcut），绕过首页直接进沙箱，再用 agent 修 `home` 后重新构建。
- dsh web 已原生适配移动端，移动端适配文件（`mobile.css` / `inject.js` / `early-polyfill.js`）及其注入代码已一并删除。

## 架构

```
┌──────────────────────────────────────────────────────────────┐
│  首页 / 各应用（JS，运行时从 files/polyapps/ 加载）              │
├───────────────────────────┬──────────────────────────────────┤
│ Hummer 引擎（QuickJS）      │ Rhino 引擎（interpreted）          │
│ HummerPageActivity        │ ScriptedActivity                  │
│ 声明式页面                  │ 命令式原生控件 / WebView / PTY      │
├───────────────────────────┴──────────────────────────────────┤
│ HummerAppLoader：解压、hash、幂等、按 render 选 Activity         │
│ DependencyResolver：cordis on QuickJS → 加载顺序                │
├──────────────────────────────────────────────────────────────┤
│ proot app（lib/ProotRuntime.js + TarHelper + NodeBootstrap）   │
├──────────────────────────────────────────────────────────────┤
│ aarch64 proot + Debian bookworm-slim（rootfs 下载）             │
└──────────────────────────────────────────────────────────────┘
```

- **页面容器**：`HummerPageActivity` 按 `NavPage.url` 渲染，绝对路径走 `renderWithFile`，assets 相对路径走 `renderWithAssets`。
- **沙箱层**：`src/main` 里**没有任何 proot 代码**。proot 是独立的 app，其 `lib/ProotRuntime.js` 在 Rhino 里直接调 Android/JDK API 完成 staging、tar 解压、启动与输出读取。注意上图里它是**应用层**的一格，不是宿主的一格 —— 这正是它可以被替换的结构性原因（见上文「沙箱是可替换的」）。
- **沙箱资产**：`hummerapp-src/proot/assets/proot/` 由 `proot_build/rebuild-proot.sh` 生成。为什么自编译、为什么必须静态链接、为什么 patch 只改构建侧 —— 见 **[docs/DSH_ASSETS.md](docs/DSH_ASSETS.md)**。

### 实现要点

- Maven AAR：`io.github.didi.hummer:hummer:0.4.7`（AndroidX）。
- 部分 Hummer 传递依赖只在已关停的 JCenter，走阿里云镜像。
- `bannerview` 引用旧 support 库，用 `android.enableJetifier=true` 重写。
- **`targetSdk 必须 ≤28`**：Android 10+ 私有目录 `noexec`，proot 无法 `forkAndExec`。
- 应用 zip 构建期打包，SHA-256 前 16 hex 注入 `BuildConfig.POLYAPPS_HASHES`。
- Rhino 的 `JavaAdapter` 在 ART 上需要把 JVM 字节码转 dex，见 **[docs/EXTERNAL_DEX.md](docs/EXTERNAL_DEX.md)**。

## 构建

要求：JDK 17、Android SDK（`local.properties` 的 `sdk.dir`）。

```
gradlew.bat :app:assembleDebug
```

产物：`app/build/outputs/apk/debug/app-debug.apk`。

**只有 arm64 设备能跑沙箱**（proot 是 aarch64 二进制）。

两个较大的资产已生成好、不入 git，只有在升级时才需要重建：

- **proot 与 Debian rootfs**：`bash proot_build/rebuild-proot.sh`（需要 Android NDK + MSYS bash，见 [docs/DSH_ASSETS.md](docs/DSH_ASSETS.md)）
- **cordis bundle**（依赖解析器用）：
  ```
  pwsh -File hummerapp-src/cordis/build-cordis-bundle.ps1 -CordisRoot <cordis 检出目录>
  ```
  **普通构建不需要 Node 或 esbuild** —— bundle 已提交，构建时由 `syncCordisAssets` 拷进 `assets/cordis/`。固定的上游 commit 见 [hummerapp-src/cordis/README.md](hummerapp-src/cordis/README.md)。

## 运行

```
adb install app/build/outputs/apk/debug/app-debug.apk
```

首次启动把 `assets/polyapps/*.zip` 解压到 `files/polyapps/`；首页列出应用。点 Start DSH（或 App Shortcut）启动 DeepSeek Harness。

在这台目标机（vivo，`targetSdk 28`）上 `adb install` 会被「未知来源」弹窗拦住，用现成脚本：

```
pwsh -File tools/install-apk.ps1 -Apk app/build/outputs/apk/debug/app-debug.apk
```

## 文档

| 文档 | 内容 |
|---|---|
| [AGENTS.md](AGENTS.md) | **给 agent 的踩坑清单** —— 易错点、反直觉行为、验证方法 |
| [docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md) | 两级依赖声明、解析器契约、出错时的表现 |
| [docs/SCRIPTED_COMPONENTS.md](docs/SCRIPTED_COMPONENTS.md) | 四类脚本化组件：脚本如何被选中、回调覆盖、跨进程 |
| [docs/DSH_ASSETS.md](docs/DSH_ASSETS.md) | proot / rootfs 资产如何构建、为什么这样构建 |
| [docs/APP_UPDATES.md](docs/APP_UPDATES.md) | 应用更新 / 本地修改的语义 |
| [docs/OPENCODE_APP.md](docs/OPENCODE_APP.md) | opencode 应用细节 |
| [docs/SHIZUKU_RISH.md](docs/SHIZUKU_RISH.md) | Shizuku / rish 双路径与三条反直觉约束 |
| [docs/FILE_MANAGERS.md](docs/FILE_MANAGERS.md) | 两个文件管理器的分工与共同启发式 |
| [docs/EXTERNAL_DEX.md](docs/EXTERNAL_DEX.md) | 运行时加载外部 dex |
| [docs/APKMODIFIER_APP.md](docs/APKMODIFIER_APP.md) | 自修改 APK 应用 |
| [docs/DEXIFY.md](docs/DEXIFY.md) | 在设备上把 jar 转成 dex |
| [docs/HERMES_APP.md](docs/HERMES_APP.md) | Hermes Agent 应用：三处 patch，一个根因 |
| [docs/PROOT_RUNTIME.md](docs/PROOT_RUNTIME.md) | 沙箱运行时：staging、PATH、会话回收 |
| [docs/TUI_SESSION.md](docs/TUI_SESSION.md) | 真 PTY + 终端模拟器，以及为什么两者都要 |
| [docs/SCREEN_CONTROL.md](docs/SCREEN_CONTROL.md) | 按 id 操作显示屏、虚拟屏、预览浮窗（尺寸、旋转、切换）、读层级树 |
| [docs/WEBVIEW_CDP.md](docs/WEBVIEW_CDP.md) | 通过 CDP 驱动 WebView |
| [docs/CLI_FOR_AGENTS.md](docs/CLI_FOR_AGENTS.md) | **agent 先读的 CLI 参考**，含两种传输通道 |

## 测试

无 lint / CI 配置。验证靠构建 + 真机（arm64）运行 + logcat，外加真机仪器测试：

```
adb shell am instrument -w io.github.wangmuy.polyquine.test/androidx.test.runner.AndroidJUnitRunner
```

省略 `am instrument` 的 `-e class` 就是全量（当前 191 例）。`:app:connectedDebugAndroidTest` 在这台机器上会因安装弹窗失败，改为手动装两个 APK 后跑 `am instrument`。

⚠️ 跑全量时要用 `am start` 周期性把 app 拉回前台 —— 否则 Android 的 cached-app freezer 会让进程冻结，表现为**卡死而不是失败**。

## TODO

1. **依赖诊断升级为阻断**：目前 `missing` / `conflicts` 只报不拦，等真机数据够了再决定是否拒绝启动。
2. **脚本化组件的调用方鉴权**：四个组件都是 `exported=true`（这是刻意的，否则组件没有意义），但
   **没有任何鉴权** —— 任何 app 发个广播就能触发 `assets/dsh/` 下的脚本。要收紧时加 signature 级
   自定义权限，或在 `ComponentScript` 里加脚本白名单。
3. **`Parcel` 编解码的辅助层**：JS 手写 `onTransact` 已验证可行，但手工读写 `Parcel` 容易出错且没有
   编译期校验。可以提供一个薄封装，把常见的「读写若干字段」变成声明式。
4. **按 app 隔离脚本权限**：目前所有脚本共享本 app 的权限，没有 per-script 沙箱。
