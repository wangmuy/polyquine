# REFERENCE.md — 参考实现索引

本文件是 [screenops](../rhinoapp-src/screenops/) + [virtdisp](../rhinoapp-src/virtdisp/) 这两个能力的
**参考实现能力矩阵**。目的不是复述别人做了什么，而是让后来者能**按能力名直接跳到对方的实现行号**，
并知道**该能力在本项目里是否已采纳、未采纳的理由**。

设计推理在 [openspec/changes/rhino-screen-control/design.md](openspec/changes/rhino-screen-control/design.md)，
本文件只做映射。

---

## 0. 怎么用这份文件

三个问题，三种查法：

| 你想知道 | 查 |
|---|---|
| 「创建虚拟屏」别人怎么做的？ | §2 能力矩阵 → 找到能力行 → 拿到两边文件:行号 |
| 我要实现一个新能力，别人是否已经有可抄的？ | §2 按能力扫一遍；每行有「本项目状态」 |
| 某个文件是干什么的？ | §3 文件清单（按项目、带大小与整体职责） |

**MECE 约定**：§2 的能力分类互斥且穷尽（MECE）——不重不漏。判定标准是「能否只读该能力的行号范围
就理解它，而无需读相邻能力」。新增参考实现时按同一套能力名追加列，不要新造分类。

---

## 1. 两个参考实现的形态

先读这一节，否则会误判「怎么漏抄了这么多」。两者都服务于「agent 操作**用户自己的**手机」，
所以大量代码（悬浮层、同意门、主屏无障碍读取、音频、剪贴板）**结构性不适用**于本项目。

| | dsh-Go | Mika |
|---|---|---|
| 仓库 | `G:\temp\dsh-Go` | `G:\temp\Mika` |
| 特权进程怎么起 | Shizuku UserService，`app_process` | Shizuku / Builtin-shell，自建 AIDL |
| 特权侧语言 | Kotlin（编译字节码） | Kotlin（编译字节码） |
| 协议 | 自定义二进制 `Proto.OP_*` Bundle | `IMikaShell.aidl`，方法带显式 transaction id |
| 操作面规模 | 7 个 op | 55+ 个 override |
| 服务的产品 | agent 操作真手机（含同意门） | agent 操作用户手机（含悬浮 UI、OCR） |
| 代码根 | `app/android/app/src/main/kotlin/io/github/ccch1mneyyy/dsh_app/phone/` | `app/src/main/java/com/wangzan101/mika/cap/phone/` |

**本项目**：Rhino + `handler.js`（同进程特权，Shizuku UserService），操作面 9 个。
两者都用 Kotlin 因此**能直接 `new TimerTask`**；本项目在 Rhino 里必须先装 `SecurityController`（见 D7.8）。

---

## 2. 能力矩阵（MECE）

分类依据：**一个能力 = 一段可以独立理解、独立测试的实现**。共 6 组、21 项。

图例：✅ 已采纳 ｜ ⛔ 未采纳（有理由）｜ ⬜ 不适用（结构性）｜ 🔶 部分采纳

### A. 创建与释放虚拟屏

| # | 能力 | dsh-Go | Mika | 本项目 | 状态 |
|---|---|---|---|---|---|
| A1 | 建屏（surface + flags + 尺寸） | `PrivilegedDisplayCore.kt:216-241` `createDisplay` | `ShellService.kt:91-160` `createDisplay`；`display/AgentDisplay.kt:23-77` | `handler.js:173-348` `create`/`createInner` | ✅ |
| A2 | 释放屏 | `:280-289` `releaseAll` | `ShellService.kt:163-226` `releaseDisplay` | `handler.js:349-380` `destroy` | ✅ |
| A3 | 列出自己拥有的屏 | —（单屏模型） | `:161-162` `ownDisplay` | `handler.js:381-423` `list` | ✅ |
| A4 | 帧缓冲读取（ImageReader 消费） | `:350-389` `capture` | `AgentDisplay.kt:79-124` 帧限速/转正 | —（截图走 `screenops capture`） | ⬜ |
| A5 | 旋转后的逻辑/物理尺寸区分 | — | `display/DisplayFrameGeometry.kt:1-17` | `handler.js:1219-1241` `rotationOf` | ✅ |
| A6 | 画面判定（黑屏/secure 推断） | `:390-418` `isMostlyBlack` | `display/FrameMath.kt:1-30` `lumaGrid` | — | ⛔ 见 D7.9 |

### B. 窗口模式与显示组

| # | 能力 | dsh-Go | Mika | 本项目 | 状态 |
|---|---|---|---|---|---|
| B1 | 强制全屏窗口模式 | —（建屏即全屏） | `VirtualDisplayWindowingDeviceTest.kt:20-49` | `handler.js:592-633` `setFullscreenWindowingMode` | ✅ |
| B2 | IME 策略 | `:720-735` `setImePolicyHide`（HIDE=2） | LOCAL=0 | `handler.js:424-490` `setImePolicy` | ✅ 用 Mika 的 LOCAL |
| B3 | keep-awake（屏保活） | —（不需要） | `DisplayAwake.kt:1-70` + `:1382` 装配 | `handler.js:491-556` `pokeDisplay`/`startKeepAwake`/`stopKeepAwake` | ✅ |
| B4 | 旋转命令 | — | `DisplayOrientation.kt`（1KB） | `handler.js:557-591` `setDisplayRotation`/`resetUserRotation`；`:1341-1421` `rotate` | ✅ |

### C. 启动应用

| # | 能力 | dsh-Go | Mika | 本项目 | 状态 |
|---|---|---|---|---|---|
| C1 | 用 hidden binder 启动 | `:242-267` `launchPackage` | `:227-226` `startApp` / `:367-382` `startAppInUser` | `handler.js:634-679` `launchViaTaskManager` | ✅ |
| C2 | 用 `am` 回退启动 | —（反射失败即报错） | —（同左） | `handler.js:680-726` `launchViaAm` | ✅ |
| C3 | 启动后验证真的落地 | `:268-279` `requireForeground` | `VirtualDisplayWindowingDeviceTest` 轮询 bounds | `handler.js:727-888` `launch`；`:1533-1556` `waitForForeground` | ✅ |
| C4 | 多用户 / 应用分身启动 | — | `:367-382` `startAppInUser`、`:383-443` `appCopyUsers` | — | ⛔ 本项目单用户 |

### D. 读取屏上内容

| # | 能力 | dsh-Go | Mika | 本项目 | 状态 |
|---|---|---|---|---|---|
| D1 | 建立 `UiAutomation` 连接 | `:773-835` 自建 `IAccessibilityServiceClient` 代理 | `a11y/ScreenAccessibility.kt:1-11KB` | `handler.js:889-976` `openAutomation` | ✅ 用平台 `UiAutomationConnection` |
| D2 | 注册/注销 client | `:805-834` `register`/`unregister` | 同 D1 | `handler.js:977-1009` `registerClient`；`:1010-1040` `closeAutomation` | ✅ |
| D3 | 读树（含窗口枚举） | `:419-477` `readTree`/`walk` | `a11y/ScreenReader.kt:1-15KB` | `handler.js:1041-1061` `tree`；`:1062-1218` `treeOnce`；`:1247-1287` `walkNode` | ✅ |
| D4 | 节点字段提取 | `:478-512` `toElement` | `a11y/NodeIds.kt`（稳定 id） | `handler.js:1288-1316` `textOf`/`descOf`/`classNameOf`/`packageOf`/`idOf`/`boolOf`/`boundsOf` | ✅ |
| D5 | 节点角色判定 | `:513-531` `role` | `a11y/AndroidScreen.kt`（117KB） | —（直接用 `class` 属性） | ⛔ 见 D7.9 |
| D6 | 敏感输入脱敏 | `:532-555` `isSecret`/`secretInput`/`bestText` | 同左 | — | ⛔ 见 D7.9 |
| D7 | 树结构化文本化 | `a11y/ScreenFormat.kt`（32KB） | `a11y/ScreenReader.kt` | `handler.js:1317-1327` `xmlEsc`（uiautomator XML） | ⛔ 保持 XML，D7.9 |
| D8 | 区域划分（给模型看的坐标区） | `:556-570` `assignRegions` | — | — | ⛔ |
| D9 | 一次性观察（前台+方向+树） | `:290-318` `observe` | 拆成 `topTaskId`/`topActivity` | `handler.js:1422-1511` `observe` | ✅ |

### E. 操作注入

| # | 能力 | dsh-Go | Mika | 本项目 | 状态 |
|---|---|---|---|---|---|
| E1 | 点击 | `:583-590` `tap`；`:665-671` `injectTap` | `:1110-1128` `injectTap` | —（`screenops tap`） | ⬜ 另一个能力 |
| E2 | 滑动/滚动 | `:591-604` `scroll`；`:672-684` `injectSwipe` | `:1129-1159` `injectStroke` | —（`screenops swipe`） | ⬜ |
| E3 | 按键 | `:605-612` `globalKey`；`:691-699` `injectKey` | `:1072-1097` `injectKey`/`injectCtrlKey` | —（`screenops key`） | ⬜ |
| E4 | 文本输入 | `:613-664` `typeText` | —（用 IME） | —（`screenops text`） | ⬜ |
| E5 | 底层事件投递 | `:700-719` `inject` | — | — | ⬜ |
| E6 | 注入验证（gate probe） | `BackgroundInputProbe.kt:1-70` + `InputProbe.kt:1-57` | — | — | ⛔ 记录为「可靠性成问题时该抄」 |

> E 组全部落在 `screenops`（按 id 操作任意屏），不在 `virtdisp`（建/读自己的屏）。
> 见 [docs/SCREEN_CONTROL.md](docs/SCREEN_CONTROL.md) 的能力划分。

### F. 任务管理

| # | 能力 | dsh-Go | Mika | 本项目 | 状态 |
|---|---|---|---|---|---|
| F1 | 任务列表（含所在屏） | —（用 `foregroundPackage`） | `:621-649` `tasksOn`；`:650-683` `displayOfTask`/`displayOfPackage` | `handler.js:1728-1752` `tasks` | ✅ |
| F2 | 前台包/Activity | `:272-279` `foregroundPackage` | `:684-703` `topTaskId`/`topActivity` | `handler.js:1512-1532` `foregroundPackage` | ✅ |
| F3 | 移动任务到另一屏 | —（单屏模型） | `:704-730` `moveTask`（反射 + `am` 回退） | `handler.js:1557-1592` `moveTask`；`:1593-1619` `move` | ✅ |
| F4 | 移动后等稳定 | — | `SettleBehind.kt:1-53` | `handler.js:1620-1653` `waitForTaskDisplay` | ✅（`move` 内轮询） |
| F5 | 释放屏但保留指定 app | — | `:731-747` `finishDisplay`；`:748-886` `sortAndMove`；`:796-921` `closeOut`；`:887-921` `keepBehind`；`:922-` `settleBehind`；`AppsAfterTask.kt:1-6KB` | `handler.js:1654-1727` `finish` | 🔶 只保留「保不住就拒绝」 |
| F6 | 音频静音（移动期间） | — | `AudioMuteLedger.kt:1-4KB` | — | ⛔ D7.13 |
| F7 | 主屏监听（任务栈事件） | — | `MainScreenWatch.kt:1-7KB`；`DisplayOrientationWatch.kt:1-70` | — | ⛔ D7.9 |

> **注**：`handler.js` 里另有 4 个**横切**辅助，不属于任何单项能力，故不占矩阵行——
> `s`（`:70`，String 化）、`describeError`（`:80`，异常安全化，见 H3）、`log`（`:94`）、
> `emitSafe`（`:1328`，事件发出且失败不影响主流程）。
> 树遍历里的 `releaseNode`（`:1242`，`AccessibilityNodeInfo.recycle()` 封装）属于 D3 的内部细节。

### G. 设备与用户（全部不适用）

| # | 能力 | dsh-Go | Mika | 状态 |
|---|---|---|---|---|
| G1 | 设备解锁（凭据注入） | — | `DeviceUnlockInput.kt:1-85`；`:1389` | ⛔ D7.13 |
| G2 | 唤醒 / 关闭锁屏 | — | `:1387-1388` | ⛔ D7.13 |
| G3 | 剪贴板保存-覆盖-还原 | — | `ShellClip.kt:1-2KB`；`:1248-1300` | ⛔ D7.13 |
| G4 | 用户列表 / 包列表 | — | `:1098-1109` | ⛔ |
| G5 | 系统动作 / 分享 / 链接 | `SystemActions.kt`（21KB） | `SystemIntents.kt`（5KB）；`:444-519` | ⛔ |
| G6 | 修改 secure settings | `:736-756` `grantSecureSettings` | `setup/DeveloperSettings.kt`（4KB） | ⛔ |

### H. 基础设施

| # | 能力 | dsh-Go | Mika | 本项目 | 状态 |
|---|---|---|---|---|---|
| H1 | 操作串行化 | `:69` `lock` + `:80-114` `handle` | `:launchLock` 多处 | —（单线程调用，未串行） | ⛔ 记录 |
| H2 | 安全门（同意） | `:182-212` `gateProbe` | `SafetyGate` 类家族 | — | ⬜ |
| H3 | 错误码归一 | `:115-126` `failureCode`/`failureDetail` | 各方法 try/catch | `handler.js:80-93` `describeError` | ✅ |
| H4 | 反射调用封装 | `:757-759` `invoke` | 各方法内联 | 各处内联 | ⬜ |
| H5 | 定期唤醒（长睡眠保护） | `:760-772` `sleepChecked` | — | — | ⬜ |

---

## 3. 文件清单

### 3.1 dsh-Go

root：`G:\temp\dsh-Go\app\android\app\src\main\kotlin\io\github\ccch1mneyyy\dsh_app\phone\`

| 文件 | 大小 | 职责 |
|---|---|---|
| `background/PrivilegedDisplayCore.kt` | 42KB | **核心**。`handle` 分发、7 个 op、`UiAutomation` 代理、注入、树读取 |
| `background/BackgroundInputProbe.kt` | 5KB | 一次性屏 + `Presentation` + 黑 View，验证注入真的落地 |
| `background/InputProbe.kt` | 2KB | 注入证据判定（`downTime` 精确匹配 + 坐标 ±2px） |
| `background/BackgroundTree.kt` | 7KB | 树读取封装 |
| `background/BackgroundDisplay.kt` | 12KB | 屏生命周期 |
| `background/BackgroundControl.kt` | 29KB | 控制通道（连接/重连/超时） |
| `background/PrivilegedProtocol.kt` | 10KB | `Proto.OP_*` 与字段名 |
| `background/IPrivilegedDisplay.kt` | 2KB | AIDL 接口 |
| `a11y/ScreenFormat.kt` | 32KB | 树 → 结构化文本 |
| `a11y/TreeCapture.kt` | 12KB | 抓树 |
| `a11y/ScreenShooter.kt` | 10KB | 截图 |
| `a11y/ScreenDigest.kt` / `ScreenMask.kt` / `ScreenVerdict.kt` | 2-3KB | 摘要 / 脱敏 / 判定 |
| `a11y/Actuator.kt` | 9KB | 动作执行 |
| `a11y/Overlay*.kt`（6 个） | ~140KB | 用户可见悬浮控制层（⬜ 不适用） |
| `SystemActions.kt` / `SystemApi.kt` | 21/15KB | 系统动作与 API 封装（⛔） |
| `SafetyGate.kt` / `SensitiveWords.kt` | 19/5KB | 同意门与敏感词（⬜） |
| `SerialWorker.kt` | 6KB | 串行执行器（H1） |
| `Json.kt` | 8KB | 手写 JSON（UserService 里没有 kotlinx） |

### 3.2 Mika

root：`G:\temp\Mika\app\src\main\java\com\wangzan101\mika\cap\phone\`

| 文件 | 大小 | 职责 |
|---|---|---|
| `shell/ShellService.kt` | 93KB | **核心**。55+ override，见 §2 各能力行号 |
| `display/AgentDisplay.kt` | 5KB | 建屏 + 帧限速（≤10fps）+ 转正 |
| `display/DisplayFrameGeometry.kt` | 1KB | 旋转后逻辑/物理尺寸换算 |
| `display/FrameMath.kt` | 3KB | 12×24 格亮度、黑屏判定 |
| `shell/DisplayAwake.kt` | 3KB | keep-awake；`needed()` 判断是否自成显示组 |
| `shell/SettleBehind.kt` | 3KB | 移动后等 `TO_BACK` 过渡结束（纯逻辑可单测） |
| `shell/AppsAfterTask.kt` | 6KB | `finishDisplay` 的去留决策表 |
| `shell/DeviceUnlockInput.kt` | 5KB | 设备凭据注入（⛔） |
| `shell/ShellClip.kt` / `ShellClipboard.kt` | 2/4KB | 剪贴板保存-还原（⛔） |
| `shell/AudioMuteLedger.kt` | 4KB | 移动期间静音（⛔） |
| `shell/DisplayOrientationWatch.kt` | 3KB | 用 `Binder.onTransact` 冒充 `ITaskStackListener` |
| `shell/MainScreenWatch.kt` | 7KB | 主屏任务监听（⛔） |
| `a11y/AndroidScreen.kt` | 117KB | 巨型屏幕读取器（树/截图/OCR/手势/等待） |
| `a11y/ScreenReader.kt` | 15KB | 读屏封装 |
| `a11y/NodeIds.kt` | 2KB | 节点 id 稳定性（本项目每次重读整树，不需要） |
| `a11y/OverlayHost.kt` | 23KB | 悬浮层（⬜） |
| `a11y/PhoneOcr.kt` | 4KB | OCR（⛔） |
| `settings/DeviceAccessSettings.kt` | — | 凭据加密存储（⛔，但见 D7.13 的存储设计） |

---

## 4. 值得知道的结论（按反直觉程度排）

这些是「读代码才能知道、且会做错」的点。设计文档里有对应的 D 编号。

| 结论 | 出处 | 本项目 |
|---|---|---|
| **`screencap -d` 要 unique id，`input -d` 要逻辑 id** | 两者实践 | D7.5 |
| **`UiAutomation` 是全设备独占的** | 两者实践 | D7.3 |
| **读虚拟屏的树，关键只有 `setServiceInfo(FLAG_RETRIEVE_INTERACTIVE_WINDOWS)`**，`connectWithTimeout` 也必需；构造器私有/公开都行 | dsh-Go `:773-835` | D7.2 |
| **keep-awake 只在屏自成显示组时做**，否则会让用户主屏也不灭 | Mika `DisplayAwake.needed` | D7.8（本轮对齐） |
| **`userActivity` 的 event 用 `TOUCH(2)`**，不是 `OTHER(0)` | Mika `:44` | D7.8（本轮对齐） |
| **`moveRootTaskToDisplay` 是异步的**；`move` 之后要轮询到任务报新屏，否则紧跟的 `destroy` 会杀掉刚挪走的 app | Mika 隐含 + 本项目实测 | D7.11b |
| **`getRunningTasks` 在 app uid 下只返回自己的任务** | 两者都在特权进程里调用 | D7.12 |
| **`Presentation` 必须用它自己的 window context**，换成 activity 类型会让 Android 12+ token 失效 | dsh-Go `BackgroundInputProbe.kt:35` | — |
| **注入的返回值不是收据**：`sendMotion` 返回 true 只表示请求被接受 | dsh-Go `InputProbe.kt:43` | — |
| **`ImageReader` 尺寸不随旋转变**，旋转只改逻辑坐标 | Mika `DisplayFrameGeometry` | D7.10 |
| **`rowStride / pixelStride` 才是真实每行像素数** | Mika `AgentDisplay:91` | — |
| **`attachInterface(null, "android.app.ITaskStackListener")`** 靠描述符冒充监听器 | Mika `DisplayOrientationWatch.kt:31` | D7.9 |
| **操作应串行化**：`UiAutomation` 独占，并发调用会互相打坏 | dsh-Go `SerialWorker` | 未做（H1） |

---

## 5. 如何追加新参考实现

1. §1 加一列：**形态**（提权方式 + 协议）+ **它服务什么产品**。后者决定哪些结论可套用，必须写。
2. §2 按**现有 6 组 21 项**逐项填。**不要新增分组**——分组是 MECE 的，新增会破坏互斥性。
   确实有全新能力时，先判断能否归入现有组；不能才新开一组，并在本节记录理由。
3. 每格写 **`文件:行号范围` + 函数名**，不写「见该文件」。「该文件有 93KB」不是索引。
4. §3 只列与该能力相关的文件，一句职责 + 大小。
5. §4 只记**反直觉且会做错**的点。已知的通用做法（如「用 try/catch」）不要写。
