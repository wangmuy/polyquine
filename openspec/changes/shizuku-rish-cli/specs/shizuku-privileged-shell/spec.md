# Spec Delta

## Purpose

Lets this launcher obtain Shizuku's privilege (running commands as uid 0 / shell) and hand it to
coding agents inside the proot sandbox as an ordinary CLI, so those agents can perform actions the
launcher's own app uid is denied.
<br>让本启动器取得 Shizuku 特权（以 uid 0 / shell 执行命令），并以普通 CLI 的形式交给 proot 沙箱内
的 coding agent，使它们能执行启动器自身 uid 被拒绝的操作。

## ADDED Requirements

### Requirement: Shizuku availability is reported before authorization is attempted

The app SHALL determine whether Shizuku is installed and whether its binder is reachable, and SHALL
report those as distinct states rather than as a single failure.
<br>应用必须判定 Shizuku 是否已安装、其 binder 是否可达，并把两者作为**不同**状态报告，而不是合并为
一个失败。

#### Scenario: Shizuku is not installed
- **WHEN** the user triggers the flow and the Shizuku package cannot be resolved
- **THEN** the app reports "Shizuku not installed" and does not attempt to request permission

#### Scenario: Installed but binder has not arrived
- **WHEN** the Shizuku package resolves but no binder has been received yet
- **THEN** the app waits for the binder and, on timeout, reports that Shizuku is installed but not
  running or has been frozen by the system

#### Scenario: Binder arrives while waiting
- **WHEN** the binder is received before the timeout elapses
- **THEN** the app proceeds to the authorization check without prompting the user again

#### Scenario: Authorization state is unknown rather than denied
- **WHEN** the authorization check is attempted while no binder is present
- **THEN** the app reports "unknown / binder missing" and MUST NOT report it as "denied", because
  the underlying API fails with an error rather than returning a denial


### Requirement: Authorization is a user-granted, persistent state with three distinguishable outcomes

The app SHALL check its Shizuku permission and, when it is not granted, request it; it SHALL
distinguish granted, denied, and denied-permanently, because a request after a permanent denial
produces no dialog and would otherwise loop silently.
<br>应用必须检查其 Shizuku 权限，未授予时发起申请；且必须区分「已授予」「已拒绝」「已永久拒绝」，
因为在永久拒绝后再申请**不会弹窗**，否则会静默地死循环。

#### Scenario: Already granted
- **WHEN** the permission check reports granted
- **THEN** the app proceeds without showing a permission request

#### Scenario: Not granted and requestable
- **WHEN** the permission is not granted and the system indicates a request may still be shown
- **THEN** the app requests the permission and updates its state from the result callback

#### Scenario: Denied permanently
- **WHEN** the system indicates that a rationale must be shown instead of a request
- **THEN** the app reports that the user must re-enable it inside Shizuku, and MUST NOT re-request

#### Scenario: Grant persists across launches
- **WHEN** the app is restarted after a permission was granted once
- **THEN** the permission check reports granted and no dialog is shown


### Requirement: The privileged client is obtained from the installed Shizuku package at runtime

The app SHALL obtain its privileged client (the `rish` script and its `dex`) from the installed
Shizuku package at runtime, rather than shipping that binary in this repository, so it always matches
the Shizuku version actually installed.
<br>应用必须在运行时从**已安装的 Shizuku 包**获取特权客户端（`rish` 脚本及其 `dex`），而不是把该二进制
提交进本仓库，从而始终与用户实际安装的 Shizuku 版本匹配。

#### Scenario: Extraction does not require Shizuku authorization
- **WHEN** the app reads the Shizuku package's dex before any permission has been granted
- **THEN** the extraction succeeds, because reading an installed APK is an ordinary file read that
  does not depend on Shizuku's permission

#### Scenario: Missing entry in the Shizuku package
- **WHEN** the expected client entry is absent from the installed package
- **THEN** the app reports that the installed Shizuku is unsupported and does not proceed

#### Scenario: The extracted client must not be writable
- **WHEN** the client is written to private storage
- **THEN** it is made read-only before being executed, because the platform refuses to run a
  writable `dex` and aborts instead


### Requirement: The app exposes a command-line interface that runs commands with Shizuku's privilege

The app SHALL provide, inside the sandbox filesystem that agents already use, an executable the
agent invokes as `<client> -c '<command>'`, and that command SHALL execute with Shizuku's identity
rather than the app's uid.
<br>应用必须在 agent 已在使用的沙箱文件系统内提供一个可执行文件，agent 以 `<client> -c '<命令>'`
调用，且该命令须以 **Shizuku 的身份**执行，而非 app 自身的 uid。

#### Scenario: Privilege is actually elevated
- **WHEN** the agent runs the client asking for its own identity
- **THEN** the reported uid is Shizuku's (root or shell), not the launcher app's uid

#### Scenario: A command the app uid cannot perform succeeds
- **WHEN** the agent runs, through the client, a command the app uid is denied (for example reading
  another package's private data)
- **THEN** the command succeeds and its output is returned to the agent

#### Scenario: The exit status and output are visible to the agent
- **WHEN** the invoked command fails
- **THEN** the client returns a non-zero exit status and the command's own error output, so the
  agent can distinguish "the command failed" from "privilege was unavailable"

#### Scenario: No extra bind mount is required
- **WHEN** the client is placed for the sandbox to use
- **THEN** it lives under the persistent home directory that is already mounted into the sandbox,
  so the sandbox mount configuration does not change


### Requirement: A built-in self-check reports whether privilege is actually working

The app SHALL provide a self-check that runs a command through the client and reports the resulting
identity, so a user can tell "authorized" from "authorized but not actually working".
<br>应用必须提供自检：通过该客户端执行一条命令并报告得到的身份，使用户能区分「已授权」与「已授权但实际
不通」。

#### Scenario: Self-check succeeds
- **WHEN** the user runs the self-check and privilege works
- **THEN** the app reports the observed privileged uid

#### Scenario: Self-check reports the blocking reason
- **WHEN** the self-check fails
- **THEN** the app reports which stage failed (client missing, binder missing, permission missing, or
  command failure) instead of a generic failure
