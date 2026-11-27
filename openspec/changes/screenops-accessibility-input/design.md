# Design

## Context

Measured on an unprivileged OPPO PKC110 (Android 17, API 37), `screenops` installed in the sandbox, Shizuku
present but not authorized:

```
displays -> {"ok":true,"displays":[{"logical":0,"unique":"4627039422300187648"}],"note":"list may be incomplete without shell privilege"}
tap      -> {"ok":false,"message":"no shell privilege: rish is unavailable, so input cannot run"}
capture  -> {"ok":false,"message":"no shell privilege: rish is unavailable, so screencap cannot run"}
tree     -> {"ok":false,"message":"uiautomator produced no hierarchy for display 0"}
```

And the underlying refusal is not the CLI's:

```
input tap 540 1200 -> SecurityException: Injecting input events requires the caller ... to have the INJECT_EVENTS permission
screencap -p       -> Failed to take screenshot
```

**Three reference implementations reach the same four operations without that permission**, through an
`AccessibilityService`:

| | capture | gesture | hierarchy | text |
|---|---|---|---|---|
| nanoMuse | `takeScreenshot` (API 30+) | `dispatchGesture` | node tree | `ACTION_SET_TEXT` |
| Mika | `takeScreenshot(DEFAULT_DISPLAY)` | `dispatchGesture` + `setDisplayId` | node tree | `ACTION_SET_TEXT` |
| dsh-Go | `takeScreenshot` / `takeScreenshotOfWindow` | reflects `InputManager` (needs privilege) | reflected `UiAutomation` | `ACTION_SET_TEXT` |

`Mika`'s `GestureDescription.Builder().setDisplayId(displayId)` is the piece that matters here: without it a
gesture is delivered to the default display, which is the same trap `virtdisp` already documents for
`MotionEvent.setDisplayId`.

**This app already has the reflection scaffolding** for `UiAutomation`: `virtdisp`'s `openAutomation` reaches the
private `(int displayId, Looper, connection)` constructor and uses the platform `UiAutomationConnection` because
Rhino's `JavaAdapter` cannot produce an `InvocationHandler` on ART. That knowledge applies here and is why this
change expects `takeScreenshot` to be reachable rather than needing an experiment to find out.

## Goals / Non-Goals

**Goals**

- `tap`, `swipe`, `capture`, `tree` and the global actions work with **no Shizuku**, once the user enables one
  service.
- The CLI says which backend answered, and when neither can, names both prerequisites.
- Nothing changes for a device that has Shizuku.

**Non-Goals**

- Replacing `rish`. It stays the fallback and stays first for the things it does better (arbitrary key codes,
  `screencap -d` on virtual displays, anything that needs a real shell).
- Reading a **virtual** display's hierarchy through this service. That needs a `UiAutomation` bound to a display
  the app does not own, which is what `virtdisp` does from uid 0; `screenops tree` keeps delegating there.
- Enabling the service programmatically. There is no such API, by design.

## Decisions

### D1 — An `AccessibilityService` in this app, not a separate one

The service ships in the app the CLIs already talk to, so the bridge socket, the router and the existing
`screenops` plumbing are reused. A second app would need its own socket, its own installation step and its own
place in `polyquine-clis`, for a capability that only makes sense next to the CLI that calls it.

*Cost:* enabling accessibility for this app grants it screen-reading. That is the trust cost named in the
proposal, and it is the reason the service is opt-in and reports its own state rather than failing silently.

### D2 — Behind the existing bridge socket, not a new transport

The four operations are already a request/reply shape. They go over `polyquine-bridge` like `apkmodifier` and
`dexify`, routed by `app: "accessibility"`. A second listener would be the thing this project just spent a change
removing.

### D3 — The CLI tries the service before `rish` for the four operations it covers

Same reasoning as `cli-transport`'s socket-first rule: the service needs no privilege, `rish` needs an authorized
service the user may not have. For `key`, the order is inverted for codes the service cannot express — trying
`dispatchGesture` first and finding it cannot send a `KeyEvent` would be a wasted round trip.

### D4 — `capture` returns raw pixels, not a file

The service produces a `Bitmap`; the CLI writes the file. Keeps the app free of path arguments the caller could
get wrong, and keeps "where does the screenshot go" in one place — the caller's own filesystem view, where the
existing `--out` already works.

### D5 — A secure window is a distinct answer

`takeScreenshot` reports `ERROR_TAKE_SCREENSHOT_SECURE_WINDOW`, and the reference implementations additionally
detect "almost entirely black" as a heuristic for older versions. Both become an explicit `secure: true` in the
reply, never a black PNG: a caller that receives a black image cannot tell it from a genuinely black screen, and
an agent acting on it would be acting on nothing.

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
