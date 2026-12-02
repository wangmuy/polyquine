# 编写 polyapp / Writing a polyapp

给 AI agent 的实操指南：怎么在本仓库里新增或修改一个 app。**读这一篇就够开始**；每节末尾指向更深的设计文档。

A working manual for AI agents: how to add or modify an app in this repository. **This page is enough to start**;
each section links to the deeper design document.

---

## 一、先选引擎：Hummer 还是 Rhino / Pick an engine first

两个源目录，一条打包流水线。**选错方向的代价不对称**，所以先判断：

```json
// hummerapp-src/<name>/polyapp.json —— 声明式，Hummer 渲染
{ "render": "hummer" }

// rhinoapp-src/<name>/polyapp.json —— 命令式，Rhino 直接建原生控件
{ "render": "rhino" }
```

| | Hummer (`hummerapp-src/`) | Rhino (`rhinoapp-src/`) |
|---|---|---|
| **写法** | 声明式 JS UI（`View`/`Text`/`Button` 组件树） | 命令式，`Packages.android.widget.*` 直接建控件 |
| **渲染** | `HummerPageActivity` | `ScriptedActivity` |
| **适合** | 表单、列表、设置页 —— 常规 UI | 需要任意 Android API、WebView、原生控件精确控制 |
| **注入的全局** | Hummer SDK 的组件类 | 只有脚本库 + host objects |

`render` 缺失或无法识别时**回退到 Hummer**。猜错的代价不对称：把 Hummer 应用交给 Rhino，会找不到它期望形状的
`index.js`，表现为**白屏**。

> 现有 19 个 app。Hummer 6 个：`dsh` / `filemanager` / `filetransfer` / `home` / `proot` / `webkit`（后两个是库）。
> 其余 13 个是 Rhino。想抄范式：Rhino 看 **`rhinoapp-src/nativefm/`**（最小完整的列表 UI），
> Hummer 看 **`hummerapp-src/proot/index.js`**。

---

## 二、目录骨架 / Directory layout

```
hummerapp-src/<name>/           或  rhinoapp-src/<name>/
├── polyapp.json                ← 必需：声明 render / dependencies / inject / provides
├── index.js                    ← 必需：入口。Hummer 是页面；Rhino 是命令式脚本
├── page.js                     ← 可选（Hummer）：页面专属 Native 桥接，自动注册成 Native.*
├── provider.js                 ← 可选：让这个 app 响应 content:// / socket 的 bridge 调用
├── lib/                        ← 可选：同 app 的脚本库，按文件名顺序先求值
│   └── Foo.js
└── assets/                     ← 可选：随 app 打包的静态资产（CLI、keystore、CSS…）
    └── <cli>
```

**打包契约**（`app/build.gradle` 里钉住）：zip 条目路径**相对 app 目录、不带 wrapper**。所以 `lib/Foo.js` 就是
`lib/Foo.js`，不是 `<name>/lib/Foo.js`。`HummerAppLoader` 原样解压。

**会被清理的孤儿**：删掉源目录后重新构建，`app/src/main/assets/polyapps/<name>.zip` 自动删除。

---

## 三、`polyapp.json` 的四个字段 / The four fields that matter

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

### `dependencies` —— 我要用谁的 `lib/*.js`

**这是最关键的字段**。加载时按依赖**先序**把每个依赖 app 的 `lib/*.js` 求值进同一个 scope，所以依赖的全局函数
在你的脚本里直接可用。

```json
"dependencies": ["proot", "webkit"]
```

- `proot` → `ProotRuntime` / `ProotHelper` / `NodeBootstrap` / `StagingLock` / `TarHelper`
- `webkit` → `WebViewHelper` / **`earlyPolyfill()`**
- **`cli`** → `cli-bridge`（纯 shell 资产，不是 JS）

依赖名写错会在构建/加载时报错。**环依赖与重复提供也会报错**。详见 [APP_DEPENDENCIES.md](APP_DEPENDENCIES.md)。

### `inject` —— 我要把哪些依赖的全局显式注入

```json
"inject": ["WebViewHelper", "ProotRuntime", "NodeBootstrap"]
```

声明「这个 app 用到这些全局」。作用是让依赖关系**可读、可校验**，而不是靠运行时碰运气。

### `provides` —— 我向外提供什么

```json
"provides": ["OpenCodeHelper"]
```

别的 app 声明 `inject: ["OpenCodeHelper"]` 就能拿到。

### `library: true` —— 这个 app 不是给人点的

```json
{ "library": true }
```

`cli` 就是这种：它没有 UI，只是 `cli-bridge` 和 `CLI_FOR_AGENTS.md` 的**载体**。首页网格不列出它。

---

## 四、Rhino 应用怎么写 / Writing a Rhino app

### 最小可运行

```javascript
// rhinoapp-src/myapp/index.js
function onCreate(a) {
    var root = new Packages.android.widget.LinearLayout(a);
    root.setOrientation(Packages.android.widget.LinearLayout.VERTICAL);

    var title = new Packages.android.widget.TextView(a);
    title.setText("Hello from Rhino");
    root.addView(title);

    a.setContentView(root);
}

// 其他可用回调：onStart / onResume / onPause / onStop / onDestroy / onBackPressed
// onBackPressed 返回 true 表示已处理
```

### 必须知道的三个 Rhino 坑

**1. `JavaAdapter` 的 `new` 不能省**

```javascript
// ✅ 正确
var adapter = new JavaAdapter(Packages.android.widget.BaseAdapter, { ... });

// ❌ 返回 undefined，不是适配器
var adapter = JavaAdapter(Packages.android.widget.BaseAdapter, { ... });
```

`JavaAdapter` 是**构造函数**。列表的 `ListAdapter` 必须用这种方式提供，且**必须覆写 `isEnabled` 返回 true**
—— `BaseAdapter` 默认对所有位置返回 false，会让所有行**静默不可点**。

**2. Java 数组/字符串没有 JS 的 `.length`**

```javascript
// ❌ 拿到的是函数对象，`i < arr.length` 静默一次都不循环
for (var i = 0; i < arr.length; i++) { ... }

// ✅
var n = java.lang.reflect.Array.getLength(arr);
for (var i = 0; i < n; i++) { ... }
```

Java **字符串**先 `String(x)` 转（拿到 JS 原始值），再取 `.length`。要 Java String 用 `new java.lang.String(x)`
—— `String(x).getBytes("UTF-8")` **会抛**。

**3. 正则字面量被禁用**

```javascript
// ❌ 加载期就抛 EvaluatorException: 正则表达式不可用。
var re = /^foo/;

// ✅ 用字符串方法或字符扫描
var isFoo = s.substring(0, 3) === "foo";
```

**这不是「不推荐」，是整个 handler 加载失败** —— 日志里只有一句 `handler failed to load`，所有 op 不可用。

**4. 视图只能在主线程改**

后台线程（例如 proot 的输出回调）直接 `addView` 会抛
`Can't create handler inside thread ... that has not called Looper.prepare()`。用：

```javascript
new Packages.android.os.Handler(Packages.android.os.Looper.getMainLooper()).post(
    new JavaAdapter(java.lang.Runnable, { run: function () { root.addView(view); } })
);
```

`Service.runOnUiThread` 在 Rhino 里**不可达**（`TypeError: 找不到函数 runOnUiThread`）。

---

## 五、Hummer 应用怎么写 / Writing a Hummer app

Hummer 是**声明式**：描述组件树，SDK 负责渲染。最小例子：

```javascript
// hummerapp-src/myapp/index.js
var root = new View();
root.style = { width: '100%', height: '100%', flexDirection: 'column', padding: 16 };

var title = new Text();
title.text = 'Hello from Hummer';
title.style = { fontSize: 20, color: '#222' };
root.appendChild(title);

Hummer.render(root);
```

### 必须知道的三个 Hummer 坑

**1. 改样式必须整体重新赋值 `style`**

```javascript
// ❌ 不触发 Native setStyle
root.style.display = 'none';

// ✅ 整体赋值才触发
var s = root.style;
s.display = 'none';
root.style = s;
```

**2. `Input` 是 SDK 全局注入的组件类**

不需要在任何 app 里声明，`new Input()` 即可。属性：`text`（读用 `invoke(... 'getText')`）、`placeholder`、
`focused`，另有 `type` / `color` / `maxLength` / `returnKeyType` / `textAlign` / `fontSize`。
真机 uiautomator dump 里它是 `android.widget.EditText`。

**3. `Switch` 的 `checked` 读回来是旧值**

`get checked()` 返回 **JS 侧缓存**，只有 setter 会更新它。用户拨动之后读回来是旧值。UI 里必须自己维护状态，
或在 `switch` 回调里 **toggle**。

### 页面专属 Native 桥接：写 `page.js`

页面里任何顶层 `native_foo` 函数都会自动注册成 `Native.foo`（递归原型链查找）。**新增桥只改 JS，不用动 Kotlin**：

```javascript
// hummerapp-src/myapp/page.js
function native_doSomething(arg) {
    return 'got: ' + arg;
}
```

页面里 `Native.doSomething('x')` 即可。

---

## 六、依赖 Java 库：jar / aar / dex

三条路，**先试最简单的**：

### 1. 普通 Gradle 依赖（默认）

```gradle
// app/build.gradle
implementation 'com.example:library:1.0.0'
```

编进主 dex，脚本里 `Packages.com.example.Foo` 直接可达。**大多数情况应该用这个。**

### 2. 运行时加载外部 dex（`ExternalDexLoader`）

app 专用的库可以不占主 dex，也**为「下载 dex 再加载」预演**：

```json
"java": { "libraries": [], "externalDex": ["my-lib"] }
```

**这一步最容易踩的坑**：`Packages.*` 经 `Context.getApplicationClassLoader()` 解析，所以要在 **Context** 上装
`DexClassLoader`。只装在「加载脚本」的 Context 上**不够** —— 同线程两次 `Context.enter()` 是**不同对象**，
之后**调用脚本函数**的 Context 没 loader，`Packages.X` 退化成惰性 `JavaPackage`，报
`[JavaPackage ...] 不是函数`（**类名是对的，唯一线索是外壳**）。

框架已用 `RhinoContextFactory.onContextCreated` 给每个 Context 装，脚本作者不用管。详见
[EXTERNAL_DEX.md](EXTERNAL_DEX.md)。

**`d8` 只转类、不转资源** —— 库读自己 jar 内资源时会报 `No resource found for version: 0`（那条消息不提资源缺失）。
构建已把非 class 条目复制到 `dex/resources/` 并追加到搜索路径。

### 3. 设备上现转 dex（`dexify` CLI）

agent 不必回桌面就能加库：

```sh
dexify convert --app myapp --jar /root/libs/foo.jar
```

**native `.so` 必须拒绝，不能静默丢**：实测 `System.load` 对无平台依赖的 `.so` 成功，但对 `libyoga.so` 报
`dlopen failed: library "libandroid.so" not found` —— 它能**读出**依赖表，说明卡在 **namespace** 而非权限。
有平台依赖的库只能走 apkmodifier 重打包进 `lib/<abi>/`。详见 [DEXIFY.md](DEXIFY.md)。

---

## 七、跨脚本共享状态：`SingletonRegistry`

**Kotlin 侧**：`SingletonRegistry` 是进程级单例注册表，脚本可经 host object 访问。

**为什么需要它**：每次 `onCreate` 都新建 Rhino scope，所以**脚本里的全局变量不跨启动存活**。需要存活的东西
（socket server、运行中的进程句柄）必须存进 `SingletonRegistry`：

```javascript
// ❌ 第二次启动时是 null，而 socket 仍被占 → Address already in use
var mServer = null;

// ✅ 进程级，跨 scope 存活
var HANDLE_KEY = 'myapp-server';
var existing = null;
try { existing = SingletonRegistry.get(HANDLE_KEY); } catch (e) { existing = null; }
if (existing == null) {
    existing = newServer();
    try { SingletonRegistry.put(HANDLE_KEY, existing); } catch (eReg) { }
}
```

API：`get(key)` / `put(key, value)` / `getOrPut(key, factory)` / `remove(key)` / `contains(key)` / `clear()`。
`get` 返回 `Any?`，脚本里要自己判 null —— **`try/catch` 不是可有可无的**，这也是 `Virtdisp.js` 和
`WebviewsBridge.js` 的写法（两个真实用例都包了 `try`）。

**真实教训**（`virtdisp`）：`bridgeServer` 曾只存在 Rhino scope 里 —— 每次 `onCreate` 都新建 scope，第二次启动时变量是
null 而 socket 仍被占，报 `Address already in use`。

**同理**：`ScriptedService` 的 `executor` 必须在 `onCreate` 里初始化。写成字段初始化会用 `applicationContext`，
而那时它还是 **null** → 第一次启动 Service 必崩 NPE。

---

## 八、让别的进程调用你：`provider.js` + bridge

一个 app 想让**沙箱里的 CLI** 调用它，需要两条通道（框架已提供，只需注册）：

```javascript
// rhinoapp-src/myapp/provider.js
if (typeof registerBridgeHandler === "function" && ctx != null) {
    registerBridgeHandler("myapp", function (method, arg) {
        if (method === "status") return JSON.stringify({ ok: true });
        return JSON.stringify({ ok: false, reason: "unknown-method" });
    });
}
```

两条通道的分工（**两条都要注册**）：

| 通道 | 谁能用 | 代价 |
|---|---|---|
| `content call` → provider | **只有 uid 0**（`rish`）。需要 `ACCESS_CONTENT_PROVIDERS_EXTERNALLY`（`prot=signature`），app uid 永远不满足 | 无 root 时不可用 |
| unix socket → `BridgeRouter` | **任何 uid**，包括 app 自己 | 需要 app 进程活着 |

**op 清单的唯一事实源是 `host.expose`**，不要在 bridge 里写 if-chain 白名单（曾经只接 5 个 op，其余全落
`unknown op`，看起来像协议不匹配）。

**Rhino 特有坑**：`req.optString("op")` 返回 Java String，`op === "list"` **恒为 false**。用 `s(req.optString("op"))`。

---

## 九、给 agent 用的 CLI：`CLI_FOR_AGENTS.md`

**如果你的 app 提供 CLI**，写进 `docs/CLI_FOR_AGENTS.md`（**唯一允许的重复文档**，会同步到
`rhinoapp-src/cli/assets/`，再由 `polyquine-clis` 安装到 `/root/`）。

CLI 的三条硬规则：

1. **`--help` 走 stdout，必须 LF 行尾** —— CR 让 shebang 变 `/system/bin/sh\r`，死于 `bad interpreter`
2. **socket 通道用 `perl` 开，不是 `python3`** —— rootfs 里没有 `python3`；`perl-base` 是 Debian 的
   `Essential: yes`，`IO::Socket::UNIX` 随它一起装。且**用 `find_perl()` 取绝对路径**：`sh -c`（非登录）的 PATH
   是 Android 路径，没有 `/usr/bin`
3. **shell 脚本要有 shebang** —— `extractZip` 用文件开头是否 `#!` 决定是否设执行位

CLI 安装：agent 在沙箱里跑一次 `/root/polyquine-clis`，它把 `cli-bridge` 装到
`/usr/local/lib/polyquine/`、各 CLI 链到 `/usr/local/bin`、指南装到 `/root/CLI_FOR_AGENTS.md`。
**没跑之前每个 CLI 都报「app not reachable」** —— `cli-bridge` 缺失时 CLI 静默跳过 `source`。

---

## 十、WebView 应用：两个必做的检查

如果你的 app 内嵌 WebView 加载**远程/构建产物**的前端（`dsh` / `opencode` / `hermes` / `tui` 都是），声明
`"dependencies": ["proot", "webkit"]` 并用 `WebViewHelper`。

### 1. 必须注入 `earlyPolyfill()`（在 `onPageStarted`）

```javascript
onPageStarted: function (view, u) {
    try {
        view.evaluateJavascript(earlyPolyfill(), null);
    } catch (e) {
        log("early polyfill failed: " + e);
    }
},
```

**为什么**：设备的 WebView 可能很旧且**无法升级**。实测华为 NOP-AN00（HarmonyOS 4.2）只有
`com.huawei.webview 114`，缺 `Promise.withResolvers`(119) / `AbortSignal.any`(116)；小米 Mi 10 Ultra 的
WebView 116 缺 4 个。**不注入的后果是静默的** —— opencode 曾因此只显示「出了点问题 / 版本：1.19.5」，
logcat 里一行错误都没有。

`earlyPolyfill()` 用**逐 API `typeof` 探测**，不做版本判断（厂商会 backport、无 `androidx.webkit`、UA 可改写）。

### 2. WebView 的每个方法都必须在创建它的线程上调

包括 `destroy()`。从 Binder 线程调用 `destroy()` 会抛
`All WebView methods must be called on the same thread`，而 `catch` 吞掉它之后 `destroy` 报告成功、CDP target
却还在。用 `Handler(Looper.getMainLooper())`，**不是** `Context.runOnUiThread`。

### 3. 别指望「白屏检测」通用

`dsh` 有一个：轮询 6 次问 `document.body.innerText.length`，全 0 就换成解释页。它**只对 dsh 有效** ——
dsh 失败时是真白屏（`len=0`）；opencode 失败时自己的错误边界画了「出了点问题」（`len=77`），同样的判据会判
「正常」。**判据是 app 特有的**，不能共享。

详见 [OPENCODE_OLD_WEBVIEW.md](OPENCODE_OLD_WEBVIEW.md)。

---

## 十一、提交前自检 / Before you commit

```sh
# 1. 构建（会跑三个校验任务）
gradlew.bat :app:assembleDebug

# 2. 三个校验任务会拦下这些问题：
#    verifyGeneratedAssets  —— 生成的 fallback 资产缺文件
#    verifyAppDex           —— 声明了 externalDex 却没生成
#    verifyWebviewPolyfill  —— 你用了 WebView 需要但没被 polyfill 覆盖的 API
```

**清单**：

- [ ] `polyapp.json` 的 `render` 与目录树一致（`hummerapp-src` ↔ `hummer`，`rhinoapp-src` ↔ `rhino`）
- [ ] `dependencies` 里每个名字都真实存在
- [ ] 提供 CLI 的话：shebang、LF 行尾、`perl` 绝对路径
- [ ] 内嵌 WebView 的话：`onPageStarted` 注入 `earlyPolyfill()`
- [ ] 需要跨启动存活的状态放 `SingletonRegistry`，不放脚本全局
- [ ] 新增了 CLI/API 的话，更新 `docs/CLI_FOR_AGENTS.md`（唯一允许重复的文档）

---

## 相关文档 / Related

| 文档 | 什么时候读 |
|---|---|
| [APP_DEPENDENCIES.md](APP_DEPENDENCIES.md) | 依赖解析的闭包语义、环检测、出错时的表现 |
| [SCRIPTED_COMPONENTS.md](SCRIPTED_COMPONENTS.md) | 四大组件 proxy 的完整回调表、跨进程、用 JS 手写 IBinder |
| [EXTERNAL_DEX.md](EXTERNAL_DEX.md) | 运行时加载外部 dex 的完整机制 |
| [CLI_FOR_AGENTS.md](CLI_FOR_AGENTS.md) | 每个 CLI 的用法与前提（agent 在沙箱里读的也是这份） |
| [APP_UPDATES.md](APP_UPDATES.md) | app 的更新/备份语义 |
| [PROOT_RUNTIME.md](PROOT_RUNTIME.md) | 沙箱运行时（`RunOnce` / 加锁 / PATH） |
| [OPENCODE_OLD_WEBVIEW.md](OPENCODE_OLD_WEBVIEW.md) | 旧 WebView 的完整实测（版本带、polyfill、白屏检测） |
| [../AGENTS.md](../AGENTS.md) | 全局坑位清单（不只是写 app） |
