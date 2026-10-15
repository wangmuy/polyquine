#!/system/bin/sh
# End-to-end verification of the interactive (TUI) sandbox path.
#
# Verifies the parts that cannot be asserted from an instrumented test, because
# driving them requires writing to a live session's stdin and every route for
# doing that from a test crosses an unsupported boundary (see the comment on
# `ProotInteractiveTest.interactiveOutputIsRawUnbufferedAndUnmodified`).
#
# This drives the exact proot + `script` invocation `ProotRuntime.startInteractive`
# builds, from a shell, and checks a program's **actual reply** rather than the
# things that merely look like success:
#
#   - Output must be raw: no newline, bare CR, escape sequences intact.
#   - stdin must reach the *program*. The PTY echoes keystrokes at the line
#     discipline, so seeing the sent text proves nothing; the checks look for a
#     marker that does not appear in the input.
#   - The PTY must be resizable mid-session, because it starts at 0x0 and a TUI
#     that queries its size then draws nothing.
#
# Usage:
#   adb push tools/probe-interactive.sh /data/local/tmp/
#   adb shell sh /data/local/tmp/probe-interactive.sh
#
# Environment: PKG overrides the app package (default matches this project).

PKG="${PKG:-io.github.wangmuy.dshhumerlauncher}"
P="/data/data/$PKG/files/proot"
cd "$P" || { echo "sandbox not staged at $P"; exit 1; }

PROOT="./proot -r rootfs -b /dev -b /proc -b /sys --link2symlink"
PX='export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
FAIL=0

check() {
    # check <description> <needle> <haystack>
    #
    # `grep -F` is required: the needles here include escape sequences and CR, and
    # a regex match on `\033[1;1H` fails outright ("brackets not balanced") —
    # reporting a missing escape sequence that is demonstrably present.
    if printf '%s' "$3" | grep -qF -- "$2"; then
        echo "  PASS  $1"
    else
        echo "  FAIL  $1"
        echo "        wanted: $2"
        echo "        got:    $(printf '%s' "$3" | tr -d '\r' | head -c 200)"
        FAIL=$((FAIL + 1))
    fi
}

echo "=============================================================="
echo "1. raw, unbuffered output"
echo "=============================================================="
OUT=$($PROOT /usr/bin/script -qfec "$PX; printf 'NO-NEWLINE'; printf 'aaa\rbbb'; printf '\033[1;1HX'" /dev/null 2>/dev/null)
check "newline-free output arrives"      'NO-NEWLINE' "$OUT"
check "bare CR survives"                 "$(printf 'aaa\rbbb')" "$OUT"
check "escape sequence survives"         "$(printf '\033[1;1HX')" "$OUT"

echo ""
echo "=============================================================="
echo "2. stdin reaches a program (not just the PTY echo)"
echo "=============================================================="
# The reply marker is absent from the input, so spotting it can only mean the
# program ran and read stdin.
REPLY=$(printf 'PAYLOAD\n' | $PROOT /usr/bin/script -qfec "$PX; read -r x; printf 'GOTREPLY=[%s]' \"\$x\"" /dev/null 2>/dev/null)
check "program read stdin"                  'GOTREPLY=[PAYLOAD]' "$REPLY"

# An interactive bash is what the app actually starts.
SHELLOUT=$(printf 'echo RESULT_MARKER_XYZ\nexit\n' | $PROOT /usr/bin/script -qfec "$PX; exec /bin/bash -i" /dev/null 2>/dev/null)
check "interactive bash runs a command"  'RESULT_MARKER_XYZ' "$SHELLOUT"

echo ""
echo "=============================================================="
echo "3. PTY geometry: initial size and mid-session resize"
echo "=============================================================="
SIZE=$($PROOT /usr/bin/script -qfec "$PX
rm -f /root/.ptyctl; mkfifo /root/.ptyctl || exit 9
stty rows 10 cols 20 < /dev/tty
echo initial=\$(stty size < /dev/tty)
( while read -r R C; do stty rows \$R cols \$C < /dev/tty 2>/dev/null; done < /root/.ptyctl ) &
exec 3> /root/.ptyctl
printf '30 90\n' >&3
sleep 1
echo final=\$(stty size < /dev/tty)
exec 3>&-" /dev/null 2>/dev/null | tr -d '\r')
check "initial geometry applied"         'initial=10 20' "$SIZE"
check "mid-session resize applied"       'final=30 90' "$SIZE"

echo ""
if [ "$FAIL" -eq 0 ]; then
    echo "RESULT: all interactive-sandbox checks PASSED"
else
    echo "RESULT: $FAIL check(s) FAILED"
fi
exit "$FAIL"
