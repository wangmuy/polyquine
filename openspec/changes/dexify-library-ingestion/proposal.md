# Proposal

## Why

An agent working inside the sandbox can change this app's own JS, but it cannot **add a new Java library**.
Every Java dependency must currently be converted to dex on a desktop by `ensureAppDex` in
`app/build.gradle` and baked into the APK, so "add OkHttp" or "add a JSON parser" means going back to a
development machine — exactly the dependency this project exists to remove.

The pieces are already present and were verified on device: `dalvik-dx` ships in the APK, and
`CfTranslator` + `DexFile` turn Java bytecode into a loadable dex (measured: a real Maven jar of 10245
bytes converted to 5336 bytes of dex, `DexClassLoader` then loaded a class from it). What is missing is a
CLI that exposes this, so an agent can do it from the sandbox.

## What Changes

- Add a **`dexify` CLI**, independent of Shizuku, that converts one or more `.jar` files into dex under an
  app's `dex/` directory, ready for `ExternalDexLoader` to activate.
- Emit **a single dex by default**, splitting into `name.dex`, `name.2.dex`, … only when the 65536
  method-reference limit requires it. `ExternalDexLoader.activate` already accepts a list, so no Kotlin
  change is needed for the split case.
- Copy non-class jar entries into `dex/resources/`, matching the convention already used by
  `ensureAppDex`. Without this, a library that reads its own bundled resources fails at runtime with
  `No resource found for version: 0`.
- **Detect and report `.so` files in a jar rather than dropping them.** This is the one thing `dexify`
  must refuse to do silently: a native library cannot be added this way, and a silent drop turns into a
  runtime `UnsatisfiedLinkError` with no traceable cause.
- Record what was converted (jar coordinates and content hash) beside the output, so a re-conversion does
  not silently load a stale dex.
- Verify end to end with **OkHttp + okio + kotlin-stdlib**, including Kotlin metadata at runtime, since
  Kotlin-based libraries are now the common case.

Not in scope, and stated as a boundary rather than an omission: **a native library that depends on a
platform library cannot be added this way** and needs an APK rebuild through `apkmodifier`.

## Capabilities

### New Capabilities

- `library-ingestion`: converting Java bytecode into dex on device and making it reachable from an app's
  Rhino scope — deciding what can be added this way, what cannot, and how the result is verified.

### Modified Capabilities

None. The project has no archived specs yet — every capability so far lives inside an unarchived change —
so there is nothing whose requirements this change alters. The APK-rebuild route for a native library is
described here as a boundary of `library-ingestion` rather than as a separate capability, because the
`apkmodifier` app already implements that route; only its *use* is new information.

## Impact

- **New**: `rhinoapp-src/dexify/` (app that hosts the conversion), `rhinoapp-src/dexify/assets/dexify`
  (the CLI), and an entry in `polyquine-clis` so the sandbox can find it.
- **Modified**: `rhinoapp-src/apkmodifier/` may need a way to place a native library under `lib/<abi>`
  before signing, since that is the only route for a library with platform dependencies.
- **Depends on** `ExternalDexLoader` (unchanged) and `dalvik-dx` (already a dependency).
- **No new privileges**: the conversion is pure file work, so `dexify` does not touch Shizuku. Rebuilding
  an APK for a native library still does.
- The device's installed signing key does not match any key on the build machine (`26136e93` vs
  `43a7cc53`), so the rebuild route needs one reinstall to establish a matching baseline.
