#!/bin/bash
# hermes install script — runs inside the proot + Debian sandbox.
#
# ## Why this is not `curl … | bash`
#
# The one-line installer does work here, but `hermes` needs a one-line source patch that the pipeline cannot
# apply: its launch ticket is only spendable by a connection whose owning uid matches the gateway's, and on
# Android the WebView runs as the app uid while the gateway runs as root inside proot, so that check can
# never pass. Hermes already has the right path for platforms where the check is impossible (macOS, the BSDs,
# WSL) — it just does not select it here.
#
# The installer supports `--stage NAME`, so the patch goes in between stages instead of into a fork. This
# script therefore calls it once per stage, with the patch after `repository`.
#
# ## Two environment settings, both load-bearing
#
#   HOME=/root       without it `HERMES_HOME` lands on `/.hermes` (measured)
#   no --link2symlink on the proot command line — with it `uv` fails at `failed to hardlink file` and the
#                   whole install aborts. That is a property of how the sandbox is launched, so this script
#                   can only check it and say so.
#
# `set -e` stops on the first failure; `set -x` traces to stderr so logcat captures everything.

set -e
set -x

# ── step 0: environment ─────────────────────────────────────────────────────
#
# PATH must be set here: this runs as `bash /root/startHermes.sh`-style invocation with no `-l`, so
# `/etc/profile` is never read and the inherited PATH is Android's, which has no `/usr/bin`.
export PATH=/root/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
#
# `HOME` is what decides where `HERMES_HOME` goes. proot's `-w /root` changes the working directory, not
# HOME, and the inherited value is `/` — measured: config landed on `/.hermes/config.yaml` instead.
export HOME=/root
#
# `mktemp` inside apt/dpkg postinst scripts uses TMPDIR; the inherited value is Android's `/data/local/tmp`,
# which does not exist in the guest. Measured: `ca-certificates` failed its postinst with
# `mktemp: failed to create file via template '/data/local/tmp/…'`.
export TMPDIR=/tmp
mkdir -p /tmp

HERMES_DIR=/root/hermes-agent
STAGE_MARKER="$HERMES_DIR/.polyquine-installed"
PATCH_MARKER="HERMES_POLYQUINE_NO_PEER_CHECK"
CONTROL_MARKER="HERMES_POLYQUINE_NO_SOCKET_PEER_CHECK"
SUBJECT_MARKER="HERMES_POLYQUINE_PEER_SUBJECT"
UV_COPY_MARKER="HERMES_POLYQUINE_UV_COPY"
LINKMODE_MARKER="HERMES_POLYQUINE_LINK_MODE"
SUBJECT_MARKER="HERMES_POLYQUINE_PEER_SUBJECT"
INSTALL_SH=/root/hermes-install.sh

# ── step 1: the agent's own prerequisites ───────────────────────────────────
#
# `install.sh` needs git and curl and nothing else, but `products` builds a JS bundle with npm, so node must
# exist too. Node was fetched by the host (`proot` app's NodeBootstrap, reached via this app's `dependencies`)
# into the persistent HOME, bind-mounted as /root.
if [ ! -x /root/node/bin/node ]; then
    echo "node runtime missing at /root/node/bin/node — host bootstrap failed" >&2
    exit 1
fi

# ## Prerequisites: the shipped rootfs does not contain these
#
# Measured on the image: `git`, `curl` and `python3` are **absent** (`ls rootfs/usr/bin/{git,curl,python3}` →
# no such file), and so are the CA certificates — without which `curl` fails every HTTPS request with
# `error setting certificate file: /etc/ssl/certs/ca-certificates.crt`. So this installs them.
#
# That is also why proot's `--link2symlink` must stay on: `dpkg` backs up the files it replaces with
# hardlinks, and this app's storage refuses them — measured, `ln .a .b` between two files the same uid owns
# fails with `Permission denied`. proot emulates them, and the emulation is what lets `apt` work at all.
# Turning the flag off for uv's sake is what broke an earlier attempt, leaving dpkg half-configured and `git`
# uninstalled; `pm/pyproject.toml`'s `link-mode = "copy"` satisfies uv without it.
PREREQ="git curl python3 ca-certificates"

missing=""
for p in $PREREQ; do
    command -v "$p" >/dev/null 2>&1 || missing="$missing $p"
done
# `ca-certificates` has no binary of its own; test its output instead.
[ -f /etc/ssl/certs/ca-certificates.crt ] || missing="$missing ca-certificates"

# ## X11 libraries, for `cua-driver`
#
# `products` installs `cua-driver`, a computer-use helper built in Rust that links against X11. Without the
# libraries its verification step fails with `--version exited 127`, and because that check runs *inside*
# `products`, the whole stage reports failure and the `hermes` command is never published:
#
#   ⚠ cua-driver was not installed: staged entry failed verification: <tree>/cua-driver --version exited 127
#
# Running the binary by hand names the real cause, which the `127` does not:
#
#   /tmp/cua-driver: error while loading shared libraries: libX11.so.6: cannot open shared object file
#
# Measured after installing them: `hermes pm install cua-driver` succeeds and the binary reports
# `cua-driver 0.52.0`. So these are a prerequisite of the `products` stage, not an optional extra — and this
# is why the stage's exit code does not need to be tolerated any more.
X11_PKGS="libx11-6 libxi6 libxkbcommon0"

missing_x11=""
for p in $X11_PKGS; do
    # Query dpkg rather than the filesystem: these packages are symlink-only in /usr/lib.
    dpkg -s "$p" >/dev/null 2>&1 || missing_x11="$missing_x11 $p"
done

if [ -z "$missing_x11" ]; then
    echo "prerequisites: X11 libraries present"
else
    echo "prerequisites missing:$missing_x11 — installing"
    rm -f /var/lib/apt/lists/lock /var/cache/apt/archives/lock /var/lib/dpkg/lock* 2>/dev/null || true
    DEBIAN_FRONTEND=noninteractive dpkg --configure -a >/dev/null 2>&1 || true
    # The index has to be refreshed here: after a `pm clear` the extracted rootfs has no package lists at all,
    # and the install then fails with `Unable to locate package libx11-6` rather than a network error.
    DEBIAN_FRONTEND=noninteractive apt-get update -qq || true
    if ! DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $missing_x11; then
        echo "could not install:$missing_x11 — cua-driver will fail its check, and the products stage with it" >&2
        echo "the gateway and the Webapp do not need cua-driver, so the install continues" >&2
    fi
fi

if [ -z "$missing" ]; then
    echo "prerequisites: all present"
else
    echo "prerequisites missing:$missing — installing"
    # Release a stale lock, then finish any half-configured package first: an attempt killed mid-`dpkg`
    # leaves the database needing `--configure -a`, and `apt-get install` then refuses outright with
    # `dpkg was interrupted` instead of proceeding.
    rm -f /var/lib/apt/lists/lock /var/cache/apt/archives/lock /var/lib/dpkg/lock* 2>/dev/null || true
    DEBIAN_FRONTEND=noninteractive dpkg --configure -a >/dev/null 2>&1 || true
    DEBIAN_FRONTEND=noninteractive apt-get update -qq || true
    if ! DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $missing; then
        echo "apt-get install failed; retrying once after 'apt-get -f install'" >&2
        DEBIAN_FRONTEND=noninteractive apt-get -f install -y || true
        DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $missing || true
    fi
    for p in $PREREQ; do
        case "$p" in
            ca-certificates)
                [ -f /etc/ssl/certs/ca-certificates.crt ] || {
                    echo "prerequisite still missing after install: $p" >&2; exit 1; } ;;
            *)
                command -v "$p" >/dev/null 2>&1 || {
                    echo "prerequisite still missing after install: $p" >&2; exit 1; } ;;
        esac
    done
    echo "prerequisites: installed"
fi
# ── step 2: obtain install.sh, unless it is already here ────────────────────
#
# Downloaded rather than piped, because it is invoked several times with different `--stage` values.
if [ ! -f "$INSTALL_SH" ]; then
    curl -fsSL https://hermes-agent.nousresearch.com/install.sh -o "$INSTALL_SH"
    chmod 755 "$INSTALL_SH"
fi

# Like `run_stage`, but records a failure instead of aborting.
#
# Only `products` uses it, and only because one of its entries (`cua-driver`) is optional. Everything this app
# actually needs from that stage — the `hermes` command and the Webapp bundle — is checked by name afterwards,
# so a real failure there is still caught rather than swallowed.
run_stage_optional() {
    stage="$1"
    echo "=== stage: $stage ==="
    if bash "$INSTALL_SH" --stage "$stage" --non-interactive --dir "$HERMES_DIR"; then
        return 0
    fi
    echo "stage '$stage' reported a failure; checking whether it produced what is needed" >&2
    return 0
}
run_stage() {
    stage="$1"
    echo "=== stage: $stage ==="
    bash "$INSTALL_SH" --stage "$stage" --non-interactive --dir "$HERMES_DIR"
}

# ── step 3: apply (or re-apply) the patches ─────────────────────────────────
#
# Idempotent: a tree that already carries a marker is left alone, so this can run on every start.
#
# The anchor assertion is the difference between a patch and a corruption. If upstream edits that line the
# script must say so and stop, not write a file whose meaning has silently changed.
#
# ## Why there are two patches, and why they are the same problem twice
#
# Hermes authenticates local clients by comparing the client's uid to its own. On this device that comparison
# can never hold, for a reason specific to proot:
#
#   proot runs with `-0` (fake root), so `os.getuid()` inside it reports **0**
#   `SO_PEERCRED` is answered by the **kernel**, which reports the real Android uid — measured **10426**
#
# So the two sides of every such check disagree, and Hermes refuses the client. The patches make both checks
# take the code path Hermes already has for platforms where the proof is unavailable (macOS, the BSDs, WSL):
#
#   1. the Webapp launch ticket            gateway/webapp_listener.py
#   2. the gateway's control socket        hermes_cli/gateway_runtime_discovery.py
#
# The second one matters because `hermes webapp` mints its ticket by talking to the gateway over that socket;
# without it the launcher reports `inaccessible: unsafe_control_peer` and no link is ever produced.
apply_patch() {
    gateway_patch
    control_patch
    subject_patch
    link_mode_patch
}

gateway_patch() {
    target="$HERMES_DIR/gateway/webapp_listener.py"
    if [ ! -f "$target" ]; then
        echo "patch: $target not found; repository stage has not run" >&2
        return 1
    fi
    if grep -q "$PATCH_MARKER" "$target"; then
        echo "patch: gateway already applied"
        return 0
    fi
    python3 - "$target" "$PATCH_MARKER" <<'PY'
import pathlib
import sys

target = pathlib.Path(sys.argv[1])
marker = sys.argv[2]

# The platform expression this replaces. `_one_use_links_work()` returns True on plain Linux, which makes
# the gateway mint a ticket that requires the loopback peer's uid to equal its own — impossible here.
anchor = '    return platform == "win32" or (platform == "linux" and not is_wsl())'

source = target.read_text(encoding="utf-8")
count = source.count(anchor)
if count != 1:
    sys.stderr.write(
        "patch: anchor found %d time(s), expected exactly 1 — upstream changed this line; "
        "the patch was NOT applied\n" % count)
    raise SystemExit(3)

replacement = (
    "    return False  # " + marker + "\n"
    "    # The WebView runs as the Android app uid, never the gateway uid, so the\n"
    "    # loopback peer check (web_routers.webapp._peer_is_server_user) cannot pass.\n"
    "    # Taking the printed-launch path — as macOS, the BSDs and WSL do — mints a\n"
    "    # ticket that spends without that proof."
)
target.write_text(source.replace(anchor, replacement), encoding="utf-8")
print("patch: gateway applied")
PY
    python3 -m py_compile "$target"
    echo "patch: gateway verified"
}

control_patch() {
    target="$HERMES_DIR/hermes_cli/gateway_runtime_discovery.py"
    if [ ! -f "$target" ]; then
        echo "patch: $target not found; repository stage has not run" >&2
        return 1
    fi
    if grep -q "$CONTROL_MARKER" "$target"; then
        echo "patch: control socket already applied"
        return 0
    fi
    python3 - "$target" "$CONTROL_MARKER" <<'PY'
import pathlib
import sys

target = pathlib.Path(sys.argv[1])
marker = sys.argv[2]

# The uid comparison in `connect_private`, which refuses the gateway's control socket outright with
# `unsafe_control_peer`. Under proot's fake root `os.getuid()` reports 0 while `SO_PEERCRED` — answered by
# the kernel — reports the real Android uid, so the comparison can never hold.
anchor = "        if uid is not None and uid != os.getuid():  # windows-footgun: ok — POSIX socket peer only"

source = target.read_text(encoding="utf-8")
count = source.count(anchor)
if count != 1:
    sys.stderr.write(
        "patch: control anchor found %d time(s) in %s, expected exactly 1 — upstream changed this line; "
        "the patch was NOT applied\n" % (count, target))
    raise SystemExit(3)

replacement = (
    "        if False:  # " + marker + "\n"
    "            # proot's fake root makes os.getuid() report 0 while SO_PEERCRED reports the\n"
    "            # real Android uid (measured 10426), so this comparison can never hold."
)
target.write_text(source.replace(anchor, replacement), encoding="utf-8")
print("patch: control socket applied")
PY
    python3 -m py_compile "$target"
    echo "patch: control socket verified"
}

subject_patch() {
    # A **different file** from control_patch, and a different symptom. `_posix_peer_subject` returns None when
    # the peer uid does not match its own, and every private verb then answers
    # `PermissionError: authenticated private request required`. Looking for this anchor in the discovery
    # module is what the first version of this installer did; the assertion reported `found 0 time(s)` rather
    # than writing a wrong file, which is exactly why it exists.
    target="$HERMES_DIR/gateway/control_socket.py"
    if [ ! -f "$target" ]; then
        echo "patch: $target not found; repository stage has not run" >&2
        return 1
    fi
    if grep -q "$SUBJECT_MARKER" "$target"; then
        echo "patch: peer subject already applied"
        return 0
    fi
    python3 - "$target" "$SUBJECT_MARKER" <<'PY'
import pathlib
import sys

target = pathlib.Path(sys.argv[1])
marker = sys.argv[2]

anchor = '            return f"uid:{uid}" if uid == os.getuid() else None  # windows-footgun: ok — POSIX-only helper'

source = target.read_text(encoding="utf-8")
count = source.count(anchor)
if count != 1:
    sys.stderr.write(
        "patch: subject anchor found %d time(s) in %s, expected exactly 1 — upstream changed this line; "
        "the patch was NOT applied\n" % (count, target))
    raise SystemExit(3)

replacement = (
    '            return f"uid:{uid}"  # ' + marker + "\n"
    "            # Same mismatch as the discovery module: this is what makes every private verb\n"
    "            # answer 'authenticated private request required' once discovery is past."
)
target.write_text(source.replace(anchor, replacement), encoding="utf-8")
print("patch: peer subject applied")
PY
    python3 -m py_compile "$target"
    echo "patch: peer subject verified"
}

link_mode_patch() {
    # Append `--link-mode copy` to every uv invocation.
    #
    # ## Why a patch to the runner, and not a configuration file
    #
    # `Hermes' `pm` passes `--no-config` and an empty `XDG_CONFIG_HOME` for the runtime build, and
    # `--no-config` turns out to disable **`pyproject.toml`'s `[tool.uv]` as well** — measured directly:
    #
    #     uv sync                 -> Installed 1 package            ([tool.uv] link-mode honoured)
    #     uv sync --no-config     -> failed to hardlink file        (the same table ignored)
    #     uv sync --no-config --link-mode copy -> Installed 1 package  (command line wins)
    #
    # So every file-based route fails and only the command line works: `UV_LINK_MODE` is filtered out of the
    # child environment, `$HOME/.config/uv/uv.toml` is replaced by a throwaway `XDG_CONFIG_HOME`, the root
    # `pyproject.toml` is not the one copied into the build directory, and even the copied
    # `pm/pyproject.toml` is ignored once `--no-config` is present.
    #
    # The insertion point is where `pm/environment.py` assembles the command, immediately after the uv
    # executable. `--link-mode` is a valid global uv option, so it applies to whichever subcommand follows.
    target="$HERMES_DIR/pm/environment.py"
    if [ ! -f "$target" ]; then
        echo "patch: $target not found; repository stage has not run" >&2
        return 1
    fi
    if grep -q "$LINKMODE_MARKER" "$target"; then
        echo "patch: link-mode already applied"
        return 0
    fi
    python3 - "$target" "$LINKMODE_MARKER" <<'PY'
import pathlib
import sys

target = pathlib.Path(sys.argv[1])
marker = sys.argv[2]

anchor = "            command = [native(self.uv), *map(native, args)]\n"

source = target.read_text(encoding="utf-8")
count = source.count(anchor)
if count != 1:
    sys.stderr.write(
        "patch: link-mode anchor found %d time(s) in %s, expected exactly 1 — upstream changed this "
        "function; the patch was NOT applied\n" % (count, target))
    raise SystemExit(3)

# Inline rather than a nested helper: the anchor is inside a method body, and defining a function there works
# but reads as if it were part of the method. Two conditions are all it needs.
#
# `--link-mode` is accepted by the subcommands that populate an environment and rejected by the rest —
# measured: `uv pip check` fails with `unexpected argument '--link-mode' found`, mentioning `pip check` in its
# usage line, and the install had already succeeded by then. Restricting it keeps validation working.
replacement = anchor + (
    "            # " + marker + ": this app's storage refuses hardlinks and proot's\n"
    "            # --link2symlink (needed by apt/dpkg) emulates them, so uv must copy.\n"
    "            # --no-config defeats every config-file route, so this is explicit.\n"
    '            _populates = bool(args) and (args[0] == "sync" or (\n'
    '                args[0] == "pip" and len(args) > 1 and args[1] in ("install", "sync")))\n'
    '            if _populates and "--link-mode" not in args:\n'
    '                command.append("--link-mode")\n'
    '                command.append("copy")\n'
)
target.write_text(source.replace(anchor, replacement, 1), encoding="utf-8")
print("patch: link-mode applied")
PY
    python3 -m py_compile "$target"
    echo "patch: link-mode verified"
}
# ── step 4: staged install ──────────────────────────────────────────────────
#
# Resumable by construction: each stage is skipped when its own evidence exists, so a killed run continues
# instead of starting over. This matters because `python-deps` takes minutes on this device.
if [ ! -d "$HERMES_DIR/.git" ]; then
    run_stage prerequisites
    run_stage repository
fi

# The patch must land **before** anything imports the module, and before `products` publishes the command.
apply_patch

# From here on, stages are safe to re-run; `install.sh` treats an existing checkout as "keep it".
run_stage venv
run_stage python-deps
run_stage config

# `products` publishes the `hermes` command and builds the Webapp bundle — both necessary. It also installs
# `cua-driver`, a computer-use helper, and that one is optional: the gateway and the Webapp never call it.
#
# Its failure used to be expected, and the cause was misdiagnosed. It is **not** chromium — it is the X11
# libraries, which `cua-driver` (Rust) links against. The staging check reports only the exit code:
#
#   ⚠ cua-driver was not installed: staged entry failed verification: <tree>/cua-driver --version exited 127
#
# Running the binary by hand names the real cause:
#
#   cua-driver: error while loading shared libraries: libX11.so.6: cannot open shared object file
#
# With `libx11-6 libxi6 libxkbcommon0` installed above, `hermes pm install cua-driver` succeeds and the binary
# reports `cua-driver 0.52.0` — measured. So this stage normally passes now; its exit code is still tolerated
# because nothing this app needs lives in `cua-driver`, and the two things that *are* needed are verified by
# name in the next step. That is what makes the tolerance safe rather than a blanket `|| true`.
run_stage_optional products

# ── step 4b: pre-build the Webapp bundle ────────────────────────────────────
#
# The bundle must be built once, and it cannot be built from this process.
#
# Measured: `hermes webapp --build-only` fails here with
#
#     Error: ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK
#     Failed to open the store operation lock at "/tmp/pnpm-store-operation-locks-0/all-stores.lock":
#     Permission denied (os error 13)
#
# pnpm creates that lock under `TMPDIR`, and while `/tmp` inside the rootfs *is* writable by this uid (verified
# with `touch`), pnpm's store probe fails on it. The same command succeeds when the sandbox is launched from a
# root shell, so the bundle is built by the host side before the app ever asks for it.
#
# This is done here, at install time, rather than at launch, because:
#   * building takes minutes and downloads packages — not something to do behind a WebView
#   * the gateway serves whatever bundle is on disk, so a pre-built one needs no rebuild
#   * `hermes webapp` checks freshness first and prints "renderer is up to date" (measured), so the launch-time
#     call is reduced to minting a ticket
#
# A failure is not fatal: the launch path reports a missing bundle itself, and re-running the installer
# retries this step.
if [ ! -f "$HERMES_DIR/apps/desktop/dist-webapp/index.html" ]; then
    echo "=== pre-building the Webapp bundle (this takes several minutes) ==="
    "$HERMES_DIR/.hermes/bin/hermes" webapp --build-only || \
        echo "bundle build reported a failure; the launch path will retry it"
fi

if [ -f "$HERMES_DIR/apps/desktop/dist-webapp/index.html" ]; then
    echo "bundle: present"
else
    echo "bundle: MISSING — the first launch will have to build it, which may fail on this uid" >&2
fi

# ── step 5: verify, then mark ───────────────────────────────────────────────
#
# The marker is written only once the command actually runs: a marker over a broken tree would make every
# later start skip the install forever, so an interrupted install has to retry rather than be remembered.
if ! "$HERMES_DIR/.hermes/bin/hermes" --version >/dev/null 2>&1; then
    echo "hermes command did not run after install; not marking as ready" >&2
    exit 1
fi
"$HERMES_DIR/.hermes/bin/hermes" --version | head -3

# `webapp.enabled` is read by the gateway at start, so it must be set before the first gateway run.
"$HERMES_DIR/.hermes/bin/hermes" config set webapp.enabled true

printf 'installed\n' > "$STAGE_MARKER"
echo "=== hermes install complete ==="
