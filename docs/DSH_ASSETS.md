# 沙箱资产（proot + Debian rootfs）的构建与出处

本文档是 `AGENTS.md` / `README.md` 里「见 `DSH_ASSETS.md`」的落点。它记录**两块大二进制从哪来、怎么重建、为什么要自编译**。

两块资产都放在 **proot Hummer app** 里（`hummerapp-src/proot/assets/proot/`），**不入 git**（见 `.gitignore`）：它们由 `proot_build/rebuild-proot.sh` 生成。

| 资产 | 大小 | 内容 |
|---|---|---|
| `proot` | 3.7 MB | 静态 aarch64 bionic ELF，沙箱的入口 |
| `rootfstargz` | 28 MB | Debian bookworm-slim arm64 rootfs（tar.gz） |
| `bind-mounts.sh` | <1 KB | 手写，**入 git**，定义 `BIND=(...)` |
| `resolv.conf` | <40 B | 可选，手写 |

缺失时 app 仍能构建，但首次启动 staging 会报找不到资产。

---

## 1. proot 二进制

### 为什么自编译

**Android 上必须真静态链接。** 解析现有二进制的 ELF 程序头可以确认：

```
e_machine = 183 (AARCH64)
e_type    = 2   (EXEC)
PT_INTERP present: False      ← 真静态，不依赖任何解释器/动态库
```

这个要求筛掉了所有现成的 prebuilt：

| 来源 | 形态 | 为什么不能用 |
|---|---|---|
| termux-packages 的 `proot` 包 | 动态链接，依赖 `libtalloc.so`、`libandroid-shmem`、termux 的 libc | 需要把 termux 整个 `/usr/lib` 前缀搬进 APK；`libandroid-shmem` 还是 termux 自己的 fork |
| proot-me 官方 release | glibc 动态链接 | Android 是 bionic，ABI 不兼容 |
| termux/proot 仓库 | **只发源码，不发二进制** | — |

另外 `targetSdk` 必须保持 **≤28**：Android 10+ 把 app 私有目录挂成 `noexec`，`forkAndExec` 会 EACCES。这跟静态链接是两件独立的事，两件都要满足。

### 为什么 patch

`proot_build/proot.patch` **只有 25 行，且只改构建侧**——这说明上游 proot 代码本身在 Android 上是正常工作的，只是要用正确的方式编译：

```diff
  # 1. NDK 用 LLVM lld，不认 GNU ld 的 -Ttext=
- LOADER_LDFLAGS += -static -nostdlib -Wl,-Ttext=$(LOADER_ADDRESS)
+ LOADER_LDFLAGS += -static -nostdlib -Wl,--image-base=$(LOADER_ADDRESS)

  # 2. ashmem_memfd.c 少了一个头（用了 memcpy 但没 include）
+ #include <string.h>
```

**不涉及任何运行时行为**，所以不存在「patch 引入了 Android 特有问题」的风险。

> 注意：`faccessat2` / `clone3` 的支持**不是**本地 backport，而是 pin 住的那个上游 commit 自带的（`src/seccomp.c`、`src/enter.c`、`src/fake_id0.c`、`src/sysnums-arm64.h` 里都有）。patch 里没有这两样东西。

### 为什么 pin 在这个 commit

```
commit 7266fb3e8516535682f5a9c8f3a7e70f6506eddb
link2symlink: name the l2s directory by descriptor, not by path
```

`ProotRuntime` 构造 proot argv 时**必定带 `--link2symlink`**，而这个 commit 正是 link2symlink 的修复。选它是有针对性的，不是随手取的 HEAD。

### 重建

```bash
bash proot_build/rebuild-proot.sh
```

幂等、可重跑。前置条件（脚本头部也写了）：

- **Android NDK**，路径由 `NDK_DIR` 指定，默认 `/d/android/android-sdk/ndk`，版本由 `NDK_API` 指定（默认 `30.0.14904198`）
- **MSYS/Cygwin bash**（Windows 上）、`make`、`git`、`curl`、`sha256sum`

> 本机已确认 `D:\android\android-sdk\ndk\30.0.14904198` 存在，所以默认配置可直接跑；`NDK_DIR` 下也装了 16→30 的多个版本，需要时用环境变量覆盖即可。

脚本会：拉取 `termux/proot` 并 pin 到 **commit `7266fb3e8516535682f5a9c8f3a7e70f6506eddb`** → 校验 sha256 后解压 `talloc-2.4.3` → 打 patch（`git apply --check` 保证不重复打）→ 用 NDK clang 交叉编译 → 产出静态 aarch64 bionic ELF。

`SKIP_DOWNLOAD=1 bash rebuild-proot.sh` 可只用已拉取的源码。

### 维护成本

**接近零，因为上游是 pin 死的：**

- 不需要跟进上游变动——除非你主动想升级
- patch 只有 25 行，且是构建适配
- 二进制完全静态 → 不随系统/库更新而变化

只有两种情况需要重跑：**升级 proot 版本**，或**换 Debian rootfs**。

> 二进制本身**不入 git**（`.gitignore` 里排除了 `proot` 与 `rootfstargz`，`bind-mounts.sh` / `resolv.conf` 这些小文件是入 git 的），所以新环境首次构建前需要跑一次脚本。本机已确认默认 NDK 存在，可直接跑。

---

## 2. Debian rootfs

由 Docker Hub 的 OCI registry 拉取，**按 layer digest pin**：

```
镜像:   debian:bookworm-slim (arm64)
digest: sha256:75782e20ea1f4a9d9259bc20a5ecbbea8d5943bf5370bf0f5727900728f1cc9a
大小:   28117289
```

刷新 slim 镜像时要同步更新脚本里的 `DEBIAN_LAYER_DIGEST` 与 `DEBIAN_LAYER_SIZE`。

### rootfs 里有什么、没有什么（影响脚本写法）

| 有 | 没有 |
|---|---|
| `tar`、`gzip`、`dpkg`、`apt-get`、`bash` | **`curl`、`wget`、`xz`**（只有 `liblzma.so.5` 库） |
| | **`node`** |

这就是为什么 **Node 由宿主侧下载解压**（`dsh/lib/NodeBootstrap.js`），而不是在沙箱里 `apt-get install curl xz-utils` 再 `curl`：那两个包纯粹为了解压一次 Node 而装。详见 `AGENTS.md` 的「Node 由宿主侧准备」一节。

---

## 3. 运行时布局

staging 后的目录结构（`ProotRuntime.ensureStaged`）：

```
files/proot/                    # 可替换，丢了会自动重解
  proot                         # 每次都重设执行位（对抗 exec 位被清）
  rootfs/                       # 从 rootfstargz 解出，必须有可执行的 bin/bash
  proot_tmp/                    # PROOT_TMP_DIR
  resolv.conf
  bind-mounts.sh
  .staged                       # 幂等 marker
files/proot_home/               # 持久 HOME，bind 成沙箱内的 /root
  node/                         # Node 运行时（宿主侧解压，见 NodeBootstrap.js）
  .node_ready
  .cache/node-*.tar.gz
  .dsh/ .npm/ ...
```

**关键区分**：`files/proot/` 是可替换的——只要 `rootfs/bin/bash` 丢了执行位，`ProotRuntime` 就删掉整个 rootfs 重解。所以任何**需要持久**的东西（Node、用户数据）都必须放 `files/proot_home/`。

### rootfs 是从 zip 流式读的

`rootfstargz` 在 proot app 的 manifest 里声明为 `"stream"`，**不会被解压到 `files/`**：它 28 MB，解压出来只是被读一次就丢弃（内容最终变成 `files/proot/rootfs`）。`ProotRuntime` 直接从 APK 内的 `assets/hummerapps/proot.zip` 用 `ZipInputStream` 流式读取。

注意归档在 **APK 的 assets** 里，不在 filesDir——`HummerAppLoader` 是从它里面往外解压，归档本身只能通过 `AssetManager` 拿到。

---

## 4. bind-mounts.sh

由 `ProotRuntime` 解析（**只解析 `BIND=(...)` 数组**），支持占位符：

```
{{HOME}}    -> files/proot_home
{{RESOLV}}  -> files/proot/resolv.conf
```

`bind-mounts.sh` 本身**入 git**（手写小文件），不同于上面两块大二进制。
