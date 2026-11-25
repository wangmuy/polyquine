# PROOT 运行时

> 从 [AGENTS.md](../AGENTS.md) 拆出。**只有动沙箱（`hummerapp-src/proot/`、`dsh` 的沙箱部分）时才需要读。**
> 改 Hummer 应用的 JS、改 Rhino 脚本、改屏幕控制，都不需要这一页。
>
> 反向链接：[← AGENTS.md](../AGENTS.md) ｜ 相关：[TUI_SESSION.md](TUI_SESSION.md) ｜ [DSH_ASSETS.md](DSH_ASSETS.md)

本页内容：三层目录布局、`.staged` 幂等、NodeBootstrap、`runOnce`、线程陷阱、
Android 系统命令开关（含 shim/PATH/`--user 0` 的完整踩坑记录）、proot 二进制重建。

---
## 沙箱运行时（Rhino 脚本化 + proot）

- **proot 是一个独立的 app**（`hummerapp-src/proot/`）：`lib/ProotRuntime.js`（staging + argv + spawn）、`lib/TarHelper.js`、`lib/NodeBootstrap.js`、`assets/proot/`。宿主**对它零代码耦合**（`src/main` 21 处提及全在注释），所以整个沙箱可被另一个提供同名服务的 app 顶替 —— 见 README。
  - **跨 app 用库：manifest 的两级声明**。`dependencies` 指名 app，`inject`/`provides` 指名服务；顺序由 cordis 解析器给出（[docs/APP_DEPENDENCIES.md](docs/APP_DEPENDENCIES.md)），失败回退 DFS。两者都把对方 `lib/*.js` 求值进**同一 scope**，最后才是自己的 lib —— 所以 `ProotHelper.js` 能直接用 `ProotRuntime`。同 scope 意味着后加载覆盖先前（可从依赖方覆盖依赖的 helper）。
  - **`HummerAppLoader` 现在原样解压 zip 条目**（不再剥首层目录），所以 `lib/ProotRuntime.js` 就是 `lib/ProotRuntime.js`。历史教训：早期那段「无条件剥第一段」曾把它拍平成 `ProotRuntime.js`，导致跨 app 依赖加载静默失败——契约见 `app/build.gradle` 的 CONTRACT 注释。
  - **`extractZip` 解压前必须 `deleteRecursively()`**：hash 变化会重解，但只写不删，于是**从 zip 里消失的文件会永久留下**——脚本按**文件名**从该目录加载，已删除的 `OldScript.js` 仍可被加载。改 opencode 结构时撞上了：设备残留 `page.js` / `OpenCodeWebViewActivity.js`，全新设备却正常。注意 `.staged` 存 zip hash，**同 hash 不重解**。回归 `HummerAppExtractionTest`，注掉 `deleteRecursively()` 立刻失败。
  - `ScriptedActivity` 找脚本：先按 `extra_app_name`（给了就只看那个 app），没给就**搜索所有已解压 app**（根目录 → `js/`）；显式给 `EXTRA_SCRIPT_DIR` 则钉死那一条路径。**只有走 app 目录这条路才会求值该 app 的 `lib/` 与 `dependencies`**；找不到才 fallback 到 `assets/<DEFAULT_SCRIPTS_ASSET_DIR>/`，那条路**不加载 dependencies**（会打 warn）。历史坑：`extra_app_name` 缺失时曾直接 fallback，于是 `DshWebViewActivity` 看不到 `ProotRuntime`，Start DSH 卡在 "Starting…" 且无任何 proot 输出——**症状极不明显，只表现为「没有输出」**。
- 分层落地三层目录：
  - `files/proot/`：`proot`（可执行）、`rootfs/`（解压的 Debian）、`resolv.conf`、`proot_tmp/`、`bind-mounts.sh`（bind 配置）。
  - `files/proot_home/`：独立 HOME，bind 成 `/root`，存放 `.dsh/.npm/.config` 等用户数据，与可替换的 rootfs 分离。
  - `files/dsh/`：（原 `mobileuifix/` 移动端适配目录已随 dsh web 原生适配而废弃，旧设备上可能有残留，可忽略。）
- 幂等靠 `.staged` marker + 关键产物检查（proot 存在 + `rootfs/bin/bash` 可执行）。若 bash 缺执行位会删除重解。每次启动都会重新 `setExecutable` proot 以对抗 exec 位被清。
- `assets/proot/bind-mounts.sh` 定义 bind-mount（Rhino **只解析 `BIND=(...)` 数组**）；占位符 `{{HOME}}`/`{{RESOLV}}`/`{{APPS}}`（后者挂 `/root/polyapps`，**源不存在则整条跳过**，否则 proot 拒绝整条命令）。**此文件每次启动都重新 stage**——它曾只在首次解压时写，改动永远到不了已 staged 的设备。
- `hummerapp-src/dsh/startDsh.sh`（生成到 `assets/dsh/startDsh.sh`，在沙箱内跑：`npm install -g @deepseek-ai/dsh` + `dsh web --no-open`）。
  - **Node 由宿主侧准备，不再靠 apt**：**`proot/lib/NodeBootstrap.js`**（原本在 dsh，已搬到 proot——见下）下载 `node-v24.22.3-linux-arm64.tar.gz`（v24 LTS，Krypton）并解压到**持久 HOME** 的 `node/`（沙箱内即 `/root/node`）。**marker 带版本且被比对**（`.node_ready` 内容是 `vX.Y.Z`，`isReady()` 读出来和 `NODE_VERSION` 比）：升级版本时若只判断「marker 存在」，沙箱会永远留着首次安装的那个 Node —— 而 `ensure()` 会整体删除 `node/`，连带删掉 `node/lib/node_modules` 里的所有全局包（dsh、opencode），所以 `.env_ready` / `.opencode_ready` **也必须带 Node 版本**，否则升级后它们仍以为「已装好」，下一行就是 `exec: dsh: not found`（127）。原来的 `apt-get update && apt-get install -y curl xz-utils` + curl + tar 已删除：rootfs 里只有 `liblzma.so.5`（库，不是 `xz` 命令），那两个包纯粹为了解压一次 Node 而装。
  - **NodeBootstrap 住在 `proot` app 里，不在 dsh**：pi 也需要同一个 Node 运行时，而 pi 与 DSH 毫无关系。放在 dsh 里会迫使 `pi` 依赖 `dsh`，把两个无关工具通过一份 Node 安装耦在一起。放在 proot 里则两边都只是用自己已有的 `dependencies: ["proot"]`。dsh 的 `ProotHelper.js` 仍然直接引用 `NodeBootstrap.*`，因为同 scope 求值。
  - **`/root/node/bin` 在基础 guest PATH 里**（`GUEST_PATH_NODE`），不只是某个启动脚本里 `export`。原因有两个：npm 装的 launcher 是 `#!/usr/bin/env node` 脚本，**用绝对路径调用也仍然需要 `node` 能被解析**；而且用户在提示符下敲 `pi` 需要那个目录**本身在 PATH 上**。目录不存在时只是被跳过，无副作用。
  - **必须用 `.tar.gz`，不能用 `.tar.xz`**：Node 两种都发布，但 **XZ 在这里不可用**——`commons-compress` 有 `XZCompressorInputStream`（看着能用），实际委托给 `org.tukaani:xz`，那是**可选依赖、不在 classpath 上**，一解压就 `NoClassDefFoundError`（已用精确的 runtime classpath 在 JVM 上验证）。gzip 是 JDK 自带的，所以选 `.tar.gz` 就等于零新依赖。
  - 解压位于 `files/proot_home/node/` 而**不是 rootfs**：rootfs 是可替换的（`bin/bash` 丢执行位就会被删掉重解），装在里面会跟着丢。`targetSdk 28` 保证 `files/` 可执行，所以 `/root/node/bin/node` 能在沙箱里跑。
  - 解压实现了 `tar --strip-components=1`、还原执行位（**只还原执行位**，写位保持宽松，否则 `npm install -g` 会失败）、重建符号链接（`bin/npm`/`bin/npx` 是指向 `lib/node_modules/` 的软链，缺了就用不了 npm）。
  - 下载先写 `.part` 再改名，中断的传输不会被当成有效缓存；`.node_ready` 标记 + 可执行性检查共同决定是否需要重新 bootstrap。
- **`NetworkOnMainThreadException` 陷阱**：`ProotHelper.start` 是在 `onCreate` 里调的（主线程），任何网络操作都会抛这个。`ProotRuntime.start` 因此有第 5 个参数 `beforeStart`，它在 **worker 线程内部**执行——需要联网/耗时的准备工作放这里，别放在 `start` 外面。
- **`ProotRuntime.runOnce(ctx, purpose, script, onLine)`**：与 `start()` **并列**的一次性执行入口，用于「装个东西」这类任务（目前只有 pi 安装用）。
  - **为什么不能复用 `start()`**：`start()` 是**进程级单例**——有沙箱在跑时再调会打 `sandbox already running; start() ignored` 然后**什么都不做**。对 DSH 服务器是对的（只能起一个、复用），对安装器是错的：它必须**无论有没有服务器在跑都能执行**、**不能被静默跳过**、也**不能干扰**正在跑的进程。
  - `runOnce` 自己 `spawn` 一个短命 proot 进程，**不碰 `SingletonRegistry`**，`PROOT_TMP_DIR` 用 `proot_tmp/once-<purpose>/` 独立目录（proot 会在里面暂存 loader 文件，两个进程共用会打架，而 `runOnce` 恰恰设计成可与托管沙箱并存）。
  - **`script` 是一整段 shell 脚本**（以 `bash -lc <script>` 运行），**不要传 argv 数组**：传数组会走 `joinCommand`，把整行**再引号化一次**，bash 就把它当成一个巨大的命令名，报 `line 1: export PATH=...: No such file or directory`。argv 边界本身就是引号。


## Android 系统命令开关（`proot` 页面的 Switch）

**开关语义**：关（默认）/开只差两件事，但两件都必需 —— **额外的 `-b` 挂载** 与 **guest 的 PATH**。
- **`buildInnerCommand` 里那段 `PATH=` 才是关键**：它在 **guest 内部**执行，会**覆盖** `buildProcessBuilder` 在宿主侧设的 PATH。原先那串只有 POSIX 目录，于是 `/system/bin` 被丢掉，表现为「`/system/bin/getprop` 能跑、`getprop` 却 command not found」——一种很像「没支持」的半可用状态。现在按开关选 `GUEST_PATH_POSIX` 或 `GUEST_PATH_ANDROID`。
- **`/system` 与 `/apex` 早就在 `bind-mounts.sh` 里了**，`/linkerconfig` 也是代码自动加的。开关新增的是 Android 工具真正要读、而沙箱从来没有的路径：`/data`（包状态）、`/vendor`、`/odm`、`/product`、`/system_ext`。**每个都先判断宿主上是否存在**再 `-b`：proot 遇到不存在的 bind 源会**整个命令失败**，「这台机器没有 /odm」不能变成「沙箱起不来」。
- **判断 bind 是否真的生效，不能只看目录「可见」**：Debian rootfs **本来就带**空的 `/vendor`、`/data` 等挂载点目录，所以 `test -d` 永远为真。要看**条目数**：rootfs 的 `/vendor` 是 0 条，宿主是 23 条，开关打开后 guest 读到 **23** —— 这才是 bind 生效的证据。
- **`am`/`pm`/`cmd`/`dumpsys` 在 TUI 会话里默认会失败，原因不是 SELinux、也不是 bind**：是**会话的 PTY 占了 stdin**。实测（真机会话、app 自己的 uid、3/3 可复现）：

    ```
    am help                    -> cmd: Failure calling service activity: Failed transaction (2147483646)
    am help < /dev/null        -> 424 行帮助
    am help < /dev/tty         -> 正常
    am help <&-  （关掉 stdin）  -> 正常
    cat /dev/null | am help    -> 正常
    am help | cat              -> 失败（只重定向了 stdout，stdin 还是 PTY）
    ```

    判别标准是 **stdin 是否为「继承来的 pty slave」**——`/dev/tty` 行得通而 `/dev/pts/0` 行不通，所以不是「tty 一律不行」。
    - **这不是权限问题**（我先前写的「SELinux 不允许 app 上下文」是错的）：同样的命令在沙箱**外面**、用**同一个 uid** 是可以跑的；重定向 stdin 之后它们能连上服务并返回真实结果（`pm list packages </dev/null` 会回「Shell does not have permission to access user 666」——**这是服务真的被访问到之后给出的权限回答**，和我当初误判的那种「传输失败」是两回事）。
    - **参考项目 `E:\project\android\test` 为什么没有这个问题**：它**不用 `script`**——直接用 `ProcessBuilder` + `BufferedReader` 读普通管道，stdin 永远不是 PTY。它的 bind 就是我们已经有的那五个，env 也等价，**差别从来不在挂载**。
    - **修法**：开启 Android 命令时，把 shim 装到 **`/usr/local/bin`**（按 `$0` 分发，重定向 stdin 与 stdout，见下），只为 `am pm cmd dumpsys` 建软链；`getprop`/`toybox`/`id` 不动。
      - **为什么必须是 `/usr/local/bin`，不能是自己 prepend 一个私有目录**：`am`/`pm` 是**会去调 `cmd` 的 shell 脚本**，所以 shim 只在**它的目录位于 PATH 上时**才生效，而 PATH 很容易丢：

        ```
        pm path android                    -> 正常
        sh -c 'PATH=/system/bin; pm ...'   -> 失败（PATH 被替换）
        env -i /system/bin/pm ...          -> 失败（PATH 被清空）
        bash -lc 'pm ...'                  -> command not found（登录 shell）
        ```

        `/usr/local/bin` 同时在 rootfs 默认 PATH、我们的 `GUEST_PATH_POSIX`、以及 Debian 的登录 profile 里，所以不依赖调用方保留任何东西。（**这是我第一版修法的漏洞**：装在私有目录 + prepend PATH，用户一开登录 shell 就绕过。）
      - **开关关闭时必须主动删掉这些 shim**：正因为 `/usr/local/bin` 本来就在 POSIX PATH 上，装进去就是**持久**的——关掉开关起的新会话**照样能用 `am help`**，开关就变成半装饰。所以 `buildInnerCommand` 在关闭分支里跑同一段清理（删 `hm-wrapper` 与四个软链），安装分支也先清理一次以免残留旧的。**清理只删软链**，用户自己装的同名真文件不动。实测：关 → `command -v am` 为空；开 → `am help` 424 行。
      - **shim 必须同时重定向 stdout —— 这才是「输入 `pm list packages` 报错」的真正原因**。只重定向 stdin **看起来够用，其实不够**。实测（shim 已在 PATH 上、命令直接敲在提示符上）：

        ```
        pm list packages                  -> exit=2（stdin=/dev/null，stdout=PTY）
        pm list packages | cat            -> exit=2（stdout=管道）
        pm list packages > file 2>&1      -> exit=0
        pm list packages > /dev/null 2>&1 -> exit=0，但错误被「藏起来」了
        ```

        原因是 `am`/`pm` 都是 shell 脚本，会 `exec cmd`，而 **`cmd` 把自己的 stdout 交给系统服务**（让服务直接往里写）。**PTY 或管道**会让这个 binder 事务失败，**普通文件**则成功。并排实测：只重定向 stdin 的 shim → exit 2；stdout 落到临时文件再转发的 shim → exit 0。
        - **第三行最坑**：`cmd` 把失败信息打在 **stdout** 上，所以 `> /dev/null` 会把「正在失败」伪装成「成功」。验证时必须看退出码。
        - 因此 shim 用 `mktemp` 收 stdout+stderr 再 `cat`，且**不能用 `exec`**。代价是输出攒到退出才显示。
      - **shim 还要给 `pm` 追加 `--user 0`**：这台设备有 **3 个用户**——`0 机主`、**`666 XSpace`（vivo 私密空间）**、`999 应用分身`，而 `pm list packages` 不带 `--user` 时会去枚举**所有**用户，于是报 `Error: Shell does not have permission to access user 666`（注意它**仍然 `exit=0`** 且会打印自己的包，所以只看退出码会被骗）。加上 `--user 0` 后**这条错误完全消失**。
        - **`--user` 是「子命令级」选项，必须追加在子命令之后**：`pm --user 0 list packages` 会被拒绝（`Unknown command: --user`）。所以 shim 里是 `set -- "$@" --user 0`，并且在追加前检查调用方是否已经给了 `--user`（`--user` 与 `--user=` 两种写法都判）。
        - 对 `pm path` / `pm get-install-location` 追加 `--user 0` **无副作用**（实测输出不变），所以对 `pm` 一律追加即可。
        - **`am` 不做同样处理**：`am get-current-user` 加不加 `--user 0` 都是空——那是真实的跨用户限制，不是 flag 能解决的。
      - **`/linkerconfig` 不能直接 bind（这是那两条 warning 的来源）**：app **能读** `/linkerconfig/ld.config.txt`，但**读不到那个目录本身**（SELinux 拒绝 `getattr`），于是 `File("/linkerconfig").isDirectory()` 为 **false**，旧代码**静默跳过**该挂载。后果是每个 Android 命令都在 stderr 上打两条：

        ```
        WARNING: linker: failed to find generated linker configuration from "/linkerconfig/ld.config.txt"
        ```

        （用户看到的「2 个 warning」就是它，每个命令都来一遍。）**修法**：把真实 `ld.config.txt` 拷到 `files/proot/linkerconfig/` 再 bind 那个目录。实测**空文件也一样能消除 warning**（参考项目 `test` 里就是 0 字节的 `ld.config.txt`），且 `getprop`/`am help` 输出不变——所以读不到宿主文件时退回空文件是安全的。
    - **为什么用 PATH 上的真文件而不是 shell 函数**：重定向必须**逐次调用**发生（改会话 stdin 会废掉 vim 这类交互程序）；`script -c` 跑的是 **dash**，`export -f` 是 bash 扩展；而且最关键的——`pm` 会 **exec `cmd`**，那是**直接 execve**，不是 shell 查找，**只有 PATH 上的真文件拦得住**。
- **`am`/`pm` 是 shell 脚本（`#!/system/bin/sh` → `cmd activity`），`cmd`/`dumpsys` 才是 ELF**。所以真正干活的是 `cmd`，`am`/`pm` 只是转发。
- **`adb shell`（uid=0, `u:r:su:s0`）与 `run-as`（`u:r:runas_app:s0`）都不是 app 的真实上下文**：app 是 **`u:r:untrusted_app_27:s0`**。三者权限不同，用前两个测出来的结论不能直接套到 app 上。**唯一可信的环境是把 app 跑起来、在 TUI 里敲命令、看副作用文件**。

---

## proot 二进制重建（少见）

`bash proot_build/rebuild-proot.sh`（MSYS bash + Android NDK）。用 NDK clang 交叉编译 **termux/proot 的 commit `7266fb3`** 成 aarch64 二进制。**Debian rootfs 不再由这里产出** —— 它由 app 首次启动时下载（`ProotRuntime.ROOTFS_URL`）。完整前置条件与原理见 [docs/DSH_ASSETS.md](DSH_ASSETS.md)。

- **为什么 pin 在这个 commit**：`ProotRuntime` 建 argv 时带 `--link2symlink`，而这个 commit 正是 link2symlink 的修复（"name the l2s directory by descriptor, not by path"）。`faccessat2`/`clone3` 的处理也来自这个上游版本（`seccomp.c`/`enter.c` 里已有），**不是本地 backport**——patch 里没有这两样东西，别照抄旧说法。
- **本地 patch 只有 25 行，且只改构建侧**：`-Wl,-Ttext=` → `-Wl,--image-base=`（NDK 用 LLVM lld，不认 GNU ld 的拼写）+ `ashmem_memfd.c` 补 `#include <string.h>`。**不涉及运行时行为**。
- **二进制必须能在 app 私有目录执行**（`targetSdk ≤28`）。这条曾被写成「必须真静态（无 `PT_INTERP`）」，**已被实测推翻**：现在用的 `ahmed-alnassif/proot` 是 bionic 动态链接（`/system/bin/linker64` + `libc.so` + `libdl.so`，全是系统自带），`forkAndExec` 正常、能跑真沙盒。真判据是「依赖面只有 Android 系统库」，而不是静态与否 —— termux 的包仍不能用（依赖它自己的 libc/libandroid-shmem），proot-me 官方版仍不能用（glibc）。**别只解析 ELF 头就下结论**。
