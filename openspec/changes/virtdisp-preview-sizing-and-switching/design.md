# Design

> **English + 简体中文.** Each section appears in English first, then in Chinese under the same heading.
> **双语。** 每节先英文、后中文，标题共用。

## Context

Everything below was measured on the device during exploration, because the existing code and its comments
disagreed about the central fact.

以下全部来自探索期间的真机实测，因为现有代码和它的注释在最关键的那个事实上互相矛盾。

**The overlay and the panel already share one privileged process.** `ps` shows a single
`io.github.wangmuy.polyquine:virtdisp` (pid 16659) before and after both creating a display from the panel and
starting a preview from the service. `Virtdisp.js` hard-codes the Shizuku UserService tag as `"virtdisp"`, and
`UserServiceBinder` keys its bindings by tag — so the second caller reuses the first's process.

**浮窗与面板本来就在同一个特权进程里。** 不管是从面板建屏，还是从 Service 起预览，`ps` 前后都只显示一个
`io.github.wangmuy.polyquine:virtdisp`（pid 16659）。`Virtdisp.js` 把 Shizuku UserService 的 tag 硬编码成
`"virtdisp"`，而 `UserServiceBinder` 以 tag 为键保存绑定 —— 所以第二个调用方复用了第一个的进程。

```
snapshot A  (panel opened)     16659  :virtdisp
snapshot B  (display created)  16659  :virtdisp   <- same
snapshot C  (preview started)  16659  :virtdisp   <- still same
```

**They do not share a Rhino scope, because every op call rebuilds it.** The preview's own log shows the
handler being loaded again — `KeepAliveService: load: handle=2` — immediately before it creates display 505.
`owned` is a module-level literal, so it is re-initialised per load. That is the real cause of the
`display N is not owned by this capability (owned: 0)` measurement that `service.js` records; the comment
blames "separate processes", which is not what is happening.

**但它们不共享 Rhino scope，因为每次 op 调用都会重建它。** 预览自己的日志显示，handler 就在建 display 505
之前又被加载了一次 —— `KeepAliveService: load: handle=2`。`owned` 是模块级字面量，所以每次加载都会重新初始化。
这才是 `service.js` 记下的 `display N is not owned by this capability (owned: 0)` 那条实测的真正原因；注释把
责任归给「不同进程」，而实际发生的事并不是那样。

**`SingletonRegistry` is the process-wide island.** `ProotRuntime` already parks a `Process` and its streams
there, with a comment stating the rule that matters here: only **Java-side state** may be registered, because
JS callbacks belong to the scope that created them and are dead once it closes.

**`SingletonRegistry` 是进程级的孤岛。** `ProotRuntime` 早就把一个 `Process` 和它的流放在那里，并留了注释
说明这里唯一要紧的规矩：只有 **Java 侧状态**可以被注册，因为 JS 回调属于创建它的那个 scope，scope 一关就失效了。

**`owned` contains no JS callbacks.** Each entry is `{reader, vd, width, height, logicalId, flags}` —
`ImageReader` and `VirtualDisplay` (Java), plus numbers. It satisfies that rule.

**`owned` 里没有任何 JS 回调。** 每个条目是 `{reader, vd, width, height, logicalId, flags}` —— `ImageReader`
与 `VirtualDisplay`（Java 对象）加上若干数字。它满足那条规矩。

**The ROM allows one overlay per app.** Recorded in `service.js`: two `TYPE_APPLICATION_OVERLAY` windows both
come back `mForceHideNonSystemOverlayWindow=true`, `mPolicyVisibility=false`, `NOT_VISIBLE`.

**这套 ROM 每个 app 只允许一个浮窗。** 记录在 `service.js` 里：两个 `TYPE_APPLICATION_OVERLAY` 窗口都返回
`mForceHideNonSystemOverlayWindow=true`、`mPolicyVisibility=false`、`NOT_VISIBLE`。

**`createVirtualDisplay` honours the width and height it is given.** No orientation inference happens inside
it, so asking for a wide buffer yields a wide display.

**`createVirtualDisplay` 尊重传给它的宽高。** 它内部不做任何方向推断，所以你要一块宽的 buffer，就得到一块宽的屏。

**`preview <id>` currently discards the id.** The CLI sends `{"op":"preview","id":"12"}`; `handler.preview`
reads only `stop`, `width`, `height`, `dpi`, `package`, `activity`. The id is used solely by the panel
(`index.js`) to resolve a package name, so on the CLI path it has no effect at all.

**`preview <id>` 目前把 id 丢掉。** CLI 发的是 `{"op":"preview","id":"12"}`；`handler.preview` 只读 `stop`、
`width`、`height`、`dpi`、`package`、`activity`。id 只被面板（`index.js`）用来解析包名，所以在 CLI 这条路径上
它完全没有作用。

## Goals / Non-Goals

**Goals**

- Size the overlay from a fraction of the physical screen, with optional absolute caps.
- Let the created display be born in the requested orientation.
- Make `preview <id>` mean what it says.
- Make display ownership process-wide, so any part of the app can see any display.
- Allow choosing among displays from inside one overlay window.

**目标**

- 按物理屏的比例决定浮窗尺寸，并可叠加绝对上限。
- 让新建的屏一出生就处在请求的方向上。
- 让 `preview <id>` 名副其实。
- 把屏的归属做成进程级，使 app 的任何部分都能看到任何一块屏。
- 允许在同一个浮窗窗口里在多个屏之间做选择。

**Non-Goals**

- Showing several displays simultaneously in separate windows — the ROM forbids it.
- A grid of displays in one window. The user explicitly ruled this out; the chooser covers the need.
- Changing `ROTATES_WITH_CONTENT`. That flag lets content re-orient the display, which is a separate question
  and a separate risk; it is left as it is.
- Touching `screenops`, `clipboard` or the other capabilities.

**非目标**

- 在多个独立窗口里同时显示多块屏 —— 这套 ROM 禁止。
- 在一个窗口里摆出屏的网格。用户已明确否决；选择器已经覆盖了这个需求。
- 改动 `ROTATES_WITH_CONTENT`。该 flag 让内容自己改屏的方向，那是另一个问题、另一份风险；保持原样。
- 动 `screenops`、`clipboard` 或其他能力。

## Decisions

### D1 — `owned` moves into `SingletonRegistry`, keyed once

`owned` and `byLogical` become accessors over a registry-stored object rather than module literals:

`owned` 与 `byLogical` 不再做模块字面量，改成对「存在注册表里的对象」的访问器：

```
function ownedMap()   { return registryState("owned",   function () { return {}; }); }
function logicalMap() { return registryState("byLogical", function () { return {}; }); }
```

The stored object is created once per **process** and found again by every later load, which is exactly what
`ProotRuntime` does for its session state.

这个被存下来的对象每个**进程**只创建一次，之后每次加载都能重新找到它 —— 这正是 `ProotRuntime` 对它的 session
状态所做的事。

*Alternative considered:* teaching the service to re-create the display it wants to show (B2 in the
exploration). Rejected because it restarts the app living on that display, so "switch to display 2" would
restart whatever runs there — a visible regression for the operation being added.

*考虑过的替代方案：* 教 Service 去重建它想显示的那块屏（探索中的 B2）。否决，因为那会重启活在该屏上的 app，
于是「切到屏 2」会把在那边跑着的东西重启 —— 对正在新增的这个操作来说，这是可见的退化。

*Alternative considered:* a socket between the two components. Rejected as unnecessary after the measurement
above: they share a process, so IPC would be a slower way to reach the same memory.

*考虑过的替代方案：* 在两个组件之间开一个 socket。上面那条实测之后判定为不必要 —— 它们同进程，IPC 只是用更慢的
方式到达同一块内存。

### D2 — Release is by creator, not by teardown

Today `onDestroy` releases everything in `owned` and clears it. Once `owned` is process-wide that would let one
context destroy displays another still needs.

现在 `onDestroy` 会释放 `owned` 里的全部并清空它。一旦 `owned` 变成进程级，这就会让某个 context 把另一个
context 还需要用的屏销毁掉。

The rule becomes: **whoever creates releases.** The panel releases a display when the user destroys it; the
preview service releases one it created when the preview stops. `onDestroy` no longer sweeps `owned`; it
releases only what that context itself still owns, tracked in a per-scope list of ids it created.

规则改为：**谁创建，谁释放。** 用户销毁时，面板释放它建的那块屏；预览停止时，预览服务释放它建的那块屏。
`onDestroy` 不再扫 `owned`；它只释放这个 context 自己仍然持有的那些，依据是一个 per-scope 的、记录它建过的 id
的列表。

This is also what makes the "display survives its creator's context" requirement testable: the panel closing
must not remove a display the user asked to keep.

这也正是让「屏能活过创建者的 context」这条需求变得可测的原因：面板关闭不得移除用户要求保留的那块屏。

### D3 — Size: fraction first, absolute cap second

`attachOverlay` currently computes `maxW = dm.widthPixels * 0.55` with no parameter. The replacement:

`attachOverlay` 目前按 `maxW = dm.widthPixels * 0.55` 计算，且没有参数。替换为：

```
maxW = scale * dm.widthPixels       // scale defaults to 0.55
maxH = scale * dm.heightPixels
if (maxWidth  is given) maxW = min(maxW, maxWidth)
if (maxHeight is given) maxH = min(maxH, maxHeight)
size = previewSize(cfgW, cfgH, maxW, maxH - barH)   // unchanged: aspect-preserving fit
```

`previewSize` is not touched. It already does the right thing — preserve aspect ratio inside a box — and the
only change is where the box comes from.

`previewSize` 不动。它本来做的就是对的事 —— 在一个框内保持长宽比 —— 唯一的改动是这个框从哪来。

Fraction-of-**physical**-display is kept rather than fraction-of-previewed-display because the window floats
over the user's screen; 60% of a 4K virtual display would cover the entire phone.

这里保留「占**物理**屏的比例」而不是「占被预览屏的比例」，因为窗口浮在用户的屏幕上；一块 4K 虚拟屏的 60% 会把
整台手机都盖住。

### D4 — Orientation swaps before create; it does not rotate after

```
if (orientation === "landscape" && height > width)  swap(w, h)
if (orientation === "portrait"  && width  > height) swap(w, h)
```

*Alternative considered:* create, then `wm user-rotation lock 1`. Rejected for two reasons recorded in the
codebase: a rotation lock **outlives the display that set it** and applies to the next one (it once broke an
unrelated test's bounds assertion), and running `wm` from inside `create` throws an opaque
`ClassCastException`. Creation-time sizing has neither problem.

*考虑过的替代方案：* 先建，再 `wm user-rotation lock 1`。否决，理由两条都记在代码库里：旋转锁**比设置它的那块屏
活得久**，会作用到下一块屏（它曾经弄坏过一个无关测试的 bounds 断言）；而在 `create` 内部跑 `wm` 会抛一个看不出
所以然的 `ClassCastException`。建屏时定尺寸这两个问题都没有。

`rotate` stays available for changing a live display; that is a different operation with different semantics,
and the two do not need to agree on mechanism.

`rotate` 仍然保留，用于改变一块活着的屏；那是另一个操作、语义不同，两者不需要在机制上取得一致。

### D5 — The chooser lists what the app owns, from the shared map

The title bar label becomes a button. Pressing it lists `list`'s output — which after D1 is every display the
app owns, not just this scope's — and picking one sets `mDisplayId` and takes a frame immediately.

标题栏的那个 label 变成一个按钮。按下它列出 `list` 的输出 —— D1 之后，那是 app 拥有的每一块屏，而不只是本
scope 的 —— 选中一个就设置 `mDisplayId` 并立刻取一帧。

Switching does not destroy the window, and does not create anything: the frame source is
`frame(id)`, which after D1 can reach any owned display. Where the `ImageReader` is dry, `frame` already falls
back to `screencap`, so a display created by a different context still renders — at ~500 ms per frame instead
of near-zero, a cost the existing 1200 ms tick absorbs.

切换既不销毁窗口，也不创建任何东西：取帧源是 `frame(id)`，D1 之后它能到达任何一块被拥有的屏。在 `ImageReader`
取不到帧的地方，`frame` 本来就回退到 `screencap`，所以由另一个 context 建的屏照样能渲染 —— 只是每帧约 500 ms
而不是接近 0，这个代价被现有的 1200 ms tick 吸收掉。

*Alternative considered:* a separate window per display. Forbidden by the ROM (one overlay per app), and
verified rather than assumed.

*考虑过的替代方案：* 每块屏一个独立窗口。ROM 禁止这样做（每个 app 一个浮窗），而且这是实测结论而非假设。

### D6 — `preview` honours `id`, and creates only when none is given

`handler.preview` reads `opts.id`; if present it is resolved against `owned` and passed to the service as
`preview_display`. The service then shows it directly. When the id is absent — or names a display that no
longer exists — the previous behaviour applies: create one, show it.

`handler.preview` 读 `opts.id`；有的话就对着 `owned` 解析出来，作为 `preview_display` 传给 Service。Service
随后直接显示它。id 缺失时 —— 或指向一块已经不存在的屏时 —— 沿用旧行为：新建一块，显示它。

For a missing id the request **fails with a message naming it** rather than silently creating a substitute: a
window that quietly shows something else is worse than one that says it cannot find what was asked for.

id 找不到时，请求**失败并报出该 id**，而不是悄悄造一个替代品：一个默默显示别的东西的窗口，比一个明说「找不到
你要的那个」的窗口更糟。


### D7 — Resize is a handle, and the handle is a child of the window

The overlay grows a small drag handle at its bottom-right corner. It is a plain `View` added to the existing
`rootView`, with its own `OnTouchListener`.

浮窗在右下角长出一个小的拖拽把手。它是一个普通的 `View`，加到现有的 `rootView` 上，带自己的 `OnTouchListener`。

*Alternative considered:* making the picture itself resizable when dragged near an edge. Rejected because the
picture already has a meaning for touch in both modes — drag the window, or inject into the display — and a
third meaning distinguished by proximity to an edge is exactly the ambiguity that makes an overlay feel
broken.

*考虑过的替代方案：* 让画面本身在靠近边缘拖动时可缩放。否决，因为画面在两种模式下都已经有触摸语义 —— 拖窗口，
或注入到屏里 —— 而第三个语义只靠「离边缘近」来区分，恰恰是那种让浮窗用起来像坏了的多义性。

The handle receives touches before `rootView` does, because Android dispatches from child to parent, so the
existing whole-window drag listener does not need to change. This is the same lesson as the chooser: a parent
`OnTouchListener` that returns true swallows the gesture, so a new control must be a child rather than a
region of an existing one.

把手比 `rootView` 先拿到触摸，因为 Android 从子到父派发，所以现有的整窗拖拽 listener 不需要改。这与选择器是同
一条教训：返回 true 的父级 `OnTouchListener` 会吞掉手势，所以新控件必须是子控件，而不能是现有控件上划出来的一块
区域。

One degree of freedom is deliberate. The handle's horizontal delta sets a scale, and height follows from the
display's own ratio, so the picture cannot be distorted — which is what the requirement asks for and also
removes the question of what a non-proportional preview should look like.

只给一个自由度是刻意的。把手的水平位移决定缩放，高度由屏自身的比例导出，所以画面不会被拉变形 —— 这既是需求要的
效果，也顺带消掉了「非等比预览该长什么样」这个问题。

### D8 — Geometry lives in one place

Three values have to move together whenever the window or the display changes shape:

每当窗口或屏改变形状，有三个值必须一起动：

```
mViewW / mViewH   the picture's on-screen size   (touch mapping, resize)
mDispW / mDispH   the display's size            (touch mapping, rotate, switch)
params.width/height and the picture's LayoutParams (resize, switch)
```

三行的含义依次是：画面在屏幕上的尺寸（触摸映射、缩放）、屏的尺寸（触摸映射、旋转、切换）、以及
`params.width/height` 与画面的 `LayoutParams`（缩放、切换）。

Resize changes the first and third; rotate and switch change the second and third. Writing those in three
places is how the `rotate` size bug happened in the first place, so both new features go through one
`applyGeometry()` that sets all of them from `(dispW, dispH, scaleOrSize)` and re-lays out the window.

缩放改第一个和第三个；旋转与切换改第二个和第三个。当初的 `rotate` 尺寸 bug 之所以发生，就是把这几处写在了三个
地方，所以两个新特性都走同一个 `applyGeometry()`，由它从 `(dispW, dispH, scaleOrSize)` 设置全部三个值并重新
布局窗口。

### D9 — The orientation control reuses `wm user-rotation`, not create-time swapping

Measured during the spike: rotating a display with a running app left its **pid unchanged** (`29981` before and
after, both directions), the platform reported `cur=1280x720`, and `screencap` returned a 1280x720 frame. The
system pushed a configuration change to the activity record rather than relaunching it.

spike 期间实测：在 app 运行中旋转一块屏，它的 **pid 不变**（前后都是 `29981`，两个方向都试过），平台报
`cur=1280x720`，`screencap` 返回一帧 1280x720。系统是把 configuration change 推给 activity record，而不是
重启它。

So the control calls the existing `rotate` op — the same one the CLI has — and does **not** destroy and
recreate the display. That is precisely the difference from `--orientation`, which sizes a *new* display at
creation time and is still the right tool for a preview that has not started yet.

所以这个控件调用现有的 `rotate` op —— 与 CLI 用的是同一个 —— 并**不**销毁重建那块屏。这正是它与 `--orientation`
的区别：后者在创建时给一块*新*屏定尺寸，对于还没开始的预览来说，它仍然是正确的工具。

The spike also found that `rotate` did not record the new size, which is why `list` could disagree with
`dumpsys`. That is fixed separately (it was a bug, not a feature); this control depends on the fix, because the
overlay re-derives its aspect ratio from the reported size.

spike 还发现 `rotate` 没有记录新尺寸，这就是 `list` 会和 `dumpsys` 不一致的原因。那条是单独修的（它是 bug，不是
特性）；这个控件依赖那次修复，因为浮窗会从报告出来的尺寸重新推导自己的长宽比。

## Risks / Trade-offs

**`ImageReader` across contexts.** It is Java-side, so it may be registered; but it is also a buffer tied to
the display that feeds it. If reading it from a different context misbehaves, `frame`'s existing `screencap`
fallback covers the display — slower, not broken. Worth measuring before assuming the reader path works.

**跨 context 的 `ImageReader`。** 它在 Java 侧，所以可以注册；但它同时也是一块绑在给它喂帧的那块屏上的 buffer。
如果从另一个 context 读它出问题，`frame` 现有的 `screencap` 兜底能覆盖这块屏 —— 慢一些，但不是坏的。在假定
reader 这条路径可用之前，值得先测一遍。

**Lifecycle is the real cost.** D2 changes who cleans up. A display created and then forgotten by its creator
leaks until the process dies. The mitigation is that only two callers create displays (the panel and the
preview service) and both have an explicit "user asked for it to go" moment — but this is the part of the
change most likely to need iteration.

**真正的代价在生命周期。** D2 改变了由谁清理。一块被创建、随后被创建者忘掉的屏会泄漏，直到进程死掉。缓解之处在于
只有两个调用方建屏（面板与预览服务），而两者都有一个明确的「用户要它走」的时刻 —— 但这部分是整次改动中最可能
需要反复迭代的。

**`--scale` is a fraction of the physical display, which differs per device.** A user who likes 40% on a small
phone gets a much larger window in absolute terms on a tablet. That is inherent to the parameter and is why
`--max-width`/`--max-height` exist alongside it.

**`--scale` 是物理屏的比例，而物理屏每台设备都不一样。** 在小屏手机上喜欢 40% 的用户，到平板上拿到的绝对尺寸会
大得多。这是这个参数的固有性质，也正因如此才有 `--max-width`/`--max-height` 与之并存。

**The chooser makes the overlay taller.** Adding a control to the title bar costs vertical space, which the
size cap must account for. `previewSize` is already given `maxH - barH`, so the arithmetic exists; the bar's
height will grow slightly.

**选择器会让浮窗变高。** 往标题栏加一个控件要吃掉垂直空间，尺寸上限必须把这块算进去。`previewSize` 本来收的就是
`maxH - barH`，算式已经存在；标题栏的高度会略微增加。

**One behaviour change that callers may notice.** `preview <id>` previously created a 720×1280 look-alike; it
will now show the named display. Anything that relied on the old behaviour — likely only the panel, which is
being updated in the same change — sees a different display.

**一处调用方可能会注意到的行为变化。** `preview <id>` 以前会造一块 720×1280 的仿制品；现在它会显示被点名的那块
屏。任何依赖旧行为的代码 —— 很可能只有面板，而它正在同一次改动里被更新 —— 看到的会是另一块屏。

