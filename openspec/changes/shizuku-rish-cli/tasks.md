# Tasks

## 1. Dependencies and manifest / 依赖与清单

- [x] 1.1 Add `dev.rikka.shizuku:api:13.1.5` and `dev.rikka.shizuku:provider:13.1.5` as
      `implementation` in `app/build.gradle`, documented like the ARSCLib/apksig block (why these are
      `implementation` rather than the runtime-dex route). Verify: `gradlew.bat :app:assembleDebug
      --offline` succeeds, and `aidl`/`shared` appear in the resolved graph without being declared. /
      在 `app/build.gradle` 里把 `dev.rikka.shizuku:api:13.1.5` 与 `dev.rikka.shizuku:provider:13.1.5`
      声明为 `implementation`，并按 ARSCLib/apksig 那段的方式写注释（说明为什么用 `implementation` 而不是
      运行时 dex 那条路）。验证：`gradlew.bat :app:assembleDebug --offline` 通过，且 `aidl`/`shared`
      未经声明就出现在解析出的依赖图里。
- [x] 1.2 Declare `rikka.shizuku.ShizukuProvider` in `app/src/main/AndroidManifest.xml` with
      `android:authorities="${applicationId}.shizuku"`, `exported="true"`, `multiprocess="false"`,
      `android:permission="android.permission.INTERACT_ACROSS_USERS_FULL"`. Verify: `dumpsys package
      <pkg>` on device lists the authority `<pkg>.shizuku` after install. /
      在 `app/src/main/AndroidManifest.xml` 里声明 `rikka.shizuku.ShizukuProvider`，属性为
      `android:authorities="${applicationId}.shizuku"`、`exported="true"`、`multiprocess="false"`、
      `android:permission="android.permission.INTERACT_ACROSS_USERS_FULL"`。验证：安装后在设备上
      `dumpsys package <pkg>` 能列出 authority `<pkg>.shizuku`。
- [x] 1.3 Confirm the merged manifest keeps `API_V23` from the provider aar. Verify: `aapt2 dump
      xmltree` (or `dumpsys package`) shows `moe.shizuku.manager.permission.API_V23` in the app's
      requested permissions — this is what makes Shizuku push the binder. /
      确认合并后的清单保留了 provider aar 带来的 `API_V23`。验证：`aapt2 dump xmltree`（或
      `dumpsys package`）显示 app 的 requested permissions 里有
      `moe.shizuku.manager.permission.API_V23` —— 正是它让 Shizuku 推送 binder。

## 2. Privileged client acquisition / 取得特权客户端

- [x] 2.1 Add `rhinoapp-src/shizuku/assets/rish` — the script (adapted from the 882-byte upstream copy, 11034 bytes here) with the
      `RISH_APPLICATION_ID="PKG"` placeholder resolved and the dex made read-only before exec.
      Verify: `node --check` is not applicable (it is shell); instead confirm the placeholder is gone
      (`grep -c 'RISH_APPLICATION_ID="PKG"'` returns 0) and that the three deliberate differences from
      upstream are present and documented in the script header. /
      加入 `rhinoapp-src/shizuku/assets/rish` —— 一个改编自上游 882 字节版的脚本（本仓库这份 11034 字节），
      `RISH_APPLICATION_ID="PKG"` 占位符已解析，dex 在执行前被置为只读。验证：`node --check` 不适用
      （它是 shell）；改为确认占位符已消失（`grep -c 'RISH_APPLICATION_ID="PKG"'` 返回 0），
      且与上游的三处刻意差异都在、并在脚本头部写明了。

      **This task originally said "byte-identical apart from that line plus the `chmod`", which was never
      true.** The script differs from upstream in three deliberate ways, all stated in its own header: the
      `RISH_APPLICATION_ID` default, making the dex read-only unconditionally instead of gating it on API ≥ 34,
      and the `__RISH_EXIT_$$__` marker that recovers the command's exit status (see `docs/SHIZUKU_RISH.md`
      4.4 — upstream `rish` always exits 0). The byte-identical claim was wrong when written and would have
      passed a check that proves nothing.

      **这条任务原本写「除那一行与 `chmod` 外与上游逐字节一致」，这句话从来就不成立。** 脚本与上游有三处
      刻意差异，都写在它自己的头部：`RISH_APPLICATION_ID` 的默认值、dex 只读的无条件化（而非按 API ≥ 34
      判断）、以及恢复命令退出码的 `__RISH_EXIT_$$__` marker（见 `docs/SHIZUKU_RISH.md` 4.4——上游 `rish`
      永远退出 0）。「逐字节一致」这个说法在写下时就是错的，而且会让一个什么都证明不了的检查通过。
- [x] 2.2 Implement `lib/ShizukuHelper.js`: resolve the Shizuku package, read `assets/rish_shizuku.dex`
      from its APK with `ZipInputStream`, write to private storage, `chmod 400`, and stage the script
      under `files/proot_home/rish/`. Verify: on device the helper reports the extracted size
      (expected 59672 for Shizuku 13.6.0) and `ls -la` shows mode `-r--------`. /
      实现 `lib/ShizukuHelper.js`：解析 Shizuku 包名，用 `ZipInputStream` 从它的 APK 里读
      `assets/rish_shizuku.dex`，写到私有存储，`chmod 400`，并把脚本 stage 到 `files/proot_home/rish/`。
      验证：真机上 helper 报出解出的大小（Shizuku 13.6.0 预期 59672），`ls -la` 显示权限 `-r--------`。
- [x] 2.3 Assert the extraction path needs no authorization: run it with the permission not granted
      and confirm it still succeeds. Verify: log shows extraction completed before any permission
      call; this is spec requirement "Extraction does not require Shizuku authorization". /
      断言抽取路径不需要授权：在未授权状态下跑它，确认仍然成功。验证：日志显示抽取在任何权限调用之前就已
      完成；这对应 spec 要求「抽取不需要 Shizuku 授权」。

## 3. Authorization state machine / 授权状态机

- [x] 3.1 Implement the binder wait using `addBinderReceivedListenerSticky` with a timeout, reporting
      "installed but binder missing" as its own state. Verify: with Shizuku force-stopped, the app
      reports the binder-timeout state and the message names battery optimization; with Shizuku
      running, the state advances. /
      用 `addBinderReceivedListenerSticky` 加超时实现等 binder，并把「装了但 binder 没来」报成独立状态。
      验证：强停 Shizuku 时 app 报 binder 超时状态且消息里点名电池优化；Shizuku 在跑时状态向前推进。
- [x] 3.2 Implement the permission check/request with the three outcomes (granted / requestable /
      permanently denied), guarding `checkSelfPermission()` so a missing binder is reported as unknown
      rather than denied. Verify: on a device where permission was denied with "don't ask again", the
      app reports permanently-denied and does **not** call request again (log confirms). /
      实现权限检查/请求的三种结果（已授予 / 可请求 / 永久拒绝），并给 `checkSelfPermission()` 加保护，
      使 binder 缺失时报成 unknown 而不是 denied。验证：在勾了「不再询问」拒绝过的设备上，app 报永久拒绝，
      且**不会**再调请求（日志确认）。
- [x] 3.3 Verify a grant persists: after granting once, relaunch and confirm the app reaches the
      granted state with no dialog. Verify: `RequestPermissionActivity` appears 0 times in logcat
      across a second launch. /
      验证授权会保持：授权一次后重启，确认 app 无弹窗直达已授予状态。验证：第二次启动期间 logcat 里
      `RequestPermissionActivity` 出现 0 次。

## 4. The app UI / app 界面

- [x] 4.1 Build `rhinoapp-src/shizuku/index.js` with native views
      (`Packages.android.widget.*`): a status line, the three-step action, and a self-check button.
      Verify: the app loads (`ScriptedActivity` shows the layout, not a blank screen) — a rhino app
      with Hummer components would throw `ReferenceError: "View" is not defined`. /
      用原生控件（`Packages.android.widget.*`）写 `rhinoapp-src/shizuku/index.js`：一行状态、那三步操作、
      一个自检按钮。验证：app 能加载（`ScriptedActivity` 显示出版面而不是白屏）—— 用了 Hummer 组件的
      rhino app 会抛 `ReferenceError: "View" is not defined`。
- [x] 4.2 Wire the button to the ordered flow: check package → extract client → wait for binder →
      check/request permission → self-check. Verify: each stage's message is visible and the ordering
      matches; a missing Shizuku stops at stage 1 without attempting extraction. /
      把按钮接到有次序的流程上：查包 → 抽客户端 → 等 binder → 检查/请求权限 → 自检。验证：每一步的消息
      都可见且次序正确；Shizuku 缺失时停在第 1 步、不尝试抽取。
- [x] 4.3 Implement the self-check to run the client and report the observed uid, naming the failing
      stage on error. Verify: authorized → reports `uid=0(root)`; unauthorized → reports the
      permission stage, not a generic failure. /
      实现自检：跑客户端并报出观察到的 uid，出错时点名失败的阶段。验证：已授权 → 报 `uid=0(root)`；
      未授权 → 报权限阶段，而不是一个笼统的失败。
- [x] 4.4 Add `polyapp.json` with `"render": "rhino"` and confirm the app appears on the home page
      and launches without an intermediate screen. Verify: one tap on `Load` lands in the app. /
      加上带 `"render": "rhino"` 的 `polyapp.json`，确认 app 出现在首页且启动时没有中间页。验证：
      点一次 `Load` 直接进入该 app。

## 5. Verification of the CLI from inside the sandbox / 在沙箱内验证 CLI

- [x] 5.1 Verify the client is visible in-guest at `/root/rish/rish` with no change to
      `bind-mounts.sh`. Verify: from the sandbox, `ls -la /root/rish/` lists the script and the dex. /
      验证客户端在 guest 内 `/root/rish/rish` 可见，且无需改动 `bind-mounts.sh`。验证：从沙箱里
      `ls -la /root/rish/` 能列出脚本与 dex。
- [x] 5.2 Verify privilege end-to-end from **inside** the sandbox (not via host `adb`). Verify:
      running `<client> -c 'id'` in-guest reports Shizuku's uid (`0` or `2000`), not `10414`. /
      从沙箱**内部**（不是宿主 `adb`）端到端验证特权。验证：在 guest 里跑 `<client> -c 'id'` 报出的是
      Shizuku 的 uid（`0` 或 `2000`），不是 `10414`。
- [x] 5.3 Verify a command the app uid cannot perform succeeds through the client from inside the
      sandbox, and that exit status plus stderr reach the caller. Verify: reading another package's
      private directory succeeds; a deliberately failing command returns non-zero with its own error
      text (proving "command failed" is distinguishable from "no privilege"). /
      验证在沙箱内通过客户端能完成 app uid 做不到的命令，且退出码与 stderr 都能到达调用方。验证：读取另一个
      包的私目录成功；一条故意失败的命令返回非零并带自己的错误文本（证明「命令失败」与「没有特权」可区分）。
- [x] 5.4 Confirm no `LD_LIBRARY_PATH` is set anywhere on the client path. Verify: `grep -rn
      LD_LIBRARY_PATH` finds nothing in the app/helper; and running a second command still succeeds
      (a set value produces exit 139). /
      确认客户端路径上任何地方都没有设 `LD_LIBRARY_PATH`。验证：`grep -rn LD_LIBRARY_PATH` 在 app/helper
      里找不到任何东西；且接着跑第二条命令仍然成功（设了它会变成 exit 139）。

## 6. Documentation / 文档

- [x] 6.1 Write `docs/SHIZUKU_RISH.md`: the binder push mechanism, why `api`+`provider` are both
      needed, why the provider cannot be merged from the aar, the runtime extraction rationale, and
      the three measured traps with their exact symptoms. Verify: every claim in it is traceable to a
      measurement recorded in this change or `design.md`. /
      写 `docs/SHIZUKU_RISH.md`：binder 推送机制、为什么 `api`+`provider` 两个都要、为什么 provider 不能
      从 aar 合并进来、运行时抽取的理由，以及三个实测坑与其确切症状。验证：文中每一条断言都能追溯到本次
      改动或 `design.md` 里记录的实测。
- [x] 6.2 Update `AGENTS.md` with a short `### shizuku 应用` section pointing at the doc, and state
      the `src/main` boundary decision (Shizuku treated as generic infrastructure). Verify:
      `AGENTS.md` stays under the 65536-byte budget (`(Get-Item AGENTS.md).Length`). /
      在 `AGENTS.md` 里加一小节 `### shizuku 应用` 指向该文档，并写明 `src/main` 的边界决定（Shizuku 按
      通用基础设施对待）。验证：`AGENTS.md` 仍在 65536 字节预算内（`(Get-Item AGENTS.md).Length`）。

## 7. Integration check / 集成检查

- [x] 7.1 Run the full instrumented suite and confirm no regression. Verify: `am instrument` reports
      `OK (N tests)` with N >= the count before this change (71). /
      跑全量仪器测试，确认没有回归。验证：`am instrument` 报 `OK (N tests)`，N 不小于本次改动前的数量（71）。
- [x] 7.2 Confirm the sandbox still starts and cleans up with the new app present. Verify: after a
      full enter/exit cycle, `APP_PROOT_COUNT=0`. /
      确认有新的 app 在的情况下沙箱仍能启动并清理干净。验证：完成一次完整的进入/退出循环后，
      `APP_PROOT_COUNT=0`。

## Workflow follow-up / 后续流程

- Archive the change once the device verification above is complete. /
  上述真机验证全部完成后归档本次改动。
- Re-verify the archived spec renders with the Purpose section intact. /
  重新核对归档后的 spec 渲染正常、Purpose 一节完整。
