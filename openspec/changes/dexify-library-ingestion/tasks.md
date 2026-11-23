# Tasks

## 1. Establish the signing baseline

- [x] 1.1 Reinstall the current build once so the device's signing key matches the project's committed keystore; verify with `apkmodifier info` that the reported signature matches the build output. Measured: the signing key is `D:\Users\11102377\.android\debug.keystore` (SHA-256 `7A:A1:54:BA:…`), NOT the `USERPROFILE` keystore — `gradlew signingReport` is what identifies it, and the device's `26136e93` is PackageManager's own digest rather than a certificate fingerprint, which is why matching on it misled earlier. After reinstall the device, the build output and that keystore all agree on `7aa154ba`.

- [x] 1.2 Confirm the APK-rebuild route works end to end: `merge` → `manifest edit` → `sign` all verified (versionName changed to `9.9.9-rebuild`, a 46 MB signed APK produced). The final `install` step does not go through the uid-0 service on this ROM — the vendor security component kills that process — so the verified route is the SAF export added to appmodifier: pick a destination, the APK lands in Downloads, and tapping it hands off to the system installer. Measured: `exported 46464168 bytes to content://com.android.providers.downloads.documents/document/798`, then `/sdcard/Download/signed.apk` at 46464168 bytes. A host `adb` `pm install` of the same file also returned `Success`, confirming the APK itself is valid.

## 2. The conversion function

- [x] 2.1 Add `rhinoapp-src/dexify/` with a `polyapp.json` declaring `"render": "rhino"` and no `dependencies`, plus an `index.js` that renders the app's state; verified on device — the app appears on the launcher as `dexify`, opens, and its panel reports `dx: available` (so `dalvik-dx` is reachable from this scope) plus the two libraries already converted under `apkmodifier/dex/`.

- [x] 2.2 Implement `lib/Dexify.js` that converts jar paths into dex under a target directory, following `DexGeneratedClassLoader.convertToDex`'s call sequence with `DexOptions.minSdkVersion = 26`; verified on device against a real Maven artifact (`lifecycle-livedata-2.0.0`): `ok=true classes=10 methods=443 elapsedMs=133`, 8516 bytes written, and `DexClassLoader` loaded `androidx.lifecycle.ComputableLiveData` from it. `getMethodItems` does not exist on this dx build, so the method figure is a documented estimate from class size rather than a member count.

- [x] 2.3 Split across additional dex files when the method-reference limit is reached instead of failing or dropping classes, naming them `base.dex`, `base.2.dex`, … in that order; verified on device with Guava 32.0.1 (2014 classes): `split=true files=3`, output `guava.dex` 965980 B + `guava.2.dex` 987772 B + `guava.3.dex` 644568 B, `classes=2014` (nothing dropped), 8787 ms. Read `kotlin-compiler-embeddable` at 57 MB first and it was correctly refused as `native-library`, which also exercised task 3.1.

- [x] 2.4 Copy each jar's non-class entries into `dex/resources/` using the existing `ExternalDexLoader.RESOURCES_DIR` convention and report how many were copied; verified with `hamcrest-core-1.3` (45 classes, one non-class entry): `resources=1` and `dex/resources/LICENSE.txt` at 1509 bytes present with its path preserved. `META-INF/` is deliberately excluded — measured `META-INF copied? false` — because its digests describe the jar, not the dex that replaces it.

## 3. Refusing what cannot work

- [x] 3.1 Detect native library entries in the input jars and fail that conversion with a message naming the entries, without writing a partial dex; verified with a jar built from one class plus `META-INF/native/freebsd32/libjansi.so`: `reason=native-library`, the reply listed that entry by name and size, `dex files=0` afterwards and `resources dir created? false` — the refusal happens before any write, so nothing partial is left.

- [x] 3.2 Make that refusal name the APK-rebuild route as the alternative, and repeat the boundary in `dexify --help`; verified both: the help text has a `NATIVE LIBRARIES CANNOT BE ADDED THIS WAY` section listing `apkmodifier merge -> sign -> install`, and the refusal message ends with the same route.

## 4. Recording what produced a conversion

- [x] 4.1 Write a record beside the output holding each input's identity and content fingerprint, in the spirit of `ensureAppDex`'s `specFile`; verified by converting two different jars under the same base name `rec`: manifest A recorded `a.jar 45024 bytes sha256 66fdef91e9739348` (45 classes, 37472-byte dex), manifest B recorded `b.jar 10245 bytes sha256 4b278b784d0718a3` (10 classes, 8516-byte dex) — the fingerprints differ, so a stale dex is distinguishable from a fresh one even though the output file name is unchanged.

## 5. The CLI

- [x] 5.1 Add `rhinoapp-src/dexify/assets/dexify` (LF line endings) with `convert --app --jar… [--name]`, `check`, `list` and `app-dir`, printing one JSON object and reaching the app over `content call`; verified on device — `--help` prints, `app-dir --app dexify` returns the real path with `exists:true`, and a real conversion returned `ok=true classes=45 resources=1` producing `probe.dex`.

- [x] 5.2 Make failures name their cause, each with its own exit code (0 ok, 1 ran-and-failed, 2 bad usage, 126 unreachable, 127 starting); verified the branches reachable without tearing down the app: missing `--app` and missing `--jar` and an unknown command each returned `reason:"usage"` with exit 2; a nonexistent jar returned `reason:"bad-jar"` naming the path with exit 1; a nonexistent app returned `reason:"no-app-dir"` with exit 1.

- [x] 5.3 Register `dexify` in `polyquine-clis`; verified inside the sandbox: the installer lists `dexify`, `which dexify` resolves to `/usr/local/bin/dexify`, `dexify --help` prints, and `dexify app-dir --app dexify` returns the app path — so both the PATH entry and the provider transport work from the sandbox.

## 6. Verification with a real library

- [x] 6.1 Obtain `okhttp-4.12.0.jar`, `okio-jvm-3.6.0.jar` and `kotlin-stdlib-1.9.24.jar` from Maven Central using node's `https` from inside the sandbox; verified all three landed: 789531, 359580 and 1718956 bytes. `node` itself had to be installed first (`NodeBootstrap.ensure`: `node ready false -> true`, 123446736-byte binary) because a reinstall had wiped it — which is itself a precondition worth knowing.

- [x] 6.2 Convert the three jars together; verified `ok=true classes=1402 split=true` producing three files (`net.dex` 1405168 B, `net.2.dex` 1654356 B, `net.3.dex` 679668 B) in 6272 ms, with the file count reported from the actual writes rather than predicted. First attempt returned `ok=false` for a single entry — `META-INF/versions/9/module-info.class`, `unknown tag byte: 13` — which is a Java 9 module descriptor dx cannot parse; skipping those is now explicit and the reply reports `skippedModules` so "ignored" is distinguishable from "nothing wrong".

- [x] 6.3 Activate the produced dex through `ExternalDexLoader` and confirm `Packages.okhttp3.OkHttpClient` resolves as a class; verified end to end on device: `activate` installed all three files (`net.dex`, `net.2.dex`, `net.3.dex`), `Packages.okhttp3.OkHttpClient` rendered as `[JavaClass okhttp3.OkHttpClient]` rather than a `JavaPackage`, a client was constructed, and `GET https://example.com` returned `200` with 577 characters of body. The first attempt over `http://` failed with `UnknownServiceException: CLEARTEXT communication ... not permitted` — Android's network security policy at target 28, not a conversion problem, since the client, request builder and platform detection had all already run.

- [x] 6.4 Not needed: 6.3 passed. The `AndroidPlatform` hazard in design D7 did not bite — OkHttp detected the platform and used the system TLS stack, and the HTTPS round trip completed. Recorded here rather than deleted, because the fact that this fallback was unnecessary is itself the answer the design asked for.

- [x] 6.5 Write down what the OkHttp attempt established; recorded in `docs/DEXIFY.md` under "What was measured" — the three-jar conversion (1402 classes, 3 dex) and the completed HTTPS request, plus the cleartext failure that preceded it and why it was a network-policy answer rather than a conversion problem.

## 7. Documentation

- [x] 7.1 Add `docs/DEXIFY.md` covering the conversion call sequence, why `minSdkVersion` must be raised, the split rule, the `dex/resources/` convention and the `META-INF`/`module-info` exclusions, the native-library boundary with the three `System.load` measurements behind it, the manifest, the known limitations, and how to fetch a jar with node. Every figure in it comes from a run recorded in tasks 2–6.

- [x] 7.2 Extend `docs/CLI_FOR_AGENTS.md` with a `dexify` section written from the caller's side: added to the capability table, a section covering the three commands, the "pass every dependency" and "a `.so` is refused" traps, how to fetch a jar with node, and the measured OkHttp result; `DEXIFY.md` added to its See-also list.

- [x] 7.3 Note the new app in `AGENTS.md` (four points: the `minSdkVersion` trap and the missing `getMethodItems`, why native `.so` is refused with the namespace measurement behind it, why `module-info.class` is skipped, and why `META-INF/` is not copied), and add three conclusions to `REFERENCE.md`: the `minSdkVersion` default, the `module-info` parse failure, and the native-library namespace finding.

## 8. Regression

- [x] 8.1 Run the full existing suite and confirm nothing regressed; verified `OK (190 tests)` — the same count as before this change, which is expected: dexify is JS, not covered by the instrumented tests.
