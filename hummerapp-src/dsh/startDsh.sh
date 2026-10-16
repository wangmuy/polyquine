#!/bin/bash
# DeepSeek Harness start script — executed inside the proot + Debian sandbox.
# Set -e so any failure stops the script immediately; set -x prints every
# command to stderr so the Android logcat captures the full execution trace.

set -e
set -x

# ── step 0: ensure apt lock is released (stale lock from a crash) ────────────
rm -f /var/lib/apt/lists/lock /var/cache/apt/archives/lock /var/lib/dpkg/lock*

# Node was fetched and unpacked by the host (`proot` app's NodeBootstrap.js, which
# dsh reaches through its `dependencies` entry) into the persistent HOME, which is
# bind-mounted here as /root. That replaced the old
# `apt-get update && apt-get install -y curl xz-utils` + curl + tar dance: the
# rootfs has no curl/xz, but the host does have a JDK gzip and network access, so
# two packages no longer need installing just to unpack Node once.
#
# No `export PATH` is needed any more: ProotRuntime's base guest PATH already
# starts with /root/node/bin, so `node`, `npm` and any globally installed CLI
# resolve in every session. The explicit check below stays, since a missing runtime
# should fail here with a clear message rather than as a confusing command-not-found.

if [ ! -x /root/node/bin/node ]; then
    echo "node runtime missing at /root/node/bin/node — host bootstrap failed" >&2
    exit 1
fi

# ── step 1: install the dsh CLI (first run only) ─────────────────────────────
if [ ! -f ~/.env_ready ]; then
    node --version
    npm --version
    npm install -g @deepseek-ai/dsh
    touch ~/.env_ready
    sync
fi

# ── step 2: remove any stale plugin-disabling patch ─────────────────────────
rm -f ~/.dsh/cordis.patch.yml

# ── step 3: boot the dsh web profile (blocks while the server runs) ──────────
exec dsh web --no-open