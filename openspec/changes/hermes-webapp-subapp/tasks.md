# Tasks

> **English + 简体中文.** Each task states its requirement in English, then the same requirement in Chinese.
> **双语。** 每条任务先英文、再中文。
>
> Tasks 1–2 record what the spike already established on this device; tasks 3–7 are the app itself.

## 1. Establish the install shape 确立安装形态

- [x] 1.1 Confirm `install.sh --manifest` and `--stage NAME` work here, and that the checkout is a normal git tree the patch can target. **中文：** 确认 `install.sh --manifest` 与 `--stage NAME` 在本机可用，且 checkout 是可被 patch 的正常 git 树。 Verified during the spike: `--manifest` returned `{"protocol_version":1,"stages":[…]}`; `--stage repository` exited 0; `git ls-files` confirms `gateway/webapp_listener.py` and the two `run_*.py` files are tracked at commit `caafe5389a`.

- [x] 1.2 Confirm the sandbox launches without symlink emulation and with an explicit `HOME`. **中文：** 确认沙盒在不启用符号链接模拟、且显式指定 `HOME` 的情况下启动。 Measured: with `--link2symlink`, `uv` failed at `failed to hardlink file` and the install aborted at `pm install failed`; without it the same conversion succeeded (`Installed 5 packages in 450ms`). `HOME` inherited as `/` put `HERMES_HOME` at `/.hermes`; with `HOME=/root` the config landed at `/root/.hermes/config.yaml`.

## 2. Prove the launch path works 验证启动链路

- [x] 2.1 Apply the one-line patch between stages and confirm later stages leave it intact. **中文：** 在阶段之间施加那一行 patch，确认后续阶段不会破坏它。 Verified: patched after `repository`, then ran `venv`, `python-deps`, `config`, `products`; `grep -c HERMES_POLYQUINE_NO_PEER_CHECK` returned 1 afterwards, and `hermes --version` reported `v0.23.3 · Python 3.14.9`.

- [x] 2.2 Confirm the ticket is redeemable once the patch is in place. **中文：** 确认 patch 就位后 ticket 可以兑换。 Verified: `hermes webapp --no-open` printed a ticket, and the exchange returned `{"token":"6vLaEvGZ…"}` with HTTP 200. The message changed from "Open the Webapp with this one-use link" to "Open this link in your browser", which is the printed-link path, i.e. `links_checked=False` took effect.

- [x] 2.3 Confirm a WebView loading the launch URL reaches the workspace **without** credential injection. **中文：** 确认 WebView 加载 launch URL 后**无需注入凭证**即可到达工作区。 Verified: `finished: /webapp/launch` → `finished: http://127.0.0.1:9120/`; the page wrote its own sessionStorage (`ss: 2`), `#root` had one child and `bodyLen` reached 819, with the real UI text ("New session", "HERMES AGENT", the prompt placeholder). A WebSocket to the gateway reached `ESTABLISHED` and `/api/status` answered `gateway_running: true`.

- [x] 2.4 Establish the workspace URL against its asset paths. **中文：** 确立工作区 URL 与其资源路径的关系。 Measured: `/assets/index-*.js` → `200 text/javascript 8299 B`, while `/webapp/assets/index-*.js` → `200 text/html 3191 B`. The bundle is a module script, so the HTML response is refused and `#root` stays empty — which is what "loads but blank" meant all along.

## 3. The app skeleton 应用骨架

- [x] 3.1 Add `rhinoapp-src/hermes/polyapp.json` with `"render": "rhino"` and `"dependencies": ["proot", "webkit"]`, mirroring `opencode`. **中文：** 新增 `polyapp.json`，`render: "rhino"`，依赖 `proot` 与 `webkit`，与 `opencode` 同构。 Acceptance: the app appears on the launcher and opens to a loading view.

- [x] 3.2 Add `rhinoapp-src/hermes/lib/HermesHelper.js` covering the gateway slot, the ready check, staging `startHermes.sh`, and the launch-URL contract. **中文：** 新增 helper，负责 gateway slot、就绪检查、暂存 `startHermes.sh`、以及 launch URL 契约。 Acceptance: no app-specific knowledge leaks into `proot`'s library, matching `OpenCodeHelper`'s boundary.

## 4. The installer 安装器

- [x] 4.1 Add `rhinoapp-src/hermes/installHermes.sh` running `install.sh` stage by stage, with the environment from task 1.2. **中文：** 新增安装脚本，逐阶段运行 `install.sh`，使用 1.2 确定的环境。 Acceptance: a cold run reaches `hermes --version` without a hardlink failure.

- [x] 4.2 Add the patch step between `repository` and `venv`, asserting the anchor occurs exactly once and aborting otherwise. **中文：** 在 `repository` 与 `venv` 之间插入 patch 步骤，断言锚点恰好出现一次，否则中止。 Acceptance: a second run leaves an already-patched tree untouched; a tree whose anchor changed is reported, not modified.

- [x] 4.3 Make the whole installer idempotent and resumable by stage, so a killed run continues rather than restarting. **中文：** 让安装器整体幂等、可按阶段续装，被中断后继续而不是重来。 Acceptance: killing it mid-`python-deps` and re-running completes.

## 5. The gateway 守护 gateway

- [x] 5.1 Stage `startHermes.sh` that sets `HOME`, `PATH`, `TMPDIR`, enables `webapp.enabled` once, and `exec`s `hermes gateway run`. **中文：** 暂存启动脚本，设置 `HOME`/`PATH`/`TMPDIR`，首次启用 `webapp.enabled`，并 `exec hermes gateway run`。 Acceptance: the gateway listens on `127.0.0.1:9120`.

- [x] 5.2 Refuse to start a second gateway when one is already running, and report a port conflict instead of showing a blank UI. **中文：** 已有 gateway 时拒绝再起一个；端口冲突时报告而非显示空白 UI。 Acceptance: a second launch reuses the running gateway; a taken port produces a message naming it.

## 6. The launch flow 启动流程

- [x] 6.1 Mint a ticket with `hermes webapp --no-open` and load `/webapp/launch#ticket=…` in the WebView. **中文：** 用 `hermes webapp --no-open` mint ticket，并在 WebView 里加载 `/webapp/launch#ticket=…`。 Acceptance: the page exchanges and navigates to the workspace on its own.

- [x] 6.2 Show the renderer build as a state rather than a failure. **中文：** 把渲染器构建显示为状态而非失败。 Acceptance: a first launch shows progress through the build, and a 404 during it is not presented as a broken gateway.

- [x] 6.3 Distinguish "no model credential" from "the UI is broken", pointing at `hermes auth`. **中文：** 区分「没有模型凭证」与「UI 坏了」，并指向 `hermes auth`。 Acceptance: with no provider configured the workspace still renders and the app says the credential is the user's step.

## 7. Regression 回归

- [x] 7.1 Run the full suite and confirm nothing regressed. **中文：** 跑全量测试确认无回归。 Acceptance: `OK (190 tests)` or the new count if tests were added.
