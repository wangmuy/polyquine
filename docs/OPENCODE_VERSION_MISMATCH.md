# opencode Web UI 版本不匹配（上游 bug）

## 结论

`opencode web` 报「出了点问题 / 加载应用程序时发生错误」，根因是 **opencode 上游 1.19.6 的二进制内嵌了 1.19.5 的 web 资产**，不是本项目的问题。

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

二进制是 212 MB 的 Bun 编译 ELF。`/assets/index-C7vXRzyb.js` 由服务端从二进制里取出，内容里写着 `1.19.5`；而同一次请求的 `/global/health` 返回 `1.19.6`。同一份二进制对「我是哪个版本」给出两个答案。

## 排除掉的其它解释（都实测过）

- **服务未启动** —— 排除。`127.0.0.1:4096` LISTEN 且有 ESTABLISHED；`/global/health` 返回 `healthy:true`。
- **静态资产 404** —— 排除。`/assets/index-C7vXRzyb.js` 返回 200、2745343 字节、`content-type: text/javascript`；`/assets/index-BUg0Zj3t.css` 返回 200、483072 字节、`text/css`。
- **浏览器能力缺失** —— 排除。通过 CDP 逐项探测，全部可用：`crypto.subtle`、`isSecureContext=true`、`navigator.storage`、`indexedDB`、`structuredClone`、`BroadcastChannel`、`ResizeObserver`、`IntersectionObserver`、`crypto.randomUUID`、`matchMedia`、`serviceWorker`、`ReportingObserver`、`AbortSignal.timeout`、`Array.at`、`Object.hasOwn`。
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

- **对本项目无解**：资产在 opencode 的二进制里，patch 需要等上游重新发布。
- **降级到 1.19.5 可恢复**：那个版本的前后端是配套的。本项目 `opencode` app 的
  `PACKAGE` 常量在 `rhinoapp-src/opencode/` 里；改成 `opencode-ai@1.19.5` 并删掉
  `/root/.opencode_ready` 即可触发重装。
- **也可以在 app 里加一个「前端版本 != 服务端版本」的检测**，把这种上游问题在启动时就报成一句
  明确的话，而不是让用户在 Web UI 里看到一个通用错误页。这需要单独一个 change。
