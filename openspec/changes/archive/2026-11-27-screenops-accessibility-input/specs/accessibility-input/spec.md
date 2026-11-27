# Spec Delta — accessibility-input

## Purpose

What this app can do through an enabled `AccessibilityService`, and the boundary between that route and `rish`.
The point of the capability is that four operations an agent needs — capture the screen, tap, read the hierarchy,
type — are reachable on a device where Shizuku is not authorized, at the cost of a one-time user toggle.

以已启用的无障碍服务能做什么，以及它与 `rish` 的边界。要点：截图、点按、读树、输入这四件事在 Shizuku 未授权的
设备上可达，代价是用户开一次开关。

## ADDED Requirements

### Requirement: Capture through the accessibility service

When the service is enabled, a capture request SHALL return the pixels of the requested display.

When the service is not enabled, the request SHALL report that, naming the setting.

A protected window SHALL be reported as protected, not as a black image.

服务启用时，截图 MUST 返回指定显示屏的像素。未启用时 MUST 报告，并指出那个设置项。受保护窗口 MUST 报为受保护，
而不是黑图。

#### Scenario: A normal screen

- **WHEN** the service is enabled and a capture is requested for the default display
- **THEN** a decodable image is produced
- **AND** the reply names the service, not `rish`, as the source

#### Scenario: A protected window

- **WHEN** the foreground window is marked secure
- **THEN** the reply says the window is protected
- **AND** it does not write an all-black image and call it success

#### Scenario: The service is off

- **WHEN** the service is not enabled and `rish` is not available
- **THEN** the reply names both as missing
- **AND** it does not claim only one of them was tried

### Requirement: Gestures through the accessibility service

When the service is enabled, tap, swipe and long-press SHALL be performed by dispatching a gesture, and the
request SHALL be addressed to the display the caller named.

手势 MUST 通过 dispatchGesture 完成，并投递到调用方指定的显示屏。

#### Scenario: Tap on the default display

- **WHEN** a tap is requested at a coordinate with the service enabled
- **THEN** the gesture is dispatched
- **AND** the reply reports that the service performed it

#### Scenario: A display the caller named

- **WHEN** a tap is requested for a non-default display
- **THEN** the gesture carries that display id
- **AND** it is not silently delivered to the default display

### Requirement: Key events are limited, and the limit is stated

An accessibility service SHALL perform only the global actions it supports (back, home, recents, notifications).

A request for an arbitrary key code SHALL be refused with that reason, not attempted and reported as success.

无障碍服务 MUST 只执行它支持的全局动作。任意 key code 的请求 MUST 拒绝并说明原因，不得尝试后报成功。

#### Scenario: Back

- **WHEN** back is requested with the service enabled and `rish` unavailable
- **THEN** the global back action is performed

#### Scenario: An arbitrary key code

- **WHEN** a key code with no global-action equivalent is requested
- **THEN** the reply names the limitation
- **AND** it does not report the key as sent

### Requirement: The hierarchy is readable through the service

When the service is enabled, a hierarchy request SHALL return the node tree of the requested display.

服务启用时，读树 MUST 返回指定显示屏的节点树。

#### Scenario: The default display

- **WHEN** a tree is requested with the service enabled
- **THEN** nodes are returned with their text, bounds and class
- **AND** an empty tree is reported as an error rather than as an empty success

### Requirement: The CLI reports both backends

A command that can be served by either backend SHALL report which one answered, and when neither can, SHALL name
both prerequisites.

可供两个后端执行的命令 MUST 报告哪个后端作答；两者都不可用时 MUST 同时指出两个前提。

#### Scenario: The service answers

- **WHEN** the service is enabled and `rish` is not authorized
- **THEN** the command succeeds and names the service

#### Scenario: Neither is available

- **WHEN** the service is off and `rish` is unauthorized
- **THEN** the message names both
- **AND** a user reading it can tell which setting to change

#### Scenario: `rish` answers

- **WHEN** `rish` is authorized
- **THEN** the command still works
- **AND** the reply names `rish`, so the transport in play is not a guess
