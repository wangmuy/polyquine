# AGENTS.md

**Polyquine**：在设备本地承载任意 coding agent 的 Android 元应用。名字取自 polyglot quine（poly = 引擎/agent 中立，quine = apkmodifier 产出自己 APK 的新副本）。18 个 app 跑在 Hummer / Rhino 两套引擎上，沙箱用 proot + Debian。背景见 `README.md`，依赖模型见 [docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md)。只记录易踩坑或猜错的点。

## 构建 / 运行

- 需要 JDK 17，Android SDK 路径写在未纳入 git 的 `local.properties`（`sdk.dir`）。
- 构建：`gradlew.bat :app:assembleDebug`（本机是 Windows/MSYS bash，用 `.bat`）。产物 `app/build/outputs/apk/debug/app-debug.apk`。
- 安装：`adb install app/build/outputs/apk/debug/app-debug.apk`。
  - **vivo / 小米上 `adb install` 要人工点确认**：vivo 报 `INSTALL_FAILED_ABORTED: User rejected permissions`（`PackageInterceptActivity` 未知来源提示，锁屏时弹窗在后面无法交互，**必须先解锁**）；小米 Mi 10 Ultra（Android 13）**会弹框但命令仍报 `Success`**，不点就装不上旧版本。`adb install` 自己不会点，**所以每次装都要人在设备前**。
  - 绕过：`pwsh -File tools/install-apk.ps1 -Apk <路径>`（后台装 + uiautomator 点弹窗）。**androidTest APK 不需点弹窗**，直接 `adb install -r -t`。
  - `:app:connectedDebugAndroidTest` 内部也走 `adb install`，**在这台机器上会失败**。改手动装两个 APK 后跑：
    ```
    adb shell am instrument -w -r -e class <FQCN> io.github.wangmuy.polyquine.test/androidx.test.runner.AndroidJUnitRunner
    ```
    省略 `-e class` 就是全量。
- 无 lint/CI 配置，验证靠构建 + 真机（arm64）运行 + logcat；另外有真机回归 `gradlew.bat :app:connectedDebugAndroidTest`（当前覆盖 Rhino JavaAdapter 支持，跑在真实 ART 上，JVM 单测覆盖不了）。

### 跑全量测试时注意：vivo 的 freezer 会把「通过」变成「卡死」

**这台机器的 `am instrument` 必须配一个 `am start` 保活循环**，否则测试进程被挂起、表现为永久卡死：

```sh
# 终端一：保活
while true; do adb shell am start -n io.github.wangmuy.polyquine/.HummerPageActivity; sleep 4; done
# 终端二：跑测试
adb shell am instrument -w io.github.wangmuy.polyquine.test/androidx.test.runner.AndroidJUnitRunner
```

- **症状**：全量 2 例失败、单独跑通过。或干脆整个 `am instrument` 不返回，`adb shell` 一直挂着。
- **判断依据**：`adb shell ps -A -o pid,name,wchan | grep polyquine`。看到 **`do_freezer_trap`** 就是它 ——
  被冻的是**测试进程**。实测：

  ```
  7857  io.github.wangmuy.polyquine               do_freezer_trap   ← 测试进程，冻住了
  8433  io.github.wangmuy.polyquine:vd-tree-empty2  do_epoll_wait     ← 服务活着，答案已经打出来了
  ```

- **为什么难查**：上游全说代码是好的，调用方就是收不到。**杀服务没用**，被冻的是测试进程。四个合理解释（Shizuku 的 Binder、`UiAutomation` 独占、虚拟屏、`am instrument` 收尾）都不是。
- **别用 AOSP 模拟器下结论**（不这么激进）。同类坑：**分钟级长安装**也会被冻，见 `pi`。

## 关键约束（不要动，除非明确要求）

- **`targetSdk 28` 必须保持 ≤28**（`app/build.gradle`）。API 29+ 起 app 私有目录 `noexec`，`ProcessBuilder` 无法 `forkAndExec` 释放到 `files/` 的 proot 二进制（EACCES）。刻意为之。
- `compileSdk 31`，Java/Kotlin 目标 11（为引入 Rhino 从 1.8 提到 11）。
- `android.enableJetifier=true`（`gradle.properties`）：Hummer 传递依赖 `bannerview` 仍引用旧 support 库，靠 jetifier 重写为 AndroidX。删掉会编译失败。
- `settings.gradle` 里加了**阿里云 JCenter 镜像**：Hummer 0.4.7 部分传递依赖（refresh-layout-kernel、bannerview、relinker）只发布在已关停的 JCenter。不要移除该 repo。
- 仅 arm64 设备可运行沙箱（proot 是 aarch64 ELF）。

## 目录/资产的“提交 vs 生成”边界（`.gitignore`）

以下是**构建产物，不提交**，改代码时不要手动编辑或误以为丢失：
- `app/src/main/assets/polyapps/*.zip` —— 由 `app/build.gradle` 在构建时从 **`hummerapp-src/<name>/` 与 `rhinoapp-src/<name>/` 两棵树**打包生成，并把每个 zip 的 SHA-256 前 16 hex 写入 `BuildConfig.POLYAPPS_HASHES`。**改源目录，不要改 zip。**
  - **契约：zip 条目路径相对 app 目录、不带 wrapper**（是 `index.js`，不是 `<name>/index.js`）。`HummerAppLoader` **原样解压**。以前「剥掉首层目录」的逻辑从未触发过（打包任务没产生 wrapper），却要多扫一遍归档，已删。`app/build.gradle` 有 CONTRACT 注释钉住。
- **`extractZip` 必须给脚本补执行位**：`FileOutputStream` 写出是 `0600`，而 zip 带 CLI。判据是文件开头是否 `#!`（`ZipEntry` 不暴露 mode）。**只在无 root 设备暴露**——之前都用 `rish`（uid 0），无视权限位；小米（无 root/Shizuku）才现形。
- **沙箱的两个二进制都不再打包，第一次 staging 时下载**（详见 [docs/DSH_ASSETS.md](docs/DSH_ASSETS.md)）。APK 48.4 → 16.6 MB，资产从 30.4 MB 降到 14 KB。
  - `proot`：`ProotRuntime.PROOT_URL`，`ahmed-alnassif/proot` 的 release，tag `v26.08.25-7266fb3` 正是我们 pin 的 commit。实测下载后 sha256 `e4f3cf30…`，与 `rebuild-proot.sh` 自编译的**字节一致**。**digest 不匹配直接失败**（与 rootfs 不同：这个 release 绑定一个上游 commit，不同字节意味着换了二进制）。原始 zip 114 KB，解出 274 KB。
  - rootfs：`ProotRuntime.ROOTFS_URL`，见下条。
  - **两个下载都必须走后台线程**（`NetworkOnMainThreadException`）。
  - **想离线/钉版本**：把文件放到 `hummerapp-src/proot/assets/proot/`（`proot` 或 `rootfstargz`），两者都优先用本地文件而不下载。这是这些路径唯一还被读的地方。
  - **rootfs 选 `latest`、digest 只 warning**：它跟随 Debian 更新（影响沙箱内 `apt`）；钉死会把镜像冻结在 APK 生命周期上。proot 相反。
  - **proot 是动态链接的**（274 KB vs 静态 3.7 MB）。「Android 上必须真静态链接」的旧结论已被推翻：真判据是「依赖面只有 Android 系统库」。**别只解析 ELF 头就下结论**——要看 `.interp` 指向谁。
- `proot_build/` 下除 `rebuild-proot.sh`、`proot.patch` 外均为可重生成的中间产物。
- `app/src/main/assets/dsh/` 与 `app/src/main/assets/home/` —— **构建生成的 fallback 资产，不提交**（详见下文「生成的 fallback 资产」）。

## 单一事实源（四个 bug 的共同形状）

同一份事实写在两处，一处更新时另一处不会 —— 这个项目已经踩过四次，全是这个形状：

| 事实 | 两个来源 | 后果 |
|---|---|---|
| 「已就绪」 | `isReady()` 的检查 / 实际的写入 | 两个进程同时 bootstrap，后到者删掉先到者的树 |
| 根文件系统 | 两个下载器 / 同一个 `rootfstargz` | 交错写入；digest 在关闭后才算，抓不到 |
| app 的 `lib/*.js` | 生产枚举目录 / 测试各写清单 | 新增一个 lib，**7 个测试红而设备正常** |
| 运行时 dex | `ensureAppDex` 生成 / `expected` 手写 | 新增 app 的 dex 永不被校验 |

**判断标准**：两处描述同一件事时，**让一处派生自另一处**（目录枚举、`.spec` 扫描、内核锁）。无法派生时把它变成**校验**（构建失败），而不是两份手工维护的副本。

**最隐蔽的是测试加载子集**：测试通过反而掩盖差异。任何「测试里列出生产会加载的文件」都是错的。

**允许的重复只有校验清单**（`expected`、`verifyAppDex`）—— 它的作用就是副本漂移时让构建失败；但必须同时配一层**发现**（扫目录/扫 `.spec`），否则漏掉的东西不会被发现。

## 文档目录约定（为什么没有第 20 个根目录 md）

- **所有说明文档在 `docs/`，根目录只留三个**：`README.md` / `README.zh.md`（对外介绍）和 `REFERENCE.md`
  （参考实现索引），外加本文件 `AGENTS.md`（agent 的坑位清单）。**新文档一律进 `docs/`。**
- **为什么定这条**：本文件已到工作区指令预算的 90%，往下堆会被截断。更实际的原因是**根目录文档会变成孤儿**——
  实际发生过：`docs/DSH_ASSETS.md` 建好后根目录旧版没人删，它描述的路径早已不存在，而 9 处引用全指向 `docs/` 那份。
- **动文档时顺手做的两件事**（各花 10 秒，不做就会漂移）：
  1. **改根目录文档前先 `Select-String` 一下同名文件**：`Get-ChildItem -Recurse -Filter "<name>.md"`。
     同名两份几乎总是「新建了 docs 版但忘了删旧版」。
  2. **加/删文档后核对 `README.md` 的索引表**：`docs/<file>.md` 有一条对应行，且没有指向不存在文件的行。
     实测这表**漏过 7 个文档**（`HERMES_APP` / `SCREEN_CONTROL` / `TUI_SESSION` / `WEBVIEW_CDP` /
     `PROOT_RUNTIME` / `DEXIFY` / `CLI_FOR_AGENTS`），从 README 根本走不到。
- **有生成副本的文档要同步**：`docs/CLI_FOR_AGENTS.md` → `rhinoapp-src/cli/assets/`（`syncCliGuide` 自动拷，**别手改后者**）。它随 `polyquine-clis` 装到 `/root/`，**不再由 `ProotRuntime` stage**——放 `cli` 是因为 `cli-bridge` 也在那儿。这是**唯一**允许的重复文档。
- **`proot_build/proot-src/` 下的 md 不要动**：那是上游 proot 的检出（`README.md` / `SECURITY.md` /
  issue 模板），改它会在下次 `rebuild-proot.sh` 拉取时丢失。
- **数字会漂移，用命令核对而不是凭记忆**：app 数量 = `hummerapp-src` + `rhinoapp-src` 下有
  `polyapp.json` 的目录数（当前 **18**，其中 2 个是 `library`、`home` 是启动器，所以首页网格是 15）；
  测试数量 = `am instrument` 输出的 `OK (N tests)`（当前 **191**）。这两个数在 README 和本文件里都出现过，
  改完用命令核一遍，别凭记忆：`Select-String -Path "README*.md","AGENTS.md" -Pattern "\b12 (apps|个 app)|117 (cases|例)"`
  —— 应当零命中（`\b` 与 `(apps|个 app)` 是必要的：不加的话这条命令会匹配到**它自己这行**）。
- **`README.md` 与 `README.zh.md` 必须同步**：结构、表格行数、数字都一致，只差语言。改一个就改另一个。
  核对：两份的 `docs/` 索引条数与 app 表格行数应当相等。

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
- home 从 `files/` 加载失败会 fallback 到 `assets/home/index.js`（只回退一次）。**这份是构建生成的**，不要手改、不在 git 里——见下「生成的 fallback 资产」。

- **dsh agent 可修改或新增任意 Hummer 应用**：改 `hummerapp-src/<name>/` 下的 JS（新增应用就在 `hummerapp-src/` 下建目录 + `index.js`），重新构建后自动打包并按 hash 重新解压生效。`home`（首页）也是可改的应用；页面专属 Native 能力写在该应用的 `page.js` 里，会自动注册成 `Native.*`，**不需要动 Kotlin**。
- **改坏后的恢复**：若 home 应用改坏导致首页无法进入，可长按桌面图标 → Start DSH（App Shortcut）直接启动 DeepSeek Harness，绕过首页；再用 dsh agent 修复 `hummerapp-src/home/index.js` 后重新构建。

## 沙箱运行时（Rhino 脚本化 + proot）

**完整细节见 [docs/PROOT_RUNTIME.md](docs/PROOT_RUNTIME.md)**——只有动沙箱时才需要读。最反直觉的三条：

- **`extractZip` 解压前必须 `deleteRecursively()`**：只写不删，于是从 zip 里消失的文件会**永久留下**，而脚本按**文件名**从该目录加载。回归 `HummerAppExtractionTest`。
- **`ProotRuntime.runOnce` 与 `start()` 并列**，不能复用：`start()` 是进程级单例，有沙箱在跑时会**静默跳过**，对安装器是错的。`script` 传整段 shell，**不要传 argv 数组**（会再引号化一次）。
- **沙箱脚本必须自己 `export PATH`，而且要在第一条命令之前**：`ProotRuntime.start` 用 `bash /root/<script>.sh`（**不带 `-l`**）运行，不读 `/etc/profile`，进程环境里是**宿主的 Android PATH**（没有 `/usr/bin`、没有 `/bin`）。实测 `startDsh.sh` 第一行 `rm` 就 `command not found`，`set -e` 把它变成 **exit 127**，日志里一行输出都没有。原代码注释写着「ProotRuntime 的 guest PATH 已包含 /root/node/bin」——那只对**交互式**会话成立（`buildInnerCommand` 会 `export PATH`），`start()` 不成立。插在 `set -x` 之后、任何命令之前。
- **`ensureStaged()` 也必须加锁，比 Node 那次更危险**：rootfs 下载写的是**共享路径** `files/proot/rootfstargz`，两个并发下载会截断并**交错写入同一文件**；而 digest 在文件关闭后才算，交错写入的产物可能既不短也不匹配，只是**内容是错的**。两处共用 `lib/StagingLock.js`（`FileLock`，跨进程）。
  - **加 lib 文件时，测试也要跟着**：生产由 `ScriptExecutor` 按目录加载全部 `lib/*.js`，但四个测试文件各自**硬编码**了列表。新增 `StagingLock.js` 后它们只加载子集，报 `ReferenceError: "StagingLock" 未定义` —— **设备上没事，只有测试挂**。四个都改成枚举目录了（`ProotRuntimeJsTest`/`ProotHelperJsTest`/`ProotSessionRegistryTest`/`ProotInteractiveTest`），别再把列表写死。
- **`NodeBootstrap.ensure()` 必须跨进程加锁**：dsh / opencode / pi / hermes 各在自己的 app 进程里调它，四者解析到**同一个** `files/proot_home/node`。没有锁时两个 app 同时启动会各自判定「未就绪」、各自 bootstrap，而后到者的 `deleteRecursively(dest)` 会删掉先到者刚解压好的树 —— 标记已写、树已残缺，那次启动必然失败（下一次靠 `isReady()` 的可执行性检查自愈，所以是偶发）。`synchronized` 不管用（四个调用者是四个进程），用 `FileLock`。实测三个 app 同时启动：`downloading 0 次`、`lock held in-process; waiting` 一次、`unpacked files=4797` 一次、第二个直接 `node already installed`。
- **升级 Node 后必须让所有「已装好」标记失效**：`NodeBootstrap.ensure` 会**整体删除** `node/` 再解压，连带删掉 `node/lib/node_modules` 里的所有全局包（dsh、opencode），但 `.env_ready` / `.opencode_ready` 在 HOME 根、**不会被删**。所以 `.node_ready`（Go 的 `.node_ready` 本来就有）与这两个标记都必须**记录 Node 版本并被比对**，否则升级后它们仍认为「已装好」，下一行就是 `exec: dsh: not found`（127）。
- **`npm install -g <pkg>` 对「只有预发布版」的包会 ETARGET**：`@deepseek-ai/dsh` 所有已发布版本都是 `0.2.2-rc.x`，npm 把预发布版排除在隐式 `*` 范围外，报 `No matching version found for @deepseek-ai/dsh@*`（`@*` 就是证据）。必须显式写版本或 `@latest`。
- **`am`/`pm` 在 TUI 会话里默认失败的原因是 PTY 占了 stdin**，不是权限、不是 SELinux。修法是把 shim 装到 `/usr/local/bin` 并**同时重定向 stdout**（`cmd` 把 stdout 交给系统服务，PTY/管道会让 binder 事务失败）。

### pi 应用（`rhinoapp-src/pi/`）

pi（https://github.com/earendil-works/pi）是 Node CLI（npm 包 `@earendil-works/pi-coding-agent`，bin 名 `pi`，要求 **Node >= 22.19**，沙箱里的 v24.22.3 满足），**是 TUI**。所以这个应用**不自己渲染**：它负责「装一次」+「交给 tui app 跑」，因为 TUI 必须由真终端模拟器渲染（见上一节）。真机实测 pi 1.3.0 的 TUI 在 `script -qfec` 下正常绘制（954 个转义序列 / 3814 字节），并且它自己会下载 `fd`/`ripgrep` 到 `/root/.pi/agent/bin/`。

- **`dependencies: ["proot"]`，故意不依赖 dsh**：pi 与 DSH 毫无关系，依赖 dsh 会把两个无关工具通过一份 Node 安装耦在一起。Node 运行时来自 proot app 的 `NodeBootstrap`，两边各自用已有的 proot 依赖即可。
- **安装只跑一次**：靠 `proot_home/.pi_installed` 标记，内容是**包 spec**（不是时间戳），所以改 `PACKAGE` 会重新安装而不是静默留着旧版本。标记**只在验证过 `node/bin/pi` 存在之后**才写——否则一次中断会在坏树上留下标记，之后永远不修。
- **安装必须能自愈（`rm -f /root/node/bin/pi` 是必需的）**：`npm install -g` 把 `pi` 建为**属于 root 的软链**（沙箱内是 fake root）。若安装中断（断网/被杀），**软链还在而包目录没了**，npm 会拒绝覆盖：

  报 `npm error code EEXIST: file already exists` / `path /root/node/bin/pi`。更麻烦的是**宿主删不掉它**：app uid `unlink` 会 `Permission denied`（文件属于 root）。**只有 proot 内部（fake root）能删**，所以自愈命令必须写在安装脚本里，否则一次断网就让用户**永久卡住**。
- **loading view 是原生控件**：装 Node + 装 pi 都是分钟级网络操作，所以界面显示标题、进度条和**实时滚动的 npm 输出**（按帧合并刷新，否则 npm 的输出速度会让布局卡住）。所有网络工作都在**后台线程**（`NetworkOnMainThreadException`），只有视图更新和最后的 `startActivity` 用 `runOnUiThread`。
- **坑：Android 的 cached-app freezer**（详见上文「跑全量测试时注意」）：`am instrument` 把进程切到后台后会变成 `do_freezer_trap`，分钟级的下载/解压**在半路被冻结**（两次停在 8MB/54MB 与解压 4000 文件处）。不是代码 bug，但解释了「手动跑通、脚本跑不通」。真机前台 Activity 不受影响——**别把长安装放在会被切后台的路径里**。

### TUI 与交互会话（`rhinoapp-src/tui/` + `ProotRuntime.startInteractive`）

**完整细节见 [docs/TUI_SESSION.md](docs/TUI_SESSION.md)**。三条最反直觉：

- **TUI 必须用「真 PTY + 终端模拟器」**：一次全屏重绘是 46 字节、**0 个换行**——位置**就是**那条转义序列，解释它就是在写终端模拟器。所以内嵌 xterm.js。
- **`startInteractive(ctx, id, ...)` 的 `id` 由调用方给**，且 **detach 必须保留注册**：删掉注册等于宣称「没在跑」，下次进来又起一棵（实测 `tui-1..tui-4` 泄漏）。`isSessionRunning` 必须把「已注册但未 spawn」算在运行。
- **杀树 EOF 优先**（关 stdin 即整棵树干净退出），marker 必须是**环境变量**不能放 argv——`bash -i` 的 argv 只有 `["/bin/bash","-i"]`，扫不到 shell 本身。

### opencode 应用（`rhinoapp-src/opencode/`）

**rhino 应用**：`index.js` 就是 WebView host（`render: "rhino"`），首页点 Load **直接进入**、没有中间页（中间页是返回栈的额外一层，退出会落在它上面、回首页要按两次 Back，与 pi 那个已修的 bug 同类）。完整细节见 **[docs/OPENCODE_APP.md](docs/OPENCODE_APP.md)**：它是 Bun 编译的原生 ELF（185 MB）、安装**必须允许** lifecycle scripts、**就绪行在 stderr**（照抄 dsh 的 `!isError` 会永远匹配不上）、端口必须钉死，以及多服务器 `slot` 与 `index.js` 的 `dumpPageState()` 验证法。

### shizuku 应用（`rhinoapp-src/shizuku/`）

以 Shizuku 特权跑命令给沙箱 agent（`rish -c '<cmd>'`）。**`rish` 是双路径的**（binder bridge 优先，回退广播），细节见 **[docs/SHIZUKU_RISH.md](docs/SHIZUKU_RISH.md)**。三条最反直觉：dex 必须 `chmod 400`；**绝不能设 `LD_LIBRARY_PATH`**（segfault 139）；proot 的 `-0` 让 `[ -w ]` 说谎。

### 屏幕控制（`rhinoapp-src/screenops/` + `rhinoapp-src/virtdisp/`）

`screenops` 按 id 操作任意 display，`virtdisp` 建/销虚拟屏并读树（需特权）。详见 **[docs/SCREEN_CONTROL.md](docs/SCREEN_CONTROL.md)**、参考实现索引 **[REFERENCE.md](REFERENCE.md)**。七条最反直觉：

- **无障碍服务还是这个 app 的保命符**：只改这个开关，`oom_score_adj` 在 `100`（`state=BFGS`，因 `system` 绑定了它）和 `430`（`LAST`）之间跳。**不用为保活加前台 Service**（那只到 20，还要常驻通知）；但无障碍被关时进程会先被回收。
- **`accessibility` 只在 `onServiceConnected` 里注册**，所以**进程活着 ≠ 服务已绑定**。`am force-stop` 会把 `enabled_accessibility_services` 清成 `null` 并解绑；进程被拉起后系统**不会自动重绑**，于是 socket 少了 `accessibility`，CLI 报「needs the accessibility service」——**而设置里看它是“已启用”的**。实测用户**拨一次开关**即可恢复。CLI 提示够用（动作相同），不做状态区分。**排查先查这个**。
- **API 29：`capture` 与非默认屏手势不可用，且必须如实报错**：`takeScreenshot` 与 `setDisplayId` 都是 **API 30+**，
  后者在 29 上是**运行期** `NoSuchMethodError`，调用即崩。**这两个拒绝原本都被报成「无障碍未启用」**——是 CLI 丢了
  `_r` 的真话；现在各分支都传真实原因（实测 HUAWEI EML-AL00 默认屏全正常，非默认屏返回 `unsupported-display`）。
- **display id 用字符串**：token 19 位，超出 `Number.MAX_SAFE_INTEGER`。
- **`screencap -d` 要 unique id，`input -d` 要逻辑 id**。
- **`bindUserService` 回调在主线程**：`onCreate` 等 latch 必超时。
- **service 不能写 `android:process`**：Shizuku 自己起进程，写了不回调。
- **读虚拟屏的树，关键是 `setServiceInfo(FLAG_RETRIEVE_INTERACTIVE_WINDOWS)`**（缺了 map 为空），需 `connectWithTimeout`。**构造器私有或公开都行**。
- **`handler.js` 的 `JavaAdapter` 要先装 loader**：跑在 Shizuku UserService（`app_process` 起），不跑 `App.onCreate`，`Class.forName` 走 **boot** loader —— 必须传 `app.getClassLoader()`。另有 `toString` 必须实现、`TimerTask` 不能多包一层。
- **`virtdisp tree` 能读几个窗口取决于窗口模式**：fullscreen 只 1 个（被覆盖的读不到）；**freeform 有 2 个、后台的也能读**（需 `enable_freeform_support=1`，CLI `--windowing-mode 5`）。split(3/4) 无效果。
- **两个 CLI 的 `--help` 走 stdout、必须 LF 行尾**（CR 让 shebang 变 `/system/bin/sh\r`，死于 `bad interpreter`）。**`screenops tree` 对非默认屏委托 virtdisp**，委托是**探测不是依赖**。回归 `ScreenControlCliTest`。
- **CLI 的 socket 通道用 perl 开，不是 python3**：rootfs 镜像**没有** `python3`（`proot_build/debian-rootfs.tar.gz` 里 `usr/bin/python3` 不存在），而 `perl-base` 是 Debian 的 `Essential: yes`，`IO::Socket::UNIX` 随它一起装。**`perl` 在 PATH 上与否取决于 shell**：`bash -lc`（登录）的 PATH 含 `/usr/bin`，`perl` 找得到；`sh -c`（非登录）的 PATH 是 **Android 路径**、没有 `/usr/bin`，`perl not found`。所以三个 CLI 都用 `find_perl()` 优先取 `/usr/bin/perl` 绝对路径。**toybox `nc` 不行**：没有 `-U`，`-f` 只开设备节点。
- **CLI 首次用前必须跑一次 `/root/polyquine-clis`**（装 `cli-bridge` + 链 CLI 到 `/usr/local/bin` + 指南到 `/root/`）。没跑前全报「app not reachable」——`cli-bridge` 缺失时 CLI 静默跳过 `source`。
- **vivo 上 `run-as` 写文件受限、`/data/local/tmp` 不可执行**：`run-as cp` 与 heredoc 都报 `Permission denied`。可行做法：`run-as <pkg> sh -c "echo '<base64>' | base64 -d > files/proot_home/x.sh"`——`files/proot_home` **就是**沙箱的 `/root`，proot 里传 `/root/x.sh` 即可。
- **沙箱内 `content call` 必须经 `rish`**。两关叠加：① `content` 是 shell 脚本、相对调 `app_process`，PATH 无 `/system/bin` 就 `inaccessible`（绝对路径也救不了）；② `getContentProviderExternal()` 要 **`ACCESS_CONTENT_PROVIDERS_EXTERNALLY`（`prot=signature`）**，**app uid 永远不满足**（实测 app uid 报 `SecurityException`，`rish -c` 返回 `Bundle[{value=…}]`）。故 `screenops`/`clipboard`/`dexify`/`apkmodifier`/`webviews` 都**provider 优先、socket 兜底**。另：`/linkerconfig` 缺失不只 warning，它让 `app_process` 类工具报 `libnativeloader.so not found`（库在 `/system/art/lib64`），`ensureLinkerConfigDir` 已处理。
- **`virtdisp preview` 用前台 Service + `TYPE_APPLICATION_OVERLAY`，不用 Activity**：`am start` 会夺屏，`am startservice` 不会（实测前台 Activity 不变）。窗口靠 `startForeground` 存活——**光 `startService` 的进程会被立刻回收，窗口闪一下就没了**。`SYSTEM_ALERT_WINDOW` 要 `appops set <pkg> SYSTEM_ALERT_WINDOW allow`（实测可授权）。
- **`ScriptedService.onCreate` 拿不到 Intent，所以绝不能因为「没有脚本名」就 `stopSelf()`**：`--es extra_script` 启动的服务在 `onCreate` 时 Intent 还没来，旧代码 `stopSelf()` 让 Service **8ms 就销毁**，而日志里每一步都显示成功（`foreground ok`），副作用（虚拟屏、launched app）全成孤儿。现在只加载 manifest 能命名的脚本，查不到就等 `onStartCommand` 的 `switchScriptIfRequested`。
- **`Service.runOnUiThread` 在 Rhino 里不可达**（`TypeError: 找不到函数 runOnUiThread`），而 `addView`/`setImageBitmap` 都要主线程 —— 用 `new android.os.Handler(android.os.Looper.getMainLooper()).post(...)`。另：后台线程直接 `addView` 抛 `Can't create handler inside thread ... that has not called Looper.prepare()`，所以「等 bind」放后台、「加窗口」回主线程。
- **浮窗透传不能用 `FLAG_NOT_TOUCHABLE`**：它作用于整个窗口，连控制条一起废掉 —— 按一次「pass」窗口就再也关不掉（实测）。改为让**画面**放弃触摸（`onTouch` 返回 false + `setClickable(false)`）。
- **浮窗拖动有三个顺序陷阱**：`setPictureDrag` 必须在 `mOverlayView` 赋值**之后**（否则早退、listener 没装上）；容器**不能** `setClickable(true)`（会拦截画面拒绝的触摸，透传下控制条也拖不动）；控制条的 label 也要装拖动（它 `weight=1` 占满空间，否则可拖区域只剩按钮间几像素）。
- **`ImageReader` 在这台 ROM 上只收到第一帧**：连续探测是 `TFFFF`，而同时刻 `screencap` 能拿到 47KB。`createVirtualDisplay` 的 surface 参数只在初始化时生效一次。**取帧主路径因此是 `screencap`**，tick 间隔 1200ms（screencap 约 500ms）。**`screencap -d` 只认 19 位数字 token**：logical id 报 `not valid`，`getUniqueId()` 报 `Out of range [0, 2^64)`，只有从 `dumpsys SurfaceFlinger --display-id` 按 uniqueId 匹配解析出的数字才行。
- **`dumpsys` 从 Service 进程 fork 出来看不到虚拟屏状态**：`window windows` / `window displays` / `activity activities` 三个都返回 0，而**同一命令从 `adb shell`(uid 0) 返回 1**。所以不要用 dumpsys 判断「屏渲染好了没有」——**用 `frame` 有没有帧**（它走 screencap，看得见）。这一条把预览延迟从 13s 降到 0.8s。
- **Rhino 这个构建禁用了正则字面量**：`/x/` 会在**加载期**抛 `EvaluatorException: 正则表达式不可用。`，整个 handler 加载失败 → 所有 op 不可用，日志只有一句 `handler failed to load`。用字符扫描代替。
- **判断虚拟屏有没有画面看截图字节数**：纯色 `screencap -d <uid>` 约 **6358 字节**，有内容约 **148704 字节**。这比读任务列表可靠——`launch` 走 `pending-intent` 时会「报成功但零窗口」，此时**有 task 无 window**。
- **`ScriptedService` 的 `executor` 必须在 `onCreate` 里初始化**：写成字段初始化会用 `applicationContext`，而那时它还是 null → **第一次启动 Service 必崩 NPE**。同理 `bridgeServer` 不能只存在 Rhino scope 里——每次 `onCreate` 都新建 scope，第二次启动时变量是 null 而 socket 仍被占，报 `Address already in use`；要存 `SingletonRegistry`（Kotlin object）。
- **`ScriptedProvider` 的 app 由每次请求决定，不在 `onCreate`**：provider 无 Intent，而 `ComponentScript.fromManifest` 读的是 **application 级** meta-data，所以「配固定脚本」既绕又脆。现在按 URI 首段取 app，**`call()` 没有 uri 故走 `extras["app"]`**——这是它此前只能服务单一脚本的根因。加载一律走 `loadAppScript`，否则丢 `lib/`/`dependencies`。
- **主线程里 sleep 等 bind 会 ANR**：`onServiceConnected` 的回调投递在主线程，而页面 `onCreate` 也在主线程 —— 在那里 `Thread.sleep` 既不让出 looper 又挡住回调，6 秒后系统 `signal 9` 杀进程（现象是黑屏后闪退，`am start` 同一 Activity 却正常）。`Virtdisp.call()` 现在用 `onMainThread()` 判定，**非主线程才等**；主线程返回 `retry:true`，由页面 `Handler.postDelayed` 异步重试。实测 3.8 秒就绪、0 ANR。**Rhino 的 `Thread.sleep` 不会让出 Android looper**。
- **Rhino 里 `optString()` 返回 Java String，`op === "list"` 恒为 false**：整个 bridge 会静默落到 `unknown op`，看起来像协议不匹配。`virtdisp` 和 `clipboard` 的 bridge 都栽过一次。用 `s(req.optString("op"))`。**另：bridge 曾用 if-chain 白名单只接 5 个 op，其余全落 `unknown op`——已改成整包转发给 `call()`，op 清单的唯一事实源是 `host.expose`。**
- **`handler.js` 里的等待与反射都走统一原语**：`waitFor(poll, timeoutMs, opts)` 切片休眠、可被 interrupt 打断、返回 `{ok,waitedMs,saw}`；`invokeIf`/`invokeStatic`/`findMethod` 按名+元数找成员并**报出是哪个成员失败**（30 处内联 `getMethod` 已改）。裸 `Thread.sleep` 只剩 `waitFor` 内部一处。
- **`UiAutomation` 全设备独占**：残留实例让后续读取报 `not connected`。**且 `KeepAliveService.invoke` 是 Binder 方法，多线程可并发进入**——`ConcurrentHashMap` 只保护 map 结构，不保护共享的 Rhino scope。已加 `scopeLock` 串行化；变异验证：去掉锁 480 次并发只落 172 次，**无异常**。回归 `KeepAliveConcurrencyTest`。
- **keep-awake 只在屏自成一组时做**：否则 poke 会让用户主屏也不灭；`displayGroupId` 读不到时按建屏 flag 判断。旋转用 `wm user-rotation -d <id> lock <n>`，受理后可能被丢弃，需重发。

### apkmodifier 应用（`rhinoapp-src/apkmodifier/`）

自修改 / 重打包自己 APK：合并 split、读写 AndroidManifest.xml、V1+V2+V3 签名。旧分支靠 `java.libraries` + `externalDex` + 第二个 Activity 回传；本分支 Rhino 直接 `Packages.com.reandroid.*`，只有一个 `index.js`。三条踩坑（rhino 应用**没有** `View`/`Text`、视图**只能主线程**改、错误处理**不能假设 Java `Throwable`**）见 **[docs/APKMODIFIER_APP.md](docs/APKMODIFIER_APP.md)**；两个库以**独立 dex 运行时加载**，见下条。

### webviews 应用（`rhinoapp-src/webviews/`）

给 agent 提供可用 CDP 驱动的 WebView：每个是 app 进程里一个 **1x1 全透明 overlay 窗口**（用户看不见，
也不依赖哪个 app 在前台），再以 `127.0.0.1:<端口>` 暴露成标准 DevTools 端点。完整说明见
**[docs/WEBVIEW_CDP.md](docs/WEBVIEW_CDP.md)**。四条最反直觉的：

- **DevTools 端点只答 HTTP/1.1**：`HTTP/1.0` 会被接受但**永不应答**，裸 `sysread` 因此**阻塞**而不是
  返回 0 —— 不加 `IO::Select` 超时，会把「不应答」误判成「socket 死了」。`webviews cdp-probe` 专门
  测这条。
- **`WebView` 的每个方法都必须在创建它的线程上调**，包括 `destroy()`。从 provider 的 Binder 线程调用
  `destroy()` 会抛 `All WebView methods must be called on the same thread`，而 `catch` 吞掉它之后
  `destroy` 报告成功、CDP target 却还在。同理 `new WebView()` 在无 Looper 线程上直接失败。用
  `Handler(Looper.getMainLooper())`，**不是** `Context.runOnUiThread`（provider 的 Context 是
  Application，没有这个方法）。
- **devtools socket 只服务 uid 0**：app 的 uid 连上后**永久阻塞在 `read`**（`wchan:
  unix_stream_read_generic`），而 uid 0 拿到正常响应。所以「app 侧转发」和「app_process 转发」都不可行
  —— 它们都以 app uid 运行。这条修正了先前「同进程被拒」的判断：真正的原因是 **uid**。
- **proot 等整棵子孙进程树**：沙盒里起的进程无法比这次调用活得更久（`&`、`nohup &`、perl 内双 fork
  三种都实测失败），所以 forwarder 是**前台**进程。这**与本能力的用法吻合**而非妥协：`dsh` /
  `opencode` / `pi` 都跑在 proot 里（都经 `ProotRuntime` 启动），agent 活着就必然有活着的 proot 供它
  起 forwarder；agent 退出后端口留着也没人驱动。见 design D11。

`create`、`list`、`destroy`、`app-pid` 走 provider（`--extra app:s:webviews`）或 unix socket bridge
（抽象名 `polyquine-webviews`），CLI 运行时选：`WEBVIEWS_TRANSPORT=content|socket` 可强制。
**session 是共享的**（`setDataDirectorySuffix` 进程级且不可晚设、`CookieManager` 进程单例），要隔离
得每个 WebView 一个 app 进程——本能力不做。

### dexify 应用（`rhinoapp-src/dexify/`）

把 jar 里的 Java 字节码在**设备上**转成 dex，让 agent 不必回桌面就能给某个 app 加库。完整说明见
**[docs/DEXIFY.md](docs/DEXIFY.md)**。四条最反直觉的：

- **`DexOptions.minSdkVersion` 必须抬高**（本项目设 26）：dx 默认 13，会用「默认接口方法」的字节码被**拒绝**，
  而报错指向字节码、不指向这个设置，读起来像输入坏了。同理 **`getMethodItems()` 在这个 dx 构建上不存在**，
  且 dx 的反射被封死（`Packages.X` 是 Rhino 的类包装器、不是 `java.lang.Class`），所以方法数是**估算**，
  只用来决定何时拆分、绝不用于裁剪。
- **native `.so` 必须拒绝，不能静默丢**：实测 `System.load("/data/.../files/libc++_shared.so")` **成功**
  （无平台依赖），而 `libyoga.so` 报 `dlopen failed: library "libandroid.so" not found` —— 注意它能**读出**
  依赖表，说明目录可读、卡在 **namespace** 而非权限。所以有平台依赖的库只能走 apkmodifier 重打包进
  `lib/<abi>/`。静默丢会变成运行时 `UnsatisfiedLinkError`，且无法追溯到转换。
- **`module-info.class` 要跳过而不是算失败**：它是 Java 9 模块描述符，dx 报 `unknown tag byte: 13`。实测
  OkHttp+okio+kotlin-stdlib 三个 jar 有 1403 条目，唯一「失败」就是它 —— 算失败会让 1402 个真实类全部成功
  的转换报 `ok=false`。现在跳过并计 `skippedModules`。
- **`META-INF/` 不复制**：它的签名和清单描述的是 jar，不是替代它的 dex。非 class 条目仍复制到
  `dex/resources/`（`ExternalDexLoader.RESOURCES_DIR`），否则库读自己资源时报
  `No resource found for version: 0` —— 那条消息**不提**资源缺失。

端到端实测：手机上从 Maven 下载 OkHttp 4.12 + okio 3.6 + kotlin-stdlib 1.9.24，转成 3 个 dex（1402 类），
加载后 `GET https://example.com` 拿到 **200**。沙盒没有 `curl`/`wget`，但 `node` 的 `https` 够用。

### hermes 应用（`rhinoapp-src/hermes/`）

**rhino 应用**：没有 npm 包，从 git checkout 装、Web UI 由常驻 gateway 提供。与 opencode 同构（首页点 Load 直接进），
完整说明见 **[docs/HERMES_APP.md](docs/HERMES_APP.md)**。四条最反直觉的：

- **三处 patch，一个根因**。Hermes 在三个地方用「比较客户端 uid 与自身 uid」认证本地客户端，而
  `proot -0`（fake root）让 `os.getuid()` 报 **0**，`SO_PEERCRED` 却由**内核**回答、报真实 Android uid
  （实测 **10426**）—— 两者永不相等。只修一处只会把失败推移到下一处：
  `webapp_listener.py`（ticket 403）→ `gateway_runtime_discovery.py`（`unsafe_control_peer`）→
  `control_socket.py`（`authenticated private request required`）。三处都改为走 Hermes 本就为
  「无法证明」的平台（macOS/BSD/WSL）准备的路径，**带锚点断言**：上游改了那行就中止而非静默改坏。
  **不要**改 `_posix_peer_subject` 里的 `home.lstat().st_uid != os.getuid()` —— proot 会伪造 `lstat`，
  该比较本就通过（实测逐个打印确认）。
- **`--link2symlink` 必须开，uv 改用 copy**。uv 默认从缓存硬链接，而这个 app 的存储**拒绝硬链接**
  （实测 `ln .a .b` 同 uid 两个文件也 `Permission denied`）。但 `apt`/`dpkg` **需要**硬链接做备份，所以
  `--link2symlink` 不能关（关掉会让 dpkg 半配、git 被卸）。uv 不用硬链接也行 —— 关键是**怎么配**：
  `UV_LINK_MODE` 被 `pm` 过滤、`$HOME/.config/uv/uv.toml` 被临时 `XDG_CONFIG_HOME` 顶掉、根
  `pyproject.toml` 不是被拷进构建目录的那份、`pm/pyproject.toml` 又被 `--no-config` 一起禁用
  （实测三者都失败）。只有**命令行**能穿透 `--no-config`，所以改 `pm/environment.py` 给
  `sync` / `pip install|sync` 追加 `--link-mode copy`（`uv pip check` 会拒绝这个参数，必须按子命令过滤）。
  详见 **[docs/HERMES_APP.md](docs/HERMES_APP.md)**。
- **bundle 必须在安装期预构建**。`hermes webapp` 过期时会跑 `pnpm install`，在 app uid 下失败
  （`ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK`，`/tmp` 里建锁 `Permission denied`）。rootfs 的 `/tmp` 对
  该 uid **是**可写的（`touch` 验证过），所以这是 pnpm 的 store 探测而非普通权限。安装器趁有权限先跑
  `--build-only`，启动路径随后只 mint ticket（实测 `✓ renderer is up to date`）。
- **重进要按端口判断，不按 `isRunning()`**。`ProotRuntime` 的注册表是**进程内**的，Activity 重建后会
  报告「没在运行」而 gateway 在它自己的 proot 里活着。用 TCP 连接判（实测 19s -> 11.7s）。注意
  `netstat | grep 9120` 会匹配上次留下的 `TIME_WAIT`，要用 `grep LISTEN`。
- **`cua-driver` 缺的是 X11 库，不是 chromium**：`--version exited 127` 掩盖了 `libX11.so.6` 缺失。装 `libx11-6 libxi6 libxkbcommon0` 即可（实测 0.52.0）。装前须 `apt-get update`（`pm clear` 后的 rootfs 无包索引）。
- **就绪判定用 TCP 连接，不用日志**。gateway 成功启动只打印横幅 + `No messaging platforms enabled` +
  provider 警告，**不含端口**。等输出会让加载页挂住而 gateway 其实在服务。唯一值得匹配的是端口冲突
  （`Address already in use`），它被报告为失败而非等满 120 秒。另：`onLine` 从**排空进程的线程**调用，
  在 UI 控件上会抛 `CalledFromWrongThreadException` 被 drain 吞掉，症状是「面板空白 + 退出码无输出」。

### 运行时加载外部 dex（`ExternalDexLoader`）

**默认仍是普通 Gradle 依赖**（`implementation` 编进主 dex，`Packages.*` 直接可达）。例外：库以独立 `.dex` 存在、运行时装进 Rhino —— app 专用的库可不占主 dex，也是**为「下载 dex 再加载」预演**（dex 来源对加载器无关）。**细节见 [docs/EXTERNAL_DEX.md](docs/EXTERNAL_DEX.md)**，摘要：
支点（**读 Rhino 字节码**）：`Packages.*` 经 `Context.getApplicationClassLoader()` 解析，故在 Context 上装 `DexClassLoader` 即可；用 per-context 的 `setApplicationClassLoader`（factory 的 `initApplicationClassLoader` **只能调一次**）。踩过的坑：

- 只装在「加载脚本」的 Context 上**不够**：同线程两次 `Context.enter()` 是**不同对象**，之后**调用脚本函数**的 Context 没 loader，`Packages.X` 退化成惰性 `JavaPackage`，报 `[JavaPackage ...] 不是函数`（**类名是对的，唯一线索是外壳**）。与 `SecurityController` 同一陷阱 → 同样靠 `RhinoContextFactory.onContextCreated` 给每个 Context 装；回归 `ExternalDexLoaderTest`（5 例），注掉那次调用 **2 例立刻失败**。
- **`d8` 只转类、不转资源**：ARSCLib 靠 `getResourceAsStream` 读自身 jar 里的 framework APK，丢了报 `No resource found for version: 0`。构建把非 class 条目复制到 `dex/resources/` 并**追加到 `DexPathList` 路径**；该目录所有 dex 共用，**不能每库各清一遍**。
- `filesDir` 与 `codeCacheDir` **都能加载**。`Class.forName` **仍找不到**这些类（走 boot 加载器）。
- 构建侧**必须在配置期生成**（打包循环是配置期代码，做成 task 会**静默**打出不含 dex 的 zip），故读不到 `android.sdkDirectory`。

### 脚本化架构（Rhino，interpreted mode）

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