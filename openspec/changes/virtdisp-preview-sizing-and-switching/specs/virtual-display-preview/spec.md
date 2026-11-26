# Spec Delta — virtual-display-preview

## Purpose

Defines how a virtual display is shown in a floating overlay that does not take over the screen: how the
overlay is sized relative to the physical display, which display it shows and how that choice can change
while the window stays open, and how a display's lifetime relates to the window showing it.

定义虚拟屏如何在一个不抢占屏幕的浮窗里显示：浮窗相对物理屏如何定尺寸、它显示哪一块屏以及这个选择如何在
窗口保持打开的情况下改变、以及一块屏的生命周期与显示它的窗口是什么关系。

## ADDED Requirements

### Requirement: Overlay size derives from the physical display

The overlay SHALL size itself relative to the **physical display**, not the previewed one, capping at 55% of
each axis by default and accepting a fraction-of-screen scale. The picture SHALL preserve the previewed
display's aspect ratio within that cap, and the title bar SHALL sit outside it.

浮窗 MUST 相对**物理屏**定尺寸、默认上限 55%、可接受相对全屏的比例；画面 MUST 保持宽高比；标题栏 MUST 在外。

#### Scenario: Default size unchanged when no size is given

- **WHEN** `preview` is called without any size option
- **THEN** the overlay is capped at 55% of the physical display in each axis
- **AND** the picture inside keeps the previewed display's aspect ratio

#### Scenario: Scale sets the cap as a fraction of the physical display

- **WHEN** `preview` is called with a scale of 0.8 on a 1080x2400 physical display
- **THEN** the overlay cap is 864 by 1920 pixels
- **AND** a taller-than-cap display is scaled down to fit, preserving its aspect ratio

#### Scenario: Pixel caps take precedence over the scale

- **WHEN** `preview` is called with both a scale and a maximum width
- **THEN** the maximum width limits the overlay regardless of what the scale alone would allow

### Requirement: Preview shows a named display rather than a look-alike

When a preview names a display, it SHALL show **that** display. When no display is named it SHALL create one
and show it, as before.

A display created for a preview SHALL be released when the preview stops, so repeated previews do not
accumulate orphaned displays.

当 preview 指名某块屏时，MUST 显示**那块**屏。未指名时 MUST 创建一块并显示，与之前一致。为预览创建的屏
MUST 在 preview 停止时释放，使重复预览不会累积孤儿屏。

#### Scenario: A named display is the one shown

- **WHEN** a display has been created and the preview names its id
- **THEN** the overlay shows that display's content
- **AND** no additional display is created

#### Scenario: An unnamed preview creates and later releases its display

- **WHEN** the preview is started without naming a display
- **THEN** a display is created and shown
- **AND** when the preview stops, that display is destroyed

#### Scenario: A display that no longer exists is reported, not silently replaced

- **WHEN** the preview names a display that has been destroyed
- **THEN** the request fails with a message naming the missing display
- **AND** no substitute display is created

### Requirement: Overlay orientation can be chosen at creation

The preview SHALL accept `portrait` or `landscape`, which SHALL set the created display's shape by swapping
width and height before creation; omitted, the shape SHALL be inferred from the given dimensions. `landscape`
SHALL NOT be achieved by rotating an existing display, because a rotation lock outlives its display.

preview MUST 接受 `portrait`/`landscape`，MUST 在建屏前交换宽高；未给出时 MUST 由宽高推断。MUST NOT 用旋转
已创建的屏实现 —— 旋转锁会活过它的屏。

#### Scenario: Landscape yields a wide buffer

- **WHEN** the preview is asked for landscape at 720 by 1280
- **THEN** the display it creates is 1280 by 720
- **AND** no rotation command is issued

#### Scenario: Orientation omitted is inferred from the dimensions

- **WHEN** the preview is asked for 720 by 1280 with no orientation
- **THEN** the created display is 720 by 1280

### Requirement: Display selection can change while the window is open

The overlay SHALL offer a way to choose among the displays the app owns, and choosing one SHALL switch the
picture without destroying and recreating the window.

The overlay SHALL remain a single window. It SHALL NOT attempt to show more than one overlay window at once,
because the platform refuses a second overlay from the same app.

浮窗 MUST 提供在「本 app 拥有的屏」之间选择的入口，选定后 MUST 切换画面而不销毁重建窗口。浮窗 MUST 保持为
单个窗口，MUST NOT 尝试同时显示多个浮窗 —— 平台会拒绝同一个 app 的第二个 overlay。

#### Scenario: Switching retargets the picture

- **WHEN** the overlay is showing one display and the user picks another from the chooser
- **THEN** the picture changes to the newly chosen display
- **AND** the window itself stays on screen with the same size and position

#### Scenario: A single overlay window is maintained

- **WHEN** the overlay is showing and the user picks a different display
- **THEN** exactly one application overlay window remains attached

### Requirement: Display ownership is process-wide

Displays created by any part of the app SHALL be discoverable by every other part, so that a display created
from one screen can be previewed, listed and destroyed from another.

A display SHALL be released by whoever created it, not by the teardown of whatever context happened to create
it. A context going away SHALL NOT leave a display unreachable.

app 任意部分创建的屏 MUST 能被其他所有部分发现，使一块屏可在一个界面创建、在另一个界面预览/列出/销毁。
屏 MUST 由创建它的人释放，而不是由碰巧创建它的那个上下文销毁来释放。上下文消失 MUST NOT 留下不可达的屏。

#### Scenario: A display created elsewhere is visible

- **WHEN** one part of the app creates a display and another part lists the displays it owns
- **THEN** the created display appears in that list

#### Scenario: A display can be previewed after its creator's context closes

- **WHEN** a display is created, the context that created it closes, and a preview then names that display
- **THEN** the preview shows it rather than reporting it missing

### Requirement: The overlay can be resized while keeping its shape

The overlay SHALL offer a drag handle that resizes it, and resizing SHALL preserve the previewed display's
aspect ratio: the handle has one degree of freedom, so a single gesture cannot distort the picture.

A resize SHALL update the touch-mapping geometry, so that `operate` mode still injects at the right
coordinates afterwards.

浮窗 MUST 提供拖动手柄改变尺寸，且 MUST 保持被预览屏的宽高比 —— 手柄只有一个自由度，单次拖动无法把画面拉变形。
改变尺寸后 MUST 同步触摸映射几何，使 `operate` 模式注入的坐标依然正确。

#### Scenario: Dragging the handle changes size proportionally

- **WHEN** the resize handle is dragged horizontally
- **THEN** the window's width and height change by the same ratio
- **AND** the picture is not distorted

#### Scenario: Touch mapping follows a resize

- **WHEN** the window is resized and `operate` mode is then used
- **THEN** a tap at a given point of the picture injects at the proportionally corresponding point of the display

### Requirement: Orientation can be toggled without restarting the app

The overlay SHALL offer a control that switches the previewed display between portrait and landscape.

Switching SHALL change the display's orientation in place, so that an app already running on it keeps running
and receives the configuration change, rather than being destroyed and launched again.

浮窗 MUST 提供在竖屏与横屏之间切换的控件。切换 MUST 原地改变显示屏方向，使运行其上的 app 继续运行并收到配置变更，
而不是被销毁后重新启动。

#### Scenario: The running app is the same process after a toggle

- **WHEN** a display has an app running on it and the orientation control is used
- **THEN** the display's orientation changes
- **AND** that app's process id is unchanged

#### Scenario: Reported size follows the toggle

- **WHEN** the orientation is toggled
- **THEN** the size reported for that display matches what the platform reports for it
- **AND** the overlay's picture is not distorted by the new aspect ratio
