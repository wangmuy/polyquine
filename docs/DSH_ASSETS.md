# 沙箱资产（proot + Debian rootfs）的构建与出处

本文档是 `AGENTS.md` / `README.md` 里「见 `DSH_ASSETS.md`」的落点。它记录**沙箱的两块二进制从哪来、怎么重建**。

## 现状：两个二进制都下载，APK 里什么都不带

| 资产 | 大小 | 从哪来 | 入 git |
|---|---|---|---|
| `proot` | 274 KB | **首次 staging 下载**（`PROOT_URL`） | 否 |
| Debian rootfs | 27 MB | **首次 staging 下载**（`ROOTFS_URL`） | — |
| `bind-mounts.sh` | <1 KB | 手写 | **是** |
| `resolv.conf` | <40 B | 手写 | 否 |

**这个划分是 2026-11 的改动。** 此前两块都打包：`proot` 3.7 MB + rootfs 26.8 MB = 30.4 MB，
占掉 48.4 MB APK 的 63%。现在 APK 是 **16.6 MB**，`assets/proot/` 只剩 14 KB 的手写文件。

改动理由：rootfs 从头到尾没有被定制过 —— 旧的构建步骤只是把 Docker Hub 的
`debian:bookworm-slim` arm64 layer 原样 `cp` 再改名；`proot` 虽然是我们编译的，但构建可复现，
而且公共仓库为同一个 commit 发布了**字节一致**的产物（实测 sha256 相同）。打包换来的是两份会过期的
副本和一个三倍大的下载量。

**两个二进制的 digest 策略不同，这是有意的：**

| | 源 | digest |
|---|---|---|
| `proot` | 绑定一个上游 commit 的 release | **不匹配即失败** |
| rootfs | Debian 滚动更新的镜像 | 只记 warning |

proot 的 release 与 commit 一一对应，不同字节只可能是换了二进制；rootfs 不同字节说明 Debian 发了
新版，那是常态。

### rootfs 的下载源

```
https://raw.githubusercontent.com/debuerreotype/docker-debian-artifacts
  /dist-arm64v8/bookworm/slim/oci/blobs/rootfs.tar.gz
```

`debuerreotype` 就是官方 Debian Docker 镜像的构建工具，所以这就是旧 `cp` 命令拷的同一个产物。
实测 26.84 MB、7.3 MB/s、不限流（GitHub raw），2026-11-23 刚更新过。

**跟随 `latest`，digest 只作 warning**：`latest` 跟随 Debian 自己的更新，这影响沙箱内 `apt` 能否用；
钉死 digest 会把镜像冻结在 APK 的生命周期上。所以拿到的 sha256 与「上次打包的那份」
（`75782e20…`）不同时**只记一行 warning，不中止安装** —— 那正是 Debian 发布了新版本，属于预期。

**离线或需要钉版本时**：把 tarball 放到 `hummerapp-src/proot/assets/proot/rootfstargz`，
`ProotRuntime.openRootfsStream` 会优先用它而不下载。这是该路径唯一还被读的地方。

缺失时 app 仍能构建；首次启动会下载，下载失败会在加载面板上报错。

---

## 1. proot 二进制

### 为什么自编译

**这里原本写着「Android 上必须真静态链接」，那是错的 —— 实测推翻了它。**

当时的依据只是「我们自己的二进制是静态的」：解析 ELF 头看到 `PT_INTERP present: False`，于是把它
当成了必要条件。它从来不是。真正的条件是**能在 app 私有目录执行**，而动态链接的 ELF 满足它：

```
# ahmed-alnassif/proot v26.08.25-7266fb3，AArch64、DYN、.interp 存在
run-as … ./proot --version
  proot 7266fb3e-dirty
  built-in accelerators: process_vm = yes, seccomp_filter = yes

# 而且能跑真沙盒
run-as … ./proot --link2symlink -r rootfs -0 /bin/bash -c 'id; node -v'
  uid=0(root) ...
  v24.22.3
```

它需要 `/system/bin/linker64`、`libc.so`、`libdl.so` —— 全是 Android 系统自带，而 `bind-mounts.sh`
本来就把 `/system` 绑进沙盒。**体积 274 KB 对 3.7 MB。**

旧结论「筛掉了所有现成 prebuilt」里，对的部分和错的部分：

| 来源 | 形态 | 能不能用 |
|---|---|---|
| termux-packages 的 `proot` 包 | 依赖 `libtalloc.so`、`libandroid-shmem`、termux 私有 `/usr/lib` | ❌ 仍不能用：要搬 termux 的整个前缀 |
| proot-me 官方 release | glibc 动态链接 | ❌ 仍不能用：Android 是 bionic |
| `ahmed-alnassif/proot` | **bionic 动态链接，只依赖系统库** | ✅ **现用**：与 pin 的 commit 同 tag |

所以判据不是「静态」，而是「**依赖面是否只有 Android 系统库**」。这一条不能被 ELF 头单独判出来 ——
要看 `.interp` 指向谁、`DT_NEEDED` 有几个。

`targetSdk` 仍必须保持 **≤28**：Android 10+ 把 app 私有目录挂成 `noexec`，`forkAndExec` 会 EACCES。
这跟动态/静态无关，是独立的一条，且仍然必须满足。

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
  rootfs/                       # 从下载的 rootfs.tar.gz 解出，必须有可执行的 bin/bash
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

rootfs 不再打包，`polyapp.json` 里也没有 `"stream"` 声明了。首次启动时 `ProotRuntime.downloadRootfs`
把它取到 `files/proot/rootfstargz`，随即解压成 `files/proot/rootfs`；下载的进度按百分比报给加载面板
（实测日志 `downloading rootfs: 90% (24/26 MB)`），否则 27 MB 的等待和卡死看不出区别。

注意归档在 **APK 的 assets** 里，不在 filesDir——`HummerAppLoader` 是从它里面往外解压，归档本身只能通过 `AssetManager` 拿到。

---

## 4. bind-mounts.sh

由 `ProotRuntime` 解析（**只解析 `BIND=(...)` 数组**），支持占位符：

```
{{HOME}}    -> files/proot_home
{{RESOLV}}  -> files/proot/resolv.conf
```

`bind-mounts.sh` 本身**入 git**（手写小文件），不同于上面两块大二进制。
