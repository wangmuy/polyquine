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

- [ ] 3.1 Detect native library entries in the input jars and fail that conversion with a message naming the entries, without writing a partial dex; verify a jar containing an `lib/<abi>/*.so` is refused and that no output file is left behind.

- [ ] 3.2 Make that refusal name the APK-rebuild route as the alternative, and repeat the boundary in `dexify --help`; verify the help text and the refusal message both state it, so a caller meets it whether they read first or hit the wall first.

## 4. Recording what produced a conversion

- [ ] 4.1 Write a record beside the output holding each input's identity and content fingerprint, in the spirit of `ensureAppDex`'s `specFile`; verify that converting a jar, then converting a modified jar of the same name, leaves records that differ and that a caller can tell which inputs the dex on disk came from.

## 5. The CLI

- [ ] 5.1 Add `rhinoapp-src/dexify/assets/dexify` (LF line endings) taking `--app <name> --jar <path>… [--out <dir>]`, printing one JSON object, and reaching the app through the same provider-or-bridge transport the other CLIs use; verify `dexify --help` and a successful conversion both print JSON and that a missing `--jar` fails with a named usage error.

- [ ] 5.2 Make failures name their cause — unreachable app, missing jar, refused native library, dex write failure — each with its own exit code consistent with the other CLIs (0 ok, 1 ran-and-failed, 2 bad usage, 126 unreachable, 127 starting); verify by triggering each branch and checking the exit code.

- [ ] 5.3 Register `dexify` in `polyquine-clis` so it appears on the sandbox PATH alongside the existing CLIs; verify that after running the installer, `which dexify` resolves and `dexify --help` prints from inside the sandbox.

## 6. Verification with a real library

- [ ] 6.1 Obtain `okhttp-4.12.0.jar`, its `okio` dependency and `kotlin-stdlib` from Maven Central using node's `https` from inside the sandbox, since no `curl`/`wget` exists there; verify all three files land with plausible sizes and that a POM fetch returns HTTP 200.

- [ ] 6.2 Convert the three jars together and confirm the method count fits one dex or the split behaves; verify the reply reports the actual number of output files rather than a predicted one.

- [ ] 6.3 Activate the produced dex through `ExternalDexLoader` and confirm `Packages.okhttp3.OkHttpClient` resolves as a class rather than a `JavaPackage`; verify by constructing a client and issuing a request to a known endpoint, expecting a 2xx and reading the response body.

- [ ] 6.4 If 6.3 fails because OkHttp's `AndroidPlatform` probes the platform reflectively (a documented hazard: `Class.forName` uses the boot loader and cannot see app dex), record the exact failure and fall back to converting a pure-Java library — Gson, then jsoup — to prove the conversion path independently of that question; verify the fallback library loads and executes a real operation.

- [ ] 6.5 Write down what the OkHttp attempt established, whichever way it went, in `docs/`, so the next person does not repeat the experiment blind.

## 7. Documentation

- [ ] 7.1 Add `docs/DEXIFY.md` covering the conversion API path, why `minSdkVersion` must be raised, the split rule, the resources convention, and the native-library boundary with the measurements behind it; verify `openspec validate` still passes and the doc's claims match what tasks 2–4 actually verified.

- [ ] 7.2 Extend `docs/CLI_FOR_AGENTS.md` with a `dexify` section written from the caller's side — how to add a library, what to do when it refuses — since that file is what the sandbox stages and what an agent reads first.

- [ ] 7.3 Note the new app in `AGENTS.md` under the apps section, keeping it to the points that are easy to get wrong, and the three measured native-library facts in `REFERENCE.md`'s conclusions table.

## 8. Regression

- [ ] 8.1 Run the full existing suite and confirm nothing regressed; verify `OK (190 tests)` or report the new count if tests were added.
