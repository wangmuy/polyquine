# Shizuku 特权 CLI（rish）

本文记录 `shizuku` 应用如何让沙箱内的 coding agent 以 **Shizuku 的特权身份**（root uid 0 /
shell uid 2000）执行命令，以及实现中**实测**到的、违反直觉的坑。

配套：`app/build.gradle` 的 Shizuku 依赖块、`app/src/main/AndroidManifest.xml` 的 `<provider>`、
`rhinoapp-src/shizuku/`。

---

## 1. 为什么需要它

沙箱与 app **同 uid（10414）、同 SELinux 域（`u:r:untrusted_app_27`）**，所以 app 做不到的事
agent 也做不到。真机实测（app uid）：

| 操作 | app uid | 经 rish |
|---|---|---|
| 读别的 app 私有数据 `/data/data/com.tencent.mm` | `Permission denied` | ✅ 可读 |
| `pm list packages` | `Shell does not have permission to access user 666` | ✅ 512 条 |
| `settings get global device_name` | 空 | ✅ `V2329A` |
| `screencap` | `Capturing failed` | ✅ 237 KB PNG |
| `pm install` | `Unable to open file` | ✅ 可调 |

**所以缺的是特权执行，不是工具。** 而 agent 已经会用 `sh -c`，所以对外只暴露一个 CLI。

---

## 2. 两条独立通道，不要混淆

这是最容易搞错的地方。Shizuku 有**两套互不依赖**的机制：

```
  ┌── 授权 + 状态 ──────────────────────────┐
  │  Shizuku API (api + provider aar)       │   binder 由 Shizuku **推送**过来
  │  checkSelfPermission / requestPermission │   需要 <provider> + API_V23 权限
  └─────────────────────────────────────────┘
  ┌── 实际执行 ─────────────────────────────┐
  │  rish（888B 脚本 + 59KB dex）            │   自己 **广播** REQUEST_BINDER
  │  rish -c '<命令>'                        │   零依赖，不需要 provider
  └─────────────────────────────────────────┘
```

**关键事实**：`rish` **不经过 provider**。它广播
`rikka.shizuku.intent.action.REQUEST_BINDER`，Shizuku 的 `ShizukuReceiver` 收到后把 binder
直接回给 rish 自带的 `receiverBinder`（`ShellBinderRequestHandler.handleRequest`）。

所以：**provider + aar 是为了「授权状态可见、有回调」，不是为了 rish 能跑。**
（反过来说，只想要执行能力时，不引 aar 也能跑 —— 但就拿不到 `checkSelfPermission` 和拒绝回调。）

### 为什么 XML 里必须有 `<provider>`

`provider` aar 的 manifest **只有**这两行，**没有 `<provider>`**：

```xml
<uses-permission android:name="moe.shizuku.manager.permission.API_V23" />
<meta-data android:name="moe.shizuku.client.V3_SUPPORT" android:value="true" />
```

因为 `android:authorities` 必须是 `${applicationId}.shizuku`，而 AAR 编译期不知道使用者的包名。
**推不进去，只能手写**，且 `android:permission` 必须是
`android.permission.INTERACT_ACROSS_USERS_FULL`（shell 有、普通 app 没有）。

**那个 `API_V23` 权限是「有资格收 binder」的门票** —— Shizuku 服务端
`BinderSender.sendBinder()` 只给 `requestedPermissions` 里含它的包推 binder。

---

## 3. 客户端从已安装的 Shizuku APK 里取，不提交进仓库

`rish` 的两件东西都在 Shizuku 的 APK 里：`assets/rish`（888 B）和
`assets/rish_shizuku.dex`（59672 B，本机 13.6.0）。

**提交 dex 会与用户装的版本脱节**，所以运行时提取。

**提取不需要授权** —— 这是最反直觉的一点。普通 app **能读**别人的 APK：

```
-rw-r--r-- 1 system system u:object_r:apk_data_file:s0  base.apk
drwxrwx--x 147 system system                           /data/app
```

`/data/app` 是 `drwxrwx--x`：others 有 **`x`（可 traverse）但没有 `r`（不可列目录）**。
所以 **知道确切路径就能读**，而 `pm path moe.shizuku.privileged.api` 就给出确切路径。
已实测在真实 app 域读出 ZIP magic `PK\003\004` 并抽出完整 dex。

因此顺序是：**先提取客户端（无需授权）→ 再申请授权**。这样用户点「允许」时 CLI 已就位。

---

## 4. 实测到的坑（都违反直觉，逐条验证过）

### 4.1 提取出的 dex 必须只读，否则 ART 直接 Abort

```
mode 600 (可写)  ->  Aborted（exit 134）
mode 400 (只读)  ->  正常运行
```

原因（logcat 真因）：dex 可写时 ART 要写 `.odex` 到 root 拥有的 `/data/dalvik-cache`，app 无权
→ `art::Runtime::Abort`。**位置无关**，`code_cache` 里也一样。

**但注意**：重新提取时**不能直接覆盖** 400 的 dex（`FileOutputStream` 会 `EACCES`）。
`unlink` 只看**目录**权限，所以先 `delete()` 再写。

### 4.2 绝不能设 `LD_LIBRARY_PATH`

沙箱里跑 `app_process` 会报：

```
CANNOT LINK EXECUTABLE "/system/bin/app_process":
  library "libnativeloader.so" not found: needed by main executable
```

**直觉反应是指向 `/apex/com.android.art/lib64`，而那会让子进程 segfault（exit 139）**：

| 操作 | 结果 |
|---|---|
| 不加 `LD_LIBRARY_PATH` | `EXIT=0`，`uid=10414` |
| 加 `LD_LIBRARY_PATH=/apex/.../lib64:...` | **Segmentation fault (139)** |

同一个 dex，只差这一个变量。原因：Android 的 linker 按 `/linkerconfig/ld.config.txt` 的
**per-namespace 规则**解析；显式路径会绕过 namespace，让它绑到版本不匹配的副本
（`/system` 的 `app_process` 配 `/apex` 的 `libart`）。

**正确做法**：不设它，并确保 `/linkerconfig` 被 bind（`ProotRuntime` 自动加）。
另外必须 bind `/data`：`rish` 用 `BaseDexClassLoader` 从 **Shizuku 的 APK 路径**加载
`moe.shizuku.manager.shell.Shell`，那条路径在 guest 里要能解析。

### 4.3 proot 的 `-0`（fake root）会让 `[ -w ]` 说谎

宿主上 dex 确实是 `-r--------`，但在 `proot -0` 内：

```
-rw-------. 1 root root  59672 ... rish_shizuku.dex     ← proot 改写了上报的 mode
[ -w ] -> WRITABLE                                      ← 于是判断错误
chmod 400 也无效（exit 0 但不落盘）
```

**所以「是否只读」必须由宿主侧保证，脚本里的 `chmod` 只是兜底**，且**不能因为 `[ -w ]` 为真
就拒绝运行** —— 那会把一个能用的环境变成硬失败（我第一版就这么错了）。

### 4.4 上游 `rish` 的退出码永远是 0、stderr 永远丢失 —— 本项目的客户端已修复

> **别只看标题就下结论。** 这是**上游** `rish` 的缺陷，本仓库的 `assets/rish` 已经把它修好了 —— 见本节
> 后面的「修法」与「验证结果」（`want=42 got=42`）。保留这一节是为了记录问题本身和修法的两个踩坑点，
> 不是因为问题还在。`tasks.md` 5.3 说的「故意失败的命令返回非零」指的是**修复后**的行为。
>
> **Read past the heading.** This is a defect in **upstream** `rish`; this repository's `assets/rish` fixes
> it — see "the fix" and "verification" below (`want=42 got=42`). The section is kept to record the problem
> and the two traps in the fix, not because the problem persists.

这是最严重的，直接破坏 CLI 契约。实测上游版本（宿主直跑，与 proot 无关）：

```
rish -c 'exit 42'   -> rc=0
rish -c 'false'     -> rc=0
rish -c 'ls /nope'  -> rc=0
rish -c 'echo E >&2' -> 两个流都空
```

logcat 显示原因：

```
RISH: client dead, kill forked process
RISH: remote exit
RISH: exited with 0
```

退出码来自**异步路径**，报的是**包装进程被杀**，不是命令结束；命令自己的状态从未被读取。

**后果**：agent 无法区分「命令失败」与「没有特权」—— 而这正是 CLI 存在的意义。

**修法**（见 `assets/rish`）：远端 shell 用 `( cmd ) 2>&1; echo "<marker>$?"` 把
远端 `$?` 打到 **stdout**（stderr 不可用），本地捕获进临时文件，过滤掉 marker 行，用它的值
作为退出码。两个细节都是踩出来的：

- **用 `( )` 而不是 `{ }`**：`{ exit 42; }` 会直接退出远端 shell，marker 永远不打印 →
  一律变成 1。子 shell 的 `exit` 只是一个被观察到的状态值。
- **marker 要含 PID**（`__RISH_EXIT_$$__`）：固定字面量会把用户自己输出的同一行吃掉
  （实测 `rish -c 'echo __RISH_EXIT__99'` 输出消失）。

`RISH_RAW_STATUS=1` 可退回上游行为（原始流、恒 0）。

**验证结果**（精确值，非「非零即可」）：

```
want=0  got=0   id
want=1  got=1   false
want=42 got=42  exit 42
want=0  got=0   echo ok
want=1  got=1   ls /nope        → 且错误文本 `ls: /nope: No such file or directory` 保住
want=0  got=0   printf abc      → 无换行输出不再吃掉 marker
```

**两个已修的子缺陷**（都是先写错、再被测试抓出来的）：

- **marker 会被粘到上一行**：命令输出末尾没有换行时（`id; cat /proc/self/attr/current`），
  得到 `u:r:su:s0__RISH_EXIT_26491__0` —— marker 不再位于行首，**匹配失败、状态静默退回 1**。
  修法是在 marker 前先 `echo` 一个换行。注意必须**先取 `$?` 再 `echo`**，否则 `echo` 的
  成功会覆盖状态，导致**所有命令都报 0**（我这样错过一次，矩阵整体变 0）。
- **`RISH_RAW_STATUS=1`** 保留原始流，便于排查。


### 4.5 vivo 的冻结机制会丢 binder 广播

```
_V_QuickFrozen_VFPS: Skip deliver broadcast[rikka.shizuku.intent.action.REQUEST_BINDER]
                     to frozen app[moe.shizuku.privileged.api]
```

**看起来像授权问题，实际是系统冻结**。表现是 `rish` 打 Shizuku 自己的那句
"Request timeout ... disable all battery optimization features"。

#### 为什么「已授权」和「超时」会同时出现

这是最容易误判的地方，因为两条路用的**不是同一个 binder**：

| 路径 | 对端 | 冻结影响 |
|---|---|---|
| `checkSelfPermission()` / `getBinder()` | `shizuku_server`（**root，不在冻结名单**） | 不受影响 |
| `rish` 的 `REQUEST_BINDER` 广播 | **manager app**（`moe.shizuku.privileged.api`，普通应用） | **被丢弃** |

所以 UI 显示 "already granted" 完全正常，而 `rish` 仍然超时 —— 它们不共享通道。
`rish_shizuku.dex` 里的 `ShizukuShellLoader` 是**独立进程**，它没有本应用的 binder，
只能靠广播向 manager 要一个。

**实测**：manager 在前台时 `rish` 3/3 成功并持续可用；被冻结时 10+ 次全部失败，
**且单纯重试永远不会恢复**（必须让 manager 再次活跃）。

#### 关键：`dumpsys deviceidle whitelist` 对它无效

电池优化白名单已经包含了两个应用，冻结照样发生 —— vivo 用自己的机制，不看那个列表。

#### 修法：把 manager 带到前台，然后回来

`assets/rish` 之外，应用侧要做的只有一件事：

```js
// 1. 启动 manager 的 activity（让它解冻）
mActivity.startActivity(managerLaunchIntent);   // 必须从 UI 线程
// 2. 等它真的被调度（固定 sleep 会输掉竞态）
Thread.sleep(2500);
// 3. 把前台还给自己，否则它会盖住本应用的 UI
mActivity.startActivity(intentToSelf /* REORDER_TO_FRONT */);
// 4. 客户端仍然超时就再 warm 一次、重试一遍
```

**第 4 步不是保险，是必需的**：单次 warm-up 会输掉竞态（实测 `sleep(1200)` 失败、
`sleep(2500)` 才稳定）。用「超时文本 + 重试」判定比猜一个固定延时可靠。

#### 第一次会弹 vivo 的跨应用启动确认框

```
"DSH Hummer Launcher" wants to open "Shizuku"
[始终打开] [仅打开一次] [取消]
```

`com.vivo.appfilter/.activity.AppJumpPromptActivity`。**用户点一次「始终打开」之后就
不再弹**，warm-up 全程静默。点之前 manager 不会真的起来，所以那时 warm-up 无效 ——
这是**首次使用的固有限制**，不是缺陷。

#### 另一个坑：`startActivity` 必须在 UI 线程

从 worker 线程调用会抛 `CalledFromWrongThreadException`，而**自检只会显示普通的超时**，
错误只在 logcat 里 —— 极易误判成「冻结没修好」。所以必须 `runOnUiThread` 并等它完成。


### 4.6 每次调用 = 一个 JVM

`app_process` 每次都要起 ART（数百毫秒级）。对 agent「一次一条命令」的用法可接受，
**不要用在紧密循环里**。

### 4.7 `bindUserService` 的回调在主线程 —— 在 `onCreate` 里等 latch 必超时

The callback is delivered on the main thread, and `Virtdisp`'s `onCreate` also runs there. Sleeping for the bind
there blocks the very looper that would deliver it, so the latch never opens.

回调投递在主线程，而 `Virtdisp` 的 `onCreate` 也在主线程。在那里 sleep 等绑定，挡住的正是**本该投递它的那个 looper**，
latch 永远不开。

`Virtdisp.call()` 现在用 `onMainThread()` 判定：**只有非主线程才等**；主线程返回 `retry:true`，由页面
`Handler.postDelayed` 异步重试。实测 3.8 秒就绪、0 ANR。**Rhino 的 `Thread.sleep` 不会让出 Android looper。**

### 4.8 service 上写 `android:process` 会让 Shizuku 不回调

Shizuku starts the component in a process **it** creates. Declaring
`android:process=":virtdisp"` makes Android try to start that process under the app uid instead, so
`onServiceConnected` never fires — the process name has to come from Shizuku, not from the manifest.

Shizuku 在**它自己创建的**进程里启动组件。写 `android:process=":virtdisp"` 会让 Android 试图以 app uid 启动那个进程，
于是 `onServiceConnected` 再也不回调 —— 进程名必须由 Shizuku 给，不能来自 manifest。

### 4.9 `handler.js` 的 `JavaAdapter` 必须先装 loader

It runs inside the Shizuku UserService (`app_process`), which **never runs `App.onCreate`**, and
`Class.forName(name)` there resolves through the **boot** loader — so `DexGeneratedClassLoader` only gets
installed if `app.getClassLoader()` is passed explicitly.

它跑在 Shizuku UserService（`app_process` 起），**不跑 `App.onCreate`**，且那里的 `Class.forName(name)` 走
**boot** loader —— 只有显式传 `app.getClassLoader()` 才能装上 `DexGeneratedClassLoader`。

另：`toString` 必须实现，`TimerTask` 不能多包一层。

---

## 5. CLI 契约

```sh
# 在沙箱内（guest 视角）
/root/rish/rish -c '<命令>'      # 或把 /root/rish 加进 PATH 后：rish -c '<命令>'
```

- 输出走 stdout；**stderr 被合并进 stdout**（4.4，否则会丢）
- 退出码是命令的真实状态（4.4 修复后）
- 用**绝对路径**调用：脚本用 `dirname "$0"` 定位 dex，`./rish` 在脚本 cd 之后会失效
- 放 `files/proot_home/rish/`，即 guest 的 `/root/rish/` —— 该目录**已经**被 bind 成 `/root`，
  所以**不需要改 `bind-mounts.sh`**

### 5.1 `runOnce` 不会自己 stage 沙箱
`ProotRuntime.runOnce` **故意不做 staging**（`start()` 和 `startInteractive()` 各自会调
`ensureStaged()`，`runOnce` 交给调用方）。漏掉它时：

- **在别人用过沙箱之后**能跑（rootfs 已存在）
- **清空应用数据后的第一次**失败：`files/proot/` 里没有 `rootfs`，`runOnce` 报
  `/bin/bash: No such file or directory`，而界面只显示「自检失败」——和授权问题长得一模一样

所以**每次 `runOnce` 之前都要 `ProotRuntime.ensureStaged(ctx)`**（`pi` 应用在
`rhinoapp-src/pi/index.js` 里就是这么做的）。首次要解压 106 MB rootfs，需要给它时间。

### 5.2 `rish` 是**双路径**的：先走 binder bridge，失败才回退广播

`rish` 有两条拿 binder 的路，**失效条件互补**，所以现在是「一个命令、内部按序尝试」：

| 路径 | 怎么拿 binder | 什么时候失效 |
|---|---|---|
| `rish-bridge`（首选） | 本应用**已持有**的 binder → `IShizukuService.newProcess` | app 被降到 `cpuset:/background`（监听线程不被调度） |
| 广播（回退） | 广播 `REQUEST_BINDER` 给 Shizuku **manager app** | manager app 被冻结（见 4.5） |

`rish` 的实现就是（见 `assets/rish`）：

```sh
"$BASEDIR/rish-bridge" "$@"        # 先试 bridge
if [ $? -ne 125 ]; then exit $?; fi # 125 = bridge 根本没跑起来 → 回退
... 原来的广播路径 ...
```

**为什么用 125 而不是 1**：`1` 是命令本身的常见退出码。若用 `1` 判断「bridge 失败」，那么
`rish -c false` 会被误判成 bridge 故障、再走一遍慢路径，**每次失败都翻倍耗时**。所以
`rish-bridge` 用 **125** 专表示「完全没跑起来」，命令自身的退出码原样透传。

实测（同一台设备，两个方向都验证过）：

```
# app 前台（TUI 场景）—— 广播路径此时是坏的，bridge 正常
./rish -c 'pm list packages --user 0 | wc -l'   -> 513
RISH_NO_BRIDGE=1 ./rish -c id                   -> Request timeout
./rish-bridge -c id                             -> uid=0(root)

# app 后台 —— bridge 静默，回退接管
elapsed=21s rc=0  uid=0(root)      # 20s 是 bridge 的超时，之后回退成功
```

**超时是有界的（20 秒）**，这点很关键：app 在 `background` cpuset 时 bridge 是
**「连上但不回话」**，不是「连接被拒绝」。没有超时的话客户端会**永久挂起**（实测挂了几分钟，
还把 adb 会话一起拖死）。`RISH_BRIDGE_TIMEOUT` 可调。

#### 为什么不能只留 bridge（也不能只留 rish）

两条路的失效条件正交，缺一条就有一半场景不可用：

- **TUI 里用**：app 在前台 → bridge 有效，广播大概率失效
- **dsh 后台模式**：app 在后台 → bridge 挂起，广播在 manager 清醒时仍然可用

> ⚠️ **app 会在失去前台后降到 `cpuset:/background`，进程仍然活着但监听线程不被调度。**
> 实测回桌面 120 秒后 `pid` 不变、socket 文件仍在，但连接无响应；把 app 拉回前台**立刻恢复**。

#### 旧结论更正

本节早先写的是「唯一前置条件是让 manager 活跃，窗口 60–90 秒」，**那条是错的**，两个原因：

1. 窗口实际只有 **~10–30 秒**（由 `addPowerSaveTempWhitelistApp(pkg, 30s)` 给出，且由
   **本应用**进前台触发，不是 manager）。
2. 更重要的是 **TUI 场景下它根本不稳定**：TUI 启动本身要几秒，很容易吃掉窗口。用户按
   「warm-up → 立刻进 TUI」操作仍然失败，就是这个原因 —— 现在靠 bridge 解决。


---

## 6. 授权流程（四态，别合并）

`Shizuku.checkSelfPermission()` 在 binder 未到时**抛异常**，不返回 DENIED。所以：

```
1. Shizuku 装了吗          PackageManager，无需权限
2. 提取客户端               无需权限（见 §3）
3. 等 binder（4s）          addBinderReceivedListenerSticky
     └ 超时 -> 「已安装但未运行/被冻结」（§4.5）
4. 权限
     granted              -> 直接用
     denied               -> requestPermission(0) + 回调
     denied-permanently   -> shouldShowRequestPermissionRationale()==true：
                             **再申请不会弹窗**，必须提示去 Shizuku 内授权，不要死循环
     no-binder            -> 报「未知」，**绝不能报成「拒绝」**
```

**授权是用户点一次、之后持久**（实测第二次启动 `RequestPermissionActivity` 出现 0 次）。
但它**无法自动化**，这是硬约束。

### 6.0 重启 `shizuku_server` 不需要重新授权（实测）

调试时经常要重启 server（换 RAM dump、清残留 UserService）。它**不会**丢掉已有授权：

```sh
adb shell pkill -9 -f shizuku_server
SO=$(adb shell "find /data/app -path '*moe.shizuku.privileged.api*/lib/arm64/libshizuku.so' | head -1")
adb shell "$SO"          # 打印: "shizuku_server pid is NNNN"
```

实测：重启后 Shizuku 界面直接是「已授权 1 个应用」，本应用的页面显示
「已授权 / already authorized」，无需再点一次。

**不要点 UI 上的「启动」按钮** —— 那是「通过无线调试启动」的路径，会先要求「配对」
（实测弹 `请先进行配对步骤。`）。adb 已有 root 时，`libshizuku.so` 是唯一正确的入口，
这也正是界面「查看指令」给出的那条命令。

用 uiautomator 确认状态：

```sh
adb shell am start -n moe.shizuku.privileged.api/moe.shizuku.manager.MainActivity
adb shell uiautomator dump /data/local/tmp/s.xml
adb shell cat /data/local/tmp/s.xml | grep -o 'text="[^"]*"'
# 期望: 'Shizuku 正在运行' / '版本 13.5，root' / '已授权 N 个应用'
```

**重启 server 不会解决冻结问题**：如果测试表现为卡死，先看 `ps` 里有没有 `do_freezer_trap` ——
那是厂商 freezer，跟 Shizuku 无关，见 `AGENTS.md` 的「跑全量测试时注意」。

### 6.1 Shizuku 的「应用管理」列表里看不到本应用：`shizuku_server` 缓存了包信息

**现象**：Shizuku 界面「已授权 N 个应用」里只有别的应用（如 ZArchiver），**没有本应用**，
所以用户无法从 Shizuku 里撤销/重新授权。

**不是缺声明**。Shizuku 的筛选条件（`ShizukuService.getApplications()`）：

```java
} else if (pi.applicationInfo.metaData != null
        && pi.applicationInfo.metaData.getBoolean("moe.shizuku.client.V3_SUPPORT", false)
        && pi.requestedPermissions != null
        && ArraysKt.contains(pi.requestedPermissions, PERMISSION)) {
    list.add(pi);
}
```

两个条件本应用都满足，实测（`app_process` 以本应用身份读）：

```
metaData     = Bundle[...]
V3_SUPPORT   = true                                              ← 来自 provider aar
requestedPermissions = [..., moe.shizuku.manager.permission.API_V23, ...]
```

`V3_SUPPORT` 由 `provider` aar 的 manifest 声明，AGP 会**自动 merge** 进最终 APK ——
不需要手写（这一点容易误以为是漏了）。

**真因**：`shizuku_server` 长期常驻（本机从 10-20 起就没重启过），它用
`PackageManagerApis.getInstalledPackagesNoThrow(GET_META_DATA | GET_PERMISSIONS)` 查包，
**拿到的是它启动时/缓存里的包信息**。本应用是后来才装的、`V3_SUPPORT` 更是之后才加进去的，
所以 server 眼里本应用「没有那个 meta-data」，于是不进列表。

**修法：重启 `shizuku_server`**。实测重启后立即出现：

```
ZArchiver / ru.zdevs.zarchiver
DSH Hummer Launcher / io.github.wangmuy.polyquine    ← 出现了
```

**副作用（要知道）**：server 重启会**清掉之前的授权**，需要重新点一次「始终允许」。
这台设备没有 `su`，Shizuku 的「启动程序」报 `Starting with root... Can't open root shell`，
所以 server 需要手工拉起（`app_process` + `-Dshizuku.library.path=<apk>/lib/arm64` +
`--application rikka.shizuku.server.ShizukuService`）。

**什么时候会自然发生**：用户重启手机、或在 Shizuku 里重新 Start 服务、或装上本应用后
重启过 Shizuku —— 列表就会出现。所以这**不是永久缺陷**，只是「本应用装得比 server 晚」
这个顺序问题的表现。

---

### 6.2 binder bridge 的四个平台坑（每个都实测过）

bridge 用**本地 Unix socket**：app 起 `LocalServerSocket`，脚本用 `nc -U` 连，协议是一行
`CMD <shell命令>` → 回 `EXIT <code>` + 输出。参考实现见 `E:\project\android\test` 里的
`UnixSocketServer.kt`。四个坑：

**① `LocalServerSocket` 只有 `FileDescriptor` 重载会**真的**建出 socket 文件。**
`LocalServerSocket(String)` 和 `LocalServerSocket(LocalSocketAddress)` 都解析到
**ABSTRACT 命名空间**：bind 成功、日志报「listening」，但磁盘上**没有节点**，shell 无从连接。
（`node exists: false` 是唯一线索。）

正确顺序 —— 先 `bind()` 造节点，再把 **fd** 交给 `LocalServerSocket`：

```js
var bound = new Packages.android.net.LocalSocket();
bound.bind(addr);                    // FILESYSTEM 命名空间，会落盘（srwx------）
bridgeBoundSocket = bound;           // ★ 必须保活，否则 fd 被关，accept 报 EBADF
bridgeServer = new Packages.android.net.LocalServerSocket(bound.getFileDescriptor());
```

`LocalSocket.listen()` 走不通：它**不在运行时的方法表里**（`NoSuchMethodException`）。

**② socket 不能放在 `filesDir` 根下。** 这台设备上 `files/` 是 `drwxrwx--x`（others 无**写**位），
bind 会失败但**不报错**。要放在 app 自建的子目录（`drwx------`）里。这里放在
`proot_home/bridge/`，因为 `proot_home` 已经 bind 成 guest 的 `/root`，脚本能用短路径。

**③ 服务端必须 `shutdownOutput()`。** `nc` 只有在看到对端 EOF 才退出；只 `close()` 会让它
**挂住**（不是报错）。但**绝不能调 `shutdownInput()`** —— 关读端会影响共享 fd，实测把
adb 会话一起弄死了。

**④ Rhino 把 `waitFor()` 的 int 变成 double。** `StringBuilder.append(double)` 会打印
`EXIT 0.0`，客户端的 `sed 's/^EXIT \([0-9]*\)$/'` 匹配不上。要
`String(Math.round(Number(exit)))` 显式转成整数字符串再 append。

另外两个 Rhino 细节：`InputStream.read` 重载解析不了（`找不到函数 read`），要用
`Class.forName("java.io.InputStream").getMethod("read", byte[].class)` 绑定；而
`Method.invoke` 是 varargs，**必须把 byte[] 包进 `Object[1]`**，否则报
`无法将 [B 转换为 java.lang.Object[]`。还有 `IRemoteProcess.getInputStream()` 返回的是
**`ParcelFileDescriptor`**（不是 `InputStream`），要用 `getFileDescriptor()` 包成
`FileInputStream`。

### 6.3 socket 文件的生命周期：**文件存在 ≠ 有人在听**

这是 6.2 里最容易被漏掉、后果最烦的一条：**socket 节点比创建它的进程活得久。**

强杀、崩溃、重装 APK 之后，磁盘上都会留一个 `srwx------` 的 `rish.sock`，但**没有任何进程
bind 它**。而 `bind()` 遇到已存在的节点会 `EADDRINUSE` —— 所以只要留一个孤儿，bridge
就**再也起不来**，而且不会有任何报错。

实测三个必然出现的状态：

| 操作 | 文件 | 监听者 | 后果 |
|---|---|---|---|
| 强杀 app | 还在 | 无 | 孤儿，下次 `bind()` 失败 |
| 点「停止 bridge」 | **原来还在** | 无 | 同上（已修） |
| 重装 APK | 还在 | 无 | 同上 |

**关键：不能靠文件存在性判断，也不能靠 `/proc/net/unix`。** 实测 bridge **确实在监听且能
连通**时，`grep rish.sock /proc/net/unix` 仍然是**空**的 —— 那个表在这个命名空间下不可靠。
唯一可信的判据是**尝试连接**：监听者会 accept，孤儿会立刻 `ECONNREFUSED`。

修法是三处：

1. **`startBridge` 绑定前先探测**（`isSocketAlive`）：连一下，`ECONNREFUSED` 才删；删不掉
   或探测结果含糊就**放弃启动并报错**，绝不盲目 `delete()`。
   - 反过来同样重要：**绝不删活着的节点**，那会把正在服务的 server 变成孤儿。
   - 旧写法是 `if (path.exists()) path.delete();` —— 无条件删且**忽略返回值**，于是
     「删失败」和「删成功」表现完全一样（都继续往下走，然后 bind 失败）。
2. **`stopBridge` 主动删文件**：不删的话「停止 → 启动」自己就把自己锁死。
3. `mkdirs()` 的返回值也不能信（目录已存在时也返回 false），改为**后置检查**
   `if (!dir.isDirectory())` 判定。

实测（3 轮连点启动/停止 + 强杀恢复）：

```
启动后=[rish.sock]  停止后=[]              ← 3/3 轮
强杀后文件=[rish.sock] 监听者=0            ← 孤儿
点启动 → "removed a stale node left by a previous process" → 恢复正常
```

## 7. 已知限制

- **无法在无人值守下完成首次授权**（需要用户点一次）。
- **依赖 Shizuku 保持不被冻结**；被冻结时表现为超时，不是权限错误。
- **只用 rish**：`ShizukuBinderWrapper` 那条路（`pm install` 带结构化回调、`getUsers`）没有实现。
  rish 覆盖「跑命令」，是 agent 需要的那个形状；wrapper 是另一个能力，binder 到位后不需要新管线。
- **没建 UserService**：它的价值是「自己的 Java 跑在 uid 0」；当初考虑它只是想读 Shizuku 的
  APK，而 §3 证明读 APK 不需要任何特权。

