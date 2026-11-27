# Proposal — screenops: accessibility input

## Why

`screenops` can list displays on a device with no Shizuku, and nothing else. Everything an agent actually wants —
tap, swipe, key, capture, read the hierarchy — refuses:

```
screenops displays   -> {"ok":true,"displays":[{"logical":0,"unique":"4627039422300187648"}],...}
screenops tap        -> {"ok":false,"message":"no shell privilege: rish is unavailable, so input cannot run"}
screenops capture    -> {"ok":false,"message":"no shell privilege: rish is unavailable, so screencap cannot run"}
screenops tree       -> {"ok":false,"message":"uiautomator produced no hierarchy for display 0"}
```

Those refusals are honest, and they are not a bug in this project: `input` and `screencap` are shell commands
whose whole job needs `INJECT_EVENTS` and shell identity, and `uiautomator dump` needs an accessibility
connection. Measured on an unprivileged OPPO (Android 17):

```
input tap 540 1200 -> SecurityException: Injecting input events requires the caller ... to have the INJECT_EVENTS permission
screencap -p       -> Failed to take screenshot
```

But **Android has a second route to all four**, and it is designed for exactly this: an `AccessibilityService`
can take screenshots, dispatch gestures, read the hierarchy, and set text, with no `INJECT_EVENTS` and no shell.
Three independent implementations do it this way — `nanoMuse`, `Mika`, `dsh-Go`:

| | nanoMuse | Mika | dsh-Go |
|---|---|---|---|
| capture | `AccessibilityService.takeScreenshot` (API 30+) | same, `DEFAULT_DISPLAY` | same + `ImageReader` for virtual |
| gesture | `dispatchGesture(GestureDescription)` | same, with `setDisplayId` | reflects `InputManager` instead |
| hierarchy | node tree | node tree | reflected `UiAutomation` |
| needs `INJECT_EVENTS` | no | no | yes (its virtual-display path) |

So the capability is reachable without Shizuku, at the cost of a **one-time user toggle** in Settings.

这段的第一句就是问题所在：`screenops` 在无 Shizuku 的设备上只能列屏，而这个能力对 agent 的用处几乎为零。
`input`/`screencap`/`uiautomator` 的拒绝是对的，但 Android 还有第二条路——无障碍服务，不需要
`INJECT_EVENTS`，代价是用户去设置里开一次。

## What Changes

- **A new app-side capability**: an `AccessibilityService` in this app that answers four requests — capture,
  gesture, hierarchy, set-text — over the existing bridge socket, so no new transport is introduced.
- **`screenops` gains a second backend** for those four operations, tried before `rish`, so the CLI's answers stop
  depending on Shizuku being authorized.
- **`virtdisp`'s tree path is unchanged.** It already reads virtual displays through a reflected `UiAutomation`
  from inside its privileged process; that remains the only way to read a display the app does not own, and this
  change does not touch it.
- **The refusal messages change.** "no shell privilege" becomes "no shell privilege and the accessibility service
  is not enabled", because there are now two ways to be unable and one of them is a setting the user can find.

**改动内容**

- **一个 app 侧的新能力**：本 app 里一个 `AccessibilityService`，通过现有桥接 socket 回答四类请求——截图、
  手势、层级树、输入文本——所以不引入新传输。
- **`screenops` 为这四个操作增加第二个后端**，先于 `rish` 尝试，于是 CLI 的答案不再取决于 Shizuku 是否
  被授权。
- **`virtdisp` 的读树路径不变。** 它已经在自己那个特权进程里用反射的 `UiAutomation` 读虚拟屏；那仍是读取
  本 app 不拥有的显示屏的唯一方式，本 change 不动它。
- **拒绝消息变了。** 「no shell privilege」变成「no shell privilege and the accessibility service is not
  enabled」，因为现在有两种「不可用」，而其中一种是用户找得到的设置项。

## Capabilities

### New Capabilities

- `accessibility-input`: what this app can do through an enabled `AccessibilityService` — capture, gesture,
  hierarchy, text — and the boundary: what still needs `rish`, what an accessibility service cannot do at all, and
  how the CLI decides which backend to use.

**新增能力**

- `accessibility-input`：本 app 通过一个已启用的 `AccessibilityService` 能做什么——截图、手势、层级树、
  文本——以及边界：什么仍然需要 `rish`、无障碍服务哪些事根本做不到、CLI 如何决定用哪个后端。

### Modified Capabilities

None. `openspec/specs/` holds only `cli-transport`, which this does not change.

无。`openspec/specs/` 只有 `cli-transport`，本 change 不改它。

## Impact

**Code**

**代码**

| File | Change |
|---|---|
| `app/src/main/java/.../PolyquineAccessibilityService.kt` (new) | the service: capture, gesture, hierarchy, set-text |
| `app/src/main/res/xml/accessibility_service_config.xml` (new) | `canTakeScreenshot`, `canPerformGestures`, `canRetrieveWindowContent` |
| `app/src/main/AndroidManifest.xml` | declare the service |
| `rhinoapp-src/screenops/lib/AccessibilityBackend.js` (new) | JS side: ask the service, report its state |
| `rhinoapp-src/screenops/assets/screenops` | try the service before `rish` for tap/key/capture/tree; report both states when both are unavailable |
| `docs/SCREEN_CONTROL.md`, `docs/CLI_FOR_AGENTS.md` | the two backends and how to tell which answered |

**Behaviour**

- `screenops tap / swipe / key / capture / tree` work on a device with no Shizuku, once the user has enabled the
  service.
- Nothing changes for a device that has Shizuku: `rish` remains the fallback and still answers first for the
  operations it is better at.

**行为**

- 用户启用该服务后，`screenops tap / swipe / key / capture / tree` 在无 Shizuku 的设备上可用。
- 对有 Shizuku 的设备没有任何变化：`rish` 仍是回退，并且在它更擅长的操作上仍然先作答。

**Risk**

- **The user has to enable an accessibility service by hand.** There is no programmatic way to enable one, and
  asking for it is a real trust cost: an accessibility service can read every screen. This is documented as the
  trade, not hidden — the alternative was "does not work at all without Shizuku".
- **`key` is not fully replaceable.** `dispatchGesture` cannot send a `KeyEvent`; an accessibility service can
  perform the *global* actions (back, home, recents, notifications) but not arbitrary key codes. `KEYCODE_BACK`
  via `input keyevent` and via `performGlobalAction(GLOBAL_ACTION_BACK)` are not identical for apps that
  distinguish them.
- **Capture is limited to what the service may see.** Protected windows (banking, DRM) return a black frame or a
  `ERROR_TAKE_SCREENSHOT_SECURE_WINDOW`; the CLI must report that rather than a black image.
- **Two backends means two failure modes.** The CLI has to say which one it tried and why each failed, or a user
  cannot tell "Shizuku is off" from "the accessibility service is off" from "the ROM is blocking both".

**风险**

- **用户必须手动启用无障碍服务。** 没有任何编程方式可以启用它，而请求它是一项真实的信任成本：无障碍服务
  能读每一屏。这被记录为取舍，而不是藏起来——替代方案是「在无 Shizuku 时完全不能用」。
- **`key` 不能完全替代。** `dispatchGesture` 发不出 `KeyEvent`；无障碍服务能执行**全局**动作
  （back、home、recents、notifications），但发不了任意键码。对会区分两者的 app 来说，
  `input keyevent` 发的 `KEYCODE_BACK` 与 `performGlobalAction(GLOBAL_ACTION_BACK)` 并不等同。
- **截图受限于服务能看到什么。** 受保护窗口（银行、DRM）返回黑帧或
  `ERROR_TAKE_SCREENSHOT_SECURE_WINDOW`；CLI 必须如实报告，而不是给一张黑图。
- **两个后端就是两种失败模式。** CLI 必须说明它试了哪个、各自为什么失败，否则用户分不清「Shizuku 关了」
  「无障碍服务关了」和「ROM 两个都拦」。

**Verification**

- On the unprivileged OPPO: enable the service, then `screenops capture --display 0 --out x.png` produces a real
  PNG; `tap` moves something; `tree` returns nodes; `key back` goes back.
- Disable the service and confirm the message names **both** missing prerequisites.
- With Shizuku authorized, confirm the previous behaviour is unchanged (`rish` still answers).

**验证**

- 在无特权的 OPPO 上：启用服务后，`screenops capture --display 0 --out x.png` 产出真实 PNG；`tap` 能让
  界面动；`tree` 返回节点；`key back` 能返回。
- 关掉服务，确认消息同时点名**两个**缺失前提。
- 在 Shizuku 已授权时，确认旧行为不变（`rish` 仍然作答）。
