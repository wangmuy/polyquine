#!/bin/bash
# DeepSeek Harness start script — executed inside the proot + Debian sandbox.
# Set -e so any failure stops the script immediately; set -x prints every
# command to stderr so the Android logcat (SandboxOut) captures the full
# execution trace.

set -e
set -x

# ── step 0: ensure apt lock is released (stale lock from a crash) ────────────
rm -f /var/lib/apt/lists/lock /var/cache/apt/archives/lock /var/lib/dpkg/lock*

# ── step 1: install Node 22 and the dsh CLI (first run only) ─────────────────
if [ ! -f ~/.env_ready ]; then
    apt-get update
    apt-get install -y curl xz-utils
    curl -fsSL https://nodejs.org/dist/v22.23.2/node-v22.23.2-linux-arm64.tar.xz \
         -o /tmp/node.tar.xz
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
    rm -f /tmp/node.tar.xz
    npm install -g @deepseek-ai/dsh
    touch ~/.env_ready
    sync
fi

# ── step 2: remove any stale plugin-disabling patch ─────────────────────────
rm -f ~/.dsh/cordis.patch.yml

# ── step 3: boot the dsh web profile (blocks while the server runs) ──────────
exec dsh web --no-open