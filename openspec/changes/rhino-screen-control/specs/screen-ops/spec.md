# Spec Delta

## Purpose

Lets a scripted app read and drive a chosen Android display by its numeric id — read the view
hierarchy, capture a frame, tap, swipe, type text, send keys, inject gestures — without caring
whether that display is the physical screen or a virtual one created elsewhere.

让脚本化 app 按数字 id 读取和驱动一个指定的 Android display——读视图树、截取一帧、点按、滑动、
输入文本、发送按键、注入手势——不关心那块屏是物理屏还是别处创建的虚拟屏。

## ADDED Requirements

### Requirement: Operations address a display by id

Every operation SHALL take a display id and act on that display only. An operation MUST NOT silently
fall back to the default display when the requested id is unknown, because acting on the wrong screen
is worse than failing.

/ 每个操作必须接收一个 display id，且只作用于那块屏。请求的 id 未知时，操作**不得**静默回退到默认
屏——在错误的屏上动作比失败更糟。

#### Scenario: Unknown display id

- **WHEN** an operation is asked for a display id that does not exist
- **THEN** it fails with a message naming the id
- **AND** does not perform the operation on the default display

#### Scenario: Default display is discoverable

- **WHEN** a caller asks which displays exist
- **THEN** the answer includes the physical display and its id
- **AND** the id is presented in decimal, the form the other operations accept

### Requirement: Two implementation paths, chosen by reachability

Operations SHALL be served by the privileged path when it is available, and by an accessibility path
otherwise. The privileged path reaches any display; the accessibility path reaches only the physical
display. The caller MUST be told which path served the operation and, when a request is out of the
fallback path's reach, told why rather than given a silent no-op.

/ 可用时操作必须由特权路径提供，否则由无障碍路径提供。特权路径可触达任意 display；无障碍路径只触达
物理屏。必须告知调用方本次由哪条路径完成；请求超出兜底路径能力时，必须说明原因，而不是静默无操作。

#### Scenario: Privileged path available

- **WHEN** the privileged path is reachable and a capture is requested for a virtual display
- **THEN** the capture succeeds
- **AND** the result reports the privileged path was used

#### Scenario: Accessibility fallback on the physical display

- **WHEN** the privileged path is unavailable and a tap is requested for the physical display
- **THEN** the tap is performed through the accessibility path
- **AND** the result reports the fallback path was used

#### Scenario: Accessibility fallback cannot reach a virtual display

- **WHEN** the privileged path is unavailable and an operation targets a non-physical display
- **THEN** the operation fails
- **AND** the message states that this display requires the privileged path
- **AND** the operation does not run against the physical display instead

### Requirement: Tree reads may be delegated, but delegation is not a dependency

Reading the view hierarchy SHALL work on the physical display without any other app present. For a
display the accessibility path cannot read, the operation MAY delegate to the virtual-display
capability when that capability is reachable, discovered by a probe that has no side effects.

/ 读视图树必须在无其他 app 的情况下对物理屏可用。对无障碍路径读不了的 display，操作**可以**在
虚拟屏能力可达时委托给它——通过无副作用的探测发现。

#### Scenario: No delegation target

- **WHEN** a tree read is requested and the virtual-display capability is not running
- **THEN** the read proceeds through the available path
- **AND** does not start the virtual-display capability in order to satisfy the probe

#### Scenario: Delegation for a virtual display

- **WHEN** a tree read is requested for a virtual display and the virtual-display capability is reachable
- **THEN** the hierarchy is obtained through it
- **AND** the result reports that it was delegated

### Requirement: Input operations cover the gestures a UI needs

The capability SHALL provide tap, swipe, text entry, key events, and arbitrary multi-point gestures.
Text entry SHALL work for a target that must be focused first, without requiring the caller to focus
it separately.

/ 能力必须提供点按、滑动、文本输入、按键事件、以及任意多点手势。文本输入必须能处理需要先聚焦的目标，
调用方不必单独聚焦。

#### Scenario: Text into an unfocused field

- **WHEN** text is sent to a field that does not currently hold input focus
- **THEN** the field receives the text
- **AND** any focus change needed to make that happen is handled by the operation

#### Scenario: Multi-point gesture

- **WHEN** a gesture is supplied as a set of paths with durations
- **THEN** the paths are injected as one gesture
- **AND** the result reports whether the display accepted it

### Requirement: Failures are reported as failures

An operation SHALL distinguish "the action was performed" from "the action could not be performed",
and MUST NOT report success for an action the platform rejected.

/ 操作必须区分「已执行」与「无法执行」，**不得**把平台拒绝的动作报为成功。

#### Scenario: Platform refuses the injection

- **WHEN** the display rejects a gesture or key event
- **THEN** the operation reports failure
- **AND** the message identifies the platform's reason when one is available
