# dexify — adding a Java library on the phone

**English.** Turns a jar of Java bytecode into dex on the device, so an agent can add a library to one of
this app's apps without a desktop build. **中文。** 在手机上把 jar 里的 Java 字节码转成 dex，让 agent 不必
回到桌面就能给某个 app 加库。

## Why this exists

Until now every Java dependency had to be converted to dex at build time by `ensureAppDex` in
`app/build.gradle` and baked into the APK. That was the last thing that still needed a development machine.

The conversion itself never did. `dalvik-dx` already ships in this APK — `DexGeneratedClassLoader` uses it
to turn Rhino's generated adapter classes into dex — so the same path converts a jar's classes.

## The conversion, precisely

```kotlin
DexOptions().apply { minSdkVersion = 26 }        // NOT the default; see below
DexFile(dexOptions)
DirectClassFile(bytes, "<name>.class", false)
cf.setAttributeFactory(StdAttributeFactory.THE_ONE)
CfTranslator.translate(DxContext(), cf, bytes, cfOptions, dexOptions, dexFile)
dexFile.add(classDef)
dexFile.toDex(null, false)                       // -> dex bytes
```

Two details that cost time if missed:

- **`minSdkVersion` must be raised.** dx defaults to 13, and with that default it rejects bytecode that
  invokes a default interface method — which Kotlin and modern Java emit routinely. The error names the
  bytecode, not the setting, so it reads like a broken input rather than a wrong option.
- **`getMethodItems()` does not exist on this dx build.** Reflection over dx is closed too (`Packages.X` is
  Rhino's class wrapper, not a `java.lang.Class`), so the method count this tool reports is an estimate
  from class size. It only decides when to split a dex, and never cuts one.

## Using it

From inside the sandbox:

```sh
dexify app-dir --app <name>                       # where that app's files are
dexify convert --app <name> --jar a.jar --jar b.jar [--name <base>]
dexify list    --app <name>
dexify check   --jar a.jar                        # native libraries, without converting
```

Then reopen the app: `ExternalDexLoader` picks up `<app>/dex/*.dex` at load time, and `Packages.com.foo.Bar`
reaches the classes.

Pass **every** jar the library needs, including its dependencies. Conversion does not resolve references,
so a class that uses another jar's type converts fine and only fails when that type is actually touched.

## What was measured

| Input | Classes | Result |
| --- | --- | --- |
| `lifecycle-livedata-2.0.0` | 10 | 8516 B, `DexClassLoader` loaded a class |
| `kotlin-util-klib-1.9.24` | 194 | 216756 B, single dex, 1638 ms |
| `guava-32.0.1-jre` | 2014 | split into 3 dex, nothing dropped, 8787 ms |
| `hamcrest-core-1.3` | 45 | resource `LICENSE.txt` preserved |
| **OkHttp 4.12 + okio 3.6 + kotlin-stdlib 1.9.24** | **1402** | **3 dex, `GET https://example.com` → 200** |

The OkHttp run is the one that matters: a real Kotlin library, downloaded from Maven Central on the phone,
converted on the phone, loaded, and used to complete an HTTPS request.

## Splitting

One dex holds 65536 method references. Beyond that the converter starts a new file —
`lib.dex`, `lib.2.dex`, … — rather than discovering the overflow when `toDex` fails, which would lose the
whole conversion.

`DexClassLoader` gets the files in that order and resolves a duplicated class from the first one that
defines it, so pass them in the order produced.

## Resources

Non-class jar entries are copied to `dex/resources/`, which `ExternalDexLoader` exposes to the classloader.
This is not tidiness: dx emits classes only, and a library that reads its own bundled files fails with
`No resource found for version: 0` — a message that never mentions resources being missing.

`META-INF/` is deliberately **not** copied: its manifests and signatures describe the jar, not the dex that
replaces it.

`module-info.class` and `META-INF/versions/*/module-info.class` are **skipped**, not treated as failures.
They are Java 9 module descriptors, dx cannot parse them (`unknown tag byte: 13`), and nothing can load them
on Android. Skipping them is reported as `skippedModules` so "ignored" stays distinguishable from
"nothing was wrong".

## The native-library boundary

A jar containing `.so` files is **refused**, and the reply names the entries. This is not caution; it was
measured:

```
System.load("/data/.../files/libc++_shared.so")   -> loaded        (no platform dependencies)
System.load("/data/.../files/libyoga.so")         -> dlopen failed: library "libandroid.so" not found
```

`dlopen` reached the second file and read its dependency list, so app storage is loadable — what fails is
resolving a **platform** library, because the namespace created for an absolute-path load does not expose
`libandroid.so`. (`System.loadLibrary("android")` succeeds from the app's default namespace, which is why
the two paths behave differently.)

So a native library with no platform dependency could in principle load at runtime, and one that needs
`libandroid.so`, `libEGL.so`, `libaaudio.so` and friends cannot. Rather than guess which kind a given `.so`
is, `dexify` refuses and points at the rebuild route:

```sh
apkmodifier merge --out m.apk
apkmodifier sign  --apk m.apk --out s.apk --keystore ... --store-pass ... --alias ... --key-pass ...
apkmodifier export --apk s.apk      # then tap it in a file manager
```

That puts the file in `lib/<abi>/`, where the system resolves its dependencies normally.

Silently dropping a `.so` would produce a runtime `UnsatisfiedLinkError` with no trace back to the
conversion, which is why the refusal is loud rather than best-effort.

## What produced a dex

`<base>.manifest.json` beside the output records each input's name, size and SHA-256 prefix, plus the
outputs and a timestamp. The hash matters: a library's file name rarely changes between versions, so a
name-only record could not tell a stale dex from a fresh one.

## Known limitations

- **No POM reading.** The caller supplies the jar list. Version conflicts and transitive resolution are the
  caller's problem — that boundary keeps this a bytecode translator rather than a package manager.
- **No API-level validation.** A jar compiled against a newer SDK can reference a method this device's
  platform has removed; that appears at call time, not at conversion.
- **Native libraries are refused**, as above.
- **`Class.forName` cannot see the loaded classes.** That is a property of the runtime, not of this tool:
  `Class.forName` uses the boot loader. Code that needs reflection must go through `Packages.*`.

## Downloading a jar

The sandbox has no `curl`, no `wget` and no `unzip`. It does have `node` (dsh/opencode/pi all require it),
whose `https` is enough:

```js
const https = require('https'), fs = require('fs');
https.get(url, res => res.pipe(fs.createWriteStream(out)));
```

Measured: `okhttp-4.12.0.jar` 789531 B, `okio-jvm-3.6.0.jar` 359580 B,
`kotlin-stdlib-1.9.24.jar` 1718956 B — all fetched this way.

If `node` is missing (a reinstall wipes it), the proot app's NodeBootstrap installs it; that needs a network
connection and takes a minute.
