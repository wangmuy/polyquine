# Spec Delta — cli-transport

## Purpose

Defines how a command-line tool running inside the sandbox reaches a capability that lives in the app process:
the two transports available to it, which one is attempted first and why, and the contract that lets a new
capability be added without adding another listener.

定义沙箱内的命令行工具如何触达 app 进程里的能力：两条通道、先试哪条以及为什么、以及让新能力无需新增监听
即可接入的契约。

## ADDED Requirements

### Requirement: A CLI attempts the unprivileged transport first

A CLI that can reach its capability over both a unix socket and the provider route SHALL attempt the socket first,
using the provider only as a fallback. The socket SHALL be treated as needing no privilege; the provider route
SHALL be documented as needing `rish`.

两条通道都可用时 MUST 先试 socket，provider 只作回退。socket MUST 记为无需特权，provider MUST 记为需要 `rish`。

#### Scenario: No Shizuku authorization

- **WHEN** the CLIs are used on a device where `rish` is unavailable
- **THEN** a capability that publishes a socket still answers
- **AND** no failed provider attempt precedes the answer

#### Scenario: The app's serve loop is not running

- **WHEN** the socket is not listening but the provider is reachable
- **THEN** the provider route answers instead
- **AND** the failure to use the socket is not reported as a failure of the operation

### Requirement: Every sandbox CLI can reach its capability without privilege

A CLI whose purpose is to be called from inside the sandbox SHALL have a route that works without Shizuku, or
SHALL state in its own help that it cannot.

A CLI SHALL NOT claim a fallback it does not implement.

设计给沙箱内调用的 CLI MUST 有不需要 Shizuku 的通道，或在自身帮助里写明做不到。CLI MUST NOT 声称自己实现了
没有实现的回退。

#### Scenario: A capability previously reachable only over the provider

- **WHEN** `apkmodifier` or `dexify` is invoked on a device with no `rish`
- **THEN** it answers over its socket
- **AND** `apkmodifier --help` does not describe a socket it lacks

#### Scenario: A CLI that genuinely cannot work without privilege

- **WHEN** a CLI's underlying operation requires a permission the app cannot hold
- **THEN** it reports that plainly, naming the privilege
- **AND** it does not present the requirement as a transport problem

### Requirement: Bridges share one listener that routes by app

The bridges SHALL be served by a single listener that selects the handler from the app name carried in the
request, rather than one listener per app.

Adding a bridged capability SHALL NOT increase the number of listening sockets.

桥接 MUST 由一个监听服务，按请求里的 app 名分发，而不是每个 app 一个监听。新增能力 MUST NOT 增加监听 socket 数。

#### Scenario: Two bridged capabilities, one socket

- **WHEN** two apps both publish a bridge
- **THEN** one listening socket serves both
- **AND** a request naming one app reaches only that app's handler

#### Scenario: An unknown app name

- **WHEN** a request names an app that publishes no handler
- **THEN** the reply names that app as unknown
- **AND** the listener keeps serving other apps

### Requirement: The transport is selectable for diagnosis

Each bridged CLI SHALL accept an environment variable that forces one transport, so the two can be compared
without editing code.

The CLI SHALL report which transport answered when asked, so a failure can be attributed to a route rather than
to the capability.

每个桥接 CLI MUST 接受一个环境变量强制指定通道，以便对比两条路。CLI MUST 在被要求时报告哪条通道作答，使失败
能归因到通道而不是能力。

#### Scenario: Forcing the provider route

- **WHEN** the forcing variable selects the provider route and `rish` is unavailable
- **THEN** the CLI reports that route as unavailable
- **AND** it does not silently answer over the socket

#### Scenario: Asking which route answered

- **WHEN** a status command is asked how it reached the capability
- **THEN** the reply names the transport used
