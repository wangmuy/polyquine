#!/bin/bash
# hermes start script — runs inside the proot + Debian sandbox.
#
# ## What this is not
#
# Unlike `startOpencode.sh`, this does not `exec` a server that prints a URL and blocks. Hermes has two
# separate things:
#
#   `hermes gateway run`   a long-lived process that serves the Web UI on 127.0.0.1:9120 and carries the
#                         conversation with every surface
#   `hermes webapp`        a short command that builds the bundle when stale and **prints a one-use launch
#                         link**; it signs a browser in and exits
#
# So this script starts the gateway, and the launch link is minted separately by the host
# (`HermesHelper.mintTicket`). Merging them would mean re-running a command that rebuilds a bundle on every
# launch.
#
# ## Two environment settings, both load-bearing
#
#   HOME=/root   without it `HERMES_HOME` lands on `/.hermes` — measured, after `HOME` was inherited as `/`
#                from the Android process that launched proot
#   TMPDIR=/tmp  apt/dpkg postinst scripts run `mktemp`, and the inherited TMPDIR is Android's
#                `/data/local/tmp`, which does not exist in the guest
#
# `set -e` stops on the first failure; `set -x` traces to stderr so logcat captures everything.

set -e
set -x

export PATH=/root/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export HOME=/root
export TMPDIR=/tmp
mkdir -p /tmp

HERMES_DIR=/root/hermes-agent
HERMES_BIN="$HERMES_DIR/.hermes/bin/hermes"

# ── step 1: refuse to run on an incomplete install ──────────────────────────
#
# The failure this prevents is a confusing one: without the binary the shell reports
# `hermes: not found`, which says nothing about the install being unfinished.
if [ ! -x "$HERMES_BIN" ]; then
    echo "hermes not installed at $HERMES_BIN — run the installer first" >&2
    exit 1
fi

# ── step 2: verify the patch, without applying it ───────────────────────────
#
# The installer owns patching; this only reports. Re-applying here would mean two writers for one file, and
# the installer's anchor assertion would then never be the thing that catches an upstream change.
if ! grep -q "HERMES_POLYQUINE_NO_PEER_CHECK" "$HERMES_DIR/gateway/webapp_listener.py" 2>/dev/null; then
    echo "WARNING: the launch-ticket patch is absent; the WebView will not be able to sign in" >&2
    echo "WARNING: reinstall to restore it (the installer re-applies it idempotently)" >&2
fi

# ── step 3: webapp.enabled, once ────────────────────────────────────────────
#
# The gateway reads this at start, so it must be set before the gateway runs. Written once and then trusted:
# re-running `config set` on every launch would rewrite config.yaml each time.
if [ ! -f /root/.hermes-webapp-enabled ]; then
    "$HERMES_BIN" config set webapp.enabled true || {
        echo "could not enable the Webapp; continuing so the gateway still serves the CLI" >&2
    }
    printf 'enabled\n' > /root/.hermes-webapp-enabled
fi

# ── step 4: the gateway, in the foreground ──────────────────────────────────
#
# proot has no systemd and `hermes gateway install` writes a user service that cannot run here, so this is
# the process the sandbox owns — the same arrangement as `opencode web`.
#
# `exec` so the gateway replaces this shell: the exit code the host sees is then the gateway's own, not a
# wrapper's, which is what lets the host distinguish "gateway died" from "script failed".
#
# The ready signal is the gateway's own log line, matched by the host on the port it names. It is emitted
# after the listener binds, so seeing it means the port is actually serving.
exec "$HERMES_BIN" gateway run
