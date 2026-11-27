# Spec Delta

## Purpose

**English.** Owns the lifecycle and identity of the headless WebViews an agent operates: creating one under a
stable name, listing what exists with the identifiers needed to drive it, and destroying it so that nothing is
left behind.

**中文。** 拥有 agent 所操作的无头 WebView 的生命周期与身份：以稳定名字创建一个、列出已存在的东西并给出驱动
它所需的标识符、以及销毁它使什么都不留下。

## ADDED Requirements

### Requirement: A WebView can be created under a caller-supplied name

**English.** The system SHALL create a WebView identified by a caller-supplied name, and SHALL reject a name already
in use. It SHALL load a document (the caller's URL, or a blank page) and MUST be invisible: no rendered pixels, no
touch or focus.

**中文。** 系统 SHALL 创建以调用方给出的名字标识的 WebView，并 SHALL 拒绝已占用的名字。它 SHALL 加载一个文档
（调用方的 URL，或空白页），且 MUST 不可见：不渲染像素，不接受触摸或焦点。

#### Scenario: Creating a named WebView

- **WHEN** the caller requests a WebView named `app-a` with a URL
- **THEN** the WebView exists, is listed under the name `app-a`, and has loaded the requested URL
- **AND** nothing is visible to the user and no input is intercepted

**中文场景：创建具名 WebView**

- **WHEN** 调用方请求一个名为 `app-a` 的 WebView，并给出 URL
- **THEN** 该 WebView 存在、以名字 `app-a` 出现在列表里，且已加载所请求的 URL
- **AND** 用户看不到任何东西，也没有输入被拦截

#### Scenario: Duplicate name is refused

- **WHEN** the caller requests a WebView named `app-a` while one with that name exists
- **THEN** the request fails with a message naming the conflict
- **AND** the existing WebView is unaffected

**中文场景：重名被拒绝**

- **WHEN** 调用方请求一个名为 `app-a` 的 WebView，而该名字已有一个
- **THEN** 请求失败，消息里点明冲突
- **AND** 已有的 WebView 不受影响

#### Scenario: Creating without a URL

- **WHEN** the caller requests a WebView with no URL
- **THEN** the WebView exists and has loaded a blank document
- **AND** it can subsequently be navigated by CDP

**中文场景：不带 URL 创建**

- **WHEN** 调用方请求一个 WebView，不给 URL
- **THEN** 该 WebView 存在，并已加载一个空白文档
- **AND** 它随后可以被 CDP 导航

### Requirement: Listing reports the live WebViews

**English.** The system SHALL list every live WebView with its name, current URL, title and the process
identifier of the hosting app. A destroyed WebView MUST NOT appear.

**中文。** 系统 SHALL 列出每个存活 WebView 的名字、当前 URL、标题，以及承载它的 app 的进程标识符。已销毁的
WebView MUST NOT 出现在列表里。

#### Scenario: Listing live WebViews

- **WHEN** two WebViews exist under distinct names
- **THEN** both appear, each with its own name, URL, title and host process identifier

**中文场景：列出存活的 WebView**

- **WHEN** 两个 WebView 以不同的名字存在
- **THEN** 两者都出现，各自带有自己的名字、URL、标题与宿主进程标识符

#### Scenario: A destroyed WebView disappears from the list

- **WHEN** a WebView is destroyed and the list is requested again
- **THEN** it does not appear
- **AND** the remaining WebViews still appear with unchanged names and URLs

**中文场景：已销毁的 WebView 从列表里消失**

- **WHEN** 一个 WebView 被销毁，然后再次请求列表
- **THEN** 它不出现
- **AND** 其余 WebView 仍带着未变的名字与 URL 出现

### Requirement: Target identifiers are read from the endpoint, not reported by the app

**English.** The app MUST NOT report a CDP target identifier, because it cannot obtain one: connecting to its
own devtools socket yields zero bytes (measured). A caller that needs the identifier SHALL read the endpoint's
target list and correlate it with the app's list by name.

**中文。** app MUST NOT 报告 CDP target 标识符，因为它拿不到：连它自己的 devtools socket 只得到零字节（实测）。
需要该标识符的调用方 SHALL 去读端点的 target 列表，并按名字与 app 的列表对应起来。

#### Scenario: Correlating a name with its target

- **WHEN** a caller needs the CDP target identifier of a listed WebView
- **THEN** it reads the endpoint's target list and matches the entry belonging to that WebView
- **AND** the app's list does not claim to report an identifier

**中文场景：把名字与它的 target 对应起来**

- **WHEN** 调用方需要一个已列出 WebView 的 CDP target 标识符
- **THEN** 它读端点的 target 列表，匹配属于该 WebView 的那一条
- **AND** app 的列表并不声称会报告标识符

### Requirement: Destroying a WebView leaves neither a window nor a target

**English.** Destroying a WebView SHALL detach it from the window it was added to **and** release the reference
that keeps it alive. After a successful destroy, the system MUST stop reporting that WebView, and its CDP target
MUST no longer be addressable.

**中文。** 销毁 WebView SHALL 把它从所加入的窗口上摘下，**并**释放让它存活的引用。销毁成功之后，系统 MUST 停止
报告该 WebView，且它的 CDP target MUST 不再可寻址。

#### Scenario: Destroy removes the window and the target

- **WHEN** the caller destroys WebView `app-a`
- **THEN** its overlay window is removed
- **AND** it no longer appears in the list
- **AND** the CDP endpoint no longer exposes a target for it

**中文场景：销毁同时移除窗口与 target**

- **WHEN** 调用方销毁 WebView `app-a`
- **THEN** 它的 overlay 窗口被移除
- **AND** 它不再出现在列表里
- **AND** CDP 端点不再为它暴露 target

#### Scenario: Destroying an unknown name

- **WHEN** the caller destroys a name that does not exist
- **THEN** the request fails with a message naming the unknown WebView
- **AND** no other WebView is affected

**中文场景：销毁未知名字**

- **WHEN** 调用方销毁一个不存在的名字
- **THEN** 请求失败，消息里点明那个未知的 WebView
- **AND** 其他 WebView 不受影响

### Requirement: Session state is shared across WebViews in one app process

**English.** All WebViews hosted by the same app process SHALL share one browsing session: cookies,
`localStorage` and other per-origin storage are common to them. The system MUST report this as a known property
rather than presenting WebViews as isolated.

**中文。** 同一 app 进程承载的所有 WebView SHALL 共享一个浏览会话：cookie、`localStorage` 与其他按 origin 存
储的状态对它们是共同的。系统 MUST 把这一点作为已知属性报告出来，而不是把 WebView 呈现为彼此隔离。

#### Scenario: Two WebViews see the same cookies

- **WHEN** one WebView sets a cookie for a host
- **THEN** another WebView in the same app process observes that cookie for the same host

**中文场景：两个 WebView 看到同一批 cookie**

- **WHEN** 一个 WebView 为某个 host 设置 cookie
- **THEN** 同一 app 进程内的另一个 WebView 对该 host 能观察到那条 cookie

#### Scenario: Isolation is not offered

- **WHEN** a caller asks for per-WebView isolation
- **THEN** the system reports that isolation requires a separate app process per WebView and is not provided by
  this capability

**中文场景：不提供隔离**

- **WHEN** 调用方要求每 WebView 独立隔离
- **THEN** 系统报告该隔离需要每 WebView 一个独立 app 进程，本能力不提供

### Requirement: Each WebView is addressable as an independent CDP target

**English.** Every live WebView SHALL be reachable as its own CDP target, so that commands sent to one do not
affect another. The system SHALL NOT require two WebViews to share a debugging connection.

**中文。** 每个存活 WebView SHALL 可作为它自己的 CDP target 被到达，使发给一个的命令不影响另一个。系统
SHALL NOT 要求两个 WebView 共用一条调试连接。

#### Scenario: Two WebViews have distinct targets

- **WHEN** two WebViews exist
- **THEN** the CDP target listing contains two entries with distinct target identifiers
- **AND** evaluating an expression against one target does not change the other

**中文场景：两个 WebView 各有不同的 target**

- **WHEN** 存在两个 WebView
- **THEN** CDP 的 target 列表里含两条记录，target 标识符互不相同
- **AND** 针对其中一个 target 求值一个表达式不会改变另一个

### Requirement: The hosting app's identity is discoverable

**English.** The system SHALL expose the process identifier of the app that hosts the WebViews, because that
value determines the name of the CDP socket an outside process must connect to.

**中文。** 系统 SHALL 暴露承载这些 WebView 的那个 app 的进程标识符，因为该值决定了外部进程必须连接的 CDP
socket 的名字。

#### Scenario: Reading the host process identifier

- **WHEN** the caller asks for the host process identifier
- **THEN** it receives the identifier of the running app process
- **AND** a process outside the app can use it to locate that app's CDP socket

**中文场景：读取宿主进程标识符**

- **WHEN** 调用方请求宿主进程标识符
- **THEN** 它收到正在运行的那个 app 进程的标识符
- **AND** app 之外的进程可以用它定位该 app 的 CDP socket
