# Proposal — virtdisp preview sizing and switching

## Why

`virtdisp preview` can show a virtual display in a floating window, but the window has two limitations that
make it awkward for the job it exists for.

**It cannot be sized.** The overlay is capped at 55% of the screen in each axis — a hard-coded constant with
no parameter and no comment explaining it. On a large phone the preview is smaller than it needs to be; on a
small one it crowds the app underneath. There is no way to ask for something else.

**It can only show one display, and not the one you asked for.** `preview <id>` accepts a display id, but the
id is used only by the panel to look up a package name; the handler never reads it. The service then creates
**its own** display — always 720×1280 regardless of what the named display actually is — and shows that. So
the command named after a display ends up ignoring which display was named.

The cause is in the code, not a design choice: a virtual display's `owned` map lives in the privileged
process's Rhino scope, and that scope is rebuilt on **every** op call. A display created by the panel is
therefore invisible to the preview service, so the service had no option but to create its own.

Both problems are worth fixing together because they meet in the same function (`attachOverlay`) and because
the second one is what makes the first one matter: a preview you cannot point at a specific display is not
worth sizing precisely.

`virtdisp preview` 能在浮窗里显示虚拟屏，但有两个让它在实际用途上很别扭的限制。

**它不能指定大小。** 浮窗固定为屏幕各轴的 55% —— 一个没有参数、也没有注释解释来源的硬编码常量。
大屏上显得太小，小屏上又会挡住下面的 app，没有任何办法改成别的值。

**它只能显示一个屏，而且不是你指定的那个。** `preview <id>` 接受 display id，但那个 id 只在面板里被
用来查包名，handler 从不读取它。随后 service **自己创建**一个屏 —— 固定 720×1280，与被指定的屏毫无
关系 —— 并显示它。所以这个以 display 命名的命令，实际上忽略了它被点名要显示哪个屏。

原因在代码里，不是设计选择：虚拟屏的 `owned` map 活在特权进程的 Rhino scope 里，而那个 scope 在**每次**
op 调用时都会重建。面板创建的屏对 preview service 因此不可见，service 除了自己造一个别无选择。

两个问题值得一起修，因为它们交汇在同一个函数（`attachOverlay`），而且第二个正是第一个变得重要的原因：
一个指不到具体屏的预览，不值得为它精确调尺寸。

## What Changes

- **`preview` gains a size parameter.** `--scale <fraction>` sets the overlay's cap as a fraction of the
  **full screen**, replacing the constant 55%. Default stays 0.55, so existing behaviour is unchanged when
  the flag is absent.
- **`preview` gains `--max-width` / `--max-height`**, absolute pixel caps that take precedence over `--scale`.
  Needed because a fraction of a 2K screen is still large on a phone held in one hand.
- **`preview` gains `--orientation portrait|landscape`.** It swaps the created display's width and height, so
  the preview buffer is born in the right shape instead of being rotated afterwards. Omitted → inferred from
  `--width`/`--height`, which is what happens today.
- **`owned` becomes process-wide, not scope-wide.** A registry-backed map replaces the per-scope literal, so a
  display created by the panel is visible to the preview service and vice versa. This is the prerequisite for
  everything below, and it also fixes an existing leak: today a display created in one scope is orphaned the
  moment that scope closes.
- **`preview` can target an existing display.** `preview <id>` shows **that** display instead of creating a
  look-alike. The id it already accepts starts being honoured.
- **The overlay gains a display chooser.** Tapping the title bar lists the displays the app owns; picking one
  switches the picture to it without destroying the window. This is how multiple displays become reachable
  from one window, which the ROM requires — it refuses to show two `TYPE_APPLICATION_OVERLAY` windows for one
  app (measured).
- **The overlay is resizable by dragging a corner handle**, preserving the previewed display's aspect ratio.
- **A portrait/landscape control switches the display in place**, so the app running on it keeps running and
  receives a configuration change instead of being relaunched.
- **`preview --scale` 参数**：把浮窗上限设为**全屏**的比例，取代常量 55%。默认仍是 0.55，不带参数时行为不变。
- **`--max-width` / `--max-height`**：绝对像素上限，优先于 `--scale`。因为 2K 屏的 55% 单手拿仍然偏大。
- **`--orientation portrait|landscape`**：交换创建时用的宽高，让预览缓冲区**生来**就是对的形状，而不是事后旋转。
  不传则由 `--width`/`--height` 推断，即当前行为。
- **`owned` 从 scope 级提升为进程级**：用注册表支撑的 map 取代每个 scope 各一份的字面量，于是面板创建的屏
  对 preview service 可见，反之亦然。这是下面所有改动的前提，也顺带修掉一个现有泄漏：今天在某个 scope 里
  创建的屏，在 scope 关闭的那一刻就成了孤儿。
- **`preview` 可以指向已有屏**：`preview <id>` 显示**那个**屏，而不是造一个仿制品。它本来就接受的 id 开始生效。
- **浮窗加显示选择器**：点标题栏列出本 app 拥有的屏，选一个就把画面切过去，不销毁窗口。这是让多个屏在一个
  窗口里可达的唯一方式 —— 该 ROM 拒绝同一个 app 显示两个 `TYPE_APPLICATION_OVERLAY` 窗口（已实测）。
- **浮窗可拖动边角改大小**：保持被预览屏的宽高比。
- **加横竖屏切换控件**：原地切换，运行其上的 app 不重启，只收到配置变更。

## Capabilities

### New Capabilities

- `virtual-display-preview`: how a virtual display is shown in a floating overlay — the overlay's size
  derivation from the physical screen, the display it shows and how that selection changes while the window
  is open, and the lifetime of a display relative to the window that shows it.

### Modified Capabilities

None. `openspec/specs/` is empty — no capability has been archived yet, so this introduces the first one
rather than changing an existing requirement.

无。`openspec/specs/` 为空，尚无已归档能力，所以这是引入第一个，而不是修改已有需求。

## Impact

**Code**

| File | Change |
|---|---|
| `rhinoapp-src/virtdisp/host/handler.js` | `owned` becomes registry-backed; `preview` reads and honours `id`; `create` reports the display it made so a caller can target it |
| `rhinoapp-src/virtdisp/service.js` | `attachOverlay` takes size from `--scale` / `--max-*`; `--orientation` swaps w/h before create; title bar gains the chooser and an orientation control; a corner handle resizes the window; geometry writes go through one `applyGeometry`; `mDisplayId` becomes "which display is showing" rather than "the one I made" |
| `rhinoapp-src/virtdisp/lib/Virtdisp.js` | `preview(ctx, opts)` accepts `id`, `scale`, `maxWidth`, `maxHeight`, `orientation` |
| `rhinoapp-src/virtdisp/assets/virtdisp` | CLI flags; help text corrected (`show <id>` becomes true) |
| `rhinoapp-src/virtdisp/index.js` | panel passes the display id instead of resolving a package name |

**Behaviour**

- `virtdisp preview <id>` starts honouring `<id>`. Until now it silently ignored it — callers that relied on
  "create a 720×1280 look-alike" get the named display instead.
- A display created by the panel survives the panel closing. It is now cleaned up by whoever created it, at
  the point that owner says so, rather than by scope teardown.

**Risk**

- `owned` moving out of the scope is the risky part: the object holds `VirtualDisplay` and `ImageReader`,
  both Java-side, which is the only kind of state `SingletonRegistry` is documented to hold (`ProotRuntime`
  already shares a `Process` this way). Measured on device: the panel and the preview service already share
  one privileged process (pid 16659), so they share the registry — the missing piece was only that each op
  call rebuilt the scope around it.
- The ROM refuses two overlays for one app, so "show several displays at once" is out of scope by
  construction; the chooser is the answer rather than a grid.

**Verification**

- On-device: size for a given `--scale` and `--max-width`; `--orientation landscape` yielding a 1280×720
  buffer; `preview <id>` showing the named display's content; switching between two displays without the
  window disappearing.
- Dragging the resize handle changes the window size proportionally and `operate` taps still land correctly.\n- Toggling orientation keeps the app's pid unchanged (measured during the spike: `29981` before and after) and\n  the reported size matches `dumpsys`.\n- Regression: existing `VirtdispPrivilegedTest` and `ScreenControlCliTest` must stay green.
