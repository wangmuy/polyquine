# Bind-mount configuration for the proot sandbox.
# Edit the BIND list below to add or remove mount points.
#
# Each entry is either "/path" (bind to same path) or "/src:/target".
# Dynamic path prefixes (expanded by Java at runtime):
#   {{HOME}}   -> <files/proot_home>
#   {{RESOLV}} -> <files/proot/resolv.conf>
#   {{APPS}}   -> <files/polyapps>  (the unpacked apps: Hummer pages and Rhino apps)

BIND=(
    "/dev"
    "/proc"
    "/sys"
    "/system"
    "/apex"
    "{{HOME}}:/root"

    # The unpacked app directories, so an agent inside the sandbox can read and
    # rewrite its own apps (`/root/polyapps/<name>/index.js`) without leaving
    # the shell. Nested inside the {{HOME}} mount above on purpose: proot applies
    # `-b` entries independently, so a deeper target under an already-bound tree
    # works in either order (measured both ways). Skipped when absent on the host.
    "{{APPS}}:/root/polyapps"

    # "{{RESOLV}}:/etc/resolv.conf"
    # "/sdcard:/root/sdcard"
)
