# AGENTS.md

**Polyquine**：在设备本地承载任意 coding agent 的 Android 元应用。名字取自 polyglot quine（poly = 引擎/agent 中立，quine = apkmodifier 产出自己 APK 的新副本）。12 个 app 跑在 Hummer / Rhino 两套引擎上，沙箱用 proot + Debian。背景见 `README.md`，依赖模型见 [docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md)。只记录易踩坑或猜错的点。

## 构建 / 运行

- 需要 JDK 17，Android SDK 路径写在未纳入 git 的 `local.properties`（`sdk.dir`）。
- 构建：`gradlew.bat :app:assembleDebug`（本机是 Windows/MSYS bash，用 `.bat`）。产物 `app/build/outputs/apk/debug/app-debug.apk`。
- 安装：`adb install app/build/outputs/apk/debug/app-debug.apk`。
  - **vivo 机器上 `adb install` 会报 `INSTALL_FAILED_ABORTED: User rejected permissions`**，即使设备已解锁。原因是系统弹了 `com.android.packageinstaller/.PackageInterceptActivity`（「未知来源」风险提示，含一个勾选框 + 「继续安装」按钮），**`adb install` 自己不会点它**。锁屏时这个弹窗在后面，ADB 完全没法交互，所以必须**先解锁**。
  - 绕过办法：后台跑 `adb install`，同时用 `uiautomator dump` 找到 CheckBox 与「继续安装」的 bounds 再 `input tap`。**`tools/install-apk.ps1` 是这个流程的现成实现**（`pwsh -File tools/install-apk.ps1 -Apk <路径>`）。**androidTest APK 不需要点弹窗**，装上主 APK 后直接 `adb install -r -t` 即可。
  - `:app:connectedDebugAndroidTest` 内部也走 `adb install`，所以**在这台机器上会失败**（`Failed to install split APK(s)`）。改为手动装两个 APK 后用 `am instrument` 跑：
    ```
    adb shell am instrument -w -r -e class <FQCN> io.github.wangmuy.polyquine.test/androidx.test.runner.AndroidJUnitRunner
    ```
    省略 `-e class` 就是全量。
- 无 lint/CI 配置，验证靠构建 + 真机（arm64）运行 + logcat；另外有真机回归 `gradlew.bat :app:connectedDebugAndroidTest`（当前覆盖 Rhino JavaAdapter 支持，跑在真实 ART 上，JVM 单测覆盖不了）。

## 关键约束（不要动，除非明确要求）

- **`targetSdk 28` 必须保持 ≤28**（`app/build.gradle`）。API 29+ 起 app 私有目录 `noexec`，`ProcessBuilder` 无法 `forkAndExec` 释放到 `files/` 的 proot 二进制（EACCES）。刻意为之。
- `compileSdk 31`，Java/Kotlin 目标 11（为引入 Rhino 从 1.8 提到 11）。
- `android.enableJetifier=true`（`gradle.properties`）：Hummer 传递依赖 `bannerview` 仍引用旧 support 库，靠 jetifier 重写为 AndroidX。删掉会编译失败。
- `settings.gradle` 里加了**阿里云 JCenter 镜像**：Hummer 0.4.7 部分传递依赖（refresh-layout-kernel、bannerview、relinker）只发布在已关停的 JCenter。不要移除该 repo。
- 仅 arm64 设备可运行沙箱（proot 是静态 arm64）。

## 目录/资产的“提交 vs 生成”边界（`.gitignore`）

以下是**构建产物，不提交**，改代码时不要手动编辑或误以为丢失：
- `app/src/main/assets/polyapps/*.zip` —— 由 `app/build.gradle` 在构建时从 **`hummerapp-src/<name>/` 与 `rhinoapp-src/<name>/` 两棵树**打包生成，并把每个 zip 的 SHA-256 前 16 hex 写入 `BuildConfig.POLYAPPS_HASHES`。**改源目录，不要改 zip。**
  - **契约：zip 条目路径相对 app 目录、不带 wrapper**（是 `index.js`，不是 `<name>/index.js`）。`HummerAppLoader` 现在**原样解压**，所以 `lib/Foo.js` 就是 `lib/Foo.js`。以前那段「剥掉首层目录」的逻辑从未真正触发过（打包任务从没产生 wrapper），却要多扫一遍归档（proot 的 28MB rootfs 上代价可观），已删除。`app/build.gradle` 里有 CONTRACT 注释钉住这条不变量。
- `hummerapp-src/proot/assets/proot/proot` 与 `.../rootfstargz` —— 大二进制，由 `proot_build/rebuild-proot.sh` 生成（详见 [docs/DSH_ASSETS.md](docs/DSH_ASSETS.md)）。它们属于 **proot Hummer app**（不再放 `src/main/assets/`）。
  - **`rootfstargz` 声明在 manifest 的 `"stream"` 数组里，不会被解压到 files/。** 它 28MB，解压出来只读一次就丢弃（内容最终变成 `files/proot/rootfs`），所以由 `ProotRuntime` 直接从 APK 内的 zip 条目流式读取（`AssetManager.open("polyapps/proot.zip")` + `ZipInputStream`）。**归档在 APK 的 assets 里、不在 filesDir**——只能经 AssetManager 拿到（写成 `files/polyapps/proot.zip` 会让沙箱 exit 127 且无输出）。
  - 小资产（proot 二进制、bind-mounts.sh、resolv.conf）仍优先用解压后的副本，避免每次启动都做一遍 zip 解压。
- `proot_build/` 下除 `rebuild-proot.sh`、`proot.patch` 外均为可重生成的中间产物。
- `app/src/main/assets/dsh/` 与 `app/src/main/assets/home/` —— **构建生成的 fallback 资产，不提交**（详见下文「生成的 fallback 资产」）。

## Hummer 应用系统（`hummerapp-src/` + `rhinoapp-src/`）

- **两套应用源目录，共用一条打包/提取流水线**：
  - `hummerapp-src/<name>/` —— Hummer 应用，声明式 JS UI，由 `HummerPageActivity` 渲染，入口 `index.js`。
  - `rhinoapp-src/<name>/` —— **Rhino 原生应用**，命令式 JS 直接创建 Android 原生控件，由 `ScriptedActivity` 运行，入口 `index.js`。
  - `app/build.gradle` 把**两棵树打成同一套** `assets/polyapps/*.zip`，所以 `HummerAppLoader` 一视同仁地解压、hash、幂等重解压。**目录名在两棵树之间必须唯一**（目录名就是 app 名），构建时会直接报错而不是让后者静默覆盖前者。
- **哪个引擎渲染由 app 自己声明**：`polyapp.json` 里的 `"render": "rhino"`。`HummerAppLoader.buildLaunchIntent()` 读它并决定启动哪个 Activity，所以**首页不再硬编码 `HummerPageActivity`**，只按名字请求启动。加一个新的 Rhino 应用是纯源码改动，**Kotlin 里不出现任何 app 名**。
  - 取值缺失或无法识别时**回退到 Hummer**（不是 Rhino）。猜错方向的代价不对称：把 Hummer 应用交给 Rhino host，会找不到它期望形状的 `index.js`，表现为**白屏**。
  - 有 `AppRenderModeTest`（7 例）钉住这套约定——它是「约定而非类型」，编译器不会拦。
- **Rhino 原生 UI 写法**（`rhinoapp-src/nativefm/` 是范式，值得先读）：
  - 用 `Packages.android.widget.*` 建控件、`setContentView` 装上去，全部在 JS 里；不需要 Kotlin 控件代码，也**不加 XML 布局**（脚本引用不到不存在的 `R.layout.*`）。
  - `ListView` 要求 `ListAdapter`：用 **`new JavaAdapter(Packages.android.widget.BaseAdapter, {...})`** 提供。**`new` 不能省**——`JavaAdapter` 是构造函数，不带 `new` 调用返回 `undefined` 而不是适配器。
  - 必须覆写 **`isEnabled` 返回 true**：`BaseAdapter` 默认对所有位置返回 false，会让所有行**静默不可点**。
  - 监听器同理：`new JavaAdapter(View.OnClickListener, {onClick: fn})`、`AdapterView.OnItemClickListener` 的 `onItemClick(parent, view, position, id)`。
  - 回调里的 `position`/`id` 是 Java 值，比较/索引用 `Number(position)` 转一下再当数组下标，别直接拿去索引。
  - `java.lang.Math.round` 返回 Java `long`；算像素这类用途用 **JS 的 `Math.round`**，避免依赖 Rhino 的隐式转换。
  - `InputStream.readAllBytes()` 是 **API 33+**，本项目 minSdk 26，要用缓冲循环读。
- 每个应用是一个目录，入口固定为 `index.js`。构建打包成 zip，首次运行由 `HummerAppLoader` 解压到 `files/polyapps/<name>/`。更新/备份语义见 **[docs/APP_UPDATES.md](docs/APP_UPDATES.md)**。
  - **打包任务会清理孤儿 zip**：删掉源目录后重新构建，`app/src/main/assets/polyapps/<name>.zip` 会被自动删除并打印一行日志。否则被删掉的应用会一直留在 APK 里、每次启动还被解压（实际踩过：`agent-example.zip`/`apkmodifier.zip` 残留了很久）。
- Hummer 页面统一由单个 `HummerPageActivity` 渲染，靠 `NavPage.url` 区分：绝对路径 → `renderWithFile`，assets 相对路径（仅 home 的 fallback）→ `renderWithAssets`。没有 mode 标志位。
- **Native 桥接靠约定自动发现**：页面的 `page.js` 里任何顶层 `native_foo` 函数都会被注册成 `Native.foo`（`RhinoHummerPageComponent.register`，会递归原型链）。**没有 per-app 桥接表**，新增桥只改 JS。原先的 `HummerPageActivity.appBridges` map 和 `registerGenericBridges` 都是空实现，已删除。
- **输入框用 Hummer 的 `Input`**（`hummerapp-src/proot/index.js` 是唯一用例）：它是 SDK 全局注入的组件类，**不需要在任何 app 里声明**；`new Input()` 即可，配套的还有 `TextArea`（多行）。
  - 属性：`text`（可读写，读是 `invoke(... 'getText')`）、`placeholder`、`focused`；另有 `type` / `color` / `maxLength` / `returnKeyType` / `textAlign` / `fontSize` 等 setter（见 `com.didi.hummer.component.input.Input` 的 javap 输出）。
  - 这些名字**只能从 AAR 里挖**：SDK 把组件注册脚本作为字符串常量编译进 `com.didi.hummer.register.HummerRegister$$hummer_component`，用 `javap -c` 打印该类的 `// String` 常量才能看到 `__GLOBAL__.Input = Input` 及其属性映射。文档里没有。
  - 真机上它在 uiautomator dump 里就是 `android.widget.EditText`，`text` 属性可直接读到/用于断言；但同一 dump 里 Hummer 的 `Button` 也是 `android.widget.Button`，**按 text 精确匹配**才能选对（我一开始用「包含 Start」的模糊匹配，命中了说明文字里的 "Start"）。
- `home` 应用是启动器本身，`listApps` 会把它排除，不作为可加载子应用列出。
- 长任务（DSH 解压/启动）通过全局回调驱动 JS loading 面板：`onProgressStart` / `onProgressLog` / `onProgressDone(slotName, isSuccess, message)`。这些都定义在 **`hummerapp-src/home/index.js`**，由页面自己调用（Kotlin 侧的三个 `notifyProgress*` 是死代码，已删）。`dsh/page.js` 用 `hummerContext.getJsContext().callFunction('onProgressDone', ...)` 回调过去。
- Hummer 坑：修改样式必须**整体重新赋值 `style` 对象**才会触发 Native `setStyle`；直接改 `style.display` 无效（见 `home/index.js` 的 `overlayStyle`）。
- Hummer 内置 `Navigator` 被 `HummerIntentCreator` 重定向到 `HummerPageActivity`，而非 SDK 自带的 `HummerActivity`（在 `App.kt` 里通过 `DefaultNavigatorAdapter` 装配）。
- home 应用从 `files/` 加载失败时会 fallback 到 `assets/home/index.js`（只回退一次）。**这份 fallback 是构建生成的**（`syncHomeAssets` 从 `hummerapp-src/home/index.js` 拷），**不要手改、也不在 git 里**——见下面「生成的 fallback 资产」。

- **dsh agent 可修改或新增任意 Hummer 应用**：改 `hummerapp-src/<name>/` 下的 JS（新增应用就在 `hummerapp-src/` 下建目录 + `index.js`），重新构建后自动打包并按 hash 重新解压生效。`home`（首页）也是可改的应用；页面专属 Native 能力写在该应用的 `page.js` 里，会自动注册成 `Native.*`，**不需要动 Kotlin**。
- **改坏后的恢复**：若 home 应用改坏导致首页无法进入，可长按桌面图标 → Start DSH（App Shortcut）直接启动 DeepSeek Harness，绕过首页；再用 dsh agent 修复 `hummerapp-src/home/index.js` 后重新构建。

## 沙箱运行时（Rhino 脚本化 + proot）

- **proot 是一个独立的 app**（`hummerapp-src/proot/`）：`lib/ProotRuntime.js`（staging + argv + spawn）、`lib/TarHelper.js`、`lib/NodeBootstrap.js`、`assets/proot/`。宿主**对它零代码耦合**（`src/main` 21 处提及全在注释），所以整个沙箱可被另一个提供同名服务的 app 顶替 —— 见 README。
  - **跨 app 用库：manifest 的两级声明**。`dependencies` 指名 app，`inject`/`provides` 指名服务；顺序由 cordis 解析器给出（[docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md)），失败回退 DFS。两者都把对方 `lib/*.js` 求值进**同一 scope**，最后才是自己的 lib —— 所以 `ProotHelper.js` 能直接用 `ProotRuntime`。同 scope 意味着后加载覆盖先前（可从依赖方覆盖依赖的 helper）。
  - **`HummerAppLoader` 现在原样解压 zip 条目**（不再剥首层目录），所以 `lib/ProotRuntime.js` 就是 `lib/ProotRuntime.js`。历史教训：早期那段「无条件剥第一段」曾把它拍平成 `ProotRuntime.js`，导致跨 app 依赖加载静默失败——契约见 `app/build.gradle` 的 CONTRACT 注释。
  - **`extractZip` 解压前必须 `deleteRecursively()`**：hash 变化会重解，但只写不删，于是**从 zip 里消失的文件会永久留下**——脚本按**文件名**从该目录加载，已删除的 `OldScript.js` 仍可被加载。改 opencode 结构时撞上了：设备残留 `page.js` / `OpenCodeWebViewActivity.js`，全新设备却正常。注意 `.staged` 存 zip hash，**同 hash 不重解**。回归 `HummerAppExtractionTest`，注掉 `deleteRecursively()` 立刻失败。
  - `ScriptedActivity` 找脚本：先按 `extra_app_name`（给了就只看那个 app），没给就**搜索所有已解压 app**（根目录 → `js/`）；显式给 `EXTRA_SCRIPT_DIR` 则钉死那一条路径。**只有走 app 目录这条路才会求值该 app 的 `lib/` 与 `dependencies`**；找不到才 fallback 到 `assets/<DEFAULT_SCRIPTS_ASSET_DIR>/`，那条路**不加载 dependencies**（会打 warn）。历史坑：`extra_app_name` 缺失时曾直接 fallback，于是 `DshWebViewActivity` 看不到 `ProotRuntime`，Start DSH 卡在 "Starting…" 且无任何 proot 输出——**症状极不明显，只表现为「没有输出」**。
- 分层落地三层目录：
  - `files/proot/`：`proot`（可执行）、`rootfs/`（解压的 Debian）、`resolv.conf`、`proot_tmp/`、`bind-mounts.sh`（bind 配置）。
  - `files/proot_home/`：独立 HOME，bind 成 `/root`，存放 `.dsh/.npm/.config` 等用户数据，与可替换的 rootfs 分离。
  - `files/dsh/`：`mobileuifix/`（移动端适配文件）。
- 幂等靠 `.staged` marker + 关键产物检查（proot 存在 + `rootfs/bin/bash` 可执行）。若 bash 缺执行位会删除重解。每次启动都会重新 `setExecutable` proot 以对抗 exec 位被清。
- `assets/proot/bind-mounts.sh` 定义 bind-mount（Rhino **只解析 `BIND=(...)` 数组**）；占位符 `{{HOME}}`/`{{RESOLV}}`/`{{APPS}}`（后者挂 `/root/polyapps`，**源不存在则整条跳过**，否则 proot 拒绝整条命令）。**此文件每次启动都重新 stage**——它曾只在首次解压时写，改动永远到不了已 staged 的设备。
- `hummerapp-src/dsh/startDsh.sh`（生成到 `assets/dsh/startDsh.sh`，在沙箱内跑：`npm install -g @deepseek-ai/dsh` + `dsh web --no-open`）。
  - **Node 由宿主侧准备，不再靠 apt**：**`proot/lib/NodeBootstrap.js`**（原本在 dsh，已搬到 proot——见下）下载 `node-v22.23.2-linux-arm64.tar.gz` 并解压到**持久 HOME** 的 `node/`（沙箱内即 `/root/node`）。原来的 `apt-get update && apt-get install -y curl xz-utils` + curl + tar 已删除：rootfs 里只有 `liblzma.so.5`（库，不是 `xz` 命令），那两个包纯粹为了解压一次 Node 而装。
  - **NodeBootstrap 住在 `proot` app 里，不在 dsh**：pi 也需要同一个 Node 运行时，而 pi 与 DSH 毫无关系。放在 dsh 里会迫使 `pi` 依赖 `dsh`，把两个无关工具通过一份 Node 安装耦在一起。放在 proot 里则两边都只是用自己已有的 `dependencies: ["proot"]`。dsh 的 `ProotHelper.js` 仍然直接引用 `NodeBootstrap.*`，因为同 scope 求值。
  - **`/root/node/bin` 在基础 guest PATH 里**（`GUEST_PATH_NODE`），不只是某个启动脚本里 `export`。原因有两个：npm 装的 launcher 是 `#!/usr/bin/env node` 脚本，**用绝对路径调用也仍然需要 `node` 能被解析**；而且用户在提示符下敲 `pi` 需要那个目录**本身在 PATH 上**。目录不存在时只是被跳过，无副作用。
  - **必须用 `.tar.gz`，不能用 `.tar.xz`**：Node 两种都发布，但 **XZ 在这里不可用**——`commons-compress` 有 `XZCompressorInputStream`（看着能用），实际委托给 `org.tukaani:xz`，那是**可选依赖、不在 classpath 上**，一解压就 `NoClassDefFoundError`（已用精确的 runtime classpath 在 JVM 上验证）。gzip 是 JDK 自带的，所以选 `.tar.gz` 就等于零新依赖。
  - 解压位于 `files/proot_home/node/` 而**不是 rootfs**：rootfs 是可替换的（`bin/bash` 丢执行位就会被删掉重解），装在里面会跟着丢。`targetSdk 28` 保证 `files/` 可执行，所以 `/root/node/bin/node` 能在沙箱里跑。
  - 解压实现了 `tar --strip-components=1`、还原执行位（**只还原执行位**，写位保持宽松，否则 `npm install -g` 会失败）、重建符号链接（`bin/npm`/`bin/npx` 是指向 `lib/node_modules/` 的软链，缺了就用不了 npm）。
  - 下载先写 `.part` 再改名，中断的传输不会被当成有效缓存；`.node_ready` 标记 + 可执行性检查共同决定是否需要重新 bootstrap。
- **`NetworkOnMainThreadException` 陷阱**：`ProotHelper.start` 是在 `onCreate` 里调的（主线程），任何网络操作都会抛这个。`ProotRuntime.start` 因此有第 5 个参数 `beforeStart`，它在 **worker 线程内部**执行——需要联网/耗时的准备工作放这里，别放在 `start` 外面。
- **`ProotRuntime.runOnce(ctx, purpose, script, onLine)`**：与 `start()` **并列**的一次性执行入口，用于「装个东西」这类任务（目前只有 pi 安装用）。
  - **为什么不能复用 `start()`**：`start()` 是**进程级单例**——有沙箱在跑时再调会打 `sandbox already running; start() ignored` 然后**什么都不做**。对 DSH 服务器是对的（只能起一个、复用），对安装器是错的：它必须**无论有没有服务器在跑都能执行**、**不能被静默跳过**、也**不能干扰**正在跑的进程。
  - `runOnce` 自己 `spawn` 一个短命 proot 进程，**不碰 `SingletonRegistry`**，`PROOT_TMP_DIR` 用 `proot_tmp/once-<purpose>/` 独立目录（proot 会在里面暂存 loader 文件，两个进程共用会打架，而 `runOnce` 恰恰设计成可与托管沙箱并存）。
  - **`script` 是一整段 shell 脚本**（以 `bash -lc <script>` 运行），**不要传 argv 数组**：传数组会走 `joinCommand`，把整行**再引号化一次**，bash 就把它当成一个巨大的命令名，报 `line 1: export PATH=...: No such file or directory`。argv 边界本身就是引号。

### pi 应用（`rhinoapp-src/pi/`）

pi（https://github.com/earendil-works/pi）是 Node CLI（npm 包 `@earendil-works/pi-coding-agent`，bin 名 `pi`，要求 **Node >= 22.19**，沙箱里的 v22.23.2 满足），**是 TUI**。所以这个应用**不自己渲染**：它负责「装一次」+「交给 tui app 跑」，因为 TUI 必须由真终端模拟器渲染（见上一节）。真机实测 pi 1.3.0 的 TUI 在 `script -qfec` 下正常绘制（954 个转义序列 / 3814 字节），并且它自己会下载 `fd`/`ripgrep` 到 `/root/.pi/agent/bin/`。

- **`dependencies: ["proot"]`，故意不依赖 dsh**：pi 与 DSH 毫无关系，依赖 dsh 会把两个无关工具通过一份 Node 安装耦在一起。Node 运行时来自 proot app 的 `NodeBootstrap`，两边各自用已有的 proot 依赖即可。
- **安装只跑一次**：靠 `proot_home/.pi_installed` 标记，内容是**包 spec**（不是时间戳），所以改 `PACKAGE` 会重新安装而不是静默留着旧版本。标记**只在验证过 `node/bin/pi` 存在之后**才写——否则一次中断会在坏树上留下标记，之后永远不修。
- **安装必须能自愈（`rm -f /root/node/bin/pi` 是必需的）**：`npm install -g` 把 `pi` 建为**属于 root 的软链**（沙箱内是 fake root）。若安装中断（断网/被杀），**软链还在而包目录没了**，npm 会拒绝覆盖：

  ```
  npm error code EEXIST: file already exists
  npm error path /root/node/bin/pi
  ```

  更麻烦的是**宿主删不掉它**：以 app 的 uid `unlink` 会 `Permission denied`（文件属于 root，app 是 untrusted_app）。**只有 proot 内部（fake root）能删**。所以自愈命令必须写在安装脚本里，否则一次断网就让用户**永久卡住**。
- **loading view 是原生控件**：装 Node + 装 pi 都是分钟级网络操作，所以界面显示标题、进度条和**实时滚动的 npm 输出**（按帧合并刷新，否则 npm 的输出速度会让布局卡住）。所有网络工作都在**后台线程**（`NetworkOnMainThreadException`），只有视图更新和最后的 `startActivity` 用 `runOnUiThread`。
- **坑：Android 的 cached-app freezer**（详见下文「跑全量测试时注意」）：`am instrument` 把进程切到后台后会变成 `do_freezer_trap`，分钟级的下载/解压**在半路被冻结**（两次停在 8MB/54MB 与解压 4000 文件处）。不是代码 bug，但解释了「手动跑通、脚本跑不通」。真机前台 Activity 不受影响——**别把长安装放在会被切后台的路径里**。

### TUI 显示（`rhinoapp-src/tui/` + `ProotRuntime.startInteractive`）

**结论：TUI 必须用「真 PTY + 终端模拟器」渲染，不能自己渲染文本。**

TUI 不是打印文本，而是发终端控制指令。设备上实测一次全屏重绘是 **46 字节、0 个换行**：

```
033[?1049h  切备用屏   033[2J  清屏   033[1;1H  定位到 1 行 1 列
"Hello"
033[3;5H    定位到 3 行 5 列        033[?1049l  退出备用屏
```

这些字节里**没有任何「第 3 行第 5 列」的信息**——位置**就是**那条转义序列本身。把它解释成字符网格就是终端模拟器，所以 `tui` app 内嵌了 xterm.js（`assets/vendor/`，离线自包含，无网络依赖）。

- **`ProotRuntime.startInteractive(ctx, id, command, onBytes, onExit, {cols, rows})`** 是与 `start()` **并列**的入口，不是它的参数（`id` 是调用方给的会话名，见下节「交互会话的生命周期」）。原因很具体：`start()` 是行导向的（给 DSH 日志面板用），而 TUI 会以两种方式打破它——实测 46 字节重绘的 `readLine()` 行数是 **0**（永远不返回，屏幕全空），且它会**吞掉 CR**，而 CR 正是进度条重绘所依赖的。这条路径发**原始字节**并接受 **stdin**。
- **PTY 由 `script -qfec` 提供**（rootfs 里有 util-linux 版 `script`）。`-f` 每次写后 flush——**少了它按键回显会缓冲到退出，shell 看起来像卡死**；`-q` 去掉 banner；`-e` 透传子进程退出码。Android 的 `/dev/ptmx` 是 `crw-rw-rw-`，`/dev` 已 bind 进沙箱，所以能分配。
- **中途 resize 靠控制 FIFO**：`script` 持有 PTY 且没有 resize API，而 PTY **初始窗口是 0x0**——TUI 问 `TIOCGWINSZ` 拿到 0 就什么都不画。所以会话内跑一个 FIFO 读循环，宿主写 `ROWS COLS` 进去，它执行 `stty rows R cols C < /dev/tty`（等价于真终端的 SIGWINCH）。实测 `initial=10 20 → final=30 90`。
- **FIFO 必须用 guest 路径**（`/root/.ptyctl-<marker>`，名字取自**进程级唯一**的 session marker 而非 session id，否则同 id 的第二个会话会把第一个的 FIFO 换成新 inode，让它的 resize 永久失效）。传宿主路径（`/data/user/0/...`）给 `script -c` 会**静默失败**：`script -c` 在 proot **内部**执行，那个路径在 guest 里不存在，于是 `mkfifo` 失败、读者读不到东西、之后每次 resize 都被丢掉。我用这个坑排查了好几轮。
- **`write()` 里的 `s(text)` 是必需的**：JS 拼接出的字符串是 Rhino `ConsString`，**没有 `getBytes`**（报「找不到函数 getBytes」）。这是本项目反复踩的同一个坑。
- **`addJavascriptInterface` 不可用**：它要求方法带 `@JavascriptInterface` 注解，而 Rhino 的 `ClassFileWriter` **完全没有注解能力**，所以 JavaAdapter 生成的方法不可能带。页面→宿主的输入改走 **`WebChromeClient.onConsoleMessage`**（普通方法覆写，已实测可用）。页面用 `console.log` + 前缀回传（`TUIIN:` 按键、`TUISZ:` 尺寸、`TUIRD` 就绪）。
- **`onConsoleMessage` 一个 JS 函数会被绑到它的*所有*重载上**——**JavaAdapter 是按方法名覆写的，不是按签名**。源码里就是 `if (isAbstractMethod || functionNames.containsKey(methodName))`。所以平台声明的两个重载 `(String,int,String)` 和 `(ConsoleMessage)` **都会调用同一个 JS 函数体**，脚本内部必须自己分辨收到了哪个（和 `shouldOverrideUrlLoading` 处理 `WebResourceRequest` / `String` 是同一个套路）。
    - **踩过的坑**：我最初写成 3 参数形式，而**现代 Chromium 调的是 `ConsoleMessage` 重载**，于是回调「编译通过、正常运行、**永不触发**」。误导性强的是页面消息**在 logcat 里看得见**，app 却收不到。正确的是按名字绑定、自己分辨重载：先判 `arg1 instanceof Packages.android.webkit.ConsoleMessage`。
- **guest 里必须设 `TERM`**（`buildInnerCommand` 里做，且尊重调用方已有的值）：TUI 靠它去查终端能力库（ncurses terminfo），**没设就退化成 `dumb`**——没有颜色、没有光标定位，或者干脆拒启动。用 `xterm-256color`，因为客户端确实就是 xterm.js 实例（见 `tui` app 的 `assets/vendor/`），并声明常见的 256 色能力。这是实测 pi 的 TUI 时发现的：我的探针脚本显式 `export TERM=xterm-256color` 才画出界面，而生产路径当时**根本没设**。

### opencode 应用（`rhinoapp-src/opencode/`）

**rhino 应用**：`index.js` 就是 WebView host（`render: "rhino"`），首页点 Load **直接进入**、没有中间页（中间页是返回栈的额外一层，退出会落在它上面、回首页要按两次 Back，与 pi 那个已修的 bug 同类）。完整细节见 **[docs/OPENCODE_APP.md](docs/OPENCODE_APP.md)**：它是 Bun 编译的原生 ELF（185 MB）、安装**必须允许** lifecycle scripts、**就绪行在 stderr**（照抄 dsh 的 `!isError` 会永远匹配不上）、端口必须钉死，以及多服务器 `slot` 与 `index.js` 的 `dumpPageState()` 验证法。

### shizuku 应用（`rhinoapp-src/shizuku/`）

以 Shizuku 特权跑命令给沙箱 agent（`rish -c '<cmd>'`）。**`rish` 是双路径的**（binder bridge 优先，回退广播），细节见 **[docs/SHIZUKU_RISH.md](docs/SHIZUKU_RISH.md)**。三条最反直觉：dex 必须 `chmod 400`；**绝不能设 `LD_LIBRARY_PATH`**（segfault 139）；proot 的 `-0` 让 `[ -w ]` 说谎。

### 屏幕控制（`rhinoapp-src/screenops/` + `rhinoapp-src/virtdisp/`）

`screenops` 按 id 操作任意 display，`virtdisp` 建/销虚拟屏并读树（需特权）。详见 **[docs/SCREEN_CONTROL.md](docs/SCREEN_CONTROL.md)**、参考实现索引 **[REFERENCE.md](REFERENCE.md)**。七条最反直觉：

- **display id 用字符串**：token 19 位，超出 `Number.MAX_SAFE_INTEGER`。
- **`screencap -d` 要 unique id，`input -d` 要逻辑 id**。
- **`bindUserService` 回调在主线程**：`onCreate` 等 latch 必超时。
- **service 不能写 `android:process`**：Shizuku 自己起进程，写了不回调。
- **读虚拟屏的树，关键是 `setServiceInfo(FLAG_RETRIEVE_INTERACTIVE_WINDOWS)`**（缺了 map 为空），需 `connectWithTimeout`。**构造器私有或公开都行**。
- **`handler.js` 的 `JavaAdapter` 要先装 loader**：跑在 Shizuku UserService（`app_process` 起），**不跑 `App.onCreate`**，且 `Class.forName(name)` 走 **boot** loader —— 必须显式传 `app.getClassLoader()` 才能装 `DexGeneratedClassLoader`。另有 `toString` 必须实现、`TimerTask` 不能多包一层（D7.8）。
- **`virtdisp tree` 能读几个窗口取决于窗口模式**：fullscreen 只 1 个（被覆盖的读不到）；**freeform 有 2 个、后台的也能读**（需 `enable_freeform_support=1`，CLI `--windowing-mode 5`）。split(3/4) 无效果。
- **两个 CLI 的 `--help` 走 stdout、必须 LF 行尾**（CR 让 shebang 变 `/system/bin/sh\r`，死于 `bad interpreter`）。**`screenops tree` 对非默认屏委托 virtdisp**，委托是**探测不是依赖**，**故权限按命令查**。回归 `ScreenControlCliTest`。
- **`UiAutomation` 全设备独占**：残留实例让后续读取报 `not connected`。
- **keep-awake 只在屏自成一组时做**：否则 poke 会让用户主屏也不灭；`displayGroupId` 读不到时按建屏 flag 判断。旋转用 `wm user-rotation -d <id> lock <n>`，受理后可能被丢弃，需重发。

### apkmodifier 应用（`rhinoapp-src/apkmodifier/`）

自修改 / 重打包自己 APK：合并 split、读写 AndroidManifest.xml、V1+V2+V3 签名。旧分支靠 `java.libraries` + `externalDex` + 第二个 Activity 回传；本分支 Rhino 直接 `Packages.com.reandroid.*`，只有一个 `index.js`。三条踩坑（rhino 应用**没有** `View`/`Text`、视图**只能主线程**改、错误处理**不能假设 Java `Throwable`**）见 **[docs/APKMODIFIER_APP.md](docs/APKMODIFIER_APP.md)**；两个库以**独立 dex 运行时加载**，见下条。

### 运行时加载外部 dex（`ExternalDexLoader`）

**默认仍是普通 Gradle 依赖**（`implementation` 编进主 dex，`Packages.*` 直接可达）。例外：库以独立 `.dex` 存在、运行时装进 Rhino —— app 专用的库可不占主 dex，也是**为「下载 dex 再加载」预演**（dex 来源对加载器无关）。**细节见 [docs/EXTERNAL_DEX.md](docs/EXTERNAL_DEX.md)**，摘要：
支点（**读 Rhino 字节码**）：`Packages.*` 经 `Context.getApplicationClassLoader()` 解析，故在 Context 上装 `DexClassLoader` 即可；用 per-context 的 `setApplicationClassLoader`（factory 的 `initApplicationClassLoader` **只能调一次**）。踩过的坑：

- 只装在「加载脚本」的 Context 上**不够**：同线程两次 `Context.enter()` 是**不同对象**，之后**调用脚本函数**的 Context 没 loader，`Packages.X` 退化成惰性 `JavaPackage`，报 `[JavaPackage ...] 不是函数`（**类名是对的，唯一线索是外壳**）。与 `SecurityController` 同一陷阱 → 同样靠 `RhinoContextFactory.onContextCreated` 给每个 Context 装；回归 `ExternalDexLoaderTest`（5 例），注掉那次调用 **2 例立刻失败**。
- **`d8` 只转类、不转资源**：ARSCLib 靠 `getResourceAsStream` 读自身 jar 里的 framework APK，丢了报 `No resource found for version: 0`。构建把非 class 条目复制到 `dex/resources/` 并**追加到 `DexPathList` 路径**；该目录所有 dex 共用，**不能每库各清一遍**。
- `filesDir` 与 `codeCacheDir` **都能加载**。`Class.forName` **仍找不到**这些类（走 boot 加载器）。
- 构建侧**必须在配置期生成**（打包循环是配置期代码，做成 task 会**静默**打出不含 dex 的 zip），故读不到 `android.sdkDirectory`。

### 交互会话的生命周期（`startInteractive` 的 id 与杀树）

**历史 bug：反复进出 TUI 会无上限累积沙箱进程**（实测 4 次进出留下 4 棵进程树，且都用同一个 `/root/.ptyctl-1`）。三个缺陷叠加：

1. **会话状态放闭包里**（`var interactiveSessions = {}` + 自增计数器）：`ProotRuntime` 是 `(function(){...})()`，每次 Activity 重建都重新求值，于是 map 全新、计数器归 0，第二棵树又叫 `1`。而 `ScriptedActivity.onDestroy` 会 `executor.close()` 把 `scope = null`，旧状态彻底不可达。
2. **自增 id 无法表达「同一会话」**：转屏/返回再进来语义上是同一 TUI，但新 id 让 `rm -f /root/.ptyctl-1; mkfifo /root/.ptyctl-1` 把上一棵树的控制 FIFO 换成新 inode，它的 resize 读循环挂在旧 inode 上，此后永久失效（串扰比泄漏更隐蔽）。
3. **`destroy()` 杀不掉东西**：它是 SIGTERM 而 proot 会忽略——实测 `kill -15 <proot>` 之后 proot 仍存活，所以 `stop()` 与 `close(false)` 一直只是删注册项。

**修法（`startInteractive(ctx, id, ...)`）：**

- **id 由调用方给**（`"tui"`），是注册表的键。注册表用 `SingletonRegistry`（`proot-session:<id>`），它是**进程级**的，跨 scope、跨 Activity 存活。`start()` 早就是这么做的（`RUNTIME_KEY`），`startInteractive` 之前是**退化**了。
- **只注册 Java 侧状态**（`Process`、`OutputStream`、FIFO 路径）。`onBytes`/`onExit` 是**故意不注册**的：它们属于创建它们的 scope，scope 一关就死，存起来只会诱使别人调用死 scope（静默无效）。
- **同 id 重复启动 = 先结束旧的再起新的**。真正的「重连」做不到：旧回调已死、xterm 屏幕也随 WebView 重建丢失，所以诚实的做法就是换新的。
- **`isSessionRunning` 必须把「已注册但还没 spawn」算在运行**（`p == null || p.isAlive()`）：`state` 同步注册而 `state.process` 由 worker 稍后填，中间窗口里按 `process != null` 判断会认为「没在跑」，于是又起一棵。竞态是回归测试抓出来的（残留 6 个进程），已变异验证。
- **detach 必须保留注册**（`detachSession`）：`tui/index.js` 每次 `onDestroy` 都 detach（转屏不该杀 TUI），删掉注册等于宣称「没在跑」，下次进来又起一棵——这正是第一次修复后泄漏仍在的原因（marker 实测 `tui-1..tui-4`）。进程退出时由 worker 移除。
- **杀树：EOF 优先，marker 扫描兜底。** 关闭会话的 stdin 就是给子进程 EOF，实测 proot+script+bash **整棵树瞬间干净退出**，且不需要任何 pid 发现。兜底用 `android.os.Process.sendSignal(pid, SIGKILL)` 扫描 `/proc/<pid>/environ`。
  - **marker 必须是环境变量，不能放 argv**：`bash -i` 的 argv 就是 `["/bin/bash","-i"]`，放 inner command 里只会出现在 proot/script 的 argv 中，**扫不到 shell 本身**（实测），于是「杀掉」只杀包装层、把终端留在原地。环境变量**每个后代都继承**（实测 proot/script/bash 的 `/proc/<pid>/environ` 里都可见）。
  - **`Process.pid()` 不可用**：它**不在**平台的 API 数据库里（`api-versions.xml` 里 `java/lang/Process` 只有 destroy/destroyForcibly[26]/exitValue/三个 stream/isAlive[26]/waitFor），所以 Rhino **问不到 pid**，只能靠扫描。
  - `/proc/<pid>/task/<pid>/children` **在这台内核上不存在**（实测），所以是直接读 `/proc/<pid>/environ`。
- **实测验证**：4 次「进入 → 返回」稳定在 **1 棵树**（修复前 4 棵）；结束会话后 `APP_PROOT_COUNT=0`，**零残留**。回归测试 `ProotSessionRegistryTest`（5 例）钉住「跨 scope 可见」「同 id 替换而非累积」「detach 后仍算在跑」「marker 是环境变量」；**变异验证**：把 `isSessionRunning` 还原成有竞态的写法，测试立刻失败（残留 6 个进程）。

⚠️ **跑全量测试时注意 cached-app freezer**：`am instrument` 会把进程切到后台，长跑时进程状态变成 **`do_freezer_trap`**（整个进程被冻结），表现为**卡死**而不是失败。实测 `WebViewHelperJsTest` 单独跑 8/8 通过（1.5s），但混在全量里会卡在 `scriptedClientReceivesCallbacksFromRealPage`。**解决办法是跑测试时用 `am start` 周期性把 app 拉回前台**（全量 92 例）。别把这个卡死当成代码 bug 去查。
- **验证**：`tools/probe-interactive.sh` 从 shell 驱动**完全相同**的 proot+script 调用并检查真实回复（7/7）：无换行输出到达、裸 CR 存活、转义序列原样、`GOTREPLY=[PAYLOAD]`、交互式 bash 真的执行了命令、初始/中途尺寸都对。
- **`ProotInteractiveTest` 只覆盖输出那一半**。它**故意**不去驱动 `write`/`resize`：从测试里驱动需要「在另一个 Rhino context 里调用某 context 创建的 JS 函数」，实测会**静默无效然后卡住**。生产代码不会跨这个边界（`onCreate` 调用后立即返回，回调到来时栈上没有 JS），行为由上面的 shell 探针直接覆盖。
  - **跨 context 调用本身没问题**，卡住的是同 scope 并发；根因见下条。
- `WebViewHelper` 已挪到新的 **library-only app `webkit`**（manifest 里 `"library": true`）。dsh 和 tui 都要用它，而两者不该互相依赖。library-only app 没有 `index.js`，所以 `HummerAppLoader` 的幂等检查（`isAppStaged`）对它们跳过入口检查，`listApps` 也不列出它们。
- **Kotlin KDoc 不要写带星号的 glob**：`/*` 开启嵌套块注释，吞掉文件剩余部分，报「Unclosed comment」。

### 脚本化架构（Rhino，interpreted mode）

- 大模型产生的「类 Java」代码用 **Rhino**（`org.mozilla:rhino`）解释执行；Android 上必须 `setInterpretedMode(true)`（不生成 JVM 字节码，ART 无法加载）。Rhino 要求 **minSdk 26**（`compareAndExchange`/invoke-polymorphic，见 #1785，desugar 无法处理）。
- **JavaAdapter / `new Interface({...})` / 继承 Java 类 在 Android 上可用**（已真机验证）：这些形态本来靠 `JavaAdapter.createAdapterCode` 生成 **JVM** 字节码再用 `ClassLoader.defineClass` 加载，ART 加载不了。`DexGeneratedClassLoader` 通过公开 API `Context.setSecurityController` 装上自定义 `SecurityController`，拦截 `JavaAdapter.loadAdapterClass` 拿到的字节码，用 **dalvik-dx** 转成 dex，再反射重建 `BaseDexClassLoader.pathList` 加载 —— **不需要改 Rhino 源码**。
  - 每个 Rhino Context 一个独立 loader。**不能跨 Context 共用一个 loader**：Rhino 的 adapter 类名来自 per-scope 计数器（`adapter1`、`adapter2`…），不同 Context 会重名，同一个 `DexPathList` 上重名会让 ART 解析到先出现的那个 dex，静默返回错误的类（要子类却拿到接口适配器）。
  - **dex 缓存：文件共享、搜索路径 per-instance**。这个区分很关键，而且踩过坑：
    - dex 文件放**共享**的 `codeCache/rhino-dex/`，文件名是**内容寻址**的 `<类名>-<sha256(jvm字节).dex>`。
    - per-instance 的只有 **loader 的搜索路径**（`dexPaths`），不是文件位置。
    - **历史 bug**：目录曾经是 `rhino-dex/<instanceId>/`，于是每个 Context 都拿到全新目录，磁盘缓存**永不命中**——同一个 adapter 被反复 dx 转换。JVM 侧用 3 个 context 实测：旧布局 **3 次转换 / 3 个文件**，改成共享后 **1 次转换 / 1 个文件**。
    - 共享目录**不会**破坏名字唯一性：`adapter1` 在不同 Context 里字节不同 → 哈希不同 → **不同文件**（`adapter1-c5f03b29….dex` vs `adapter1-176b30b9….dex`），各自从自己的搜索路径加载。
    - **为什么跨 Context 能命中**（JVM 探针证实）：adapter 类名写进字节码，`generatedClassSerial` 是实例字段、`ClassCache.get(scope)` 是 per-scope，故两个独立 Context 都叫 `adapter1` 且字节相同（sha `c5f03b297818d3ad`），内容寻址因而命中。
    - 写入走**临时文件 + rename**（`convertToDex` 要几毫秒，并发读者不能看到半截文件）。临时名是 `<输出名>.<instanceId>.<threadId>.tmp`——**两个都要**：per-instance 的 `lock` 只串行化同一个 loader 内的写入，不同 loader 之间不互斥，而两个 loader 可以跑在同一个线程上（每个 `ScriptedActivity` 回调都在主线程上新进一个 Rhino context）。只用 threadId 会撞同一临时路径。8 线程并发实测：0 错误、最终只剩 1 个 dex、0 个残留 `.tmp`。
    - `DexGeneratedClassLoader.pruneCache()`（14 天，`App.onCreate` 调用）清掉旧版本 adapter 的字节码——共享 + 内容寻址意味着它们否则会永久堆积。
    - `rhino-odex/<instanceId>/` **故意保持 per-instance**：ART 的 oat 写在产生它的 loader 旁边，两个 loader 抢同一目录没收益。
    - **测缓存必须先清缓存**：`DexCacheProbeTest` 每个测量用例都先 `clearDexCache()`，并断言**增量**而不是绝对值。`codeCache` 跨测试、跨进程存活，不清的话「afterFirst 里已经有这个 adapter」会让回归断言**在缓存真的坏掉时照样通过**——这是最危险的一类失效测试。
    - **已真机验证**（vivo V2329A / API 36）：`DexCacheProbeTest` 4/4 通过，打印 `dex reuse: afterFirst=1 afterMore=1`（修复前会是 4），并发用例 `failures=0`、`temps=0`。实际布局是 `code_cache/rhino-dex/adapter1-….dex`（**无子目录**）；`rhino-odex/` 下仍有 per-instance 子目录。
  - `defineClass` 必须由 **`DexClassLoader` 实例**作为 `DexPathList` 构造的第一个参数，不能是外层 holder 对象。
  - dx 的 `minSdkVersion` 要设成 `max(24, SDK_INT)`：默认 13 会拒绝「调用默认接口方法」的字节码。
  - **装配点**：`ScriptExecutor` 的三处入口用 `enterContext` 而非裸 `RhinoContext.enter()`（有 `JavaAdapterProductionPathTest` 兜底）。**但光这样不够**——见下面那条（adapter 被 Java 调用时走 Rhino 自己的 `ContextFactory`）。
  - 脚本里回调 Java 时，参数传进来的 Java `String` 是包装对象，`o === 'rhino'` 为 false，要写 `String(o) === 'rhino'`。
  - 真机回归：`:app:connectedDebugAndroidTest`（`JavaAdapterDexTest` 12 例 + `JavaAdapterProductionPathTest` 3 例，共 15 例）。测试自有的辅助类（如被继承的 `ScriptedCounter`）放 `androidTest`，**不要为了测试往 `src/main` 加 API**：androidTest APK 的 ClassLoader 以 app APK 的 ClassLoader 为父，`ScriptExecutor.loadFile(File)` 就是公开入口，够用。
- **Rhino scope 不是线程安全的，而且失败方式是「静默丢写」**（本项目最危险的一个 bug）：
  - 实测：两个线程同时往一个 script 数组 append，**40000 次只落了 33826 次，且不抛任何异常**。更贴近生产的形态（后台日志流 + 主线程偶尔回调）丢了 2200 次里的 1 次。
  - 这不是理论风险：`ProotRuntime` 从**它自己创建的线程**回调 `onLine`/`onBytes`/`onExit`，而主线程同时在跑 tap/lifecycle 的脚本回调——**两个线程进同一个 scope**。
  - 修法：`ScriptExecutor` 里所有入口（`callReturns`/`callFunction`）用一把 **scope 锁**串行化，**读函数和调用必须在同一把锁内**（属性查找本身也是一次 scope 读）。
  - **为什么加锁而不是重构**：我先前「跨 context 调用不可靠」的结论**是错的**——跨 context 同线程调用完全正常，坏的只有**并发**。
  - `ScriptExecutorConcurrencyTest` 钉住产品级保证（12000/12000 精确）；`RhinoScopeConcurrencyTest` / `RhinoScopeProductionShapeTest` **故意**用裸 scope 记录这个 hazard 并证明加锁后计数变精确——它们是那把 `synchronized` 不能被当成多余代码删掉的证据。
- **`DexGeneratedClassLoader.install()` 每次回调都会新建 loader，别让它做文件系统操作**：`install()` 在**每一次 Rhino context entry** 时运行，而它 new 一个 `Controller`，`Controller` 又 new 一个 loader。loader 构造函数里原本有两次 `mkdirs()`，于是**每个脚本回调都做文件系统操作**。线程转储直接抓到了：

  ```
  ScriptExecutor.callReturns  - waiting to lock <0x0d3f16c5> held by thread 23
  "Thread-10" Runnable
    at java.io.File.mkdirs
    at DexGeneratedClassLoader.<init>
  ```

  症状是整套测试跑 **43 分钟**并且卡死。修法：目录改成**首次使用时才创建**（`dexDir` 用 getter、`odexDir` 用 `lazy`），而**每次仍然新建 loader**——因为那层隔离是必需的（一个线程的 Context 会先后承载多个 scope，两个 scope 都把适配器叫 `adapter1` 但字节不同，共用 loader 会让名字解析到先出现的那个 dex）。修完 44 例测试 **4.4 秒**跑完。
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
  - **已全部删除**：`WebViewBridge`、`ProotBridge`、`PRootLoader`、`PRootRuntime`、`TarExtractor`、`FileBridge`。前两个移进 `hummerapp-src/dsh/lib/`，中间三个移进 `hummerapp-src/proot/lib/`，`FileBridge` 移进 `hummerapp-src/filemanager/lib/`。回归测试 `WebViewHelperJsTest`、`ProotHelperJsTest`、`ProotRuntimeJsTest`。
  - 注意 `hummerapp-src/filemanager/lib/FileBridge.js` 与 `rhinoapp-src/nativefm/lib/FileService.js` **不是重复实现**：前者绑定 Hummer 页面（根固定 `filesDir`），后者给 Rhino 用（根可切换、`Path.startsWith` 做元素级包含）。**文本嗅探启发式必须一致**（512 字节找 NUL），否则同一文件两边判断不同。导出一致性、`onActivityResult` 曾整条缺失、以及「别用 `ls /sdcard` 验证」见 **[docs/FILE_MANAGERS.md](docs/FILE_MANAGERS.md)**。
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
- **`page.js`（Hummer/QuickJS 侧）拿不到 Rhino 的宿主对象**：Rhino 的宿主对象只注入 Rhino scope。所以页面里**用 `Packages.*` 直查文件系统**（`dsh/page.js`、`home/page.js` 的 `prootIsStaged()` 就是这么判断沙箱是否已暂存的），不要引用 Rhino 的全局（`ProotRuntime`/`ProotHelper` 等）。要真正跨引擎共享状态得另加 Hummer 桥接。
- **脚本库（`lib/`）**：`ScriptExecutor` 会在求值组件脚本之前，把 `<脚本目录>/lib/*.js`（assets 脚本则是 `assets/dsh/lib/*.js`）按文件名顺序求值进同一个 scope。纯 JS 的业务/工具逻辑放这里，不要新增 Kotlin 桥。**注意同一 app 的组件脚本与页面脚本各用一条链**：`ScriptedActivity` 走 `loadAppScript`，`HummerPageActivity`/`RhinoHummerPageComponent` 也走 `loadAppScript`，两者都能拿到 `lib/` 与 `dependencies`。
- **生成的 fallback 资产（`app/src/main/assets/dsh/` 与 `.../home/`）—— 不要手改，且不在 git 里**：
  - `assets/dsh/` 是**三棵树压平**的结果：`hummerapp-src/dsh/{DshWebViewActivity.js,startDsh.sh}` 放到根、`hummerapp-src/{proot,webkit,dsh}/lib/*.js` 全部**拍平进 `lib/`**（顺序：proot → webkit → dsh，和 `loadAppScript` 的「依赖在前」一致）。**它不只是 dsh 一棵树的拷贝**，改 proot 或 webkit 的 lib 同样会（也必须）重新生成它。
  - 由 `cleanDshAssets`→`syncDshAssets`→`syncDshLibs`（dsh）与 `cleanHomeAssets`→`syncHomeAssets`（home）在 `preBuild` 前完成，**先整目录删除再拷**，所以移动/删除的库不会残留成陈旧资产（残留会让旧全局继续存活）。
  - **已 gitignore**（`.gitignore`），因为它们是产物而非源：以前两边都提交，结果**真的漂移过**——`assets/home/index.js` 停留在 9 月版而源文件 10 月已重写（差 1144 字节），而「哪份生效」取决于构建有没有跑过。取消跟踪前已实测：删掉整个目录再 `:app:assembleDebug`，8 个文件全部字节一致地重新生成。
  - `verifyGeneratedAssets` 钉住这件事：这些目录**不再出现在 git diff 里**，所以源文件被改名/删除不会有任何提示，只会在运行时表现为「某个全局未定义」。该任务缺文件就**直接让构建失败**（已用「临时移走 WebViewHelper.js」验证过会红）。
  - **要改这些行为**：改 `hummerapp-src/` 下的源，不要改这里。
- **Android 系统命令开关（`proot` 页面的 Switch）**：关（默认）/开只差两件事，但两件都必需 —— **额外的 `-b` 挂载** 与 **guest 的 PATH**。
  - **`buildInnerCommand` 里那段 `PATH=` 才是关键**：它在 **guest 内部**执行，会**覆盖** `buildProcessBuilder` 在宿主侧设的 PATH。原先那串只有 POSIX 目录，于是 `/system/bin` 被丢掉，表现为「`/system/bin/getprop` 能跑、`getprop` 却 command not found」——一种很像「没支持」的半可用状态。现在按开关选 `GUEST_PATH_POSIX` 或 `GUEST_PATH_ANDROID`。
  - **`/system` 与 `/apex` 早就在 `bind-mounts.sh` 里了**，`/linkerconfig` 也是代码自动加的。开关新增的是 Android 工具真正要读、而沙箱从来没有的路径：`/data`（包状态）、`/vendor`、`/odm`、`/product`、`/system_ext`。**每个都先判断宿主上是否存在**再 `-b`：proot 遇到不存在的 bind 源会**整个命令失败**，「这台机器没有 /odm」不能变成「沙箱起不来」。
  - **判断 bind 是否真的生效，不能只看目录「可见」**：Debian rootfs **本来就带**空的 `/vendor`、`/data` 等挂载点目录，所以 `test -d` 永远为真。要看**条目数**：rootfs 的 `/vendor` 是 0 条，宿主是 23 条，开关打开后 guest 读到 **23** —— 这才是 bind 生效的证据。
  - **`am`/`pm`/`cmd`/`dumpsys` 在 TUI 会话里默认会失败，原因不是 SELinux、也不是 bind**：是**会话的 PTY 占了 stdin**。实测（真机会话、app 自己的 uid、3/3 可复现）：

    ```
    am help                    -> cmd: Failure calling service activity: Failed transaction (2147483646)
    am help < /dev/null        -> 424 行帮助
    am help < /dev/tty         -> 正常
    am help <&-  （关掉 stdin）  -> 正常
    cat /dev/null | am help    -> 正常
    am help | cat              -> 失败（只重定向了 stdout，stdin 还是 PTY）
    ```

    判别标准是 **stdin 是否为「继承来的 pty slave」**——`/dev/tty` 行得通而 `/dev/pts/0` 行不通，所以不是「tty 一律不行」。
    - **这不是权限问题**（我先前写的「SELinux 不允许 app 上下文」是错的）：同样的命令在沙箱**外面**、用**同一个 uid** 是可以跑的；重定向 stdin 之后它们能连上服务并返回真实结果（`pm list packages </dev/null` 会回「Shell does not have permission to access user 666」——**这是服务真的被访问到之后给出的权限回答**，和我当初误判的那种「传输失败」是两回事）。
    - **参考项目 `E:\project\android\test` 为什么没有这个问题**：它**不用 `script`**——直接用 `ProcessBuilder` + `BufferedReader` 读普通管道，stdin 永远不是 PTY。它的 bind 就是我们已经有的那五个，env 也等价，**差别从来不在挂载**。
    - **修法**：开启 Android 命令时，把 shim 装到 **`/usr/local/bin`**（按 `$0` 分发，重定向 stdin 与 stdout，见下），只为 `am pm cmd dumpsys` 建软链；`getprop`/`toybox`/`id` 不动。
      - **为什么必须是 `/usr/local/bin`，不能是自己 prepend 一个私有目录**：`am`/`pm` 是**会去调 `cmd` 的 shell 脚本**，所以 shim 只在**它的目录位于 PATH 上时**才生效，而 PATH 很容易丢：

        ```
        pm path android                    -> 正常
        sh -c 'PATH=/system/bin; pm ...'   -> 失败（PATH 被替换）
        env -i /system/bin/pm ...          -> 失败（PATH 被清空）
        bash -lc 'pm ...'                  -> command not found（登录 shell）
        ```

        `/usr/local/bin` 同时在 rootfs 默认 PATH、我们的 `GUEST_PATH_POSIX`、以及 Debian 的登录 profile 里，所以不依赖调用方保留任何东西。（**这是我第一版修法的漏洞**：装在私有目录 + prepend PATH，用户一开登录 shell 就绕过。）
      - **开关关闭时必须主动删掉这些 shim**：正因为 `/usr/local/bin` 本来就在 POSIX PATH 上，装进去就是**持久**的——关掉开关起的新会话**照样能用 `am help`**，开关就变成半装饰。所以 `buildInnerCommand` 在关闭分支里跑同一段清理（删 `hm-wrapper` 与四个软链），安装分支也先清理一次以免残留旧的。**清理只删软链**，用户自己装的同名真文件不动。实测：关 → `command -v am` 为空；开 → `am help` 424 行。
      - **shim 必须同时重定向 stdout —— 这才是「输入 `pm list packages` 报错」的真正原因**。只重定向 stdin **看起来够用，其实不够**。实测（shim 已在 PATH 上、命令直接敲在提示符上）：

        ```
        pm list packages                  -> exit=2（stdin=/dev/null，stdout=PTY）
        pm list packages | cat            -> exit=2（stdout=管道）
        pm list packages > file 2>&1      -> exit=0
        pm list packages > /dev/null 2>&1 -> exit=0，但错误被「藏起来」了
        ```

        原因是 `am`/`pm` 都是 shell 脚本，会 `exec cmd`，而 **`cmd` 把自己的 stdout 交给系统服务**（让服务直接往里写）。**PTY 或管道**会让这个 binder 事务失败，**普通文件**则成功。并排实测：只重定向 stdin 的 shim → exit 2；stdout 落到临时文件再转发的 shim → exit 0。
        - **第三行最坑**：`cmd` 把失败信息打在 **stdout** 上，所以 `> /dev/null` 会把「正在失败」伪装成「成功」。验证时必须看退出码。
        - 因此 shim 用 `mktemp` 收 stdout+stderr 再 `cat`，且**不能用 `exec`**。代价是输出攒到退出才显示。
      - **shim 还要给 `pm` 追加 `--user 0`**：这台设备有 **3 个用户**——`0 机主`、**`666 XSpace`（vivo 私密空间）**、`999 应用分身`，而 `pm list packages` 不带 `--user` 时会去枚举**所有**用户，于是报 `Error: Shell does not have permission to access user 666`（注意它**仍然 `exit=0`** 且会打印自己的包，所以只看退出码会被骗）。加上 `--user 0` 后**这条错误完全消失**。
        - **`--user` 是「子命令级」选项，必须追加在子命令之后**：`pm --user 0 list packages` 会被拒绝（`Unknown command: --user`）。所以 shim 里是 `set -- "$@" --user 0`，并且在追加前检查调用方是否已经给了 `--user`（`--user` 与 `--user=` 两种写法都判）。
        - 对 `pm path` / `pm get-install-location` 追加 `--user 0` **无副作用**（实测输出不变），所以对 `pm` 一律追加即可。
        - **`am` 不做同样处理**：`am get-current-user` 加不加 `--user 0` 都是空——那是真实的跨用户限制，不是 flag 能解决的。
      - **`/linkerconfig` 不能直接 bind（这是那两条 warning 的来源）**：app **能读** `/linkerconfig/ld.config.txt`，但**读不到那个目录本身**（SELinux 拒绝 `getattr`），于是 `File("/linkerconfig").isDirectory()` 为 **false**，旧代码**静默跳过**该挂载。后果是每个 Android 命令都在 stderr 上打两条：

        ```
        WARNING: linker: failed to find generated linker configuration from "/linkerconfig/ld.config.txt"
        ```

        （用户看到的「2 个 warning」就是它，每个命令都来一遍。）**修法**：把真实 `ld.config.txt` 拷到 `files/proot/linkerconfig/` 再 bind 那个目录。实测**空文件也一样能消除 warning**（参考项目 `test` 里就是 0 字节的 `ld.config.txt`），且 `getprop`/`am help` 输出不变——所以读不到宿主文件时退回空文件是安全的。
    - **为什么用 PATH 上的真文件而不是 shell 函数**：重定向必须**逐次调用**发生（改会话 stdin 会废掉 vim 这类交互程序）；`script -c` 跑的是 **dash**，`export -f` 是 bash 扩展；而且最关键的——`pm` 会 **exec `cmd`**，那是**直接 execve**，不是 shell 查找，**只有 PATH 上的真文件拦得住**。
  - **`am`/`pm` 是 shell 脚本（`#!/system/bin/sh` → `cmd activity`），`cmd`/`dumpsys` 才是 ELF**。所以真正干活的是 `cmd`，`am`/`pm` 只是转发。
  - **`adb shell`（uid=0, `u:r:su:s0`）与 `run-as`（`u:r:runas_app:s0`）都不是 app 的真实上下文**：app 是 **`u:r:untrusted_app_27:s0`**。三者权限不同，用前两个测出来的结论不能直接套到 app 上。**唯一可信的环境是把 app 跑起来、在 TUI 里敲命令、看副作用文件**。
- **Hummer `Switch`**：`new Switch()`，属性 `checked` / `onColor` / `offColor` / `thumbColor`，事件名是 `switch`（`SwitchEvent`，字段 `state`）。
  - **`get checked()` 返回的是 JS 侧缓存**（`this._checked`），**只有 setter 会更新它**。所以用户拨动之后**读回来是旧值**。UI 里必须自己维护状态（`mAndroidEnabled`），或在 `switch` 回调里 **toggle**，不能靠读 `checked`。
- **`enterContext` 不够：adapter 被 Java 调用时走 Rhino 自己的 `ContextFactory`。** 实测同线程两次 `Context.enter()` 是**不同对象**；Chromium 调 `adapter1.onPageFinished` 不经过 `enterContext`，回调里的 `new JavaAdapter` 退回 `DefiningClassLoader`，ART 报 `can't load this type of class file`（**栈里没有 `ScriptExecutor` 帧就是线索**）。修法：`RhinoContextFactory.onContextCreated` 给**每个** Context 装 Controller；`setSecurityController` **拒绝覆盖**，`install` 必须先判空。症状迷惑：**只有反复进出才崩**。回归 `RhinoCallbackContextTest`（3 例），注掉 `installOnEveryContext` 立刻 2 例失败。
- **WebViewClient 的 `shouldOverrideUrlLoading`**（`lib/WebViewHelper.js` 里处理）：它是**具体类**的重载方法（`WebResourceRequest` 与 `String` 两个签名），JavaAdapter 会把同一个 JS 函数绑到**两个**签名上，所以脚本内必须按参数类型分支。实测（API 36，loopback 导航）该回调**根本不会被调用**，因此 helper 只在调用方显式提供时才安装它。
- `DshWebViewActivity.js` 是脚本化组件：stage `startDsh.sh` → 启动 proot（跑 startDsh.sh）→ 检测 stdout 里的 `http://127.0.0.1:3080` → 加载 WebView 并注入 `mobile.css`/`inject.js`/`early-polyfill.js`。proot 进程是 `SingletonRegistry` 里的单例，键为 `proot-runtime`，已运行则直接打开不重复启动。
- `openWeb` 按 URL 分流：3080 → `ScriptedActivity`（跑 DshWebViewActivity.js），其余 → `WebViewActivity`。mobile-UI 三个 assets 在 `app/src/main/assets/` 根目录，优先读 `files/dsh/mobileuifix/` 覆盖副本。

## proot 二进制重建（少见）

`bash proot_build/rebuild-proot.sh`（MSYS bash + Android NDK）。用 NDK clang 交叉编译 **termux/proot 的 commit `7266fb3`** 成静态 arm64，并拉取 pinned Debian minirootfs。完整前置条件与原理见 [docs/DSH_ASSETS.md](docs/DSH_ASSETS.md)。

- **为什么 pin 在这个 commit**：`ProotRuntime` 建 argv 时带 `--link2symlink`，而这个 commit 正是 link2symlink 的修复（"name the l2s directory by descriptor, not by path"）。`faccessat2`/`clone3` 的处理也来自这个上游版本（`seccomp.c`/`enter.c` 里已有），**不是本地 backport**——patch 里没有这两样东西，别照抄旧说法。
- **本地 patch 只有 25 行，且只改构建侧**：`-Wl,-Ttext=` → `-Wl,--image-base=`（NDK 用 LLVM lld，不认 GNU ld 的拼写）+ `ashmem_memfd.c` 补 `#include <string.h>`。**不涉及运行时行为**。
- **二进制必须真静态**（无 `PT_INTERP`），否则 Android 上无法 `forkAndExec`；这也是不能用任何现成 prebuilt 的原因（termux 包是动态链接到 termux 自己的 libc/libandroid-shmem，proot-me 官方版是 glibc）。