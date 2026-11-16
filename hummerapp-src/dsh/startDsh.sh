#!/bin/bash
# DeepSeek Harness start script — executed inside the proot + Debian sandbox.
# Set -e so any failure stops the script immediately; set -x prints every
# command to stderr so the Android logcat captures the full execution trace.

set -e
set -x

# PATH must be set **before the first command**, and that is not redundant.
#
# This script runs as `bash /root/startDsh.sh` — no `-l`, so `/etc/profile` is never
# read — and the process environment carries the *host* PATH (Android's), which has no
# `/usr/bin` and no `/bin`. Measured with `set -x`: `rm: command not found` on line 10,
# and `set -e` turned that into exit 127 before anything ran. The old comment claimed
# ProotRuntime's base guest PATH covered this; it does for **interactive** sessions
# (`buildInnerCommand` exports PATH), not for `start()`.
export PATH=/root/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# ── step 0: ensure apt lock is released (stale lock from a crash) ────────────
rm -f /var/lib/apt/lists/lock /var/cache/apt/archives/lock /var/lib/dpkg/lock*

# Node was fetched and unpacked by the host (`proot` app's NodeBootstrap.js, which
# dsh reaches through its `dependencies` entry) into the persistent HOME, which is
# bind-mounted here as /root. That replaced the old
# `apt-get update && apt-get install -y curl xz-utils` + curl + tar dance: the
# rootfs has no curl/xz, but the host does have a JDK gzip and network access, so
# two packages no longer need installing just to unpack Node once.
if [ ! -x /root/node/bin/node ]; then
    echo "node runtime missing at /root/node/bin/node — host bootstrap failed" >&2
    exit 1
fi

# ── step 1: install the dsh CLI (first run, or after a Node upgrade) ─────────
#
# The marker records the **Node version** the CLI was installed against, and the
# check compares it. That matters because a Node upgrade deletes and re-creates
# `/root/node` wholesale (`NodeBootstrap.ensure` replaces the directory), which
# takes `node/lib/node_modules` — and therefore `dsh` itself — with it. A bare
# "marker exists" test would then skip the install and the next line would fail
# with `exec: dsh: not found` (127), which is a confusing way to say "your runtime
# was upgraded".
NODE_STAMP="$(node --version 2>/dev/null || echo none)"
if [ ! -f ~/.env_ready ] || [ "$(cat ~/.env_ready 2>/dev/null)" != "$NODE_STAMP" ]; then
    node --version
    npm --version
    # **Pin the version.** `npm install -g <pkg>` resolves the `latest` dist-tag, but
    # every published version of this package is a prerelease (`0.2.2-rc.1`), and npm
    # excludes prereleases from the implicit `*` range — so the bare form fails with
    # `ETARGET No matching version found for @deepseek-ai/dsh@*` even though the package
    # exists. Asking for the version explicitly is what actually installs it.
    npm install -g @deepseek-ai/dsh@latest || npm install -g @deepseek-ai/dsh@0.2.2-rc.1
    printf "%s\n" "$NODE_STAMP" > ~/.env_ready
    sync
fi

# ── step 2: remove any stale plugin-disabling patch ─────────────────────────
rm -f ~/.dsh/cordis.patch.yml

# ── step 3: boot the dsh web profile (blocks while the server runs) ──────────
exec dsh web --no-open