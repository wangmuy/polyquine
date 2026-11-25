# Developer tooling

Kept out of the app build. These exist for two reasons: verifying behaviour the instrumented tests cannot
cover, and working around this specific handset.

Nothing here is run by Gradle or by the app. If you find yourself needing one during a build, something is
wrong with the build.

---

## Cache verification (no device)

### `verify-dex-cache.sh`

The JVM half of the generated-dex cache verification. The cache *decision* (key derivation, on-disk layout,
atomic write under concurrency, prune filter) is plain Java/filesystem behaviour, so it runs in seconds
without a device.

```sh
bash tools/verify-dex-cache.sh
```

Locates `dalvik-dx` and `rhino` in the Gradle cache automatically; run a build once first so they are there.
Override with `JDK` / `DX_JAR` / `RHINO_JAR`.

The ART half — that the dex actually loads — is `DexCacheProbeTest` and needs a device; see `AGENTS.md` for
how to run it on this handset.

### The Java probes it drives

| File | Question it answers |
|---|---|
| `AdapterNameProbe.java` | What does Rhino actually name adapters, per context? |
| `SameBytesProbe.java` | Do two independent contexts produce the **same** adapter bytes for the same script? This is the load-bearing question for content-addressed caching — if the answer were no, the shared cache could never hit. |
| `OldVsNewCacheProbe.java` | The old per-instance directory layout vs the shared one: how many conversions, how many files. Measured 3/3 vs 1/1. |
| `TempNameCollisionProbe.java` | Whether `instanceId` alone is enough for the temp file name, or `threadId` is also required. It is required: two loaders can run on one thread. |
| `DexCacheLogicProbe.java` | Key derivation and prune filtering, isolated from any device. |

---

## Handset workarounds

### `install-apk.ps1`

This handset shows an "unknown source" confirmation (`PackageInterceptActivity`) that `adb install` cannot
dismiss, so plain installs fail with `INSTALL_FAILED_ABORTED` even when unlocked. This drives the dialog.

```powershell
pwsh -File tools/install-apk.ps1 -Apk app/build/outputs/apk/debug/app-debug.apk
```

The androidTest APK does not need it.

### `tap-text.ps1` / `tap-shizuku-button.ps1`

Tap an on-screen element by its visible text, via `uiautomator`. Used to drive scripted-UI verification:
there is no other way to exercise a `ListView` row from outside the app.

`tap-shizuku-button.ps1` exists separately because `uiautomator dump` upper-cases button text and this app's
labels contain `&` and quote characters, so XPath over the XML cannot be assumed to parse.

### `type-in-terminal.ps1` / `type-slowly.ps1`

Type into the running TUI and read back what the terminal shows. The terminal is an xterm.js canvas, so
`uiautomator` cannot see its contents and there is no view text to assert on.

`type-slowly.ps1` sends one character at a time. The earlier single-`input text` version raced the WebView's
keystroke batching — logcat showed the `TUIIN` messages arriving in a different order than sent, which reads
like dropped input.

---

## Sandbox probes (device, root)

### `probe-appprocess.sh`

The decisive test: does `app_process <dex>` run **inside** the proot sandbox? An earlier version concluded
"Aborted / Error changing dalvik-cache ownership", but its `CLASSPATH` setup differed, so that answer was
about the probe rather than about the sandbox.

### `probe-displays.sh`

Compares what the system records about displays against what a service is handed, at the same moment. The
point is to stop inferring the cause of a display mismatch from two measurements taken at different times.

### `probe-interactive.sh`

End-to-end verification of the interactive (TUI) sandbox path — the parts that cannot be asserted from an
instrumented test because they need a real PTY and a real terminal.

### `restart-a11y.sh` / `rebind-a11y.sh`

Rebuild the accessibility window-observer table. `restart-a11y.sh` does it without losing the service
binding; `rebind-a11y.sh` toggles the service off and on with a gap, which is what the UI does when the
service is *listed but not bound*.

`UiAutomation` is device-wide exclusive, so a stale registration makes later reads report
`not connected` — these two are how to recover without rebooting.
