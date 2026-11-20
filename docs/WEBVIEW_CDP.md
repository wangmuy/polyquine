# WebView CDP endpoints

**English.** An agent inside the proot sandbox can run shell commands but cannot see or operate a web
page. This capability gives it WebViews it can drive over the Chrome DevTools Protocol: each one is an
invisible window in the app process, exposed as a `127.0.0.1:<port>` endpoint that behaves like
Chrome's.

**中文.** 跑在 proot 沙盒里的 agent 能执行 shell 命令，却看不见也操作不了网页。这个能力给它一批可以用
CDP 驱动的 WebView：每个都是 app 进程里一个看不见的窗口，再以 `127.0.0.1:<端口>` 的形式暴露出来，行为
与 Chrome 的 DevTools 端点一致。

## How it fits together

```
+---------------------------------------------------------------+
|  agent  --  http://127.0.0.1:9222  +  ws://127.0.0.1:9222      |
+-------------------------------+-------------------------------+
                                |
                                v
+---------------------------------------------------------------+
|  forwarder (perl, inside proot, foreground)                    |
|    /json/list    -> filtered to THIS port's one target          |
|    /devtools/page/<id>  -> WebSocket relay                      |
+-------------------------------+-------------------------------+
                                |  abstract unix socket
                                v
+---------------------------------------------------------------+
|  app process                                                   |
|    @webview_devtools_remote_<pid>     (one per process)         |
|      +-- target A   (WebView "app-a")                           |
|      +-- target B   (WebView "app-b")                           |
|                                                                |
|  provider / socket bridge: create, list, destroy, app-pid       |
+---------------------------------------------------------------+
```

Two conversations, deliberately: the app owns the WebViews, and the DevTools socket owns the targets.
They are joined by **name**, because neither side knows both facts.

## Why the forwarder is in the sandbox

The app cannot read its own devtools socket. Measured: connecting from inside the app succeeds and the
peer closes immediately, returning **zero bytes**; connecting from outside returns a normal response. So
the process that owns the TCP port has to be outside the app, and the sandbox is where the agent lives.

## Why the forwarder runs in the foreground

`proot` waits for its **entire descendant process tree** before returning. Measured three ways — plain
`&`, `nohup &`, and a double fork inside perl — a process started inside the sandbox cannot outlive the
invocation that started it. The host side does allow a background survivor, but the rootfs perl cannot
run there (its interpreter path only resolves inside the guest) and nothing else on the device can speak
both HTTP and WebSocket.

The app cannot host the forwarder either: the devtools socket only serves **uid 0**. Measured — a proot
spawned by the app (uid of the app) connects and then blocks forever in `read`, while the same request
from `adb shell` returns normally. So the two "obvious" alternatives, an app-side forwarder and an
`app_process`-hosted one, are both closed by the same rule.

**This fits how the capability is used.** The forwarder runs where the agent runs: `dsh`, `opencode` and
`pi` all run inside the sandbox, started through `ProotRuntime`. An agent that is alive therefore has a
live proot to serve from, and one that has exited has nothing left worth serving — a port outliving the
sandbox would just be bound for a session nobody is driving.

So `webviews cdp` serves until it is stopped or goes idle. Background it in your own shell if you want
the prompt back; the port is written to the state directory before serving begins, so you never have to
wait for it to finish.

## Commands

All commands run **inside the sandbox**.

```sh
webviews create --name app-a --url https://example.com
webviews list
webviews targets
webviews cdp --name app-a --port 9222      # or omit --port to auto-allocate
webviews destroy --name app-a
```

`cdp` prints `{"ok":true,"name":"app-a","port":9222,"pid":...}` and then serves. To keep it in the
background and learn the port:

```sh
webviews cdp --name app-a > /tmp/cdp.json 2>&1 &
until [ -s /root/.webviews/app-a/port ]; do sleep 0.1; done
PORT=$(cat /root/.webviews/app-a/port)
```

Then, from the agent:

```sh
curl -s http://127.0.0.1:$PORT/json/list        # one target, the one named app-a
# and open ws://127.0.0.1:$PORT/devtools/page/<that id> for CDP
```

## The transport rule

The DevTools endpoint answers **HTTP/1.1**. Measured on device with a bounded read:

| Request | Result |
| --- | --- |
| `HTTP/1.1` | `200 OK` |
| `HTTP/1.1` + `Connection: close` | `200 OK` — also answered |
| `HTTP/1.0` | accepted, then **never answered** |

Because an unanswered request blocks rather than returning zero, every read here goes through
`IO::Select` with a deadline. `webviews cdp-probe` measures all three and reports the byte count for
each, so a change in platform behaviour shows up as a failing check instead of a mystery hang.

## Why each port shows exactly one target

`/json/list` upstream reports every WebView in the process. The forwarder filters it down to the one
target its port represents, which is what makes "one port, one WebView" true from the agent's side.
A WebSocket request for a *different* target id on that port is refused rather than passed through.

## The target is resolved per request

A target id is not stable: it changes when the WebView is recreated, and the socket name changes when
the app restarts. So the port is bound to the **name**, and every request re-resolves `name -> target`.
Measured: destroy and recreate a WebView under the same name, and the same port serves the new target
without the forwarder being restarted.

## Diagnostics

```sh
webviews cdp-probe     # the HTTP/1.1 rule, with byte counts
webviews targets       # what the endpoint reports right now
webviews app-pid       # the pid the socket name is derived from
```

When the app is gone, `/json/list` on the port answers **502** with `{"error": "..."}` — not `200 []`.
The difference matters: an empty list means "this WebView has nothing to show", while 502 means "the
app is not there", and only the second is worth retrying.

## Known limitation: session state is shared

Every WebView in one app process shares cookies, `localStorage` and other per-origin storage.

- `WebView.setDataDirectorySuffix` is process-wide and cannot be called once WebView is initialised.
- `CookieManager` is a process singleton.

So two WebViews logged into the same site will interfere with each other. Per-WebView isolation would
need one app process per WebView, which this capability does **not** provide.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `no-bridge` / `Connection refused` | the app is not running, or was reinstalled (the bridge is started at launch) |
| port answers 502 | the app is gone; start it again and the same port recovers |
| `the forwarder did not report a port` | another forwarder holds that name; check `/root/.webviews/<name>/lock` |
| a WebView exists but no target | the WebView was created but its overlay window never attached; recreate it |
| nothing is visible on screen | correct — the WebViews are 1x1 and fully transparent by design |
