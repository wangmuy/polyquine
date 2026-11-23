# Design

## Context

See `proposal.md` — Why. Three measured facts shape everything below.

**The conversion API is already inside the APK.** `dalvik-dx` 16.0.1 is a runtime dependency, used by
`DexGeneratedClassLoader.convertToDex` to turn Rhino's generated adapter classes into dex. That method is
the working reference; its call sequence is:

```kotlin
DexOptions().apply { minSdkVersion = maxOf(24, Build.VERSION.SDK_INT) }
DexFile(dexOptions)
DirectClassFile(bytes, "<name>.class", false) + setAttributeFactory(StdAttributeFactory.THE_ONE)
CfTranslator.translate(DxContext(), cf, bytes, cfOptions, dexOptions, dexFile)
dexFile.add(classDef)
dexFile.toDex(null, false)
```

`minSdkVersion` is not optional dressing: dx defaults to 13, and with the default it rejects bytecode that
invokes a default interface method — which Kotlin and modern Java emit routinely.

**Verified on device this session.** A hand-built 69-byte `.class` became 280 bytes of dex
(`magic 6465780a30333800` = `dex\n038\0`) that `DexClassLoader` then loaded. A real Maven artifact
(`lifecycle-livedata-2.0.0`, 10245 bytes) converted 3 classes with **0 failures** and its
`androidx.lifecycle.ComputableLiveData` loaded — even though the jar references Android types it does not
contain. That is the property the whole capability rests on: conversion does not resolve dependencies.

**The sandbox has no download tools.** Measured: no `curl`, no `wget`, no `unzip`, no perl HTTPS module.
What it does have is `node` — required by dsh/opencode/pi — and node's `https` downloaded
`okhttp-4.12.0.pom` (HTTP 200, 1816 bytes) from Maven Central. So fetching is possible without adding
anything to the rootfs.

**The device's signing key is not on the build machine.** Installed signature `26136e93`; every keystore
available here is `43a7cc53`. This does not affect conversion, but it blocks the APK-rebuild route until
one reinstall establishes a matching baseline.

## Goals / Non-Goals

**Goals:**

- One command that turns a set of jars into loadable dex under an app's `dex/` directory.
- Correct behaviour at the platform's method-count limit: split, never truncate.
- Preserve non-class entries, so a library that reads its own resources still works.
- Make the native-library boundary impossible to miss.

**Non-Goals:**

- Dependency resolution from POM metadata. The caller supplies the jar list; reading a POM is a solved
  problem for an agent and a source of version-conflict logic we do not want to own.
- Adding native libraries. Out of scope by measurement, not by choice — see D4.
- Obtaining the jars. Downloading is the caller's step (node is available); `dexify` converts what it is
  given.

## Decisions

### D1: Conversion runs in the app process, not in the shell

`dexify` the CLI is a thin shell front end; the conversion happens in the app's Rhino scope, because that
is where `com.android.dx.*` is reachable. The CLI passes jar paths, the app converts and writes the dex.

Alternative considered: a standalone conversion tool in the rootfs. Rejected — no JVM there, and shipping
one would duplicate a 2 MB dx already inside the APK.

Consequence: like `apkmodifier`, the CLI needs the provider or bridge to reach the app. Unlike
`apkmodifier`, it needs **no privilege** — the work is file IO plus dx, both ordinary app capabilities. So
it stays independent of Shizuku, which was the stated requirement.

### D2: `DexOptions.minSdkVersion` is set to at least 24

Stated separately because it is the single easiest way to get a conversion that fails on valid input.
dx's default of 13 rejects `invokeinterface` on a default method, and the error names the bytecode rather
than the setting. Use `max(24, SDK_INT)`, matching `DexGeneratedClassLoader`.

### D3: Split at the method limit; never drop classes

One `DexFile` accumulates `ClassDefItem`s. When `dexFile.toDex()` would exceed the platform's 65536
method-reference limit, the conversion starts a second `DexFile` and continues there. Output is
`<name>.dex`, `<name>.2.dex`, …

Alternative considered: `DexMerger` to force everything into one file. Rejected as a *default* because it
cannot help when the limit is genuinely exceeded — it would just fail later with a less clear error. It
remains the right tool if a caller wants to merge already-split output.

No Kotlin change is needed: `ExternalDexLoader.activate(ctx, cx, dexFiles: List<File>, odex)` already takes
a list, and `DexClassLoader` resolves across the whole `DexPathList`.

Ordering is by the sequence the caller passed, and within a jar by entry order. Two files defining the same
class would resolve to the first, which is why D6 records what produced what.

### D4: A native library is reported, never silently dropped

Measured, and this is the finding that fixes the boundary:

| Attempt | Result |
| --- | --- |
| `System.loadLibrary("<name>")` for a library in the APK | `UnsatisfiedLinkError: dlopen failed: library "libqjs.so" not found` — this APK has `extractNativeLibs=false`, so `nativeLibraryDir` is empty and packaged libraries are not on the search path |
| `System.load("/data/.../files/libc++_shared.so")` — no platform dependencies | **loaded** |
| `System.load("/data/.../files/libyoga.so")` — needs `libandroid.so` | `dlopen failed: library "libandroid.so" not found: needed by .../libyoga-runtime.so` |

The third row is the important one. `dlopen` **reached the file and read its dependency list**, so loading
from app storage is not blocked by directory policy — the app targets 28, which predates the restriction.
What fails is resolving a platform library: the namespace created for an absolute-path load does not expose
`libandroid.so`, even though `System.loadLibrary("android")` succeeds from the app's default namespace.

So: a native library with no platform dependency **could** load at runtime; one that needs
`libandroid.so`, `libEGL.so`, `libaaudio.so` and friends cannot. Rather than have `dexify` guess which kind
it is, it reports the entries and states that the APK rebuild is the reliable route. Silent omission would
produce a runtime `UnsatisfiedLinkError` with no link back to the conversion.

### D5: Non-class entries go to `dex/resources/`, matching the existing convention

`ensureAppDex` in `app/build.gradle` already copies them there and appends the directory to the
classloader's path, for a measured reason: ARSCLib reads `frameworks/android/*.apk` from its own jar, and
without them the failure is `No resource found for version: 0` — a message that does not mention resources
being missing. `ExternalDexLoader.RESOURCES_DIR` is the same name, so the convention already exists and
`dexify` reuses it rather than inventing a second one.

### D6: A record of what produced the dex

Beside the output, write the input identities and a content fingerprint. `ensureAppDex` does the same with
a `specFile` holding the coordinate. Without it, converting a newer jar leaves the old dex in place and
nothing detects the mismatch — the app would load a version nobody asked for.

### D7: Verification uses OkHttp with kotlin-stdlib, with a defined fallback

Target: `okhttp-4.12.0`, `okio-jvm`, `kotlin-stdlib` — three jars, which also exercises the multi-jar path
and Kotlin metadata at runtime.

Rated risk: OkHttp's `AndroidPlatform` probes `android.os.Build` reflectively. Reflection through
`Class.forName` uses the **boot** loader here and cannot see app dex (documented in `ExternalDexLoader`),
so a library doing that will behave differently than on a normal app. If OkHttp fails for that reason the
finding is recorded and the verification falls back to a pure-Java library (Gson, then jsoup) to prove the
conversion path independently of the platform-detection question. The fallback proves less, which is why it
is a fallback and not the plan.

### D8: One reinstall establishes the signing baseline

Not a design choice so much as a prerequisite: the APK-rebuild route (D4's fallback for native libraries,
and `apkmodifier`'s `install`) needs a key that matches the installed copy. Nothing on this machine matches
`26136e93`, so one reinstall of the current build moves the device to `43a7cc53`, which the project's
committed `assets/debug.keystore` does match. Cost: app data, so the sandbox and polyapps are re-extracted.

## Risks / Trade-offs

- **A library doing `Class.forName` on its own classes may misbehave** → It would be using the boot loader,
  which cannot see app dex. No mitigation short of patching the library; record it as a known limitation if
  it appears during verification.
- **Method-limit splitting is decided per `DexFile`, not predicted** → The split point depends on dx's own
  accounting, so the number of output files is only known after conversion. Report it in the reply rather
  than promising a count.
- **Conversion does not validate against the runtime API level** → A jar compiled against a newer SDK can
  reference a method removed from this device's platform, and that only appears at call time. Conversion
  cannot check this; the verification step is what catches it, for the libraries actually tested.
- **Native libraries are refused, not handled** → A caller with such a library must use `apkmodifier`, which
  means signing and reinstalling. Accepting this is the stated trade: the alternative is a runtime crash
  with no diagnosis.
- **dx is deprecated in favour of d8** → It is what already ships and is already proven here for a single
  class. d8 would be a build-tools dependency with no on-device presence.

## Migration Plan

1. Reinstall the current build once, to align the device's signing key with the project's keystore (D8).
   Rollback: none needed; the previous state was already unusable for reinstalls.
2. Add the `dexify` app and CLI. No existing behaviour changes, so nothing to migrate.
3. Verify with OkHttp; fall back per D7 if needed.

## Open Questions

- The exact naming for the split files (`name.2.dex` vs `name-2.dex`) is cosmetic and can follow whatever
  `ExternalDexLoader` sorts most predictably. Decide during implementation, not here.
- Whether `dexify` should offer a "merge these already-converted dex files" mode using `DexMerger`. Useful
  but not required by any requirement above; defer until a caller wants it.
