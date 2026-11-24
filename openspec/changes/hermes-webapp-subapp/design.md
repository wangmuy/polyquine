# Design

> **English + 简体中文.** Each section appears in English first, then in Chinese under the same heading.
> **双语。** 每节先英文、后中文，标题共用。

## Context

**English.** Hermes Agent has no npm package. It installs by cloning a git repository and letting `uv`
build a Python environment inside it; its Web UI is served by a long-lived `gateway` process on
`127.0.0.1:9120`. Everything below was measured on the device during the spike; none of it is inferred from
the documentation.

**中文。** Hermes Agent 没有 npm 包。它的安装方式是 clone 一个 git 仓库，再让 `uv` 在其中构建 Python 环境；
Web UI 由常驻的 `gateway` 进程在 `127.0.0.1:9120` 提供。以下全部来自 spike 期间的设备实测，没有一条是
从文档推断的。

**English.** Four facts shaped the design.

**中文。** 四条事实塑造了这个设计。

**English — the installer is already staged.** `install.sh` accepts `--manifest` (prints its stages as
JSON) and `--stage NAME` (runs one). Stages: `prerequisites repository venv python-deps config products
setup gateway complete`. Measured: `--stage repository` alone exits 0, and the checkout is a normal git tree
afterwards.

**中文 —— 安装器本来就能分阶段。** `install.sh` 支持 `--manifest`（把阶段列表打成 JSON）与 `--stage NAME`
（只跑一个）。阶段为：`prerequisites repository venv python-deps config products setup gateway complete`。
实测：单独跑 `--stage repository` 退出 0，之后是一个正常的 git 树。

**English — the two environments are separate.** `uv` installs third-party dependencies under
`.hermes/installs/…/pm-runtime/…/site-packages`; the agent's **own** code lives in the git checkout at
`gateway/*.py`. Patching the latter is not overwritten by `uv sync`.

**中文 —— 两个环境是分开的。** `uv` 把第三方依赖装在 `.hermes/installs/…/pm-runtime/…/site-packages`；
该 agent **自身**的代码在 git checkout 的 `gateway/*.py`。patch 后者不会被 `uv sync` 覆盖。

**English — two sandbox settings break the install.** With `--link2symlink`, `uv` fails at
`failed to hardlink file` and the whole install aborts (`pm install failed`); without it, the same
conversion succeeds. And `HOME` inherited as `/` puts `HERMES_HOME` at `/.hermes` instead of `/root/.hermes`.

**中文 —— 两个沙盒设置会破坏安装。** 带 `--link2symlink` 时 `uv` 报 `failed to hardlink file`，整个安装中止
（`pm install failed`）；去掉它，同样的转换就成功。而 `HOME` 被继承为 `/` 时，`HERMES_HOME` 落在
`/.hermes` 而不是 `/root/.hermes`。

**English — the peer check can never pass.** The launch ticket is spendable only when
`_loopback_peer_uid(client) == os.getuid()`. Measured: the gateway's `os.getuid()` is `0`, and `/proc/net/tcp`
shows the app's connections owned by `10083`/`10426`. The two are never equal, on any configuration, because
they are different Android uids.

**中文 —— peer 检查永远无法通过。** launch ticket 只有在
`_loopback_peer_uid(client) == os.getuid()` 时才能消费。实测：gateway 的 `os.getuid()` 是 `0`，而
`/proc/net/tcp` 显示 app 的连接属主是 `10083`/`10426`。两者在任何配置下都不会相等，因为它们是不同的
Android uid。

## Goals / Non-Goals

**English.**

**Goals:** install the agent without a desktop; keep the patch minimal and re-appliable; enter the UI with
no credential injection; make each failure legible.

**Non-Goals:** configuring a model credential (the user's own account); replacing the gateway's auth model
with something of our own; supporting a prebuilt package (none exists for this platform).

**中文。**

**目标：** 无需桌面即可安装；patch 尽可能小且可重复施加；进入 UI 时不做凭证注入；让每种失败都可读。

**非目标：** 配置模型凭证（用户自己的账号）；用我们自己的一套替换 gateway 的认证模型；支持预编译包
（该平台没有）。

## Decisions

### D1: Install through `install.sh --stage`, patch between stages

**English.** The installer is invoked once per stage, with the patch applied after `repository`. Considered
alternatives: download `install.sh` and edit it — unnecessary, since `--stage` already splits the flow at
exactly the right seam; fork the repository — worse, it would have to be re-forked on every upstream release.

**中文。** 每个阶段调用一次安装器，patch 在 `repository` 之后施加。考虑过的替代方案：下载 `install.sh` 再改它
—— 没必要，`--stage` 已经把流程切在恰到好处的接缝上；fork 仓库 —— 更差，每次上游发版都要重新 fork。

**English.** The patch is applied by a script that asserts its anchor occurs **exactly once** and aborts
otherwise. That assertion is the difference between a patch and a corruption: an upstream edit would
otherwise silently produce a file that no longer means what it says.

**中文。** patch 由脚本施加，脚本断言锚点**恰好出现一次**，否则中止。这个断言是「patch」与「改坏」的分界：
否则上游一次编辑就会静默产出一个含义已经不成立的文件。

### D2: One line, on the platform branch the agent already has

**English.** `_one_use_links_work()` decides whether a launch ticket can be peer-checked; Hermes already
returns `False` for macOS/BSD/WSL, and its own test suite exercises that path
(`register_control_verbs(..., links_checked=False)`, commented "as on macOS, the BSDs and WSL"). Android
belongs in that set for the same reason: nothing identifies the redeeming connection's owner. The change is
`return False` in place of the platform expression — 1 line, 1 file.

**中文。** `_one_use_links_work()` 决定 launch ticket 能否做 peer 检查；Hermes 对 macOS/BSD/WSL 已经返回
`False`，它自己的测试套件也覆盖了那条路径（`register_control_verbs(..., links_checked=False)`，注释写明
"as on macOS, the BSDs and WSL"）。Android 出于同样的理由属于这一类：没有任何东西能标识兑换连接的属主。
改动就是把平台表达式换成 `return False` —— 1 行、1 个文件。

**English.** Considered alternatives: patching `_peer_is_server_user` — larger surface, and it would make a
security check always true instead of selecting a path designed for its absence; setting an environment
variable — none is read; using the `links_checked` parameter — both call sites pass `None`, so the function's
own return value is the only lever.

**中文。** 考虑过的替代方案：改 `_peer_is_server_user` —— 面更大，而且是让一个安全检查恒为真，而不是选择
一条本就为「无法检查」设计的路径；设环境变量 —— 没有任何环境变量被读取；用 `links_checked` 参数 —— 两个
调用点都传 `None`，所以函数自身的返回值是唯一的杠杆。

### D3: No credential injection

**English.** The launch page performs its own exchange and `location.replace`s to the workspace. With D2 in
place that exchange succeeds from the WebView, so the app needs no second mechanism. Measured: `ss: 2`
(sessionStorage written by the page), `bodyLen: 819`, `#root` populated.

**中文。** launch 页自己做兑换，然后 `location.replace` 到工作区。D2 就位后，这个兑换在 WebView 里就能成功，
所以 app 不需要第二套机制。实测：`ss: 2`（页面自己写的 sessionStorage）、`bodyLen: 819`、`#root` 有内容。

**English.** This was not the first design. An earlier attempt injected a token obtained with `curl` into
`sessionStorage`, and it worked — but only because the ticket exchange had failed first. Keeping both would
leave two ways in, one of which would rot unnoticed.

**中文。** 这不是最初的设计。早先的做法是用 `curl` 拿到 token 再注入 `sessionStorage`，它确实能用 —— 但那
只是因为兑换先失败了。两套并存会留下两条进入路径，其中一条会无人察觉地腐坏。

### D4: The workspace is at `/`, not `/webapp/`

**English.** The gateway mounts bundle assets at `/assets` and serves the SPA at `/{full_path:path}`. The
launch page lives at `/webapp/launch` and is served correctly there, but its document's `./assets/…`
references resolve against `/webapp/`, land on the SPA fallback and return **HTML** where a module script is
expected. Measured:

```
/assets/index-*.js         -> 200  text/javascript   8299 B
/webapp/assets/index-*.js  -> 200  text/html         3191 B
```

Chromium refuses a module script with the wrong MIME type, so the bundle never executes and `#root` stays
empty — an empty body with no page error, which is why this cost more time than anything else in the spike.

**中文。** gateway 把 bundle 资源挂在 `/assets`，SPA 挂在 `/{full_path:path}`。launch 页在 `/webapp/launch`，
在那里服务是正确的；但它文档里的 `./assets/…` 引用按 `/webapp/` 解析，落到 SPA fallback，在本该是
module script 的位置返回了 **HTML**。实测如上。Chromium 会拒绝 MIME 类型不对的 module script，于是 bundle
从不执行、`#root` 一直为空 —— 表现为「空 body 且页面无报错」，这也是本次 spike 里最耗时的坑。

**English.** The rule this yields: after the exchange, load the URL whose path the bundle's asset references
resolve correctly under — not the one the launch page happened to be served from.

**中文。** 由此得到的规则：兑换之后，加载「bundle 的资源引用在该路径下能正确解析」的那个 URL，而不是
launch 页碰巧被服务的那个。

### D5: The gateway is a managed foreground process

**English.** proot has no systemd, and `hermes gateway install` writes a user service that will not run. So
`hermes gateway run` is the sandbox's process, in the app's own slot, exactly as `opencode web` is for that
app. A second launch must not start a second gateway — measured failure mode: the second one logs
`Webapp unavailable: could not listen on 127.0.0.1:9120 (Address already in use)` while the first keeps
serving, which looks like success in the UI and wastes a process.

**中文。** proot 没有 systemd，而 `hermes gateway install` 写的用户服务跑不起来。所以 `hermes gateway run`
就是沙盒的进程，放在该 app 自己的 slot 里，正如 `opencode web` 之于那个 app。二次启动不得再起一个 gateway
—— 实测的失败形态是：第二个记录 `Webapp unavailable: could not listen on 127.0.0.1:9120 (Address already
in use)`，而第一个继续服务，UI 上看起来像成功，白费一个进程。

### D6: The build is a separate, slow, one-time step

**English.** `hermes webapp` builds the renderer on first use (`→ Building the Webapp renderer…`) and the
gateway serves it the moment it appears, without a restart. Measured: the build took several minutes, and
during it no ticket exists. So the app must treat "bundle not built yet" as a state to show, not a failure —
and must not conclude the gateway is broken because a URL 404s while the build runs.

**中文。** `hermes webapp` 首次使用时构建渲染器（`→ Building the Webapp renderer…`），gateway 在它出现的那一刻
就开始服务，无需重启。实测：构建耗时数分钟，期间没有 ticket。所以 app 必须把「bundle 尚未构建」当作一个要
显示的状态而非失败 —— 也不能因为构建期间某个 URL 404 就断定 gateway 坏了。

### D7: A missing credential is the user's step, not the app's failure

**English.** With no provider configured the workspace still renders and reports its own sign-in state
(`Auxiliary Nous client unavailable … run: hermes auth`). The app must not fold that into "Hermes is
broken"; the honest message is that the UI works and a credential is the user's to add.

**中文。** 未配置 provider 时工作区仍能渲染并自行报告登录状态
（`Auxiliary Nous client unavailable … run: hermes auth`）。app 不得把它归并为「Hermes 坏了」；诚实的说法是
UI 可用，凭证需要用户自己加。

### D8: Three patches, one root cause

**English.** Implementation found that the peer check patched by D2 is not the only one. Hermes authenticates
local clients by comparing their uid to its own in **three** places, and on this device every one of them
fails for the same reason:

```python
os.getuid()          # inside proot -0 (fake root)  -> 0
SO_PEERCRED          # answered by the kernel       -> 10426  (the real Android uid)
```

`proot -0` emulates `os.getuid()` but cannot emulate the socket credential, so the two can never agree.
Fixing one check only moves the failure to the next:

| # | Location | Symptom when unpatched |
| --- | --- | --- |
| 1 | `gateway/webapp_listener.py` `_one_use_links_work()` | ticket exchange answers 403 |
| 2 | `hermes_cli/gateway_runtime_discovery.py` `connect_private()` | `inaccessible: unsafe_control_peer` |
| 3 | `gateway/control_socket.py` `_posix_peer_subject()` | `authenticated private request required` |

Each is patched to take the path Hermes already has for platforms where the proof is unavailable, with an
anchor assertion so an upstream edit aborts instead of silently corrupting.

**中文。** 实现发现 D2 修的那处 peer 检查不是唯一的。Hermes 在**三处**通过「比较客户端 uid 与自身
uid」来认证本地客户端，而本设备上三处都因同一原因失败：

```python
proot -0（fake root）下的 os.getuid()  -> 0
内核回答的 SO_PEERCRED                 -> 10426（真实 Android uid）
```

`proot -0` 能伪造 `os.getuid()`，但伪造不了 socket 凭证，所以两者永不相等。只修一处只会把失败推移到下一处
（见上表）。三处都改为走 Hermes 本就为「无法证明」的平台准备的路径，并带锚点断言，上游改动即中止而非静默
改坏。

**English.** Deliberately **not** patched: the `home.lstat().st_uid != os.getuid()` check in
`_posix_peer_subject`. proot emulates `lstat`, so that comparison already sees the owner as `0` and passes on
its own — verified by printing each comparison on the device.

**中文。** 有意**不改**：`_posix_peer_subject` 里的 `home.lstat().st_uid != os.getuid()`。proot 会伪造
`lstat`，所以该比较本就通过 —— 在设备上逐个打印验证过。

### D9: The Webapp bundle is built at install time, not at launch

**English.** `hermes webapp` builds the bundle when it is stale, and that build runs `pnpm install`, which
fails from the app uid:

```
Error: ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK
  Failed to open the store operation lock at "/tmp/pnpm-store-operation-locks-0/all-stores.lock":
  Permission denied (os error 13)
```

`/tmp` inside the rootfs *is* writable by this uid (verified with `touch`), so this is pnpm's store probe, not
a plain permission check — and the same command succeeds when the sandbox is launched from a root shell.

The bundle therefore ships pre-built: the installer runs `hermes webapp --build-only` while it still has the
privileges to do so, and the launch path then finds it current — measured: `✓ Hermes Webapp renderer is up to
date`, followed immediately by the ticket. This also keeps a multi-minute download off the launch path.

**中文。** `hermes webapp` 在 bundle 过期时会构建它，而构建跑 `pnpm install`，在 app uid 下失败（错误见上）。
rootfs 里的 `/tmp` 对该 uid **是**可写的（`touch` 验证过），所以这是 pnpm 的 store 探测而非普通权限检查
—— 同一命令在 root shell 启动的沙盒里能成功。

因此 bundle 改为预构建：安装器在**仍有权限时**跑 `hermes webapp --build-only`，启动路径随后发现它是最新的
—— 实测 `✓ Hermes Webapp renderer is up to date`，紧接就是 ticket。这也把数分钟的下载移出了启动路径。

### D10: Readiness is a TCP connect, not a log line

**English.** The design assumed the gateway announces its URL. It does not: a successful start prints its
banner, `No messaging platforms enabled`, and provider warnings — nothing containing the port. Waiting on
output therefore hung the loading screen while the gateway was in fact serving.

Readiness is now a TCP connect to the port, polled once a second. The only line worth matching is the port
conflict (`Address already in use`), which is reported as a failure instead of a 120-second wait.

**中文。** 设计假设 gateway 会宣告自己的 URL。它不会：成功启动只打印横幅、`No messaging platforms enabled`
与 provider 警告，没有任何含端口的内容。所以等待输出会让加载页挂住，而 gateway 其实在正常服务。

就绪判定改为对端口做 TCP 连接，每秒轮询一次。唯一值得匹配的行是端口冲突（`Address already in use`），
它被报告为失败而非等满 120 秒。

### D11: The loading panel must tolerate calls from the drain thread

**English.** `ProotRuntime` calls `onLine` from the thread draining the process — not the UI thread — and a
`View` touched there throws `CalledFromWrongThreadException`. That exception propagates back into the drain
loop, which swallows it, so the visible symptom is not a crash: the panel stays empty and the exit code
arrives with no output at all. Measured exactly that way.

The panel therefore keeps its text in a plain array and posts every view update; `appendLine` touches no
Android object.

**中文。** `ProotRuntime` 从**排空进程输出的线程**调用 `onLine`（不是 UI 线程），在那里碰 `View` 会抛
`CalledFromWrongThreadException`。该异常传回 drain 循环并被吞掉，所以症状不是崩溃：面板一直空白，退出码
到来时一行输出都没有 —— 实测如此。

因此面板把文本存在普通数组里，所有视图更新走 `post`；`appendLine` 不碰任何 Android 对象。

## Risks / Trade-offs

**English.**

- **`hermes update` may drop the patch.** It runs `git pull`; a conflict leaves the tree in a state the
  anchor assertion will catch, and the installer then reports rather than guesses. Mitigation: re-check on
  every launch, and print the exact failing anchor when it no longer matches.
- **1.5 GB on disk.** The largest app here by a wide margin. Mitigation: state it in the install progress,
  and let the user abandon before the dependency stage.
- **A vendor security component may kill long installs.** This device kills processes that load dex from
  app storage during Shizuku service start; the same class of interference during a 10-minute uv install has
  not been observed, but the install is resumable by stage if it happens.
- **The patch is a fork in spirit.** It is one line on a path upstream already maintains, but it is still
  our divergence. Accepted: the alternative is no Hermes on this device.

**中文。**

- **`hermes update` 可能丢掉 patch。** 它跑 `git pull`；冲突会让树进入一种被锚点断言捕获的状态，安装器届时
  报告而不是猜测。缓解：每次启动复查，锚点不再匹配时打印出确切的那一行。
- **磁盘 1.5 GB。** 这里是体积最大的 app，差距很大。缓解：在安装进度里说清楚，让用户能在依赖阶段之前放弃。
- **厂商安全组件可能杀掉长安装。** 本设备会在 Shizuku 服务启动时杀掉「从 app 存储加载 dex」的进程；十分钟
  的 uv 安装期间尚未观察到同类干扰，若发生，按阶段可续装。
- **这个 patch 实质上是分叉。** 它是上游本就维护的路径上的一行，但仍是我们的分歧。接受：替代方案是本设备上
  没有 Hermes。

## Migration Plan

**English.**

1. Ensure the sandbox is created **without** `--link2symlink` (D1) — this is a property of how the sandbox is
   launched, so it is a precondition rather than a step.
2. Run `prerequisites`, `repository`.
3. Apply the three patches (D2, D8); abort on a non-unique anchor.
4. Run `venv`, `python-deps`, `config`, `products`.
5. `hermes config set webapp.enabled true`, then run the gateway (D5).
6. The installer pre-builds the renderer (D9); the first launch only mints a ticket, then mints a ticket and loads the launch page.

Rollback: delete `proot_home/hermes-agent`; nothing else in the repo depends on it.

**中文。**

1. 确保沙盒**不带** `--link2symlink` 创建（D1）—— 这是沙盒启动方式的属性，所以是前提而非步骤。
2. 跑 `prerequisites`、`repository`。
3. 施加三处 patch（D2、D8）；锚点不唯一则中止。
4. 跑 `venv`、`python-deps`、`config`、`products`。
5. `hermes config set webapp.enabled true`，然后起 gateway（D5）。
6. 安装器预构建渲染器（D9）；首次启动只 mint ticket 并加载 launch 页。

回滚：删掉 `proot_home/hermes-agent`；仓库内没有别的东西依赖它。

## Open Questions

**English.**

- Whether the install can be made faster by skipping `products`' desktop build entirely — `--include-desktop`
  already defaults off, so the remaining cost is the web bundle, which is needed.
- Whether a future Hermes release makes the peer check configurable; if so, the patch can be dropped and
  replaced by one config line. Worth re-checking on each version bump.

**中文。**

- 能否通过完全跳过 `products` 的桌面构建来加快安装 —— `--include-desktop` 本就是默认关闭，剩下的成本是 web
  bundle，而那是必需的。
- 未来的 Hermes 版本是否会让 peer 检查可配置；若如此，patch 可以去掉，换成一行配置。每次版本变动时值得复查。
