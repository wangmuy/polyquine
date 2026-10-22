#!/system/bin/sh
# Probe (v3): the decisive test -- does `app_process <dex>` run INSIDE the proot sandbox?
#
# v2 concluded "Aborted / Error changing dalvik-cache ownership", but its CLASSPATH
# pointed at `/probe/hello.dex`, and the dex was staged at `<proot>/probe/hello.dex`
# which is a *sibling of the rootfs*, not inside it. So the guest could not see that
# path at all and the result did not speak to the question. Here the dexes are staged
# **inside the guest rootfs** and their presence is asserted before use.
#
# Also tests the real `rish` payload (Shizuku's own dex), because that is the actual
# goal: running `rikka.shizuku.shell.ShizukuShellLoader` from inside the sandbox.

set -u
PKG="${PKG:-io.github.wangmuy.dshhumerlauncher}"
P="/data/data/$PKG/files/proot"
cd "$P" 2>/dev/null || { echo "sandbox not staged at $P"; exit 1; }

BINDS="-b /dev -b /proc -b /sys"
[ -d /system ] && BINDS="$BINDS -b /system"
[ -d /apex ]   && BINDS="$BINDS -b /apex"
[ -d /data ]   && BINDS="$BINDS -b /data"
[ -d "$P/linkerconfig" ] && BINDS="$BINDS -b $P/linkerconfig:/linkerconfig"
PROOT="./proot -r rootfs $BINDS --link2symlink"
export PROOT_TMP_DIR="$P/proot_tmp/probe-appprocess3"
mkdir -p "$PROOT_TMP_DIR" 2>/dev/null

PX='export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/system/bin:/system/xbin'
EXTRA='export ANDROID_ROOT=/system ANDROID_DATA=/data'

echo "=== A. stage the dexes INSIDE the rootfs and prove the guest sees them ==="
mkdir -p rootfs/opt/probe 2>/dev/null
[ -f probe/hello.dex ] && cp -f probe/hello.dex rootfs/opt/probe/hello.dex
[ -f probe/rish_shizuku.dex ] && cp -f probe/rish_shizuku.dex rootfs/opt/probe/rish_shizuku.dex
chmod 400 rootfs/opt/probe/*.dex 2>/dev/null
ls -l rootfs/opt/probe/ 2>&1 | sed 's/^/  host: /'
$PROOT /bin/bash -lc "$PX; ls -l /opt/probe/ 2>&1 | sed 's/^/  guest: /'" 2>&1 \
  | grep -v "proot warning\|proot info"

echo ""
echo "=== B. control: does a plain dex run inside the sandbox? ==="
# The control that matters. Outside proot this exact invocation printed
# "PROBE_RAN uid=10414"; if it aborts here, the sandbox is what broke it.
$PROOT /bin/bash -lc "$PX; $EXTRA
  CLASSPATH=/opt/probe/hello.dex /system/bin/app_process /system/bin Probe ARG1 > /tmp/b.out 2>&1
  echo EXIT=\$?
  cat /tmp/b.out
" 2>&1 | grep -v "proot warning\|proot info"

echo ""
echo "=== C. the real payload: Shizuku's own loader (the rish shape) ==="
if [ -f rootfs/opt/probe/rish_shizuku.dex ]; then
  $PROOT /bin/bash -lc "$PX; $EXTRA
    CLASSPATH=/opt/probe/rish_shizuku.dex /system/bin/app_process /system/bin \
      --nice-name=rish rikka.shizuku.shell.ShizukuShellLoader -c id > /tmp/c.out 2>&1
    echo EXIT=\$?
    head -8 /tmp/c.out
  " 2>&1 | grep -v "proot warning\|proot info"
else
  echo "  (rish dex not staged; run the staging step first)"
fi

echo ""
echo "=== D. read ==="
echo "  B aborts here but worked outside proot  -> the sandbox is the blocker."
echo "  C reaching Shizuku's own error text     -> app_process works; only auth remains."
