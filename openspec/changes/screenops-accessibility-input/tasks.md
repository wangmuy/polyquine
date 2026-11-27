# Tasks

Order: the service first (nothing can be tested without it), then the CLI backend, then the boundary cases that
are easy to get wrong. Every verification is made **with `rish` unavailable**, because that is the case this
change exists for.

顺序：先做服务（没有它什么都测不了），再做 CLI 后端，最后处理容易搞错的边界。每项验证都在「`rish` 不可用」时
做，因为那正是这个 change 的存在理由。

## 1. The service

- [ ] 1.1 `PolyquineAccessibilityService` (Kotlin), registered with `canTakeScreenshot`, `canPerformGestures`,
      `canRetrieveWindowContent`. Without those flags the corresponding API throws, so they are the first thing to
      get right rather than a detail. — 声明三个 capability flag，缺一则对应 API 抛异常。
- [ ] 1.2 `capture` — `takeScreenshot(displayId, executor, callback)` (API 30+), wrap the `HardwareBuffer` into a
      `Bitmap`, copy to `ARGB_8888` so the buffer can be released. Report `ERROR_TAKE_SCREENSHOT_SECURE_WINDOW`
      as `secure: true`. — 截图；受保护窗口报 secure 而不是黑图。
- [ ] 1.3 `gesture` — `GestureDescription.Builder().setDisplayId(id)`, one stroke; tap, long-press and swipe differ
      only in the path and duration. **`setDisplayId` is not optional**: without it the gesture goes to the default
      display, which is the trap `virtdisp` documents for `MotionEvent.setDisplayId`. — 手势必须带 setDisplayId。
- [ ] 1.4 `globalAction` — back / home / recents / notifications via `performGlobalAction`. Anything else is
      refused, because `dispatchGesture` cannot send a `KeyEvent`. — 只做全局动作，其余拒绝。
- [ ] 1.5 `tree` — `getRootInActiveWindow`, walk it; report text, bounds, class, and whether it is editable. — 读树。
- [ ] 1.6 `setText` — `ACTION_SET_TEXT` on the focused editable node. Refuse when no field is focused rather than
      typing nowhere. — 文本输入，无焦点则拒绝。
- [ ] 1.7 Register all of the above on the router as `app: "accessibility"`, and report service state
      (`enabled`, `canCapture`) so the CLI can decide before it asks. — 注册到 router，并暴露状态。

## 2. The CLI backend

- [ ] 2.1 `screenops` asks the service first for `tap` / `swipe` / `capture` / `tree`. — 四个操作先问服务。
- [ ] 2.2 `key`: global actions go to the service, arbitrary key codes to `rish`. The order is inverted per code
      on purpose — a `dispatchGesture` attempt cannot express a key, so trying it first is a wasted round trip.
      — 全局动作走服务，任意 key code 走 rish。
- [ ] 2.3 When neither backend can answer, **one** message names both prerequisites (service enabled, `rish`
      authorized). A message naming one sends the user to change the wrong setting. — 两者都不可用时同时指出。
- [ ] 2.4 Every successful reply names the backend that answered. — 成功的回复也说明哪个后端作答。

## 3. Boundary cases

- [ ] 3.1 Capture on a protected window: `secure: true`, no file written. — 受保护窗口不写文件。
- [ ] 3.2 Capture on API < 30: unavailable, with the API level named as the reason. — API<30 时说明原因。
- [ ] 3.3 An empty tree is an error, not an empty success — the same distinction `uiautomator produced no
      hierarchy` makes today. — 空树是错误。
- [ ] 3.4 A gesture on a display id the service cannot reach is refused, not delivered to the default display.
      — 不可达的 display 拒绝，不回落默认屏。

## 4. Verification and docs

- [ ] 4.1 On the unprivileged OPPO: enable the service, then `capture` produces a decodable PNG, `tap` changes the
      screen, `tree` returns nodes, `back` goes back — all with `rish` unavailable. — 真机四项验证。
- [ ] 4.2 Disable the service: the message names both prerequisites. — 关闭服务后的消息。
- [ ] 4.3 With `rish` authorized: previous behaviour unchanged. — Shizuku 路径不回归。
- [ ] 4.4 A test pinning the backend choice and the two-prerequisite message. — 回归测试。
- [ ] 4.5 `docs/SCREEN_CONTROL.md` and `docs/CLI_FOR_AGENTS.md`: the two backends, how to tell which answered, and
      the one-time toggle. — 文档。
