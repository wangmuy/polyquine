#!/bin/bash
# opencode start script — executed inside the proot + Debian sandbox.
#
# Modelled on dsh's `startDsh.sh`, with one difference that matters: opencode is
# **not a Node program**. Its npm package (`opencode-ai`) contains no JavaScript to
# run — the tarball is 4 files and the real payload is a Bun-compiled native ELF
# delivered through optionalDependencies (`opencode-linux-arm64`). So Node's role
# here is only to *install* it; the binary then executes directly.
#
# `set -e` stops on the first failure; `set -x` traces every command to stderr so
# the Android logcat captures the full execution.

set -e
set -x

# ── step 0: release a stale apt lock (left by a crash in a previous run) ─────
rm -f /var/lib/apt/lists/lock /var/cache/apt/archives/lock /var/lib/dpkg/lock*

# Node itself was fetched by the host (`proot` app's NodeBootstrap.js, reached via
# this app's `dependencies` entry) into the persistent HOME, bind-mounted as /root.
# No `export PATH` is needed: ProotRuntime's base guest PATH already begins with
# /root/node/bin, which is also where `npm install -g` puts the `opencode` binary.
#
# Fail here with a clear message rather than as a confusing command-not-found.
if [ ! -x /root/node/bin/node ]; then
    echo "node runtime missing at /root/node/bin/node — host bootstrap failed" >&2
    exit 1
fi

# ── step 1: install the opencode CLI (first run only) ───────────────────────
#
# The marker records the package spec, not a timestamp, so bumping OPENCODE_PACKAGE
# below reinstalls instead of silently keeping an older binary.
#
# Scripts are deliberately **enabled** (unlike pi's `--ignore-scripts`): opencode's
# `postinstall` is what selects and wires up the platform binary out of
# optionalDependencies. With scripts disabled the package installs with an empty
# `bin/` and nothing to execute — verified on device.
OPENCODE_PACKAGE="${OPENCODE_PACKAGE:-opencode-ai}"
if [ ! -f ~/.opencode_ready ]; then
    node --version
    npm --version
    cd /root
    # Clear a stale `opencode` symlink, which would otherwise make npm fail with
    # EEXIST (the sandbox runs as fake root, so npm owns what it creates).
    #
    # `|| true` is load-bearing, not defensive noise. An *interrupted* install
    # leaves such a symlink, and this line is what makes that recoverable -- so it
    # must not be able to abort the install itself. Measured: a symlink left by a
    # root-owned probe could not be unlinked by the app, and with `set -e` that
    # single failure killed the run before npm ever ran, hiding the real cause
    # behind "rm: Operation not permitted". Best-effort here, and let npm report
    # what is actually wrong if it still cannot proceed.
    rm -f /root/node/bin/opencode || true
    npm install -g "$OPENCODE_PACKAGE"
    # Write the marker only once the binary is actually there. A marker over a
    # broken tree would mean the next run skips the install forever, so an
    # interrupted install has to retry rather than be remembered as done.
    if [ ! -x /root/node/bin/opencode ]; then
        echo "opencode binary missing after install; not marking as ready" >&2
        exit 1
    fi
    touch ~/.opencode_ready
    sync
fi

# ── step 2: verify the binary before we rely on it ─────────────────────────
if [ ! -x /root/node/bin/opencode ]; then
    echo "opencode binary missing at /root/node/bin/opencode after install" >&2
    exit 1
fi

# ── step 3: serve the web UI (blocks while the server runs) ─────────────────
#
# Fixed port so the ready line is a constant the host can match on, like dsh's
# 3080. `--hostname 127.0.0.1` is already the default; stating it keeps the
# sandbox server loopback-only, which is what the WebView loads.
#
# `exec` so the server replaces this shell: the exit code the host sees is then the
# server's own, not a wrapper's.
exec opencode web --port 4096 --hostname 127.0.0.1
