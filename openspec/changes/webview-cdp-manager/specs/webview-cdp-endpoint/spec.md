# Spec Delta

## Purpose

Exposes an individual WebView as a standard `localhost:<port>` CDP endpoint that an agent can connect
to, by way of a resident forwarder that survives app restarts and exits when it is no longer needed.

## ADDED Requirements

### Requirement: A WebView is reachable on its own TCP port

The system SHALL expose a named WebView as a CDP endpoint on `127.0.0.1:<port>`, where that port
accepts HTTP discovery requests and WebSocket CDP connections from a process inside the sandbox. The
endpoint MUST behave like a standard Chrome DevTools endpoint for the requests defined here:
`/json/version`, `/json/list` and `/devtools/page/<targetId>`.

#### Scenario: Discovery over the assigned port

- **WHEN** a caller requests `GET /json/version` on the WebView's port
- **THEN** it receives a JSON document describing the browser
- **AND** `GET /json/list` on the same port returns exactly the one target belonging to that WebView

#### Scenario: Driving the page over WebSocket

- **WHEN** a caller opens a WebSocket to `/devtools/page/<targetId>` on the WebView's port and sends a
  CDP command
- **THEN** it receives that command's reply
- **AND** the reply corresponds to the WebView the port was bound to, not to another one

### Requirement: The port may be chosen explicitly or allocated automatically

The system SHALL accept a caller-supplied port and MUST fail when that port cannot be bound. When no
port is supplied, the system SHALL choose a free port and report which one it chose. In both cases the
chosen port SHALL be reported to the caller and recorded for later lookups.

#### Scenario: Explicit port

- **WHEN** a caller requests a port that is free
- **THEN** the endpoint listens on exactly that port

#### Scenario: Explicit port already in use

- **WHEN** a caller requests a port that is already bound
- **THEN** the request fails with a message naming the port
- **AND** no endpoint is left listening

#### Scenario: Automatic allocation

- **WHEN** a caller requests an endpoint without naming a port
- **THEN** the system binds a free port and reports it

### Requirement: The endpoint is served by a foreground forwarder

The port SHALL be served by a forwarder that runs in the foreground of the invocation that starts it,
because a process started inside the sandbox cannot outlive that invocation (measured; see the design
notes). This matches how the capability is used: the agent runs in the same sandbox, so its liveness and
the forwarder's have the same boundary. The forwarder SHALL report the port it bound before it begins
serving, so a caller that backgrounds it can learn the port without waiting.

#### Scenario: The port is reported before serving begins

- **WHEN** a caller starts a forwarder on a port
- **THEN** it learns the port without the forwarder having to exit
- **AND** requests on that port are served while the forwarder runs

#### Scenario: A second forwarder for the same WebView is refused

- **WHEN** a caller starts a second forwarder for a WebView that already has one
- **THEN** the second attempt fails, naming the conflict
- **AND** the first forwarder keeps serving

### Requirement: The forwarder recovers when the hosting app restarts

The forwarder SHALL detect that the app process it forwards to is gone, and SHALL re-establish the
connection when the app returns, re-resolving the WebView's current target identifier. A target
identifier MUST NOT be assumed stable across an app restart.

#### Scenario: App restart is survived

- **WHEN** the app process is restarted and the WebView is recreated under the same name
- **THEN** the previously assigned port continues to serve
- **AND** requests on it reach the recreated WebView

#### Scenario: Unrecoverable case is reported

- **WHEN** the app is gone and cannot be reached
- **THEN** requests on the port fail with an error that identifies the app as unreachable
- **AND** the forwarder does not silently return responses from a stale connection

### Requirement: The forwarder exits when no longer needed

The forwarder SHALL exit after a period with no active client, and on receiving `SIGTERM`, releasing
its port in both cases. Since it is a foreground process, being ended is the normal way to stop it.

#### Scenario: Idle exit

- **WHEN** no client has connected for longer than the configured idle period
- **THEN** the forwarder exits and its port is released

#### Scenario: Signalled to stop

- **WHEN** the forwarder receives `SIGTERM`
- **THEN** it exits promptly
- **AND** the port is free for reuse

### Requirement: The forwarder obeys the DevTools protocol's transport expectations

The forwarder SHALL issue requests to the DevTools endpoint using HTTP/1.1, and MUST NOT use HTTP/1.0,
which the endpoint accepts the connection for and then never answers. Reads SHALL be bounded by a
timeout, so an unanswered request is reported as a failure rather than blocking indefinitely.

#### Scenario: Discovery succeeds

- **WHEN** the forwarder resolves the target list from the DevTools endpoint
- **THEN** it receives a response body
- **AND** it does not treat an empty body as an empty target list without further checks

#### Scenario: An unanswered request fails instead of hanging

- **WHEN** a request produces no response within the timeout
- **THEN** the operation fails with a message naming the endpoint
- **AND** it does not block indefinitely waiting for bytes

### Requirement: A failed endpoint does not damage the WebView

Errors raised while creating or serving an endpoint SHALL NOT destroy or navigate the WebView it
refers to.

#### Scenario: Port failure leaves the page intact

- **WHEN** an endpoint cannot be created because the requested port is unavailable
- **THEN** the WebView still exists, still appears in the list and still has its page loaded
