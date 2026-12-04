# Polyquine

[English](README.md) | 中文

一个**在 Android 设备本地**承载 coding agent 的元应用（meta app）：agent 可以改写它内部的每一个应用，也能重新打包并重新签名它自己。

它不是某个 agent。它是让 agent 变得可编辑、也让这个 app 本身变得可编辑的那个东西。

---

# 面向使用者 / For users

## 你会得到什么

装一个 APK，就得到一个可用的终端、几个 coding agent、一个文件管理器，以及一个沙箱 —— 全在手机上，都不需要root，也不需要电脑。

| 你想 | Polyquine 给你 |
|---|---|
| 在手机上跑 **DeepSeek Harness**（`dsh`）、`opencode`、`pi`、`hermes` | 一个宿主装下全部，外加一个通用终端（`tui`） |
| 给 agent 一个真正的 Linux shell | proot + Debian bookworm-slim，首次使用时下载约 28 MB |
| 让 agent 修它自己的运行环境 | 那些 agent **本身就是 app**，agent 可以改它们 |
| 让 agent 碰屏幕 | 点击、滑动、层级树、虚拟屏 —— 都是 CLI 命令 |
| 装坏了还能救回来 | 这个 app 能在设备上重建并重签它自己的 APK |

## 与众不同之处

| # | 不同之处 | 为什么重要 |
|---|---|---|
| 1 | **多个 agent，一个宿主** —— dsh、opencode、pi、hermes，外加一个终端 | 不用为每个 agent 发版；新 agent 是**一个 app**，不是重新编译 |
| 2 | **agent 能改自己运行其上的 app** —— 所有 UI 都是 JS 源码 | 18 个 app，全部可在 `files/polyapps/` 里改写 |
| 3 | **Rhino 直接调 Java** —— 原生控件、`Parcel`、`Binder`；已有 Maven SDK 无需重建即可加载 | 无需 JNI、无需代码生成、无需桥接层 |
| 4 | **四种 Android 组件全都可脚本化** —— Activity / Service / Provider / Receiver | 是真能力，不只是画个界面 |
| 5 | **应用能给自己重打包、重新签名** | 合并 split、改 manifest、创建或导入签名身份、V1+V2+V3 |
| 6 | **沙箱是一个可替换的 app** —— proot + Debian 是 JS | 3141 行；Kotlin 对它有 **0** 行可执行引用 |
| 7 | **两套渲染引擎并存** —— Hummer 声明式 / Rhino 命令式 | 由 app 的一个 JSON 字段决定 |
| 8 | **Shizuku 特权可以触达本 app 之外** | 操作自身沙箱以外的东西 |
| 9 | **从脚本控制屏幕** | 点击、层级树、虚拟屏、多屏 |
| 10 | **基础声明刻意做到极小** | 3 个权限、9 个组件 |
| 11 | **每个能力同时是一条 CLI，给沙箱内的 agent 用** | 8 条命令在 `PATH` 上，自动安装 |

第 2、4、5、6 条是结构上真正少见的部分：它们合在一起意味着**agent 可以改变「运行它自己的那个东西」**，而改坏了也能恢复 —— 因为这个 app 能重新构建出自己的一份副本。

**已有的 SDK 也不需要重建。** `dexify` 在设备上把 jar 转成 dex，于是一个库可以在没有桌面、也不加 Gradle 依赖的
情况下装进某个 app。边界是刻意的：它不读 POM、也不下载任何东西 —— 调用方给 jar 列表，因为解析版本和传递依赖属于提要求的那个人。手机上端到端实测：从 Maven Central 取 OkHttp 4.12 + okio 3.6 + kotlin-stdlib 1.9.24，转成 3 个 dex（1402 个类），加载后 `GET https://example.com` 返回 **200**。带原生库的 jar 会被拒绝，而不是静默装一半 —— 那种要走 `apkmodifier`，让 `.so` 落进 `lib/<abi>/`，由平台正常解析。

**重签名需要密钥，所以这个 app 能自己造一个、也能接管已有的一个。** `apkmodifier keystore` 覆盖三种起点：
`create` 造一个新身份；`import` 接管你已有的私钥（PEM/DER、PKCS#8 或 PKCS#1，RSA 私钥可从中恢复公钥部分）；`rekey` 把已有 keystore 重新封装 —— 也包括从 BKS/JKS 里取出条目，那是 `apksig` 读不了的格式。提供匹配的证书是有意义的：签名是**一对**，只有用原证书签出的 APK 才能替换已安装的 app；不提供时它会如实回 `"selfSigned":true`，而不是暗示结果可互换。

## 你需要什么

- **arm64 设备。** proot 二进制只有 aarch64。
- **Android 8 或更新。** `targetSdk` 刻意保持在 28：Android 10 起 app 私有目录是 `noexec`，proot 无法`forkAndExec`。
- **不需要 root。** 部分可选能力（屏幕控制、虚拟屏）用 [Shizuku](https://shizuku.rikka.app/)，它是普通app，不是 root。
- **首次启动沙箱时下载约 28 MB** 的 rootfs。其余都随 APK 一起。
  
## 安装

自己构建（见下文）再装 APK：

```
adb install app/build/outputs/apk/debug/app-debug.apk
```

首次启动会把内置 app 解压到 `files/polyapps/`，首页会列出来。点 **Start DSH** 就能拿到 shell。

部分设备会用「未知来源」弹窗挡住 `adb install`；`tools/install-apk.ps1` 处理这种情况，`AGENTS.md` 里写了是哪些设备、以及为什么。

---

# 面向 GitHub 访客 / For GitHub visitors

## 里面有什么

**Kotlin** 负责解包 app、承载两套 JS 引擎、解析依赖 —— 它不认识任何一个 app 的名字。**其余都是数据：**

```
┌──────────────────────────────────────────────────────┐
│  Polyquine (Kotlin：解包、引擎、依赖解析 —— 不认识任何  │
│  app 的名字)                                          │
├──────────────────────────────────────────────────────┤
│  18 个 app —— 全是 JS 源码，都可被 agent 改写         │
│    home / 文件管理器 / agent 宿主 / tui / 沙箱        │
└──────────────────────────────────────────────────────┘
```

**Agent 宿主** —— `dsh`（DeepSeek Harness）、`opencode`、`pi`、`hermes`（各自是那个 agent 的 WebView 宿主），以及 `tui`
（通用终端：内嵌 xterm.js 渲染真 PTY）。`pi` 负责装它的 agent 再交给 `tui` 跑，因为 TUI 需要终端模拟器而不是 WebView。

**系统本身** —— `home`（就是启动器，不作为可加载应用列出）、`proot`（沙箱运行时，无 UI）、`webkit` 与
`filetransfer`（库，向别人提供 `WebViewHelper` 与文件传输）。

**文件管理器** —— `filemanager`（Hummer 声明式 UI，SAF 导入导出、文本编辑）与 `nativefm`（原生控件，
`ListView` + 脚本写的 `BaseAdapter`）。

**设备能力** —— `shizuku`（以 Shizuku 特权跑命令）、`screenops`（按 id 在任意屏上点击/滑动/输入/截图/读树）、
`virtdisp`（虚拟屏，外加悬浮预览）、`clipboard`（写入与粘贴，刻意永不读回）、`webviews`（隐形 WebView，暴露成 CDP 端点）、`dexify`（设备上把 jar 转 dex，于是一个已有 SDK 无需重建即可加载）、`apkmodifier`（自修改：合并 split、改 manifest、创建或导入签名身份、V1+V2+V3 签名）。

共 18 个有 UI 的 app（14 个 Rhino + 4 个 Hummer），另有 4 个 `library: true` 的没有 `index.js`，只向别人提供 `lib/`；`home` 被启动器自己的列表排除。

## 两条主线

- **沙箱**：aarch64 proot + Debian bookworm-slim。宿主把 Node 22 解到持久的 HOME，然后`npm install -g @deepseek-ai/dsh` 再 `dsh web --no-open`，Web UI 在 WebView 里打开。
- **应用系统**：整个 UI 层（含首页）都是 JS 源码，跑在**两套引擎**上。装好之后改 `files/polyapps/` 就够了—— 无需重编 APK。

两者互为前提：agent 在沙箱里工作，而那个沙箱本身就是同一进程里的一个 app。

## 两套引擎

app **自己声明**谁来渲染它 —— `polyapp.json` 里的 `"render"`，由 `HummerAppLoader.buildLaunchIntent()` 读取。
**用哪套引擎是数据，不是代码**：加一个 app 永远不碰 Kotlin。

- `hummerapp-src/` → **Hummer 声明式页面**，由 `HummerPageActivity` 渲染。适合常规 UI。
- `rhinoapp-src/` → **Rhino 命令式脚本**，由 `ScriptedActivity` 运行，从 `Packages.android.widget.*` 直接建原生控件。适合需要原生控件、驱动 WebView 或 PTY —— Hummer 表达不了的东西。

两棵树打进**同一个** `assets/polyapps/*.zip`；目录名在两棵树之间必须唯一。

## 脚本化组件

四种 Android 组件都由 Kotlin proxy 承载，行为写在 JS 里 —— `ScriptedActivity`（21 个回调）、`ScriptedService`（10）、`ScriptedReceiver`（1）、`ScriptedProvider`（14）。**脚本名优先从 Intent 取** ——`extra_script` extra，或形如 `io.github.wangmuy.polyquine.SCRIPT/<name>` 的 action；manifest meta-data 只是回退，所以**加一个脚本不需要 manifest 条目、也不需要重编 APK**。

跨进程双向可用，而且 **Binder 那条路不需要 AIDL**：脚本用`new JavaAdapter(Packages.android.os.Binder, { onTransact: ... })` 建一个，`onTransact` 在 JS 里跑，能读写`Parcel`。细节（含 `JavaAdapter` 双重包装陷阱）见 **[docs/SCRIPTED_COMPONENTS.md](docs/SCRIPTED_COMPONENTS.md)**。

## agent 拿到的 CLI

这些命令是**给沙箱里的 agent 用的** —— 不是给用户，也不是给 `adb`。在 proot 环境里工作的 agent 默认只有一个shell，它没有任何办法知道这个 app 能控制显示屏、驱动 WebView、或者重签 APK。所以每个能力都附带一条命令，由 `polyquine-clis` 统一装进 `/usr/local/bin`，于是它们在 `PATH` 上：

```
apkmodifier   改并重签这个 APK          screenops          点击 / 滑动 / 输入 / 截图 / 层级树
clipboard     写入和粘贴                virtdisp           建屏、预览其中一块
dexify        设备上把 jar 转 dex       webviews           隐形 WebView，带 CDP 端点
rish          以 uid 0 跑任意命令
```

`webviews cdp` 会起一个 perl 转发器（`webviews-cdp-daemon`），把某个 WebView 的 devtools 端点搬到 localhost 的一个 TCP 端口上 —— 因为 app 连不上自己的 devtools socket：从 app 内部 connect 会成功，但对端一个字节都不发就断开。转发器跑在**沙箱内**，而且是前台进程 —— `proot` 会等整棵子孙进程树，所以在沙箱里起的进程活不过启动它的那次调用。它不作为一个命令安装：它需要 `--name` 和 `--app-pid`，而 pid 得先问 app 才知道。实测见 **[docs/WEBVIEW_CDP.md](docs/WEBVIEW_CDP.md)**。

**它解决的是「发现」问题。** 这些脚本随各自的 app 一起装在 `/root/polyapps/<app>/assets/<cli>`，而沙箱的 `$PATH` 上只有 Android 路径 —— 于是这些工具全都能用，也全都看不见。agent 看到的是一个光秃秃的 shell，没有任何理由去怀疑显示屏可以被控制、或者库可以被加上。一个安装器解决了这件事：同一个能力变成一条可达的命令，于是 agent 可以截图、驱动虚拟屏、加一个 Java 库、或者重签这个 app，**而不需要谁先为它加一个工具**。

**真正依赖它们之前，有两件事要知道。** 都是在无 root 的 OPPO / Android 17 上实测发现的。

先在 `proot` app 里打开 **「Android system commands」**。关着时 `/system_ext` 不挂载，某些 ROM 上 `app_process` 会直接链接失败 —— OPPO 实测：

```
CANNOT LINK EXECUTABLE "app_process": library "liboplusplugin.so" not found
```

打开后，沙箱里 `getprop ro.product.model` 能答出 `PKC110`。

有几个 CLI 的实际操作仍需要 **Shizuku**，与走哪条传输无关。`clipboard`、`webviews`、`apkmodifier` 和 `dexify` 通过 unix socket 触达各自的 app，完全不需要特权 —— 在 `rish` 不可用的 OPPO 上实测：`apkmodifier info` 有答，`dexify convert` 把 19936 字节的 jar 在 90 ms 内转成 9232 字节的 dex。`screenops` 不需要特权就能列出显示屏，但 tap / key / capture 需要，因为 `input` 和 `screencap` 要求 `INJECT_EVENTS` 与 shell：
`clipboard`、`webviews`、`apkmodifier` 和 `dexify` 通过 unix socket 触达各自的 app，完全不需要特权 —— 在 `rish` 不可用的 OPPO 上实测：`apkmodifier info` 有答，`dexify convert` 把 19936 字节的 jar 在 90 ms 内转成 9232 字节的 dex。

`screenops` 也能做到，**前提是开启一个无障碍服务**。`input` 和 `screencap` 要求 `INJECT_EVENTS` 与 shell，而这是任何 app 都拿不到的：

```
input     -> SecurityException: ... requires the INJECT_EVENTS permission
screencap -> Failed to take screenshot
```

`AccessibilityService` 不需要它就能截图、点按、滑动、读树和输入。在 **设置 > 无障碍 > Polyquine** 里开一次 —— 没办法用代码开，这是刻意的，因为它能读每一屏。开启后，完全不用 Shizuku：

```
screenops capture --display 0 --out /root/shot.png  -> {"path":"accessibility","width":1080,"height":2376}
screenops tap --display 0 540 1200                  -> {"path":"accessibility","action":"tap"}
```

它唯一做不到的是任意 key code：`dispatchGesture` 发的是触摸路径，不是 `KeyEvent`。`virtdisp` 仍然需要 Shizuku —— 建虚拟屏在 API 层面就是特权操作。

每个 CLI 的具体前提见 **[docs/CLI_FOR_AGENTS.md](docs/CLI_FOR_AGENTS.md)**。

## 沙箱是可替换的

proot + Debian **不是**硬编码在宿主里的能力；它是 `proot` app 提供的一项服务，任何人都可以提供它：

```jsonc
// hummerapp-src/proot/polyapp.json          // rhinoapp-src/pi/polyapp.json
"provides": ["NodeBootstrap", "ProotRuntime", "TarHelper"]    "inject": ["ProotRuntime", "NodeBootstrap"]
```

整个沙箱就是 `hummerapp-src/proot/lib/ProotRuntime.js` —— 跑在 Rhino 里的 **3141 行纯 JS**，用 `Packages.*`直接调 Android。Kotlin 对它有**没有任何代码耦合**：`src/main` 里 22 处提及全在注释中。它要下载的每个来源都是那个文件里的一个常量（`BASE_URL`、`PROOT_URL`、`ROOTFS_URL`），所以镜像慢、链接失效、或者网络需要代理，都是**一次修改，不是一次发版** —— 在设备上改，由 agent 改。发行版本身也只是一个 asset（`rootfstargz`），换掉它不碰构建。

| 可替换为 | 替换掉什么 |
|---|---|
| 真正的容器运行时（若需要 root / 内核特性） | proot 的用户态 `ptrace` 拦截 |
| 另一个 rootfs 或发行版 | Debian bookworm-slim |
| 远程沙箱（SSH / 容器 API） | 本地执行 |
| 不需要 Linux 的轻量环境 | proot 加一份 Debian rootfs |

边界是服务契约：替代者必须提供 `ProotRuntime`（17 个导出：staging、非交互运行、交互会话、路径）。要两套
**不同**的沙箱也是靠再写一个 provider app —— 所有注入 `ProotRuntime` 的使用者共用一份 rootfs，因为路径来自
`getFilesDir()`。

## 依赖：两级声明 + cordis 解析

```json
{
  "dependencies": ["proot", "webkit"],
  "inject": ["ProotRuntime", "WebViewHelper"],
  "provides": ["ProotHelper"]
}
```

`dependencies` 命名 **app**；`inject` / `provides` 命名**服务**（cordis 词汇）。加载顺序由设备自己的
**QuickJS** 上的 **`DependencyResolver`** 算出 —— 依赖闭包变成一张 cordis 插件图，产出
`order` / `pending` / `missing` / `conflicts`。**为什么不用 Rhino**：cordis 的每个 `Context` 就是一个`Proxy`，而 Rhino 停在 ES6；Hummer 本来就有 `libqjs.so`，所以没引入任何原生代码。拼错的依赖名、没人提供的服务、环、或者重复的 `provides`，都会**按名字报出来**；解析器不可用时回退到深度优先遍历，而不是拦住 app 启动。见 **[docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md)**。

## 可扩展性与容错

- app（含 `home`）都是运行时加载的 JS 源码；装好之后改 `files/polyapps/` 就能增改，无需重建。
- 页面专属原生能力写在该 app 的 `page.js` 里；顶层 `native_foo` 会自动注册成 `Native.foo` ——**加一个桥永远不碰 Kotlin**。
- **首页改坏了怎么办**：长按桌面图标 → Start DSH（App Shortcut），绕过首页进入沙箱，再让 agent 修 `home`并重建。

## 架构

```
┌──────────────────────────────────────────────────────────────┐
│  首页 / 各 app（JS，运行时从 files/polyapps 加载）             │
├───────────────────────────┬──────────────────────────────────┤
│ Hummer 引擎（QuickJS）    │ Rhino 引擎（解释执行）            │
│ HummerPageActivity        │ ScriptedActivity                 │
│ 声明式页面                │ 原生控件 / WebView / PTY          │
├───────────────────────────┴──────────────────────────────────┤
│ HummerAppLoader：解包、hash、幂等、选 Activity                 │
│ DependencyResolver：QuickJS 上的 cordis → 加载顺序             │
├──────────────────────────────────────────────────────────────┤
│ proot app（lib/ProotRuntime.js + TarHelper + NodeBootstrap）  │
├──────────────────────────────────────────────────────────────┤
│ aarch64 proot + Debian bookworm-slim（rootfs 按需下载）        │
└──────────────────────────────────────────────────────────────┘
```

沙箱占的是 **app 层**的一格，不是宿主层 —— 这正是它能被替换的结构性原因。名字是同一个想法的两半：
**poly**glot 是因为没有哪个引擎、agent 或沙箱是「主」的；**quine** 是因为 `apkmodifier` 会产出这个 APK
自己的新副本。

---

# 面向开发者 / For developers

## 构建

需要 JDK 17 和 Android SDK（`sdk.dir` 写在 `local.properties`）。

```
gradlew.bat :app:assembleDebug
```

产物：`app/build/outputs/apk/debug/app-debug.apk`。**只有 arm64 设备能跑沙箱。**

两个大资产是预先生成、不入库的，只在升级时才需要重建：

- **proot 与 Debian rootfs**：`bash proot_build/rebuild-proot.sh`（需要 Android NDK + MSYS bash，见[docs/DSH_ASSETS.md](docs/DSH_ASSETS.md)）
- **cordis bundle**：
  ```
  pwsh -File hummerapp-src/cordis/build-cordis-bundle.ps1 -CordisRoot <cordis checkout>
  ```普通构建既不需要 Node 也不需要 esbuild —— bundle 已入库并被拷进 `assets/cordis/`。钉住的上游 commit 在[hummerapp-src/cordis/README.md](hummerapp-src/cordis/README.md)。

## 实现要点

- Maven AAR：`io.github.didi.hummer:hummer:0.4.7`（AndroidX）。
- Hummer 的部分传递依赖只存在于已关停的 JCenter，用的是阿里云镜像。
- `bannerview` 引用了旧 support 库，靠 `android.enableJetifier=true` 重写。
- **`targetSdk` 必须保持 ≤28**：Android 10 起 app 私有目录是 `noexec`，proot 无法 `forkAndExec`。
- app 的 zip 在构建期打包，每个 zip 的 SHA-256 前 16 hex 写进 `BuildConfig.POLYAPPS_HASHES`。
- Rhino 的 `JavaAdapter` 需要把 JVM 字节码转成 dex —— 见 [docs/EXTERNAL_DEX.md](docs/EXTERNAL_DEX.md)。

## 测试

没有 lint / CI 配置。验证靠构建 + 真机（arm64）运行 + logcat，以及真机上的 instrumentation 测试：

```
adb shell am instrument -w io.github.wangmuy.polyquine.test/androidx.test.runner.AndroidJUnitRunner
```

省略 `-e class` 就跑全量（当前 191 例）。`:app:connectedDebugAndroidTest` 在参考机器上因为安装弹窗会失败，所以手动装两个 APK 再跑 `am instrument`。

⚠️ 跑全量期间要定期用 `am start` 把 app 拉回前台 —— 否则 Android 的 cached-app freezer 会冻结进程，表现为**卡死，而不是失败**。

## 文档

| 文档 | 内容 |
|---|---|
| [AGENTS.md](AGENTS.md) | **agent 的坑位清单** —— 易错点、反直觉行为、怎么验证 |
| [docs/CLI_FOR_AGENTS.md](docs/CLI_FOR_AGENTS.md) | **agent 先读的 CLI 参考**，含两种传输方式 |
| [docs/POLYAPPS_FOR_AGENTS.md](docs/POLYAPPS_FOR_AGENTS.md) | **agent 怎么改 polyapps** —— 解压后的目录、编辑与标记、Rhino/Hummer 坑位、CLI |
| [docs/SCREEN_CONTROL.md](docs/SCREEN_CONTROL.md) | 按 id 操作显示屏、虚拟屏、预览浮窗（尺寸、旋转、切换）、读层级树 |
| [docs/SCRIPTED_COMPONENTS.md](docs/SCRIPTED_COMPONENTS.md) | 四种脚本化组件：脚本选择、回调覆盖、跨进程 |
| [docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md) | 两级依赖声明、解析器契约、失败长什么样 |
| [docs/PROOT_RUNTIME.md](docs/PROOT_RUNTIME.md) | 沙箱运行时：staging、PATH、会话回收 |
| [docs/DSH_ASSETS.md](docs/DSH_ASSETS.md) | proot / rootfs 资产怎么构建、为什么 |
| [docs/APP_UPDATES.md](docs/APP_UPDATES.md) | app 更新的语义与本地修改 |
| [docs/APKMODIFIER_APP.md](docs/APKMODIFIER_APP.md) | 自修改 APK 的那个 app |
| [docs/DEXIFY.md](docs/DEXIFY.md) | 在设备上把 jar 转 dex |
| [docs/EXTERNAL_DEX.md](docs/EXTERNAL_DEX.md) | 运行时加载外部 dex |
| [docs/HERMES_APP.md](docs/HERMES_APP.md) | Hermes Agent app：三处 patch，一个根因 |
| [docs/OPENCODE_APP.md](docs/OPENCODE_APP.md) | opencode app 细节 |
| [docs/PI_APP.md](docs/PI_APP.md) | pi 应用：装一次、交给 TUI，以及安装为什么必须自愈 |
| [docs/SHIZUKU_RISH.md](docs/SHIZUKU_RISH.md) | Shizuku / rish 双路径与三条反直觉约束 |
| [docs/FILE_MANAGERS.md](docs/FILE_MANAGERS.md) | 两个文件管理器、分工与共用启发式 |
| [docs/TUI_SESSION.md](docs/TUI_SESSION.md) | 真 PTY + 终端模拟器，为什么两个都要 |
| [docs/WEBVIEW_CDP.md](docs/WEBVIEW_CDP.md) | 用 CDP 驱动 WebView |
| [docs/APP_LOG_CAPTURE.md](docs/APP_LOG_CAPTURE.md) | 在设备上抓本应用 logcat：两个特权层、tag 白名单与 11 条实测坑位 |

## TODO

1. **让依赖诊断变成硬拦截**：`missing` / `conflicts` 目前只报告不执行；攒够真机数据后，再决定是否拒绝启动。
2. **给脚本化组件的调用方加认证**：四个组件都是 `exported=true`（刻意的 —— 否则组件没有存在的理由），但
   **完全没有认证**。要收紧就加一个 signature 级自定义权限，或在 `ComponentScript` 里做脚本白名单。
3. **`Parcel` 编组的辅助层**：在 JS 里写 `onTransact` 已被证明可行，但手读手写 `Parcel` 容易出错且没有编译期
   检查。
4. **按 app 划分脚本权限**：目前所有脚本共用这个 app 的权限。
