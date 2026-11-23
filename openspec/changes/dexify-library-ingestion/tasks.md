# Tasks

## 1. Establish the signing baseline

- [x] 1.1 Reinstall the current build once so the device's signing key matches the project's committed keystore; verify with `apkmodifier info` that the reported signature matches the build output. Measured: the signing key is `D:\Users\11102377\.android\debug.keystore` (SHA-256 `7A:A1:54:BA:…`), NOT the `USERPROFILE` keystore — `gradlew signingReport` is what identifies it, and the device's `26136e93` is PackageManager's own digest rather than a certificate fingerprint, which is why matching on it misled earlier. After reinstall the device, the build output and that keystore all agree on `7aa154ba`.

- [ ] 1.2 Confirm the APK-rebuild route works end to end once the baseline holds: rebuild the manifest with `apkmodifier merge` → `manifest edit` → `sign` using a `keystore rekey`-converted PKCS12 of the project keystore → `install`; verify it installs instead of returning `INSTALL_FAILED_UPDATE_INCOMPATIBLE`.

## 2. The conversion function

- [ ] 2.1 Add `rhinoapp-src/dexify/` with a `polyapp.json` declaring `"render": "rhino"` and no `dependencies`, plus an `index.js` that renders the app's state the way `rhinoapp-src/nativefm/index.js` does; verify the app appears on the launcher and opens.

- [ ] 2.2 Implement `lib/Dexify.js` that converts a list of jar paths into one or more dex files under a target directory, following `DexGeneratedClassLoader.convertToDex`'s call sequence exactly, with `DexOptions.minSdkVersion = max(24, SDK_INT)`; verify against a jar of known contents that the produced file starts with `dex\n038` and that `DexClassLoader` can load a class from it.

- [ ] 2.3 Split across additional dex files when the method-reference limit is reached instead of failing or dropping classes, naming them so a caller can pass the whole set in order; verify with a synthetic input large enough to force a split that every intended class is present in one of the output files and the reply reports the file count.

- [ ] 2.4 Copy each jar's non-class entries into `dex/resources/` using the existing `ExternalDexLoader.RESOURCES_DIR` convention, and report how many were copied; verify with a jar containing a `.properties` and a nested archive that both appear under `resources/` and that a jar with none reports zero without error.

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
