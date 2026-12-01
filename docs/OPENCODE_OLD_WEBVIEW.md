# opencode Web UI 在旧 WebView 上打不开（一个被误诊成版本问题的 WebView 问题）

## 结论（**已修正**）

**最初的结论是错的。** 曾经写成「opencode 上游 1.19.6 的二进制内嵌了 1.19.5 的 web 资产」，理由是前端硬编码 `1.19.5` 而 `/global/health` 返回 `1.19.6`。

在荣耀 ELZ-AN00 上 opencode **正常打开**，而它跑的是**同一份**二进制：同样 `1.19.6`、同样 `/assets/index-C7vXRzyb.js`、同样 2745343 字节、前端同样硬编码 `1.19.5`。所以「版本不匹配」不是原因 —— 一个不匹配的组合能工作。

真正的原因是 **WebView 版本**：

| 设备 | WebView | opencode | `.toReversed()` |
|---|---|---|---|
| HONOR ELZ-AN00 | `com.google.android.webview 157` | **正常** | `function` |
| HUAWEI NOP-AN00 / OCE-AN10 | `com.huawei.webview 114` | 报错 | `undefined` |

opencode 1.19.6 的前端 bundle 里用到了若干现代 API。用 MDN 的 `@mdn/browser-compat-data` 逐个查它们的落地版本，和 WebView 114 对照：

| API | 需要 Chrome | WebView 114 |
|---|---|---|
| `structuredClone` | 98 | 有 |
| `Object.hasOwn` | 93 | 有 |
| `.findLast()` | 97 | 有 |
| `.toReversed()` / `.toSorted()` / `.toSpliced()` / `.with` | 110 | 有 |
| **`Map.groupBy`** | **117** | **缺** |
| **`Promise.withResolvers`** | **119** | **缺** |

**只缺两个，都是 117/119 那一档。** 前端在模块初始化阶段碰到它们就抛异常，渲染出自己的错误边界 —— 就是那句「出了点问题 / 加载应用程序时发生错误」，而它显示的那个「版本：1.19.5」只是同一个 bundle 里的一个常量，与故障无关。

> **这里我先前判断错了一次，值得记下来。** 我最初写的是「缺 `toReversed`/`toSpliced`/`with`」，那是**扫 bundle 里的字符串出现次数**得出的，而出现次数不等于「这个 WebView 没有」。四个数组方法都在 Chrome 110 落地，WebView 114 本来就有。真正的判据是「该 API 的落地版本 > 设备的 WebView 版本」，这需要版本表，不是出现次数。

同一个 WebView 114 也缺 dsh 客户端要的 `Promise.withResolvers` / `AbortSignal.any`，那是 `dsh/lib/EarlyPolyfill.js` 存在的原因；区别是 **opencode 的页面不经过那个 polyfill**（它在自己的 `opencode/index.js` 里建 WebView），所以同一台设备上 dsh 能修而 opencode 不能。

## 证据

| 检查项 | 结果 |
|---|---|
| `npm ls -g` | `opencode-ai@1.19.6`（npm 上的 latest） |
| `/global/health` | `{"healthy":true,"version":"1.19.6"}` |
| 前端 JS 里硬编码的版本常量 | `const cnt="1.19.5"` |
| 页面错误文本 | `版本：1.19.5` |
| 二进制里 `1.19.6` 出现次数 | 6 |
| 二进制里 `1.19.5` 出现次数 | 1 |
| 二进制里 `index-C7vXRzyb`（陈旧 asset 名）出现次数 | 35 |

二进制是 212 MB 的 Bun 编译 ELF。`/assets/index-C7vXRzyb.js` 由服务端从二进制里取出，内容里写着 `1.19.5`；而同一次请求的 `/global/health` 返回 `1.19.6`。同一份二进制对「我是哪个版本」给出两个答案 —— **但这不是故障原因**：荣耀那台跑的是完全相同的二进制，opencode 正常工作。不一致本身是上游的一处瑕疵，只是恰好出现在错误页上，把一个 WebView 问题引向了错误的结论。

## 排除掉的其它解释（都实测过）

- **服务未启动** —— 排除。`127.0.0.1:4096` LISTEN 且有 ESTABLISHED；`/global/health` 返回 `healthy:true`。
- **静态资产 404** —— 排除。`/assets/index-C7vXRzyb.js` 返回 200、2745343 字节、`content-type: text/javascript`；`/assets/index-BUg0Zj3t.css` 返回 200、483072 字节、`text/css`。
- **浏览器能力缺失** —— **这条当初排除错了，它就是原因。** 当时探测的 15 个 API 确实都在，但那是一份**自己挑的清单**，没有覆盖 opencode bundle 真正用到的 `Array.prototype.toReversed` / `toSpliced`。教训：探测「浏览器够不够新」不能凭印象列一组 API，要从**实际 bundle**里扫出它引用了哪些，再逐个查。
- **页面内 fetch 被拦** —— 排除。在页面上下文里执行 `fetch("/global/health")` 得到 `200 {"healthy":true,"version":"1.19.6"}`；`/global/event` 也 200。
- **JS 加载失败** —— 排除。`document.scripts.length === 2`，`document.querySelector("#root").children.length === 1`（错误边界已挂载）。
- **网络/证书** —— 排除。全部走 `127.0.0.1`。

## 版本时间线

```
1.19.5  2026-10-28
1.19.6  2026-11-17   ← 内嵌的仍是 1.19.5 的前端
```

## 静态版本表：能判断什么，不能判断什么

MDN 的 [`@mdn/browser-compat-data`](https://github.com/mdn/browser-compat-data) 可以离线查询，**`webview_android`
与 `chrome` 的 `version_added` 在抽查的 7 个特性上逐个相同（7/7）**，所以「某个 API 需要哪个 WebView 版本」是
一个可静态回答的问题。本项目据此加了构建期检查 `verifyWebviewPolyfill`（`hummerapp-src/dsh/webview-apis.cjs`
＋ `scan-webview-apis.cjs`）。

**它不能取代运行期的 `typeof` 探测**，三个原因是实测出来的：

1. **路径写错会静默返回 not found。** `javascript.builtins.structuredClone` 查不到（真名是 `api.structuredClone`），
   一个凭记忆写路径的静态表会把「我写错了」和「平台不支持」混为一谈。运行期 `typeof` 问的是真机，不会犯这个错。
2. **部分实现会被「首个版本」抹平。** `AbortSignal.timeout` 在 BCD 里同时记着 `124` 和 `103–123`（后者
   `partial_implementation: true`，超时时抛 `AbortError` 而不是 `TimeoutError`）。任何「取 `version_added`
   最小值」的表都会判 110 支持，然后拿到错误的语义。
3. **厂商 backport 不在数据里。** BCD 描述的是 Chrome 上游，不是 `com.huawei.webview 114.0.5.302` 这个构建。

所以分层是：**静态表决定「该检查哪些」，运行期探测决定「实际补哪些」**。构建期检查管的是**本仓库自己写的
JS**（`hummerapp-src/dsh/` 及其 `lib/`），它看不到设备上 `npm install` 下来的 dsh bundle —— 那一半靠
`DshWebViewActivity.js` 打出的 `early polyfill for …/: <补了哪些>` 日志，两者合起来才覆盖完整。

**这个检查第一次运行就纠正了本文档的一个错误结论**：我原先写「缺 `toReversed`/`toSpliced`/`with`」，
那是扫 bundle 字符串出现次数得出的；查了版本表才发现这四个是 Chrome 110、WebView 114 本来就有，
真正缺的只有 `Map.groupBy`(117) 和 `Promise.withResolvers`(119)。**出现次数不是判据，落地版本与设备版本的
大小关系才是。**

## 两档缺口：API 可以补，语法不能

这是本页最该记住的一条。同一台 HUAWEI EML-AL00（Android 10）切到
`com.google.android.webview 83.0.4103.106` 后实测：

    early polyfill for http://127.0.0.1:3080/:
      Promise.withResolvers,AbortSignal.any,Array.fromAsync,Object.groupBy,Map.groupBy

    Uncaught SyntaxError: Unexpected token '='
      source: http://127.0.0.1:3080/ (50)
      source: http://127.0.0.1:3080/assets/index-Ciz7DZxv.js (2)

**polyfill 五个全补上了，页面仍然一片空白。** 扫 dsh 的 bundle 得到原因：

    index-Ciz7DZxv.js (1.09 MB)   ??= x24  ||= x1  &&= x1
    vendor-BUMdD3V7.js  (742 KB)  ??= x2   ||= x5

`??=` / `||=` / `&&=` 是 Chrome 85 的**语法**，而语法是**解析期**的：引擎在执行任何一行之前要先解析整个
脚本，所以一个 `??=` 就让这个 1 MB 的文件根本不会运行 —— polyfill、shim、fallback 全都无从谈起。
API 缺口是运行期的，可以在脚本执行前把函数定义出来；这两类不能混为一谈。

于是有三档，`verifyWebviewPolyfill` 会把它们打出来：

    bands: < 85 unrunnable (syntax) | 85..119 polyfill required | >= 119 nothing to patch

| 档位 | WebView | 表现 | 已测设备 |
|---|---|---|---|
| 低于语法线 | < 85 | **不可能工作**，补什么都无用 | Chrome 83（强制切换后实测） |
| 语法线到 API 线 | 85–119 | **polyfill 让它工作** | 华为 HarmonyOS 4.2 / 114 |
| API 线以上 | ≥ 119 | 无需补，运行期报 `none` | 华为 Android 10 / 132、荣耀 / 157 |

**所以对低于 85 的设备，正确的做法是直接说明「这台跑不了」，而不是继续加 polyfill。** 这也是构建期检查
把语法和 API 分开报的原因：语法缺口在构建期就该失败，因为它不可能在运行期被修复。

## 用户看到什么：从白屏到一句话

修之前，Chrome 83 上的全部症状是：加载页消失 → **纯白屏**，没有任何文字。`onPageFinished` 只做了一件事
（隐藏进度条），没有任何地方判断「页面到底画出来了没有」。控制台里那两行 `SyntaxError` 只在 logcat。

现在 `onPageFinished` 会poll 六次，每次问页面「你有多少可见文本」，全为 0 就替换成解释页：

    W DshWebView: blank page after 6 probe(s) on http://127.0.0.1:3080/?token=… (WebView 83, text=0):
                    the client's bundle did not run

用户看到的是：

    This WebView is too old to run DeepSeek Harness
    The page loaded but produced nothing: the client's JavaScript uses syntax this engine cannot
    parse, and syntax cannot be patched at runtime.
    WebView: Chrome 83
    URL: http://127.0.0.1:3080/?token=…

### 判据换过三次，每次都是被实测推翻的

这一节值得留着，因为前两个判据都「看起来合理」：

| 判据 | 结果 | 为什么错 |
|---|---|---|
| `document.body.children.length > 0` | **假通过** | Chrome 83 上 dsh 的 `index.html` 有骨架 DOM（children=1，后来 2），bundle 在第 2 行就抛了。**DOM 存在不等于画出来了。** |
| 立即检查（不轮询） | **误报** | 健康设备（WebView 132）上 `onPageFinished` 时 `children=0` —— 文档还在组装。 |
| **`document.body.innerText.length > 0` + 轮询 6 次** | 正确 | 骨架无内容得 0，正常 UI 得 24–464。健康设备 1–2 次就通过，坏设备 6 次全 0。 |

### 三个自己踩的坑

1. **轮询会量到自己插入的错误页。** `report()` 用 `loadDataWithBaseURL` 换页 → 又触发一次 `onPageFinished`
   → 新轮询读到了 464 字符的解释页，报 `page rendered … text=464`。这是**自己造成的通过**。
2. **token URL 会重定向，所以有两个轮询并发。** `/?token=…` → `/`，A、B 两个轮询同时跑，B 在 A 报告**之前**
   就启动了。只在入口检查标记拦不住 B —— 必须在**每次轮询**时都检查。两次都在 "6 probe(s)" 停下，这个细节
   就是两个轮询的指纹。
3. **探针不要返回 JSON。** 返回 `JSON.stringify({...})` 意味着在一段用字符串拼接出来的 JS 里再嵌引号，
   两版都写成 `SyntaxError`（加载期，页面全废）。改成**返回一个整数**，不需要任何转义。

`about:` / `data:` 开头的 URL 在 `checkPageRendered` 和 `onPageStarted` 两处都被跳过，这样「我们自己的错误页」
不会被反复判定。

## 复现与诊断的方法（保留下来，下次可直接用）

opencode 的 WebView 开了 devtools（`webview_devtools_remote_<pid>`），所以可以从沙箱里连 CDP 读页面状态，不需要改 app：

```bash
# 1. 找 pid（app 进程，不是沙箱进程）
adb shell "cat /proc/net/unix | grep -o 'webview_devtools_remote_[0-9]*' | sort -u"

# 2. 列 target，拿 webSocketDebuggerUrl
perl -MIO::Socket::UNIX -e '...Peer => "\0webview_devtools_remote_$PID"...' -e 'GET /json/list HTTP/1.1'

# 3. Runtime.evaluate 读页面（需要手搓 WebSocket 帧：node 的 net 连抽象 socket，
#    Sec-WebSocket-Key 握手，masked text frame）
```

本仓库的 `rhinoapp-src/opencode/index.js` 也有 `dumpPageState(tag)`，在页面里执行一段 JS 并把
`title` / `scripts` / `bodyLen` / `innerText` 打进 logcat（`OCPAGE:` 前缀）。它给出的是第一层症状
（`bodyLen=77 text=出了点问题…`），定位到「前端渲染了错误边界」；要点开真正的堆栈必须用 CDP。

## 影响与可选处置

- **旧 WebView 上不可用**：需要 Chrome 110+ 的 `Array.prototype` 方法，而 HarmonyOS 4.2 的 `com.huawei.webview`
  冻在 114 且无法升级（`dumpsys webviewupdate` 只有一个 provider）。这不是本项目能修的。
- **可以按 dsh 的做法修**：给 `opencode/index.js` 的 `onPageStarted` 注入同样的 polyfill，并补上
  `Array.prototype.toReversed` / `toSpliced` / `toSorted` / `with`（当前 `EarlyPolyfill.js` 明确**不补**这四个，
  理由写的是「client 未引用」—— 那只对 dsh 客户端成立，opencode 有自己的 bundle）。
  补之前要确认这几条实现正确（`toSorted` 的排序稳定性、`with` 的越界行为），错补比不补更难查。
- **升级 WebView 也可恢复**：装一个更新的 provider（`com.google.android.webview` 或 Chrome）并切换，
  `dumpsys webviewupdate` 会列出候选。HarmonyOS 上通常没有可选的新 provider。
- **也可以在 app 里加一个「前端版本 != 服务端版本」的检测**，把这种上游问题在启动时就报成一句
  明确的话，而不是让用户在 Web UI 里看到一个通用错误页。这需要单独一个 change。
