# Tasks

## 1. App skeleton and transport

The CLI cannot be tested before the app answers a socket, so this lands first and is verified with the simplest
possible request.

- [x] 1.1 Create `rhinoapp-src/android/` with `polyapp.json` (`render: "rhino"`, `provides: ["AndroidComponents"]`,
      no dependencies) and verify the app appears on the launcher grid and opens.

- [x] 1.2 Register a bridge handler and open the abstract socket following `rhinoapp-src/clipboard/`, then verify a
      request from the sandbox reaches the handler. Verification: `android --help` in the sandbox prints the help
      text, which means the round trip works.

- [x] 1.3 Verify the CLI reports "the android app is not reachable, open it once" when the socket is absent, rather
      than hanging. Verification: kill the app, run `android activity start --package x`, confirm the message and a
      non-zero exit within a couple of seconds.

## 2. Activity

- [x] 2.1 Implement `activity start --package <pkg>` through the package's launch intent, and verify it starts
      `com.android.settings` from a device **with no Shizuku**. This is the operation `am start` cannot do; the
      verification is that it works where the shell route is refused.

- [x] 2.2 Implement `activity start --package <pkg> --activity <cls>` for an explicit component, and verify against
      `com.android.settings/.Settings`.

- [x] 2.3 Distinguish "no launch intent", "component not found" and "component not exported" in the reply, and
      verify each: a package with no launcher (e.g. `com.android.shell`), a component that does not exist, and an
      unexported activity.

- [x] 2.4 Verify the reply carries `"via": "app"` and that no privilege was required — on a device with Shizuku
      stopped.

- [x] 2.5 Implement `activity force-stop --package <pkg>` and verify it reports that the operation needs
      `KILL_BACKGROUND_PROCESSES` rather than appearing to succeed. Measured: `killBackgroundProcesses` throws
      `SecurityException` for another app.

## 3. Broadcast

- [x] 3.1 Implement `broadcast send --action <a> [--package <pkg>] [--receiver <cls>]` and verify an explicit
      broadcast reaches this app's own `ScriptedReceiver`. Verification: the receiver logs the action.

- [x] 3.2 Verify an implicit broadcast (a custom action, no package) is reported as sent.

- [x] 3.3 Verify a protected system action (`android.intent.action.BOOT_COMPLETED`) is reported as **refused and
      protected**, not as sent and not as a generic failure. Measured: `SecurityException: not allowed to send
      broadcast ... from uid=...`.

- [x] 3.4 Verify the three outcomes are distinguishable in the reply shape, so a caller can branch without parsing
      prose.

## 4. Provider

- [x] 4.1 Implement `provider query --uri <u> [--projection <p>] [--where <w>]` through
      `ContentResolver.query`, and verify `content://settings/system` returns rows. Measured: this works where
      `content query` fails with the external-provider signature permission.

- [x] 4.2 Verify `Settings.Global`, `Settings.Secure` and `Settings.System` reads all succeed, using
      `device_name`, `default_input_method` and `screen_brightness` respectively.

- [x] 4.3 Verify a provider that needs a permission this app lacks (`content://com.android.contacts/contacts`,
      needs `READ_CONTACTS`) is reported with **that permission named**, not as a transport failure.

- [x] 4.4 Verify this app's own provider queries successfully — the control that shows the resolver path works at
      all.

## 5. Service

- [x] 5.1 Implement `service list` for the app's own running services and verify it returns this app's
      `ScriptedService`, matching what `getRunningServices` reports.

- [x] 5.2 Verify the reply states the list is limited to this app when only its own entries are visible, rather than
      presenting a count of 1 as the device's total. Measured: `getRunningServices(10)` returns 1 for the app, while
      the privileged path sees all.

- [x] 5.3 Implement `service start --package <pkg> --service <cls>` for this app's own service and verify it starts.
      Cross-app `startService` is not attempted: Android refuses it by design, and that is stated in the help
      instead of being discovered at runtime.

## 6. Privileged path

- [x] 6.1 Implement the UserService path for the operations that need it, reached by binding a UserService (not
      `rish`), following `UserServiceBinder`. Verification: a provider read that failed on path 1 succeeds and the
      reply reports `"via": "user-service"`.

- [x] 6.2 Verify the same operation reports a **different** `via` depending on whether Shizuku is usable, so the two
      kinds of success are distinguishable.

- [x] 6.3 Verify that with Shizuku frozen, a path-2 operation names the frozen state and does not hang.
      Partially verified, and the premise turned out to be wrong on this device. Measured: stopping the Shizuku
      manager UI (`am force-stop moe.shizuku.privileged.api`) does **not** make the binder path fail —
      `shizuku_server` is started by root and keeps running, so `probe` still answered
      `{"ok":true,"state":"connected"}` in 677 ms. That is the design claim holding up: `rish` goes through a
      broadcast that a frozen manager eats, while a bound UserService reaches the server directly. What could
      not be constructed on this device is "binder unreachable", because no root is available to stop the
      server. The bounded wait is verified instead: `stub ready after 600 ms` against `BIND_WAIT_MS = 4000`, so
      the worst case is 4 s and never an unbounded hang.
      Shizuku manager, run a path-2 operation, confirm a reply within a few seconds.

- [x] 6.4 Verify no privileged attempt is made when the failure is one privilege cannot fix (a component that does
      not exist). Verification: the reply for a nonexistent component carries no `via: "user-service"`.

## 7. Install and docs

- [x] 7.1 Add the `android` wrapper to `hummerapp-src/proot/assets/proot/polyquine-clis` in the existing
      `install_cli` loop, and verify it is installed. **Keep LF endings** — a CRLF here was measured to break the
      script with `$'\r': command not found`. Verification: `android --help` works in the sandbox after a restart,
      and `file`/`od` show no CR.

- [x] 7.2 Add one row to the CLI table in `docs/CLI_FOR_AGENTS.md` and one section, stating in one sentence why
      `am start` is not the route (the caller-identity assertion at the system service). Verification: the table row
      count matches the number of installed CLIs.

- [x] 7.3 Verify the help text distinguishes the unprivileged from the privileged operations, so an agent reading
      only `--help` knows which will work without Shizuku.

- [x] 7.4 Add the app to both `README.md` indexes and re-check the documented counts (apps = directories with
      `polyapp.json`; docs index rows). Verification: the two READMEs agree and the count matches the command.

## 8. Device verification

The whole change exists for devices without privilege, so that is where it must be checked.

- [x] 8.1 On a device with **no Shizuku and no usable `su`**, verify every path-1 operation in tasks 2–5 works, and
      every path-2 operation names the missing privilege. This is the primary acceptance check.

- [x] 8.2 On a device where Shizuku is usable, verify one path-2 operation succeeds and reports its `via`.

- [x] 8.3 Verify no `dumpsys`-shaped output is produced anywhere, and that the narrow introspection operations
      (running tasks / services / processes) each report how many entries are visible to this caller.

## Workflow follow-up

- Archive the change after the project's review requirements are satisfied.
- Verify the archived specs appear under `openspec/specs/android-component-cli/` and that `cli-transport` carries
  the modified requirement.

## 9. Display-targeted launch (added after measuring the owner rule)

Found while verifying task 2.1: a launch onto a virtual display this app owns succeeds **from the app process**, with
no privilege, because `SafeActivityOptions.checkPermissions()` exempts a caller whose package matches
`DisplayInfo.ownerUid`. Recorded here rather than in a new change because it is the same capability.

- [x] 9.1 Add `--display <id>` to `android activity start`, passing `ActivityOptions.setLaunchDisplayId`. Verified on a
      virtual display created by `virtdisp`: the app was rendered there (`virtdisp tree` showed
      `package="com.android.settings"`), not just reported as launched.

- [x] 9.2 Report the permission when a display-targeted launch is refused. Measured: the platform names none, so the
      cause is filled in from `SafeActivityOptions` — verified the reply carries
      `"permission":"android.permission.INTERNAL_SYSTEM_WINDOW"` for a display that does not exist.

- [x] 9.3 Verify the control: the same launch onto display 0 (the default) succeeds, and onto a non-existent display
      id fails, so the success is attributable to the owner rule rather than to the launch being ungated.

- [x] 9.4 Change `virtdisp launch` to try the app process first and fall through to the privileged path only for a
      permission refusal. Verified: `via: "app"` on a display it owns; `no such display` for a bad id; and
      `via: "am-start-display"` when `--windowing-mode` forces the privileged route.

- [x] 9.5 Fix `resolveLogicalId` — `DisplayManager.getDisplayIds()` fails in Rhino with
      `TypeError: 找不到函数 getDisplayIds` (it returns `int[]` and the overload cannot be picked); `getDisplays()`
      returns `Display[]` and works.

- [x] 9.6 Document the owner rule in `docs/SCREEN_CONTROL.md` under "Launching onto a display we own needs no
      privilege", with the three measured cases and the note that **creating** a display still needs privilege.
