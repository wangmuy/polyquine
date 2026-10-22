# Tasks

## 1. Dependencies and manifest

- [x] 1.1 Add `dev.rikka.shizuku:api:13.1.5` and `dev.rikka.shizuku:provider:13.1.5` as
      `implementation` in `app/build.gradle`, documented like the ARSCLib/apksig block (why these are
      `implementation` rather than the runtime-dex route). Verify: `gradlew.bat :app:assembleDebug
      --offline` succeeds, and `aidl`/`shared` appear in the resolved graph without being declared.
- [x] 1.2 Declare `rikka.shizuku.ShizukuProvider` in `app/src/main/AndroidManifest.xml` with
      `android:authorities="${applicationId}.shizuku"`, `exported="true"`, `multiprocess="false"`,
      `android:permission="android.permission.INTERACT_ACROSS_USERS_FULL"`. Verify: `dumpsys package
      <pkg>` on device lists the authority `<pkg>.shizuku` after install.
- [x] 1.3 Confirm the merged manifest keeps `API_V23` from the provider aar. Verify: `aapt2 dump
      xmltree` (or `dumpsys package`) shows `moe.shizuku.manager.permission.API_V23` in the app's
      requested permissions — this is what makes Shizuku push the binder.

## 2. Privileged client acquisition

- [x] 2.1 Add `rhinoapp-src/shizuku/assets/rish` — the 882-byte script with the
      `RISH_APPLICATION_ID="PKG"` placeholder resolved and the dex made read-only before exec.
      Verify: `node --check` is not applicable (it is shell); instead confirm the placeholder is gone
      (`grep -c 'RISH_APPLICATION_ID="PKG"'` returns 0) and the script is byte-identical to Shizuku's
      apart from that line plus the `chmod`.
- [x] 2.2 Implement `lib/ShizukuHelper.js`: resolve the Shizuku package, read `assets/rish_shizuku.dex`
      from its APK with `ZipInputStream`, write to private storage, `chmod 400`, and stage the script
      under `files/proot_home/rish/`. Verify: on device the helper reports the extracted size
      (expected 59672 for Shizuku 13.6.0) and `ls -la` shows mode `-r--------`.
- [x] 2.3 Assert the extraction path needs no authorization: run it with the permission not granted
      and confirm it still succeeds. Verify: log shows extraction completed before any permission
      call; this is spec requirement "Extraction does not require Shizuku authorization".

## 3. Authorization state machine

- [x] 3.1 Implement the binder wait using `addBinderReceivedListenerSticky` with a timeout, reporting
      "installed but binder missing" as its own state. Verify: with Shizuku force-stopped, the app
      reports the binder-timeout state and the message names battery optimization; with Shizuku
      running, the state advances.
- [x] 3.2 Implement the permission check/request with the three outcomes (granted / requestable /
      permanently denied), guarding `checkSelfPermission()` so a missing binder is reported as unknown
      rather than denied. Verify: on a device where permission was denied with "don't ask again", the
      app reports permanently-denied and does **not** call request again (log confirms).
- [x] 3.3 Verify a grant persists: after granting once, relaunch and confirm the app reaches the
      granted state with no dialog. Verify: `RequestPermissionActivity` appears 0 times in logcat
      across a second launch.

## 4. The app UI

- [x] 4.1 Build `rhinoapp-src/shizuku/index.js` with native views
      (`Packages.android.widget.*`): a status line, the three-step action, and a self-check button.
      Verify: the app loads (`ScriptedActivity` shows the layout, not a blank screen) — a rhino app
      with Hummer components would throw `ReferenceError: "View" is not defined`.
- [x] 4.2 Wire the button to the ordered flow: check package → extract client → wait for binder →
      check/request permission → self-check. Verify: each stage's message is visible and the ordering
      matches; a missing Shizuku stops at stage 1 without attempting extraction.
- [x] 4.3 Implement the self-check to run the client and report the observed uid, naming the failing
      stage on error. Verify: authorized → reports `uid=0(root)`; unauthorized → reports the
      permission stage, not a generic failure.
- [x] 4.4 Add `hummerapp.json` with `"render": "rhino"` and confirm the app appears on the home page
      and launches without an intermediate screen. Verify: one tap on `Load` lands in the app.

## 5. Verification of the CLI from inside the sandbox

- [x] 5.1 Verify the client is visible in-guest at `/root/rish/rish` with no change to
      `bind-mounts.sh`. Verify: from the sandbox, `ls -la /root/rish/` lists the script and the dex.
- [x] 5.2 Verify privilege end-to-end from **inside** the sandbox (not via host `adb`). Verify:
      running `<client> -c 'id'` in-guest reports Shizuku's uid (`0` or `2000`), not `10414`.
- [x] 5.3 Verify a command the app uid cannot perform succeeds through the client from inside the
      sandbox, and that exit status plus stderr reach the caller. Verify: reading another package's
      private directory succeeds; a deliberately failing command returns non-zero with its own error
      text (proving "command failed" is distinguishable from "no privilege").
- [x] 5.4 Confirm no `LD_LIBRARY_PATH` is set anywhere on the client path. Verify: `grep -rn
      LD_LIBRARY_PATH` finds nothing in the app/helper; and running a second command still succeeds
      (a set value produces exit 139).

## 6. Documentation

- [x] 6.1 Write `docs/SHIZUKU_RISH.md`: the binder push mechanism, why `api`+`provider` are both
      needed, why the provider cannot be merged from the aar, the runtime extraction rationale, and
      the three measured traps with their exact symptoms. Verify: every claim in it is traceable to a
      measurement recorded in this change or `design.md`.
- [x] 6.2 Update `AGENTS.md` with a short `### shizuku 应用` section pointing at the doc, and state
      the `src/main` boundary decision (Shizuku treated as generic infrastructure). Verify:
      `AGENTS.md` stays under the 65536-byte budget (`(Get-Item AGENTS.md).Length`).

## 7. Integration check

- [x] 7.1 Run the full instrumented suite and confirm no regression. Verify: `am instrument` reports
      `OK (N tests)` with N >= the count before this change (71).
- [x] 7.2 Confirm the sandbox still starts and cleans up with the new app present. Verify: after a
      full enter/exit cycle, `APP_PROOT_COUNT=0`.

## Workflow follow-up

- Archive the change once the device verification above is complete.
- Re-verify the archived spec renders with the Purpose section intact.
