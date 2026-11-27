# Spec Delta

## Purpose

**English.** Exposes an individual WebView as a standard `localhost:<port>` CDP endpoint that an agent can connect
to, by way of a resident forwarder that survives app restarts and exits when it is no longer needed.

**中文。** 把单个 WebView 暴露成一个 agent 可以连接的标准 `localhost:<port>` CDP 端点，由一个常驻转发器承担：
它能挺过 app 重启，并在不再需要时退出。

## ADDED Requirements

### Requirement: A WebView is reachable on its own TCP port

**English.** The system SHALL expose a named WebView as a CDP endpoint on `127.0.0.1:<port>`, accepting HTTP
discovery and WebSocket CDP connections from a sandbox process. It MUST behave like a standard Chrome DevTools
endpoint for `/json/version`, `/json/list` and `/devtools/page/<targetId>`.

**中文。** 系统 SHALL 把具名 WebView 暴露为 `127.0.0.1:<port>` 上的 CDP 端点，接受沙盒进程的 HTTP 发现请求与
WebSocket CDP 连接。对 `/json/version`、`/json/list` 与 `/devtools/page/<targetId>`，它 MUST 表现得与标准
DevTools 端点一致。

#### Scenario: Discovery over the assigned port

- **WHEN** a caller requests `GET /json/version` on the WebView's port
- **THEN** it receives a JSON document describing the browser
- **AND** `GET /json/list` on the same port returns exactly the one target belonging to that WebView

**中文场景：在分配的端口上做发现**

- **WHEN** 调用方在该 WebView 的端口上请求 `GET /json/version`
- **THEN** 它收到描述该浏览器的 JSON 文档
- **AND** 同一端口上的 `GET /json/list` 恰好返回属于该 WebView 的那一个 target

#### Scenario: Driving the page over WebSocket

- **WHEN** a caller opens a WebSocket to `/devtools/page/<targetId>` on the WebView's port and sends a
  CDP command
- **THEN** it receives that command's reply
- **AND** the reply corresponds to the WebView the port was bound to, not to another one

**中文场景：通过 WebSocket 驱动页面**

- **WHEN** 调用方在该 WebView 的端口上向 `/devtools/page/<targetId>` 打开 WebSocket 并发送一条 CDP 命令
- **THEN** 它收到该命令的回复
- **AND** 该回复对应端口所绑定的那个 WebView，而不是另一个

### Requirement: The port may be chosen explicitly or allocated automatically

**English.** The system SHALL accept a caller-supplied port and MUST fail when that port cannot be bound. When
no port is supplied, the system SHALL choose a free port and report which one it chose. In both cases the
chosen port SHALL be reported to the caller and recorded for later lookups.

**中文。** 系统 SHALL 接受调用方指定的端口，并在该端口无法绑定时 MUST 失败。未指定端口时，系统 SHALL 选一个
空闲端口并报出选中的是哪一个。两种情况下，所选端口都 SHALL 报给调用方，并被记录下来供后续查询。

#### Scenario: Explicit port

- **WHEN** a caller requests a port that is free
- **THEN** the endpoint listens on exactly that port

**中文场景：显式端口**

- **WHEN** 调用方请求一个空闲端口
- **THEN** 端点恰好监听该端口

#### Scenario: Explicit port already in use

- **WHEN** a caller requests a port that is already bound
- **THEN** the request fails with a message naming the port
- **AND** no endpoint is left listening

**中文场景：显式端口已被占用**

- **WHEN** 调用方请求一个已被绑定的端口
- **THEN** 请求失败，消息里点明该端口
- **AND** 不会留下任何仍在监听的端点

#### Scenario: Automatic allocation

- **WHEN** a caller requests an endpoint without naming a port
- **THEN** the system binds a free port and reports it

**中文场景：自动分配**

- **WHEN** 调用方请求端点但不指定端口
- **THEN** 系统绑定一个空闲端口并报出它

### Requirement: The port is reported before serving begins

**English.** The forwarder SHALL report the port it bound before it begins serving, so a caller that backgrounds it
learns the port without waiting for it to exit.

**中文。** 转发器 SHALL 在开始服务之前报出它所绑定的端口，使自行把它放到后台的调用方不必等它退出就能知道
端口。

#### Scenario: The port is reported before serving begins

- **WHEN** a caller starts a forwarder on a port
- **THEN** it learns the port without the forwarder having to exit
- **AND** requests on that port are served while the forwarder runs

**中文场景：端口在开始服务之前就已报出**

- **WHEN** 调用方在一个端口上启动转发器
- **THEN** 它无需等转发器退出就能知道端口
- **AND** 转发器运行期间该端口上的请求会被服务

### Requirement: The endpoint is served by a foreground forwarder

**English.** The port SHALL be served by a forwarder running in the foreground of the invocation that starts it: a
process started inside the sandbox cannot outlive that invocation (measured; design D11). The agent shares that
sandbox, so both livenesses coincide, and a forwarder outliving it would leave a port bound for a session nobody
drives.

**中文。** 该端口 SHALL 由在启动它的那次调用前台运行的转发器服务：沙盒内启动的进程无法比那次调用活得更久
（实测；design D11）。agent 与该沙盒共生，两者存活期重合；比它活得更久的转发器只会留下一个无人驱动的会话所
绑定的端口。

#### Scenario: A second forwarder for the same WebView is refused

- **WHEN** a caller starts a second forwarder for a WebView that already has one
- **THEN** the second attempt fails, naming the conflict
- **AND** the first forwarder keeps serving

**中文场景：同一 WebView 的第二个转发器被拒绝**

- **WHEN** 调用方为一个已有转发器的 WebView 再启动一个转发器
- **THEN** 第二次尝试失败，并点明冲突
- **AND** 第一个转发器继续服务

### Requirement: The forwarder recovers when the hosting app restarts

**English.** The forwarder SHALL detect that the app process it forwards to is gone, and SHALL re-establish the
connection when the app returns, re-resolving the WebView's current target identifier. A target identifier MUST
NOT be assumed stable across an app restart.

**中文。** 转发器 SHALL 能察觉它所转发到的 app 进程已不存在，并在该 app 回来时 SHALL 重新建立连接，同时重新
解析该 WebView 当前的 target 标识符。不得假定 target 标识符在 app 重启前后保持不变（MUST NOT）。

#### Scenario: App restart is survived

- **WHEN** the app process is restarted and the WebView is recreated under the same name
- **THEN** the previously assigned port continues to serve
- **AND** requests on it reach the recreated WebView

**中文场景：能挺过 app 重启**

- **WHEN** app 进程重启，且该 WebView 以同一名字重新创建
- **THEN** 先前分配的端口继续服务
- **AND** 该端口上的请求到达重建后的 WebView

#### Scenario: Unrecoverable case is reported

- **WHEN** the app is gone and cannot be reached
- **THEN** requests on the port fail with an error that identifies the app as unreachable
- **AND** the forwarder does not silently return responses from a stale connection

**中文场景：不可恢复的情况被报出**

- **WHEN** app 已消失且无法到达
- **THEN** 该端口上的请求失败，错误里指明该 app 不可达
- **AND** 转发器不会静默地返回来自僵死连接的响应

### Requirement: The forwarder exits when no longer needed

**English.** The forwarder SHALL exit after a period with no active client, and on receiving `SIGTERM`,
releasing its port in both cases. Since it is a foreground process, being ended is the normal way to stop it.

**中文。** 转发器 SHALL 在一段时间没有活跃客户端之后退出，并在收到 `SIGTERM` 时退出；两种情况下都释放它的
端口。由于它是前台进程，被结束就是停止它的正常方式。

#### Scenario: Idle exit

- **WHEN** no client has connected for longer than the configured idle period
- **THEN** the forwarder exits and its port is released

**中文场景：空闲退出**

- **WHEN** 超过配置的空闲时长没有客户端连接
- **THEN** 转发器退出，其端口被释放

#### Scenario: Signalled to stop

- **WHEN** the forwarder receives `SIGTERM`
- **THEN** it exits promptly
- **AND** the port is free for reuse

**中文场景：被信号停止**

- **WHEN** 转发器收到 `SIGTERM`
- **THEN** 它迅速退出
- **AND** 该端口可被重新使用

### Requirement: The forwarder obeys the DevTools protocol's transport expectations

**English.** The forwarder SHALL issue requests to the DevTools endpoint using HTTP/1.1, and MUST NOT use
HTTP/1.0, which the endpoint accepts the connection for and then never answers. Reads SHALL be bounded by a
timeout, so an unanswered request is reported as a failure rather than blocking indefinitely.

**中文。** 转发器 SHALL 用 HTTP/1.1 向 DevTools 端点发请求，MUST NOT 使用 HTTP/1.0 —— 该端点会接受这个连接，
然后永不应答。读 SHALL 带超时上界，使一条无应答的请求被报成失败，而不是无限阻塞。

#### Scenario: Discovery succeeds

- **WHEN** the forwarder resolves the target list from the DevTools endpoint
- **THEN** it receives a response body
- **AND** it does not treat an empty body as an empty target list without further checks

**中文场景：发现成功**

- **WHEN** 转发器从 DevTools 端点解析 target 列表
- **THEN** 它收到一个响应体
- **AND** 它不会在不做进一步检查的情况下把空响应体当作空 target 列表

#### Scenario: An unanswered request fails instead of hanging

- **WHEN** a request produces no response within the timeout
- **THEN** the operation fails with a message naming the endpoint
- **AND** it does not block indefinitely waiting for bytes

**中文场景：无应答的请求失败而不是挂住**

- **WHEN** 一条请求在超时之内没有产生响应
- **THEN** 该操作失败，消息里点明该端点
- **AND** 它不会无限地阻塞等待字节

### Requirement: A failed endpoint does not damage the WebView

**English.** Errors raised while creating or serving an endpoint SHALL NOT destroy or navigate the WebView it
refers to.

**中文。** 创建或服务端点过程中产生的错误 SHALL NOT 销毁或导航它所指的那个 WebView。

#### Scenario: Port failure leaves the page intact

- **WHEN** an endpoint cannot be created because the requested port is unavailable
- **THEN** the WebView still exists, still appears in the list and still has its page loaded

**中文场景：端口失败不影响页面**

- **WHEN** 端点因所请求的端口不可用而无法创建
- **THEN** 该 WebView 仍然存在、仍在列表里、页面仍然加载着
