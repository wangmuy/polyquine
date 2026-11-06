#!/system/bin/sh
# Toggle the accessibility service off then on, with a gap.
#
# This is what Mika does when the service is *listed but not bound*:
#
#     if (list.contains(me)) { write(list - me); delay(gapMs); write(list + me) }
#
# The gap matters: writing the same value again does not make the system re-bind, and removing then
# re-adding within one write would be a no-op. The system observes the settings change and rebinds the
# service, which is what gives the app process a live instance.
#
# Usage: rebind-a11y.sh <component> [gap-seconds]

PKG_SVC="$1"
GAP="${2:-2}"

if [ -z "$PKG_SVC" ]; then
    echo "usage: rebind-a11y.sh <pkg/component> [gap-seconds]" >&2
    exit 2
fi

CURRENT=$(settings get secure enabled_accessibility_services)
# `settings get` prints the literal string `null` when the setting is absent. Without normalising it,
# the next write produces `null:pkg/component` — a component name the system cannot resolve, which
# silently leaves the service unbound while the setting still looks populated.
if [ "$CURRENT" = "null" ]; then CURRENT=""; fi
echo "current: [$CURRENT]"

REMAINING=""
if [ -n "$CURRENT" ]; then
    REMAINING=$(echo "$CURRENT" | tr ':' '\n' | grep -v "^$PKG_SVC$" | tr '\n' ':' | sed 's/:$//')
fi

echo "removing -> [$REMAINING]"
if [ -z "$REMAINING" ]; then
    settings delete secure enabled_accessibility_services
else
    settings put secure enabled_accessibility_services "$REMAINING"
fi

echo "gap ${GAP}s..."
sleep "$GAP"

if [ -z "$REMAINING" ]; then
    ADDED="$PKG_SVC"
else
    ADDED="$REMAINING:$PKG_SVC"
fi
echo "re-adding -> [$ADDED]"
settings put secure enabled_accessibility_services "$ADDED"
settings put secure accessibility_enabled 1

echo "done. now: [$(settings get secure enabled_accessibility_services)]"
