# Spec Delta

## Purpose

**English.** Hosting an agent whose Web UI is served by a long-lived local **gateway** rather than by a
command that prints a URL, on a device with no desktop browser — installing it from source in stages, and
signing a WebView into it.

**中文。** 承载这样一个 agent：它的 Web UI 由一个常驻本地 **gateway** 提供，而不是由「打印 URL 的命令」
提供；设备上没有桌面浏览器 —— 需要分阶段从源码安装，并把 WebView 签入进去。

## ADDED Requirements

### Requirement: The agent installs from source in stages

**English.** The system SHALL install the agent by invoking its installer one stage at a time, so that the
gateway patch can be applied after the source checkout exists and before the dependency environment is
built. The installer's own stage interface SHALL be used; neither a fork of it nor an edited copy SHALL be
required.

**中文。** 系统 SHALL 逐阶段调用该 agent 的安装器来完成安装，以便在源码 checkout 已存在、依赖环境尚未构建
时施加 gateway patch。SHALL 使用安装器自带的阶段接口；SHALL NOT 需要 fork 它或修改一份副本。

#### Scenario: Stages run in order and the patch survives

- **WHEN** the installer runs its stages in order, with the patch applied after the stage that obtains the
  source
- **THEN** every later stage completes successfully
- **AND** the patch is still present in the source afterwards

**中文场景：阶段按序执行且 patch 存活**

- **WHEN** 安装器按序执行各阶段，并在「获取源码」阶段之后施加 patch
- **THEN** 其后每个阶段都成功完成
- **AND** 事后 patch 仍在源码中

#### Scenario: A changed upstream anchor aborts instead of corrupting

- **WHEN** the line the patch anchors on is not found exactly once
- **THEN** the installer reports that and does not modify the file

**中文场景：上游锚点变化时中止而不是改坏**

- **WHEN** patch 所锚定的那一行找不到，或出现不止一次
- **THEN** 安装器报告该情况，且不修改该文件

### Requirement: The install environment is set explicitly

**English.** The system SHALL set the environment the agent's installer needs, including a `HOME` the
sandbox can persist to, and SHALL NOT impose the symlink-emulation mode that makes the dependency
installer's hardlink step fail.

**中文。** 系统 SHALL 设置该 agent 安装器所需的环境，包括一个沙盒可持久化的 `HOME`；且 SHALL NOT 施加会让
依赖安装器的 hardlink 步骤失败的符号链接模拟模式。

#### Scenario: Dependencies install successfully

- **WHEN** the dependency stage runs with the environment as described
- **THEN** it completes without a hardlink failure
- **AND** the resulting environment is usable by the agent's own command

**中文场景：依赖安装成功**

- **WHEN** 依赖阶段在上述环境下运行
- **THEN** 它完成且不出现 hardlink 失败
- **AND** 产出的环境可被该 agent 自己的命令使用

### Requirement: The gateway's launch ticket is spendable from the app

**English.** The gateway SHALL mint launch tickets that do not require proof that the redeeming connection
belongs to the gateway's operating-system user, because this device can never supply it.

**中文。** gateway SHALL 签发不要求「兑换连接属于 gateway 的 OS 用户」这一证明的 launch ticket，因为本设备
永远无法提供该证明。

#### Scenario: A ticket minted by the agent can be redeemed

- **WHEN** a launch ticket is minted and used to open the launch page
- **THEN** the exchange succeeds and the page obtains a session credential

**中文场景：agent 签发的 ticket 可被兑换**

- **WHEN** 签发一个 launch ticket 并用它打开 launch 页
- **THEN** 兑换成功，页面取得会话凭证

#### Scenario: The patch is re-applied after an update

- **WHEN** the agent's self-update replaces its source
- **THEN** the next launch re-checks and re-applies the patch if needed
- **AND** a source tree that already carries it is left untouched

**中文场景：更新后重新施加 patch**

- **WHEN** 该 agent 的自更新替换了它的源码
- **THEN** 下次启动会复查并在需要时重新施加 patch
- **AND** 已带有该 patch 的源码树不被改动

### Requirement: The Web UI is entered through its launch page

**English.** The app SHALL open the gateway's launch page with the ticket, and SHALL let that page perform
its own exchange and navigation. It MUST NOT inject a credential itself when the page's own exchange
succeeds, because a second mechanism that duplicates the first would drift from it.

**中文。** app SHALL 带 ticket 打开 gateway 的 launch 页，并 SHALL 由该页面自行完成兑换与跳转。当页面自身的
兑换成功时，它 MUST NOT 自行注入凭证 —— 第二套机制若重复第一套，就会与它逐渐背离。

#### Scenario: Loading the launch page reaches the workspace

- **WHEN** the WebView opens the launch page with a freshly minted ticket
- **THEN** the page exchanges the ticket, stores the credential and navigates to the workspace
- **AND** the workspace's own UI renders

**中文场景：加载 launch 页即到达工作区**

- **WHEN** WebView 用刚签发的 ticket 打开 launch 页
- **THEN** 页面兑换 ticket、保存凭证并跳转到工作区
- **AND** 工作区自身的 UI 完成渲染

#### Scenario: The workspace URL is the one its assets resolve against

- **WHEN** the app decides which URL to load after the exchange
- **THEN** it uses the URL whose path the bundle's asset references resolve correctly under

**中文场景：工作区 URL 与其资源引用一致**

- **WHEN** app 决定兑换之后加载哪个 URL
- **THEN** 它使用「bundle 的资源引用在该路径下能正确解析」的那个 URL

### Requirement: The gateway outlives the launch and reports its state

**English.** The system SHALL run the gateway as a managed long-lived process, since the platform provides
no service manager for it, and SHALL report whether it is listening before claiming the UI is available.

**中文。** 系统 SHALL 把 gateway 作为受管的常驻进程运行（平台不为其提供服务管理器），并 SHALL 在声称 UI 可用
之前报告它是否在监听。

#### Scenario: A second launch does not start a second gateway

- **WHEN** the app is opened while the gateway is already running
- **THEN** it does not start another one
- **AND** it loads the UI against the running gateway

**中文场景：二次打开不会起第二个 gateway**

- **WHEN** gateway 已在运行时再次打开 app
- **THEN** 它不再启动一个
- **AND** 它针对运行中的 gateway 加载 UI

#### Scenario: A port already in use is reported, not hidden

- **WHEN** the gateway cannot listen because its port is taken
- **THEN** the app reports that rather than showing a blank UI

**中文场景：端口被占用时报告而非静默**

- **WHEN** gateway 因端口被占用而无法监听
- **THEN** app 报告该情况，而不是显示空白 UI

### Requirement: A missing model credential is stated as the user's step

**English.** The app SHALL distinguish "the UI is not working" from "no model credential is configured",
and SHALL tell the user that configuring one is their own action.

**中文。** app SHALL 区分「UI 不工作」与「未配置模型凭证」，并 SHALL 告知用户配置凭证是用户自己的操作。

#### Scenario: The UI works without a credential

- **WHEN** no model credential is configured
- **THEN** the workspace UI still renders and reports its own sign-in state
- **AND** the app does not present that as its own failure

**中文场景：无凭证时 UI 仍可用**

- **WHEN** 未配置模型凭证
- **THEN** 工作区 UI 仍能渲染，并自行报告其登录状态
- **AND** app 不把它当作自身的失败
