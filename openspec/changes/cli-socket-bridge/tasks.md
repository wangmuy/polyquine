# Tasks

Order matters: the shared client and the router are the foundation both new bridges need, so they come first. Each
group ends with an on-device check made **with `rish` unavailable**, because that is the case this change exists
for.

顺序有意：共享客户端与路由器是两个新桥接的前提，所以先做。每组以「`rish` 不可用时」的真机验证收尾，因为那
正是这个 change 的存在理由。

## 1. Shared socket client

- [x] 1.1 Add `rhinoapp-src/lib/cli-bridge.js`, one function that opens an abstract-namespace socket with `perl`,
      sends one JSON line, reads one line back, and honours a timeout. Absolute `/usr/bin/perl`, per the PATH note
      in `CLI_FOR_AGENTS.md`. — 共享 socket 客户端，绝对路径 perl，带超时。
- [x] 1.2 Have it report three outcomes distinctly: bridge not listening, no reply in time, and a reply. The
      first is a "open the app once" message, the third is the capability's own answer — conflating them is what
      makes a transport fault look like a capability fault. — 区分「没监听」「超时」「有回复」三种结果。
- [x] 1.3 Migrate `clipboard` onto it, keeping its behaviour identical; the on-device check is that `status` still
      reports the same JSON. — 先迁 clipboard，行为不变。

## 2. Router — one listener for every bridge

- [x] 2.1 Add a Kotlin `BridgeRouter` in `SingletonRegistry` (the socket must outlive the Rhino scope, exactly
      like `bridgeServer` in `Virtdisp.js`), listening on the abstract name `polyquine-bridge`. — 用
      `SingletonRegistry` 承载路由器，抽象名 `polyquine-bridge`。
- [x] 2.2 Route by the `app` field: look up a registered handler, call it with the request's `method` and `arg`,
      return its JSON. An unknown `app` replies naming it and the listener keeps serving. — 按 `app` 路由；未知
      app 报名字并继续服务。
- [x] 2.3 Expose registration to JS (`host.bridgeRouter` or equivalent), so an app registers a handler at startup
      without touching the router's own code. — 暴露注册入口，app 启动时注册。
- [x] 2.4 Verify on device: two apps registered, `grep polyquine- /proc/net/unix` shows **one** routing socket
      rather than one per app. — 真机验证：两个 app 注册后只有**一个**路由 socket。

## 3. `apkmodifier` gains a socket

- [x] 3.1 Register a handler in `apkmodifier/index.js` that dispatches to the same functions the provider uses —
      one implementation of each operation, two doors. — index.js 注册，复用 provider 的处理函数。
- [x] 3.2 Add the socket transport to `assets/apkmodifier` via the shared client, socket first, provider as
      fallback, `APKMODIFIER_TRANSPORT` to force either. — CLI 加 socket，socket 优先，可强制。
- [x] 3.3 **Correct the header comment.** It currently says "Without `rish` the socket below is the route that
      works", and there is no socket below; after 3.2 there is one, so the sentence becomes true — but it also
      needs the reason the original decision was reversed. — 修正头部注释，并说明为何反转原决定。
- [x] 3.4 Verify on device with `rish` unavailable: `apkmodifier info` answers; then `keystore create` writes a
      file, which is the one operation that proves the round trip end to end. — 无 rish 时 `info` 有答，
      `keystore create` 能产出文件。

## 4. `dexify` gains a socket

- [x] 4.1 Same shape: register a handler in `dexify/index.js`. — dexify/index.js 注册。
- [x] 4.2 Same shape in `assets/dexify`: socket first, `DEXIFY_TRANSPORT` to force.
- [x] 4.3 Rewrite its header note. Its current text — "short-lived, so a resident socket would add a process to
      keep alive for no benefit" — is **correct reasoning that no longer applies**, so it should stay as the
      record of why the decision was once right, with the new constraint stated next to it. — 保留原论证作为
      历史，在旁边写明新约束。
- [x] 4.4 Verify on device with `rish` unavailable: `dexify list --app nativefm` answers with the app's directory,
      and `dexify check --jar <path>` inspects without converting. — 无 rish 时 `list` 与 `check` 有答。

## 5. Migrate the remaining clients

- [x] 5.1 Move `webviews` onto the shared client; keep `WEBVIEWS_TRANSPORT` working (`content` / `socket`). —
      webviews 迁移，保留环境变量。
- [x] 5.2 Move `virtdisp` onto it. Its socket is load-bearing (a display outlives the call), so this is a
      refactor of the client only, not of the address. — virtdisp 只迁客户端，不动地址。
- [x] 5.3 Move `screenops`'s `ask_virtdisp` onto it. — screenops 的 virtdisp 委托改用共享客户端。
- [x] 5.4 Confirm the three pre-existing sockets still work; this change adds the router, it does not move them.
      — 确认原有三个 socket 仍可用，本 change 只新增路由。

## 6. Documentation and regression

- [x] 6.1 Update `docs/CLI_FOR_AGENTS.md`: the transport table gains "socket / provider / neither", and the
      per-CLI prerequisites are stated as measured. — 更新传输矩阵与逐 CLI 前提。
- [x] 6.2 Update both READMEs' two-paragraph "before relying on them" note: `apkmodifier` and `dexify` move out
      of the "needs Shizuku" list. — 两版 README 同步，把两个 CLI 移出「需要 Shizuku」。
- [x] 6.3 Keep the test suite green (`OK (191 tests)` or better) and leave no leftover socket or registered
      handler from manual verification. — 全量测试通过，清理手工验证残留。
