# Design

## Context

Measured on an unprivileged OPPO PKC110 (Android 17, API 37), `screenops` installed in the sandbox, Shizuku
present but not authorized:

实测于无特权的 OPPO PKC110（Android 17，API 37），`screenops` 已装进沙箱，Shizuku 存在但未授权：

```
displays -> {"ok":true,"displays":[{"logical":0,"unique":"4627039422300187648"}],"note":"list may be incomplete without shell privilege"}
tap      -> {"ok":false,"message":"no shell privilege: rish is unavailable, so input cannot run"}
capture  -> {"ok":false,"message":"no shell privilege: rish is unavailable, so screencap cannot run"}
tree     -> {"ok":false,"message":"uiautomator produced no hierarchy for display 0"}
```

And the underlying refusal is not the CLI's:

而底层的拒绝并不是 CLI 造成的：

```
input tap 540 1200 -> SecurityException: Injecting input events requires the caller ... to have the INJECT_EVENTS permission
screencap -p       -> Failed to take screenshot
```

**Three reference implementations reach the same four operations without that permission**, through an
`AccessibilityService`:

**三个参考实现通过一个 `AccessibilityService` 在没有该权限的情况下做到了同样四件事**：

| | capture | gesture | hierarchy | text |
|---|---|---|---|---|
| nanoMuse | `takeScreenshot` (API 30+) | `dispatchGesture` | node tree | `ACTION_SET_TEXT` |
| Mika | `takeScreenshot(DEFAULT_DISPLAY)` | `dispatchGesture` + `setDisplayId` | node tree | `ACTION_SET_TEXT` |
| dsh-Go | `takeScreenshot` / `takeScreenshotOfWindow` | reflects `InputManager` (needs privilege) | reflected `UiAutomation` | `ACTION_SET_TEXT` |

`Mika`'s `GestureDescription.Builder().setDisplayId(displayId)` is the piece that matters here: without it a
gesture is delivered to the default display, which is the same trap `virtdisp` already documents for
`MotionEvent.setDisplayId`.

`Mika` 的 `GestureDescription.Builder().setDisplayId(displayId)` 是这里关键的一环：没有它，手势会被投递到
默认显示屏，而这正是 `virtdisp` 已经为 `MotionEvent.setDisplayId` 记录过的同一个坑。

**This app already has the reflection scaffolding** for `UiAutomation`: `virtdisp`'s `openAutomation` reaches the
private `(int displayId, Looper, connection)` constructor and uses the platform `UiAutomationConnection` because
Rhino's `JavaAdapter` cannot define its generated class on ART (`can't load this type of class file` — a JVM-vs-dex
matter affecting every adapter, not specifically `InvocationHandler`). That knowledge applies here and is why this
change expects `takeScreenshot` to be reachable rather than needing an experiment to find out.

**本 app 已经有 `UiAutomation` 的反射脚手架**：`virtdisp` 的 `openAutomation` 够到私有的
`(int displayId, Looper, connection)` 构造器，并用平台的 `UiAutomationConnection`，因为 Rhino 的
`JavaAdapter` 生成的类在 ART 上无法定义（`can't load this type of class file`，是 JVM 字节码与 dex 的
差别，影响所有 adapter，并非 `InvocationHandler` 特有）。这份知识在这里同样适用，也是为什么本 change
预期 `takeScreenshot` 可达，而不需要先做一次实验去确认。

## Goals / Non-Goals

**Goals**

- `tap`, `swipe`, `capture`, `tree` and the global actions work with **no Shizuku**, once the user enables one
  service.
- The CLI says which backend answered, and when neither can, names both prerequisites.
- Nothing changes for a device that has Shizuku.

**目标**

- 用户启用一个服务之后，`tap`、`swipe`、`capture`、`tree` 与全局动作在**无 Shizuku** 下可用。
- CLI 说明是哪个后端作答，两者都不行时同时点名两个前提。
- 对有 Shizuku 的设备没有任何变化。

**Non-Goals**

- Replacing `rish`. It stays the fallback and stays first for the things it does better (arbitrary key codes,
  `screencap -d` on virtual displays, anything that needs a real shell).
- Reading a **virtual** display's hierarchy through this service. That needs a `UiAutomation` bound to a display
  the app does not own, which is what `virtdisp` does from uid 0; `screenops tree` keeps delegating there.
- Enabling the service programmatically. There is no such API, by design.

**非目标**

- 取代 `rish`。它仍是回退，并在它更擅长的事上仍然优先（任意键码、虚拟屏上的 `screencap -d`、任何需要真
  shell 的事）。
- 通过本服务读取**虚拟**显示屏的层级树。那需要一个绑定到本 app 并不拥有的显示屏的 `UiAutomation`，也就是
  `virtdisp` 从 uid 0 做的事；`screenops tree` 继续委托到那里。
- 用编程方式启用该服务。按设计没有这种 API。

## Decisions

### D1 — An `AccessibilityService` in this app, not a separate one

The service ships in the app the CLIs already talk to, so the bridge socket, the router and the existing
`screenops` plumbing are reused. A second app would need its own socket, its own installation step and its own
place in `polyquine-clis`, for a capability that only makes sense next to the CLI that calls it.

*Cost:* enabling accessibility for this app grants it screen-reading. That is the trust cost named in the
proposal, and it is the reason the service is opt-in and reports its own state rather than failing silently.

*代价：* 为本 app 启用无障碍，等于授予它读屏能力。这就是 proposal 里点名的信任成本，也是该服务之所以是
opt-in、并且主动上报自身状态而不是静默失败的原因。

**D1 推理：** 服务随 CLI 已经在打交道的那个 app 一起发布，因此桥接 socket、路由器以及现有 `screenops`
管线都被复用。再开一个 app 就需要它自己的 socket、自己的安装步骤和自己的 `polyquine-clis` 条目，而这是一个
只有贴着调用它的 CLI 才讲得通的能力。

### D2 — Behind the existing bridge socket, not a new transport

The four operations are already a request/reply shape. They go over `polyquine-bridge` like `apkmodifier` and
`dexify`, routed by `app: "accessibility"`. A second listener would be the thing this project just spent a change
removing.

这四个操作本来就是请求/应答形状。它们像 `apkmodifier` 和 `dexify` 一样走 `polyquine-bridge`，按
`app: "accessibility"` 路由。再开一个监听，正是本项目刚刚花一个 change 去消除的东西。

### D3 — The CLI tries the service before `rish` for the four operations it covers

Same reasoning as `cli-transport`'s socket-first rule: the service needs no privilege, `rish` needs an authorized
service the user may not have. For `key`, the order is inverted for codes the service cannot express — trying
`dispatchGesture` first and finding it cannot send a `KeyEvent` would be a wasted round trip.

理由与 `cli-transport` 的 socket 优先规则相同：服务不需要特权，`rish` 需要一个用户可能没给授权的服务。
对 `key` 来说，服务表达不了的键码顺序相反——先试 `dispatchGesture`、发现它发不出 `KeyEvent`，会是一次
浪费的往返。

### D4 — `capture` returns raw pixels, not a file

The service produces a `Bitmap`; the CLI writes the file. Keeps the app free of path arguments the caller could
get wrong, and keeps "where does the screenshot go" in one place — the caller's own filesystem view, where the
existing `--out` already works.

服务产出 `Bitmap`，CLI 写文件。这让 app 不必接收调用方可能写错的路径参数，也让「截图画到哪儿」只有一处
——调用方自己的文件系统视图，也就是现有 `--out` 已经生效的地方。

### D5 — A secure window is a distinct answer

`takeScreenshot` reports `ERROR_TAKE_SCREENSHOT_SECURE_WINDOW`, and the reference implementations additionally
detect "almost entirely black" as a heuristic for older versions. Both become an explicit `secure: true` in the
reply, never a black PNG: a caller that receives a black image cannot tell it from a genuinely black screen, and
an agent acting on it would be acting on nothing.

`takeScreenshot` 报 `ERROR_TAKE_SCREENSHOT_SECURE_WINDOW`，而参考实现在旧版本上还会用「几乎全黑」作为启发式
补判。两者都变成回复里显式的 `secure: true`，绝不是一张黑 PNG：收到黑图的调用方无法把它和真正全黑的屏幕区分
开，而据此行动的 agent 就是在对着空无行动。

## Risks / Trade-offs

**An accessibility service can read every screen, and the user has to trust that.** There is no way to ask for a
narrower grant. The mitigation is honesty in the docs and a state check in the CLI, not a technical control.

**Two backends double the failure modes.** "Shizuku is off", "the accessibility service is off", and "the ROM
blocks both" are three different fixes. The spec requires naming both prerequisites in one message, because a
user who is told only one will change the wrong setting.

**`takeScreenshot` is API 30+, and this app's `minSdk` is 26.** On 26–29 the service can still gesture and read
the hierarchy (both older APIs), but not capture. The CLI must report capture as unavailable with that reason
rather than a generic failure.

**The black-frame heuristic is a heuristic.** A genuinely black app screen and a protected one look the same.
Reporting `secure: true` for a black screen is a false positive that says "cannot see this" — which is the safe
direction, since the alternative is claiming a screenshot that shows nothing.

**黑帧启发式只是启发式。** 一个真正全黑的 app 界面和受保护的界面看起来一样。对黑屏报 `secure: true` 是一个
说「看不见这个」的误报——而这是安全的方向，因为替代方案是宣称一张什么都没拍到的截图。

**风险与取舍：无障碍服务能读每一屏，用户必须信任这一点。** 没有办法申请更窄的授权。缓解措施是文档里的
诚实，和 CLI 里的状态检查，而不是技术控制。

**两个后端让失败模式翻倍。** 「Shizuku 关了」「无障碍服务关了」「ROM 两个都拦」是三种不同的修法。spec
要求在同一条消息里同时点名两个前提，因为只被告知一个的用户会去改错的设置。

**`takeScreenshot` 是 API 30+，而本 app 的 `minSdk` 是 26。** 在 26–29 上服务仍能做手势和读层级树（两者
都是更老的 API），但截不了图。CLI 必须把截图报为不可用并给出这个原因，而不是笼统的失败。
