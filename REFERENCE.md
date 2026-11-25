# REFERENCE.md — 参考实现索引

本文件是 [screenops](../rhinoapp-src/screenops/) + [virtdisp](../rhinoapp-src/virtdisp/) 的
**参考实现能力矩阵**。目的不是复述别人做了什么，而是让后来者能**按能力名直接跳到对方的实现行号**，
并知道**该能力在本项目里怎么实现、是否已经能由命令行完成**。

设计推理在 [openspec/changes/rhino-screen-control/design.md](openspec/changes/rhino-screen-control/design.md)。

---

## 0. 怎么用这份文件

| 你想知道 | 查 |
|---|---|
| 「创建虚拟屏」别人怎么做的？ | §2 能力矩阵 → 找到能力行 → 拿到三边文件:行号 |
| 某个能力要不要新增代码？ | §2 的**实现方式**列：`CLI` 表示命令行已足够，不需要新增实体 |
| 某个文件是干什么的？ | §3 文件清单 |

### 图例

| 标记 | 含义 |
|---|---|
| ✅ | 已采纳并有实现 |
| 🔵 | **命令行已可实现**——加个子命令即可，不需要新增实体 |
| 🟡 | 适用但未做（按价值排序见 §2.9） |
| ⛔ | 不采纳（有理由，见对应 D 编号） |
| ⬜ | 结构性不适用（极少；见 §2.8） |

**`CLI` 判据**（本项目反复用到）：一个能力如果能用**已有 shell 命令**在**特权身份**下完成，
就不该新增 Kotlin/JS 实体——多一个实体就多一份要维护、要测、会和系统行为漂移的实现。

---

## 1. 三个参考实现的形态

先读这一节，否则会误判「怎么漏抄了这么多」。

| | dsh-Go | Mika | **Droidance** |
|---|---|---|---|
| 仓库 | `G:\temp\dsh-Go` | `G:\temp\Mika` | `G:\temp\Droidance` |
| 特权进程怎么起 | Shizuku UserService，`app_process` | Shizuku / Builtin-shell，自建 AIDL | **内置 ADB 自连**（mDNS + SPAKE2 + TLS），`app_process` 起 sidecar |
| 特权侧语言 | Kotlin | Kotlin | **Java**（120KB 单个 sidecar） |
| 协议 | `Proto.OP_*` Bundle | `IMikaShell.aidl` | Binder + 自定义 op 串 |
| 操作面规模 | 7 个 op | 55+ 个 override | **142 个方法与 106 个 bridge fun** |
| **怎么读屏** | `UiAutomation` 读树 | 无障碍读树 | **只读截图**（ImageReader），不读树、不用无障碍、不 OCR |
| 服务的产品 | agent 操作真手机 | agent 操作用户手机 | agent 操作**虚拟空间**（用户照常用自己的手机） |
| 代码根 | `.../dsh_app/phone/` | `.../mika/cap/phone/` | `core/device/.../agent/device/` |

**本项目**：Rhino + `handler.js`（Shizuku UserService），操作面 `virtdisp` 11 个子命令 + `screenops` 7 个。

**目标包含两件事**：agent 自动改自身代码（`apkmodifier`）**和**操作用户自己的手机（`screenops`）。
因此「操作手机」这一侧的能力在**目标层面都是适用的**，区别只在「是否已由命令行覆盖」。

**Droidance 是三者里唯一走「纯视觉」的**，这条差别决定了它有一整类能力另外两个没有（帧管线、
坐标映射、画面指纹、局部放大），也决定了它**没有**另外两个的树读取能力。矩阵里两者都收，
因为本项目的 `screenops` 走 `uiautomator`、`virtdisp` 走 `UiAutomation`——两条路它都有。

---

## 2. 能力矩阵

### A. 创建与释放虚拟屏

| # | 能力 | dsh-Go | Mika | **Droidance** | 本项目实现 | 状态 |
|---|---|---|---|---|---|---|
| A1 | 建屏（surface + flags + 尺寸） | `:216-241` `createDisplay` | `ShellService.kt:91-160` `createDisplay`；`AgentDisplay.kt:23-77` | `:197-225` `createVirtualDisplay`（独立 ImageReader surface） | `handler.js:173-348` `create` | ✅ |
| A2 | 释放屏 | `:280-289` `releaseAll` | `ShellService.kt:163-226` `releaseDisplay` | `:1915` `releaseDisplay`；`:1536` `shutdown` | `handler.js:349-380` `destroy` | ✅ |
| A3 | 列出自己拥有的屏 | —（单屏模型） | `:161-162` `ownDisplay` | `:1930` `acceptsDisplay`/`:1942` `acceptsInteractiveDisplay`（单屏模型） | `handler.js:381-423` `list` | ✅ |
| A4 | 帧缓冲读取 | `:350-389` `capture` | `AgentDisplay.kt:79-124` `latestFramePng`/`latestFrameBitmap`；帧限速 `schedule`/`processLatest` | `:741` `capturePng`；`:798` `sampleFrame`；`:844` `captureFreshFrame`（**主路径**，纯视觉靠它） | — | ⬜ 截图走 `screenops capture` |
| A5 | 旋转后逻辑/物理尺寸区分 | — | `DisplayFrameGeometry.kt:1-17` | `patches/VirtualSpaceDisplayMetrics`（`this.width/height` 取自 ImageReader） | `handler.js:1219-1241` `rotationOf` | ✅ |
| A6 | 画面判定（黑屏/secure） | `:390-418` `isMostlyBlack` | `FrameMath.kt:1-30` `lumaGrid` | `:269` `inspectDisplayContent`；`VirtualDisplayContentState.kt`；`VirtualSpaceFrameInspector.kt` | — | 🟡 低优先 |
| A7 | **应用显示名** | `:343-349` `appLabel` | — | — | `pm` 可查 label（`dumpsys package`） | 🔵 |
| A8 | **单屏模型的状态守卫** | `:213-214` `displayId`/`requireDisplay` | `:161` `ownDisplay` | `:1930` `acceptsDisplay` | `handler.js` 的 `owned`/`byLogical` 查找 | ✅ |

### B. 窗口模式与显示组

| # | 能力 | dsh-Go | Mika | **Droidance** | 本项目实现 | 状态 |
|---|---|---|---|---|---|---|
| B1 | 强制全屏窗口模式 | — | `VirtualDisplayWindowingDeviceTest.kt:20-49` | —（不在窗口模式上做文章，按独立 display 走） | `handler.js:592-633` | ✅ |
| B2 | IME 策略 | `:720-735` `setImePolicyHide`（HIDE=2） | LOCAL=0 | `SidecarViewerIme.java`（自带 IME）；`setViewerImeEnabled`/`setExecutionImeEnabled` | `handler.js:424-490` `setImePolicy` | ✅ 用 Mika 的 LOCAL |
| B3 | keep-awake | —（不需要） | `DisplayAwake.kt:1-70` `start`/`stop`/`stopAll`/`giveUp`/`needed`/`userActivityMethod` + `:1382` | `:233` `keepDisplayInteractive`；`:1798` `reportUserActivity`；`:1774` `hasIndependentDisplayGroup` 守卫 | `handler.js:491-556` | ✅ |
| B4 | 旋转 | — | `DisplayOrientation.kt` | —（`VirtualDisplayHostInsets.kt` 只算 insets，不主动旋转） | `handler.js:557-591`、`:1341-1421` | ✅ |

### C. 启动与查询应用

| # | 能力 | dsh-Go | Mika | **Droidance** | 本项目实现 | 状态 |
|---|---|---|---|---|---|---|
| C1 | hidden binder 启动 | `:242-267` `launchPackage` | `:227` `startApp`/`:336` `restartApp` | `:339` `launchPackage`；`:355` `startIntentOnDisplay` | `handler.js:634-679` `launchViaTaskManager` | ✅ |
| C2 | `am` 回退启动 | — | — | `:1425` `execShellCommand`（转发 `am start --display N`） | `handler.js:680-726` `launchViaAm` | ✅ |
| C3 | 启动后验证落地 | `:268-279` `requireForeground` | 轮询 bounds | `:640` `getForegroundComponent`；`DisplayForegroundParser.kt` | `handler.js:727-888`、`:1533-1556` | ✅ |
| C4 | 多用户/应用分身启动 | — | `:367-382` `startAppInUser`；`:383-443` `appCopyUsers`；`:657` `displayOfPackageInUser` | —（单用户） | — | 🔵 `pm list packages --user N`、`am start --user N` |
| C5 | **列出所有已安装包** | —（不需要） | `:1100-1102` `listPackages` | `InstalledAppsManager.kt` | — | 🔵 `pm list packages` |
| C6 | **列出所有用户** | — | `:1098` `listUsers` | — | — | 🔵 `pm list users` |
| C7 | **判断是否系统包** | — | `:1103-1109` `isSystemPackage` | — | — | 🔵 `pm list packages -s` |
| C8 | **按包名查 APK 路径** | — | — | — | — | 🔵 `pm path <pkg>` |

**C5-C8 实测**（adb，uid 0）：

```
pm list packages            -> 513 行（含全部第三方 + 系统包）
pm list users               -> 3 个：0 机主 / 666 XSpace / 999 应用分身
pm list packages -s         -> 系统包（-3 为第三方）
pm path com.android.settings-> package:/system/.../Settings.apk
```

**不需要新增实体**：这四项各自是一条 shell 命令，而 **agent 在沙箱里可以直接跑**
（`/root/rish/rish -c '<cmd>'` 已由 shizuku app 铺好，见 [docs/SHIZUKU_RISH.md](docs/SHIZUKU_RISH.md)）。

**这一节的判据是「agent 自己能不能做到」，不是「库里有没有封装」**：agent 是命令行用户，
`rish -c 'pm list packages'` 对它和对人都是一行命令。给 `screenops` 加 `packages` 子命令
**不增加任何能力**，只是把同一件事又写了一遍——多一份要维护、要测、会和系统行为漂移的代码。

什么时候才该加子命令：命令本身**需要只有宿主侧才知道的信息**（如「这块屏的 unique id」），
或**需要组合多个命令并判断结果**（如 `screenops tree` 的委托逻辑）。C5-C8 两条都不满足。

### D. 读取屏上内容

| # | 能力 | dsh-Go | Mika | **Droidance** | 本项目实现 | 状态 |
|---|---|---|---|---|---|---|
| D1 | 建立 `UiAutomation` 连接 | `:773-835` `clientType`/`manager`/`token`/`open`/`register` | `ScreenAccessibility.kt` | —（**不用 UiAutomation**，这是它最根本的选择） | `handler.js:889-976` `openAutomation` | ✅ |
| D2 | 注册/注销 client | `:805-834` `register`/`unregister`/`close` | 同 D1 | — | `handler.js:977-1040` | ✅ |
| D3 | 读树（窗口枚举） | `:419-477` `readTree`/`walk` | `ScreenReader.kt` | ⬜ **刻意不做**：不读 UI 层级 | `handler.js:1041-1218`、`:1247-1287` | ✅ |
| D4 | 节点字段提取 | `:478-512` `toElement`/`resolveElement` | `NodeIds.kt` | — | `handler.js:1288-1316` | ✅ |
| D5 | 节点角色判定 | `:513-531` `role` | `AndroidScreen.kt` | — | — | 🔵 `uiautomator dump` 的 XML 自带 `class` |
| D6 | **敏感输入脱敏** | `:532-555` `isSecret`/`secretInput`/`bestText`；`BackgroundTree.kt` `redact`（身份证 18 位 + 银行卡 13-19 位 + 带空格/横线变体）/`isSensitiveLabel`/`isSecretHint` | 同左 | —（截图路线没有文本可脱敏，但截图本身含秘密，见 §2.13） | — | 🟡 判断已改：树会进模型，脱敏不是多余的 |
| D7 | 树结构化文本化 | `ScreenFormat.kt`（32KB）；`BackgroundTree.kt` `render`/`renderLine` | `ScreenReader.kt` | — | `handler.js:1317-1327` `xmlEsc`（uiautomator XML） | ⛔ 保持 XML，D7.9 |
| D8 | 区域划分 | `:556-570` `assignRegions` | — | `ScreenSemanticState.kt`（语义区域，但来源是视觉不是树） | — | ⛔ 给模型看的坐标区，不是通用需求 |
| D9 | **一次性观察**（前台 + 方向 + 尺寸 + 窗口） | `:290-318` `observe`/`emitElements` | 拆成 `topTaskId`/`topActivity`/`displayOfTask` 三次查询 | `:269` `inspectDisplayContent`；`ObserveScreenTool.kt`（截图 + 局部放大） | `handler.js:1422-1511` `observe` | ✅ 合并版胜出 |
| D10 | **行文本预算上限** | `BackgroundTree.kt` `cap`（`LINE_CAP`）/`label` | — | — | — | 🔵 `head -c` 或由调用方截断 |
| D11 | **应用窗口选择（多窗口时）** | `BackgroundTree.kt` `selectApplicationWindow` | — | —（单窗口模型） | `handler.js:1062-1218` `treeOnce` 的选择循环 | ✅ |
| D12 | **区域标签（Region → 名称）** | `BackgroundTree.kt` `regionLabel`；`:556-570` `assignRegions` | — | `ScreenSemanticState.kt` | — | ⛔ 给模型看的坐标区 |

### E. 操作注入

| # | 能力 | dsh-Go | Mika | **Droidance** | 本项目实现 | 状态 |
|---|---|---|---|---|---|---|
| E1 | 点击 | `:583-590` `tap`、`:665-671` `injectTap` | `:1110-1128` `injectTap` | `:1702` `injectTap`；`:524`/`:547` `injectSwipe`/`injectKey` | `screenops tap` | 🔵 **已实现** |
| E2 | 滑动 | `:591-604` `scroll`、`:672-684` `injectSwipe` | `:1129-1159` `injectStroke` | `:524` `injectSwipe`；`prepareMotionEvent` | `screenops swipe` | 🔵 **已实现** |
| E3 | 按键 | `:605-612` `globalKey`、`:691-699` `injectKey` | `:1072-1097` `injectKey`/`injectCtrlKey` | `:547` `injectKey`；`injectKeyCombo`（含 `paste_key`） | `screenops key` | 🔵 **已实现** |
| E4 | 文本输入 | `:613-664` `typeText` | —（用 IME） | `:620` `injectTextOnDisplay` + 自带 IME | `screenops text` | 🔵 **已实现** |
| E5 | 底层事件投递 | `:700-719` `inject`/`sendMotion` | — | `:2125` `setInputEventDisplayId`；`:2596` `injectInputEventWithRetry`（**重试 3 次**） | `input` 命令 | 🔵 |
| E6 | 注入验证（gate probe） | `BackgroundInputProbe.kt:1-70` + `InputProbe.kt:1-57` | — | `:313` `getLastInputEvidence`；`noteInputEvidence`（记录实际走的路径）；`SidecarInputFailure.kt` | — | 🟡 见 §2.9 |
| E7 | **双击** | — | — | `:404` `doubleTap` | — | 🔵 `input tap` 连发两次 |
| E8 | **长按**（带时长） | — | — | `:419` `longPress(displayId, x, y, durationMs)` | — | 🟡 见 §2.13 |
| E9 | **多键同按（组合键）** | — | `:1072` `injectCtrlKey` | `:563` `keyCombo(displayId, keycodes[])` | — | 🟡 见 §2.13 |
| E10 | **原地触摸**（DOWN/MOVE/UP 分离） | `:700-719` `inject` | — | `:430` `touch(...)` | — | 🟡 见 §2.13 |

> **修正**：E1-E4 之前在 REFERENCE.md 里被标为「⬜ 结构性不适用」，是错的。
> 它们是「在**另一个**能力（`screenops`）里已实现」，不是「不需要」。

### F. 任务管理

| # | 能力 | dsh-Go | Mika | **Droidance** | 本项目实现 | 状态 |
|---|---|---|---|---|---|---|
| F1 | 任务列表（含所在屏） | — | `:621-649` `tasksOn`/`:650-683` `displayOfTask`/`displayOfPackage`/`packageOfTask`/`userOfTask` | —（不查任务栈，靠 `getForegroundComponent`） | `handler.js:1728-1752` `tasks` | ✅ |
| F2 | 前台包/Activity | `:272-279` `foregroundPackage` | `:684-703` `topTaskId`/`topActivity` | `:640` `getForegroundComponent` | `handler.js:1512-1532` | ✅ |
| F3 | 移动任务到另一屏 | — | `:704-730` `moveTask` | —（不搬任务；虚拟屏本身独立） | `handler.js:1557-1619` | ✅ |
| F4 | 移动后等稳定 | — | `SettleBehind.kt:1-53` `plan`/`closeOut` | `waitForInputTime` | `handler.js:1620-1653` | ✅ |
| F5 | 释放屏但保留 app | — | `:731-747` `finishDisplay`；`AppsAfterTask.kt` `keyOf`/`normalize`/`decide`/`recheck`/`playingUids`/`closedEntry` | —（sidecar 常驻，不释放） | `handler.js:1654-1727` `finish` | 🔶 只保留「保不住就拒绝」 |
| F6 | 音频静音 | — | `AudioMuteLedger.kt`；`:1160` `setAudioMuted`；`:1163` `setAudioMutedInUser`；`:1205` `getAudioMode`；`:1207` `getAudioModeInUser`；`:1218` `setAudioMode`；`:1220` `setAudioModeInUser` | — | — | ⛔ 只有「挪到主屏后仍出声」才需要 |
| F7 | 主屏任务栈监听 | — | `MainScreenWatch.kt`；`:1032` `watchMainScreen`；`:1039` `mainArrivals`；`:1236` `visibleOnMainScreen` | — | — | ⛔ D7.9 |

### G. 设备、系统动作与设置

| # | 能力 | dsh-Go | Mika | **Droidance** | 本项目实现 | 状态 |
|---|---|---|---|---|---|---|
| G1 | 设备凭据注入 | — | `DeviceUnlockInput.kt:1-85`；`:1389` `enterDeviceCredential` | —（不用设备凭据，虚拟屏自带 `VIRTUAL_DISPLAY_FLAG_ALWAYS_UNLOCKED` 类语义） | 无 | ⛔ **uid 0 是根本障碍**：见 §2.11 |
| G2 | **唤醒 / 关闭锁屏** | — | `:1387` `wakeDevice`；`:1388` `dismissDeviceKeyguard` | —（`keepDisplayInteractive` 管的是虚拟屏电源组，不动用户锁屏） | — | 🔵 `input keyevent KEYCODE_WAKEUP`；`wm dismiss-keyguard` |
| G2b | **通知栏 / 快捷设置面板** | — | — | — | — | 🔵 `cmd statusbar expand-notifications`／`expand-settings`／`collapse` |
| G2c | **锁屏凭据管理（设/清）** | — | `:1389` 注入 | — | — | 🔵 `cmd lock_settings`（**仅管理自己设的**，不是破解） |
| G2d | **电源模式 / 省电** | — | — | — | — | 🔵 `cmd power set-mode`／`set-adaptive-power-saver-enabled` |
| G2e | **运行时资源覆盖（RRO）** | — | — | — | — | 🔵 `cmd overlay enable`／`disable` |
| G3 | 剪贴板 | — | `ShellClip.kt`；`:1248` `setClipText`；`:1277` `restoreClip`；`:1295` `savedClipText`；`:1300` `restoreClipText` | `:1460` `readClipboard`；`:2210` `writeAndReadBackClipboard`；`dispatchClipboardKeyCombo` + `confirmClipboardPasteConsumed`（**粘贴走按键 + 回读确认**） | 无 | ⛔ **无命令行途径**，见下 |
| G4 | **读取 secure settings** | `:736-756` 写 | `DeveloperSettings.kt:24-46` | — | — | 🔵 `settings get`/`settings list` |
| G5 | **写 secure settings** | `:736-756` `grantSecureSettings` | 同左 | —（改了会依赖具体设备，它走的是内置 ADB 的 shell 通道） | — | 🔵 `settings put`（需特权） |
| G6 | **系统动作（VIEW/SHARE/打开设置页）** | `SystemActions.kt`（21KB） | `:444` `startView`；`:486` `startShare`；`:520` `startSystemAction`；`SystemIntents.kt:29-72` | `:355` `startIntentOnDisplay`（把 Intent 直接开在虚拟屏上） | — | 🔵 `am start -a <action> -d <uri>` |
| G7 | **检查某功能是否已开启** | — | `DeveloperSettings.kt:28-46` | — | — | 🔵 `settings get` + 判空 |
| G8 | **修改 secure settings 使某能力可用** | — | `DeveloperSettings.kt` | — | — | 🔵 见 §2.9（`enable_freeform_support`） |

**G2/G4-G7 实测**（adb，uid 0）：

```
settings get global enable_freeform_support        -> 1
settings get global development_settings_enabled   -> 1
settings put global testabc 42; get; delete        -> 42 / Deleted 1 rows（往返成功）
settings list secure | wc -l                      -> 966 项
am start -a android.intent.action.VIEW -d https://... -> Starting: Intent {...}
input keyevent KEYCODE_WAKEUP                      -> （input 支持完整 keyevent 表）
wm dismiss-keyguard                                -> exit 0
cmd statusbar expand-notifications                 -> 可用（另有 expand-settings/collapse）
cmd lock_settings                                  -> 可用（有凭据时多数命令需 --old）
cmd power set-mode 0|1                             -> 可用（另有 adaptive-power-saver）
cmd overlay enable|disable <pkg>                   -> 可用
```

**不可用的几条**（实测，避免以后再试）：

```
cmd device_lock   -> "No shell command implementation."
cmd clipboard     -> "No shell command implementation."（get/set/help 全同）
```

**权限边界（重要）**：这些命令**只在特权身份下可用**。同一台机器上：

| 执行者 | 上下文 | `settings put` | 原因 |
|---|---|---|---|
| `adb shell` | `u:r:su:s0`，uid 0 | ✅ 成功 | |
| `run-as <app>` | `u:r:runas_app:s0`，uid 10419 | ❌ 被拒 | 缺 `INTERACT_ACROSS_USERS` |
| `rish` | Shizuku 特权 | ✅ 等同 adb | |
| `screenops` | rish 优先 | ✅ | 所以加子命令即可 |

**G3 剪贴板：确认没有命令行途径。**

```
cmd clipboard help  -> "No shell command implementation."（get/set/help 全是这句）
cmd -l | grep clip  -> clipboard（列出但未实现）
service list        -> 116 clipboard: [android.content.IClipboard]（服务存在）
service call clipboard 1..3 -> Parcel: fffffffd "No items"（Exception，不是数据）
```

`cmd clipboard` 在 `cmd -l` 里**列得出来但调不通**——这是 Android 常见的「服务注册了、shell 命令未实现」。
`service call` 需要手工构造 Parcel，且返回值是 Exception。

**结论**：剪贴板**要么用 Rhino/Java 直调 `ClipboardManager`（需 app 在前台或特权），要么不做**。
即使做，也应当只做 **agent 自己的剪贴板**（读写自己的），不做「保存-覆盖-还原用户的」——后者是 D7.13 里否决的设计。

### H. 基础设施

| # | 能力 | dsh-Go | Mika | **Droidance** | 本项目实现 | 状态 |
|---|---|---|---|---|---|---|
| H1 | **操作串行化** | `:69` `lock` + `:80-114` `handle`/`dispatch` | `launchLock` | `:55` Binder sidecar 单实例；`synchronized` 方法 | `KeepAliveService.scopeLock` | ✅ 变异验证 480→172 |
| H2 | 安全门（敏感目标二次确认） | `:182-212` `gateProbe`；`SafetyGate.kt` | `SafetyGate` | `RuntimeOverlayVisibility.kt`（仅提示，不是同意门） | — | ⛔ 本轮按指示忽略 |
| H3 | 错误码归一 | `:115-126` `failureCode`/`failureDetail` | 各方法内联 | `fail`/`safeMessage`/`deepestCauseMessage` | `handler.js:80-93` `describeError` | ✅ |
| H6 | **身份查询**（uid/pid） | — | `:1366` `identity` | `:1` `getUid`；`getRuntimeIdentity` | `Packages.android.os.Process.myUid()` | ✅ |
| H7 | **任意 shell / 系统命令** | `:757` `invoke` | `:1368` `runSystemCommand`；`:1373` `runCommand` | `:1425` `execShellCommand`；`:1439` `querySystem` | `rish -c`（agent 直接用） | 🔵 |
| H8 | **恢复意图（重启后状态）** | — | `:1378` `setRestoreWish` | `ResidentSidecarProcessCommands.kt`（常驻 + 被杀自拉起） | — | ⛔ 产品层 |
| H9 | **DevTools socket 暴露** | — | `:1423` `openDevtoolsSocket` | — | — | ⛔ 调试用 |
| H10 | **服务销毁钩子** | `:280` `releaseAll` | `:1457` `destroy`；`:1444` `releaseAll` | `:1536` `shutdown`；`terminateResidentSidecarProcesses` | `handler.js:1728` `main` 的 `onDestroy` | ✅ |
| H11 | **协议分发入口** | :127 dispatch | :1356 onTransact（AIDL override） | `SidecarBinderRegistry.kt` + `SidecarBinderHandoff.kt`（binder 交接） | 由 IKeepAlive.Stub 分发 | ✅ |
| H4 | 反射调用封装 | `:757-759` `invoke` | 内联 | `SidecarPlatformCompat.java`（版本兼容层） | 内联（30 处 `getMethod`） | ✅ `invokeIf`/`invokeStatic`/`findMethod` |
| H5 | **可中断的等待** | `:760-772` `sleepChecked` | — | `waitForFreshFrame`（`:1240`）；`waitForInputTime`；`FramePipeline` | 各处裸 `Thread.sleep` | ✅ 统一 `waitFor(poll, timeoutMs, opts)` |

### I. 纯视觉路线（Droidance 独有，`UiAutomation` 路线没有）

这一组存在的原因是 Droidance 只读截图。它不是「更弱的树读取」，而是**另一条能覆盖树读不出来的界面**
的路线（自绘控件、WebView、游戏、Flutter）。本项目两条路都有（`screenops` 用 `uiautomator`、
`virtdisp` 用 `UiAutomation`），所以这些能力在目标层面是适用的。

**根**：`core/device/src/main/java/com/droidance/core/device/agent/device/`

| # | 能力 | Droidance | 本项目实现 | 状态 |
|---|---|---|---|---|
| I1 | 帧捕获（ImageReader → PNG/JPEG） | `:741` `capturePng`；`:844` `captureFreshFrame`；`encodeImageToPng`/`encodeImageToJpeg` | `screenops capture`（`screencap -d`） | 🔵 已覆盖 |
| I2 | **帧新鲜度判定**（避免读到上一帧） | `:1254` `waitForFreshFrame(previousFrameAtMs, timeout)`；`latestFrameAtMs` + `isFrameReady()`；`:318` `isFrameReady` | — | 🟡 见 §2.13 |
| I3 | **像素采样**（只取若干坐标，不必传整图） | `:798` `sampleFrame`；`:1264` `captureFreshSample(displayId, coords[])`（上限 8192 点） | — | 🟡 见 §2.13 |
| I4 | 局部放大（必要时看细节） | `ObserveScreenTool.kt`（`crop` 参数 + `LruCache`） | — | 🔵 agent 自己裁图即可 |
| I5 | **画面指纹 / 变化判定** | `ScreenVisualFingerprint.kt`；`ScreenChangeSignature.kt`；`ScreenFrameFingerprint.kt`；`VirtualSpaceFrameFreshness.kt` | — | 🟡 见 §2.13 |
| I6 | **画面内容状态**（黑屏/锁屏/空白） | `:269` `inspectDisplayContent`；`VirtualDisplayContentState.kt`；`VirtualSpaceFrameInspector.kt` | — | 🟡 同 A6 |
| I7 | 帧管线（多消费者、限速） | `FramePipeline`（`:844` 附近）；`capturePreviewFrame`/`captureLatestPreviewJpeg` | `AgentDisplay.kt` 的帧限速（Mika） | ⛔ 本项目截图走 CLI，无常驻管线 |
| I8 | 截图时间戳与耗时回传 | `captured_at_ms`/`captured_elapsed_ms`/`frameAtMs`/`frameId` | — | 🟡 见 §2.13 |

**这一组的核心洞察**：纯视觉路线必须解决「我刚做的动作，屏幕上生效了吗」。树读取天然回答了这个问题
（重新读一次树，看节点变没变），截图路线必须自己造答案——所以才有 I2/I3/I5/I6 这么密的一组。

### J. 输入可靠性与焦点（Droidance 最成熟的一块）

同一条注入在厂商系统上会被**静默丢弃**，而且不同路径的失败方式不同。这一组是它的应对。

| # | 能力 | Droidance | 本项目实现 | 状态 |
|---|---|---|---|---|
| J1 | **注入重试** | `:2596` `injectInputEventWithRetry`（`INJECT_MAX_ATTEMPTS` 次 + `INJECT_RETRY_DELAY_MS`） | — | 🟡 见 §2.13 |
| J2 | **输入证据**（记录实际走的路径与结果） | `:1717` `noteInputEvidence`；`:313` `getLastInputEvidence`；`INPUT_PATH_REFLECTION`/`INPUT_PATH_INPUT_COMMAND`；`SidecarInputFailure.kt` | — | 🟡 见 §2.13 |
| J3 | **两条注入路径 + 回退** | 反射 `injectInputEvent` ↔ `input` 命令（`runInputCommand`），失败互相回退 | `input` 命令（单路径） | 🟡 见 §2.13 |
| J4 | **显式指定事件的目标屏** | `:2125` `setInputEventDisplayId` | `input -d`（同等效果） | 🔵 |
| J5 | **焦点所有权**（`OWN_FOCUS` 是注入生效前提） | `:544` `claimInputFocus`/`releaseInputFocus`/`awaitInputFocus`/`cancelInputFocus`；`getInputFocusState` | 建屏时开 `FLAG_OWN_FOCUS` | 🔶 只开 flag，无运行时查询 |
| J6 | **`STEAL_TOP_FOCUS_DISABLED` 不该开** | `SidecarPlatformCompat.java:33` 注释：原生 IME 需要编辑器所在屏成为 top focused，该 flag 会破坏它 | **我们开了**（`handler.js:384`） | ⚠️ 见 §2.13 |
| J7 | 注入路径的诊断记录 | `getRuntimeIdentity`；`readSidecarEvidence`；`lastReflectionFailure` | — | ⛔ 调试用途 |

### K. 剪贴板（Droidance 的做法让这条从「不该做」变成「可做」）

之前在 §2.11 里否决过剪贴板，理由是「只能是保存-覆盖-还原用户剪贴板」。Droidance 不是那么做的。

| # | 能力 | Droidance | 本项目实现 | 状态 |
|---|---|---|---|---|
| K1 | **写入后回读确认** | `:2210` `writeAndReadBackClipboard` + `ClipboardTextVerifier.matches`/`fingerprint`（校验指纹，不比对全文） | — | 🟡 见 §2.13 |
| K2 | **粘贴走按键而非读剪贴板** | `dispatchClipboardKeyEvent(KEYCODE_PASTE)` / `dispatchClipboardKeyCombo(CTRL+V)`；`confirmClipboardPasteConsumed` | — | 🟡 见 §2.13 |
| K3 | 清空既有内容（替换而非追加） | `dispatchClipboardKeyCombo(CTRL+A)` 后粘贴 | — | 🟡 |
| K4 | 读取剪贴板文本 | `:1460` `readClipboard`；`:2387` `readClipText`；`hasPrimaryClip` | ⛔ 无命令行途径（§2.12） | ⛔ |
| K5 | 归还（仅在粘贴未被接受时） | `clipboardRestoreSafe = !pasteAccepted`；`restoreClipboardIfOwned` | — | ⛔ 不做还原 |

**K2 是关键**：它不把剪贴板内容读出来给 agent，而是**写进去、发一次粘贴键、确认编辑器消费了**。
agent 全程看不到文本，只需要知道「粘贴成功」。这比「读剪贴板」安全得多，也是它值得采纳的原因。

### L. 常驻与恢复（Droidance 的 sidecar 模型）

Droidance 的 sidecar 是**常驻进程**，被杀会自动拉起。本项目是 Shizuku UserService，生命周期不同。

| # | 能力 | Droidance | 本项目实现 | 状态 |
|---|---|---|---|---|
| L1 | 常驻 sidecar + 自拉起 | `ResidentSidecarProcessCommands.kt`；`ensureResidentChannel`/`supervisorAlive`/`awaitSupervisorRestart` | Shizuku 自己管 | 🔵 由 Shizuku 提供 |
| L2 | **重复 sidecar 检测与清理** | `reconcileDuplicateResidentSidecars`/`residentSidecarPids`/`terminateSpecificResidentSidecarProcesses` | — | 🟡 见 §2.13 |
| L3 | 陈旧/不兼容 sidecar 替换 | `replaceStaleResidentSidecar`/`replaceIncompatibleResidentSidecar`/`isProtocolCompatible` | — | 🟡 见 §2.13 |
| L4 | **协议版本** | `getProtocolVersion` + `isProtocolCompatible` | — | 🟡 见 §2.13 |
| L5 | **binder 交接**（跨进程传 binder） | `SidecarBinderRegistry.kt`/`SidecarBinderHandoff.kt`/`SidecarBinderReceiver.kt` | `bindUserService` 回调 | 🔵 已解决 |
| L6 | 失败时的传输层诊断 | `isBinderTransportFailure`/`markSidecarSuspect`/`readSidecarLog` | `describeError` | 🔶 |
| L7 | **运行时 surface 叠加**（光标/边光/指示器） | `SidecarRuntimeSurface.java`（28KB）：`updateCursor`/`updateEdgeLight`/`updateIndicator`/`markTrustedOverlay`/`bindToDisplayLayerStack` | — | ⛔ 用户可见装饰，本项目无 viewer |
| L8 | 独立显示组的电源组唤醒 | `wakeDisplayGroup`（`OWN_DISPLAY_GROUP` 的组默认 Asleep，不唤醒则注入全被丢弃） | `pokeDisplay` + keep-awake | ✅ 已解决（同结论） |

**L8 与我们已有的结论一致**，只是我们发现它的方式不同：我们从「显示器会睡」倒推，它的注释直接写明
「`OWN_DISPLAY_GROUP` 带来的独立电源组默认是 Asleep，必须由 `wakeDisplayGroup()` 唤醒，否则系统判该
屏 not interactive 并丢弃全部注入触摸」。这条**互相印证**，值得记进 §4。

### 2.8 结构性不适用（复核后只剩这些）

| 能力 | 为什么真的不适用 |
|---|---|
| 悬浮控制层（`Overlay*.kt` ~140KB） | 给**用户**看的 UI；本项目的界面是 CLI + 库 + Hummer app |
| 主屏无障碍读取 | 本能力只读自己创建的屏；读用户主屏是另一个能力 |
| 帧循环/实时预览 | 截图走 `screenops capture`；实时预览是另一个产品形态 |
| OCR（`PhoneOcr.kt`） | 树已经给出文本；OCR 是「树读不到」时的退路 |
| 同意门（`SafetyGate`） | **本轮按要求忽略**；后续可在现有产出上封装 |

### 2.9 命令行**没有**覆盖、可以采纳的（实测过，按价值排序）

先把判据说清楚：**能用 `rish -c '<cmd>'` 做到的，就不列在这里**（见 §2.10）。
下面每一条都实测过「命令行能不能替代」。

| 序 | 能力 | 为什么 CLI 覆盖不了 | 形态 |
|---|---|---|---|
| 1 | **D6 敏感输入脱敏** | 系统没有脱敏命令；`redact` 是**正则文本处理**，而 `sed` 在沙箱里跑不了 `screencap` 的树，且 agent 需要它**在树返回前**完成（否则秘密已经进了模型上下文） | `virtdisp tree` 选项（`--redact`） |
| 2 | **E6 注入验证** | **必须同进程发出一收**：dsh-Go 用 `Presentation` + `onTouchEvent` 回送证明投递。系统没有「验证某次 input 是否落地」的命令，`input` 的返回值只表示请求被接受 | 需新增，见 `InputProbe.kt` |
| 3 | **H5 可中断等待** | `timeout` 命令存在，但 `handler.js` 的等待在 **JS 内部**（`waitForForeground`/`waitForTaskDisplay`/rotate 轮询）。把它挪到 shell 会失去「检查 JS 状态」的能力 | `handler.js` 内部改造 |
| 4 | **H4 反射封装** | 纯代码组织问题，无 CLI 对应面。30 处内联 `getMethod`，每处都要手写 `describeError` 包裹 | `handler.js` 内部 |
| 5 | **A6 画面判定** | `screencap` 能出 PNG，但「判断是否全黑/secure」需要解码像素。没有命令行能做直方图，除非把 PNG 拉回宿主 | 🟡 低优先 |
| 6 | **D5 节点角色判定** | **已被 CLI 覆盖**：`uiautomator dump` 的 XML 本就有 `class` 属性——实测确认 | 🔵 不需要 |
| 7 | **C4 多用户启动** | **已被 CLI 覆盖**：`pm list packages --user 999` 实测可用（生分身 7 个包）。但「在该用户里启动 app」需要 `am start --user`，也已存在 | 🔵 不需要 |

**结论：真正 CLI 覆盖不了、且值得采纳的只有 4 条**（D6 / E6 / H5 / H4），A6 低优先，D5 与 C4 已被 CLI 覆盖。

> H4 与 H5 已完成（见 §2 H 组）。剩下 D6 / E6 / A6 三条为什么现在不做，见 **§2.12**。

### 2.10 已明确不属于本能力的两类

这两类容易被误列成待办，所以单独写清楚。

**① agent 自己就能跑的命令，不该包进库。**
agent 是命令行用户，`rish -c '<cmd>'` 对它和对人一样是一行。把 `pm list packages`
包成 `screenops packages` 不增加任何能力，只增加维护面。**判据**：命令需要宿主侧独有的信息
（如 unique id），或需要组合多条命令并判断结果（如 `tree` 的委托），才值得加子命令。

**② 需要「谁授权、授权到什么程度」的问题，属于上层策略，不属于基建。**
`settings put` 能改什么，是能力；**该不该改**是策略。例如
`enable_freeform_support`：命令已能用（🔵 G8），agent 与用户商量后决定，用户事先授权则 agent 直接操作——
这一层不该固化在本能力里。同理，`SafetyGate` 这类同意门是**在现有产出上再封装**，不是这里的活。

---


### 2.11 为什么 G1（设备凭据注入）不做 —— 三个理由，第一个是硬的

这不是「暂不实现」，是**结构上不该实现**。

**① UserService 跑在 uid 0，读不到 app 的 Keystore。**
实测 `handler.js` 的 ready 日志：`[virtdisp] ready (uid=0)`。而 Keystore 条目绑定到 app 自己的 uid（本机 10419）。
所以「界面存密码 → 特权侧取出注入」这条链**中间必须过 binder 明文**——Keystore 保护的正是「不出域的密钥」，
而这里需要的是必须取出明文的密码，它保护不了。

**② 交付的 CLI 无法区分「上次授权」和「这次自动注入」。**
一旦注入成为一条命令，任何能调用它的 agent 都能触发。代码里看不出「用户三小时前授权过」与「现在自己发起」的差别。

**③ 每次都要用户确认的版本（方案 D）不如直接拉起解锁屏。**
如果用户必须在场，那让他自己解锁就是同一个成本、零额外风险——不需要存密码、不需要 Keystore、不需要新界面。

#### 所以落地的是什么

`wm dismiss-keyguard` + `input keyevent KEYCODE_WAKEUP` 已经是 agent 的一行命令，**不封装**：

```
input keyevent KEYCODE_WAKEUP     # 唤醒
wm dismiss-keyguard               # 无安全锁时收起锁屏（exit 0）
```

设了 PIN 的机器上它们只把输入界面显示出来，不会解锁——**这正是想要的行为**：需要人解锁的机器，就该由人解锁。

**不封装的判据同 §2.10①**：命令不需要宿主侧独有信息，也不需要组合判断，agent 直接跑即可。

### 2.12 剩下三条"为什么现在不做"

§2.9 列的是「命令行覆盖不了、可以采纳」，这三条是其中优先级最低的三个，理由单独写清，
免得每轮重新讨论。

#### D6 敏感输入脱敏 —— 等真正需要时再做

**命令行可行，已验证**：沙箱 rootfs 里有 `sed`（`rootfs/bin/sed` 与 `rootfs/usr/bin/sed` 都存在），
且实测正则能工作：

```
echo 'id=110101199001011234 card=6222021234567890' \
  | sed -E 's/[0-9]{17}[0-9Xx]/[ID]/g; s/[0-9]{13,19}/[CARD]/g'
-> id=[ID] card=[CARD]
```

**为什么现在不做**：脱敏的**正确位置取决于谁看得到树**。如果调用方在 agent 上下文之外
（比如人直接跑 CLI），脱敏没有意义；如果树会进 agent 上下文，那必须在**读取的那一刻**脱敏，
否则明文已经在上下文里了。

这两个前提在本项目里都还没确定——现在加 `--redact` 等于为一个假想的使用方式写代码。
真正需要时的做法很清楚：`virtdisp tree` 加一个选项，或调用方在拿到 XML 后自己 `sed`。

#### E6 注入验证 —— 有意义，但前置条件未到

**实测证据（这条最值得记）**：

```
input -d 0    tap 100 100   -> exit 0
input -d 9999 tap 100 100   -> exit 0     ← 屏不存在，照样 exit 0
```

**`input` 的退出码完全不表示投递成功**。所以「点按是否真的落到屏上」无法用系统命令验证，
dsh-Go 才要用「同进程发一次、再看 View 有没有 `onTouchEvent`」的办法。

**为什么现在不做**：它需要一块一次性屏 + 一个 `Presentation` + 一个自绘 View，
而这三样都要在**能跑 UI 的进程**里。`handler.js` 跑在 uid 0 的 UserService，没有 `App.onCreate`、
`JavaAdapter` 要额外装 loader（D7.8）——代价不小。

只有当我们真的开始怀疑「注入掉了」时才值得付这个代价。目前 187 个测试里所有注入都生效了，
没有观察到的失败。

#### A6 画面判定（黑屏 / secure）—— 需要解码像素，没有工具

**实测**：沙箱 rootfs 里**没有** `convert`/`identify`/`ffmpeg`/`python` 中的任何一个。
系统侧 `screencap -p` 能出 PNG（实测 273KB），但「判断是否全黑」要读像素。

**为什么现在不做**：
- 判断「屏是不是黑的」只在**排查「为什么读不到窗口」**时才需要，不是常规路径
- 真需要时最便宜的路径是**把 PNG 拉回宿主**（`adb pull` 或 agent 自己下载）判，而不是在设备上装图像库
- 我们已经有更好的信号：`tree` 直接告诉你「没有窗口」还是「有窗口但读不到」，这比「画面全黑」
  更精确

### 2.13 命令行**不能**实现、可以采纳的（来自 Droidance）

判据同 §2.9：能用 `rish -c '<cmd>'` 做到的就不列。下面每一条都说明了为什么命令行做不到。

#### 优先级 1 — 会直接造成错误结果

**① J6 `STEAL_TOP_FOCUS_DISABLED` 可能不该开（我们先开着，Droidance 明确说别开）**

它的 `SidecarPlatformCompat.java:33` 注释：

> Do not disable stealing top focus: Android's native IME needs the editor's display to become top
> focused. The viewer IME owner returns focus when hidden.

我们 `handler.js:384` 开了它，理由是「让屏自成一组、给无障碍读」。**这两件事其实是分开的**：
`OWN_DISPLAY_GROUP` 才是「自成一组」，`STEAL_TOP_FOCUS_DISABLED` 只影响焦点抢占。

我们目前用 `LOCAL` IME 策略（`setImePolicy`），所以没暴露这个问题；但**一旦要在虚拟屏上跑需要原生
输入法的场景**（Flutter、WebView 表单、游戏），这会表现为「输入法弹不出来」。这是**未验证的隐患**，
不是已观测的 bug——列为优先级 1 是因为它只在特定 App 上才炸，事后很难归因。

判据：命令行改不了建屏 flag，**只能改代码**。

**② I2 帧新鲜度（`waitForFreshFrame`）：截图路线必须解决的前提**

Droidance 的 `:1254`：

```java
private boolean waitForFreshFrame(long previousFrameAtMs, long timeoutMs) {
    long deadline = SystemClock.elapsedRealtime() + Math.max(timeoutMs, 1L);
    while (SystemClock.elapsedRealtime() < deadline) {
        if (latestFrameAtMs > previousFrameAtMs && isFrameReady()) return true;
        SystemClock.sleep(LIFECYCLE_FRAME_POLL_MS);
    }
    return latestFrameAtMs > previousFrameAtMs && isFrameReady();
}
```

对比我们的 `screenops capture`：`screencap -d <token> -p` 直接出一张图，**不携带「这是第几帧」**。
动作刚发出就截图，可能拿到动作生效前的画面，agent 会据此判断「点了没反应」然后重复点。

命令行做不到，因为 `screencap` 没有「等到新帧」的选项。**这条是纯视觉路线的地基**，也是我们用
`uiautomator` 时感觉不到它存在的原因（读树天然是在读当前状态）。

**③ J1+J2 注入重试与输入证据**

`:2596` `injectInputEventWithRetry` 重试 `INJECT_MAX_ATTEMPTS` 次；`:1717` `noteInputEvidence` 记录
`op / display / path / ok / detail`，`path` 区分 `reflection` 与 `input_cmd`。

为什么命令行做不到：`input -d <id> tap` **无论是否落地都返回 exit 0**（§2.12 已实测，
`input -d 9999 tap` 也是 0）。所以命令行层面根本看不到失败，也就无从重试。

这条和 E6（注入验证）是同一件事的两半：E6 解决「怎么知道成没成」，J1 解决「没成就再试」。
Droidance 的做法值得抄的地方是**它记录了走的哪条路径**——回退发生时能知道为什么。

#### 优先级 2 — 有明确收益，但需要先有场景

**④ I3 像素采样（`captureFreshSample`）**

`:1264` 接受最多 8192 个坐标点，只返回这些点的像素值。用途是「确认某个按钮还在那儿 / 颜色变了没」
而不必传整张图。

命令行做不到（`screencap` 只出整图），但**收益取决于 agent 怎么用**：如果 agent 拿到整张图就能判断，
这层是多余的。等真的出现「传图太贵/太慢」时才值得做。

**⑤ I5 画面指纹 / 变化判定**

`ScreenVisualFingerprint` / `ScreenChangeSignature` / `VirtualSpaceFrameFreshness`。
用途是「这一步有没有改变画面」——比「重新读一遍树逐字段比对」便宜得多。

命令行做不到，但**可以用 `sha256sum` 近似**：截图落盘后算哈希，比对上一步。这已经够回答
「画面变了没」，只是不知道**哪里**变了。所以它是 🟡 而不是必做。

**⑥ K1+K2 剪贴板写入-回读-粘贴**

`:2210` 写剪贴板 → 回读校验指纹 → `KEYCODE_PASTE` 或 `CTRL+V` → `confirmClipboardPasteConsumed`。

**这条推翻了 §2.11 里对剪贴板的否决理由。** 我当时以为它只能是「保存-覆盖-还原用户的剪贴板」，
而它实际是「写进去、发一个粘贴键、确认编辑器消费掉，agent 全程不看内容」。这个设计是安全的。

命令行做不到：`cmd clipboard` 是空的（§2.12 实测），而按键粘贴可以用 `input keyevent`
——**所以半个能力其实命令行有**。缺的是「写入」和「回读确认」，那两半必须走代码。

**⑦ L2+L3+L4 sidecar 生命周期（重复检测、陈旧替换、协议版本）**

`reconcileDuplicateResidentSidecars` / `replaceStaleResidentSidecar` / `isProtocolCompatible`。

我们的等价问题是「Shizuku UserService 起重了 / 版本对不上」，目前没有显式处理。
命令行改不了进程生命周期，只能改 `KeepAliveService`。

**⑧ I8 截图时间戳回传**

`captured_at_ms` / `captured_elapsed_ms` / `frameAtMs` / `frameId`。让 agent 知道「这张图有多旧」。
`screenops capture` 可以拿 `stat -c %Y` 近似文件时间，但那是**落盘时间**不是**帧时间**，两者能差几百 ms。

#### 优先级 3 — 手势补全（E8/E9/E10）

`input` 命令只覆盖了 tap/swipe/keyevent/text 四件。Droidance 有更细的手势原语：

| 它的方法 | 为什么 `input` 做不到 |
|---|---|
| `:419` `longPress(displayId, x, y, durationMs)` | `input` **没有 duration 参数**。长按只能用 `input swipe x y x y <ms>` 假装，但 swipe 的语义是「移动」，某些 App 会区分 |
| `:563` `keyCombo(displayId, keycodes[])` | `input keyevent` 一次一个键，**没有「同时按住」的概念**。`--longpress` 只影响单键 |
| `:430` `touch(...)`（分离的 DOWN/MOVE/UP） | `input` 是封装好的完整手势，**看不到中间状态**。真实拖拽（按住 → 移动 → 松手）需要这个 |

这三条都是真缺口，但**只有在遇到具体 App 时才值得做**：多数界面用 tap/swipe 就够。列在这里是为了下次
遇到「长按无效 / 组合键无效 / 拖拽失败」时知道根因在哪，而不是再去试 `input` 的参数。

#### 2.13.1 优先级 1 的实现方案（含实测）

**① J6 `STEAL_TOP_FOCUS_DISABLED` —— 已做实验，结论是「可以去掉，但不该无条件去掉」**

两个 flag 的语义是分开的，我此前把它们当成一件事：

| flag | 作用 |
|---|---|
| `OWN_FOCUS` (0x4000) | 让该屏维护自己的焦点与触摸模式——**注入能否生效的前提** |
| `STEAL_TOP_FOCUS_DISABLED` (0x10000) | 不让该屏抢 top focus——**保护用户主屏，但会破坏原生 IME** |

**实验**：只在 `createInner` 里去掉 `FLAG_STEAL_TOP_FOCUS_DISABLED`（flags 0x17DC9 → 0x7DC9，
只有 0x10000 那位变化，`OWN_FOCUS` 保留），重新构建安装后：

```
VirtdispTreeTest#aVirtualDisplaysHierarchyIsReadable          -> OK
VirtdispTreeTest#anEmptyDisplaySaysSoInsteadOfReturningBlankXml -> OK
VirtdispTreeTest#packageSelectsTheWindowAndAMissingOneIsRefused -> OK
```

**树读取不受影响**——所以这个 flag 不是「让屏自成一组、给无障碍读」的必要条件（那件事由
`OWN_DISPLAY_GROUP` 完成）。

**但它也不是可以无条件去掉的**：它的作用是「不抢用户主屏焦点」。去掉之后，虚拟屏上的活动可能把用户的
主屏焦点抢走——对一个要求「用户照常用手机」的能力，这是退步。

**方案：按 IME 策略决定，而不是固定值**

```
建屏时：
  if (imePolicy === IME_POLICY_LOCAL) {
      // IME 被限制在虚拟屏内，不需要原生 IME 抢 top focus，保留保护用户的 flag
      flags |= STEAL_TOP_FOCUS_DISABLED
  } else {
      // 需要原生 IME（Flutter / WebView 表单 / 游戏），必须允许 top focus
      // 否则表现为「键盘弹不出来」
      flags &= ~STEAL_TOP_FOCUS_DISABLED
  }
```

`create` 的入参加 `imePolicy`（默认 `LOCAL`），`setImePolicy` 改变策略时**也重建 flags 或重新建屏**——
这是这条改法唯一的代价：**flags 是建屏时的参数，改策略需要重建显示**。

**替代方案（更省事，推荐先做）**：建屏加一个 `--no-focus-steal-block` 选项，默认不开。
需要原生 IME 的调用方显式打开。这样不动默认行为，只把开关暴露出来。

**② I2 帧新鲜度 —— `screencap` 办不到，但有三种便宜的近似**

实测 `screencap` 的全部选项：`-a` / `-h` / `-p` / `-d` / `--hint-for-seamless`。
**没有任何「等到新帧」的选项**，所以 Droidance 那种 `latestFrameAtMs > previousFrameAtMs` 做不到。

三条可行路径，代价递增：

| 做法 | 怎么做 | 代价 | 准确性 |
|---|---|---|---|
| **A. 动作后固定延迟** | `tap` 后 `sleep 300`，再截图 | 0 | 差：慢动画仍会截到旧帧 |
| **B. 连续截两张比对** | 截图 → `sleep 100` → 再截 → 哈希相同则认为稳定 | 两次 screencap（约 400ms） | 好：能确认「画面已停」 |
| **C. 树比对（仅限有树的场景）** | 动作后读树，比较前后文本 | 一次 tree（比截图快） | 最好：还知道变了什么 |

**方案**：`screenops capture` 加 `--settle <ms>` 与 `--stable`：

```
screenops capture --display 0 --settle 300
    # 截图前先等 300ms（方案 A）

screenops capture --display 0 --stable
    # 连截直到两张哈希相同，最多等 2s（方案 B）
```

`--stable` 的实现（纯 shell，不需要新实体）：

```sh
prev=$(screencap | sha256sum)
for i in $(seq 1 20); do
    sleep 100
    cur=$(screencap | sha256sum)
    [ "$cur" = "$prev" ] && break
    prev=$cur
done
```

**为什么这值得做**：agent 的典型循环是「动作 → 截图 → 判断」。没有这个，它会在动画中途截图，
然后认为「点了没反应」并重复点——这是纯视觉路线最常见的错误。

注意 `virtdisp tree` 的情况不同：读树天然是在读当前状态，**不需要这个**。

**③ J1+J2 注入重试与证据 —— 核心是「动作后验证」，`input` 给不了任何信号**

实测（`adb shell sh`）：

```
input -d 9999 tap 100 100   -> exit=0
input keyevent 999999       -> exit=0
input tap -500 -500         -> exit=0
```

**三种不同的失败都返回 0**，所以重试的触发条件在命令行层面根本不存在。

**方案：把「验证」从注入里拆出来，做成一个组合命令**

Droidance 的重试是「`injectInputEvent` 返回 false 就重试」，那需要动到反射层。我们只有 `input` 命令，
所以正确做法不是照抄重试，而是**验证后决定要不要重试**：

```
screenops act --display <id> [--expect-change] <action...>
```

语义：执行动作 → 等待画面/树稳定 → 比对前后 → 返回 `{ok, changed, before, after}`。
`--expect-change` 时若 `changed=false` 则返回非零并建议重试。

**为什么这样比照抄重试更好**：`input` 的 exit 0 不可信，重试没有依据；而「画面变了没」是**可观测的**，
它同时回答了 E6（注入验证）和 J1（重试依据）。两个问题一个答案。

**代价**：每次动作多一次读取（截图约 200ms，读树约 100ms）。所以应该是**可选**的，
默认不验证，只有在 agent 怀疑注入不稳定时打开。

#### 2.13.2 优先级 3 的结论：**大部分不用写代码，已有原生命令**

这一节的判断在我实测后**大部分被推翻**。`input` 的内置子命令比我以为的多：

```
text <string>
keyevent [--longpress|--duration <ms>] [--doubletap] [--async] [--delay <ms>] <key> ...
tap <x> <y>
swipe <x1> <y1> <x2> <y2> [duration(ms)]
draganddrop <x1> <y1> <x2> <y2> [duration(ms)]
motionevent <DOWN|UP|MOVE|CANCEL> <x> <y>
keycombination [-t duration(ms)] <key1> <key2> ...
scroll [--axis <name>,<value>] ...
```

逐项对照：

| 能力 | 原生命令 | 结论 |
|---|---|---|
| E7 双击（触摸） | `tap` 连发两次 | 🔵 已有 |
| E7 双击（按键） | `keyevent --doubletap <key>` | 🔵 已有 |
| E9 组合键 | **`keycombination -t <ms> <key1> <key2>...`** | 🔵 **已有，我此前说没有是错的** |
| E10 分离触摸 | **`motionevent DOWN/MOVE/UP/CANCEL x y`** | 🔵 **已有** |
| 拖拽 | **`draganddrop x1 y1 x2 y2 [ms]`** | 🔵 **已有** |
| 滚动 | **`scroll --axis VSCROLL,2`** | 🔵 **已有** |
| E8 长按（触摸） | **无**：`tap <x> <y>` 只有两个参数 | 🟡 唯一真缺口 |

**E8 长按为什么是真缺口**：`input` 的权威帮助（`input 2>&1`）写明 `tap <x> <y>`，**没有 duration**。
我实测 `input tap 500 500 1000` 返回 0，但那是**多余参数被静默忽略**——不是它接受时长。
（对照组：`input tap --bogus 500 500` 会抛 `IllegalArgumentException`，说明它确实会校验参数，
只是多余的位置参数没校验。）

所以长按只能：
- `input swipe x y x y <ms>` —— 原地滑，语义是「按住不动」，多数场景可用
- `input draganddrop x y x y <ms>` —— 同上，但走拖拽路径
- `motionevent DOWN` → `sleep <ms>` → `motionevent UP` —— **最接近真长按，且状态可控**

**方案**：`screenops longpress --display <id> <x> <y> [--ms 800]`，内部用
`motionevent DOWN` + `sleep` + `motionevent UP` 实现。

**已实测可行**（这是本来标为「关键未知」的那一点）：桌面空白处长按的对照实验——

```
tap 540 1500                          -> 界面 hash 不变（普通点击，桌面无响应）
motionevent DOWN 540 1500
sleep 1.2
motionevent UP 540 1500                -> 节点数 36 -> 63，长按菜单弹出
```

**`motionevent` 的手势状态跨进程保持**，所以三次独立的 `input` 调用能构成一个长按。
不需要新实体，也不需要把三条命令塞进同一个 shell 会话（虽然那样更快）。

实现只需把 `--ms` 转成 `sleep`：

```sh
run_rish "input -d $LOGICAL motionevent DOWN $x $y"
sleep "$(awk -v m=$MS 'BEGIN{printf "%.2f", m/1000}')"
run_rish "input -d $LOGICAL motionevent UP $x $y"
```

**其余不用做**：E7/E9/E10 与拖拽/滚动，agent 直接写 `input` 命令即可，加子命令不增加能力
（同 §2.10 的判据）。

#### 2.13.3 K1+K2 剪贴板：做成独立 Rhino app + CLI（设计）

**为什么它必须是独立 app，不能进 `screenops`**

`screenops` 是纯 shell 脚本，靠 `rish -c` 跑命令。剪贴板需要的三件事它一件也做不到：
`setPrimaryClip`、回读、以及「等回读匹配」（要轮询）。而 `cmd clipboard` 是空的（§2.12 实测）。

所以它是一个 **Rhino app**，跑在自己的 UserService 里（Droidance 的 sidecar 也是这么做的：
`resolveContext().getSystemService(CLIPBOARD_SERVICE)`，root 身份可写）。

**关键设计：agent 永远看不到剪贴板内容**

这是 Droidance 的做法，也是这条能力值得做的全部理由：

```
用户/agent 提供文本  ->  写进剪贴板  ->  回读校验指纹  ->  发粘贴键  ->  确认编辑器消费
                                                              │
                                         agent 只拿到 {"ok":true,"pasted":true}
```

对比「读剪贴板」：那会把用户可能复制的密码、验证码送进模型上下文。**永不读**是安全边界，不是优化。

**能力清单**

| op | 语义 | agent 能看到 |
|---|---|---|
| `put` | 写入文本，回读校验指纹，返回是否写入成功 | `{ok, bytes, confirmed}` |
| `paste` | 对**当前焦点编辑器**发一次粘贴，确认被消费 | `{ok, pasted, consumed}` |
| `putPaste` | 上面两步合成一次，最常用 | `{ok, confirmed, pasted}` |
| `replace` | 先 `CTRL+A` 再粘贴（替换而非追加） | `{ok, selected, pasted}` |
| `status` | 剪贴板是否可写、是否由本 app 持有 | `{writable, owned, bytes}` |

**没有 `get`**。这是刻意的，写进 app 的 `polyapp.json` 说明里。

**实现要点（从 Droidance 抄，都是踩过的坑）**

1. **回读要等，不能立刻读**。`setPrimaryClip` 到系统生效之间有延迟，Droidance 用
   `TEXT_CLIPBOARD_HANDOFF_MS = 350L` 轮询等待（`:81`）。立刻读会拿到旧值，于是误判写入失败。

2. **校验用指纹，不比对全文**。`ClipboardTextVerifier.matches` / `fingerprint`。理由：全文比对
   会把内容带进日志和异常消息。

3. **写失败时回读会拿到旧值 → 匹配失败 → 不盲粘**。这是它的安全兜底（`:2429` 注释）：
   写异常被 catch 后不是直接返回失败，而是**让回读去发现**，这样「写成功但内容不对」也能拦住。

4. **粘贴有两条路**：`KEYCODE_PASTE`（API 24+ 的专用键）与 `CTRL+V`。Droidance 两者都实现，
   按 `method` 参数选（`:2235`）。优先 `KEYCODE_PASTE`，回退 `CTRL+V`。

5. **只在粘贴未被接受时才考虑归还**（`clipboardRestoreSafe = !pasteAccepted`）。粘贴成功就**不还原**
   ——还原会和用户的下一次复制竞争。

**CLI 形态**

沿用 `screenops` / `virtdisp` 的约定（`--help` 走 stdout、LF 行尾、JSON 输出）：

```
clipboard put     <text>             写入并校验
clipboard paste   [--display <id>]   对焦点编辑器粘贴
clipboard putpaste <text> [--display <id>]
clipboard replace <text> [--display <id>]
clipboard status
```

**与 `screenops` 的分工**：`clipboard` 只管**写与粘贴**，不碰屏上别的东西；需要「粘贴到某个具体输入框」
时由 agent 自己先 `screenops tap` 聚焦，再 `clipboard paste`。这样两个 app 都不需要知道对方的显示 id 语义。

**成本**：一个 Rhino app（`rhinoapp-src/clipboard/`），约 200-300 行 JS + 一个 `handler.js` 变体。
不需要改 Kotlin——`KeepAliveService` 已经能起任意 UserService 脚本。

**风险与边界**：
- Android 10+ 限制后台应用读剪贴板，但**写**不受限；我们的进程是 uid 0，更不受限
- `KEYCODE_PASTE` 需要 API 24+（本项目 minSdk 26，满足）
- **用户可能同时复制别的**：这是固有竞态，只能靠「写完立刻粘贴」缩短窗口

#### 2.13.4 实现完成后的实测结果（推翻了设计里的一个假设）

四项都实现了，逐项在真机上验证过。**剪贴板的核心假设是错的**，其余三项成立。

**① `screenops longpress` —— 成立**

`motionevent` 的手势状态确实跨进程保持。实测（桌面空白处，`--long-ms 1200`）：

```
tap 540 1500                              -> 节点数 36 -> 36（无反应）
motionevent DOWN 540 1500 + 1.2s + UP     -> 节点数 36 -> 63（长按菜单弹出）
```

**与 `screenops longpress` 的差别**：CLI 走 `rish -c`，而 rish bridge 要求 shizuku app **在前台**
（实测：app 退到后台后报 `no reply within 20s — the shizuku app is probably backgrounded`）。
所以这个子命令在 shizuku app 被后台化时会报 126。这不是实现缺陷，是 rish 的已知行为，
`screenops` 的其它命令同样受影响。

**② `capture --stable` —— 成立**

纯 shell 实现，实测一轮就稳定（`attempts=1`，202KB）：
连截 → 比 md5 → 相同即停，最多 20 轮 × 100ms。

**③ `virtdisp --no-focus-steal-block` —— 成立**

flags 从 `0x17DC9` 变为 `0x7DC9`（只有 `0x10000` 那一位变化），`VirtdispTreeTest` 6/6 通过。
默认仍保留该 flag，需要原生 IME 时显式传。

**④ `clipboard` app —— 写入成立，回读被平台拒绝**

这是唯一推翻了设计的地方。实测（vivo V2329A / API 36）：

```
service: available
writable: yes          <- setPrimaryClip 成功
verified: no           <- getPrimaryClip 被拒
```

异常原文（两次不同的位置）：

```
SecurityException: Unable to find app for caller
  android.app.IApplicationThread$Stub$Proxy@... (pid=...) when getting primary clip

SecurityException: Unable to find app for caller
  ... when getting content provider settings
```

**根因**：`getPrimaryClip` 要求调用方是**在 AMS 注册的 app 进程**，系统才能把这次读归因到某个
有 activity 的 uid。`app_process` 起的 UserService 有 Context、有 Binder，**但不在 AMS 注册**，
所以无论 uid 0 都会被拒。

**这否定了 Droidance 那套「写 → 回读校验 → 粘贴」的可行性**——它的 sidecar 也是 `app_process` 起的，
按理同样会被拒。可能它的路径不同（内置 ADB 的 shell 通道），但在这台机器上我们复现不出来。

**所以能力退化为「只写不验」**：`put` 返回 `{ok:true, wrote:true, confirmed:false}`，
`paste` 正常发键。调用方必须知道 `confirmed:false` 意味着「写进去了但没验证」，
而不是「写失败了」——这两个结论的后续动作完全不同。

**要真正做到验证**，读必须发生在 **app 自己的进程**（已注册），意味着内容要跨进程传递——
那是另一个设计，威胁模型也不同（app 进程能读到用户剪贴板）。值得做与否取决于是否真的需要验证。

#### 2.13.5 剪贴板读取：能不能在 Shizuku 起的 app_process 里做？

**不能，而且原因不是 uid、不是 SELinux、也不是 Shizuku 权限——是 AMS 里没有这个进程。**

这一节把根因钉死，因为「加个权限就行」是最容易走错的岔路。

**证据链**

`handler.js` 现在会打出自己的完整身份（`/proc/self/attr/current`）：

```
[clipboard] ready (uid=0 pid=21832 selinux=u:r:su:s0)
```

`u:r:su:s0` 与 `rish` 完全相同——所以**特权身份没有问题**。但：

| 进程 | pid | `dumpsys activity processes` 提及次数 |
|---|---|---|
| UserService | 21832 | **0** |
| app 主进程 | 21779 | **8** |

而拒绝的原文是：

```
SecurityException: Unable to find app for caller
  android.app.IApplicationThread$Stub$Proxy@... (pid=21832) when getting primary clip
```

「Unable to find app for caller」的字面意思就是「查不到这个 pid 对应的 app」。AMS 的进程表里没有它，
所以系统无法把这次读归因到任何应用——**这跟 uid 0 能做什么无关**。

**为什么补不上**

`ClipboardService.getPrimaryClip` 的调用链是：

```
1. Binder.getCallingUid()                      -> 0，通过
2. AppOpsManager 检查 READ_CLIPBOARD           -> uid 0 通常通过
3. clipSource = getClipSource(callingPid)      -> AMS 查进程表，失败
```

第 3 步要求 `callingPid` 在 AMS 的 `mProcessList` 里。要进入那张表，进程必须走
`attachApplication(IApplicationThread)`——而 `IApplicationThread` 是一个 Binder 句柄，由
zygote fork 出的 app 进程在启动时创建并交给 AMS。`app_process` 起一个 Java 进程**不会**
创建它，也无法凭空构造（它是 `ApplicationThread` 的私有实现）。

所以「在 Shizuku 的 app_process 里做剪贴板验证」这条路**在结构上就是不通的**，
不是差一个 flag 或一条 `pm grant`。

**那什么情况下能验证**

只有剪贴板读发生在**已注册的 app 进程**里才行。本项目里就是主进程（`HummerPageActivity` /
`ScriptedActivity` 跑的那个，pid 21779）。

代价与之前的判断相反，值得算清楚：

| 方案 | 谁读剪贴板 | 内容是否离开剪贴板 |
|---|---|---|
| 现在（app_process） | 读不了 | — |
| **主进程读，主进程粘贴** | app 自己 | **否**（内容从不经过特权进程） |
| 主进程读 → 传给 app_process → 那里粘贴 | app 自己 + 特权进程 | **是**（明文过 binder） |

第二行是**比原设计更好**的形态：既然主进程能读，就让主进程读、主进程验、主进程发粘贴键——
**根本不需要特权进程参与**。唯一约束是主进程要在前台（或至少活着），而这对「agent 操作自己的屏幕」
本来就是常态。

**所以正确的下一步不是「让 app_process 能读」，而是「把剪贴板逻辑移进主进程」**：

- `clipboard` app 的 `index.js`（主进程）直接用 `Packages.android.content.ClipboardManager`
- 不需要 `host/handler.js`，不需要 UserService，不需要 socket bridge
- 验证天然可用（`getPrimaryClip` 在主进程里通过）
- 代价：只有当 app 处于前台时才能用；后台被冻结时读不到

这条比现在的实现**更简单也更安全**，是这次排查最值得记的结论。

**已按这个方向重写并验证**（`clipboard` app 现在是纯主进程实现，`host/handler.js` 已删除）：

```
service: available
writable: yes
verified: yes (read-back matched)     <- 回读成功
fingerprint: 0c383297:29
```

第一次启动时 `verified: no`，因为页面还没有窗口焦点——这不是失败，是 Android 的规则：

```
Denying clipboard access to io.github.wangmuy.polyquine,
  application is not in focus nor is it a system service for user 0
```

所以 `readText` 之前先查 `hasWindowFocus()`，失败时返回 `needsFocus:true` 而不是含糊的
「验证失败」。获得焦点后（点一次页面即可）验证立刻成功。

这是改写前的对照（同一 app、同一设备、同一时刻，两条路并存时界面同时显示两行）：

```
read: OK (items=1 hasText=true)     <- 主进程（ScriptedActivity 所在进程）读成功
service: available
writable: yes                       <- 特权进程 setPrimaryClip 成功
verified: no                        <- 特权进程 getPrimaryClip 被拒
```

主进程的探针在 `clipboard/index.js` 的 `probeMainProcessRead()`，它只报告「有几个 item、有没有文本」，
**不打印内容**——这条规则在整个能力里不破例。

#### 2.13.6 CLI 通信方式：为什么保留 socket，不改成 provider call

这是一次完整的调研，结论是**保持现状**。记录理由，因为「provider call 更简单」这个判断在
数据上是对的，但在需求上不成立。

**provider call 的实测数据（都验过）**

| 项 | 结果 |
|---|---|
| 沙箱内可用 | ✅ 但**需要 `androidCommands` 开关打开** |
| Android shell 内可用 | ✅ 无需开关 |
| 返回可解析 | ✅ `Bundle[{value=<JSON>}]`，剥前后缀即可；7/7 边界用例通过（含 `{"c":"}]"}`） |
| 大数据 | ✅ 实测 **1,000,000 字符返回成功**，1,100,000 失败（Binder ≈ 1MB） |
| 输入上限 | ⚠️ `execve` ARG_MAX ≈ 128KB（shell 层），命令 JSON < 1KB 远够 |
| 解释器依赖 | ✅ 无 |

**它更简单**：省掉 bridge 守护线程、descriptor 文件、perl 依赖，还顺带支持 Android shell。

**为什么仍然不用**

需求里有一条更高优先：**沙盒要能在关闭 Android 命令的情况下运行**（加强限制）。

实测这条是硬性的——`content` 是 shell 脚本：

```sh
#!/system/bin/sh
export CLASSPATH=/system/framework/content.jar
exec app_process /system/bin com.android.commands.content.Content "$@"
```

`app_process` 是**相对路径调用**，所以：

| 调用方式 | 结果 |
|---|---|
| `content call ...`（PATH 含 `/system/bin`） | ✅ |
| `/system/bin/content call ...`（PATH 无 `/system/bin`） | ❌ `app_process: inaccessible or not found` |

**绝对路径救不了它**，因为失败发生在脚本内部。所以 provider call 要求 PATH 含 `/system/bin`
—— 但真正决定性的关卡是权限，见下面「三条通道的最终定位」。

socket 没有这个问题：它是 proot 内部的一个 unix socket，只需要 `/usr/bin/perl`
（`perl-base` 是 Debian 的 `Essential: yes` 包，任何 slim 镜像都带），**完全不碰 `/system/bin`**。

**顺带修掉的一个真实故障**

在验证「沙箱内能否 `content call`」时先失败过一次：

```
CANNOT LINK EXECUTABLE "app_process": library "libnativeloader.so" not found
```

库其实**存在**（`/system/art/lib64/`、`/apex/com.android.art/lib64/` 都在，proot 内可读）。
真正原因是 `/linkerconfig/` 目录存在但**为空**——linker 拿不到搜索路径，于是找不到自认为存在的库。

这个故事的意义：**`/linkerconfig` 缺失不只是「两条 warning」**，它会让所有 `app_process` 类工具
直接不可用。`ProotRuntime.ensureLinkerConfigDir` 已经会复制并 bind，所以只影响手工调
`proot` 二进制的场景（我第一次测就是这样绕过了它）。

**三条通道的最终定位**

| 通道 | 用途 | 前置条件 |
|---|---|---|
| **socket + perl** | **不需要任何特权的通道**（沙箱内） | app 存活、perl（rootfs 自带） |
| **provider call（经 `rish`）** | 请求/响应型能力的首选，无常驻进程 | **`rish` 已授权**（见下） |
| `rish -c` | 需要特权的操作（`am startservice`、`appops`） | Shizuku 可用 |

**修正：provider call 在沙盒内是能用的，但必须经 `rish`**

上面那条「`androidCommands=true` 是前提」只对了一半，而且当年写的「未实现」是错的。实测：

```sh
# app uid（沙箱内直接跑）—— 被拒绝
content call --uri content://…/dexify/call --method list --extra app:s:dexify
# SecurityException: Permission Denial: Do not have permission in call
#   getContentProviderExternal() from pid=…, uid=10426 requires
#   android.permission.ACCESS_CONTENT_PROVIDERS_EXTERNALLY      ← prot=signature

# 同一个命令经 rish（uid 0）—— 成功
rish -c 'content call --uri content://…/dexify/call --method list --extra app:s:dexify'
# Result: Bundle[{value={"ok":true,"files":[]}}]
```

两个关卡叠加，只解决第一个没用：

1. `content` 是 shell 脚本、内部相对调 `app_process` → PATH 要有 `/system/bin`
2. `getContentProviderExternal()` 要 `ACCESS_CONTENT_PROVIDERS_EXTERNALLY`（**签名级**）→ **app uid 永远不满足**

所以决定性条件是 **uid 0**，不是「Android 命令」开关。`rish` 顺带解决第一个关卡（它自己就走
`/system/bin`）。

也因此 **socket 要保留**：它不需要任何特权，`rish` 未授权时它是唯一通道。现在的 CLI 是
「provider 优先、socket 兜底」，`SCREENOPS_TRANSPORT=socket` / `CLIPBOARD_TRANSPORT=socket` /
`WEBVIEWS_TRANSPORT=content|socket` 可强制。

**perl 替换 python3 是这轮唯一的实际改动**：三个 CLI 的 `send_request` 全部换成
`perl -MIO::Socket::UNIX`，并加 `find_perl()`（沙箱的 PATH 是 Android 路径，没有 `/usr/bin`，
所以必须用绝对路径）。改完后 `virtdisp list` / `create` 首次端到端跑通。

#### 2.13.7 `ScriptedProvider` 的两处修复（provider call 现在真的能用）

它原本**不可用**：`onCreate` 读 manifest meta-data 取脚本名，`fromManifest` 读的又是
**application 级** meta-data，所以 provider 自己的 `<meta-data>` 不生效；没有 meta-data 时直接
`return false`，provider 根本不工作。即使配好了，`executor.load(name)` 走的是 `assets/dsh/` 路径，
**拿不到 app 的 `lib/` 与 `dependencies`**。

两处都修了：

**① app 按请求路由，不再固定于 manifest**

```
content://<pkg>.scripted/<app>/...                    -> app = <app>，脚本 = provider.js
content://<pkg>.scripted --method X --extra app:s:<app>  -> call() 没有 uri，用 extras
```

`call()` **签名里没有 uri**，所以 app 名只能走 `extras`。这是它此前只能服务单一脚本的根本原因。

**② 走 `loadAppScript`，不再走 assets**

和 `ScriptedActivity` / `ScriptedService` 同一条链：只有 app 目录路径会求值 `lib/`，从 assets 加载
会静默丢掉它们，症状是「明明在磁盘上的全局变量报 ReferenceError」。

**实测（真机）**

```
--extra app:s:virtdisp  -> {"ok":false,"message":"Shizuku permission is not granted"}
--method nosuchop       -> {"ok":false,"message":"unknown method: nosuchop"}
无 app                  -> null（并在日志里说需要 --extra app:s:<app>）
```

第一条说明脚本**加载成功且执行了**（返回的是 `Virtdisp.list` 的业务结果，不是加载错误）。

`virtdisp/provider.js` 是配套的 RPC shim：一个 method 进，一个 JSON 出，包在
`Bundle[{value=<json>}]` 里——调用方剥固定前缀和固定两字符后缀即可。

**但它仍不是 CLI 的主通道**，理由见 §2.13.6：`content` 需要 `androidCommands` 开关。provider call 的
价值在**沙箱外**（`adb shell`、其他 app），那里没有这个限制。

#### 2.13.8 实测发现：`preview` 的 Service 看不到面板建的屏（架构约束）

完整点击测试暴露了一个**结构性问题**，不是实现 bug：

```
startPreview -> {"ok":false,"message":"Error: display 5 is not owned by this capability (owned: 0)"}
```

`foreground ok` 说明 Service 起来了；`(owned: 0)` 说明 `Virtdisp.list` **成功返回但列表为空**。

**根因**：`UserServiceBinder.byTag` 是**进程内**的 `ConcurrentHashMap`，所以 `ScriptedActivity`
（面板）与 `ScriptedService`（悬浮窗）**各自绑定自己的 UserService 进程**。虚拟屏属于创建它的那个
特权进程的 `owned` map，另一个进程自然看不到。

这不是能靠重试解决的——重试只是把「还连上」和「连上了但空的」区分开（加上重试后错误信息从
`not owned by this capability` 变成 `not owned by this capability (owned: 0)`，正是这个区分）。

**三条可行方向**

| 方案 | 做法 | 代价 |
|---|---|---|
| **A. Service 自己建屏** | `preview` 改成「在 Service 进程里 create + 显示 + 由一个 id 引用」 | 屏的生命周期绑到 Service，面板管不了 |
| **B. 主进程持窗** | 悬浮窗由 Activity 的进程建（`WindowManager` 是 app 级），Service 只做保活 | 需要 Activity 存活，或改成前台 Activity |
| **C. 单进程承载** | 面板与预览放在同一个 Activity 里（预览作为页面内嵌 `ImageView`，不是悬浮窗） | 放弃「不夺屏」 |

**A 最符合「不夺屏」的目标**：`virtdisp preview` 的语义变成「让 Service 拥有一块屏并显示它」，
与面板解耦。`frame` op 同理——由 Service 自己那个 UserService 提供，天然一致。

**本轮已修的相关问题**（保留）：`Virtdisp.preview()` / `frame()` 用了不存在的 `invoke()`，
应为 `call()`——那是一次真实的 `ReferenceError`，实测报错：
`preview failed: ReferenceError: "invoke" 未定义。`

#### 2.13.9 `am startservice --es` 传不了 boolean

`preview --stop` 一开始点了之后**反而新建了一块屏**。逐层查下来是两个独立的错：

**① 调用方签名漂移**

`Virtdisp.preview` 从 `(ctx, id, opts)` 改成 `(ctx, opts)`（方案 A 之后不再有 id，因为 Service 自己建屏），
但 `provider.js` 还在传三个参数：

```javascript
Virtdisp.preview(ctx, opts.id, opts)   // opts.id 是 undefined，被当成 opts 吃掉
```

于是 `stop` 整个丢失。诊断靠打印 handler 收到的原始负载：

```
args={"stop":true}  parsed.stop=true  typeof=boolean  truthy=YES
```

—— 面板这一侧是对的，问题在 provider 那一侧。**同一个字段有两条入口时，两条都要改**。

**② `--es` 只能传 String，`getBooleanExtra` 读不到**

`am startservice --es preview_stop 1` 存进去的是**字符串** `"1"`，而
`intent.getBooleanExtra("preview_stop", false)` 只认 Boolean 类型，**返回默认值 false**。
所以 stop 请求被当成「开始预览」，每次都多建一块屏。

修法：先按字符串读，再回退到 boolean：

```javascript
var stopRaw = intent.getStringExtra("preview_stop");
if (stopRaw != null && String(stopRaw).length > 0 &&
    String(stopRaw) !== "false" && String(stopRaw) !== "0") stop = true;
else stop = intent.getBooleanExtra("preview_stop", false);
```

这条对所有用 `am` 传 extra 的脚本都成立：**`--es` 出来的一定是 String**，要 boolean 得自己在脚本里
用 `getStringExtra` 判，或者传 `--ez`（`am` 确实支持 `--ez`，但 `getBooleanExtra` 也认它）。

#### 2.13.10 帧轮询的 `TimerTask` 不能多包一层（这次真崩了）

```javascript
mTimer.schedule(new java.util.TimerTask(new JavaAdapter(java.util.TimerTask, {
    run: function () { tick(); },
})), 0, 200);
```

`JavaAdapter` 产出的对象**本身就是** `TimerTask`，再 `new java.util.TimerTask(...)` 包一层，内层 `run`
就永远不可达，定时器线程在 `ScriptRuntime.toString` 里崩掉：

```
AndroidRuntime: at org.mozilla.javascript.ScriptRuntime.toString(ScriptRuntime.java:1038)
                at adapter2.run(Unknown Source:21)
                at java.util.TimerThread.run(Timer.java:577)
```

正确写法：

```javascript
mTimer.schedule(new JavaAdapter(java.util.TimerTask, {
    run: function () { tick(); },
}), 0, 200);
```

AGENTS.md 的 D7.8 早就记了这条（`TimerTask` 不能多包一层），但它在那里是**静默无效**；这里因为
`tick()` 里要拼日志字符串，变成了**崩溃**。同一个错误，两种症状 —— 说明「记下了」不等于「不再犯」。

#### 2.13.11 主线程上等待 bind 会 ANR —— 点开 virtdisp 黑屏闪退的根因

现象：从首页点 virtdisp 的 **Load**，黑屏一两秒后回到桌面。

`dumpsys` 与 logcat 给的证据：

```
17:47:50.347 START ScriptedActivity
17:47:50.670 ScriptExecutor: loaded script .../virtdisp/index.js     ← 脚本加载成功
17:47:55.409 ActivityManager: Collecting stacks for pid 1915 into temp_anr_...
17:47:58.900 Zygote: Process 1915 exited due to signal 9 (Killed)
```

**不是崩溃，是 ANR 被系统杀掉。** 而 `am start` 直接启动同一个 Activity 却完全正常 —— 差别在于
`onCreate` 里做了什么。

根因是上一轮给 `call()` 加的 bind 等待：

```javascript
while (service == null && Date.now() < waitUntil) { Thread.sleep(150); service = ensureBound(ctx); }
```

`onServiceConnected` 的回调**投递在主线程**，而 `index.js` 的 `onCreate` 也在主线程。在那里 sleep：

- 不让出线程 → 回调永远排队 → 6 秒白等
- 期间没有一帧 → 系统判 ANR → `signal 9`

更糟的是 `onCreate` 连着调 `list` 和 `tasks`，**各等 6 秒**，累计 12 秒。

讽刺的是这个函数的注释里我自己写过「it never waits here, because the thread that would wait is
the one `onServiceConnected` needs」—— 然后我还是加了等待。

**修法**

```javascript
function onMainThread() {
    return java.lang.Thread.currentThread() === android.os.Looper.getMainLooper().getThread();
}
// 只在非主线程等待；主线程直接返回 retry:true
if (service == null && shizukuReady() && !onMainThread()) { /* wait */ }
```

主线程的美术是**异步重试**，不是等待：`reloadUntilReady()` 用 `Handler.postDelayed` 每 600ms 再问一次
（最多 12 次），每次尝试之间线程回到 looper，回调就有机会跑。

实测：从点击到面板就绪 **3.8 秒**，`temp_anr` 计数 **0**，前台始终是 `ScriptedActivity`。

**通用结论**：任何会在主线程被调用的脚本 API，都**不能在里面 sleep 等异步回调**。要么判断
`onMainThread()`，要么把重试交给调用方用 `postDelayed`。`Rhino` 的 `Thread.sleep` 不会让出
Android 的 looper —— 它只是把线程占住。

#### 2.13.12 preview 黑屏闪退的四个独立原因

「点 PREVIEW 出现黑色浮窗，随后消失」。逐层查下来是**四件互不相关的事**同时坏着，只修一件都看不到画面。

**① `ScriptedService.onCreate` 在拿到脚本名前 `stopSelf()`（Service 8ms 就被销毁）**

`onCreate` 拿不到 Intent（Intent 到 `onStartCommand` 才来），所以用 `--es extra_script` 启动的服务在
`onCreate` 里查不到脚本名，走了 `stopSelf()`：

```
18:27:36.767 setServiceForeground id=30308   <- startForeground 成功
18:27:36.775 preview stopped                 <- 8ms 后已在销毁
18:27:36.776 service destroyed
18:27:36.940 created display 191             <- 后台线程比 Service 活得久
```

日志看起来每一步都成功，实际上 Service 已死、副作用全成孤儿。修法：`onCreate` 只加载 manifest
能命名的脚本，**查不到就等 `onStartCommand`**（`switchScriptIfRequested` 会加载并补调 `onCreate` 回调）。

**② `Service.runOnUiThread` 在 Rhino 里不可达**

```
frame tick failed: TypeError: 找不到函数 runOnUiThread。
```

`addView` 和 `setImageBitmap` 都要主线程，而 `runOnUiThread` 在 Rhino 的 `Service` 包装上找不到 ——
`catch` 把它吞成「帧失败」，窗口一直显示占位色。改用
`new android.os.Handler(android.os.Looper.getMainLooper()).post(...)`。

**顺带**：后台线程直接 `addView` 会抛
`Can't create handler inside thread Thread[Thread-2,5] that has not called Looper.prepare()`。
所以工作是**按线程边界切开**的：等 bind / 等窗口在后台线程，`addView` 回主线程。

**③ Service 建了空屏，面板在别处 launch 了应用**

方案 A 下 Service 自己建屏，但如果只建屏不 launch，就是一块纯色屏 —— 用户看到的就是「全黑」。
判据很直接：`screencap -d <uniqueId>` 只有 **6358 字节**（纯色）。修好后是 **148704 字节**。

修法：面板把该屏上正在运行的 `package` 一起传下去（`mTasks` 里按 `displayId` 找），Service 建屏后
自己 `launch`。

**④ 帧轮询在 Timer 线程上重叠**

`tick()` 每 200ms 一次，而 `Virtdisp.frame` 会走 `call()` —— 在后台线程它**会等 bind 最多 6 秒**。
于是 Timer 线程堆积，服务被 ANR 判定（`Last ANR service: ServiceRecord{.../.ScriptedService}`）。
修法：单帧在飞（`mTicking` 标志）+ 间隔 500ms。

**验证（真机）**

```
service created; Virtdisp=present
foreground ok
created display 199 for preview
launched ai.openclaw.app on 199
posting attachOverlay for 199
attachOverlay running for 199
overlay added for display 199 at 594x1056
```

20 秒观测：`window=2`、帧错误 0、该屏截图 **148704 字节**、浮窗**不夺焦点**（`fl=NOT_FOCUSABLE`）。

**一个仍然存在的限制**：`launch` 的首选路径 `cmd activity start-activity --display` 和
`am start --display` 在这台 ROM 上都抛 `SecurityException: Permission Denial ... launchDisplayId=N`
（`SafeActivityOptions.checkPermissions`），**root 也不例外**。所以实际走的是 `pending-intent`，
它有时会「报成功但零窗口」。`launch` 现在用 `waitForDisplayWindow` 查该屏的**窗口数**而不是任务数
（任务数会骗人：有 task 无 window），但仍然无法保证。

#### 2.13.13 preview 浮窗：控制条、拖动、点击透传

浮窗原来只是一个 `ImageView`，所以既不能移动、也不能让触摸落到里面的应用。现在是一个容器：

```
[ display 236 · direct             pass  X ]   <- 控制条（固定高度 32dp）
[                 画面                    ]   <- ImageView，FIT_XY
```

**两条拖动规则（按使用场景分）**

| 模式 | 画面 | 控制条 |
|---|---|---|
| **direct**（默认） | 可拖 | 可拖 |
| **pass-through** | 不拖，触摸交给下层应用 | 可拖 |

理由：直接模式下没有别的东西需要那次触摸，所以整窗都能拖；透传模式下画面属于里面的应用，
只能用控制条移动。

**透传不能用 `FLAG_NOT_TOUCHABLE`（这是第一版的错）**

那个 flag 作用于**整个窗口**，于是「pass」一按，控制条也不可点了 —— 窗口变成砖头，再也关不掉。
实测一次就复现。正确做法是让**画面**放弃触摸（`onTouch` 返回 `false` + `setClickable(false)`），
窗口 flag 保持不含 `NOT_TOUCHABLE`，并显式清掉旧版本留下的位。

**三个顺序陷阱，每一个都让功能静默失效**

1. **`setPictureDrag` 必须在 `mOverlayView` 赋值之后调用**。放在之前时它 `return` 早退，
   listener 从未装上 —— 表现是「控制条能拖、画面不能」，日志里一行错误都没有。
2. **容器永远不能 `setClickable(true)`**。可点的容器会**拦截**画面拒绝掉的触摸，于是透传模式
   下控制条也拖不动了（实测：一开透传，窗口就动不了）。
3. **控制条的 label 也要装拖动**。它带 `weight=1` 占满弹性空间，不装 listener 时能拖的只剩
   两个按钮之间几个像素 —— 用户看到的就是「控制条拖不动」。

**可测性**：按钮宽度固定（pass 72dp、X 48dp）而不是 `wrap_content`，否则「点那个开关」变成猜像素。
窗口几何从 `dumpsys input` 的 `frame=[l,t][r,b]` 读，拖动前后对比即可判定。

**顺带修掉的画面问题**

- `srcW` 曾用 `rowStride / pixelStride`（**含行尾 padding**）当位图宽度，PNG 比内容宽 → 右侧黑边。
  正确做法：按 padding 宽度建位图（`copyPixelsFromBuffer` 按位图步长读行，否则每行错位），
  再用 `Bitmap.createBitmap(padded, 0, 0, img.getWidth(), srcH)` 裁到真实宽度。
- `ScaleType` 从 `FIT_CENTER` 改成 `FIT_XY`：窗口尺寸已经按屏的比例算好，再居中只会引入黑边。

#### 2.13.14 `ImageReader` 只收到第一帧 —— 预览黑屏的最终根因

前面 §2.13.12 记录的修复都必要但不充分。真正的黑屏根因是**取帧通道**：

```
probe sequence -> TFFFF
```

连续探测 5 次，**只有第一次拿到帧**，之后永远没有。同时刻 `screencap` 能拿到 47KB 内容，
`maxImages=2`、`format=1`（RGBA_8888）、`surfaceValid=true` 全都正常。

结论：**`createVirtualDisplay` 的 surface 参数在本 ROM 上只在初始化时收到一帧**，之后完全停止。
这不是等待时机、buffer 计数或 surface 失效能解释的 —— 是平台行为。

**修法：`screencap` 作为取帧主路径**

```javascript
var numericId = numericDisplayId(entry);   // 从 dumpsys 解析 19 位 token
exec(["screencap", "-d", numericId, "-p", tmpFile]);
```

`screencap` 约 500ms，所以 tick 间隔调到 **1200ms**（500ms 的读 + 500ms 的间隔会跑满一个核且画面仍陈旧）。

**`screencap -d` 只认 19 位数字 token**

| 传入 | 结果 |
|---|---|
| `-d 337`（logical id） | `Failed: Display Id '337' is not valid` |
| `-d virtual:io.github...`（`getUniqueId()`） | `Invalid display ID: Out of range [0, 2^64)` |
| `-d 11529215049867199797`（数字 token） | ✅ 47KB |

那个 token **不在 Java `Display` API 里**，只能从 `dumpsys SurfaceFlinger --display-id` 里按
uniqueId 匹配解析出来（`numericDisplayId`）。

**另外两个真实 bug，都会让功能静默失效**

1. **Rhino 这个构建禁用了正则字面量**：`/Display (\d+)/` 让 `EvaluatorException: 正则表达式不可用。`
   在**加载期**抛出，于是整个 handler 加载失败 —— 表现为「所有 op 都不可用」，
   日志里只有一句 `handler failed to load`，而真正的原因埋在 `EvaluatorException` 的栈里。
   改成逐字符扫描数字。
2. **`SetMaxImages` 用尽后 `acquireLatestImage` 永久返回 null**：`img.close()` 必须无条件执行
   （放在 `finally`）。

**顺带**：`probe` op 保留为诊断工具 —— 它能一次性回答「reader 有没有帧 / 显示是否 valid /
数字 token 是什么」，这轮排查全靠它。

#### 2.13.15 预览浮窗从 13s 降到 0.8s

点 PREVIEW 到浮窗出现原本要 **13 秒**，机器并不慢 —— 是两段白等。

**① 等待条件不成立（6 秒）**

`waitForDisplayTasks(logicalId, 6000, 2)` 要求**至少 2 个 task**才认为渲染好了。实测该屏只有
**1** 个 `displayId=` 行（另外 6 个 task 的 dump 格式不带这个字段），所以条件永远不满足，每次都把
6 秒预算耗尽。

**② 诊断探针没删（~2 秒）**

`probe sequence`（5 次 × 300ms + probe 内部 sleep）是我排查 `ImageReader` 时加的，问题查清后忘了删。

**③ 换成 dumpsys 也一样返回 0（这是关键）**

改用 `dumpsys window windows` 后仍然 0：

```
window poll: display 438 -> 0 (raw=0)
window poll: display 440 -> 0 (raw=0)   ← dumpsys activity activities 也是
```

而**同一条命令从 `adb shell`（uid 0）执行返回 1**。`dumpsys window windows`、
`dumpsys window displays`、`dumpsys activity activities` 三个都试过，从 Service 进程 fork 出来
就看不到那个 display 的状态。

**所以不要问 dumpsys，问帧本身**

```javascript
function waitForFirstFrame(service, logicalId, timeoutMs) {
    var r = Virtdisp.frame(service, logicalId, { maxWidth: 8 });
    if (r && r.ok && r.png) return true;   // 有帧 = 能画 = 可以建窗
}
```

`frame` 走 `screencap`，**从 Service 里能看到显示**（这是 §2.13.14 的结论）。而且这个判据本来就比
"有窗口" 更准确 —— 预览黑不黑取决于有没有帧，不取决于窗口对象存不存在。

**结果**

| 阶段 | 之前 | 之后 |
|---|---|---|
| created display | 0.65s | 0.62s |
| launched | 0.79s | 0.76s |
| 等渲染 | **6.05s** | **0.02s** |
| probe 探针 | **5.36s** | 0（已删） |
| **总计** | **~13s** | **~0.8s** |

```
first frame for display 442 after 21 ms
```

**④ `create` 的 settle 从 400ms 减到 150ms**

`createVirtualDisplay` 本身只花 **~70ms**，剩下 400ms 是 `Thread.sleep`。这 400ms 原本是为了避免
"launch 落在还不能托管窗口的屏上"，但现在**调用方等的是帧**（有帧就一定能画），所以这个固定猜测
没必要付全额。

减到 150ms 后用干净单轮验证：

```
service created    58.388  (0)
created display    58.782  (+0.39s)   ← 原 +0.62s
launched           58.946  (+0.16s)
first frame        58.971  (+0.03s)
attachOverlay      58.972  ← 总计 0.58s
```

**最终：13s → 0.58s**。`frame ok (720x1280, png 58340 chars)`、task 7，渲染没有退化。

#### 明确不采纳

| 能力 | 理由 |
|---|---|
| L7 运行时 surface 叠加（28KB） | 给**用户看的**装饰（光标/边光/指示器），本项目没有 viewer 界面 |
| I7 帧管线 | 本项目截图是 CLI 一次性调用，没有常驻消费者 |
| K4 读剪贴板文本 | 没有命令行途径；且读出来就把秘密交给了 agent，与 K2 的设计相反 |
| K5 归还剪贴板 | 只在粘贴未被接受时才需要；不做写入就更不需要 |
| J7 注入诊断记录 | 调试用途，`getLastInputEvidence` 已经覆盖了运维需要的那部分 |

## 3. 文件清单

### 3.1 dsh-Go

root：`G:\temp\dsh-Go\app\android\app\src\main\kotlin\io\github\ccch1mneyyy\dsh_app\phone\`

| 文件 | 大小 | 职责 |
|---|---|---|
| `background/PrivilegedDisplayCore.kt` | 42KB | **核心**：7 个 op、`UiAutomation` 代理、注入、树读取 |
| `background/BackgroundInputProbe.kt` | 5KB | 一次性屏验证注入落地 |
| `background/InputProbe.kt` | 2KB | 注入证据判定（`downTime` 精确 + 坐标 ±2px） |
| `background/BackgroundTree.kt` | 7KB | 树读取封装 |
| `background/BackgroundDisplay.kt` | 12KB | 屏生命周期 |
| `background/PrivilegedProtocol.kt` | 10KB | `Proto.OP_*` 与字段名 |
| `a11y/ScreenFormat.kt` | 32KB | 树 → 结构化文本（⛔ 不抄） |
| `a11y/TreeCapture.kt` | 12KB | 抓树 |
| `a11y/ScreenShooter.kt` | 10KB | 截图 |
| `a11y/Actuator.kt` | 9KB | 动作执行 |
| `a11y/Overlay*.kt`（6 个） | ~140KB | 悬浮层（⬜） |
| `SystemActions.kt` / `SystemApi.kt` | 21/15KB | 系统动作与 API 封装（🔵 可用 CLI 替代） |
| `SafetyGate.kt` / `SensitiveWords.kt` | 19/5KB | 同意门与敏感词（⛔ 本轮忽略） |
| `SerialWorker.kt` | 6KB | 串行执行器（H1） |
| `Json.kt` | 8KB | 手写 JSON |

### 3.2 Mika

root：`G:\temp\Mika\app\src\main\java\com\wangzan101\mika\cap\phone\`

| 文件 | 大小 | 职责 |
|---|---|---|
| `shell/ShellService.kt` | 93KB | **核心**：55+ override，§2 各行的行号都在这里 |
| `display/AgentDisplay.kt` | 5KB | 建屏 + 帧限速 + 转正 |
| `display/DisplayFrameGeometry.kt` | 1KB | 旋转后尺寸换算 |
| `display/FrameMath.kt` | 3KB | 12×24 格亮度 |
| `shell/DisplayAwake.kt` | 3KB | keep-awake；`needed()` 判断是否自成显示组 |
| `shell/SettleBehind.kt` | 3KB | 移动后等 `TO_BACK` 过渡（纯逻辑可单测） |
| `shell/AppsAfterTask.kt` | 6KB | `finishDisplay` 去留决策表 |
| `shell/SystemIntents.kt` | 5KB | 系统动作白名单 + 转 Intent（🔵 `am start -a` 可替代） |
| `setup/DeveloperSettings.kt` | 4KB | 读 secure settings 判断功能开关（🔵 `settings get` 可替代） |
| `shell/DeviceUnlockInput.kt` | 5KB | 设备凭据注入（⛔） |
| `shell/ShellClip.kt` | 2KB | 剪贴板保存-还原（⛔，且无 CLI 途径） |
| `shell/AudioMuteLedger.kt` | 4KB | 移动期间静音（⛔） |
| `shell/MainScreenWatch.kt` | 7KB | 主屏任务监听（⛔） |
| `a11y/AndroidScreen.kt` | 117KB | 巨型屏幕读取器 |
| `a11y/ScreenReader.kt` | 15KB | 读屏封装 |
| `a11y/NodeIds.kt` | 2KB | 节点 id 稳定性（本项目每次重读整树） |
| `a11y/PhoneOcr.kt` | 4KB | OCR（⬜） |
| `settings/DeviceAccessSettings.kt` | — | 凭据加密存储（⛔） |

---

### 3.3 Droidance

root：`G:\temp\Droidance\`（多模块 Gradle，Kotlin 580 + Java 25 文件）

| 文件 | 大小 | 职责 |
|---|---|---|
| `core/device/.../VirtualSpaceSidecarService.java` | **120KB** | **核心**：建屏、帧捕获、注入、剪贴板、常驻、自检 |
| `core/device/.../VirtualSpaceSidecarBridge.kt` | 88KB | sidecar 的 Kotlin 侧封装（106 个 fun：拉起/替换/重连/降级） |
| `core/device/.../SidecarPlatformCompat.java` | 5KB | **版本兼容层**；`virtualDisplayFlags(sdk)` 在这里，flag 依赖关系的注释也在这 |
| `core/device/.../SidecarRuntimeSurface.java` | 28KB | 运行时叠加层（光标/边光/指示器）（⛔ 不采纳） |
| `core/device/.../VirtualSpaceSidecarMain.java` | 21KB | `app_process` 入口 |
| `core/device/.../SidecarInputController.kt` | 13KB | 注入控制 |
| `core/device/.../ManagedShellCommands.java` | 8KB | 受管 shell 执行（`execShellCommand`/`cancelShellCommand`） |
| `core/device/.../SystemQueryOutput.java` | 8KB | `querySystem` 的输出结构 |
| `core/device/.../DisplayForegroundParser.kt` | 1KB | 从 `dumpsys` 输出解析前台组件 |
| `core/device/.../SidecarDisplayContent.java` | 3KB | 显示内容状态 |
| `core/device/.../NativeScreenFrame.java` | 4KB | 原生帧结构 |
| `core/device/.../CursorMotion.java` | 6KB | 光标动画（viewer 用） |
| `core/device/.../SidecarScreenCapture.kt` | 6KB | 截图封装 |
| `core/device/.../SidecarDisplayInsets.java` | 12KB | 显示内边距（刘海/圆角） |
| `core/device/.../VirtualSpaceFrameFreshness.kt` | 4KB | 帧新鲜度（I2） |
| `core/device/.../VirtualDisplayContentState.kt` | 1KB | 画面内容状态（I6） |
| `core/device/.../ScreenVisualFingerprint.kt` | 3KB | 画面指纹（I5） |
| `core/device/.../ScreenChangeSignature.kt` | 2KB | 变化签名（I5） |
| `core/device/.../ResidentSidecarProcessCommands.kt` | 7KB | 常驻进程管理（L1/L2） |
| `core/device/.../SidecarBinder*.kt` | 各 1-2KB | binder 交接（L5） |
| `core/agent/.../ScreenActionBatch.kt` | 38KB | 批量动作（一次下发多步） |
| `app/.../VirtualSpaceViewerActivity.kt` | 47KB | 用户看虚拟屏的界面（⬜ 本项目无 viewer） |
| `app/.../VirtualSpaceManager.kt` | 36KB | 上层的空间管理 |
| `app/.../ObserveScreenTool.kt` | 21KB | 纯视觉观察（截图 + crop） |
| `app/.../ToolExecutor.kt` | 106KB | 工具执行总入口 |
| `skills/android-system-actions/` | 6 文件 | 系统动作知识（技能，不是代码） |

**它没有的部分**（对照本项目）：不读 UI 层级、不用 `UiAutomation`、不用无障碍、不 OCR、无树读取。

**覆盖率说明**：`VirtualSpaceSidecarService.java` 有 62 个 public 方法。矩阵收录了其中**能映射到能力的 32 个**；
剩下 30 个是三组，都不是能力：

- **viewer 装饰**（15 个）：`updateRuntimeCursor*`/`updateEdgeLight`/`updateIndicator`/`updateRuntimeIsland*`/
  `attachViewerMirror`/`detachViewerMirror`/`endViewerInput`/`getViewerImeBottomInset`/
  `getRuntimeIslandInputSurface`/`getRuntimeIslandSurface`/`setRuntimeSurfaceSuppressed`/`setRuntimeIndicatorCallback`
  —— 本项目没有 viewer 界面，见 L7
- **状态查询**（8 个）：`getStatus`/`getDisplayId`/`getLastError`/`getCodeSourcePath`/`ensureDisplayInteractive`/
  `onScreenLocked`/`onScreenUnlocked`/`startAgentRuntime` —— 属于 sidecar 自身生命周期，不是设备能力
- **协议管道**（7 个）：`broadcastBinder`/`registerAsSystemService`/`cancelShellCommand`/`launchActivity`/
  `capturePngFrame`/`capturePreviewJpeg`/`configureDisplayInsets` —— 分别是 binder 传递、内部转发、
  以及 I1/I4 的兄弟方法（同一能力的另一个入口，已由 I1 代表）

判据：**一个 public 方法若只是同一个能力的另一个入口，或只服务于本项目没有的界面，就不单独占一行**——
否则矩阵会退化成方法清单，反而看不出哪些是真能力。

## 4. 值得知道的结论

按反直觉程度排。设计文档有对应 D 编号。

| 结论 | 出处 | 本项目 |
|---|---|---|
| **`settings put` 在 app 身份下被拒**（缺 `INTERACT_ACROSS_USERS`），必须走特权通道 | 实测 | 新增 |
| **`cmd clipboard` 列得出来但调不通**（"No shell command implementation."） | 实测 | 新增 |
| **`screencap -d` 要 unique id，`input -d` 要逻辑 id** | 两者 | D7.5 |
| **`UiAutomation` 全设备独占**，且 `invoke` 是多线程入口 | 两者 + 本项目 | H1 |
| **读虚拟屏的树，关键只有 `setServiceInfo(FLAG_RETRIEVE_INTERACTIVE_WINDOWS)`** | dsh-Go `:773-835` | D7.2 |
| **keep-awake 只在屏自成显示组时做** | Mika `needed` | D7.8 |
| **`userActivity` 的 event 用 `TOUCH(2)`** | Mika `:44` | D7.8 |
| **`moveRootTaskToDisplay` 是异步的** | Mika + 实测 | D7.11b |
| **`getRunningTasks` 在 app uid 下只返回自己的任务** | 两者 | D7.12 |
| **`Presentation` 必须用自己 window context** | dsh-Go `BackgroundInputProbe.kt:35` | — |
| **注入的返回值不是收据** | dsh-Go `InputProbe.kt:43` | E6 |
| **`ImageReader` 尺寸不随旋转变** | Mika `DisplayFrameGeometry` | D7.10 |
| **`rowStride / pixelStride` 才是真实每行像素数** | Mika `AgentDisplay:91` | — |
| **`attachInterface(null, "android.app.ITaskStackListener")`** 靠描述符冒充监听器 | Mika `DisplayOrientationWatch.kt:31` | D7.9 |
| **WebView 的 devtools socket 只服务 uid 0**：app uid 连上后永久阻塞在 `read`；uid 0 正常。不是「同进程被拒」而是 **uid** 规则 | 实测 | D11 |
| **`DexOptions.minSdkVersion` 必须 ≥24**：默认 13 会拒绝「调用默认接口方法」的字节码，报错指向字节码而非该设置 | 实测 | 4.1 |
| **`module-info.class` 在 dx 上是 `unknown tag byte: 13`**：Java 9 模块描述符，Android 上不可加载；把它算失败会让整批转换误报 `ok=false` | 实测 | 4.1 |
| **native `.so` 从 app 目录加载：卡在 namespace 不是权限**：`dlopen` 能读出依赖表，但 `libandroid.so` 不在绝对路径加载建出的 namespace 里 | 实测 | 4.1 |
| **DevTools 端点只答 HTTP/1.1**：`HTTP/1.0` 被接受但永不应答，裸 `sysread` 会**阻塞**而非返回 0——用 `IO::Select` 加超时才能把「不应答」和「socket 死了」区分开 | 实测 | D11 |
| **WebView 的 CDP target 随 renderer 存活**：`WebView.destroy()` 不在主线程调用会静默失败，target 继续存在；`removeView` + 主线程 `destroy` 才真的消失 | 实测 | D9 |
| **`pm list packages` 513 行 / `pm list users` 3 个用户** | 实测 | C5/C6 |
| **`OWN_DISPLAY_GROUP` 的独立电源组默认 Asleep，不唤醒则注入全被丢弃** | Droidance `SidecarPlatformCompat.java:33` 注释 | 与我们 keep-awake 的结论互相印证 |
| **`STEAL_TOP_FOCUS_DISABLED` 会破坏原生 IME**（需要编辑器所在屏 top focused） | Droidance 同上 | 我们开了，见 §2.13 J6 |
| **建屏 flags 是一组互相依赖的**：`ALWAYS_UNLOCKED` 只能与 `OWN_DISPLAY_GROUP` 同在；`OWN_FOCUS` 要求 `TRUSTED`；单独摘掉会抛参数异常 | Droidance 同上 | 与我们实测吻合 |
| **`input -d <不存在的屏> tap` 也返回 exit 0** | 实测（§2.12） | 退出码不表示投递成功 |
| **剪贴板可以不读内容就完成粘贴**：写入 → 回读校验指纹 → 发 `KEYCODE_PASTE` → 确认消费 | Droidance `:2210-2240` | 推翻 §2.11 的否决理由 |
| **纯视觉路线必须自己造「动作生效了吗」的答案**（树读取天然有） | Droidance I2/I3/I5/I6 | §2.13 |

---

## 5. 如何追加新参考实现或新能力

1. §1 加一列：**形态**（提权方式 + 协议）+ **它服务什么产品** + **它怎么读屏**。三者一起决定哪些结论可套用。
2. §2 按**现有 12 组**（A-L）逐项填。**不要随意新增分组**——分组是 MECE 的，新增会破坏互斥性。
   确实有全新能力时，先判断能否归入现有组；只有当一个实现引入了**根本不同的技术路线**时才加组
   （I/J/K/L 就是因为 Droidance 走纯视觉而加的，不是因为它有更多方法）。
3. 每格写 **`文件:行号范围` + 函数名**，不写「见该文件」。
4. **必填「实现方式」**：能不能用 shell 命令做到？能就标 `🔵` 并写出确切命令。
   这是本文件存在的核心价值——避免为一个已有命令的能力新增实体。
5. §2.9 是有序的待办，不是散列。改顺序要写理由。
6. §4 只记**反直觉且会做错**的点。