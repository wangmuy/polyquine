# REFERENCE.md — 参考实现索引

本文件记录本项目虚拟屏能力（`screenops` + `virtdisp`）参考过的外部实现，以及每个文件里值得知道的结论。
**它不是设计文档**——设计推理在 [openspec/changes/rhino-screen-control/design.md](openspec/changes/rhino-screen-control/design.md)，
这里只回答「哪个项目、哪个文件、讲了什么」。

新增参考实现时，按同样的格式在文末追加一节。

---

## 目录

- [1. dsh-Go](#1-dsh-go) — `G:\temp\dsh-Go`
- [2. Mika](#2-mika) — `G:\temp\Mika`
- [3. 采纳状态总表](#3-采纳状态总表)
- [4. 如何追加新参考](#4-如何追加新参考)

---

## 1. dsh-Go

仓库：`G:\temp\dsh-Go`
形态：**Shizuku UserService 特权进程 + `Proxy.newProxyInstance` 动态代理**，协议是自定义
`Proto.OP_*` 二进制 Bundle。它服务一个「让 agent 操作一台真手机」的产品，所以有大量同意门、
窗口遮罩、通知与音频控制。

root：`app/android/app/src/main/kotlin/io/github/ccch1mneyyy/dsh_app/phone/`

### 1.1 建屏与操作核心

| 文件 | 大小 | 内容摘要 |
|---|---|---|
| `background/PrivilegedDisplayCore.kt` | 42KB | **核心**。建屏、`ImageReader` surface、五类操作（`OP_CREATE`/`OP_LAUNCH`/`OP_OBSERVE`/`OP_TAP`/`OP_SCROLL`/`OP_KEY`/`OP_TEXT`）、安全门、`IUiAutomationConnection` 的动态代理、`requireForeground`、`observe` |
| `background/PrivilegedDisplayEntry.kt` | 4KB | UserService 入口，`app_process` 启动路径 |
| `background/PrivilegedProtocol.kt` | 10KB | `Proto.OP_*` 常量与字段名 |
| `background/IPrivilegedDisplay.kt` | 2KB | AIDL 接口 |
| `background/BackgroundDisplay.kt` | 12KB | 屏的生命周期封装 |
| `background/BackgroundTree.kt` | 7KB | 读树（`BackgroundTree`） |
| `background/BackgroundControl.kt` | 29KB | 控制通道（连接、重连、超时） |
| `background/PrivilegedChannel.kt` / `PrivilegedCommands.kt` | 2KB/1KB | 通道与命令封装 |

**值得知道的结论：**

- **每个操作都顺带返回观察结果**。`OP_TAP`/`OP_SCROLL` 内部是 `操作 → sleep 250ms → observe()`，
  一次往返就回答「点了之后屏上现在是什么」。这是 `observe` 该合并的直接理由。
- **`requireForeground(pkg)`**：操作前校验目标包确实在前台，否则抛 `displayTargetChanged`。
  用 `getRunningTasks` 找 `displayId` 匹配的第一个任务，读它的 `topActivity.packageName`。
- **`observe` 的内容**：`displayId`、`fgPkg`、`portrait`（按 `height >= width` 判）、`secure`
  （截图全黑即视为安全窗口）、`appLabel`、树、可选的 `imageBytes`（JPEG）。**当 `secure` 为真时
  不返回树、不返回图像**。
- **`FLAG_SECURE` 不是它设的**：`secure` 是从*截图结果*推断的（`shot.black`），不是读屏的 flag。
- **代理的 `toString`/`hashCode`/`equals`/`asBinder` 都手写**（L788-793）。动态代理不实现这些会
  在系统反射调用时炸——这和本项目的 `JavaAdapter` 必须实现 `toString` 是同一个坑，只是它用
  `Proxy` 所以手写，用 `JavaAdapter` 时会自动路由。
- **`BackgroundInputProbe`（5KB）+ `InputProbe`（2KB）**：安全门用一块**一次性的 360px 屏**验证
  输入注入真的能落地，见 1.2。
- **`SecureSettingsGrant.kt`**：通过 `WRITE_SECURE_SETTINGS` 改写系统设置（`enable_freeform_support` 一类）。

### 1.2 输入注入验证（`gate probe`）

| 文件 | 大小 | 内容摘要 |
|---|---|---|
| `background/BackgroundInputProbe.kt` | 5KB | 在一块一次性屏上放 `Presentation` + 一个黑 `View`，等 `registerFrameCommitCallback` 拿到真实屏幕坐标，然后注入 DOWN/UP |
| `background/InputProbe.kt` | 2KB | 判定逻辑。**只有事件真的回送到 View 才算投递成功** |

**值得知道的结论：**

- **`sendMotion` 的返回值不是收据**：注入是异步的，它的 boolean 只表示「请求被接受」。
  唯一证据是事件回到 View 的 `onTouchEvent`。
- 判定比对 `downTime`（毫秒时间戳必须完全相等）、`displayId`、坐标误差 ≤2px、`ACTION_DOWN`
  后跟 `ACTION_UP`。
- `Presentation` 的 window 必须用**它自己的 window context**，改成 activity 的类型会让 Android 12+
  的 token 失效（L35 注释）。
- 失败码只有两个：`inputWindowNotReady`（3s 内没就绪）与 `inputUnconfirmed`（1s 内没收到回送）。
- **本项目的对应**：`launch` 的 `waitForForeground` 是同一思路的弱化版（验证「app 起来了」，不验证
  「点到了」）。如果输入可靠性成为问题，这是该抄的形状。

### 1.3 无障碍与安全

| 文件 | 大小 | 内容摘要 |
|---|---|---|
| `a11y/A11yKeeper.kt` | 7KB | 保持无障碍服务存活 |
| `a11y/A11yProbe.kt` | 12KB | 探测无障碍能力可用性 |
| `a11y/TreeCapture.kt` | 12KB | 抓树 |
| `a11y/UiTree.kt` | 5KB | 树的节点模型 |
| `a11y/ScreenFormat.kt` | 32KB | **树的文本化格式**（给模型读） |
| `a11y/ScreenDigest.kt` | 3KB | 树摘要 |
| `a11y/ScreenMask.kt` | 2KB | 脱敏 |
| `a11y/ScreenShooter.kt` | 10KB | 截图 |
| `a11y/ScreenVerdict.kt` | 2KB | 画面判定 |
| `a11y/ProtectedPages.kt` | 3KB | 受保护页面（不操作） |
| `a11y/MainScreenDriver.kt` | 41KB | 主屏驱动 |
| `a11y/Actuator.kt` | 9KB | 动作执行 |
| `a11y/EventClock.kt` / `FoldClock.kt` | 2KB/8KB | 事件时间与折叠（折叠屏） |
| `a11y/Overlay*.kt`（6 个） | 约 140KB | 用户可见的悬浮控制层 |

**值得知道的结论：**

- 它**同时**有无障碍树和虚拟屏——但两者用途不同：无障碍树读的是**用户的主屏**，虚拟屏是 agent 干活的
  地方。本项目只需要后者，所以 `A11yKeeper`/`Overlay*` 这一大类**不适用**。
- `ScreenFormat.kt`（32KB）把树转成结构化文本。本项目刻意保留 `uiautomator` XML，
  理由见 design.md D7.9：结构化文本是**另一套契约**，切换会破坏「一个解析器两边通用」。

### 1.4 其他

| 文件 | 内容摘要 |
|---|---|
| `PhoneControl.kt`（31KB）/ `PhoneCore.kt`（35KB）/ `PhoneBridge.kt`（11KB） | 手机侧控制与桥接 |
| `SafetyGate.kt`（19KB）/ `SensitiveWords.kt`（5KB） | 同意门与敏感词 |
| `SystemActions.kt`（21KB）/ `SystemApi.kt`（15KB） | 系统动作与 API 封装 |
| `NotificationGate.kt`（14KB） | 通知拦截 |
| `Json.kt`（8KB） | 手写 JSON（因为它跑在 UserService 里，没有 kotlinx） |
| `SerialWorker.kt`（6KB） | 串行执行器（同一时刻只有一个操作） |
| `background/AdbStarter.kt`（11KB）/ `ShizukuStarter.kt`（9KB）/ `RootStarter.kt`（6KB） | 三条提权路径 |

**`SerialWorker` 值得注意**：它把所有特权操作串行化。`UiAutomation` 是**全设备独占**的，本项目
已经踩过这个坑（残留实例让后续读取报 `not connected`），但只靠「用完就关」而不是串行化。

---

## 2. Mika

仓库：`G:\temp\Mika`
形态：**Shizuku/Builtin-shell 特权进程 + 自建 AIDL**（`IMikaShell.aidl`，方法带显式 transaction id），
比 dsh-Go 的操作面大得多。它服务「agent 操作用户自己的手机」的产品。

root：`app/src/main/java/com/wangzan101/mika/cap/phone/`

### 2.1 建屏

| 文件 | 大小 | 内容摘要 |
|---|---|---|
| `display/AgentDisplay.kt` | 5KB | **建屏实现**。`ImageReader`(RGBA_8888, 2 缓冲)、`HandlerThread("agent-display")`、帧限速 ≤10fps、缩到短边 ≤360、`latestFramePng()` / `latestFrameBitmap()` |
| `display/DisplayFrameGeometry.kt` | 1KB | **旋转后的尺寸换算**：物理缓冲不变，逻辑屏在 90/270 度时交换宽高 |
| `display/DisplayFrame.kt` / `LazyDisplay.kt` | 1KB/1KB | 帧与懒加载封装 |
| `display/FrameMath.kt` | 3KB | **画面粗判**：12×24 格平均亮度、黑屏判定 |

**值得知道的结论：**

- **`ImageReader` 的尺寸是建屏时的物理尺寸，永远不变**；旋转只改变逻辑坐标。所以 `width`/`height`
  必须按 `display.rotation` 换算（`DisplayFrameGeometry`）。**本项目踩过这个坑的反面**：一开始假设
  XML 的 bounds 会随旋转变，实测发现窗口确实跟着变，但缓冲区不变——两者都要按各自规则处理。
- **帧限速是必需的**：不限速时 `ImageReader` 会在 UI 线程倾倒帧。做法是 `lastProcessedAt +
  100ms` 之后再处理，期间旧帧由 `acquireLatestImage()` 丢弃。**本项目没有帧循环**（截图交给
  `screenops capture`），所以不适用。
- **`uprightDisplayFrame`**：按 rotation 把缓冲帧转正再给预览/OCR。
- **`rowStride / pixelStride`** 才是真实每行像素数，`bufferWidth` 不是（GPU 会做行填充）。

### 2.2 操作面（`shell/ShellService.kt`，93KB）

一个类里 55+ 个 `override fun`。按用途分类：

| 类别 | 方法 |
|---|---|
| **建屏/释放** | `createDisplay`、`releaseDisplay` |
| **启动** | `startApp`、`restartApp`、`startAppInUser`、`startView`、`startShare`、`startSystemAction` |
| **任务查询** | `displayOfTask`、`displayOfPackage`、`displayOfPackageInUser`、`packageOfTask`、`topTaskId`、`topActivity`、`userOfTask` |
| **任务移动** | `moveTask`、`finishDisplay` |
| **输入** | `injectTap`、`injectStroke`、`injectKey`、`injectCtrlKey` |
| **音频** | `setAudioMuted`、`setAudioMutedInUser`、`getAudioMode`、`setAudioMode` |
| **剪贴板** | `setClipText`、`restoreClip`、`savedClipText`、`restoreClipText` |
| **设备** | `wakeDevice`、`dismissDeviceKeyguard`、`enterDeviceCredential` |
| **用户/包** | `listUsers`、`listPackages`、`isSystemPackage`、`appCopyUsers` |
| **屏幕状态** | `visibleOnMainScreen`、`watchMainScreen`、`mainArrivals` |
| **其他** | `runSystemCommand`、`runCommand`、`setRestoreWish`、`openDevtoolsSocket`、`identity`、`releaseAll` |

**关键实现细节：**

- **`moveTask`（L704）**：先反射 `ActivityTaskManager.moveRootTaskToDisplay(taskId, displayId)`，
  失败回退 `am display move-stack <taskId> <displayId>`。**本项目两条都用，顺序相同。**
- **`finishDisplay(keep, close)`（L731）**：比本项目复杂得多——按 `AppsAfterTask.decide` 给每个
  任务定去留、把留下的挪到主屏**最后面**（先 `setHidden` 藏起 → `moveRootTaskToDisplay` →
  `reorder` 到最后 → 取消隐藏）、等它们退到看不见（`SettleBehind`）、静音处理、失败退路。
  详见 2.3。
- **`topTaskId`/`displayOfPackage`**：都用 `getRunningTasks` + 反射读 `taskId`/`displayId`/
  `topActivity`。**注意 `getRunningTasks` 在 app uid 下只返回自己的任务**——Mika 能读到全部
  是因为它在特权进程里。
- **`injectStroke(displayId, xs[], ys[], times[])`**：一段手势用三个并行数组传，而不是一串事件。
  这样宿主侧能做插值/时间对齐。
- **`enterDeviceCredential`（L1387）**：见 2.6。

### 2.3 移动后等稳定（`SettleBehind.kt`，3KB）

纯逻辑、可单测。解决的问题：任务挪到主屏后，系统要放一段 `TO_BACK` 过渡，期间
`TaskInfo.isVisible` 仍是 `true`。

- 常量：`TIMEOUT_MS = 2000`、`REORDER_EVERY_MS = 750`、`POLL_MS = 100`。
- `plan(...)` 每 poll 一次返回三种之一：`Wait`（还在过渡，可能要再 reorder）、`Done`（定了）、
  超时仍看得见的走 `fallback`（挪回原屏随屏关掉）。
- 已经不在主屏的（被别的任务拿走）**不再管，也不算「留下」**。

**本项目的对应**：`finish` 原本有一个类似的 straggler 循环（已删，因为 `move` 自己会轮询）。
`SettleBehind` 处理的是**更后面的**问题（挪到主屏后仍挡在用户眼前），本项目不关心——把 app 挪到
主屏就是目的，不要求它退到后面。

### 2.4 屏保活（`DisplayAwake.kt`，3KB）

**这是本项目 keep-awake 的直接来源。**

- 带 `OWN_DISPLAY_GROUP` 建的屏自成一个显示组，有自己的息屏计时。
- **注入的输入不算用户操作**（L7）——放着不管这组屏就睡了：画面不再合成、截图不变、点按没反应。
- 做法：每 `PERIOD_MS = 4000` 替它报一次 `userActivity`（比系统允许的最短息屏时间短得多）。
- **`EVENT_TOUCH = 2`**（`PowerManager.USER_ACTIVITY_EVENT_TOUCH`）。**本项目用的是 0
  （`USER_ACTIVITY_EVENT_OTHER`）**——这一条没对齐，见 §3。
- **`needed(flags, ownGroupFlag, groupId)`**：只有屏**真的自成一组**时才报。报到默认组会让
  用户主屏也一直不灭。**本项目没有这个判断**，只要 `create` 成功就 poke。

### 2.5 任务去向决策（`AppsAfterTask.kt`，6KB）

`finishDisplay` 的决策表：每个任务按 `keep`/`close` 白名单与「是否在出声」分成留/关/挪不动。
**本项目不适用**（我们不决定用户 app 的去留）。

### 2.6 设备解锁（`DeviceUnlockInput.kt`，5KB + `ShellService` 的 `enterDeviceCredential`）

**这是「自动解锁」，不是「拉起解锁界面」。**

- 凭据来自**用户在 Mika 自己的设置页里输入的**（`settings/DeviceAccessSettings.kt`），不是从系统读的。
- 存储：加密后原子写入 `device-access.bin`（临时文件 + `ATOMIC_MOVE`），内存里只留非秘密状态
  （`enabled`/`kind`/`blocked`/`revision`），`credential()` 每次重新解密。
- 使用：解密成 `CharArray` → `ByteArray` → 过 AIDL → 用完 `fill(0)`。
- 注入：每个按键**只投给 SystemUI 的焦点窗口**（`injectTo(event, systemUiUid)`），锁屏之上有别的
  窗口时系统会拒绝。`CredentialKind` 只有 `Pin`（4-16 位数字）与 `Password`（4-64 可打印 ASCII）。
- `dismiss()` 就是 `wm dismiss-keyguard`——**无凭据变体，只在没设安全锁时有意义**。
- `wake()` 是 `KEYCODE_WAKEUP` 或 `input keyevent 224`。

**-reviewed and rejected**（design.md D7.13）：它把 app 变成设备解锁凭据的持有者。

### 2.7 无障碍与屏幕读取

| 文件 | 大小 | 内容摘要 |
|---|---|---|
| `a11y/AndroidScreen.kt` | 117KB | **巨大的屏幕读取器**：树、截图、OCR、手势、等待、区域识别 |
| `a11y/ScreenReader.kt` | 15KB | 读屏封装 |
| `a11y/ScreenAccessibility.kt` | 11KB | 无障碍服务封装 |
| `a11y/NodeIds.kt` | 2KB | 节点 id 稳定性（**本项目没处理**，见 §3） |
| `a11y/ChangeWait.kt` | 3KB | 等画面变化 |
| `a11y/StillFrameRead.kt` | 2KB | 静态帧读取 |
| `a11y/InjectedGestures.kt` | 2KB | 手势注入 |
| `a11y/MainScreenCapture.kt` / `MainScreenSpill.kt` | 6KB/6KB | 主屏截图与溢出处理 |
| `a11y/OverlayHost.kt` | 23KB | 用户可见悬浮层 |
| `a11y/WheelDriver.kt` | 18KB | 滚轮/选择器驱动 |
| `a11y/PhoneOcr.kt` | 4KB | OCR |
| `a11y/SystemPickers.kt` / `ShareChoice.kt` / `ScreenShareConsent.kt` | 1-2KB | 系统选择器、分享、同意 |

**值得知道的结论：**

- `AndroidScreen.kt` 有 117KB。绝大部分是**容错与等待**（每个动作都在等「变了没有」），而不是
  功能。这与本项目的取舍相反：本项目宁可返回「现在是什么」让调用方决定（`observe`），
  它则把「等到某个状态」内建。
- `NodeIds.kt` 处理节点 id 的稳定性（重构/刷新后 id 会变）。**本项目每次都重新读整棵树**，
  不持有节点 id，所以不需要——但如果将来要「读一次树、之后按 id 操作」，这是必读的。

### 2.8 主屏监听（`MainScreenWatch.kt`，7KB / `DisplayOrientationWatch.kt`，3KB）

- `DisplayOrientationWatch`：用 `Binder` 覆写 `onTransact` 冒充 `ITaskStackListener`，
  注册 `registerTaskStackListener`。注册不上就退回每 500ms 扫一次。
  **注意**：`attachInterface(null, "android.app.ITaskStackListener")`，靠接口描述符而不是 `asInterface`。
- 存在理由：`STEAL_TOP_FOCUS_DISABLED` 会让系统不采纳后台 Activity 的转屏请求。
- **本项目的对应**：rotation 现在是显式命令（`rotate`），不监听。设计文档 D7.9 记了这条。

---

## 3. 采纳状态总表

### 已采纳

| 能力 | 来源 | 本项目实现 |
|---|---|---|
| `ImageReader` surface 建屏 | 两者 | `handler.js` `create` |
| 全套 trusted flags + 失败回退 | 两者 | 同上，字面量常量 |
| `OWN_FOCUS` + `STEAL_TOP_FOCUS_DISABLED`(34+) | Mika | 同上 |
| IME policy LOCAL | Mika | `setImePolicy(logical, 0)` |
| keep-awake 的 `userActivity` 思路 | Mika | `pokeDisplay` |
| **keep-awake 只在自成一组时做** | Mika `DisplayAwake.needed` | `startKeepAwake` 的 flag 判断 |
| **`USER_ACTIVITY_EVENT_TOUCH` (2)** | Mika `DisplayAwake` | `pokeDisplay`（原为 `OTHER` 0） |
| `displayGroupId` 读不到时回退到建屏 flag | Mika | `create` 的 `ownGroup` 字段 |
| `moveTask` 反射 + `am` 回退 | Mika | `moveTask` |
| `observe` 一次返回前台/方向/树 | dsh-Go | `observe` |
| `launch` 后验证真的落地 | dsh-Go `requireForeground` | `waitForForeground` |
| `tasks`（特权侧任务列表） | Mika 的三个查询合并 | `tasks` |
| 旋转后的逻辑/物理尺寸区分 | Mika `DisplayFrameGeometry` | `rotate` 轮询 + `observe` 的 width/height |

### 未采纳，理由已记录

| 能力 | 来源 | 不采纳理由 |
|---|---|---|
| 结构化文本树 | dsh-Go `ScreenFormat` | 另一套契约，破坏「一个解析器两边通用」（D7.9） |
| 银行卡/身份证脱敏 | Mika | 本地调用方本就能看设备；脱敏属于转发那一环（D7.9） |
| IME policy HIDE | dsh-Go | 本能力要输入文字，HIDE 让虚拟屏上的输入框无法打字（D7.8） |
| 剪贴板保存-覆盖-还原 | Mika | 操作用户的剪贴板，不属于「创建自己拥有的屏」（D7.13） |
| 设备凭据注入 | Mika | 把 app 变成设备解锁凭据的持有者（D7.13） |
| 音频静音 / 音频模式 | Mika | 同上 |
| `finishDisplay` 的完整策略 | Mika | 不决定用户 app 的去留；`finish` 只保留「保不住就拒绝」（D7.11b） |
| 帧循环与预览 | Mika `AgentDisplay` | 本项目不做实时预览，截图走 `screenops capture` |
| 悬浮控制层 | 两者 | 给用户看的 UI，本能力是 CLI + 库 |
| 无障碍树读主屏 | 两者 | 本能力只读自己创建的屏 |
| gate probe（一次性屏验证注入） | dsh-Go | **未实现**，但记录为「输入可靠性成为问题时就该抄」 |
| `DisplayOrientationWatch` | Mika | rotation 是显式命令；监听是另一条路（D7.9） |

### 已对齐的差异（本轮补上）

| 项 | Mika | 本项目（补之前） | 现在 |
|---|---|---|---|
| `userActivity` 的 event | `EVENT_TOUCH = 2` | `0`（`OTHER`） | `2` |
| keep-awake 是否该做 | `needed()` 判断是否真的自成一组 | 只要 `create` 成功就 poke | 按 `FLAG_OWN_DISPLAY_GROUP` 判断 |
| `displayGroupId` 读不到时 | 回退到建屏 flag | 无此概念 | `create` 返回 `ownGroup`，读不到时按 flag 算 |

**`displayGroupId` 在这台机器上读不到**（实测返回 `-1`），所以回退到建屏 flag 不是保守选择而是唯一选择。
Mika 的 `needed()` 正是这么写的：`groupId` 为 null 时按 `ownGroupFlag` 算。

**为什么这个判断是必需的**：把屏建在默认显示组里时，替它报 `userActivity` 会让**用户主屏也不灭**。
本项目的屏都带 `FLAG_OWN_DISPLAY_GROUP`，所以现在的实现下这个 guard 总是放行——但它是「不会悄悄
影响用户主屏」的保证，不是死代码。

### 尚未对齐的差异

| 项 | Mika | 本项目 | 影响 |
|---|---|---|---|
| 帧读取 | 限速 ≤10fps + 按 rotation 转正 | 无帧循环 | 不适用（截图走 `screenops capture`） |
| 节点 id 稳定性 | `NodeIds.kt` | 每次重读整棵树 | 若将来要「读一次树、按 id 反复操作」需重做 |
| 注入验证 | 无（Mika 直接注入） | 无 | dsh-Go 的 gate probe 也未采纳；见下 |

---

## 4. 如何追加新参考

新增一个参考实现时：

1. 在「目录」里加一行。
2. 新建 `## N. <项目名>` 一节，开头写三行：仓库路径、**形态**（提权方式 + 协议）、**它服务什么产品**。
   形态与产品决定了哪些结论能直接套用——`dsh-Go` 和 `Mika` 都是「操作真手机」，所以它们的大量
   代码对本项目**不适用**，这一点必须写在前面，否则后来者会以为漏抄了很多。
3. 只列**与虚拟屏创建/操作相关**的文件，每个给一句摘要 + 大小。
4. 每节结尾写「值得知道的结论」，特别是**反直觉的坑**和**它为什么这么做**，而不只是「它做了什么」。
5. 在 §3 的表里更新采纳状态（采纳 / 未采纳+理由 / 已知差异）。
