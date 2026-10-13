# Bind-mount configuration for the proot sandbox.
# Edit the BIND list below to add or remove mount points.
#
# Each entry is either "/path" (bind to same path) or "/src:/target".
# Dynamic path prefixes (expanded by Java at runtime):
#   {{HOME}}   -> <files/proot_home>
#   {{RESOLV}} -> <files/proot/resolv.conf>

BIND=(
    "/dev"
    "/proc"
    "/sys"
    "/system"
    "/apex"
    "{{HOME}}:/root"

    # "{{RESOLV}}:/etc/resolv.conf"
    # "/sdcard:/root/sdcard"
)
