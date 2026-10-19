# opencode 应用（`rhinoapp-src/opencode/`）

opencode（https://opencode.ai/docs/web/）的 web UI。这是 `AGENTS.md` 里 opencode 一节的展开，单独成文是因为 `AGENTS.md` 已到工作区指令预算上限（65536 字节），继续堆会导致被截断。

## 为什么是 rhino 应用

`index.js` **就是** WebView host，manifest 里 `render: "rhino"`，所以首页点 Load **直接进入**、没有中间页。

这不只是观感问题：中间页是返回栈的额外一层，退出会落在它上面、回首页要按两次 Back —— 与 pi 那个已修的 bug（`5d3c7b1`）是同一类。用这个形状从结构上避免了。

**它原本是 Hummer 页面**：`index.js`（落地页 + 一个「Open OpenCode」按钮）+ `page.js`（`native_openWeb` 桥）+ `OpenCodeWebViewActivity.js`（WebView host）。那个按钮就是被去掉的中间页，现在三个文件合并成一个 `index.js`。

顺带删掉了 `syncOpencodeAssets` / `syncOpencodeLibs`：那两个任务生成的 `assets/opencode/` 是**死代码** —— `ScriptExecutor.load()` 的 `assetDir` 硬编码默认 `"dsh"`，`ScriptedActivity` 从不传别的值，所以那份 fallback 永远不会被读到（rhino 应用如 pi/tui 也都没有 fallback）。

## 三处照抄 dsh 会坏的地方

- **不是 Node 程序**。npm 包 `opencode-ai` 只含 4 个文件，真正的载荷是 **Bun 编译的原生 ELF**，通过 `optionalDependencies`（`opencode-linux-arm64`，**185 MB**）下发。所以 Node 只负责**安装**，二进制直接执行。实测沙箱内 `opencode --version` → `1.19.3`（rootfs 是 Debian 12 / glibc 2.36，够用；本机 CPU 有 asimd/sha512，用普通 arm64 构建而非 `baseline`）。
- **安装必须允许 lifecycle scripts**（与 pi 相反）。pi 用 `--ignore-scripts`，而 opencode 的 `postinstall` **正是**挑选并链接平台二进制的那一步；关掉它装完 `bin/` 是空的、没有可执行文件。
- **就绪行在 stderr**（这条最容易踩）。实测 stdout **0 字节**，整个 banner 连 `Web interface: http://127.0.0.1:4096/` 都在 **stderr**。而 dsh 的判定是 `!isError && line.indexOf(marker) >= 0`（dsh 的行在 stdout）。**照抄 dsh 的 `!isError` 就永远匹配不上**，app 会一直停在 loading 页而服务器其实已经起来了。`OpenCodeHelper.readyUrlFrom` 与它的**调用点**都**不能**带 `isError` —— 回归测试把两处都钉住（早先只查 helper 内部，把判断挪到调用点的变异能溜过去）。
- **端口必须钉死**：opencode 默认 `--port 0`（**随机端口**），那样就绪行无法当作常量匹配。dsh 可以用固定 3080，opencode 必须显式 `--port 4096`。

## 多服务器槽位（`ProotRuntime.start` 的 `slot` 参数）

`start()` 原本把进程存在**单个全局键**下，于是第二个服务器调 `start()` 会**被静默忽略**（"sandbox already running"），那个 app 随后会去加载一个**没人监听的 URL**。现在按 `slot` 分键（`proot-runtime` / `proot-runtime:<name>`，默认槽位保持原键以兼容旧进程），进程 marker 也带槽位名。**真机实测两者共存**（`dsh-managed-dsh` + `dsh-managed-opencode`，两个 pid 同时存活）。`findOrphanedSessions` 相应改成跳过**所有** `dsh-managed*`（不只是精确相等），否则托管服务器会被误当成可接管的交互会话。

## 其它两条

- **`rm -f /root/node/bin/opencode || true` 里的 `|| true` 是必需的**：脚本用了 `set -e`，而这个预清理的作用**正是**让中断的安装可恢复 —— 它自己不能成为中断的原因。实测：一个 root 拥有的残留软链（我的探针留下的）app 删不掉，`set -e` 让整轮在 npm 之前就退出，真正的错误被 `rm: Operation not permitted` 掩盖。**标记也只在验证过二进制存在后才写**（与 pi 同）。
- **验证方式**：WebView 是 canvas，uiautomator 读不到文字、截图也无法断言，所以 `index.js` 里有 `dumpPageState()`，走 console 通道把 DOM 状态打到 logcat（`OCPAGE:` 前缀，与 tui 的 `SCREEN` dump 同一套路）。必须**延迟** dump（SPA 在 `onPageFinished` 之后才渲染）。实测输出证明 HTML 解析、bundle 执行、UI 渲染三件事，HTTP 层另有 `status 200 / text/html / /api/health 200` 佐证：

  ```
  OCPAGE:loaded:title=OpenCode scripts=2 bodyLen=34 text=项目 添加项目 这里还没有内容 创建一个会话以开始。 设置 帮助
  ```

## 回归测试

`OpenCodeAppJsTest`（4 例）钉住 stderr 检测、安装契约、slot 接线，以及 `render: "rhino"`（没有它就会退回 Hummer 页面渲染，中间页问题复发）。
