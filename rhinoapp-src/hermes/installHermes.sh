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

# apt itself needs a few packages on a bare rootfs. Cheap to check, and the failure mode without them is an
# `install.sh` abort with `git is required` long after the user has waited.
#
# ## Why a failed install here is not fatal
#
# The rootfs ships with these already, so this is a repair path rather than a normal step. It cannot always
# succeed: the rootfs is `drwx--x--x`, so `apt` cannot write its own lock when the sandbox runs as the app
# uid rather than as true root — measured:
#
#     E: Could not open lock file /var/cache/apt/archives/lock - open (13: Permission denied)
#
# Treating that as a hard failure would abort an install that does not need it. What matters is whether the
# commands exist afterwards, so the check below is on the commands, not on apt's exit code.
need_pkgs=""
for p in git curl; do
    command -v "$p" >/dev/null 2>&1 || need_pkgs="$need_pkgs $p"
done
command -v python3 >/dev/null 2>&1 || need_pkgs="$need_pkgs python3"
if [ -n "$need_pkgs" ]; then
    echo "installing host prerequisites:$need_pkgs"
    # Release a stale lock left by an interrupted run, then install non-interactively.
    rm -f /var/lib/apt/lists/lock /var/cache/apt/archives/lock /var/lib/dpkg/lock* 2>/dev/null || true
    DEBIAN_FRONTEND=noninteractive apt-get update -qq || true
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $need_pkgs || true
    # Only now is a missing command a real problem, and it is worth naming precisely.
    for p in git curl python3; do
        if ! command -v "$p" >/dev/null 2>&1; then
            echo "prerequisite missing and could not be installed: $p" >&2
            echo "the rootfs is not writable by this uid; run the install once as root, or fix the rootfs" >&2
            exit 1
        fi
    done
fi

# ── step 2: obtain install.sh, unless it is already here ────────────────────
#
# Downloaded rather than piped, because it is invoked several times with different `--stage` values.
if [ ! -f "$INSTALL_SH" ]; then
    curl -fsSL https://hermes-agent.nousresearch.com/install.sh -o "$INSTALL_SH"
    chmod 755 "$INSTALL_SH"
fi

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
    python3 - "$target" "$CONTROL_MARKER" "$SUBJECT_MARKER" <<'PY'
import pathlib
import sys

target = pathlib.Path(sys.argv[1])
marker = sys.argv[2]
subject_marker = sys.argv[3]

source = target.read_text(encoding="utf-8")

# Two uid comparisons in this file matter, and they fail for the same reason. Under proot's fake root
# `os.getuid()` reports 0 while `SO_PEERCRED` — answered by the kernel, not emulated — reports the real
# Android uid. Measured: `os.getuid()=0`, `SO_PEERCRED=(pid, 10426, 10426)`.
#
#   1. `connect_private` refuses the socket outright (DiscoveryError: unsafe_control_peer)
#   2. `_posix_peer_subject` returns None, so every private verb answers
#      `PermissionError: authenticated private request required`
#
# Fixing only the first gets past discovery and then fails the handshake — that is the measured sequence, so
# both are patched together rather than one at a time.
#
# Not patched, deliberately: the `home.lstat().st_uid != os.getuid()` check in the same function. proot
# emulates `lstat`, so that one already sees the owner as 0 and passes on its own — measured by printing each
# comparison on the device.
patches = [
    (
        "        if uid is not None and uid != os.getuid():  # windows-footgun: ok — POSIX socket peer only",
        "        if False:  # " + marker + "\n"
        "            # proot's fake root makes os.getuid() report 0 while SO_PEERCRED reports the\n"
        "            # real Android uid (measured 10426), so this comparison can never hold.",
    ),
    (
        '            return f"uid:{uid}" if uid == os.getuid() else None  '
        '# windows-footgun: ok — POSIX-only helper',
        '            return f"uid:{uid}"  # ' + subject_marker + "\n"
        "            # Same mismatch as above: this is what makes every private verb answer\n"
        "            # 'authenticated private request required' once the first check is skipped.",
    ),
]

for anchor, replacement in patches:
    count = source.count(anchor)
    if count != 1:
        sys.stderr.write(
            "patch: control anchor found %d time(s), expected exactly 1 — upstream changed this line; "
            "the patch was NOT applied\n" % count)
        raise SystemExit(3)
    source = source.replace(anchor, replacement)

target.write_text(source, encoding="utf-8")
print("patch: control socket applied (both uid comparisons)")
PY
    python3 -m py_compile "$target"    echo "patch: control socket verified"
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

# `products` is the only stage whose exit code must be tolerated, and only for one reason.
#
# It publishes the `hermes` command and builds the Webapp bundle — both necessary — but it also tries to
# install `cua-driver`, a computer-use tool that needs a system chromium. This device has none, so the
# staging step fails verification:
#
#   ⚠ cua-driver was not installed: staged entry failed verification: <tree>/cua-driver --version exited 127
#   ✗ app products or command publication failed
#
# That warning is printed *before* the failure, and the command bundle is produced either way — measured:
# after this the `.hermes/bin/hermes` exists and `hermes --version` reports v0.23.3. So the stage is allowed
# to fail here, and the check below decides whether it mattered.
echo "=== stage: products (cua-driver may fail; the command bundle is what we need) ==="
bash "$INSTALL_SH" --stage products --non-interactive --dir "$HERMES_DIR" || \
    echo "products reported a failure; checking whether the pieces we need exist anyway"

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
