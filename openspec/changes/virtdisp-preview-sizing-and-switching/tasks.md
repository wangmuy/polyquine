# Tasks

Order is deliberate: A (sizing and orientation) first because it is small and independently verifiable; B1
(shared ownership and switching) second because it is where the risk is. Each group ends with an on-device
check, so a failure is localised to the group that caused it.

顺序是有意的：先做 A（尺寸与方向），因为它小且可独立验证；再做 B1（共享归属与切换），因为风险在那里。
每组以一次真机验证收尾，失败时能定位到引入它的那一组。

## 1. A — Overlay sizing

- [x] 1.1 Read `preview_scale`, `preview_max_width`, `preview_max_height` in `service.onStartCommand`; default
      scale to 0.55 so an absent flag changes nothing. — 读取三个 extra，`scale` 默认 0.55。
- [x] 1.2 Replace the constant 55% in `attachOverlay` with `scale * dm.widthPixels` / `scale * dm.heightPixels`,
      then clamp by the pixel caps when given; keep `previewSize` as the aspect-preserving fit. — 用 scale 取代常量，
      再按像素上限收紧。
- [x] 1.3 Thread `scale` / `maxWidth` / `maxHeight` through `handler.preview` and `Virtdisp.preview`, and add
      the CLI flags with `--help` text. — 贯通三层并加 CLI 参数与帮助。
- [x] 1.4 Verify on device. Measured on 1080×2400: default → `594x1152 (bar 96)`; `--scale 0.8` → `864x1632`;
      `--scale 0.8 --max-width 500` → `500x985` (cap wins). — 已实测三组。

## 2. A — Orientation

- [x] 2.1 Parse `preview_orientation` (`portrait` / `landscape`), rejecting anything else with a message that
      names the accepted values. — 解析方向，非法值报错并列出可接受值。
- [x] 2.2 Before `Virtdisp.create`, swap width and height when the requested orientation disagrees with the
      given dimensions. Do **not** issue a rotation command. — 建屏前交换宽高，不发旋转命令。
- [x] 2.3 Verify on device. Measured: `--orientation landscape` logs `creating preview display 1280x720 (landscape)`
      and the overlay becomes `594x430`; omitted stays `creating preview display 720x1280`. — 已实测。

## 3. B1 — Process-wide display ownership

- [x] 3.1 Add registry-backed accessors for `owned` and `byLogical` in `handler.js`, created once per process.
      Confirm the object holds no JS callbacks before storing it. — `owned`/`byLogical` 改为注册表支撑，存前确认
      无 JS 回调。
- [x] 3.2 Replace every read and write of the two literals with the accessors; make `onDestroy` release only
      the ids that context created rather than sweeping the whole map. — 全部改用访问器；`onDestroy` 只释放本上下文
      创建的。
- [x] 3.3 Verify on device: created display 511 from the panel, closed the panel, reopened it — `Displays (1)`
      and `display 511  720x1280` still listed, so the map survived the scope that made it. — 已实测。

## 4. B1 — `preview` honours its id

- [x] 4.1 Read `opts.id` in `handler.preview`; when present, resolve it against the shared `owned` map and pass
      it to the service as `preview_display`. When absent, keep today's create-then-show. — `preview` 读取 id 并传给
      service；缺省时保持原行为。
- [x] 4.2 When the named display is missing, fail with a message naming it — do not create a substitute. —
      指定的屏不存在时报错，不造替身。
- [x] 4.3 In the service, when `preview_display` is present show that display instead of creating one; when it
      is absent create one as before. — service 有 display 就显示它，没有就建。
- [x] 4.4 Verify on device: `preview` on display 514 logs `showing existing display 514 (no new display)` and
      the overlay attaches to 514; reopening the panel still shows `Displays (1)` / `display 514`. — 已实测。

## 5. B1 — Chooser in the overlay

- [x] 5.1 Turn the title-bar label into a control that lists the displays from `list`, marking the one
      currently shown. — 标题栏改为可点，列出所有屏并标出当前。
- [x] 5.2 On selection, set `mDisplayId` and take a frame immediately; do not destroy or re-add the window. —
      选中后改 `mDisplayId` 并立即取帧，不重建窗口。
- [x] 5.3 Confirm exactly one overlay window remains attached after switching (the ROM refuses a second). —
      确认切换后仍只有一个 overlay。
- [x] 5.4 Verify on device: two displays (523, 524); the overlay showed 523; opening the chooser logged
      `chooser opened with 2 display(s)`, and picking the second logged `switched 523 -> 524` with one overlay
      window still attached. — 已实测。

## 6. Regression and documentation

- [x] 6.1 `VirtdispPrivilegedTest` + `ScreenControlCliTest` -> `OK (23 tests)`; full suite `OK (191 tests)`. The
      one failure was `previewOwnsTheDisplayItShows`, which asserted the contract this change reverses — it is
      now `previewRefusesAnUnknownDisplayAndCreatesNothing`. — 已跑通。
- [x] 6.2 Correct the wrong claim in `service.js` and `handler.js` that the panel and the service are separate
      privileged processes; record that they share one process and differ only in Rhino scope. — 修正两处「两个特权
      进程」的错误说法。
- [x] 6.3 Update `docs/SCREEN_CONTROL.md`: the corrected process model, the new size/orientation flags, the
      chooser, and where `<id>` now has an effect. — 更新文档。
- [x] 6.4 CLI help synced. `AGENTS.md` left alone — it is at 99.7% of the workspace budget and this change
      needs no new entry there; `docs/SCREEN_CONTROL.md` carries the detail. — 未动 `AGENTS.md`。

## 7. Resize — corner handle

- [x] 7.1 Add `applyGeometry(params, dispW, dispH, viewW, viewH)`: set `params.width/height`, the picture's
      `LayoutParams.height`, and `mViewW/mViewH/mDispW/mDispH` from one place, then `updateViewLayout`. Every
      geometry change goes through it (design D8). — 统一几何入口。
- [x] 7.2 Add the handle as a child `View` of `rootView` with its own `OnTouchListener`; child-before-parent
      dispatch is why it receives touches at all (design D7). — 手柄作为子 View。
- [x] 7.3 Drag maps a horizontal delta to a scale; height follows the display's ratio, so the picture cannot be
      distorted. Recompute through `applyGeometry` on each move. — 单自由度缩放，保持宽高比。
- [x] 7.4 Verify on device: a 120 px drag took the width 594 -> 713 with the ratio held at 0.5623 (720/1280 =
      0.5625); the window followed to 713x1364 including the bar. The handle is a `FrameLayout` child —
      as a third row of `rootView` it laid out at `t=1623` with `parentH=1152`, outside the window. — 已实测。

## 8. Orientation — in-place toggle

- [x] 8.1 Add a control to the title bar that calls the `rotate` op for the current display, alternating
      portrait/landscape. Do **not** destroy and recreate (design D9). — 标题栏加切换控件，走 rotate op。
- [x] 8.2 On success, re-derive the overlay's aspect ratio from the display's **new** reported size and
      re-layout through `applyGeometry`; take a frame immediately so the change is visible at once. — 切换后重算
      宽高比并立即取帧。
- [x] 8.3 Verify on device: with `com.android.settings` running on display 652, toggling left its pid
      `[3384 5515]` unchanged, so the app was not relaunched. — 已实测。
- [x] 8.4 `dumpsys` reported `cur=1280x720` after the toggle and the overlay went to `594x334`, ratio 1.7784
      against the expected 1.7778. — 已实测。

## 9. Close out

- [x] 9.1 Full suite with the keep-alive loop: `OK (191 tests)` or better; leave no leftover display, running
      app or rotation lock from manual verification (that is what broke `VirtdispTreeTest` last time). — 全量测试，
      并清理手工验证留下的环境。
- [x] 9.2 Update `docs/SCREEN_CONTROL.md` with resize, the orientation control and the corrected `rotate`
      behaviour; sync the CLI help if the surface changed. — 更新文档。
