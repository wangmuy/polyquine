# REFERENCE.md — 参考实现索引

本文件是 [screenops](../rhinoapp-src/screenops/) + [virtdisp](../rhinoapp-src/virtdisp/) 的
**参考实现能力矩阵**。目的不是复述别人做了什么，而是让后来者能**按能力名直接跳到对方的实现行号**，
并知道**该能力在本项目里怎么实现、是否已经能由命令行完成**。

设计推理在 [openspec/changes/rhino-screen-control/design.md](openspec/changes/rhino-screen-control/design.md)。

---

## 0. 怎么用这份文件

| 你想知道 | 查 |
|---|---|
| 「创建虚拟屏」别人怎么做的？ | §2 能力矩阵 → 找到能力行 → 拿到两边文件:行号 |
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

## 1. 两个参考实现的形态

先读这一节，否则会误判「怎么漏抄了这么多」。

| | dsh-Go | Mika |
|---|---|---|
| 仓库 | `G:\temp\dsh-Go` | `G:\temp\Mika` |
| 特权进程怎么起 | Shizuku UserService，`app_process` | Shizuku / Builtin-shell，自建 AIDL |
| 特权侧语言 | Kotlin（编译字节码） | Kotlin（编译字节码） |
| 协议 | 自定义二进制 `Proto.OP_*` Bundle | `IMikaShell.aidl`，显式 transaction id |
| 操作面规模 | 7 个 op | 55+ 个 override |
| 服务的产品 | agent 操作真手机 | agent 操作用户手机 |
| 代码根 | `.../dsh_app/phone/` | `.../mika/cap/phone/` |

**本项目**：Rhino + `handler.js`（Shizuku UserService），操作面 `virtdisp` 11 个子命令 + `screenops` 7 个。

**目标包含两件事**：agent 自动改自身代码（`apkmodifier`）**和**操作用户自己的手机（`screenops`）。
因此「操作手机」这一侧的能力在**目标层面都是适用的**，区别只在「是否已由命令行覆盖」。

---

## 2. 能力矩阵

### A. 创建与释放虚拟屏

| # | 能力 | dsh-Go | Mika | 本项目实现 | 状态 |
|---|---|---|---|---|---|
| A1 | 建屏（surface + flags + 尺寸） | `:216-241` `createDisplay` | `ShellService.kt:91-160` `createDisplay`；`AgentDisplay.kt:23-77` | `handler.js:173-348` `create` | ✅ |
| A2 | 释放屏 | `:280-289` `releaseAll` | `ShellService.kt:163-226` `releaseDisplay` | `handler.js:349-380` `destroy` | ✅ |
| A3 | 列出自己拥有的屏 | —（单屏模型） | `:161-162` `ownDisplay` | `handler.js:381-423` `list` | ✅ |
| A4 | 帧缓冲读取 | `:350-389` `capture` | `AgentDisplay.kt:79-124` `latestFramePng`/`latestFrameBitmap`；帧限速 `schedule`/`processLatest` | — | ⬜ 截图走 `screenops capture` |
| A5 | 旋转后逻辑/物理尺寸区分 | — | `DisplayFrameGeometry.kt:1-17` | `handler.js:1219-1241` `rotationOf` | ✅ |
| A6 | 画面判定（黑屏/secure） | `:390-418` `isMostlyBlack` | `FrameMath.kt:1-30` `lumaGrid` | — | 🟡 低优先 |
| A7 | **应用显示名** | `:343-349` `appLabel` | — | `pm` 可查 label（`dumpsys package`） | 🔵 |
| A8 | **单屏模型的状态守卫** | `:213-214` `displayId`/`requireDisplay` | `:161` `ownDisplay` | `handler.js` 的 `owned`/`byLogical` 查找 | ✅ |

### B. 窗口模式与显示组

| # | 能力 | dsh-Go | Mika | 本项目实现 | 状态 |
|---|---|---|---|---|---|
| B1 | 强制全屏窗口模式 | — | `VirtualDisplayWindowingDeviceTest.kt:20-49` | `handler.js:592-633` | ✅ |
| B2 | IME 策略 | `:720-735` `setImePolicyHide`（HIDE=2） | LOCAL=0 | `handler.js:424-490` `setImePolicy` | ✅ 用 Mika 的 LOCAL |
| B3 | keep-awake | —（不需要） | `DisplayAwake.kt:1-70` `start`/`stop`/`stopAll`/`giveUp`/`needed`/`userActivityMethod` + `:1382` | `handler.js:491-556` | ✅ |
| B4 | 旋转 | — | `DisplayOrientation.kt` | `handler.js:557-591`、`:1341-1421` | ✅ |

### C. 启动与查询应用

| # | 能力 | dsh-Go | Mika | 本项目实现 | 状态 |
|---|---|---|---|---|---|
| C1 | hidden binder 启动 | `:242-267` `launchPackage` | `:227` `startApp`/`:336` `restartApp` | `handler.js:634-679` `launchViaTaskManager` | ✅ |
| C2 | `am` 回退启动 | — | — | `handler.js:680-726` `launchViaAm` | ✅ |
| C3 | 启动后验证落地 | `:268-279` `requireForeground` | 轮询 bounds | `handler.js:727-888`、`:1533-1556` | ✅ |
| C4 | 多用户/应用分身启动 | — | `:367-382` `startAppInUser`；`:383-443` `appCopyUsers`；`:657` `displayOfPackageInUser` | — | 🔵 `pm list packages --user N`、`am start --user N` |
| C5 | **列出所有已安装包** | —（不需要） | `:1100-1102` `listPackages` | — | 🔵 `pm list packages` |
| C6 | **列出所有用户** | — | `:1098` `listUsers` | — | 🔵 `pm list users` |
| C7 | **判断是否系统包** | — | `:1103-1109` `isSystemPackage` | — | 🔵 `pm list packages -s` |
| C8 | **按包名查 APK 路径** | — | — | — | 🔵 `pm path <pkg>` |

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

| # | 能力 | dsh-Go | Mika | 本项目实现 | 状态 |
|---|---|---|---|---|---|
| D1 | 建立 `UiAutomation` 连接 | `:773-835` `clientType`/`manager`/`token`/`open`/`register` | `ScreenAccessibility.kt` | `handler.js:889-976` `openAutomation` | ✅ |
| D2 | 注册/注销 client | `:805-834` `register`/`unregister`/`close` | 同 D1 | `handler.js:977-1040` | ✅ |
| D3 | 读树（窗口枚举） | `:419-477` `readTree`/`walk` | `ScreenReader.kt` | `handler.js:1041-1218`、`:1247-1287` | ✅ |
| D4 | 节点字段提取 | `:478-512` `toElement`/`resolveElement` | `NodeIds.kt` | `handler.js:1288-1316` | ✅ |
| D5 | 节点角色判定 | `:513-531` `role` | `AndroidScreen.kt` | — | 🔵 `uiautomator dump` 的 XML 自带 `class` |
| D6 | **敏感输入脱敏** | `:532-555` `isSecret`/`secretInput`/`bestText`；`BackgroundTree.kt` `redact`（身份证 18 位 + 银行卡 13-19 位 + 带空格/横线变体）/`isSensitiveLabel`/`isSecretHint` | 同左 | — | 🟡 判断已改：树会进模型，脱敏不是多余的 |
| D7 | 树结构化文本化 | `ScreenFormat.kt`（32KB）；`BackgroundTree.kt` `render`/`renderLine` | `ScreenReader.kt` | `handler.js:1317-1327` `xmlEsc`（uiautomator XML） | ⛔ 保持 XML，D7.9 |
| D8 | 区域划分 | `:556-570` `assignRegions` | — | — | ⛔ 给模型看的坐标区，不是通用需求 |
| D9 | **一次性观察**（前台 + 方向 + 尺寸 + 窗口） | `:290-318` `observe`/`emitElements` | 拆成 `topTaskId`/`topActivity`/`displayOfTask` 三次查询 | `handler.js:1422-1511` `observe` | ✅ 合并版胜出 |
| D10 | **行文本预算上限** | `BackgroundTree.kt` `cap`（`LINE_CAP`）/`label` | — | — | 🔵 `head -c` 或由调用方截断 |
| D11 | **应用窗口选择（多窗口时）** | `BackgroundTree.kt` `selectApplicationWindow` | — | `handler.js:1062-1218` `treeOnce` 的选择循环 | ✅ |
| D12 | **区域标签（Region → 名称）** | `BackgroundTree.kt` `regionLabel`；`:556-570` `assignRegions` | — | — | ⛔ 给模型看的坐标区 |

### E. 操作注入

| # | 能力 | dsh-Go | Mika | 本项目实现 | 状态 |
|---|---|---|---|---|---|
| E1 | 点击 | `:583-590` `tap`、`:665-671` `injectTap` | `:1110-1128` `injectTap` | `screenops tap` | 🔵 **已实现** |
| E2 | 滑动 | `:591-604` `scroll`、`:672-684` `injectSwipe` | `:1129-1159` `injectStroke` | `screenops swipe` | 🔵 **已实现** |
| E3 | 按键 | `:605-612` `globalKey`、`:691-699` `injectKey` | `:1072-1097` `injectKey`/`injectCtrlKey` | `screenops key` | 🔵 **已实现** |
| E4 | 文本输入 | `:613-664` `typeText` | —（用 IME） | `screenops text` | 🔵 **已实现** |
| E5 | 底层事件投递 | `:700-719` `inject`/`sendMotion` | — | `input` 命令 | 🔵 |
| E6 | 注入验证（gate probe） | `BackgroundInputProbe.kt:1-70` + `InputProbe.kt:1-57` | — | — | 🟡 见 §2.9 |

> **修正**：E1-E4 之前在 REFERENCE.md 里被标为「⬜ 结构性不适用」，是错的。
> 它们是「在**另一个**能力（`screenops`）里已实现」，不是「不需要」。

### F. 任务管理

| # | 能力 | dsh-Go | Mika | 本项目实现 | 状态 |
|---|---|---|---|---|---|
| F1 | 任务列表（含所在屏） | — | `:621-649` `tasksOn`/`:650-683` `displayOfTask`/`displayOfPackage`/`packageOfTask`/`userOfTask` | `handler.js:1728-1752` `tasks` | ✅ |
| F2 | 前台包/Activity | `:272-279` `foregroundPackage` | `:684-703` `topTaskId`/`topActivity` | `handler.js:1512-1532` | ✅ |
| F3 | 移动任务到另一屏 | — | `:704-730` `moveTask` | `handler.js:1557-1619` | ✅ |
| F4 | 移动后等稳定 | — | `SettleBehind.kt:1-53` `plan`/`closeOut` | `handler.js:1620-1653` | ✅ |
| F5 | 释放屏但保留 app | — | `:731-747` `finishDisplay`；`AppsAfterTask.kt` `keyOf`/`normalize`/`decide`/`recheck`/`playingUids`/`closedEntry` | `handler.js:1654-1727` `finish` | 🔶 只保留「保不住就拒绝」 |
| F6 | 音频静音 | — | `AudioMuteLedger.kt`；`:1160` `setAudioMuted`；`:1163` `setAudioMutedInUser`；`:1205` `getAudioMode`；`:1207` `getAudioModeInUser`；`:1218` `setAudioMode`；`:1220` `setAudioModeInUser` | — | ⛔ 只有「挪到主屏后仍出声」才需要 |
| F7 | 主屏任务栈监听 | — | `MainScreenWatch.kt`；`:1032` `watchMainScreen`；`:1039` `mainArrivals`；`:1236` `visibleOnMainScreen` | — | ⛔ D7.9 |

### G. 设备、系统动作与设置

| # | 能力 | dsh-Go | Mika | 本项目实现 | 状态 |
|---|---|---|---|---|---|
| G1 | 设备凭据注入 | — | `DeviceUnlockInput.kt:1-85`；`:1389` `enterDeviceCredential` | 无 | ⛔ **uid 0 是根本障碍**：见 §2.11 |
| G2 | **唤醒 / 关闭锁屏** | — | `:1387` `wakeDevice`；`:1388` `dismissDeviceKeyguard` | — | 🔵 `input keyevent KEYCODE_WAKEUP`；`wm dismiss-keyguard` |
| G2b | **通知栏 / 快捷设置面板** | — | — | — | 🔵 `cmd statusbar expand-notifications`／`expand-settings`／`collapse` |
| G2c | **锁屏凭据管理（设/清）** | — | `:1389` 注入 | — | 🔵 `cmd lock_settings`（**仅管理自己设的**，不是破解） |
| G2d | **电源模式 / 省电** | — | — | — | 🔵 `cmd power set-mode`／`set-adaptive-power-saver-enabled` |
| G2e | **运行时资源覆盖（RRO）** | — | — | — | 🔵 `cmd overlay enable`／`disable` |
| G3 | 剪贴板 | — | `ShellClip.kt`；`:1248` `setClipText`；`:1277` `restoreClip`；`:1295` `savedClipText`；`:1300` `restoreClipText` | 无 | ⛔ **无命令行途径**，见下 |
| G4 | **读取 secure settings** | `:736-756` 写 | `DeveloperSettings.kt:24-46` | — | 🔵 `settings get`/`settings list` |
| G5 | **写 secure settings** | `:736-756` `grantSecureSettings` | 同左 | — | 🔵 `settings put`（需特权） |
| G6 | **系统动作（VIEW/SHARE/打开设置页）** | `SystemActions.kt`（21KB） | `:444` `startView`；`:486` `startShare`；`:520` `startSystemAction`；`SystemIntents.kt:29-72` | — | 🔵 `am start -a <action> -d <uri>` |
| G7 | **检查某功能是否已开启** | — | `DeveloperSettings.kt:28-46` | — | 🔵 `settings get` + 判空 |
| G8 | **修改 secure settings 使某能力可用** | — | `DeveloperSettings.kt` | — | 🔵 见 §2.9（`enable_freeform_support`） |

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

| # | 能力 | dsh-Go | Mika | 本项目实现 | 状态 |
|---|---|---|---|---|---|
| H1 | **操作串行化** | `:69` `lock` + `:80-114` `handle`/`dispatch` | `launchLock` | `KeepAliveService.scopeLock` | ✅ 变异验证 480→172 |
| H2 | 安全门（敏感目标二次确认） | `:182-212` `gateProbe`；`SafetyGate.kt` | `SafetyGate` | — | ⛔ 本轮按指示忽略 |
| H3 | 错误码归一 | `:115-126` `failureCode`/`failureDetail` | 各方法内联 | `handler.js:80-93` `describeError` | ✅ |
| H6 | **身份查询**（uid/pid） | — | `:1366` `identity` | `Packages.android.os.Process.myUid()` | ✅ |
| H7 | **任意 shell / 系统命令** | `:757` `invoke` | `:1368` `runSystemCommand`；`:1373` `runCommand` | `rish -c`（agent 直接用） | 🔵 |
| H8 | **恢复意图（重启后状态）** | — | `:1378` `setRestoreWish` | — | ⛔ 产品层 |
| H9 | **DevTools socket 暴露** | — | `:1423` `openDevtoolsSocket` | — | ⛔ 调试用 |
| H10 | **服务销毁钩子** | `:280` `releaseAll` | `:1457` `destroy`；`:1444` `releaseAll` | `handler.js:1728` `main` 的 `onDestroy` | ✅ |
| H11 | **协议分发入口** | :127 dispatch | :1356 onTransact（AIDL override） | 由 IKeepAlive.Stub 分发 | ✅ |
| H4 | 反射调用封装 | `:757-759` `invoke` | 内联 | 内联（30 处 `getMethod`） | ✅ `invokeIf`/`invokeStatic`/`findMethod` |
| H5 | **可中断的等待** | `:760-772` `sleepChecked` | — | 各处裸 `Thread.sleep` | ✅ 统一 `waitFor(poll, timeoutMs, opts)` |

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
| **`pm list packages` 513 行 / `pm list users` 3 个用户** | 实测 | C5/C6 |

---

## 5. 如何追加新参考实现或新能力

1. §1 加一列：**形态**（提权方式 + 协议）+ **它服务什么产品**。后者决定哪些结论可套用。
2. §2 按**现有 8 组**逐项填。**不要新增分组**——分组是 MECE 的，新增会破坏互斥性。
   确实有全新能力时，先判断能否归入现有组。
3. 每格写 **`文件:行号范围` + 函数名**，不写「见该文件」。
4. **必填「实现方式」**：能不能用 shell 命令做到？能就标 `🔵` 并写出确切命令。
   这是本文件存在的核心价值——避免为一个已有命令的能力新增实体。
5. §2.9 是有序的待办，不是散列。改顺序要写理由。
6. §4 只记**反直觉且会做错**的点。