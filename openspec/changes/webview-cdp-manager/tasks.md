# Tasks

> **English + 简体中文.** Each task states its requirement in English, then the same requirement in Chinese as
> its own paragraph. Commands, paths and measured numbers appear once.
> **双语。** 每条任务先用英文陈述，再用中文单独成段陈述同一条要求。命令、路径与实测数字只出现一次。
>
> Tasks 1–2 are the app, 3–4 the CLI without a proxy, 5 the forwarder, 6–7 documentation and end-to-end
> verification.
>
> 任务 1–2 是 app，3–4 是不带代理的 CLI，5 是转发器，6–7 是文档与端到端验证。

## 1. App scaffold and WebView lifecycle 应用骨架与 WebView 生命周期

- [x] 1.1 Create `rhinoapp-src/webviews/` with `polyapp.json` (`"render": "rhino"`) and an `index.js` that renders a minimal status screen; verify the app appears in the launcher and opens without a blank window.

  **中文。** 建立 `rhinoapp-src/webviews/`，含 `polyapp.json`（`"render": "rhino"`）与一个渲染最小状态页的 `index.js`；验证该 app 出现在启动器里，且打开时不是白屏。

- [x] 1.2 Implement `lib/Webviews.js` with the name→WebView table and `create(name, url)`: `1x1`, `TYPE_APPLICATION_OVERLAY`, `alpha=0`, `FLAG_NOT_FOCUSABLE|FLAG_NOT_TOUCHABLE`, added via `WindowManager.addView` on the main thread; verify with two WebViews that both appear in `/json/list` and neither is visible on screen.

  **中文。** 实现 `lib/Webviews.js`，含 name→WebView 表与 `create(name, url)`：`1x1`、`TYPE_APPLICATION_OVERLAY`、`alpha=0`、`FLAG_NOT_FOCUSABLE|FLAG_NOT_TOUCHABLE`，在主线程上通过 `WindowManager.addView` 加入；用两个 WebView 验证两者都出现在 `/json/list` 里，且屏幕上两者都看不见。

- [x] 1.3 Make `create` reject a duplicate name and a blank name, and make it wait until the overlay window is actually attached before returning (measured: `addView` returns with `isAttachedToWindow()==false` and the view attaches ~3s later, so an immediate `/json/list` would look empty); verify by creating the same name twice, a blank name, and asserting that `/json/list` shows the target immediately after `create` returns. Note: revoking `SYSTEM_ALERT_WINDOW` does **not** make `addView` fail on this ROM (measured — the window is added anyway), so that branch cannot be exercised here; the appop is still set before testing because its absence is what makes the overlay fail on stricter devices.

  **中文。** 让 `create` 拒绝重复名字与空名字，并让它在返回之前等到 overlay 窗口真正 attach（实测：`addView` 返回时 `isAttachedToWindow()==false`，视图约 3 秒后才 attach，所以立刻读 `/json/list` 会看起来是空的）；验证方式是重复建同名、建空名，并断言 `create` 返回后 `/json/list` 立刻就显示该 target。注意：在这台 ROM 上撤销 `SYSTEM_ALERT_WINDOW` **不会**让 `addView` 失败（实测 —— 窗口照样加上了），所以这条分支在这里无法覆盖；测试前仍然设置该 appop，因为它的缺失正是更严格的设备上 overlay 失败的原因。

- [x] 1.4 Implement `list()` returning name, url, title and size per WebView; verify by creating two and confirming both appear with their own names and URLs.

  **中文。** 实现 `list()`，为每个 WebView 返回 name、url、title 与尺寸；建立两个来验证，确认两者都以各自的名字与 URL 出现。

- [x] 1.5 Implement `destroy(name)` doing `removeView` **and** dropping the table entry; verify the overlay window is gone, the name disappears from `list`, and the target is gone from `/json/list`.

  **中文。** 实现 `destroy(name)`，做 `removeView` **并**删除表中的条目；验证 overlay 窗口已消失、该名字从 `list` 里消失、且该 target 从 `/json/list` 里消失。

- [x] 1.6 Enforce calling `WebView.setWebContentsDebuggingEnabled(true)` before any WebView is created; verify `/proc/net/unix` contains `@webview_devtools_remote_<pid>` after `create`.

  **中文。** 强制在创建任何 WebView 之前调用 `WebView.setWebContentsDebuggingEnabled(true)`；验证 `create` 之后 `/proc/net/unix` 里含 `@webview_devtools_remote_<pid>`。

## 2. Provider surface (content call) provider 接口面

- [x] 2.1 Add `provider.js` handling `create`, `list`, `destroy` and `app-pid`, each returning `{ok:...}` and never throwing across the binder; verify each method with `content call` from `adb shell`.

  **中文。** 新增 `provider.js`，处理 `create`、`list`、`destroy` 与 `app-pid`，每个都返回 `{ok:...}`，且永不把异常抛过 binder；从 `adb shell` 用 `content call` 逐个验证。

- [x] 2.2 Make every failure name its cause (duplicate name, unknown name, addView failure) rather than returning a generic error; verify each of the three failures produces a distinct message.

  **中文。** 让每一种失败都点明原因（重名、未知名字、addView 失败），而不是返回一条笼统的错误；验证这三种失败各自产出不同的消息。

- [x] 2.3 Document the provider contract in the app's `index.js` header — method names, argument shapes, and the fact that `app-pid` exists because the CDP socket name is pid-based; verify the documented calls work exactly as written.

  **中文。** 在 app 的 `index.js` 头部记录 provider 契约 —— 方法名、参数形状，以及 `app-pid` 之所以存在是因为 CDP socket 名基于 pid；验证文档里写的调用与写的一模一样能用。

## 3. CLI: app-directed commands CLI：面向 app 的命令

- [x] 3.1 Create `rhinoapp-src/webviews/assets/webviews` (LF line endings, shebang `/system/bin/sh`) with `create`, `list`, `destroy` and `app-pid` over `content call`; verify `webviews --help` prints usage and exits 0.

  **中文。** 建立 `rhinoapp-src/webviews/assets/webviews`（LF 行尾，shebang 为 `/system/bin/sh`），通过 `content call` 提供 `create`、`list`、`destroy` 与 `app-pid`；验证 `webviews --help` 打印用法并以 0 退出。

- [x] 3.2 Implement the transport boundary so `content call` is one implementation behind a single call site; verify `webviews list` works with Android commands available in the sandbox.

  **中文。** 实现通道边界，使 `content call` 只是单一调用点后面的一个实现；验证在沙盒内「Android 命令」可用时 `webviews list` 能工作。

- [x] 3.2b Implement the second transport: a unix-socket bridge served by the app process, selected when `content call` is unavailable (sandbox without Android commands); verify `webviews list` succeeds in the sandbox with Android commands disabled.

  **中文。** 实现第二种通道：由 app 进程提供的 unix socket 桥，在 `content call` 不可用时选用（沙盒内没有 Android 命令）；验证在关闭 Android 命令的沙盒里 `webviews list` 仍然成功。

- [x] 3.2c Make the transport choice explicit and observable — the CLI reports which transport it used, and a forced override exists for testing; verify both transports can be forced and each reports itself.

  **中文。** 让通道选择显式且可观察 —— CLI 报告它用了哪条通道，并提供一个供测试使用的强制开关；验证两条通道都能被强制，且各自如实报告自己。

- [x] 3.3 Report the provider being unreachable as its own distinct exit code and message, not as a generic failure; verify by stopping the app and running `webviews list`.

  **中文。** 把「provider 不可达」报成一个独立退出码与消息，而不是笼统的失败；停掉 app 后跑 `webviews list` 来验证。

## 4. CLI: CDP discovery without a proxy CLI：不经代理的 CDP 发现

- [x] 4.1 Implement abstract-socket HTTP in perl using `IO::Socket::UNIX`, issuing `HTTP/1.1` **without** `Connection: close`; verify `webviews targets` prints the target list from inside the proot sandbox.

  **中文。** 用 `IO::Socket::UNIX` 在 perl 里实现抽象 socket 上的 HTTP，发 `HTTP/1.1` 且**不带** `Connection: close`；验证在 proot 沙盒内 `webviews targets` 能打印出 target 列表。

- [x] 4.2 Add a regression test for the transport rule (`cdp-probe`): assert that HTTP/1.1 is answered both with and without `Connection: close`, and that HTTP/1.0 is not answered at all; verify all three counts are reported under an `IO::Select` timeout so an unanswered request cannot hang the check.

  **中文。** 为这条通道规则加一个回归检查（`cdp-probe`）：断言 HTTP/1.1 带与不带 `Connection: close` 都应答，而 HTTP/1.0 完全不应答；验证三种计数都在 `IO::Select` 超时下报出，使一条无应答的请求不能把检查挂死。

- [x] 4.3 Document, in the CLI's own `--help` and header, that **HTTP/1.0** is rejected by the endpoint; verify the help text states it.

  **中文。** 在 CLI 自己的 `--help` 与文件头里记录：被该端点拒绝的是 **`HTTP/1.0`**；验证帮助文本确实这么写。

  **This task also named `Connection: close` as rejected, and that was wrong.** Measured (design Context 3):
  HTTP/1.1 with or without `Connection: close` both answer `200 OK` with 610 bytes; only HTTP/1.0 is accepted and
  then never answered. The CLI's own text is correct — it says "The endpoint answers HTTP/1.1 — with or without
  `Connection: close` … Only HTTP/1.0 is refused" — so this task asserted a rule that both the implementation and
  the measurements contradict. Corrected rather than left as-is: a task marked done that states the opposite of
  the code is worse than no task.

  **这条任务原本也把 `Connection: close` 列为被拒绝，那是错的。** 实测（design Context 3）：带不带
  `Connection: close` 的 HTTP/1.1 都返回 `200 OK`、610 字节；只有 HTTP/1.0 是接受之后永不应答。CLI 自己的
  文本是对的，所以这条任务在断言一条实现与实测都否定的规则。已改正——一条标为完成、却与代码相反的任务，
  比没有这条任务更糟。

## 5. The forwarder 转发器

- [x] 5.1 Implement the forwarder in perl: bind `127.0.0.1:<port>`, `flock` a per-name lock so a second instance is refused, report the port before serving, and exit on idle timeout or `SIGTERM`; verify `webviews cdp --name <n>` reports a port and serves while it runs. Note: it runs in the foreground — a process started inside proot cannot outlive the invocation (measured, see design D11).

  **中文。** 用 perl 实现转发器：绑定 `127.0.0.1:<port>`、对每名字的锁做 `flock` 使第二个实例被拒、在开始服务之前报出端口、并在空闲超时或收到 `SIGTERM` 时退出；验证 `webviews cdp --name <n>` 报出一个端口并在运行期间提供服务。注意：它在前台运行 —— proot 内启动的进程无法比这次调用活得更久（实测，见 design D11）。

- [x] 5.2 Make it protocol-aware: terminate the agent's connection, fetch `/json/list` upstream, and serve `/json/version` and `/json/list` filtered to the one target the port represents; verify `GET /json/list` on the port returns exactly one target.

  **中文。** 让它懂协议：终结 agent 的连接、向上游取 `/json/list`、并把 `/json/version` 与 `/json/list` 服务出去（`/json/list` 过滤到该端口所代表的那一个 target）；验证在该端口上 `GET /json/list` 恰好返回一个 target。

- [x] 5.3 Relay WebSocket frames for `/devtools/page/<targetId>`, hand-rolling the upgrade (accept key) and frame masking without `MIME::Base64` or `Digest::SHA`; verify a CDP `Runtime.evaluate` sent through the port returns the expected value.

  **中文。** 为 `/devtools/page/<targetId>` 中继 WebSocket 帧，手写 upgrade（accept key）与帧掩码，不使用 `MIME::Base64` 或 `Digest::SHA`；验证经该端口发出的 CDP `Runtime.evaluate` 返回预期值。

- [x] 5.4 Implement port allocation: honour an explicit `--port` and fail when it is taken, choose a free port when none is given, and report the chosen port in both cases; verify with an occupied port and with no port at all.

  **中文。** 实现端口分配：尊重显式 `--port` 且在该端口被占用时失败、未指定时选一个空闲端口，并在两种情况下都报出所选端口；用一个被占用的端口和完全不给端口各验证一次。

- [x] 5.5 Refuse a second forwarder for the same name via `flock`, naming the conflict; verify two concurrent invocations end with one serving and one failing.

  **中文。** 通过 `flock` 拒绝同一名字的第二个转发器，并点明冲突；验证两个并发调用最终一个在服务、一个失败。

- [x] 5.6 Treat "connected but zero bytes" as a failure rather than an empty result, so a stale listener cannot be mistaken for a page with no targets; verify by pointing the forwarder at the socket of a killed app and asserting it reports unreachable.

  **中文。** 把「连上了但零字节」当作失败，而不是空结果，这样僵死的监听不会被误认成「一个没有 target 的页面」；验证方式是把转发器指向一个已被杀掉的 app 的 socket，断言它报不可达。

- [x] 5.7 Re-resolve `name → targetId` on every request rather than caching it, so an app restart or a recreated WebView needs no forwarder restart; verify that recreating the WebView under the same name keeps the port serving the new target.

  **中文。** 每次请求都重新解析 `name → targetId`，不做缓存，这样 app 重启或 WebView 重建都不需要重启转发器；验证在同一名字下重建 WebView 后，该端口继续服务新的 target。

## 6. Documentation 文档

- [x] 6.1 Write `docs/WEBVIEW_CDP.md` covering: the architecture diagram, why the forwarder is in the sandbox, the HTTP/1.1 transport rule, and the shared-session limitation; verify every command in it runs as written against a freshly started app.

  **中文。** 编写 `docs/WEBVIEW_CDP.md`，覆盖：架构图、转发器为什么在沙盒里、HTTP/1.1 通道规则、以及 session 共享这一限制；验证其中每条命令都能在刚启动的 app 上按原文跑通。

- [x] 6.2 Add the new app to `REFERENCE.md` with per-capability `file:line-range` and function names, matching that file's existing format; verify each cited range points at the function it names.

  **中文。** 把这个新 app 加进 `REFERENCE.md`，按能力给出 `file:line-range` 与函数名，与该文件既有格式一致；验证每个引用的行区间确实指向它点名的那个函数。

- [x] 6.3 Note the shared-session limitation in `AGENTS.md` under the new app's section, in the same style as the other known-trap entries; verify the entry names the consequence rather than only the API.

  **中文。** 在 `AGENTS.md` 里该新 app 的小节下记录 session 共享这一限制，风格与其他已知坑位条目一致；验证该条目陈述的是后果，而不只是 API。

## 7. Integration verification 集成验证

- [x] 7.1 Run the end-to-end path on device: create two WebViews, give each a port, drive a distinct CDP command through each, and assert the replies differ and match their own page; verify both ports serve independently and simultaneously.

  **中文。** 在真机上跑端到端链路：建两个 WebView、各给一个端口、通过各自端口驱动一条不同的 CDP 命令，断言两条回复不同且各自匹配自己的页面；验证两个端口独立且同时服务。

- [x] 7.2 Verify `destroy` mid-session: destroy one of the two while its port is being used, and confirm that port reports a clear failure while the other port keeps working.

  **中文。** 验证会话中途 `destroy`：在其中一个端口正被使用时销毁对应的那个 WebView，确认该端口报出清楚的失败，而另一个端口继续工作。

- [x] 7.3 Run the full existing test suite and confirm no regression.

  **中文。** 跑完整的既有测试套件，确认没有回归。

## Workflow follow-up 后续流程

- Archive the change once implementation and review are complete.

  **中文。** 实现与评审完成后归档该 change。

- Verify the archived result.

  **中文。** 验证归档后的结果。
