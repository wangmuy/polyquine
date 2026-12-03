# Spec Delta

## Purpose

Lets a user capture this app's logcat to a file on the device, without a host machine, and keep capturing while
switching between apps. It defines which privilege layers may be used, how their availability is established before
a session starts, what a session writes, and what happens when nothing usable is available.

让用户不接宿主机就能把本应用的 logcat 抓到设备上的文件里，并在切换 app 时不中断。本能力规定可以用哪些特权层、
会话开始前如何确定其可用性、一次会话写什么，以及没有可用层时会怎样。

## ADDED Requirements

### Requirement: Two privilege layers with a user-chosen minimum

The logging app SHALL offer two privilege layers and let the user choose the lowest layer they accept. Layer 1 is
`su`/root in any form the device provides. Layer 2 is Shizuku's UserService.

logging app **必须**提供两个特权层，并允许用户选择能接受的最低层。第 1 层是设备提供的任意形式的 `su`/root。
第 2 层是 Shizuku 的 UserService。

#### Scenario: Minimum selects layer 2

- **WHEN** the user chooses layer 2 as the minimum and a session starts
- **THEN** the session may use layer 2 or any layer above it, and never a layer below it

### Requirement: An available higher layer wins over the chosen minimum

A session MUST use layer 1 whenever it is available, regardless of which minimum the user chose. Layer 2 MUST be
used only when layer 1 is unavailable and layer 2 is at or above the chosen minimum.

只要第 1 层可用，会话**必须**使用第 1 层，无论用户选了哪个下限。只有在第 1 层不可用且第 2 层不低于所选下限时，
才**必须**使用第 2 层。

#### Scenario: Both layers available prefers su

- **WHEN** the user selects layer 2 as the minimum and both `su` and Shizuku are usable
- **THEN** the session captures through `su` and reports layer 1 as the active layer

#### Scenario: su unavailable falls back to Shizuku above the minimum

- **WHEN** the user selects layer 2 as the minimum, `su` is unavailable, and Shizuku is usable
- **THEN** the session captures through Shizuku and reports layer 2 as the active layer

#### Scenario: Minimum excludes an available lower layer

- **WHEN** the user selects layer 2 as the minimum and only `su` is unavailable while Shizuku is usable
- **THEN** the session proceeds through Shizuku rather than failing

### Requirement: Layer availability is established by running a command, never by inspecting install state

Before a session starts, the system MUST verify each candidate layer by executing a command in it and checking the
reported identity. Package presence MUST NOT be treated as availability, and a rooted device MUST NOT be treated as
having a usable `su`. The probe MUST allow enough time for an interactive root grant to be accepted.

会话开始前，系统**必须**在每个候选层里真跑一条命令并检查其报告的身份来验证可用性。**不得**把「包装了」当作可用，
也**不得**把「设备有 root」当作「app 能用到 `su`」。探测**必须**为交互式 root 授权留出足够时间。

#### Scenario: Installed Shizuku with a frozen service is not available

- **WHEN** the Shizuku package is installed but its service does not answer
- **THEN** layer 2 is reported unavailable and its own diagnostic is preserved for the user

#### Scenario: Rooted device without a usable su binary is not available

- **WHEN** the device permits privileged access through other means but no `su` the app can execute exists
- **THEN** layer 1 is reported unavailable

#### Scenario: Interactive grant is allowed to complete

- **WHEN** a layer prompts the user to grant access and the grant arrives within the probe timeout
- **THEN** the layer is reported available and the session proceeds

### Requirement: A session refuses to start when no layer meets the minimum, and says why

If no layer satisfies the user's minimum, the system MUST refuse to start capture, MUST NOT write a log file, and
MUST surface the diagnostic produced by each attempted layer rather than a generic failure message.

如果没有任何层满足用户的下限，系统**必须**拒绝启动抓取、**不得**写出日志文件，并**必须**呈现每个尝试过的层产生的
诊断，而不是一句笼统的失败信息。

#### Scenario: No usable layer reports the measured reason

- **WHEN** the user starts a session and neither layer is available
- **THEN** no file is created and the message names each layer's own failure reason

#### Scenario: Frozen Shizuku is reported as frozen, not as uninstalled

- **WHEN** layer 2 fails because its service is frozen
- **THEN** the message says the service is frozen and suggests waking it, rather than saying it is not installed

### Requirement: Capture runs in a foreground service and survives app switching

A running session MUST continue while the user leaves the logging app or opens another app. The session MUST be
hosted by a foreground service with an active notification, and MUST stop only when the user stops it, when the
privilege layer fails, or when the process is terminated.

运行中的会话在用户离开 logging app 或打开其他 app 时**必须**继续。会话**必须**由一个带活动通知的前台服务承载，
且**必须**只在用户停止、特权层失效或进程被终止时停止。

#### Scenario: Leaving the logging app keeps capture running

- **WHEN** a session is running and the user switches to another app
- **THEN** capture continues and the notification remains visible

#### Scenario: Stopping from the app ends the session

- **WHEN** the user presses Stop
- **THEN** capture ends, the file is closed, and the service stops

### Requirement: Log lines are selected by tag allow-list, and the list is derived not hand-written

Captured lines MUST be selected by tag. Selection MUST NOT be restricted by process id, because WebView renders in
a separate process and such a restriction would exclude its lines. The allow-list MUST be derived from the source
declarations of the log tags rather than maintained as a separate hand-written copy.

抓取的行**必须**按 tag 选取。**不得**用进程 id 限制选取范围，因为 WebView 在独立进程里渲染，该限制会排除它的行。
白名单**必须**从日志 tag 的源码声明**派生**，而不是另外手写一份副本。

#### Scenario: WebView lines from another process are captured

- **WHEN** a session runs while a WebView-based app logs to its own process
- **THEN** those lines appear in the captured file even though their process id differs from the app's

#### Scenario: A newly declared tag is captured without editing the allow-list

- **WHEN** a source file declares a new log tag and the app is rebuilt
- **THEN** the derived allow-list contains it and its lines are captured, with no manual list edit

### Requirement: One file per session, newest five retained

Each Start-to-Stop session MUST write one file. When a session ends, at most five captured files MUST remain, and
the oldest MUST be deleted first. The interface MUST show each retained file's size and time span so the user can
see how far back the retained history reaches.

每次 Start 到 Stop 的会话**必须**写一个文件。会话结束时最多保留五个已抓文件，且**必须**先删除最旧的。界面**必须**
显示每个保留文件的大小与时间范围，让用户看得出保留的历史能回溯多远。

#### Scenario: Sixth session deletes the oldest file

- **WHEN** five captured files exist and a sixth session completes
- **THEN** exactly five remain and the oldest of the previous five is gone

#### Scenario: A single long session is not split

- **WHEN** one session runs long enough to produce a large file
- **THEN** the file remains a single file for that session and its size is shown

### Requirement: A captured file opens in `filemanager` at its own path

Selecting a captured file MUST open `filemanager` positioned at that file. `filemanager` MUST accept an optional
starting path, and MUST behave exactly as before when the option is absent.

选中已抓文件时**必须**打开 `filemanager` 并定位到该文件。`filemanager` **必须**接受可选起始路径，且在该选项缺失时
行为与之前完全一致。

#### Scenario: Opening a captured file lands on it

- **WHEN** the user selects a captured file from the list
- **THEN** `filemanager` opens showing that file's directory with the file visible

#### Scenario: Launching filemanager without a starting path is unchanged

- **WHEN** `filemanager` is started without the starting-path option
- **THEN** it opens at `filesDir` exactly as it did before this change
