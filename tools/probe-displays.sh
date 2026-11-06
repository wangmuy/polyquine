#!/system/bin/sh
# Compare what the system records about displays against what a service is handed.
#
# The point is to stop inferring the cause. Two facts are needed at the same moment, with a virtual
# display alive:
#
#   1. which displays the accessibility window manager has observers for
#      -> `dumpsys accessibility` prints one `Display[N] :` block per observer
#   2. which displays a bound service is handed
#      -> the app's own self-test logs `displays=[...]`
#
# If (1) lists the virtual display and (2) does not, the filter is between them. If (1) does not list
# it either, the observer was never created and the answer is different.
#
# Usage: probe-displays.sh

A11Y_COMPONENT="${1:-io.github.wangmuy.polyquine/io.github.wangmuy.polyquine.ScreenOpsAccessibilityService}"
PKG="${2:-io.github.wangmuy.polyquine}"

echo "=== 1. windows per display (authoritative) ==="
dumpsys window windows 2>/dev/null | grep -oE 'mDisplayId=[0-9]+' | sort | uniq -c

echo ""
echo "=== 2. accessibility observers (one block per tracked display) ==="
dumpsys accessibility 2>/dev/null | sed -n '/Global Info/,/Window attributes/p' |
    grep -oE 'Display\[[0-9]+\]' | sort -u

echo ""
echo "=== 3. accessibility window manager: count of A11yWindow entries per display ==="
dumpsys accessibility 2>/dev/null | awk '
    /^Display\[[0-9]+\]/ { d=$0; sub(/:.*/, "", d); count[d]=0; cur=d }
    /A11yWindow\[/ { if (cur != "") count[cur]++ }
    END { for (d in count) print "  " d " -> " count[d] " A11yWindow entries" }
'

echo ""
echo "=== 4. is a service bound ==="
dumpsys accessibility 2>/dev/null | grep -c 'label=Polyquine'

echo ""
echo "=== 5. what the app's self-test saw (last lines) ==="
logcat -d -s VirtdispSelfTest 2>/dev/null | tail -6

echo ""
echo "=== 6. proxy state (decides whether the display-type filter applies) ==="
dumpsys accessibility 2>/dev/null | grep -iE 'proxy' | head -3
