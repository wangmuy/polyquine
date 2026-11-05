# Spec Delta

## Purpose

Lets a scripted app create and own a virtual Android display that is invisible to the user, keep it
alive across separate command invocations, run an app on it, and drive it — with the privileged code
that does this written as a JavaScript file the app itself provides, so it can be changed without
rebuilding the APK.

让脚本化 app 创建并持有一块用户看不见的虚拟 Android display，让它跨多次命令调用存活，在上面运行
app 并操作它——而执行这些的特权代码写成该 app 自己提供的 JavaScript 文件，因此不重编 APK 就能改。

## ADDED Requirements

### Requirement: A virtual display can be created and owned across invocations

The capability SHALL create a virtual display on request and return its id, and the display MUST
remain usable by later, separate invocations until explicitly destroyed or the owner exits.

/ 能力必须按请求创建虚拟屏并返回其 id；该屏必须可被后续的独立调用继续使用，直到显式销毁或宿主退出。

#### Scenario: Create then operate across invocations

- **WHEN** a display is created in one invocation and a tap is sent to its id in a later invocation
- **THEN** the tap reaches that display
- **AND** no second display is created to serve the later invocation

#### Scenario: Destroy releases it

- **WHEN** a created display is destroyed
- **THEN** the id stops resolving
- **AND** a later operation naming that id fails rather than acting on another display

#### Scenario: Owner exit does not leak a display

- **WHEN** the privileged process exits with displays still created
- **THEN** those displays are released
- **AND** a later create does not fail because of a leaked prior one

### Requirement: Creating a display requires the privileged path and says so when unavailable

Creating a virtual display SHALL be attempted only in the privileged process. When that process is
unavailable the capability MUST report that the operation is unavailable and why, and MUST NOT
substitute the physical display.

/ 创建虚拟屏必须在特权进程中尝试。该进程不可用时，能力必须报告操作不可用及其原因，**不得**以物理屏
代替。

#### Scenario: No privilege

- **WHEN** a create is requested while the privileged process cannot be started
- **THEN** the request fails
- **AND** the message names the missing prerequisite (privileged access) rather than a generic error
- **AND** no display is reported as created

#### Scenario: Retry after the user grants access

- **WHEN** a create fails for lack of privilege and the prerequisite is later satisfied
- **THEN** a subsequent create succeeds without restarting the app

### Requirement: The privileged code is a file the app provides

The behaviour running in the privileged process SHALL come from a JavaScript file belonging to the
app that owns this capability, loaded at runtime rather than compiled into the APK. Replacing that
file MUST change behaviour without rebuilding or reinstalling the APK.

/ 特权进程中运行的行为必须来自拥有本能力的 app 的 JavaScript 文件，运行时加载而非编入 APK。替换该
文件必须能在不重编、不重装 APK 的情况下改变行为。

#### Scenario: Behaviour follows the file

- **WHEN** the provided file is replaced and the privileged process is restarted
- **THEN** the new behaviour is what runs
- **AND** no APK rebuild was needed

#### Scenario: A broken file is reported, not silently ignored

- **WHEN** the provided file fails to evaluate or does not define the expected entry point
- **THEN** the failure is reported with the reason
- **AND** the capability reports itself unavailable rather than answering requests with empty results

### Requirement: The privileged host exposes screen primitives, not a fixed tool table

The privileged environment SHALL expose this shape to the file it runs: display create/destroy/launch,
accessibility tree, accessibility gestures, raw input injection, frame capture, logging, and exit. The
file itself decides which of those become named operations; the host MUST NOT impose a fixed operation
list.

/ 特权环境必须向它运行的文件暴露这样的形状：display 的创建/销毁/启动、无障碍树、无障碍手势、原始
输入注入、取帧、日志、退出。文件名下的哪些成为具名操作由该文件自己决定；宿主**不得**强加固定操作表。

#### Scenario: New operation without host changes

- **WHEN** the file defines an operation the host knows nothing about
- **THEN** it is reachable through the host's generic invoke path
- **AND** no host change was required

#### Scenario: Host primitive failure is distinguishable

- **WHEN** a host primitive fails (for example a display cannot be created)
- **THEN** the file receives the failure rather than a silent default
- **AND** the file can turn it into whatever its caller should see

### Requirement: Callers reach the privileged process over a socket, with a fallback transport

Commands issued from inside the sandboxed Linux environment SHALL reach the privileged process over a
socket. The capability SHALL try an abstract-namespace socket first and fall back to a filesystem socket
when the abstract one is unreachable, because the two fail under different conditions.

/ 从沙箱 Linux 环境内发出的命令必须通过 socket 到达特权进程。能力必须先尝试 abstract namespace
socket，不可达时回退到文件系统 socket——两者在不同条件下失效。

#### Scenario: Abstract transport

- **WHEN** the privileged process is reachable over the abstract socket
- **THEN** the command is served there
- **AND** the result reports which transport was used

#### Scenario: Fallback transport

- **WHEN** the abstract socket is unreachable but the filesystem socket exists
- **THEN** the command is served over the filesystem socket
- **AND** the result reports the fallback transport

#### Scenario: No transport at all

- **WHEN** neither transport can reach the privileged process
- **THEN** the command fails with a message distinguishing "not running" from "running but not reachable"

### Requirement: Events are delivered to subscribers

The privileged host SHALL deliver events to subscribers registered through the launcher, including at
minimum display creation, display destruction, and failure inside the provided file. Delivery MUST NOT
block the operation that triggered the event.

/ 特权宿主必须把事件投递给通过启动器注册的订阅者，至少包含 display 创建、display 销毁、以及所提供
文件内部的失败。投递**不得**阻塞触发该事件的操作。

#### Scenario: Subscriber sees a destruction

- **WHEN** a display is destroyed by any path, including owner exit
- **THEN** a subscriber registered for destruction receives it
- **AND** the payload identifies the display

#### Scenario: A slow subscriber does not stall operations

- **WHEN** a subscriber is slow to consume an event
- **THEN** the operation that produced the event still completes
- **AND** does not wait for the subscriber

### Requirement: The launcher contract is independent of the capability

The contract between the application process and the privileged process SHALL consist only of loading
a file, unloading a handle, invoking a named operation with a JSON payload, describing itself, and
subscribing to events. Adding or changing a screen capability MUST NOT require changing that contract.

/ 应用进程与特权进程之间的契约必须只包含：加载文件、卸载句柄、以 JSON 载荷调用具名操作、自述、订阅
事件。新增或改变屏能力**不得**要求改动该契约。

#### Scenario: A second capability reuses the launcher

- **WHEN** another capability needs privileged execution
- **THEN** it uses the same contract with a different file
- **AND** the launcher is not modified
