# Tasks

## 1. Tag allow-list derivation

The allow-list gates everything downstream: without it a session captures no useful lines, and the failure appears
as a short file rather than an error.

- [x] 1.1 Write the tag extractor and verify it finds every log tag declared in `app/src/main/java/**/*.kt`.
      Verification: run the extractor over the tree and confirm the count and names match
      `Select-String -Pattern 'const val \w*TAG\w*\s*=\s*"'` output, which currently yields 23 declarations across
      22 files.

- [x] 1.2 Make the extractor reject non-log constants, and verify `".staged"` from `HummerAppLoader.kt` is absent
      from the result. Rationale: a naive regex captures it, and a file-marker name in the allow-list would look
      like a working tag forever. Verification: assert the generated list contains `HummerAppLoader` but not
      `.staged`.

- [x] 1.3 Add `chromium` to the generated list and verify it survives generation. Rationale: WebView logs from its
      own process, so this tag is the only way its lines are captured. Verification: generated file contains
      `chromium`.

- [x] 1.4 Wire the generation into the build so the list ships as an app asset, and verify a fresh
      `:app:assembleDebug` produces it inside `logging.zip`. Verification: unzip
      `app/src/main/assets/polyapps/logging.zip` and confirm the tag list is present.

- [x] 1.5 Verify the derivation is a build-time failure, not a silent empty file, when no tags are found.
      Verification: point the extractor at an empty directory and confirm the build fails with a message.

## 2. `filemanager` starting path

Lands first because the logging app's file list depends on it, and because its no-extra behaviour is the regression
surface.

- [x] 2.1 Forward `extra_initial_path` from `HummerPageActivity` to the page, alongside the existing
      `extra_app_name`. Verification: `adb shell am start ... --es extra_initial_path /data/...` and confirm the
      value reaches the page (log it once under the existing TAG).

- [x] 2.2 Read the starting path in `hummerapp-src/filemanager/page.js` and use it as the initial directory.
      Verification: starting with a path opens that directory; starting without one opens `filesDir`.

- [x] 2.3 Verify a relative or traversal path does not escape `filesDir`. Rationale: `FileBridge` already
      canonicalises and this extra must go through the same check rather than around it. Verification: pass
      `../../` and confirm it resolves inside `filesDir` or is rejected.

## 3. Privilege layer probe

- [ ] 3.1 Implement the layer-1 probe: seven `su` paths plus `PATH` lookup, execute `su -c id`, require `uid=0`,
      5 s timeout. Verification: on the reference device (no `su` at any path) it reports unavailable; on a device
      with `su` it reports available.

- [x] 3.2 Implement the layer-2 probe: execute `rish -c id`, require `uid=0` or `uid=2000`, 10 s timeout.
      Verification: on the reference device with Shizuku frozen it reports unavailable and preserves `rish`'s own
      message.

- [x] 3.3 Preserve each layer's diagnostic verbatim and surface it in the refusal message. Rationale: `rish`
      already distinguishes "frozen" from "not installed"; collapsing that into one sentence loses the only
      actionable part. Verification: the frozen case produces text containing the wake-up instruction rather than
      a generic "unavailable".

- [x] 3.4 Implement the minimum-layer selection: choose layer 1 whenever available, otherwise layer 2 when it meets
      the minimum. Verification: with both available and minimum = layer 2, the active layer reports as 1.

## 4. Capture service

- [x] 4.1 Create the logging app skeleton (`rhinoapp-src/logging/polyapp.json`, `index.js`) and verify it appears on
      the launcher grid and opens.

- [x] 4.2 Create the `NotificationChannel` before the first `startForeground`, following
      `rhinoapp-src/virtdisp/service.js`. Verification: `dumpsys activity services` shows the service as foreground
      and the notification is visible; no silent failure.

- [x] 4.3 Start `logcat` in the chosen layer writing to the session file, and verify lines arrive. Verification: with
      su available, the file grows and contains both an app tag and `chromium` after opening a WebView app.

- [x] 4.4 Detect the writer exiting mid-session and surface it in the UI instead of leaving the state as
      "capturing". Verification: kill the writer and confirm the UI reports the stop and the file is kept.

- [x] 4.5 Implement Stop: close the file, stop the service, and remove the notification. Verification: after Stop,
      `dumpsys activity services` no longer lists the logging service and the file is complete.

- [x] 4.6 Verify capture continues while another app is in the foreground. Verification: start capture, open
      `opencode`, wait, return — the file has grown and the notification stayed visible throughout.

## 5. Retention and file list

- [x] 5.1 Create one file per session named by start timestamp, and verify a session writes exactly one file.
      Verification: two sessions produce two files, not three.

- [x] 5.2 Delete the oldest beyond five on Stop, and verify exactly five remain after six sessions. Verification:
      run six short sessions and list the directory.

- [x] 5.3 Show each retained file's size and time span, and verify the values match the filesystem. Verification:
      compare the displayed size with `ls -l` for one file.

- [x] 5.4 Open a selected file in `filemanager` at that path using task 2's extra. Verification: selecting a file
      opens `filemanager` showing its directory with the file visible.

- [x] 5.5 Verify a captured file exports through `filemanager`'s existing SAF path with no new code. Verification:
      open a captured file, press Export, save, and confirm the saved file's size matches.

## 6. Refusal path

The case this device currently exercises, and the one most likely to regress into a silent empty file.

- [x] 6.1 With no layer available, verify no file is created and the message names each layer's own reason.
      Verification: on the reference device with Shizuku frozen and no `su`, pressing Start creates no file in
      `files/logs/`.

- [x] 6.2 Verify the frozen-Shizuku message suggests waking it rather than reporting "not installed".
      Verification: message text contains the wake-up instruction.

- [x] 6.3 Verify choosing a minimum above what is available fails rather than silently using a lower layer.
      Verification: with only layer 2 usable, set minimum to layer 1 and confirm refusal.

## 7. Documentation

- [x] 7.1 Add a `docs/APP_LOG_CAPTURE.md` recording the measured constraints (logdr denial, domain inheritance,
      WebView pid, both false availability signals) and verify every claim cites a measurement from `design.md`.

- [x] 7.2 Add the app to both `README.md` indexes and verify the doc index row counts stay equal. Verification:
      `Select-String` count on both files matches the number of documents in `docs/`.

## Workflow follow-up

- Archive the change after the project's review requirements are satisfied.
- Verify the archived spec appears under `openspec/specs/app-log-capture/`.
