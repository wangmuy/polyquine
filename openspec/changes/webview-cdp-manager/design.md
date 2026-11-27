# Design

> **English + 简体中文.** Each English paragraph is followed by the same paragraph in Chinese. Code blocks and
> command output appear once and are shared by both; a table whose column headings carry meaning is repeated with
> translated headings, and its numbers are never altered.
> **双语。** 每个英文段落后面紧跟同一段落的中文。代码块与命令输出只出现一次、两种语言共用；列头本身带语义的
> 表格会连表头一起译出重复一遍，其中的数字一律不改。

## Context

See `proposal.md` — Why. This section records only the platform facts that shaped the approach, all
of them measured on a vivo V2329A / Android 16 with `com.google.android.webview` 148.0.7778.215.

触发点见 `proposal.md` 的 Why。本节只记录塑造了方案的那些平台事实，全部在 vivo V2329A / Android 16 加
`com.google.android.webview` 148.0.7778.215 上实测。

**Three facts about WebView CDP that constrain the whole design:**

**约束整个设计的三条 WebView CDP 事实：**

1. **One socket per process, one target per WebView.** Enabling debugging makes the app process
   listen on `@webview_devtools_remote_<pid>`. The name carries the **pid**, not a WebView id, so
   every WebView in that process is behind the same socket and is distinguished only by its CDP
   target id from `/json/list`. Measured with two WebViews: one socket, two targets.

   **每进程一个 socket，每 WebView 一个 target。** 开启调试后 app 进程监听
   `@webview_devtools_remote_<pid>`。这个名字里带的是 **pid**，不是某个 WebView id，所以该进程内每个
   WebView 都在同一个 socket 后面，只靠 `/json/list` 里的 CDP target id 区分。用两个 WebView 实测：
   一个 socket、两个 target。

2. **The app cannot connect to its own socket.** From inside the app, `connect()` succeeds and the
   peer closes immediately — `read` returns `-1` with zero bytes, three attempts in a row. From
   outside (`adb forward`, and `perl` inside the proot sandbox) the same socket answers normally.
   Whatever the app-side check is, it is not something the app can satisfy for itself.

   **app 连不上自己的 socket。** 从 app 内部，`connect()` 成功而对方立刻关闭 —— `read` 返回 `-1`、
   零字节，连续三次都如此。从外部（`adb forward`，以及 proot 沙盒内的 `perl`）访问同一个 socket 正常
   应答。无论 app 侧的那道检查是什么，它都不是 app 自己能满足的。

3. **The DevTools endpoint speaks HTTP/1.1.** Measured, with a bounded read so a silent peer cannot be
   mistaken for a hang:

   **DevTools 端点说的是 HTTP/1.1。** 实测，读带超时上界，以免把沉默的对端误判为卡死：

   | Request | Result |
   | --- | --- |
   | `HTTP/1.1` | `200 OK`, 610 bytes of JSON |
   | `HTTP/1.1` + `Connection: close` | `200 OK`, 610 bytes — **also answered** |
   | `HTTP/1.0` | no response (zero bytes) |

   | 请求 | 结果 |
   | --- | --- |
   | `HTTP/1.1` | `200 OK`，610 字节 JSON |
   | `HTTP/1.1` + `Connection: close` | `200 OK`，610 字节 —— **同样应答** |
   | `HTTP/1.0` | 无应答（零字节） |

   An earlier revision of this document claimed `Connection: close` was rejected. It is not: the probe
   behind that claim used a bare `sysread`, which **blocks** on a request the endpoint will not answer,
   and the resulting timeout was misread as "rejected". `cdp-probe` in the CLI now measures all three
   under an `IO::Select` timeout, and only `HTTP/1.0` is refused. The practical rule is unchanged —
   issue HTTP/1.1 — but the reason is narrower than first recorded.

   本文档早前的版本声称 `Connection: close` 会被拒绝。事实并非如此：支撑那个结论的探测用了裸
   `sysread`，而它会**阻塞**在端点根本不应答的请求上，随后的超时被误读成「被拒绝」。CLI 里的
   `cdp-probe` 现在三种请求都在 `IO::Select` 超时下测，只有 `HTTP/1.0` 被拒。实用规则没有变 —— 发
   HTTP/1.1 —— 但理由比最初记录的更窄。

**One fact about the WebView itself:**

**关于 WebView 本身的一条事实：**

4. **It must be attached to a window, and `0x0` is not a good size.** A WebView created but never
   added to a window has no renderer, so it has no target. Added to a `TYPE_APPLICATION_OVERLAY`
   window with `alpha=0`, the renderer starts and CDP works — measured on both `1x1` and `0x0`. The
   `0x0` case reports `"empty":true` with no `width`/`height` in `/json/list` while `evaluateJavascript`
   still returns a result; `1x1` reports `"empty":false` with real dimensions. `1x1` is chosen so the
   target looks like a normal page to any tool that inspects those fields.

   **它必须挂到窗口上，而且 `0x0` 不是好尺寸。** 创建但从未加进窗口的 WebView 没有渲染器，因此没有
   target。加进一个 `alpha=0` 的 `TYPE_APPLICATION_OVERLAY` 窗口后，渲染器启动、CDP 可用 —— `1x1` 与
   `0x0` 都实测过。`0x0` 那种在 `/json/list` 里报 `"empty":true` 且没有 `width`/`height`，而
   `evaluateJavascript` 仍能返回结果；`1x1` 报 `"empty":false` 并带真实尺寸。选 `1x1` 是为了让 target
   在任何检查这些字段的工具眼里都像一个正常页面。

**One fact about the sandbox:**

**关于沙盒的一条事实：**

5. **perl in the rootfs is enough.** perl 5.036 ships `IO::Socket::UNIX`, `IO::Socket::INET`,
   `IO::Select`, `Fcntl`, `POSIX`, `Getopt::Long` and working `fork` / `flock`. `JSON::PP`,
   `MIME::Base64`, `Time::HiRes` and `Digest::SHA` are **absent** and must be avoided. A process
   started from inside proot cannot outlive the invocation that started it: `proot` waits for its
   **entire descendant tree**, so `&`, `nohup &` and a double fork inside perl all fail to detach
   (measured three ways — see D11, which corrected an earlier version of this paragraph that claimed
   the opposite).

   **rootfs 里的 perl 就够了。** perl 5.036 自带 `IO::Socket::UNIX`、`IO::Socket::INET`、`IO::Select`、
   `Fcntl`、`POSIX`、`Getopt::Long`，以及可用的 `fork` / `flock`。`JSON::PP`、`MIME::Base64`、
   `Time::HiRes`、`Digest::SHA` **不存在**，必须避开。从 proot 内部启动的进程无法比启动它的那次调用
   活得更久：`proot` 会等它的**整棵子孙进程树**，所以 `&`、`nohup &` 和 perl 内的双 fork 都无法真正
   脱离（三种都实测过 —— 见 D11；本段早前的版本说法相反，是 D11 修正的）。

**One fact that forces a scope decision:**

**一条迫使做出范围取舍的事实：**

6. **Session state cannot be made per-WebView within one process.** `setDataDirectorySuffix` is
   process-wide and must run before the first WebView exists; called later it throws
   `Can't set data directory suffix: WebView already initialized`. `CookieManager` is a process
   singleton (measured: a cookie written by one WebView is visible to the other). Per-WebView
   isolation therefore requires one process per WebView, which is out of scope.

   **在一个进程内，session 状态做不到每 WebView 独立。** `setDataDirectorySuffix` 是进程级的，必须在
   第一个 WebView 存在之前运行；晚一点调用就会抛
   `Can't set data directory suffix: WebView already initialized`。`CookieManager` 是进程单例（实测：
   一个 WebView 写入的 cookie 对另一个可见）。因此每 WebView 独立隔离需要每 WebView 一个进程，这不在
   本次范围内。

## Goals / Non-Goals

**Goals:**

- An agent gets a `localhost:<port>` CDP endpoint per WebView that behaves like Chrome's, without
  touching adb and without knowing the app's pid.
- WebViews exist independently of whether any polyquine app is on screen, and cost the user nothing
  visually.
- Destroy releases everything: window, reference, target.
- Both transports the project already uses are supported, with `content call` first.

**中文（Goals）。**

- agent 为每个 WebView 得到一个 `localhost:<port>` CDP 端点，行为与 Chrome 的一致，不必碰 adb，也不必
  知道 app 的 pid。
- 无论有没有 polyquine app 在屏幕上，WebView 都存在；对用户在视觉上零成本。
- destroy 释放一切：窗口、引用、target。
- 支持项目已在用的两种通道，`content call` 优先。

**Non-Goals:**

- Per-WebView session/cookie isolation (see Context 6; needs one process per WebView).
- Proxying to a WebView in *another* app's process. The manager owns what it created.
- Rendering these WebViews for the user, or attaching them to a visible layout — the affordance is
  "invisible and driven by CDP", not "embedded browser".
- More than one CDP port per WebView.

**中文（Non-Goals）。**

- 不做每 WebView 的 session/cookie 隔离（见 Context 6；需要每 WebView 一个进程）。
- 不代理到*另一个* app 进程里的 WebView。管理器只管自己创建的东西。
- 不为用户渲染这些 WebView，也不把它们装进可见布局 —— 这里的形态是「不可见、由 CDP 驱动」，不是
  「内嵌浏览器」。
- 不做每 WebView 多个 CDP 端口。

## Decisions

### D1: The forwarder lives in the sandbox, not in the app

The app cannot reach its own devtools socket (Context 2), and the sandbox can (Context 5). So the
thing that owns `127.0.0.1:<port>` must be a sandbox process.

app 到不了自己的 devtools socket（Context 2），而沙盒能（Context 5）。所以持有 `127.0.0.1:<port>`
的东西必须是一个沙盒进程。

*Alternatives considered.* **(a) App-side forwarder**: would be the natural place — it already knows
the targets — but it is ruled out by measurement, not preference. **(b) `adb forward`**: verified to
work, but the sandbox has no `adb`, so it cannot be the primary path. It stays useful for a developer
at a keyboard.

*考虑过的替代方案。* **(a) app 侧转发器**：本来是最自然的位置 —— 它已经知道那些 target —— 但它是被
实测否决的，不是被偏好否决的。**(b) `adb forward`**：验证可用，但沙盒里没有 `adb`，所以不能作为主
路径。对坐在键盘前的开发者，它仍然有用。

Consequence worth stating: the forwarder needs the app's **pid** to build the socket name, and the
target id to address the right page. Both are things the app must report, which is why the CLI has an
`app`-directed half even though the CDP traffic goes direct.

值得说明的后果：转发器需要 app 的 **pid** 来拼出 socket 名，也需要 target id 才能寻址正确的页面。这两
者都必须由 app 报告，这正是为什么即使 CDP 流量是直连的，CLI 仍有一半是面向 app 的。

### D2: One WebView per port, resolved through a name, not through a target id

Target ids change when a page navigates far enough to swap renderers, and the app's pid changes on
every restart. A port bound to either of those would break. The port is therefore bound to the
**name** the caller chose, and the forwarder re-resolves `name → targetId` whenever it needs to.

页面导航到足以更换渲染器时 target id 会变，而 app 的 pid 每次重启都会变。绑到这两者中任何一个上的端口
都会断。因此端口绑定到调用方选定的**名字**上，转发器在需要时重新解析 `name → targetId`。

*Alternative considered.* Bind the port to the target id and require the caller to re-run after a
restart. Rejected: it makes an agent's endpoint silently stale, and the failure surfaces as a hung
CDP command rather than a clear error.

*曾考虑的替代方案。* 把端口绑到 target id 上，要求调用方在重启后重跑一次。被否决：这会让 agent 的端点
悄悄过期，而失败表现为一条 CDP 命令挂住，而不是一条清楚的错误。

### D3: The forwarder is a detached background process with a file lock — **superseded by D11**

> **Superseded.** This decision was made before the proot lifetime rule was measured, and the measurement
> reversed it. Keep reading D11 for what is actually built. The reasoning below is retained because the
> conclusion was defensible and the reason it failed is the interesting part: `proot` waits for its entire
> descendant tree, so "detached" is not something a process inside the sandbox can be.
>
> **已作废，见 D11。** 这个决定是在实测 proot 生命周期规则之前做的，而实测推翻了它。实际实现看 D11。
> 下面的推理保留着——它的结论在当时是合理的，而它失败的原因才是有价值的：`proot` 会等整棵子孙进程树，
> 所以「脱离」不是沙箱内进程能做到的状态。

`webviews cdp --name foo` starts the daemon and returns immediately (Context 5, measured). A `flock`
on a per-name lock file makes "start or reuse" atomic, so two concurrent invocations cannot both bind.

`webviews cdp --name foo` 启动 daemon 后立即返回（Context 5，实测）。每名字一个锁文件上的 `flock`
让「启动或复用」成为原子操作，因此两个并发调用不可能都绑定成功。

> The `flock` half of this survived into the built version; the "returns immediately" half did not, because
> Context 5 was later corrected — a process inside proot cannot return control and keep running. Only the
> locking reasoning below is still live in D11's implementation.
>
> 本条里 `flock` 那一半保留到了实际实现；「立即返回」那一半没有 —— Context 5 后来被修正：proot 内的进程
> 无法既交还控制权又继续运行。只有下面关于加锁的推理在 D11 的实现里仍然成立。

*Alternative considered.* Keep the forwarder in the foreground and let the agent manage its lifetime.
Rejected: it couples the endpoint's availability to the caller's process, which is the problem the
requirement is meant to remove.

*曾考虑的替代方案。* 让转发器留在前台、由 agent 管理其生命周期。被否决：这把端点的可用性绑在调用方
进程上，而这正是该需求要消除的问题。

> **Note.** The two paragraphs above are the record as written under the superseded decision. D11
> instead kept the foreground behaviour this alternative proposed, and the CLI backgrounds the
> forwarder itself.
>
> **注。** 上面两段是「已作废」这个决定当时的记录。D11 反而采用了这里被否决的前台方案，改由 CLI 自己
> 把转发器放到后台。

### D4: `1x1` overlay, `alpha=0`, not visible, not touchable

See Context 4. The overlay flags are `FLAG_NOT_FOCUSABLE | FLAG_NOT_TOUCHABLE`, format `TRANSLUCENT`,
`alpha = 0.0`, gravity top-start. `SYSTEM_ALERT_WINDOW` is already granted in this project (`virtdisp`
uses it).

见 Context 4。overlay 的 flag 是 `FLAG_NOT_FOCUSABLE | FLAG_NOT_TOUCHABLE`，格式 `TRANSLUCENT`，
`alpha = 0.0`，gravity 为 top-start。`SYSTEM_ALERT_WINDOW` 在本项目里已授权（`virtdisp` 在用）。

*Alternative considered.* A `0x0` window — measured to work for script and CDP, but it reports
`"empty":true` with no dimensions, which some tooling reads as "no page". Rejected as the default for
that reason; it is a one-line change if a future device behaves differently.

*曾考虑的替代方案。* 用 `0x0` 窗口 —— 实测对脚本和 CDP 都能用，但它在 `/json/list` 里报 `"empty":true`
且没有尺寸，某些工具会把那读成「没有页面」。因此否决它作为默认值；如果将来某台设备行为不同，改它只是
一行。

### D5: `destroy` does `removeView` **and** drops the reference

Dropping the reference alone leaves the overlay window on screen forever, because `WindowManager`
holds it, not the table. Removing the view alone leaves a WebView the table still reports. Both are
required for the requirement "leaves neither a window nor a target".

只丢引用会让 overlay 窗口永久留在屏幕上，因为持有它的是 `WindowManager`，不是那张表。只 removeView
则会留下一个表里仍然报告着的 WebView。要满足「既不留下窗口，也不留下 target」这条要求，两者都必需。

### D6: `content call` first, socket bridge designed for

`content call` is what `apkmodifier` already uses and it needs no resident process on the app side.
It fails when the sandbox has "Android commands" off, which is exactly why `virtdisp` grew a socket
bridge. The transport is therefore an internal boundary with two implementations; the CLI chooses at
runtime. See `proposal.md` — What Changes.

`content call` 是 `apkmodifier` 已经在用的方式，它不需要 app 侧有常驻进程。当沙盒里「Android
命令」关着时它会失败 —— 这正是 `virtdisp` 长出 socket 桥的原因。因此通道是一条内部边界、有两个实现；
CLI 在运行时选择。见 `proposal.md` 的 What Changes。

*Alternative considered.* Socket bridge only. Rejected as the first step: it requires a resident
bridge in the app process, which is a second moving part to get right before the feature works at all.

*曾考虑的替代方案。* 只做 socket 桥。作为第一步被否决：它要求 app 进程内有常驻桥，这是在该功能能用
之前就得先做对的第二个运动部件。

### D7: Hand-rolled JSON and base64 in perl

`JSON::PP` and `MIME::Base64` are absent (Context 5) and the rootfs cannot be extended without
changing the image. The parsing needed is narrow — read `id`, `title`, `url` from `/json/list`, and
compute `Sec-WebSocket-Accept` from `Sec-WebSocket-Key` — so it is done by hand. A general JSON parser
would be a liability, not a convenience.

`JSON::PP` 与 `MIME::Base64` 不存在（Context 5），而 rootfs 不改镜像就无法扩充。所需的解析很窄 ——
从 `/json/list` 里读 `id`、`title`、`url`，以及从 `Sec-WebSocket-Key` 算出
`Sec-WebSocket-Accept` —— 所以手写。通用的 JSON 解析器在这里是负担，不是便利。

### D8: The forwarder is protocol-aware, not a byte pump

A plain `IO::Select` byte pump would fail, because the forwarder has to **change** the exchange rather than
pass it through: an agent that sends `Connection: close` , or HTTP/1.0, gets a connection the endpoint will not
answer on the agent's terms, and the forwarder must terminate it and issue its own correctly-formed HTTP/1.1
request upstream. The pump shape is also what prevents filtering: only a parser can reduce `/json/list` to the
single target this port represents, which is what makes "one WebView per port" true from the agent's side even
though the socket carries all of them.

单纯用 `IO::Select` 做字节泵会失败，因为转发器必须**改变**这次交换而不是原样透传：一个发 `Connection:
close` 或 HTTP/1.0 的 agent，会得到一个端点不会按 agent 的条件去应答的连接，所以转发器必须终结它、自己
向上游发一条格式正确的 HTTP/1.1 请求。字节泵的形状同时也排除了过滤的可能性：只有解析器才能把
`/json/list` 缩减成该端口所代表的那一个 target —— 正是这一点让「一端口一 WebView」在 agent 侧成立，尽管
那个 socket 承载着全部 target。

**This paragraph used to say the endpoint "rejects `Connection: close` (Context 3)", which is the opposite of
what Context 3 measures.** Context 3's table has `HTTP/1.1` + `Connection: close` answering `200 OK` with 610
bytes, marked "**also answered**"; the same section records that an earlier revision made exactly this mistake
and explains why — a bare `sysread` blocks on the unanswered HTTP/1.0 case, and the timeout was misread as
"rejected". The decision stands, but its stated reason is now the real one: the forwarder is protocol-aware
because it must rewrite the request, and because filtering needs a parser.

**这一段原本写着端点「拒绝 `Connection: close`（Context 3）」，而 Context 3 的实测恰恰相反。** Context 3 的
表格里 `HTTP/1.1` + `Connection: close` 返回 `200 OK`、610 字节，标注为「**同样应答**」；同一节还记录了
早前一个版本正是犯了这个错，并解释了原因——裸 `sysread` 在 HTTP/1.0 那种无应答的情况下会阻塞，而那个超时
被误读成了「被拒绝」。这个决策本身仍然成立，但它写出的理由现在换成了真正的那个：转发器懂协议，是因为它
必须重写请求，也因为过滤需要一个解析器。

### D9: Every WebView call runs on the main thread, including `destroy`

`WebView` methods must run on the thread that created the WebView. A provider's `call` arrives on a
Binder thread and a bridge's on its own, so every call is posted to the main thread through
`Handler(Looper.getMainLooper())`.

`WebView` 的方法必须在创建该 WebView 的线程上运行。provider 的 `call` 到达在 Binder 线程上，桥的到达
在它自己的线程上，所以每一次调用都通过 `Handler(Looper.getMainLooper())` 投递到主线程。

Two failures came from getting this wrong, and both were **silent**, which is why they are recorded
here rather than only in the code:

弄错这件事造成过两次失败，而且两次都是**静默的**，所以记在这里，而不是只留在代码里：

- `new WebView(ctx)` off the main thread throws `WebView cannot be initialized on a thread that has no
  Looper`. Wrapping only `addView` in a main-thread post (the first attempt) left construction on the
  Binder thread and every `create` failed.
- `webview.destroy()` off the main thread throws `All WebView methods must be called on the same
  thread`. The call site caught it and logged, so `destroy` reported success while the renderer — and
  its CDP target — stayed alive. Measured: target count 2 → create → 3 → destroy → still 3.

- 在非主线程上 `new WebView(ctx)` 会抛 `WebView cannot be initialized on a thread that has no
  Looper`。第一次尝试只把 `addView` 包进主线程投递，构造仍留在 Binder 线程上，于是每个 `create` 都
  失败。
- 在非主线程上 `webview.destroy()` 会抛 `All WebView methods must be called on the same thread`。
  调用点把它 catch 住并记了日志，于是 `destroy` 报告成功，而渲染器 —— 以及它的 CDP target —— 还活着。
  实测：target 数 2 → create → 3 → destroy → 仍是 3。

`Context.runOnUiThread` is **not** usable for this: a provider's Context is an Application, which has no
such method (`TypeError: 找不到函数 runOnUiThread`). `Handler(Looper.getMainLooper()).post` plus a
`CountDownLatch` works from any Context and any thread.

`Context.runOnUiThread` 在这里**不可用**：provider 的 Context 是一个 Application，没有这个方法
（`TypeError: 找不到函数 runOnUiThread`）。`Handler(Looper.getMainLooper()).post` 加一个
`CountDownLatch`，在任何 Context、任何线程上都可用。

### D10: `create` waits for the window to attach, off the main thread only

`addView` returning does not mean the view is attached: measured, it returns with
`isAttachedToWindow() == false` and the view attaches up to ~3s later. A caller that reads `/json/list`
immediately after `create` would find no target. `create` polls for attachment, and skips the wait when
it is already on the main thread — waiting there would block the very thread the attach needs.

`addView` 返回并不代表视图已经 attach：实测它返回时 `isAttachedToWindow() == false`，视图最晚约 3 秒后
才 attach。紧接着 `create` 去读 `/json/list` 的调用方会找不到 target。`create` 会轮询 attach 状态，并
在已经处于主线程时跳过等待 —— 在那里等会阻塞 attach 本身所需的那条线程。

### D11: The forwarder is a foreground proxy, not a daemon

`proot` waits for its **entire descendant process tree** before returning. Measured three ways, all
after redirecting every descriptor to files and closing stdin:

`proot` 在返回之前会等它的**整棵子孙进程树**。三种方式实测，且都在把每个描述符重定向到文件、并关闭
stdin 之后：

| Launch method | Result |
| --- | --- |
| `perl daemon.pl & exit 0` inside proot | launcher blocked 12s, then the daemon was gone |
| double fork inside perl | process exited instead of detaching |
| `.pl &` with `>/dev/null 2>&1` | same block |

| 启动方式 | 结果 |
| --- | --- |
| proot 内 `perl daemon.pl & exit 0` | 启动方阻塞 12 秒，随后 daemon 消失 |
| perl 内双 fork | 进程退出而不是脱离 |
| `.pl &` 加 `>/dev/null 2>&1` | 同样阻塞 |

So a process started inside proot cannot outlive the invocation that started it. The **host** side does
allow a background survivor (measured), but the rootfs perl cannot run there — its interpreter path only
resolves inside the guest — and nothing else on the device can speak both HTTP and WebSocket.

所以 proot 内启动的进程无法比启动它的那次调用活得更久。**宿主**侧确实允许一个后台存活者（实测），但
rootfs 的 perl 在那里跑不起来 —— 它的解释器路径只在 guest 内解析 —— 而设备上没有别的东西能同时说 HTTP
与 WebSocket。

The alternatives were pursued and are closed, which is worth recording because each looked promising:

这些替代方案都试过并且已经关闭，值得记录，因为每一个看起来都很有希望：

| Attempt | Result |
| --- | --- |
| app spawns proot + perl (`ProcessBuilder`) | proot runs, perl starts, then **blocks forever** in `read` on the devtools socket (`wchan: unix_stream_read_generic`) |
| `app_process` hosting a Java forwarder | would run as the same uid, so it inherits the same refusal — not built, because the gate above already failed |
| Shizuku UserService (uid 0) | untested; would work only by adding a Shizuku dependency to an app that does not otherwise need one |

| 尝试 | 结果 |
| --- | --- |
| app 用 `ProcessBuilder` 起 proot + perl | proot 起来了、perl 也启动了，然后在 devtools socket 上的 `read` 里**永久阻塞**（`wchan: unix_stream_read_generic`） |
| 用 `app_process` 承载 Java 转发器 | 会以同一个 uid 运行，因此继承同一条拒绝 —— 没有实现，因为上面那道闸已经先失败了 |
| Shizuku UserService（uid 0） | 未实测；只有给一个本来不需要 Shizuku 的 app 加上这个依赖才可能成立 |

The gate is a **uid** rule, not a process-identity one: every success was uid 0 (`adb forward`, a proot
started from `adb shell`), and every failure was the app's uid — the socket accepts the connection and
then never answers. That corrects an earlier note in this document, which blamed "same process".

那道闸是一条 **uid** 规则，不是进程身份规则：每一次成功都是 uid 0（`adb forward`、从 `adb shell` 起的
proot），每一次失败都是 app 的 uid —— socket 接受连接，然后再也不应答。这修正了本文档早前的一处记录，
它把原因归成「同一进程」。

Conclusion: the forwarder runs **in the foreground** and serves until stopped or idle. This matches how
it will be used rather than fighting it: **the agent itself runs inside the sandbox** (`dsh`, `opencode`
and `pi` all depend on `proot`, and each is started through `ProotRuntime`), so an agent that is alive
has a live proot to serve from, and one that has exited has nothing left to serve. A forwarder outliving
the sandbox would leave a port bound for a session nobody is driving.

结论：转发器**在前台**运行，一直服务到被停止或空闲退出。这与它的实际用法吻合，而不是与用法对抗：
**agent 自己就跑在沙盒里**（`dsh`、`opencode` 和 `pi` 都依赖 `proot`，且都经 `ProotRuntime` 启动），
所以活着的 agent 必然有一个活着的 proot 可供服务，而已经退出的 agent 没有任何东西还需要服务。一个比
沙盒活得更久的转发器只会留下一个绑定着、却没人驱动的端口。

Consequence for the contract: "start or reuse a forwarder" becomes "serve this WebView on this port",
and `cdp-stop` disappears, because stopping is simply ending the process.

对契约的后果：「启动或复用一个转发器」变成「在这个端口上服务这个 WebView」，而 `cdp-stop` 消失，因为
停止就是结束这个进程。

## Risks / Trade-offs

- **Session sharing surprises a caller** → Documented in `proposal.md` and required by the
  `webview-session` spec. Two WebViews logged into the same site will collide. Mitigation is a
  separate process per WebView, which is a future change.
- **Forwarder leaks or is orphaned** → `flock` single instance, idle timeout, and explicit stop. The
  spec requires the idle exit, so a test can catch a regression.
- **Stale listener looks alive** → A WebView that was destroyed, or an app that was killed, leaves
  the socket connectable but mute. The forwarder must treat "connected but zero bytes" as a failure,
  never as an empty result — this is the exact shape of the bug that made Context 3 expensive to find.
- **`SYSTEM_ALERT_WINDOW` reset** → Reinstalling the APK resets the appop; the project already
  documents this for `virtdisp`. The overlay silently fails to appear otherwise, so the create path
  must report the failure rather than assume success.
- **Many WebViews means many overlay windows** → Each is a real window. No cap is imposed by this
  design; if the device starts rejecting them the create call must surface that, not swallow it.
- **pid-based socket name** → Any design that caches the socket name breaks when the app restarts.
  Re-resolution on every request is the mitigation, and D2 is what makes it cheap.

**中文（Risks / Trade-offs）。**

- **session 共享会让调用方意外** → 已在 `proposal.md` 里记录，并由 `webview-session` spec 要求。两个
  WebView 登录同一站点会互相冲突。缓解办法是每 WebView 一个进程，那属于后续 change。
- **转发器泄漏或变成孤儿** → `flock` 单实例、空闲超时，以及显式停止。spec 要求空闲退出，所以测试能抓
  到回退。
- **僵死的监听看起来还活着** → 被销毁的 WebView、或被杀的 app，会让那个 socket 仍可连接但沉默。转发器
  必须把「连上了但零字节」当作失败，永远不能当作空结果 —— 这正是让 Context 3 变得昂贵的那个 bug 的
  形状。
- **`SYSTEM_ALERT_WINDOW` 被重置** → 重装 APK 会重置该 appop；项目已为 `virtdisp` 记录过这一点。
  否则 overlay 会静默地不出现，所以 create 路径必须报告失败，而不是假定成功。
- **WebView 多意味着 overlay 窗口多** → 每个都是一个真实窗口。本设计不设上限；如果设备开始拒绝它们，
  create 调用必须把这件事报出来，而不是吞掉。
- **socket 名基于 pid** → 任何缓存 socket 名的设计都会在 app 重启时失效。每次请求都重新解析是缓解办法，
  而 D2 是让它变廉价的原因。

## Migration Plan

Additive: a new app plus a new CLI. No existing behaviour changes, no data migration, nothing to roll
back beyond removing the app directory and stopping the forwarders. `openspec archive` after
implementation is the only cleanup step.

纯增量：一个新 app 加一个新 CLI。既有行为不变，没有数据迁移；除了删掉 app 目录、停掉转发器之外没有
需要回滚的东西。实现完成后跑 `openspec archive` 是唯一的收尾步骤。

## Open Questions

- Whether a second transport (the socket bridge of D6) lands in this change or the next one. The
  specs are written so that either choice satisfies them; the CLI already needs a runtime check
  either way.
- The idle timeout's default value. It affects only ergonomics, not the contract, and can be tuned
  once real usage is observed.

**中文（Open Questions）。**

- 第二种通道（D6 的 socket 桥）落在本 change 还是下一个。spec 的写法使两种选择都能满足它；无论如何
  CLI 都需要一次运行时检查。
- 空闲超时的默认值。它只影响易用性，不影响契约，可以在观察到真实用法之后再调。
