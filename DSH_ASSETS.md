# DeepSeek Harness on-device sandbox — asset preparation

This document explains how to produce the two large binary assets the app
bundles under `app/src/main/assets/proot/` so it can boot DeepSeek Harness inside
a proot + Debian Linux sandbox on-device (no Termux, no external app).

The Java side (`PRootLoader` + `PRootRuntime` + `ProotBridge`) expects exactly these files:

```
app/src/main/assets/proot/
  proot          # proot static arm64 binary (executable after extraction)
  rootfstargz    # Debian 3.21 minirootfs, gzip-compressed tar
  resolv.conf    # optional: bind-mounted to /etc/resolv.conf for DNS
```

If either binary is missing, the app still builds and runs; `Native.startDsh()`
reports "DSH sandbox is not staged" instead of launching.

## Why these choices

- **proot (termux fork, static arm64)** — the reference implementation's
  old static proot (v5.3.0) cannot run Debian ≥3.14 (missing `faccessat2`/
  `clone3` syscalls). The termux fork backports both and is what
  `proot-distro` uses to run `debian:bookworm` / `ubuntu:24.04` /
  `debian:bookworm-slim`. Use a **static arm64** build of the termux fork.
- **Debian bookworm-slim** — a lightweight glibc distro whose `apt` (via nodesource) ships **Node 22**
  (`nodejs` = 22.x, includes the built-in `node:sqlite`). glibc rootfs,
  ~10 MB, extracted at first run and reused afterward.

## Step 1 — proot (static arm64, with faccessat2 + clone3)

This is the one asset that cannot be downloaded ready-made. Two facts, both
verified against the forks' `src/syscall/sysnums-arm64.h`:

- **proot-me v5.4.0's arm64 table stops at `statx`** — the "faccessat2" in its
  release notes only landed in the x86_64 table. So even the latest proot-me
  release lacks `faccessat2`/`clone3` on arm64.
- **termux/proot master is the only arm64 proot with `faccessat2` + `clone3` +
  `openat2`**, but it publishes no release binaries and no static build.

The static arm64 proot is **cross-compiled from termux/proot master using the
Android NDK clang**, which targets `aarch64-linux-android` (bionic) — the right
host ABI because proot runs on the Android device, supervising the Debian (musl)
guest. A one-shot script in the host repo does the whole job:

```sh
# From Cypwin/MSYS bash, with an Android NDK installed:
bash proot_build/rebuild-proot.sh
```

The script:
1. fetches talloc 2.4.3 (downloading the pinned tarball, verified by SHA-256, or
   reusing the one cached under `proot_build/`) and clones termux/proot pinned to
   a specific commit, applying `proot_build/proot.patch` idempotently;
2. generates a bionic `config.h` and builds a static `libtalloc.a`;
3. runs termux/proot's `GNUmakefile` with `CC` = `ndk clang --target=aarch64-linux-android24`,
   lld link, `--image-base` for the embedded loader, and two minimal source
   patches (`ashmem_memfd.c` gets `#include <string.h>`; the loader links with
   `--image-base` instead of GNU ld's `-Ttext`);
4. copies `proot` (≈3.8 MB, fully static, no `NEEDED` entries) into
   `app/src/main/assets/proot/proot`.

Prerequisites: JDK-free — only the NDK LLVM toolchain (`NDK_API`/`NDK_DIR` env
vars default to `30.0.14904198` under `D:\android\android-sdk\ndk`), bash, make,
git, and curl are required. The 32-bit ARM sub-loader is also emitted (`HAS_LOADER_32BIT`)
but is unused by the pure 64-bit Debian rootfs.

## Step 2 — Debian 3.21 minirootfs (arm64)

> `rebuild-proot.sh` already downloads this (pinned to 3.21.7, SHA-256 verified)
> and copies it to `app/src/main/assets/proot/rootfstargz`. The manual steps
> below are the equivalent fallback.

Download the official Debian minirootfs for aarch64:

```sh
curl -LO https://Docker Hub (debian:bookworm-slim aarch64)debian-rootfs-3.21.x-aarch64.tar.gz
```

Rename it to `rootfstargz` and copy it to `app/src/main/assets/proot/rootfstargz`.
Do **not** extract it — `TarExtractor` decompresses it to `files/dsh/rootfs/`
on first run (preserving symlinks, which busybox needs).

Verify it is a gzip tar:

```sh
file debian-rootfs-3.21.x-aarch64.tar.gz   # "gzip compressed data"
tar tzf debian-rootfs-3.21.x-aarch64.tar.gz | head   # lists bin/ etc/
```

## Step 3 — resolv.conf (optional, for DNS)

> `rebuild-proot.sh` writes a default `resolv.conf` (Google public DNS) into
> `app/src/main/assets/proot/resolv.conf` when absent.

`apt add nodejs` and `npx @deepseek-ai/dsh` both need DNS. Bind a resolv.conf
into the sandbox so `/etc/resolv.conf` resolves:

```sh
# A minimal, widely-available resolver (Google's public DNS):
printf 'nameserver 8.8.8.8\nnameserver 8.8.4.4\n' > resolv.conf
```

Copy it to `app/src/main/assets/proot/resolv.conf`. `PRootRuntime` bind-mounts it
to `/etc/resolv.conf` when present.

## What happens at runtime

1. First tap of **Start DSH**: `PRootLoader` extracts `proot` and the rootfs to
   `files/proot/` (idempotent; reused on later launches), with the persistent
   HOME at `files/proot_home/`.
2. The scripted component `assets/dsh/DshWebViewActivity.js` starts a long-lived
   proot shell (via `PRootRuntime`/`ProotBridge`), then runs:
   - `apt add --no-cache nodejs npm` (installs Node 22.23.2 on first run)
   - `npx @deepseek-ai/dsh web --no-open` (fetches dsh and boots it)
3. When dsh prints its `http://127.0.0.1:3080` line, the app shows a toast and
   opens that URL in the native `WebViewActivity`.

## Notes / known limits

- **Landlock sandbox is inert inside proot**: dsh's `landlock-run` launcher
  probes the kernel, finds Landlock unavailable, and degrades (fail-closed
  into "unusable") without blocking startup. File sandboxing is not enforced
  on-device.
- **loopback reachability**: dsh binds `127.0.0.1:3080`. Inside proot the
  loopback is shared with the host on most devices, so the WebView can reach
  it directly. If a device isolates the sandbox's loopback, use `adb forward`
  or switch the sandbox bind to `0.0.0.0` once dsh supports `--host`.
- **`node-addon-require-builtin` on musl**: that addon ships only a glibc
  prebuild; on Debian it degrades (optional dependency, install does not
  fail). dsh's loader still resolves built-ins through Node itself.
- **APK size**: only `proot` (~1.5 MB) and the rootfs (~10 MB) are bundled;
  Node and dsh are fetched over the network on first run.
