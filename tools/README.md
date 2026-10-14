# Developer tooling.
#
# Kept out of the app build; these are for verifying behaviour the instrumented
# tests cannot cover, or for working around this specific handset.
#
# ## verify-dex-cache.sh
#
# The JVM half of the generated-dex cache verification. The cache *decision*
# (key derivation, on-disk layout, atomic write under concurrency, prune filter)
# is plain Java/filesystem behaviour, so it runs in seconds without a device.
#
#     bash tools/verify-dex-cache.sh
#
# Locates dalvik-dx and rhino in the Gradle cache automatically; run a build
# once first so they are there. Override with JDK / DX_JAR / RHINO_JAR.
#
# The ART half (that the dex actually loads) is `DexCacheProbeTest` and needs a
# device — see AGENTS.md for how to run it on a vivo handset.
#
# ## install-apk.ps1
#
# This vivo handset shows a "unknown source" confirmation
# (`PackageInterceptActivity`) that `adb install` cannot dismiss, so plain
# installs fail with INSTALL_FAILED_ABORTED even when unlocked. This drives the
# dialog.
#
#     pwsh -File tools/install-apk.ps1 -Apk app/build/outputs/apk/debug/app-debug.apk
#
# The androidTest APK does not need it.
