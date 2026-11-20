# Tasks

## 1. App scaffold and WebView lifecycle

- [x] 1.1 Create `rhinoapp-src/webviews/` with `polyapp.json` (`"render": "rhino"`) and an `index.js` that renders a minimal status screen; verify the app appears in the launcher and opens without a blank window.

- [x] 1.2 Implement `lib/Webviews.js` with the name→WebView table and `create(name, url)`: `1x1`, `TYPE_APPLICATION_OVERLAY`, `alpha=0`, `FLAG_NOT_FOCUSABLE|FLAG_NOT_TOUCHABLE`, added via `WindowManager.addView` on the main thread; verify with two WebViews that both appear in `/json/list` and neither is visible on screen.

- [x] 1.3 Make `create` reject a duplicate name and a blank name, and make it wait until the overlay window is actually attached before returning (measured: `addView` returns with `isAttachedToWindow()==false` and the view attaches ~3s later, so an immediate `/json/list` would look empty); verify by creating the same name twice, a blank name, and asserting that `/json/list` shows the target immediately after `create` returns. Note: revoking `SYSTEM_ALERT_WINDOW` does **not** make `addView` fail on this ROM (measured — the window is added anyway), so that branch cannot be exercised here; the appop is still set before testing because its absence is what makes the overlay fail on stricter devices.

- [x] 1.4 Implement `list()` returning name, url, title and size per WebView; verify by creating two and confirming both appear with their own names and URLs.

- [x] 1.5 Implement `destroy(name)` doing `removeView` **and** dropping the table entry; verify the overlay window is gone, the name disappears from `list`, and the target is gone from `/json/list`.

- [x] 1.6 Enforce calling `WebView.setWebContentsDebuggingEnabled(true)` before any WebView is created; verify `/proc/net/unix` contains `@webview_devtools_remote_<pid>` after `create`.

## 2. Provider surface (content call)

- [x] 2.1 Add `provider.js` handling `create`, `list`, `destroy` and `app-pid`, each returning `{ok:...}` and never throwing across the binder; verify each method with `content call` from `adb shell`.

- [x] 2.2 Make every failure name its cause (duplicate name, unknown name, addView failure) rather than returning a generic error; verify each of the three failures produces a distinct message.

- [x] 2.3 Document the provider contract in the app's `index.js` header — method names, argument shapes, and the fact that `app-pid` exists because the CDP socket name is pid-based; verify the documented calls work exactly as written.

## 3. CLI: app-directed commands

- [x] 3.1 Create `rhinoapp-src/webviews/assets/webviews` (LF line endings, shebang `/system/bin/sh`) with `create`, `list`, `destroy` and `app-pid` over `content call`; verify `webviews --help` prints usage and exits 0.

- [x] 3.2 Implement the transport boundary so `content call` is one implementation behind a single call site; verify `webviews list` works with Android commands available in the sandbox.

- [x] 3.2b Implement the second transport: a unix-socket bridge served by the app process, selected when `content call` is unavailable (sandbox without Android commands); verify `webviews list` succeeds in the sandbox with Android commands disabled.

- [x] 3.2c Make the transport choice explicit and observable — the CLI reports which transport it used, and a forced override exists for testing; verify both transports can be forced and each reports itself.

- [x] 3.3 Report the provider being unreachable as its own distinct exit code and message, not as a generic failure; verify by stopping the app and running `webviews list`.

## 4. CLI: CDP discovery without a proxy

- [x] 4.1 Implement abstract-socket HTTP in perl using `IO::Socket::UNIX`, issuing `HTTP/1.1` **without** `Connection: close`; verify `webviews targets` prints the target list from inside the proot sandbox.

- [x] 4.2 Add a regression test for the transport rule (`cdp-probe`): assert that HTTP/1.1 is answered both with and without `Connection: close`, and that HTTP/1.0 is not answered at all; verify all three counts are reported under an `IO::Select` timeout so an unanswered request cannot hang the check.

- [x] 4.3 Document, in the CLI's own `--help` and header, that HTTP/1.0 and `Connection: close` are rejected by the endpoint; verify the help text states it.

## 5. The forwarder

- [x] 5.1 Implement the forwarder in perl: bind `127.0.0.1:<port>`, `flock` a per-name lock so a second instance is refused, report the port before serving, and exit on idle timeout or `SIGTERM`; verify `webviews cdp --name <n>` reports a port and serves while it runs. Note: it runs in the foreground — a process started inside proot cannot outlive the invocation (measured, see design D11).

- [x] 5.2 Make it protocol-aware: terminate the agent's connection, fetch `/json/list` upstream, and serve `/json/version` and `/json/list` filtered to the one target the port represents; verify `GET /json/list` on the port returns exactly one target.

- [x] 5.3 Relay WebSocket frames for `/devtools/page/<targetId>`, hand-rolling the upgrade (accept key) and frame masking without `MIME::Base64` or `Digest::SHA`; verify a CDP `Runtime.evaluate` sent through the port returns the expected value.

- [x] 5.4 Implement port allocation: honour an explicit `--port` and fail when it is taken, choose a free port when none is given, and report the chosen port in both cases; verify with an occupied port and with no port at all.

- [x] 5.5 Refuse a second forwarder for the same name via `flock`, naming the conflict; verify two concurrent invocations end with one serving and one failing.

- [x] 5.6 Treat "connected but zero bytes" as a failure rather than an empty result, so a stale listener cannot be mistaken for a page with no targets; verify by pointing the forwarder at the socket of a killed app and asserting it reports unreachable.

- [x] 5.7 Re-resolve `name → targetId` on every request rather than caching it, so an app restart or a recreated WebView needs no forwarder restart; verify that recreating the WebView under the same name keeps the port serving the new target.

## 6. Documentation

- [x] 6.1 Write `docs/WEBVIEW_CDP.md` covering: the architecture diagram, why the forwarder is in the sandbox, the HTTP/1.1 transport rule, and the shared-session limitation; verify every command in it runs as written against a freshly started app.

- [x] 6.2 Add the new app to `REFERENCE.md` with per-capability `file:line-range` and function names, matching that file's existing format; verify each cited range points at the function it names.

- [x] 6.3 Note the shared-session limitation in `AGENTS.md` under the new app's section, in the same style as the other known-trap entries; verify the entry names the consequence rather than only the API.

## 7. Integration verification

- [x] 7.1 Run the end-to-end path on device: create two WebViews, give each a port, drive a distinct CDP command through each, and assert the replies differ and match their own page; verify both ports serve independently and simultaneously.

- [x] 7.2 Verify `destroy` mid-session: destroy one of the two while its port is being used, and confirm that port reports a clear failure while the other port keeps working.

- [x] 7.3 Run the full existing test suite and confirm no regression.

## Workflow follow-up

- Archive the change once implementation and review are complete.
- Verify the archived result.
