# opencode Web UI 在旧 WebView 上打不开（一个被误诊成版本问题的 WebView 问题）

## 结论（**已修正**）

**最初的结论是错的。** 曾经写成「opencode 上游 1.19.6 的二进制内嵌了 1.19.5 的 web 资产」，理由是前端硬编码 `1.19.5` 而 `/global/health` 返回 `1.19.6`。

在荣耀 ELZ-AN00 上 opencode **正常打开**，而它跑的是**同一份**二进制：同样 `1.19.6`、同样 `/assets/index-C7vXRzyb.js`、同样 2745343 字节、前端同样硬编码 `1.19.5`。所以「版本不匹配」不是原因 —— 一个不匹配的组合能工作。

真正的原因是 **WebView 版本**：

| 设备 | WebView | opencode | `.toReversed()` |
|---|---|---|---|
| HONOR ELZ-AN00 | `com.google.android.webview 157` | **正常** | `function` |
| HUAWEI NOP-AN00 / OCE-AN10 | `com.huawei.webview 114` | 报错 | `undefined` |

opencode 1.19.6 的前端 bundle 里用了 **`.toReversed()` 5 次**和 **`.toSpliced()` 2 次**（Chrome 110+ 的 `Array.prototype` 方法），另外还有 `Map.groupBy`、`Promise.withResolvers`、`structuredClone`、`Object.hasOwn`、`.findLast()`。WebView 114 没有前两个，于是前端在模块初始化阶段抛异常，渲染出自己的错误边界 —— 就是那句「出了点问题 / 加载应用程序时发生错误」，而它显示的那个「版本：1.19.5」只是同一个 bundle 里的一个常量，与故障无关。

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
