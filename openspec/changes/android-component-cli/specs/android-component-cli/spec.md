# Spec Delta

## Purpose

Defines what an agent inside the sandbox can do with the four Android component types — activity, broadcast,
provider, service — through one CLI, which execution path answers each operation, and how a reply states both the
outcome and the path that produced it. It exists because the shell commands for these operations (`am`, `content`)
are present on the device and refused for a reason no argument can fix: the caller's identity.

规定沙箱内的 agent 用一条 CLI 能对四类 Android 组件（activity、broadcast、provider、service）做什么、每个操作由哪条
执行路径回答、以及回复如何同时说明结果和产生它的路径。它的存在是因为这些操作的 shell 命令（`am`、`content`）在设备上
存在却被拒绝，而原因是任何参数都修不好的：调用者身份。

## ADDED Requirements

### Requirement: Activity start works from the app process without privilege

The CLI SHALL start an activity from the app process using a plain `startActivity` call, requiring no privilege. It
MUST support both naming forms an agent has: a package, resolved through that package's launch intent, and an
explicit `package/class` component.

CLI 必须从 app 进程用普通 `startActivity` 启动 Activity，无需任何特权。必须支持 agent 会用的两种指定形式：包名
（通过该包的 launch intent 解析）与显式的 `package/class` 组件。

#### Scenario: Launching another app by package

- **WHEN** the agent runs `android activity start --package com.android.settings`
- **THEN** that app's launch activity starts
- **AND** the reply reports `"via": "app"` and no privilege was used

#### Scenario: Launching by explicit component

- **WHEN** the agent runs `android activity start --package com.android.settings --activity .Settings`
- **THEN** that specific activity starts
- **AND** the reply names the resolved component

#### Scenario: A package with no launch activity

- **WHEN** the named package has no launch activity
- **THEN** the CLI reports that plainly and exits non-zero
- **AND** it does not report a privilege problem

### Requirement: A non-exported or missing component is reported as such, not as a permission failure

When the target component does not exist or is not exported, the CLI SHALL report that condition. It MUST NOT
present it as a missing permission, because the two call for different next steps.

当目标组件不存在或未导出时，CLI 必须报告该情况。不得把它呈现为缺权限，因为两者对应不同的后续动作。

#### Scenario: Explicit component that does not resolve

- **WHEN** the agent names a component that does not exist
- **THEN** the reply distinguishes "not found" from "not exported"
- **AND** neither is reported as a permission denial

### Requirement: Broadcast sending reports whether the action is protected

The CLI SHALL send a broadcast from the app process. Because Android silently drops some broadcasts and refuses
others, the CLI MUST distinguish three outcomes: sent, refused as protected, and sent-but-may-be-dropped. A refusal
MUST name the protection that refused it rather than reporting a generic failure.

CLI 必须从 app 进程发送广播。因为 Android 对某些广播静默丢弃、对另一些直接拒绝，CLI 必须区分三种结果：已发送、
因受保护被拒、已发送但可能被丢弃。被拒时必须指名拒绝它的保护机制，而不是笼统报失败。

#### Scenario: Explicit broadcast to a named receiver

- **WHEN** the agent sends a broadcast naming a package and receiver class
- **THEN** the broadcast is delivered
- **AND** the reply reports it as sent

#### Scenario: A protected system broadcast

- **WHEN** the agent sends an action the platform reserves to privileged callers
- **THEN** the CLI reports it as refused and names the action as protected
- **AND** it does not report the broadcast as sent

#### Scenario: An implicit broadcast that the platform may drop

- **WHEN** the agent sends an implicit broadcast whose delivery the platform may suppress
- **THEN** the reply says it was sent but delivery is not guaranteed
- **AND** it does not claim confirmed delivery

### Requirement: Provider queries use the ordinary resolver, not the external-provider route

The CLI SHALL query a provider through the app's own `ContentResolver`, which requires only the permission the
provider itself declares. It MUST NOT attempt the `getContentProviderExternal` route, which needs a signature
permission the app cannot hold.

CLI 必须通过 app 自己的 `ContentResolver` 查询 provider，它只需要 provider 自己声明的权限。不得尝试
`getContentProviderExternal` 路径，那需要 app 拿不到的签名权限。

#### Scenario: Reading a system settings value

- **WHEN** the agent queries a `Settings.Global`, `Settings.Secure` or `Settings.System` key
- **THEN** the value is returned
- **AND** no privilege was used

#### Scenario: A provider that declares a read permission the app lacks

- **WHEN** the target provider requires a permission this app does not hold
- **THEN** the CLI names that permission
- **AND** it reports the route that could satisfy it, if one exists

#### Scenario: The app's own provider

- **WHEN** the agent queries this app's own provider
- **THEN** the query succeeds without privilege

### Requirement: A reply states which execution path produced it

Every reply SHALL include the path that answered — the app process or a privileged UserService. When an operation
succeeded only because privilege was available, the reply MUST NOT be indistinguishable from one that needed none.

每个回复必须包含回答它的路径 —— app 进程或有特权的 UserService。当某个操作是因为有特权才成功时，该回复不得与
不需要特权的成功无法区分。

#### Scenario: An operation answered without privilege

- **WHEN** an operation is answered by the app process
- **THEN** the reply reports the app-process path

#### Scenario: An operation that needed privilege

- **WHEN** an operation is answered through the privileged UserService
- **THEN** the reply reports that path
- **AND** the same operation answered without privilege reports a different path

### Requirement: Privilege is requested only after the unprivileged path fails, and its unavailability is reported

The CLI SHALL attempt the unprivileged path first for every operation. It MUST attempt a privileged path only when
the unprivileged one failed for a reason privilege can address, and when no privileged path is usable it MUST report
that state and what would make it usable.

对每个操作，CLI 必须先尝试无特权路径。只有当无特权失败的原因确实能靠特权解决时才可尝试特权路径；没有可用的特权路径时，
必须报告该状态以及怎样才能让它可用。

#### Scenario: A failure privilege cannot fix

- **WHEN** the unprivileged attempt fails because the component does not exist
- **THEN** no privileged attempt is made
- **AND** the reply says the component was not found

#### Scenario: A failure privilege could fix, with no privileged path available

- **WHEN** the unprivileged attempt fails for lack of a permission and no privileged path is usable
- **THEN** the reply names the missing permission
- **AND** it states what would make the privileged path usable
- **AND** it does not hang

### Requirement: Component introspection is narrow and named, not a dumpsys substitute

The CLI SHALL expose the specific facts about running components that an agent needs, as named operations with
fixed output shapes. It SHALL NOT attempt to reproduce `dumpsys` output, whose format is per-service text.

CLI 必须把 agent 需要的关于运行中组件的具体事实，作为输出形状固定的具名操作暴露出来。不得复现 `dumpsys` 的输出 ——
那是逐服务的文本格式。

#### Scenario: Listing running tasks

- **WHEN** the agent asks for running tasks
- **THEN** the reply carries a list with a fixed shape
- **AND** it states how many of the total are visible to this caller

#### Scenario: An introspection operation that the app cannot perform

- **WHEN** an introspection operation needs a permission the app lacks and no privileged path is usable
- **THEN** the reply names the permission
- **AND** it does not return an empty list as if the answer were "none"
