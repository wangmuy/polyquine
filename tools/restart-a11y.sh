#!/system/bin/sh
# Rebuild the accessibility window-observer table without losing the service binding.
#
# ## Why this exists
#
# A virtual display created *after* the service bound is **not** in the system's
# `mDisplayWindowsObservers` map, and `AccessibilityWindowManager.getDisplayListLocked()` only
# returns displays that are already in that map. So `getWindowsOnAllDisplays()` never lists the new
# display — and because the map is only populated when the service starts tracking a display, a
# display that appeared later is never picked up.
#
# Restarting the service makes the system re-enumerate displays, and the new one is included.
# Measured: after `create` + restart, `dumpsys accessibility` showed `Display[0]` **and**
# `Display[93]`.
#
# ## Why not just write the setting twice
#
# Writing the same value again is a no-op: the settings observer does not fire, so the service is
# not recreated. The value has to actually change. But clearing it (`settings put ... ''`) makes the
# system treat the service as *disabled*, and re-adding it then lands in `Binding services:` without
# ever binding (measured: `bound: 0` afterwards).
#
# The reliable sequence is **delete the key, wait, re-add it**: the delete makes the setting absent
# (not empty), the re-add is a genuine change, and the service binds fresh.
#
# Usage: restart-a11y.sh <pkg/component> [wait-seconds]

PKG_SVC="$1"
WAIT="${2:-3}"

if [ -z "$PKG_SVC" ]; then
    echo "usage: restart-a11y.sh <pkg/component> [wait-seconds]" >&2
    exit 2
fi

echo "before: [$(settings get secure enabled_accessibility_services)]"

# Delete the key entirely — an absent setting is different from an empty one, and only the former
# lets the re-add below count as a real change.
settings delete secure enabled_accessibility_services
sleep "$WAIT"

settings put secure enabled_accessibility_services "$PKG_SVC"
settings put secure accessibility_enabled 1

# Give the system time to bind and to re-enumerate displays.
sleep 2

echo "after:  [$(settings get secure enabled_accessibility_services)]"
