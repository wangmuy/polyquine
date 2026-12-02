# polyapps 速查 / Working with polyapps

**给沙箱里的 agent**：怎么读、改、加一个 polyapp。默认你已经在一个跑起来的沙箱里（`/root` = 宿主的
`files/proot_home`），并且在 `/root/polyapps/` 下。

**两个引擎的脚本都是源码直接执行，没有编译/打包步骤** —— Rhino 解释执行，Hummer 用 QuickJS。所以你改完
`index.js` 就已经生效了（见第二节）。`/root/polyapps/` 是**运行时扫描**的目录，里面的东西会一直留着，
**只有清除应用数据才会消失**。

For agents inside the sandbox. The paths below are the **extracted** tree, which is what you actually see.

---

## 一、`/root/polyapps/` 长什么样

每个 app 一个目录，**平铺**，没有外层 wrapper（打包契约：zip 条目相对 app 目录）：

```
/root/polyapps/
├── opencode/
│   ├── .content            ← 解压时的内容哈希（16 hex + 换行 = 17 B）
│   ├── .staged             ← 来源 zip 的哈希（同格式）
│   ├── index.js            ← 入口
│   ├── polyapp.json        ← 声明
│   ├── lib/OpenCodeHelper.js
│   └── startOpencode.sh
├── dsh/
│   ├── DshWebViewActivity.js   ← 脚本化组件的脚本
│   ├── index.js
│   ├── page.js                 ← Hummer 页面的 Native 桥接
│   ├── lib/{ProotHelper.js, …}
│   ├── startDsh.sh
│   └── webview-apis.cjs        ← 构建期工具，随 app 一起下发
├── cli/
│   ├── assets/cli-bridge
│   └── assets/CLI_FOR_AGENTS.md
└── …（共 19 个）
```

**两个隐藏文件是框架的，别删也别手写**：

| 文件 | 内容 | 作用 |
|---|---|---|
| `.staged` | 来源 zip 的 SHA-256 前 16 hex | 存在且 `index.js` 也在 → 跳过重新解压 |
| `.content` | 解压后树的哈希 | 与实况不符 → 这个 app 被标为 **modified** |

`.content` 是**“本地被改过”的判据**：它和实际内容不一致时，下次更新会先备份到 `.bak.<hash>/` 再覆盖。
所以你改了 `index.js` 之后，`/home` 的更新提示会显示这个 app 有本地修改。

---

## 二、**不需要重启应用**（实测）

这是最重要的一条：**改脚本、加新 app，都不需要重启。**

| 动作 | 要重启吗 | 实测证据 |
|---|---|---|
| 改 `index.js` / `lib/*.js` | ❌ **不用** | 进程 pid 不变，`AGENTTEST: CREATED-WITHOUT-RESTART` 出现在 logcat |
| 新建一个 app 目录 | ❌ **不用** | `DependencyResolver: resolve('agenttest') took 34ms` → `loaded script .../agenttest/index.js` |
| 改 `polyapp.json` | ❌ **不用** | 同上，manifest 每次读取 |
| 改 home 自己的 `index.js` | ❌ **不用** | home 也是普通 Hummer app |
| 新建/删除后**首页网格**刷新 | ❌ **不用** | 切出去再回来就刷新（见下） |

### 首页网格会自动刷新

新增或删除 app 后，**切到任意子 app 再按 Back 回首页**，网格就更新了 —— 不用重启，不用清数据。

```
删掉 resumetest（首页正显示它）→ 切到 nativefm → Back → 14 个，resumetest 消失 ✅
新建 addtest（首页显示 14 个）→ 切走再回 → 15 个，addtest 出现 ✅
pid 28733 全程未变
反复切 5 次：ScrollView 节点数 = 1，无重复 → 不堆叠
```

机制是 `HummerPageActivity.onResume` → `page.js` 的 `onHomeResumed` → 页面的 `rebuildGrid()`，**只重建网格**，
不动滚动位置和正在跑的 loading 面板。

**为什么**：`ScriptedActivity.onCreate` **每次都现场**调 `HummerAppLoader.locateScript(...)` 再
`executor.loadAppScript(...)` —— 脚本是**源码直接执行**，没有编译产物可缓存。日志里的路径就是
`files/polyapps/<name>/index.js`，**不是** APK 里的 `assets/`。

同理 `HummerAppLoader.listApps` 每次调用都 `root.listFiles()` 现场扫，没有缓存 —— 所以新建的目录下一次进首页
就会列出来。

### 那什么时候才需要重启

只有三种：

1. **改了 APK 里的东西**（`assets/polyapps/*.zip` 打包进了新版本）→ 重装 APK
2. **`.staged` 还在、你想让它重新解压**（把 APK 里的新版覆盖回来）
3. **进程被系统回收了**（前台不可控）

**注意**：`am force-stop` 会杀进程 —— 那不是「重载」，那是「重来」。想验证热改，**别 force-stop**。

## 三、改一个已有 app：直接改解压后的文件

```sh
# 1. 改
vi /root/polyapps/opencode/index.js

# 2. 让新版本生效：清掉标记，强制重新解压
rm /root/polyapps/opencode/.staged /root/polyapps/opencode/.content

# 3. 重开这个 app
```

**不要只改 zip 或只改源目录** —— 沙箱里看不到 `hummerapp-src/`，那是构建机上的东西。

### 改完必须做的两件事

1. **删 `.staged`** —— 否则 `index.js` 存在就跳过解压，你的改动会被 APK 里的旧版覆盖回来。
2. **验证真的生效了**：`logcat` 里有 `ScriptExecutor: loaded script ... opencode/index.js`（**注意路径指向
   `polyapps/`，不是 sources**），或者直接在 UI 上看行为。

### 改坏了怎么回退

```sh
ls /root/polyapps/opencode/          # 看有没有 .bak.<hash>/
```

有备份就直接拷回来；没有就删整个目录——**下次启动会从 APK 的 zip 重新解压**。

---

## 四、加一个新 app

沙箱里**没有构建工具**，所以两种做法：

### A. 只在本机试（临时，重启 APK 就没了）

```sh
mkdir -p /root/polyapps/myapp
cd /root/polyapps/myapp
cat > polyapp.json <<'EOF'
{ "schemaVersion": 1, "app": {"name":"myapp","version":"1.0.0"}, "render": "rhino",
  "dependencies": [], "inject": [], "provides": [],
  "java": {"libraries": [], "externalDex": []} }
EOF
cat > index.js <<'EOF'
function onCreate(a) {
    var t = new Packages.android.widget.TextView(a);
    t.setText("hello from myapp");
    a.setContentView(t);
}
EOF
```

**不用重启** —— 直接 `am start` 进去就能跑（`listApps` / `locateScript` 都是现场扫描），回首页切一下网格也会刷新：

```sh
am start -n io.github.wangmuy.polyquine/.ScriptedActivity \
  --es extra_app myapp --es extra_script index --es extra_script_dir ''
```

实测：`DependencyResolver: resolve('myapp') took 34ms` → `loaded script .../polyapps/myapp/index.js`。

### B. 要持久（进 APK）

源码在**构建机的** `hummerapp-src/myapp/` 或 `rhinoapp-src/myapp/`，然后重新构建。沙箱里改的东西不会进 APK。

---

## 五、`polyapp.json` 的四个字段

```json
{
  "schemaVersion": 1,
  "app": { "name": "myapp", "version": "1.0.0" },
  "render": "rhino",
  "library": false,
  "dependencies": ["proot", "webkit"],
  "inject": ["WebViewHelper", "ProotRuntime"],
  "provides": ["MyHelper"],
  "java": { "libraries": [], "externalDex": [] }
}
```

### `render` —— 哪个引擎

| 值 | 目录 | 渲染者 | 入口写法 |
|---|---|---|---|
| `hummer`（或缺失/无法识别） | `hummerapp-src/` | `HummerPageActivity` | 声明式组件树 |
| `rhino` | `rhinoapp-src/` | `ScriptedActivity` | `Packages.android.widget.*` |

**缺失会回退到 Hummer**，猜错方向的代价不对称：给 Rhino host 一个 Hummer 页面 = **白屏**。

**`home`（首页）也是普通 Hummer app** —— `/root/polyapps/home/index.js`。改它和改别的 app 一样，不用重启；
改坏了还能靠桌面快捷方式 Start DSH 绕过首页恢复。

### `dependencies` —— 我要用谁的 `lib/*.js`

按依赖**先序**把每个依赖 app 的 `lib/*.js` 求值进同一个 scope，所以依赖的全局直接可用。

```json
"dependencies": ["proot", "webkit"]
```

| 依赖 | 提供 |
|---|---|
| `proot` | `ProotRuntime` / `ProotHelper` / `NodeBootstrap` / `StagingLock` / `TarHelper` |
| `webkit` | `WebViewHelper` / **`earlyPolyfill()`** |
| `cli` | 只有 shell 资产（`cli-bridge` / `CLI_FOR_AGENTS.md`），没有 JS |

写错名字、环依赖、重复 `provides` 都会**报名字**。沙箱里可以自查：

```sh
ls /root/polyapps/*/lib/*.js        # 看依赖到底提供了什么
```

### `inject` / `provides` —— 服务的消费与提供

`inject` 声明「我用这些全局」，`provides` 声明「我提供这个」。前者让依赖关系**可校验**，而不是运行时碰运气。

### `library: true` —— 不是给人点的

`cli` 就是这样：没有 UI，只承载 `cli-bridge` 和 `CLI_FOR_AGENTS.md`。首页网格不列出它。

---

## 六、Rhino app 的四个必踩坑

### 1. `JavaAdapter` 的 `new` 不能省

```javascript
// ✅
var adapter = new JavaAdapter(Packages.android.widget.BaseAdapter, { … });
// ❌ 返回 undefined
var adapter = JavaAdapter(Packages.android.widget.BaseAdapter, { … });
```

`ListView` 的 `ListAdapter` 必须这样给，且**必须覆写 `isEnabled` 返回 true** —— `BaseAdapter` 默认对所有
位置返回 false，会让所有行**静默不可点**。

### 2. Java 数组/字符串没有 JS 的 `.length`

```javascript
// ❌ 拿到函数对象，`i < arr.length` 静默一次都不循环
for (var i = 0; i < arr.length; i++) { }
// ✅
var n = java.lang.reflect.Array.getLength(arr);
for (var i = 0; i < n; i++) { }
```

Java **字符串**先 `String(x)`（得 JS 原始值）再取 `.length`；要 Java String 用 `new java.lang.String(x)`
（`String(x).getBytes("UTF-8")` **会抛**）。

### 3. 正则字面量被禁用

```javascript
// ❌ 加载期就抛 EvaluatorException: 正则表达式不可用。
var re = /^foo/;
```

**这不是“不推荐”，是整个 handler 加载失败** —— 日志只有一句 `handler failed to load`，所有 op 不可用。
用 `substring` / `indexOf` 或字符扫描。

### 4. 视图只能在主线程改

后台线程（如 proot 输出回调）直接 `addView` 抛 `Can't create handler inside thread ... that has not called
Looper.prepare()`：

```javascript
new Packages.android.os.Handler(Packages.android.os.Looper.getMainLooper()).post(
    new JavaAdapter(java.lang.Runnable, { run: function () { root.addView(view); } })
);
```

`Service.runOnUiThread` 在 Rhino 里**不可达**（`TypeError: 找不到函数 runOnUiThread`）。

### 回调名

`onCreate` / `onStart` / `onResume` / `onPause` / `onStop` / `onDestroy` / `onBackPressed`
（`onBackPressed` 返回 `true` = 已处理）。

---

## 七、Hummer app 的三个必踩坑

### 1. 改样式必须整体重新赋值

```javascript
// ❌ 不触发 Native setStyle
root.style.display = 'none';
// ✅
var s = root.style; s.display = 'none'; root.style = s;
```

### 2. `Switch` 的 `checked` 读回来是旧值

`get checked()` 返回 **JS 侧缓存**，只有 setter 会更新它。用户拨动之后读回来是旧值 —— UI 里自己维护状态，
或在 `switch` 回调里 **toggle**。

### 3. 页面专属桥接写 `page.js`

页面里任何顶层 `native_foo` 会自动注册成 `Native.foo`（递归原型链找）。**加桥只改 JS，不用动 Kotlin**：

```javascript
// /root/polyapps/myapp/page.js
function native_doSomething(arg) { return 'got: ' + arg; }
```

页面里 `Native.doSomething('x')`。

---

## 八、跨脚本状态：`SingletonRegistry`

**脚本里的全局变量不跨启动存活** —— 每次 `onCreate` 都新建 Rhino scope。需要存活的东西（socket server、
进程句柄）必须存 `SingletonRegistry`：

```javascript
var HANDLE_KEY = 'myapp-server';
var existing = null;
try { existing = SingletonRegistry.get(HANDLE_KEY); } catch (e) { existing = null; }
if (existing == null) {
    existing = newServer();
    try { SingletonRegistry.put(HANDLE_KEY, existing); } catch (eReg) { }
}
```

API：`get` / `put` / `getOrPut` / `remove` / `contains` / `clear`。`get` 返回 `Any?`，**`try/catch` 不是可有可无的**
（`Virtdisp.js` 和 `WebviewsBridge.js` 的真实写法都包了）。

**真实教训**：`virtdisp` 的 `bridgeServer` 曾只存在 Rhino scope 里 —— 第二次启动时变量是 null 而 socket 仍被占，
报 `Address already in use`。

---

## 九、内嵌 WebView：两个必做检查

`dsh` / `opencode` / `hermes` / `tui` 都用 WebView，都声明 `"dependencies": ["proot", "webkit"]`。

### 1. 必须在 `onPageStarted` 注入 `earlyPolyfill()`

```javascript
onPageStarted: function (view, u) {
    try { view.evaluateJavascript(earlyPolyfill(), null); }
    catch (e) { log("early polyfill failed: " + e); }
},
```

**为什么**：设备 WebView 可能很旧且**无法升级**。实测华为 NOP-AN00（HarmonyOS 4.2）只有
`com.huawei.webview 114`；小米 Mi 10 Ultra 是 116，缺 4 个 API。

**不注入的后果是静默的** —— opencode 曾只显示「出了点问题 / 版本：1.19.5」，logcat 里一行错误都没有：

```
ua:   Chrome/116.0.0.0
apis: {"withResolvers":"undefined","fromAsync":"undefined",
       "objGroupBy":"undefined","mapGroupBy":"undefined","abortAny":"function"}
```

**沙箱里可以直接查当前设备缺什么**（不用起 app）：

```sh
# 看 provider 版本
dumpsys webviewupdate 2>/dev/null | grep 'Current WebView package'
```

### 2. WebView 的每个方法都必须在创建它的线程上调

包括 `destroy()`。从 Binder 线程调用会抛 `All WebView methods must be called on the same thread`，而 `catch`
吞掉它之后 `destroy` 报告成功、CDP target 却还在。用 `Handler(Looper.getMainLooper())`，**不是**
`Context.runOnUiThread`。

### 3. 别指望「白屏检测」通用

`dsh` 有一个（轮询 6 次问 `document.body.innerText.length`，全 0 换解释页）。它**只对 dsh 有效**：

```
dsh 失败:     真白屏 (len=0)        → 检测有效
opencode 失败: 自己的错误页 (len=77)  → 同一判据判「正常」
```

**判据是 app 特有的。**

---

## 十、长驻服务：slot 单例与进程存活

需要「起一个长期跑的东西」（HTTP server、gateway、安装器）时，先选对**形态**。

### 四种形态（现有 agent app 的实测现状）

| app | 机制 | 单例粒度 | 为什么这样 |
|---|---|---|---|
| **dsh** | `ProotHelper.start()` → `SLOT="dsh"` | 按 slot 长驻 | 有长驻 HTTP server（3080） |
| **opencode** | `ProotRuntime.start(…, SLOT="opencode")` | 按 slot 长驻 | 同上（4096） |
| **hermes** | `runOnce("hermes-webapp")` | **一次性，无单例** | 安装是一次性的；gateway 自己常驻在**它自己的 proot 里**，重进按**端口**判断 |
| **pi** | `runOnce("pi-install")` + 转交 `tui` | 一次性 + TUI 会话 | 装完 `finish()`，TUI 由 tui app 的 PTY 持有 |

**只有 pi 会转交 tui**，其余各自持有自己的东西。

### `start` 与 `runOnce` 的区别（选错会很难查）

```javascript
ProotRuntime.start(ctx, cmd, onLine, onExit, beforeStart, slot)   // 长驻，按 slot 幂等
ProotRuntime.runOnce(ctx, purpose, script, onLine)               // 一次性，返回 exit code
```

- **`start` 是「按 slot 单例」**：同一 slot 第二次调用**静默返回**（`already running; start() ignored`）。
- **`runOnce` 故意不碰单例**：有自己的临时目录（`getRunOnceTmpDir`），**不做 staging**（`start()`/`startInteractive()` 会自己 `ensureStaged()`，`runOnce` 留给调用方）。

**slot 做什么用**：每个 slot 一个**独立 proot 进程 + 独立 marker**，所以停一个不会连带杀掉另一个：

```javascript
// ProotRuntime.js
var marker = MANAGED_MARKER + "-" + managedName(slot);
```

实测同时开 dsh 和 opencode：

```
956   (ppid app)  proot … /root/startDsh.sh
31600 (ppid app)  proot … /root/startOpencode.sh
31603 (ppid 31600) opencode web --port 4096
```

**slot 之前**的后果（`OpenCodeHelper.js` 的注释记着）：第二个 `start()` 被静默忽略，app 指向一个**没人监听**的 URL。

### 加一个需要长驻服务的 app

```javascript
var SLOT = "myapp";                       // 唯一，别用默认

function isRunning() { return ProotRuntime.isRunning(SLOT); }

function ensureStarted(onLine, onExit) {
    if (isRunning()) { onExit(0); return; }   // 幂等，别重复起
    ProotRuntime.start(appContext, COMMAND, onLine, onExit, function (done) {
        // beforeStart：必须在后台线程做的事（下载等，否则 NetworkOnMainThreadException）
        done();
    }, SLOT);
}
```

**别忘了**：`start` 的 `onLine`/`onExit` **必须**是函数，否则入口校验直接抛
`IllegalArgumentException`（比静默挂起好）。

---

### 进程会被系统回收吗（**单机实测，不可外推**）

> **结论的适用范围**：下面每个数字都只在**一台**设备上量到 —— vivo V2329A / Android 16 / API 36 /
> `ro.build.type=user` / PD2329D_A_16.2.21.3.W10，且 `adb shell` 是 **uid 0（root）**。
> **没有**在小米、华为、荣耀上测过，**没有**在非 root 设备上测过，**没有**在低内存设备上测过。
> 厂商的 LMK 策略、`ro.config.low_ram`、以及各家「不杀名单」都会改变这些数字，
> 所以**不要把它当成 Android 的通用行为**，只当成「这台机器上曾经这样」。

**在这台机器上不会** —— 前提是**无障碍服务处于启用状态**。

```
按 Home 回桌面后：
  oom_score_adj = 100    state = BFGS (Bound + Foreground-service)
  Proc #5: vis  F/ /BFGS  ... (service)
      io.github.wangmuy.polyquine/.PolyquineAccessibilityService <= Proc{2478:system/1000}
  cached = false
```

`100` 是 **PERCEPTIBLE**，不是 cached（900+）。**维持它的是被 `system` 绑定的无障碍 Service**，不是你的 proot 进程。

**因果验证**（同一进程，只改无障碍开关）：

| 无障碍 | `oom_score_adj` | `state` |
|---|---|---|
| 开 | **100** | `BFGS` |
| 关 | **430** | `LAST`（最近用过） |
| 再开 | **100** | `BFGS` |

所以**在这台机器上**：不需要为了「保活」再加一个前台 Service —— 无障碍已经把它抬到 perceptible 了。
加前台 Service 会多一条常驻通知，收益是 `20`（FOREGROUND_APP）而不是 `100`，还要 `FOREGROUND_SERVICE` 权限。

**这个取舍依赖上面那次实测，所以它只在同类 ROM 上成立。** 换设备的正确做法是先量一遍：

```sh
pid=$(ps -A -o pid,name | grep 'polyquine$' | awk '{print $1}')
input keyevent 3                       # 回桌面
cat /proc/$pid/oom_score_adj           # 100 = perceptible，900+ = 可回收
dumpsys activity oom | grep -A3 "$pid:"   # 看 state= 和是谁在 bind
```

如果在一台设备上这个数是 `900+`（cached），那**才**需要前台 Service，而不是照抄这里的结论。

**但要知道这个依赖关系**：无障碍被关掉（或 `am force-stop` 之后没重绑）时，进程掉到 `430`，虽然当时没被杀，但压力下会先被回收。这也是为什么 **CLI 报「needs the accessibility service」时不要只当成 CLI 的问题** —— 它同时是这个 app 保活的支点。

### 什么情况下才真该用前台 Service

只有一种：**服务必须比 UI 活得更久**。

现在不是这样 —— 所有 proot 都挂在 app 进程下，`am force-stop` 或滑掉任务会一起死。这是**有意的**：用户关掉 app 就是不想再跑服务。如果将来要「关掉界面继续跑」（像 `virtdisp preview` 那样），才需要 `ScriptedService` + `startForeground`，那时参考 `virtdisp` 的实现（它已经证明这条路可行：`am startservice` 不夺屏、窗口靠 `startForeground` 存活）。
## 十一、让 CLI 调用你（`provider.js` + bridge）

一个 app 想让沙箱里的 CLI 调到它，注册两条通道（**两条都要**）：

```javascript
// /root/polyapps/myapp/provider.js
if (typeof registerBridgeHandler === "function" && ctx != null) {
    registerBridgeHandler("myapp", function (method, arg) {
        if (method === "status") return JSON.stringify({ ok: true });
        return JSON.stringify({ ok: false, reason: "unknown-method" });
    });
}
```

| 通道 | 谁能用 | 前提 |
|---|---|---|
| `content call` → provider | **只有 uid 0**（`rish`） | 要 `ACCESS_CONTENT_PROVIDERS_EXTERNALLY`（`prot=signature`），**app uid 永远不满足** |
| unix socket → `BridgeRouter` | 任何 uid | app 进程活着 |

**op 清单的唯一事实源是 `host.expose`** —— 不要在 bridge 里写 if-chain 白名单（曾经只接 5 个 op，其余全落
`unknown op`，看起来像协议不匹配）。

**Rhino 特有坑**：`req.optString("op")` 返回 Java String，`op === "list"` **恒为 false**。用
`s(req.optString("op"))`。

---

## 十二、CLI：已经自动装好了

`ProotRuntime.ensureCliInstalled` 在**每次沙箱启动**时跑一遍 `/root/polyquine-clis --quiet`，所以下面的东西
默认就在：

```
/usr/local/lib/polyquine/cli-bridge
/usr/local/bin/{apkmodifier,clipboard,dexify,screenops,virtdisp,webviews,rish}
/root/{CLI,POLYAPPS}_FOR_AGENTS.md
```

**手工重跑只在一种情况下需要**：你改了 `polyquine-clis` 里的 CLI 列表（它是幂等的，随时可以再跑）。

```sh
sh /root/polyquine-clis
```

它做三件事：

```
cli-bridge -> /usr/local/lib/polyquine/cli-bridge
CLI_FOR_AGENTS.md -> /root/CLI_FOR_AGENTS.md
installing CLIs into /usr/local/bin: apkmodifier clipboard dexify screenops virtdisp webviews rish
```

**没跑之前每个 CLI 都报「app not reachable」** —— `cli-bridge` 缺失时 CLI 静默跳过 `source`。

跑完之后 `/root/CLI_FOR_AGENTS.md` 是**每个 CLI 的用法与前提**，先读它再调 CLI。

### 写一个新 CLI 要遵守三条

1. **`--help` 走 stdout，必须 LF 行尾** —— CR 让 shebang 变 `/system/bin/sh\r`，死于 `bad interpreter`
2. **socket 通道用 `perl`，不是 `python3`** —— rootfs 里**没有** `python3`；`perl-base` 是 Debian 的
   `Essential: yes`。且**用绝对路径**（`sh -c` 的 PATH 是 Android 路径，没有 `/usr/bin`）
3. **shell 脚本要有 shebang** —— 解压时按文件开头是否 `#!` 决定是否设执行位

---

## 十三、依赖 Java 库

| 方式 | 适用 | 在沙箱里怎么做 |
|---|---|---|
| Gradle 依赖（默认） | 大多数 | 构建机改，`Packages.com.example.Foo` 直接可达 |
| 外部 dex（`ExternalDexLoader`） | app 专用库 | 构建机在 `polyapp.json` 的 `java.externalDex` 声明 |
| `dexify` CLI | 手上只有 jar | `dexify convert --app myapp --jar /root/libs/foo.jar` |

**`Packages.X` 退化成 `[JavaPackage ...] 不是函数`** 通常意味着 loader 没装上 —— 类名是对的，唯一线索是外壳。

**native `.so` 不能靠 dexify**：有平台依赖的库只能走 apkmodifier 重打包进 `lib/<abi>/`。实测
`libyoga.so` 报 `dlopen failed: library "libandroid.so" not found` —— 它能**读出**依赖表，说明卡在
**namespace** 而非权限。

---

## 十四、改完自检

```sh
# 1. 语法（Rhino 也认这套，正则字面量会在这里或加载期炸）
node --check /root/polyapps/myapp/index.js 2>&1

# 2. polyapp.json 合法
cat /root/polyapps/myapp/polyapp.json | node -e 'JSON.parse(require("fs").readFileSync(0))'

# 3. 依赖真的提供了你要的全局
ls /root/polyapps/*/lib/*.js

# 4. 强制重新解压（改了已有 app 时）
rm /root/polyapps/<name>/.staged /root/polyapps/<name>/.content

# 5. 看加载日志
logcat -d | grep -E "ScriptExecutor|handler failed"
```

**清单**：

- [ ] `render` 与入口写法一致（`rhino` → 命令式；`hummer` → 组件树）
- [ ] `dependencies` 每个名字都真实存在
- [ ] 改了已有 app → 删了 `.staged`
- [ ] 内嵌 WebView → `onPageStarted` 注入 `earlyPolyfill()`
- [ ] 跨启动状态放 `SingletonRegistry`，不放脚本全局
- [ ] 长驻服务用 `start(…, SLOT)`，slot 名唯一；一次性用 `runOnce`
- [ ] 重进判定：长驻查 `isRunning(SLOT)`，`runOnce` 起的查**端口**（`grep LISTEN`，不是 `TIME_WAIT`）
- [ ] 用 CLI → 先跑过 `polyquine-clis`
- [ ] 新的 CLI → shebang、LF、`perl` 绝对路径

---

## 相关

| 文档 | 位置 |
|---|---|
| **CLI 用法与前提** | `/root/CLI_FOR_AGENTS.md`（跑过 `polyquine-clis` 后才有） |
| 仓库内的完整手册 | `docs/POLYAPPS_GUIDE.md`（构建机上，面向开发者） |
| 依赖解析、组件回调、sandbox | `docs/APP_DEPENDENCIES.md` / `SCRIPTED_COMPONENTS.md` / `PROOT_RUNTIME.md` |
| 旧 WebView 的完整实测 | `docs/OPENCODE_OLD_WEBVIEW.md` |
