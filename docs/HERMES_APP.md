# hermes 应用

**English.** Hosting Hermes Agent's Web workspace in a WebView, from a git checkout installed on the device.

**中文。** 在 WebView 里承载 Hermes Agent 的 Web 工作区，agent 本体在设备上从 git checkout 安装。

---

## 为什么不是 `curl … | bash`

**English.** The one-line installer works here, but Hermes needs **three** one-line source patches that a
pipeline cannot apply. All three have the same root cause.

**中文。** 一行安装命令在本机可用，但 Hermes 需要**三处**一行的源码 patch，管道式安装施加不了。三处同一根因。

```
proot -0（fake root）下的 os.getuid()  -> 0
内核回答的 SO_PEERCRED                 -> 10426（真实 Android uid）
                                      永不相等
```

**English.** Hermes authenticates local clients by comparing their uid to its own. `proot -0` emulates
`os.getuid()` but **cannot** emulate the socket credential — that is answered by the kernel. So every such
comparison fails, and fixing one only moves the failure to the next:

**中文。** Hermes 通过比较客户端 uid 与自身 uid 来认证本地客户端。`proot -0` 能伪造 `os.getuid()`，但
**伪造不了** socket 凭证 —— 那是内核回答的。所以每处比较都失败，只修一处只会把失败推移到下一处：

| # | 位置 | 未 patch 时的报错 |
| --- | --- | --- |
| 1 | `gateway/webapp_listener.py` `_one_use_links_work()` | ticket 兑换 403 |
| 2 | `hermes_cli/gateway_runtime_discovery.py` `connect_private()` | `inaccessible: unsafe_control_peer` |
| 3 | `gateway/control_socket.py` `_posix_peer_subject()` | `authenticated private request required` |

**English.** Each patch takes the path Hermes **already has** for platforms where the proof is unavailable
(macOS, the BSDs, WSL). Its own test suite exercises that path:
`register_control_verbs(..., links_checked=False)  # as on macOS, the BSDs and WSL`.

**中文。** 三处都改成走 Hermes **本就为**「无法证明」的平台（macOS/BSD/WSL）准备的路径。它自己的测试套件
就在用那条路：`register_control_verbs(..., links_checked=False)  # as on macOS, the BSDs and WSL`。

**English.** **Not patched, deliberately:** `_posix_peer_subject` 里的 `home.lstat().st_uid != os.getuid()`。
proot emulates `lstat`, so that comparison already passes — verified by printing each comparison on the device.

**中文。** **有意不改**：`_posix_peer_subject` 里的 `home.lstat().st_uid != os.getuid()`。proot 会伪造
`lstat`，该比较本就通过 —— 在设备上逐个打印验证过。

---

## 安装：分阶段，patch 插在中间

**English.** `install.sh` has an official staged interface (`--manifest` lists stages, `--stage NAME` runs
one), so no fork and no edited copy of the installer is needed:

**中文。** `install.sh` 有官方分阶段接口（`--manifest` 列出阶段、`--stage NAME` 跑一个），所以既不用 fork
也不用改一份副本：

```sh
prerequisites → repository → [三处 patch] → venv → python-deps → config → products → [bundle 预构建]
```

**English.** Measured: the patches survive every later stage, and an already-patched tree is left untouched on
re-run.

**中文。** 实测：patch 在后继所有阶段后仍在，重跑时已 patch 的树不被改动。

### 两个环境设置，缺一不可

| 设置 | 不加会怎样（实测） |
| --- | --- |
| `HOME=/root` | `HERMES_HOME` 落在 `/.hermes` 而不是 `/root/.hermes` |
| 不传 `--link2symlink` | `uv` 报 `failed to hardlink file`，整个安装中止于 `pm install failed` |

**English.** `--link2symlink` was **hardcoded** in `ProotRuntime.buildArgvPrefix`; it now takes
`options.noLink2Symlink`, defaulting to the old behaviour. `UV_LINK_MODE=copy` does **not** help — Hermes' `pm`
filters every `UV_*` variable except index settings, so the option never reaches `uv`.

**中文。** `--link2symlink` 原本**硬编码**在 `ProotRuntime.buildArgvPrefix` 里；现在接受
`options.noLink2Symlink`，默认保持原行为。`UV_LINK_MODE=copy` **无效** —— Hermes 的 `pm` 会过滤掉除 index
之外的所有 `UV_*` 变量，这个设置根本到不了 `uv`。

---

## bundle 必须在安装期构建

**English.** `hermes webapp` builds the renderer when stale, and that build runs `pnpm install`, which fails
from the app uid:

**中文。** `hermes webapp` 在渲染器过期时会构建它，而构建跑 `pnpm install`，在 app uid 下失败：

```
Error: ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK
  Failed to open the store operation lock at "/tmp/pnpm-store-operation-locks-0/all-stores.lock":
  Permission denied (os error 13)
```

**English.** rootfs 的 `/tmp` 对该 uid **是**可写的（`touch` 验证过），所以这是 pnpm 的 store 探测，不是
普通权限检查 —— 同一命令在 root shell 启动的沙盒里能成功。因此安装器趁有权限先跑 `--build-only`，启动路径
随后只 mint ticket（实测 `✓ Hermes Webapp renderer is up to date`）。

**中文。** rootfs 的 `/tmp` 对该 uid **是**可写的（`touch` 验证过），所以这是 pnpm 的 store 探测而非普通
权限检查 —— 同一命令在 root shell 启动的沙盒里能成功。安装器因此趁有权限先跑 `--build-only`，启动路径
随后只 mint ticket。

---

## 启动：三步，无凭据注入

**English.**

1. **gateway** — `hermes gateway run` in the foreground as the sandbox's process. proot has no systemd and
   `gateway install` writes a user service that cannot run, so this is the arrangement, as `opencode web` is
   for that app.
2. **ticket** — `hermes webapp --no-open` prints a one-use link, valid 60 s.
3. **WebView** — load `/webapp/launch#ticket=…`; that page exchanges the ticket, stores the credential in
   `sessionStorage` and `location.replace`s to the workspace.

**中文。**

1. **gateway** —— `hermes gateway run` 以前台方式作为沙盒的进程。proot 没有 systemd，`gateway install` 写的
   用户服务跑不起来，所以就这样安排，正如 `opencode web` 之于那个 app。
2. **ticket** —— `hermes webapp --no-open` 打印一个 60 秒有效的一次性链接。
3. **WebView** —— 加载 `/webapp/launch#ticket=…`；该页兑换 ticket、把凭证存进 `sessionStorage`，再
   `location.replace` 到工作区。

**English.** **No credential injection.** The page's own exchange succeeds, so the app holds no credential and
has no second mechanism that could drift from the page's.

**中文。** **不注入凭证。** 页面自己的兑换就能成功，所以 app 不持有凭证，也没有第二套会与页面背离的机制。

### 工作区在 `/`，不是 `/webapp/`

**English.** The gateway mounts bundle assets at `/assets` and the SPA at `/{full_path:path}`. Measured:

**中文。** gateway 把 bundle 资源挂在 `/assets`，SPA 挂在 `/{full_path:path}`。实测：

```
/assets/index-*.js         -> 200  text/javascript   8299 B
/webapp/assets/index-*.js  -> 200  text/html         3191 B     <- SPA fallback
```

**English.** A document under `/webapp/` resolves its `./assets/…` references against `/webapp/`, lands on
the fallback and gets HTML where a module script is expected. Chromium refuses that MIME type, so the bundle
never runs and `#root` stays empty — an empty page with no error, which is the least diagnosable failure shape
there is.

**中文。** `/webapp/` 下的文档把 `./assets/…` 按 `/webapp/` 解析，落到 fallback，在本该是 module script 的
位置拿到 HTML。Chromium 拒绝该 MIME，于是 bundle 从不执行、`#root` 一直为空 —— 空页面且无报错，是最难
诊断的失败形态。

### 就绪靠 TCP 连接，不靠日志

**English.** The gateway never announces its URL. A successful start prints its banner,
`No messaging platforms enabled`, and provider warnings — nothing containing the port. So readiness is a TCP
connect, polled once a second; the only line worth matching is the port conflict (`Address already in use`),
which is reported as a failure instead of a 120-second wait.

**中文。** gateway 从不宣告自己的 URL。成功启动只打印横幅、`No messaging platforms enabled` 与 provider 警告
—— 没有任何含端口的内容。所以就绪判定是对端口做 TCP 连接、每秒轮询；唯一值得匹配的行是端口冲突
（`Address already in use`），它被报告为失败而非等满 120 秒。

---

## 状态与诊断

**English.** The loading panel shows the installer's and the gateway's output live. After load it samples the
DOM five times (`DOM t+4s …`) because a WebView is a canvas: `uiautomator` sees no text and a screenshot
cannot be asserted on, so "did the UI render?" is otherwise unanswerable.

**中文。** 加载面板实时显示安装器与 gateway 的输出。加载后它会采样 DOM 五次（`DOM t+4s …`），因为 WebView
是一块画布：`uiautomator` 看不到文字、截图无法断言，否则「UI 到底渲染了没有」无从回答。

**English.** Measured end to end on device:

**中文。** 设备上端到端实测：

```
✓ Hermes Webapp renderer is up to date
Open this link in your browser within 60 seconds...
  http://127.0.0.1:9120/webapp/launch#ticket=…
--- webapp exited 0 ---
finished: /webapp/launch → / → /#/
DOM t+4s:  len=238  root=1  ss=2
DOM t+8s:  len=810  root=1  ss=2      <- UI 完整渲染
```

**English.** One caution while diagnosing: `onLine` is called from the thread draining the process, not the
UI thread. Touching a `View` there throws `CalledFromWrongThreadException`, which the drain loop swallows — so
the symptom is an empty panel and an exit code with no output, not a crash. `appendLine` therefore keeps its
text in a plain array and posts every view update.

**中文。** 排查时注意：`onLine` 从**排空进程输出的线程**调用，不是 UI 线程。在那里碰 `View` 会抛
`CalledFromWrongThreadException`，而 drain 循环会吞掉它 —— 所以症状是面板空白 + 退出码无输出，而不是崩溃。
因此 `appendLine` 把文本存在普通数组里，所有视图更新走 `post`。

---

## 磁盘与账号

**English.** The checkout is 616 MB; with the uv-managed runtime and the bundle, measured ~1.5 GB after
`products`. This is the largest app in this project.

**中文。** checkout 616 MB；加上 uv 管理的运行时与 bundle，`products` 之后实测约 1.5 GB。这是本项目最大的 app。

**English.** A model credential is the user's own step: the workspace renders and reports its own sign-in state
(`run: hermes auth`), and the app does not present that as a failure.

**中文。** 模型凭证是用户自己的步骤：工作区能渲染并自行报告登录状态（`run: hermes auth`），app 不把它当作
自身失败。

---

## `hermes update` 之后

**English.** `hermes update` runs `git pull` and may drop the patches. The installer is idempotent and
re-applies them, and its anchor assertions mean an upstream edit produces a named error rather than a silently
corrupted file. Re-running the install is the repair.

**中文。** `hermes update` 会 `git pull`，可能丢掉 patch。安装器是幂等的、会重新施加，锚点断言则保证上游
改动产出具名错误而非静默改坏的文件。重跑安装即修复。
