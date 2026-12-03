# AGENTS.md

**Polyquine**：在设备本地承载任意 coding agent 的 Android 元应用。名字取自 polyglot quine（poly = 引擎/agent 中立，quine = apkmodifier 产出自己 APK 的新副本）。20 个 app 跑在 Hummer / Rhino 两套引擎上，沙箱用 proot + Debian。背景见 `README.md`，依赖模型见 [docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md)。只记录易踩坑或猜错的点。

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
- **有生成副本的文档要同步**：`docs/{CLI,POLYAPPS}_FOR_AGENTS.md` → `rhinoapp-src/cli/assets/`（`syncCliGuide` 一次拷两份，**别手改后者**）。它们随 `polyquine-clis` 循环装到 `/root/`。这是**唯一**允许的重复文档。**编辑 shell 脚本必须保持 LF**：用 PowerShell 的 `WriteAllText` 会写成 CRLF，症状是 `$'\r': command not found` 和 `syntax error near unexpected token`，而 `wc -c` 只多 117 字节、肉眼看不出。
- **`proot_build/proot-src/` 下的 md 不要动**：那是上游 proot 的检出（`README.md` / `SECURITY.md` /
  issue 模板），改它会在下次 `rebuild-proot.sh` 拉取时丢失。
- **数字会漂移，用命令核对而不是凭记忆**：app 数量 = `hummerapp-src` + `rhinoapp-src` 下有
  `polyapp.json` 的目录数（当前 **20**，其中 `home` 是启动器，所以首页网格是 19）；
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
- **CLI 由 `ProotRuntime.ensureCliInstalled` 每次沙箱启动自动装**（跑 `/root/polyquine-clis --quiet`：`cli-bridge` + 7 个 wrapper + 两份指南），**幂等**。之前要手动跑，理由是「写 `/usr/local/bin` 打扰用户」——不成立：那是 `files/proot/rootfs/usr/local/bin`（app 私有），而 rootfs 跟 Debian `latest`，更新的那次会**静默删掉所有 wrapper**。改完 CLI 列表后手工重跑仍是对的。
- **`am`/`pm` 在 TUI 会话里默认失败的原因是 PTY 占了 stdin**，不是权限、不是 SELinux。修法是把 shim 装到 `/usr/local/bin` 并**同时重定向 stdout**（`cmd` 把 stdout 交给系统服务，PTY/管道会让 binder 事务失败）。

## 各 app

每个 app 一节，只列最反直觉的几条；完整细节在各自的 docs。

### pi 应用（`rhinoapp-src/pi/`）

**完整说明见 [docs/PI_APP.md](docs/PI_APP.md)。** pi 是 Node CLI（`@earendil-works/pi-coding-agent`，要求 **Node >= 22.19**，沙箱 v24.22.3 满足），**是 TUI**，所以这个 app **不自己渲染** —— 它装一次，然后 `startActivity` 把 `tui` 推上栈并 `finish()` 自己。

四条最反直觉的：

- **用 `runOnce` 而不是 `start`**：`start()` 是按 slot 的单例，DSH server 在跑时第二次调用只打一行 `already running; start() ignored` 就返回。装 pi 必须「无论有没有 server 在跑都能装、绝不被静默跳过」。
- **标记只在验证 `node/bin/pi` 存在之后才写**（`/root/.pi_installed`，内容是**包 spec**不是时间戳），否则一次中断会在坏树上留标记、之后永远不修。
- **`rm -f /root/node/bin/pi` 的自愈是必需的**：npm 把 `pi` 建成 **root 拥有的软链**，中断后软链还在而包目录没了，npm 报 `EEXIST`；而 **app uid 删不掉它**（`Permission denied`），只有 proot 内部能删。
- **`dependencies: ["proot"]`，故意不依赖 dsh**：pi 与 DSH 无关，依赖它会把两个工具通过一份共享 Node 安装耦在一起。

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

`screenops` 按 id 操作任意 display，`virtdisp` 建/销虚拟屏并读树（需特权）。**19 条屏幕控制专属坑位在 [docs/SCREEN_CONTROL.md](docs/SCREEN_CONTROL.md) 的「实现里踩出来的坑」一节**；框架级的（`ScriptedService`/`ScriptedProvider`/`optString`/`waitFor`）在 [docs/SCRIPTED_COMPONENTS.md](docs/SCRIPTED_COMPONENTS.md)，Shizuku 托管的在 [docs/SHIZUKU_RISH.md](docs/SHIZUKU_RISH.md)，参考实现索引见 [REFERENCE.md](REFERENCE.md)。最常查的四条：

- **无障碍服务还是这个 app 的保命符**（**仅 vivo V2329A/API 36 实测，未跨 ROM 验证**）：只改这个开关 `oom_score_adj` 在 `100`（`state=BFGS`）与 `430`（`LAST`）之间跳，故本机不必为保活加前台 Service。换设备先量 `cat /proc/<pid>/oom_score_adj`，`900+` 才需要。
- **`accessibility` 只在 `onServiceConnected` 注册**：`am force-stop` 后系统**不自动重绑**，设置里显示「已启用」也没用，**拨一次开关**即可恢复。**排查先查这个。**
- **`screencap -d` 要 19 位 unique id，`input -d` 要逻辑 id**；`display id` 用字符串（超出 `MAX_SAFE_INTEGER`）。
- **`ScriptedService` 的 `executor` 必须在 `onCreate` 里初始化**，且 `bridgeServer` 要存 `SingletonRegistry`（每次 `onCreate` 新建 scope）。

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

## 运行时加载外部 dex（`ExternalDexLoader`）

**默认仍是普通 Gradle 依赖**（`implementation` 编进主 dex，`Packages.*` 直接可达）。例外：库以独立 `.dex` 存在、运行时装进 Rhino —— app 专用的库可不占主 dex，也是**为「下载 dex 再加载」预演**（dex 来源对加载器无关）。**细节见 [docs/EXTERNAL_DEX.md](docs/EXTERNAL_DEX.md)**，摘要：
支点（**读 Rhino 字节码**）：`Packages.*` 经 `Context.getApplicationClassLoader()` 解析，故在 Context 上装 `DexClassLoader` 即可；用 per-context 的 `setApplicationClassLoader`（factory 的 `initApplicationClassLoader` **只能调一次**）。踩过的坑：

- 只装在「加载脚本」的 Context 上**不够**：同线程两次 `Context.enter()` 是**不同对象**，之后**调用脚本函数**的 Context 没 loader，`Packages.X` 退化成惰性 `JavaPackage`，报 `[JavaPackage ...] 不是函数`（**类名是对的，唯一线索是外壳**）。与 `SecurityController` 同一陷阱 → 同样靠 `RhinoContextFactory.onContextCreated` 给每个 Context 装；回归 `ExternalDexLoaderTest`（5 例），注掉那次调用 **2 例立刻失败**。
- **`d8` 只转类、不转资源**：ARSCLib 靠 `getResourceAsStream` 读自身 jar 里的 framework APK，丢了报 `No resource found for version: 0`。构建把非 class 条目复制到 `dex/resources/` 并**追加到 `DexPathList` 路径**；该目录所有 dex 共用，**不能每库各清一遍**。
- `filesDir` 与 `codeCacheDir` **都能加载**。`Class.forName` **仍找不到**这些类（走 boot 加载器）。
- 构建侧**必须在配置期生成**（打包循环是配置期代码，做成 task 会**静默**打出不含 dex 的 zip），故读不到 `android.sdkDirectory`。

## 脚本化架构（Rhino，interpreted mode）

**27 条 Rhino 坑位 + 9 条框架级坑位全在 [docs/SCRIPTED_COMPONENTS.md](docs/SCRIPTED_COMPONENTS.md)**（「Rhino 运行时」与「Framework-level pitfalls」两节）。 下面是最常查的，其中后半段（onStart 之后）是 logging app 实测新增的：

- **必须 `setInterpretedMode(true)`**（不生成 JVM 字节码，ART 加载不了）。Rhino 要求 **minSdk 26**（`compareAndExchange`，desugar 处理不了）。
- **Rhino scope 不是线程安全的，失败方式是「静默丢写」**（本项目最危险的 bug）：实测 40000 次 append **只落 33826 次且不抛异常**。`ScriptExecutor` 的 `callReturns`/`callFunction` 用一把 scope 锁，**读函数与调用必须同锁**。我先前「跨 context 调用不可靠」的结论**是错的**——同线程跨 context 正常，坏的只有**并发**。
- **JavaAdapter 等形态靠 `DexGeneratedClassLoader`**：拦 `SecurityController` 拿字节码 → dalvik-dx 转 dex → 重建 `DexPathList`。dex 缓存**文件共享、搜索路径 per-instance**，文件名**内容寻址**。
- **`src/main` 里不允许有 app 专属知识**：判断标准是「如果一段 Kotlin 提到了具体 app 名/脚本名/URL，它就该搬进那个 app 的 JS」。
- **Java 数组/字符串没有 JS 的 `.length`**：`arr.length` 是函数，`i < arr.length` **静默一次都不循环**。用 `java.lang.reflect.Array.getLength(arr)`；字符串先 `String(x)`。要 Java String 用 `new java.lang.String(x)`（`String(x).getBytes()` **会抛**）。
- **`onStart` 是 `ScriptedActivity` 的保留名**：生命周期回调按**同名顶层函数**查找，所以 `onCreate` /
  `onStart` / `onResume` / `onPause` / `onStop` / `onDestroy` / `onBackPressed` 都被占用。一个叫 `onStart`
  的抓取函数被 `Activity.onStart` 在每次界面出现时调用，于是用户在按任何按钮之前就看到拒绝框（实测）。
  自己的动作函数要换名（`startCapture`）。
- **`Packages.X.Y.class` 不存在**：`Packages.x.Y` 是**类包装器**、只暴露静态成员，读 `.class` 抛
  `InternalError: Java 类 "..." 没有名为 "class" 的公共实例字段或方法`。`Class.forName` 也不行（走 boot
  加载器，看不到本 app 的类）。要显式 Intent 用 **`intent.setClassName(pkg, name)`**。本变更里踩了**两次**
  （`ScriptedService` 后又 `HummerPageActivity`）。
- **`ScriptedService` 只注入 `service` 和 `HostRefs`**（`ScriptedActivity` 注入 `activity` 和 `HostRefs`），
  **没有 `log`**。`index.js` 里那个 `log` 是它自己的辅助函数，`lib/` 被两个入口共用时借不到，会抛
  `ReferenceError: "log" 未定义`。
- **`IKeepAlive` 的约定是 `host.expose(name, fn)`，返回值被忽略**：`invoke` 在 `load` 从 `host.expose`
  构建的 operations 映射里查方法；从 `main` 返回对象绑定会成功（`handle=1`）而每次 `invoke` 都回 null，
  读起来像「没有这个操作」。
- **UserService 里的 Rhino 没有正则**：`KeepAliveService` 用 `optimizationLevel = -1` 且未装 `RegExpProxy`，
  所以**任何正则字面量都让整个文件加载失败**（`EvaluatorException: 正则表达式不可用。`）。`node --check`
  会通过。用 `split`/`join` 代替 `String.replace(/.../g, ...)`。
- **UserService 里的 `JavaAdapter` 需要 `SecurityController`，但它是可用的**（我第一版结论是错的，已实测推翻）。
  栈是 `UnsupportedOperationException: can't load this type of class file` @ `DefiningClassLoader.defineClass` ——
  那是 Rhino 的**回退**加载器，不是唯一选择。`KeepAliveService` 直接 `Context.enter()` 而**不经** `RhinoContextFactory`，
  所以它的 context 没有 `SecurityController`。在 UserService 里调一次 `DexGeneratedClassLoader.install(cx, ctx)` 即可：
  实测 `installed: ok`、`adapterOk: built adapter1`、`threadRan: yes`（后台线程能起）。
  `Context` 从 `ActivityThread.currentActivityThread().getApplication()` 拿 —— `AppGlobals.getInitialApplication()`
  在 `app_process` 下返回 null，单靠它不够。
- **`ProcessBuilder` 要 `String[]`，而 Rhino 的数组元素是 `ConsString`**：`["a"].concat(x)` 直接传会抛
  `ArrayStoreException: ConsString cannot be stored in an array of type java.lang.String[]`，且跨 binder 时
  变成一个不透明的 `JavaException`（看起来只是「启动被拒绝」）。逐元素 `new java.lang.String(...)` 构造。
- **`destroy()` 只杀句柄指向的那个进程**：`sh -c "... > file"` 时它杀 shell，子进程 `logcat` 变孤儿继续写（实测
  stop 报 23616 字节、6 秒后 25915 还在涨）。而 `pb.redirectOutput(File)` 让输出路径**不再出现在命令行里**
  （走 API 不走 shell 重定向），所以基于日志路径的 `pkill -f` 会匹配到 0 个进程，且 `pkill` 对「没匹配到」返回 1
  —— 与「本来就没东西可清理」完全同形，第一版 `reapOrphans` 因此静默失效。**修法：给每个写入方在 argv 里加一个
  `__polyquine_capture_<ts>` marker tag**（`-s` 接受任意 tag，不存在的只是不打日志），按 marker 匹配。
- **app 崩溃后谁清理写入方：三者都不可行，只能靠独立进程 + 加载时兜底**（全部实测）：
  - `destroy()`/`onDestroy` **从不被调用** —— Shizuku 是杀进程回收，`KeepAliveService.destroy()` 的日志从未出现；
  - shell `trap` **被绕过** —— SIGTERM 会触发 trap 且带走子进程，SIGKILL 不会，而 Shizuku 用的是后者；
  - `linkToDeath` **看不见 app** —— UserService 的 binder 调用方是 **Shizuku server**，它不会死；
  - Java 线程跟着它所在进程一起死（那正是最先死掉的进程）。
  ⇒ 用 **`sh` guard**（`sh -c '<guard>' sh <appPid> <logcat…>`）：它 2 秒轮询 app 主进程的 `/proc/<pid>/cmdline`
  （不能只用 `kill -0`，pid 会复用），app 消失就杀写入方。实测 `kill -9` app 后 1 秒内 guard 与 logcat 都没了。
  **监控必须跑在 UserService 的进程树里，不能放在 app 里** —— app 只负责请求开始/停止。
  **`reapOrphans` 要在 handler 加载（`main()`）时做，不能在 `start()` 里做**：放 `start` 里只覆盖「用户再点一次
  START」，不点就永远不清理；而且它在没有可见后果的位置运行，第一版靠输出路径匹配的 bug 因此一直没暴露。
  移到 load 时立刻炸出 `ReferenceError`（`reapOrphans` 定义在 IIFE 内，`main` 在外，调不到 —— 需经 `capture.`
  暴露），这本身就证明位置对了。
- **`ProotRuntime.getAssetRoot()` 指向 proot 的资产，不是 app 自己的**：app 自己解压出来的资产在
  `files/polyapps/<name>/assets/`。
- **`UserServiceBinder.stateOf()` 在 `request` 之前读必然报 `not-requested`**：要读 `request`/`run` **之后**
  的返回值里的 state，否则「正在绑定」会被当成「不可用」（冷启动第一次必错、之后正常，最难复现的形状）。

