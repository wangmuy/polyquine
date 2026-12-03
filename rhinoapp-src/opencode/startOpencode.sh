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
# PATH must be set **here**. This script is run as `bash /root/startOpencode.sh` — no
# `-l`, so `/etc/profile` is never read — and the process environment carries the
# *host* PATH (Android's), which has no `/usr/bin` and no `/bin`. Measured on the dsh
# script, which had the same wrong assumption: its first `rm` failed with
# `command not found` and `set -e` turned that into exit 127 before anything ran.
export PATH=/root/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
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
# The marker records the **Node version** it was installed against, and the check
# compares it: a Node upgrade replaces `/root/node` wholesale, taking
# `node/lib/node_modules` — and the `opencode` symlink in it — with it. A bare
# "marker exists" test would then skip the install and fail later with a missing
# binary.
NODE_STAMP="$(node --version 2>/dev/null || echo none)"
if [ ! -f ~/.opencode_ready ] || [ "$(cat ~/.opencode_ready 2>/dev/null)" != "$NODE_STAMP" ]; then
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
    # **`--allow-scripts` is required, and its absence was a real outage.** opencode's `postinstall` is the step
    # that picks and links the platform binary — 185 MB of Bun-compiled ELF. npm 11 blocks lifecycle scripts by
    # default and only warns:
    #
    #   npm warn install-scripts  opencode-ai@1.19.6 (postinstall: node ./postinstall...)
    #   npm warn install-scripts  Run `npm install -g --allow-scripts=opencode-ai`
    #
    # so `npm install` reports success in 7 s while `node/bin/opencode` is never created, the check below fails,
    # and the app shows its loading overlay until the sandbox exits. Measured on npm 11.19.1: without the flag
    # the binary is missing and the run exits 1; with it, "changed 2 packages" and the symlink appears.
    #
    # Note the direction: pi needs `--ignore-scripts`, opencode needs the opposite. See docs/OPENCODE_APP.md.
    npm install -g --allow-scripts=opencode-ai "$OPENCODE_PACKAGE"
    # Write the marker only once the binary is actually there. A marker over a
    # broken tree would mean the next run skips the install forever, so an
    # interrupted install has to retry rather than be remembered as done.
    if [ ! -x /root/node/bin/opencode ]; then
        echo "opencode binary missing after install; not marking as ready" >&2
        exit 1
    fi
    # Still `touch` first so the guard order stays legible ("verify, then mark"),
    # then record the version. Keeping `touch` as the marking step is deliberate:
    # a regression test asserts the binary check comes before it.
    touch ~/.opencode_ready
    printf "%s\n" "$NODE_STAMP" >> ~/.opencode_ready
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
