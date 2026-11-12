# TUI 会话

> 从 [AGENTS.md](../AGENTS.md) 拆出。**只有动 TUI / 终端模拟 / 交互式 PTY 时才需要读。**
> 改 Hummer 应用的普通 JS、改屏幕控制、改沙箱文件系统，都不需要这一页。
>
> 反向链接：[← AGENTS.md](../AGENTS.md) ｜ 相关：[PROOT_RUNTIME.md](PROOT_RUNTIME.md)

本页两节，合起来才完整：

1. **TUI 显示** —— 为什么必须用「真 PTY + 终端模拟器」，以及 `startInteractive` 的三个参数陷阱。
2. **交互会话的生命周期** —— 为什么反复进出会泄漏进程树，以及 id / detach / 杀树的正确做法。

两者缺一不可：第 1 节讲「怎么画」，第 2 节讲「谁来收尾」。

---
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


---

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

