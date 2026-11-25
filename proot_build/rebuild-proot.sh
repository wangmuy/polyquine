#!/bin/bash
# One-shot, idempotent rebuild of the static arm64 proot binary used by the
# DeepSeek Harness launcher in didi-hummer/demo.
#
# Everything the build needs is fetched (or reused) under this directory
# (demo/proot_build/); the script is safe to re-run:
#   - proot: fetched to PROOT_SRC and pinned to PROOT_COMMIT via `git fetch` +
#     `reset --hard`; the local source patches are applied only when the tree
#     is clean (git apply --check guards re-application).
#   - talloc: tarball reused when its SHA-256 matches TALLOC_SHA256, re-downloaded
#     otherwise; the source tree is re-extracted from the verified tarball each run.
#   - Debian minirootfs: likewise reused/verified and refreshed into the demo assets.
#
# Result: nothing is installed into the app; both binaries are downloaded at runtime
#         (proot is a static aarch64 bionic ELF). These are build outputs of the
#         `proot` Hummer app and are gitignored.
#
# Prerequisites: Android NDK LLVM toolchain (NDK_DIR/NDK_API), Cygwin/MSYS bash,
# make, git, curl, sha256sum. Run under bash only.
#
# Usage:  bash rebuild-proot.sh          # full rebuild + install into demo assets
#         SKIP_DOWNLOAD=1 bash rebuild-proot.sh   # reuse fetched sources only

set -euo pipefail

# ── configuration ───────────────────────────────────────────────────────────
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"   # demo/proot_build

NDK_API="${NDK_API:-30.0.14904198}"
NDK_DIR="${NDK_DIR:-/d/android/android-sdk/ndk}"
TARGET="aarch64-linux-android24"

DIDI_DEMO="$(cd "$HERE/.." && pwd)"                    # demo/

# Where the two big binaries are installed.
#
# They belong to the **proot Hummer app**, not to `app/src/main/assets/`: the sandbox
# is self-contained in `hummerapp-src/proot/` (see its polyapp.json, which declares
# `assets/proot` as the asset root), and `ProotRuntime` reads them from the extracted
# app directory (`files/polyapps/proot/assets/proot/`). Writing to
# `app/src/main/assets/proot/` — as this script did until now — would have produced an
# APK asset that nothing reads, and left the app itself without a binary.
DEMO_ASSETS="$DIDI_DEMO/hummerapp-src/proot/assets/proot"

# Pinned upstreams (exact commit / version + digest).
PROOT_URL="https://github.com/termux/proot.git"
PROOT_COMMIT="7266fb3e8516535682f5a9c8f3a7e70f6506eddb"
TALLOC_VER="2.4.3"
TALLOC_SHA256="dc46c40b9f46bb34dd97fe41f548b0e8b247b77a918576733c528e83abd854dd"

# Debian bookworm-slim arm64 rootfs, pulled from Docker Hub's OCI registry.
# The layer digest is pinned to a specific build; update it when the slim image
# is refreshed.  The rootfs tarball is a single tar.gz layer.
DEBIAN_LAYER_DIGEST="sha256:75782e20ea1f4a9d9259bc20a5ecbbea8d5943bf5370bf0f5727900728f1cc9a"
DEBIAN_LAYER_SIZE="28117289"

# Working trees and artifacts under $HERE (all gitignored except the script+patch).
PROOT_SRC="$HERE/proot-src"
TALLOC_TGZ="$HERE/talloc-$TALLOC_VER.tar.gz"
TALLOC_DIR="$HERE/talloc-$TALLOC_VER"
TALLOC_DIR_ABS="$(cd "$HERE" && pwd)"                # windows-safe abs of HERE
BUILD="$HERE"                                        # intermediate objects live here
INCDIR="$BUILD/include"

PATCH_FILE="$HERE/proot.patch"

NDK="$NDK_DIR/$NDK_API/toolchains/llvm/prebuilt/windows-x86_64"
SYSROOT="$NDK/sysroot"
CLANG="$NDK/bin/clang.exe"
AR="$NDK/bin/llvm-ar.exe"
RANLIB="$NDK/bin/llvm-ranlib.exe"
STRIP="$NDK/bin/llvm-strip.exe"
OBJCOPY="$NDK/bin/llvm-objcopy.exe"
OBJDUMP="$NDK/bin/llvm-objdump.exe"

# ── helpers ─────────────────────────────────────────────────────────────────
have() { command -v "$1" >/dev/null 2>&1; }
sha256_file() { sha256sum "$1" | awk '{print $1}'; }

log() { echo ">> $*"; }

fail() { echo "ERROR: $*" >&2; exit 1; }

# curl through a corporate MITM proxy presents a self-signed cert; TLS
# integrity is still enforced by the SHA-256 pin below, so `-k` is acceptable.
CURL_OPTS="${CURL_OPTS:--kfL}"

# ── step 0: sanity ──────────────────────────────────────────────────────────
for b in "$CLANG" make git curl sha256sum; do
  have "$b" || fail "missing tool: $b"
done
[ -f "$PATCH_FILE" ] || fail "patch file missing: $PATCH_FILE"

mkdir -p "$BUILD/include"

# ── step 1: fetch proot source, pinned to PROOT_COMMIT ──────────────────────
log "preparing proot source (commit $PROOT_COMMIT)"
if [ -d "$PROOT_SRC/.git" ]; then
  # Reuse the existing clone; move it to the pinned commit on a clean tree.
  #
  # The fetch is skipped when the pinned commit is already present locally, so a
  # cached tree rebuilds offline. This matters because the fetch is unconditional
  # otherwise, and with `set -e` a blocked network aborts the whole script even
  # though everything it needs is already on disk.
  if git -C "$PROOT_SRC" cat-file -e "$PROOT_COMMIT^{commit}" 2>/dev/null; then
    log "pinned commit already present locally (skipping fetch)"
  else
    git -C "$PROOT_SRC" fetch --depth 1 origin "$PROOT_COMMIT" 2>/dev/null \
      || git -C "$PROOT_SRC" fetch origin "$PROOT_COMMIT"
  fi
  git -C "$PROOT_SRC" checkout -q "$PROOT_COMMIT" 2>/dev/null \
    || git -C "$PROOT_SRC" checkout -q -b pinned "$PROOT_COMMIT"
else
  git clone --no-checkout "$PROOT_URL" "$PROOT_SRC"
  git -C "$PROOT_SRC" checkout -q "$PROOT_COMMIT"
fi

# Apply the local source patches idempotently: if the patch is already applied
# (reverse-check succeeds), reuse the tree as-is; otherwise reset to the pinned
# commit and apply fresh.
if git -C "$PROOT_SRC" apply --reverse --check "$PATCH_FILE" 2>/dev/null; then
  log "proot.patch already applied (reusing tree)"
else
  log "applying proot.patch"
  git -C "$PROOT_SRC" reset --hard -q "$PROOT_COMMIT"
  git -C "$PROOT_SRC" clean -q -fdx
  git -C "$PROOT_SRC" apply "$PATCH_FILE"
fi

# ── step 2: fetch talloc tarball (verify SHA-256) and extract ───────────────
if [ -f "$TALLOC_TGZ" ] && [ "$(sha256_file "$TALLOC_TGZ")" = "$TALLOC_SHA256" ]; then
  log "talloc tarball verified (reusing)"
elif [ "${SKIP_DOWNLOAD:-0}" != "1" ]; then
  log "downloading talloc-$TALLOC_VER"
  curl $CURL_OPTS -o "$TALLOC_TGZ" "https://www.samba.org/ftp/talloc/talloc-$TALLOC_VER.tar.gz"
  [ "$(sha256_file "$TALLOC_TGZ")" = "$TALLOC_SHA256" ] \
    || fail "talloc tarball SHA-256 mismatch"
else
  fail "talloc tarball missing and SKIP_DOWNLOAD=1"
fi

log "extracting talloc-$TALLOC_VER"
rm -rf "$TALLOC_DIR"
tar -xzf "$TALLOC_TGZ" -C "$BUILD"

# ── step 3: generate bionic config.h and build static libtalloc.a ───────────
log "building libtalloc.a"
cat > "$TALLOC_DIR/lib/replace/config.h" <<EOF
/* Generated by rebuild-proot.sh for Android bionic (talloc $TALLOC_VER). */
#ifndef _TALLOC_ANDROID_CONFIG_H
#define _TALLOC_ANDROID_CONFIG_H
#define TALLOC_BUILD_VERSION_MAJOR ${TALLOC_VER%%.*}
#define TALLOC_BUILD_VERSION_MINOR $(echo "$TALLOC_VER" | cut -d. -f2)
#define TALLOC_BUILD_VERSION_RELEASE $(echo "$TALLOC_VER" | cut -d. -f3)
#define HAVE_STDBOOL_H 1
#define HAVE_BOOL 1
#define HAVE_INTPTR_T 1
#define HAVE_UINTPTR_T 1
#define HAVE_PTRDIFF_T 1
#define HAVE_STDINT_H 1
#define HAVE_STDLIB_H 1
#define HAVE_STRING_H 1
#define HAVE_STRINGS_H 1
#define HAVE_SYS_TYPES_H 1
#define HAVE_UNISTD_H 1
#define HAVE_SYS_AUXV_H 1
#define HAVE_GETAUXVAL 1
#define HAVE_CONSTRUCTOR_ATTRIBUTE 1
#define HAVE_VA_COPY 1
#define HAVE_STRLCAT 1
#define HAVE_STRLCPY 1
#define HAVE_MEMMOVE 1
#define HAVE_STRNLEN 1
#define HAVE_VSNPRINTF 1
#define HAVE_C99_VSNPRINTF 1
#define HAVE_USLEEP 1
#define HAVE_DLFCN_H 1
#define HAVE_DECL_EWOULDBLOCK 1
#undef HAVE_VALGRIND_H
#undef HAVE_VALGRIND_MEMCHECK_H
#endif
EOF

( cd "$TALLOC_DIR" && \
  "$CLANG" --target="$TARGET" --sysroot="$SYSROOT" \
    -D__STDC_WANT_LIB_EXT1__=1 -D_FILE_OFFSET_BITS=64 -D_GNU_SOURCE \
    -I. -Ilib/replace -O2 -c talloc.c -o "$BUILD/talloc.o" )
"$AR" rcs "$BUILD/libtalloc.a" "$BUILD/talloc.o"
"$RANLIB" "$BUILD/libtalloc.a"

cp "$TALLOC_DIR/talloc.h" "$INCDIR/talloc.h"
cp "$TALLOC_DIR/lib/replace/replace.h" "$INCDIR/replace.h"
cp "$TALLOC_DIR/lib/replace/config.h" "$INCDIR/config.h"

# ── step 4: build proot ─────────────────────────────────────────────────────
log "building proot"
export CC="$CLANG --target=$TARGET --sysroot=$SYSROOT"
export LD="$CC"
export STRIP OBJCOPY OBJDUMP
export CPPFLAGS="-D_FILE_OFFSET_BITS=64 -D_GNU_SOURCE -I$INCDIR"
export CFLAGS="-Wall -O2 -I$INCDIR"
export LDFLAGS="-ltalloc -L$BUILD -static -Wl,-z,noexecstack"

( cd "$PROOT_SRC/src" && \
  rm -f proot build.h loader/loader loader/loader-m32 loader/*-wrapped.o && \
  make V=0 -f "$PROOT_SRC/src/GNUmakefile" proot )

[ -f "$PROOT_SRC/src/proot" ] || fail "proot build failed"

# ── step 5: report where the built binary goes (nothing is installed into the app any more) ──
#
# Neither binary is packaged. The app downloads both on first launch:
#
#   proot   ProotRuntime.PROOT_URL  — a release of the same commit, byte-identical (measured
#                                     e4f3cf30…), 274 KB dynamic bionic build
#   rootfs  ProotRuntime.ROOTFS_URL — Debian bookworm-slim arm64, 27 MB, following `latest`
#
# This script still matters: it is how the upstream commit is built and how you verify the published
# release really is the same binary. After a build, compare the two:
#
#   sha256sum "$PROOT_SRC/src/proot"
#   curl -sL <PROOT_URL> | funzip | sha256sum          # or unzip -p proot-aarch64.zip proot
#
# If they differ because upstream was re-cut, update PROOT_SHA256 in ProotRuntime.js and say why. If they
# differ for any other reason, the published artefact is not what this script produces — investigate before
# shipping it.
#
# To pin a build locally (offline, or testing a patched proot), copy it into place by hand:
#
#   cp "$PROOT_SRC/src/proot" "$DEMO_ASSETS/proot"
#
# ProotRuntime.extractProot prefers a local file over downloading, as it does for the rootfs.
mkdir -p "$DEMO_ASSETS"
log "built $PROOT_SRC/src/proot; the app downloads proot and the rootfs, so nothing is installed"

# The Debian rootfs is **no longer packaged**. The app downloads it on first launch, so this script stops
# at the proot binary.
#
# Why: it was 26.8 MB of a 48.4 MB APK — 55% of the download — and nothing about it was customised (the old
# step here copied the Docker Hub layer verbatim and renamed it). The app now fetches the same image from
# `debuerreotype/docker-debian-artifacts`, the repository the official Debian Docker images are built from,
# following `latest` and reporting the digest as a warning. See `ProotRuntime.ROOTFS_URL`.
#
# If someone still needs a local tarball — offline builds, or pinning an exact image — drop it at
# `$DEMO_ASSETS/rootfstargz` by hand: `ProotRuntime.openRootfsStream` prefers a local file over downloading.
if [ -f "$DEMO_ASSETS/rootfstargz" ]; then
  log "a local rootfstargz is present; the app will use it instead of downloading"
fi

if [ ! -f "$DEMO_ASSETS/resolv.conf" ]; then
  printf 'nameserver 8.8.8.8\nnameserver 8.8.4.4\n' > "$DEMO_ASSETS/resolv.conf"
fi

log "done"
ls -la "$DEMO_ASSETS"
