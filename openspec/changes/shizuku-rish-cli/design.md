# Design

## Context / 背景

See `proposal.md` — Why. The constraints below are all **measured on the target device**
(vivo V2329A, API 36, arm64, Shizuku 13.6.0 running as **uid 0**); each one changes a decision, so
none are assumed.

See `proposal.md` — Why。以下约束全部**真机实测**（vivo V2329A / API 36 / arm64 / Shizuku 13.6.0，
以 **uid 0** 运行），每一条都影响决策，没有假设。

- The sandbox shares the app's uid **and** SELinux domain (`u:r:untrusted_app_27`), so anything the
  app can do, the agent already can. There is no "hand privilege to the sandbox" problem — only
  "make this uid privileged".
  <br>沙箱与 app **同 uid、同 SELinux 域**，所以 app 能做的 agent 已能做。不存在「把特权传给沙箱」
  的问题，只有「让这个 uid 变特权」。
- An installed APK is **readable** by an ordinary app: the APK is `r--r--r--` and `/data/app` is
  `drwxrwx--x`, i.e. others hold `x` (traverse) but not `r` (list). `pm path` supplies the exact
  path. Verified by reading the ZIP magic and extracting `rish_shizuku.dex` from the real app domain.
  <br>已安装 APK 对普通 app **可读**：`/data/app` 是 `drwxrwx--x`（others 有 `x` 无 `r`），`pm path`
  给出确切路径。已实测在真实 app 域读出 ZIP magic 并抽出 dex。
- Shizuku pushes its binder to a package whose **`requestedPermissions` contain**
  `moe.shizuku.manager.permission.API_V23` (`BinderSender.sendBinder`). That permission is declared
  by the `provider` aar, so depending on it is what makes this app eligible.
  <br>Shizuku 只向**声明了** `API_V23` 权限的包推 binder，该权限由 `provider` aar 声明。
- `Shizuku.checkSelfPermission()` **throws** when no binder has arrived; it does not return DENIED.
  <br>无 binder 时 `checkSelfPermission()` **抛异常**，不返回 DENIED。

## Goals / Non-Goals / 目标与非目标

**Goals:**
- One CLI, callable by an agent that only knows `sh -c`, that runs commands as Shizuku's identity.
- The app's UI can state precisely which of the four stages is blocking.
- The whole Shizuku API becomes reachable from Rhino (`Packages.rikka.shizuku.*`) for later scripts.

**Non-Goals:**
- Not implementing `ShizukuBinderWrapper` system-service calls (install/getUsers) in this change.
  `rish` covers command execution, which is what agents need; the wrapper is a separate capability
  and needs no new plumbing once the binder is available.
- Not creating a `UserService`. Its value is running *our* Java at uid 0; the only reason it was
  considered was reading Shizuku's APK, which needs no privilege at all.
- Not making authorization automatic. It is one user tap, once.

## Decisions / 决策

### D1. Depend on `api` + `provider` as `implementation`, not `compileOnly`

Both reasons the requester gave depend on this: the permission check needs the binder (so `provider`
is required for eligibility), and `implementation` is what puts `rikka.shizuku.*` on the runtime
classpath where **Rhino's `Packages.*` can reach it**.

*Alternative:* `compileOnly` + runtime dex loading (the pattern already used for ARSCLib/apksig in
`apkmodifier`). Rejected — it buys nothing here (no dex-size argument, the aars are ~60 KB total) and
costs the Rhino reachability that is the point.

Verified: `api`'s `Shizuku.class` is `major=52` (Java 8), all four aars are on Maven Central with
`minCompileSdk=1`, and `aidl`/`shared` arrive transitively, so no desugaring is needed at
`minSdk 26`.

### D2. Declare `ShizukuProvider` directly in `app/src/main/AndroidManifest.xml`

The `provider` aar's manifest contains only `uses-permission API_V23` and a meta-data — **no
`<provider>`** — because `android:authorities` must be `${applicationId}.shizuku`, which an aar
cannot know. So it cannot be merged from the dependency and must be written.

*Alternative:* a build-time-injected manifest sourceSet. Technically possible, but it hides a 5-line
declaration behind build logic for one component. Also considered: skipping the provider entirely —
`rish` gets its binder by **broadcast**, not through a provider, so it would work — but then
`checkSelfPermission()` has no binder and the requester's two reasons collapse.

*Consequence:* this is the first product name in `src/main`. Recorded as a boundary in the proposal:
Shizuku is generic infrastructure here (like `SingletonRegistry`), not one app's business.

### D3. Obtain `rish` from the installed Shizuku APK at runtime; commit only the 882-byte script

The dex is a Shizuku build artifact that changes with Shizuku versions; committing it would silently
drift from the user's installed version. Extraction is an ordinary file read (`Context` is enough —
`ZipInputStream` over `assets/rish_shizuku.dex`), needs no permission, and is done **before**
requesting authorization so the client is already in place when the user taps Allow.

*Alternative:* commit the dex. Simpler, but pins a third-party binary and cannot detect an
incompatible Shizuku upgrade.

### D4. Stage the client under the persistent HOME, not via a new bind mount

`files/proot_home` is already bind-mounted as `/root`, so placing `rish/` there makes it appear in the
sandbox with **zero** change to `bind-mounts.sh`. Verified that `/root/rish/` is visible in-guest.

### D5. Drive the flow from Rhino, with no new Kotlin

The app is script-only like every other rhino app. Dex extraction, the binder wait, the permission
call and the self-check are all reachable from Rhino (`java.util.zip.ZipInputStream`,
`Packages.rikka.shizuku.Shizuku.*`). The result listener is a `JavaAdapter`.

## Risks / Trade-offs / 风险与取舍

- **A writable dex makes ART abort** (`Aborted`, exit 134) because it tries to write an odex into the
  root-owned `/data/dalvik-cache`. → The client is `chmod 400` after extraction. This is exactly why
  Shizuku's own `rish` script does the same. (Measured: 600 → `Aborted`, 400 → runs.)
- **Setting `LD_LIBRARY_PATH` segfaults the child** (exit 139). The intuitive response to
  `library "libnativeloader.so" not found` is to add it, and that is the trap: Android's linker
  resolves libraries through per-namespace rules in `/linkerconfig/ld.config.txt`, and overriding the
  path lets it bind mismatched copies (`/system` `app_process` against `/apex` `libart`). → Never set
  it; ensure `/linkerconfig` is bound instead. (Measured with the same dex: with → 139, without → OK.)
- **The vendor freezer drops the binder broadcast.** Logged as
  `Skip deliver broadcast[...REQUEST_BINDER] to frozen app[moe.shizuku.privileged.api]`. This is the
  single most likely field failure and it looks like an authorization problem. → The binder wait is
  explicit and its timeout message names battery optimization, matching Shizuku's own wording.
- **`checkSelfPermission()` throws instead of denying** when the binder is absent. → The wait-for-binder
  stage precedes it, and the UI reports "binder missing" as its own state, never as "denied"
  (a lessons-already-learned repeat of this project's "silent failure" class of bug).
- **One JVM per command.** `app_process` starts ART each invocation (hundreds of ms). Acceptable for
  an agent's one-command-at-a-time usage; documented as unsuitable for tight loops.
- **Authorization is not automatable.** One user tap is required once. Cannot be avoided; the app
  reports it as a prerequisite rather than hiding it.
