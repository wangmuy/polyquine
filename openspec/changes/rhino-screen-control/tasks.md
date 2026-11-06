# Tasks

## 1. Screen ops through the existing privileged path / 能力 1：走既有特权路径

- [x] 1.1 Create `rhinoapp-src/screenops/` with `polyapp.json` (`provides: ["ScreenOps"]`, `render:
      "rhino"`, `dependencies: ["shizuku"]`), `index.js` (a minimal probe page), and
      `lib/ScreenOps.js`. Verify: the app appears in the home list and its page loads without an
      undefined-global error. / 建 `rhinoapp-src/screenops/`（`provides: ["ScreenOps"]`、
      `render: "rhino"`、`dependencies: ["shizuku"]`）、`index.js`、`lib/ScreenOps.js`。验证：首页列出
      该 app，页面加载无未定义全局错误。

- [x] 1.2 Implement `displays()` in `ScreenOps.js`: return the physical display id by parsing
      `screencap -h`'s default or `dumpsys SurfaceFlinger --display-id`, in decimal. Verify: an
      instrumented test asserts the returned id is decimal and, when passed to `capture`, produces a
      non-empty file. / 实现 `displays()`：十进制返回物理屏 id。验证：仪器测试断言 id 为十进制，且传给
      `capture` 能产出非空文件。

- [x] 1.3 Implement `capture(displayId, outPath)` via `rish -c 'screencap -d <id> -p <path>'`, and
      `tap`/`swipe`/`text`/`key` via `input -d <id> ...`. Verify: on the physical display, a tap on a
      known button changes the focused window; a capture's PNG header is valid. /
      用 `screencap -d` / `input -d` 实现四个操作。验证：物理屏上点按已知按钮会改变前台窗口；截图的
      PNG 头合法。

- [x] 1.4 Implement `tree(displayId)` for the physical display via `uiautomator dump`, copying the XML
      out of `/sdcard` and returning its text. Verify: the XML parses and contains the focused
      window's package name. / 用 `uiautomator dump` 实现物理屏 `tree`。验证：XML 可解析且含前台窗口
      包名。

- [x] 1.5 Return a structured result from every operation: `{ok, path, display, value | error}` where
      `path` is `privileged` or `accessibility`. Verify: a test asserts `path` is `privileged` on this
      device, and that an unknown display id yields `ok:false` with the id in the message and no action
      performed. / 每个操作返回 `{ok, path, display, value|error}`。验证：本机 `path` 为
      `privileged`；未知 id 返回 `ok:false` 且消息含该 id，未执行任何动作。

## 2. Accessibility fallback / 能力 1：无障碍兜底

- [x] 2.1 Add an `AccessibilityService` to the APK with a config declaring `canRetrieveWindowContent`,
      `canPerformGestures`, `canTakeScreenshot`; register it in the manifest with
      `BIND_ACCESSIBILITY_SERVICE`. Verify: after the user enables it, a test reads its
      `serviceInfo` and asserts all three capabilities are reported true. /
      给 APK 加 `AccessibilityService` 与声明三项能力的配置，并在 manifest 注册。验证：用户开启后，
      测试读到 `serviceInfo` 三项均为 true。

- [x] 2.2 Route each operation to the fallback when the privileged path is unreachable, and set `path:
      "accessibility"`. Verify: a test that stub the privileged probe to fail asserts the fallback
      performs the operation on the physical display and reports the fallback path. /
      特权路径不可达时路由到兜底，并把 `path` 置为 `accessibility`。验证：把特权探测打桩为失败，断言
      兜底在物理屏上完成操作并报告兜底路径。

- [x] 2.3 Refuse non-physical displays on the fallback path with a message naming the requirement.
      Verify: a test requests a virtual display id with the privileged path disabled and asserts
      `ok:false`, a message mentioning the privileged path, and that no action reached the physical
      display. / 兜底路径上拒绝非物理屏，并说明所需条件。验证：禁用特权路径后请求虚拟屏 id，断言
      `ok:false`、消息提到特权路径、且无动作落到物理屏。

## 3. Screen ops: delegation to virtdisp / 能力 1：委托给 virtdisp

- [x] 3.1 Implement a side-effect-free probe `virtdispReachable()` that checks whether the privileged
      process answers, without starting it. Verify: a test asserts the probe returns false and that no
      process was spawned (compare process list before and after). /
      实现无副作用探测 `virtdispReachable()`。验证：断言返回 false 且未启动进程（前后对比进程列表）。

- [x] 3.2 When the requested display is not physical and the probe succeeds, delegate `tree` to
      `virtdisp` and report `path: "delegated"`. Verify: a test with a real virtual display asserts the
      returned XML matches that display's content, not the physical screen's. /
      请求非物理屏且探测成功时，把 `tree` 委托给 `virtdisp`，报告 `path: "delegated"`。验证：用真实
      虚拟屏断言返回的 XML 是该屏内容，不是物理屏的。

## 4. The privileged launcher (APK side) / 能力 2：特权启动器（APK 侧）

- [x] 4.1 Enable `buildFeatures { aidl = true }` and add `IKeepAlive.aidl` (`load`/`unload`/`invoke`/
      `describe`/`subscribe`/`unsubscribe`) plus `IKeepAliveCallback.aidl` (`onEvent`), containing no
      screen-specific method. Verify: the generated stubs compile and a test asserts the interface has
      exactly those six methods by reflection on `IKeepAlive.Stub`. /
      开启 `buildFeatures { aidl = true }`，加两个 `.aidl`，不含任何屏相关方法。验证：生成的 Stub 可
      编译，且反射断言接口恰好有这六个方法。

- [x] 4.2 Add `KeepAliveService` (Java) extending `IKeepAlive.Stub`: `load` evaluates the JS file in a
      fresh Rhino scope, injects a `host` object, calls the entry function and keeps the scope; `invoke`
      dispatches to the handler registered by that file; `unload` drops it. Verify: an instrumented
      test loads a fixture JS that registers one operation, invokes it, and asserts the returned JSON.
      / 加 `KeepAliveService`：`load` 在新 Rhino scope 中求值 JS、注入 `host`、调入口函数并保留 scope；
      `invoke` 分发给该文件注册的 handler；`unload` 丢弃。验证：仪器测试加载一个注册了单个操作的夹具
      JS，调用并断言返回的 JSON。

- [x] 4.3 Expose the host primitives from D6's list: `display.create/destroy/launch`, `a11y.tree`,
      `a11y.gesture`, `input.tap/swipe/text/key`, `capture`, `log`, `exit`. Each primitive's failure
      must reach the JS file as an error object rather than a silent default. Verify: a test asserts a
      deliberately invalid `display.create` argument surfaces as a catchable error in JS. /
      暴露 host 原语，且失败必须以错误对象到达 JS 而非静默默认值。验证：非法的 `display.create`
      参数在 JS 侧成为可捕获错误。

- [x] 4.4 Deliver events (`display.created`, `display.destroyed`, `handler.error`, `service.dying`) to
      subscribers without blocking the triggering operation. Verify: a test subscribes, destroys a
      display from another thread, and asserts both that the event arrived and that the destroy call
      returned before the subscriber finished. /
      非阻塞地投递四类事件。验证：订阅后另一线程销毁 display，断言事件到达、且销毁调用在订阅者完成前
      已返回。

## 5. The virtdisp app / 能力 2：virtdisp app

- [x] 5.1 Create `rhinoapp-src/virtdisp/` with `polyapp.json` (`provides: ["Virtdisp"]`), `index.js`,
      `lib/Virtdisp.js`, and `assets/handler.js`. Verify: the app loads and `Virtdisp` reports
      unavailable (not crash) when the privileged process is absent. /
      建 `rhinoapp-src/virtdisp/`。验证：特权进程缺席时 `Virtdisp` 报不可用而非崩溃。

- [x] 5.2 Write `assets/handler.js` implementing `create`/`destroy`/`list`/`launch` on top of the host
      primitives. Verify: a test calls `create` and asserts a display id comes back, then `list`
      contains it, then `destroy` makes it disappear. / 写 `handler.js` 实现四个操作。验证：`create`
      返回 id，`list` 含它，`destroy` 后消失。

- [x] 5.3 Display creation must not leak on owner exit: on process death with displays outstanding,
      release them. Verify: a test creates a display, kills the privileged process, restarts it, and
      asserts a fresh `create` succeeds (no leaked-display failure). / 宿主退出不得泄漏屏。验证：
      创建后杀进程、重启，断言新建成功。

- [x] 5.4 When `handler.js` fails to evaluate or lacks its entry function, report unavailable with the
      reason. Verify: a test points the launcher at a syntactically broken file and asserts the
      reported reason mentions evaluation, and that `invoke` then fails rather than returning empty
      results. / `handler.js` 求值失败或缺入口函数时报不可用并带原因。验证：指向语法错误的文件，断言
      原因提到求值失败，且随后 `invoke` 报错而非返回空结果。

## 6. CLI in the proot sandbox / 沙箱内 CLI

- [x] 6.1 Add `screenops` and `virtdisp` executables to their apps' `assets/`, and wire them to the
      libraries. Each prints machine-readable JSON on stdout and a non-zero exit on failure. Verify:
      from inside the TUI, `virtdisp list` and `screenops displays` both run and print JSON. /
      在两个 app 的 `assets/` 上加可执行脚本。失败时非零退出。验证：TUI 内两条命令都能跑并输出 JSON。

- [x] 6.2 Implement the two transports in the CLI: abstract namespace first, filesystem socket under
      `proot_home/bridge/` second. Report which was used. Verify: a test forces the abstract transport
      to fail and asserts the fallback serves the same command successfully. /
      CLI 实现两条通路并报告用了哪条。验证：强制 abstract 失败，断言回退成功服务同一命令。

- [x] 6.3 Distinguish "not running" from "running but unreachable" in the CLI's error output. Verify: a
      test stops the privileged process and asserts the message says not running; a test with the
      process alive but the socket removed asserts unreachable. / CLI 错误输出区分「未运行」与
      「在跑但不可达」。验证：两个对应测试。

## 7. Integration / 集成验证

- [x] 7.1 End to end from the sandbox: `virtdisp create` → `virtdisp launch` a real app onto it →
      `screenops tree` (delegated) → `screenops tap` → `screenops capture` → `virtdisp destroy`. Verify:
      the captured PNG shows the launched app, and the tree names its package, on device. /
      沙箱内端到端跑一遍。验证：截图显示被启动的 app，树里是其包名。

- [x] 7.2 Confirm the user's own screen is untouched: run the whole flow while the physical display
      shows a different app, and assert the physical display's focused package does not change. /
      确认用户主屏不受影响。验证：整个流程中物理屏前台包名不变。

- [x] 7.3 Document the capability in `docs/SCREEN_CONTROL.md` (AIDL contract, host primitives, both
      CLIs, the two transports, and the privileged-JS risk) and free space in `AGENTS.md` for a
      one-paragraph pointer. Verify: `AGENTS.md` is ≤65536 bytes and the new doc's commands run as
      written. / 在 `docs/SCREEN_CONTROL.md` 记录（AIDL 契约、host 原语、两个 CLI、两条通路、特权 JS
      风险），并为 `AGENTS.md` 腾出空间加一句指引。验证：`AGENTS.md` ≤65536 字节，文档里的命令照抄
      可跑。

## 8. `virtdisp tree`: UiAutomation (design.md D7)

- [x] 8.1 Probe whether the two `@hide` symbols exist before writing anything that needs them:
      `android.app.UiAutomationConnection` (public class) and
      `com.android.uiautomator.core.UiAutomationShellWrapper` with a `connect` method. Verify: a test
      reflects both on the target device and reports which was missing, so a renamed symbol is a
      named failure rather than a later empty tree.
      / 在写依赖它们的东西前先探测两个 `@hide` 符号是否存在。验证：测试在目标机反射两者并报告缺哪个。

- [x] 8.2 Obtain a `UiAutomation` in the privileged process: `new UiAutomationConnection()` plus
      `UiAutomationShellWrapper.connect()`, cached for the process's life. Verify: the handler reports
      `uid=0` and a test asserts a connection was obtained (not null) in the privileged process.
      / 在特权进程中获取 `UiAutomation`，进程内缓存。验证：handler 报 `uid=0`，测试断言拿到非 null 连接。

- [x] 8.3 Read a specific display's tree: `getWindowsOnAllDisplays()`, select by
      `window.getDisplayId()`, `window.getRoot()`. A display with no window must report
      "no active window on display N" — **not** an empty hierarchy, because a caller cannot tell
      "blank screen" from "this build cannot read it". Verify: a test creates a virtual display with
      nothing on it and asserts that exact wording.
      / 读取指定 display 的树。空屏必须报「no active window on display N」，**不是**空树。验证：测试
      建空虚拟屏并断言该措辞。

- [x] 8.4 Serialize to `uiautomator`'s shape: `<hierarchy rotation="N">` with `<node>` carrying
      `class` / `text` / `content-desc` / `clickable` / `scrollable` / `enabled` / `bounds`, depth-capped
      at 80. Verify: a test parses the output with the same code path used for `uiautomator dump`
      output — if the two shapes differ, that test fails.
      / 序列化成 `uiautomator` 同形，深度上限 80。验证：用解析 `uiautomator dump` 输出的同一段代码
      解析它——两者形状不同则测试失败。

- [x] 8.5 Launch a real app onto a virtual display and read **its** tree. Verify: the returned XML's
      root package matches the launched app, and differs from the physical display's focus — this is
      the assertion that catches a silent redirect.
      / 在虚拟屏上启动真实 app 并读**它**的树。验证：返回 XML 的根包名是被启动的 app，且与物理屏焦点
      不同——这条断言抓静默重定向。

- [x] 8.6 Wrong-display regression: call `tree` for a virtual display while the physical screen shows a
      different app, and assert the answer never describes the physical one. Verify: the test fails if
      the implementation falls back to `getRootInActiveWindow()` without a display id.
      / 错屏回归：物理屏显示别的 app 时读虚拟屏的树，断言答案从不描述物理屏。验证：实现若退回无参
      `getRootInActiveWindow()` 则测试失败。

- [x] 8.7 Make `screenops tree` consume the new path with no change of its own: it already delegates
      and reports `path: "delegated"`. Verify: the existing delegation test now sees `ok:true` for a
      virtual display, where it previously accepted an explicit failure.
      / 让 `screenops tree` 无改动地受益：它已经委托并报告 `path: "delegated"`。验证：既有委托测试对
      虚拟屏从「显式失败」变为 `ok:true`。

- [x] 8.8 Release the automation connection in the handler's `onDestroy`. Verify: a test unloads the
      handler and asserts the process is still alive (a leaked connection must not take it down) and
      that a later `load` can obtain a fresh one.
      / 在 `onDestroy` 释放连接。验证：卸载后进程仍存活，且后续 `load` 能再获得一个。

## Workflow follow-up

- Archive after the end-to-end flow works on device and `AGENTS.md` is within its size budget.
- Deferred and worth a separate change: a Java-default / JS-opt-in split for the privileged file
  (design.md §Risks), and an idle timeout for orphaned displays (design.md §Open Questions).
