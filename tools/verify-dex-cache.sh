# JVM-side verification of the DexGeneratedClassLoader cache
#
# The cache *decision* does not need ART: cache-key derivation, the on-disk
# layout, the atomic write under concurrency, and the prune filter are all plain
# Java/filesystem behaviour. That is where the bug and the fix live, so this runs
# in seconds instead of needing a device.
#
# The instrumented `DexCacheProbeTest` covers the part that does need ART (that
# the dex actually loads), and must run on hardware.
#
# Usage:  bash tools/verify-dex-cache.sh
#
# Requires JDK 17. The dalvik-dx and rhino jars are resolved from the Gradle
# cache (they are already dependencies of :app), so no manual setup is needed;
# override with DX_JAR / RHINO_JAR if the cache layout differs.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GRADLE_HOME="${GRADLE_USER_HOME:-$HOME/.gradle}"

# Find a JDK 17 if the caller did not pin one.
if [ -z "${JDK:-}" ]; then
    for cand in \
        "$GRADLE_HOME/jdks"/*/bin \
        "/c/Program Files/Java"/*/bin \
        "/usr/lib/jvm"/*/bin
    do
        if [ -x "$cand/javac" ] || [ -x "$cand/javac.exe" ]; then JDK="$cand"; break; fi
    done
fi
if [ -z "${JDK:-}" ]; then
    echo "No JDK found; set JDK=/path/to/jdk/bin" >&2
    exit 1
fi

# Locate the two jars in the Gradle module cache.
#
# The dalvik-dx version is pinned to what :app declares, because the cache may
# hold several (11.0.0_r3 and 16.0.1 are both present on this machine) and a bare
# glob silently picks whichever the filesystem lists first — which would verify
# the probes against a dx the app never loads.
DX_VERSION="${DX_VERSION:-16.0.1}"
find_jar() {
    find "$GRADLE_HOME/caches/modules-2" -name "$1" 2>/dev/null | head -n 1
}
CP_DX="${DX_JAR:-$(find_jar "dalvik-dx-${DX_VERSION}.jar")}"
CP_RHINO="${RHINO_JAR:-$(find_jar 'rhino-*.jar')}"
if [ -z "$CP_DX" ] || [ -z "$CP_RHINO" ]; then
    echo "Could not locate dalvik-dx-${DX_VERSION} / rhino in $GRADLE_HOME/caches." >&2
    echo "Run a build once (gradlew :app:assembleDebug), or set DX_JAR and RHINO_JAR." >&2
    exit 1
fi
echo "jdk:   $JDK"
echo "dx:    $CP_DX"
echo "rhino: $CP_RHINO"

cd "$HERE"
mkdir -p outc

echo "== compile =="
"$JDK/javac" -nowarn -cp "$CP_DX;$CP_RHINO" -d outc DexCacheLogicProbe.java
"$JDK/javac" -nowarn -d outc OldVsNewCacheProbe.java
"$JDK/javac" -nowarn -cp "$CP_DX;$CP_RHINO" -d outc AdapterNameProbe.java
"$JDK/javac" -nowarn -cp "$CP_DX;$CP_RHINO" -d outc SameBytesProbe.java
"$JDK/javac" -nowarn -d outc TempNameCollisionProbe.java

echo
echo "== 1. cache logic (12 checks) =="
"$JDK/java" -cp "outc;$CP_DX;$CP_RHINO" DexCacheLogicProbe cachetest-verify

echo
echo "== 2. old vs new layout (the regression) =="
"$JDK/java" -cp outc OldVsNewCacheProbe

echo
echo "== 3. what Rhino names adapters =="
"$JDK/java" -cp "outc;$CP_DX;$CP_RHINO" AdapterNameProbe

echo
echo "== 4. are cross-context adapter bytes identical? =="
"$JDK/java" -cp "outc;$CP_DX;$CP_RHINO" SameBytesProbe

echo
echo "== 5. temp-file naming (two loaders on one thread) =="
"$JDK/java" -cp outc TempNameCollisionProbe

echo
echo "All JVM-verifiable cache properties confirmed."
echo "Still required on hardware: :app:connectedDebugAndroidTest (DexCacheProbeTest)."
