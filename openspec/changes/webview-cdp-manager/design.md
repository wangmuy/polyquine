# Design

## Context

See `proposal.md` — Why. This section records only the platform facts that shaped the approach, all
of them measured on a vivo V2329A / Android 16 with `com.google.android.webview` 148.0.7778.215.

**Three facts about WebView CDP that constrain the whole design:**

1. **One socket per process, one target per WebView.** Enabling debugging makes the app process
   listen on `@webview_devtools_remote_<pid>`. The name carries the **pid**, not a WebView id, so
   every WebView in that process is behind the same socket and is distinguished only by its CDP
   target id from `/json/list`. Measured with two WebViews: one socket, two targets.

2. **The app cannot connect to its own socket.** From inside the app, `connect()` succeeds and the
   peer closes immediately — `read` returns `-1` with zero bytes, three attempts in a row. From
   outside (`adb forward`, and `perl` inside the proot sandbox) the same socket answers normally.
   Whatever the app-side check is, it is not something the app can satisfy for itself.

3. **The DevTools endpoint speaks HTTP/1.1.** Measured, with a bounded read so a silent peer cannot be
   mistaken for a hang:

   | Request | Result |
   | --- | --- |
   | `HTTP/1.1` | `200 OK`, 610 bytes of JSON |
   | `HTTP/1.1` + `Connection: close` | `200 OK`, 610 bytes — **also answered** |
   | `HTTP/1.0` | no response (zero bytes) |

   An earlier revision of this document claimed `Connection: close` was rejected. It is not: the probe
   behind that claim used a bare `sysread`, which **blocks** on a request the endpoint will not answer,
   and the resulting timeout was misread as "rejected". `cdp-probe` in the CLI now measures all three
   under an `IO::Select` timeout, and only `HTTP/1.0` is refused. The practical rule is unchanged —
   issue HTTP/1.1 — but the reason is narrower than first recorded.

**One fact about the WebView itself:**

4. **It must be attached to a window, and `0x0` is not a good size.** A WebView created but never
   added to a window has no renderer, so it has no target. Added to a `TYPE_APPLICATION_OVERLAY`
   window with `alpha=0`, the renderer starts and CDP works — measured on both `1x1` and `0x0`. The
   `0x0` case reports `"empty":true` with no `width`/`height` in `/json/list` while `evaluateJavascript`
   still returns a result; `1x1` reports `"empty":false` with real dimensions. `1x1` is chosen so the
   target looks like a normal page to any tool that inspects those fields.

**One fact about the sandbox:**

5. **perl in the rootfs is enough.** perl 5.036 ships `IO::Socket::UNIX`, `IO::Socket::INET`,
   `IO::Select`, `Fcntl`, `POSIX`, `Getopt::Long` and working `fork` / `flock`. `JSON::PP`,
   `MIME::Base64`, `Time::HiRes` and `Digest::SHA` are **absent** and must be avoided. A
   `daemon &` started from inside proot survives the shell that started it (measured: pid alive, port
   answering, four seconds after the launching shell exited).

**One fact that forces a scope decision:**

6. **Session state cannot be made per-WebView within one process.** `setDataDirectorySuffix` is
   process-wide and must run before the first WebView exists; called later it throws
   `Can't set data directory suffix: WebView already initialized`. `CookieManager` is a process
   singleton (measured: a cookie written by one WebView is visible to the other). Per-WebView
   isolation therefore requires one process per WebView, which is out of scope.

## Goals / Non-Goals

**Goals:**

- An agent gets a `localhost:<port>` CDP endpoint per WebView that behaves like Chrome's, without
  touching adb and without knowing the app's pid.
- WebViews exist independently of whether any polyquine app is on screen, and cost the user nothing
  visually.
- Destroy releases everything: window, reference, target.
- Both transports the project already uses are supported, with `content call` first.

**Non-Goals:**

- Per-WebView session/cookie isolation (see Context 6; needs one process per WebView).
- Proxying to a WebView in *another* app's process. The manager owns what it created.
- Rendering these WebViews for the user, or attaching them to a visible layout — the affordance is
  "invisible and driven by CDP", not "embedded browser".
- More than one CDP port per WebView.

## Decisions

### D1: The forwarder lives in the sandbox, not in the app

The app cannot reach its own devtools socket (Context 2), and the sandbox can (Context 5). So the
thing that owns `127.0.0.1:<port>` must be a sandbox process.

*Alternatives considered.* **(a) App-side forwarder**: would be the natural place — it already knows
the targets — but it is ruled out by measurement, not preference. **(b) `adb forward`**: verified to
work, but the sandbox has no `adb`, so it cannot be the primary path. It stays useful for a developer
at a keyboard.

Consequence worth stating: the forwarder needs the app's **pid** to build the socket name, and the
target id to address the right page. Both are things the app must report, which is why the CLI has an
`app`-directed half even though the CDP traffic goes direct.

### D2: One WebView per port, resolved through a name, not through a target id

Target ids change when a page navigates far enough to swap renderers, and the app's pid changes on
every restart. A port bound to either of those would break. The port is therefore bound to the
**name** the caller chose, and the forwarder re-resolves `name → targetId` whenever it needs to.

*Alternative considered.* Bind the port to the target id and require the caller to re-run after a
restart. Rejected: it makes an agent's endpoint silently stale, and the failure surfaces as a hung
CDP command rather than a clear error.

### D3: The forwarder is a detached background process with a file lock

`webviews cdp --name foo` starts the daemon and returns immediately (Context 5, measured). A `flock`
on a per-name lock file makes "start or reuse" atomic, so two concurrent invocations cannot both bind.

*Alternative considered.* Keep the forwarder in the foreground and let the agent manage its lifetime.
Rejected: it couples the endpoint's availability to the caller's process, which is the problem the
requirement is meant to remove.

### D4: `1x1` overlay, `alpha=0`, not visible, not touchable

See Context 4. The overlay flags are `FLAG_NOT_FOCUSABLE | FLAG_NOT_TOUCHABLE`, format `TRANSLUCENT`,
`alpha = 0.0`, gravity top-start. `SYSTEM_ALERT_WINDOW` is already granted in this project (`virtdisp`
uses it).

*Alternative considered.* A `0x0` window — measured to work for script and CDP, but it reports
`"empty":true` with no dimensions, which some tooling reads as "no page". Rejected as the default for
that reason; it is a one-line change if a future device behaves differently.

### D5: `destroy` does `removeView` **and** drops the reference

Dropping the reference alone leaves the overlay window on screen forever, because `WindowManager`
holds it, not the table. Removing the view alone leaves a WebView the table still reports. Both are
required for the requirement "leaves neither a window nor a target".

### D6: `content call` first, socket bridge designed for

`content call` is what `apkmodifier` already uses and it needs no resident process on the app side.
It fails when the sandbox has "Android commands" off, which is exactly why `virtdisp` grew a socket
bridge. The transport is therefore an internal boundary with two implementations; the CLI chooses at
runtime. See `proposal.md` — What Changes.

*Alternative considered.* Socket bridge only. Rejected as the first step: it requires a resident
bridge in the app process, which is a second moving part to get right before the feature works at all.

### D7: Hand-rolled JSON and base64 in perl

`JSON::PP` and `MIME::Base64` are absent (Context 5) and the rootfs cannot be extended without
changing the image. The parsing needed is narrow — read `id`, `title`, `url` from `/json/list`, and
compute `Sec-WebSocket-Accept` from `Sec-WebSocket-Key` — so it is done by hand. A general JSON parser
would be a liability, not a convenience.

### D8: The forwarder is protocol-aware, not a byte pump

A plain `IO::Select` byte pump would fail, because the agent's HTTP request and the forwarder's own
`/json/list` lookup both go over the same connection model and the DevTools endpoint rejects
`Connection: close` (Context 3). The forwarder terminates the agent's connection, issues its own
correctly-formed request upstream, and relays. This also lets it filter `/json/list` down to the single
target the port represents, which is what makes "one WebView per port" true from the agent's side even
though the socket carries all of them.

### D9: Every WebView call runs on the main thread, including `destroy`

`WebView` methods must run on the thread that created the WebView. A provider's `call` arrives on a
Binder thread and a bridge's on its own, so every call is posted to the main thread through
`Handler(Looper.getMainLooper())`.

Two failures came from getting this wrong, and both were **silent**, which is why they are recorded
here rather than only in the code:

- `new WebView(ctx)` off the main thread throws `WebView cannot be initialized on a thread that has no
  Looper`. Wrapping only `addView` in a main-thread post (the first attempt) left construction on the
  Binder thread and every `create` failed.
- `webview.destroy()` off the main thread throws `All WebView methods must be called on the same
  thread`. The call site caught it and logged, so `destroy` reported success while the renderer — and
  its CDP target — stayed alive. Measured: target count 2 → create → 3 → destroy → still 3.

`Context.runOnUiThread` is **not** usable for this: a provider's Context is an Application, which has no
such method (`TypeError: 找不到函数 runOnUiThread`). `Handler(Looper.getMainLooper()).post` plus a
`CountDownLatch` works from any Context and any thread.

### D10: `create` waits for the window to attach, off the main thread only

`addView` returning does not mean the view is attached: measured, it returns with
`isAttachedToWindow() == false` and the view attaches up to ~3s later. A caller that reads `/json/list`
immediately after `create` would find no target. `create` polls for attachment, and skips the wait when
it is already on the main thread — waiting there would block the very thread the attach needs.

### D11: The forwarder is a foreground proxy, not a daemon

`proot` waits for its **entire descendant process tree** before returning. Measured three ways, all
after redirecting every descriptor to files and closing stdin:

| Launch method | Result |
| --- | --- |
| `perl daemon.pl & exit 0` inside proot | launcher blocked 12s, then the daemon was gone |
| double fork inside perl | process exited instead of detaching |
| `.pl &` with `>/dev/null 2>&1` | same block |

So a process started inside proot cannot outlive the invocation that started it. The **host** side does
allow a background survivor (measured), but the rootfs perl cannot run there — its interpreter path only
resolves inside the guest — and nothing else on the device can speak both HTTP and WebSocket.

The alternatives were pursued and are closed, which is worth recording because each looked promising:

| Attempt | Result |
| --- | --- |
| app spawns proot + perl (`ProcessBuilder`) | proot runs, perl starts, then **blocks forever** in `read` on the devtools socket (`wchan: unix_stream_read_generic`) |
| `app_process` hosting a Java forwarder | would run as the same uid, so it inherits the same refusal — not built, because the gate above already failed |
| Shizuku UserService (uid 0) | untested; would work only by adding a Shizuku dependency to an app that does not otherwise need one |

The gate is a **uid** rule, not a process-identity one: every success was uid 0 (`adb forward`, a proot
started from `adb shell`), and every failure was the app's uid — the socket accepts the connection and
then never answers. That corrects an earlier note in this document, which blamed "same process".

Conclusion: the forwarder runs **in the foreground** and serves until stopped or idle. This matches how
it will be used rather than fighting it: **the agent itself runs inside the sandbox** (`dsh`, `opencode`
and `pi` all depend on `proot`, and each is started through `ProotRuntime`), so an agent that is alive
has a live proot to serve from, and one that has exited has nothing left to serve. A forwarder outliving
the sandbox would leave a port bound for a session nobody is driving.

Consequence for the contract: "start or reuse a forwarder" becomes "serve this WebView on this port",
and `cdp-stop` disappears, because stopping is simply ending the process.

## Risks / Trade-offs

- **Session sharing surprises a caller** → Documented in `proposal.md` and required by the
  `webview-session` spec. Two WebViews logged into the same site will collide. Mitigation is a
  separate process per WebView, which is a future change.
- **Forwarder leaks or is orphaned** → `flock` single instance, idle timeout, and explicit stop. The
  spec requires the idle exit, so a test can catch a regression.
- **Stale listener looks alive** → A WebView that was destroyed, or an app that was killed, leaves
  the socket connectable but mute. The forwarder must treat "connected but zero bytes" as a failure,
  never as an empty result — this is the exact shape of the bug that made Context 3 expensive to find.
- **`SYSTEM_ALERT_WINDOW` reset** → Reinstalling the APK resets the appop; the project already
  documents this for `virtdisp`. The overlay silently fails to appear otherwise, so the create path
  must report the failure rather than assume success.
- **Many WebViews means many overlay windows** → Each is a real window. No cap is imposed by this
  design; if the device starts rejecting them the create call must surface that, not swallow it.
- **pid-based socket name** → Any design that caches the socket name breaks when the app restarts.
  Re-resolution on every request is the mitigation, and D2 is what makes it cheap.

## Migration Plan

Additive: a new app plus a new CLI. No existing behaviour changes, no data migration, nothing to roll
back beyond removing the app directory and stopping the daemons. `openspec archive` after
implementation is the only cleanup step.

## Open Questions

- Whether a second transport (the socket bridge of D6) lands in this change or the next one. The
  specs are written so that either choice satisfies them; the CLI already needs a runtime check
  either way.
- The idle timeout's default value. It affects only ergonomics, not the contract, and can be tuned
  once real usage is observed.
