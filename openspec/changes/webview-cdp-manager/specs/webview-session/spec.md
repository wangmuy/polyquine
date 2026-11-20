# Spec Delta

## Purpose

Owns the lifecycle and identity of the headless WebViews an agent operates: creating one under a
stable name, listing what exists with the identifiers needed to drive it, and destroying it so that
nothing is left behind.

## ADDED Requirements

### Requirement: A WebView can be created under a caller-supplied name

The system SHALL create a WebView identified by a caller-supplied name, and SHALL reject the request
when that name is already in use. The created WebView SHALL load a document (a caller-supplied URL, or
a blank page when none is given) and SHALL be fully transparent to the user: it MUST render no visible
pixels and MUST NOT take touch or focus input.

#### Scenario: Creating a named WebView

- **WHEN** the caller requests a WebView named `app-a` with a URL
- **THEN** the WebView exists, is listed under the name `app-a`, and has loaded the requested URL
- **AND** nothing is visible to the user and no input is intercepted

#### Scenario: Duplicate name is refused

- **WHEN** the caller requests a WebView named `app-a` while one with that name exists
- **THEN** the request fails with a message naming the conflict
- **AND** the existing WebView is unaffected

#### Scenario: Creating without a URL

- **WHEN** the caller requests a WebView with no URL
- **THEN** the WebView exists and has loaded a blank document
- **AND** it can subsequently be navigated by CDP

### Requirement: Listing reports the live WebViews

The system SHALL list every live WebView with its name, current URL, title and the process identifier
of the hosting app. A destroyed WebView MUST NOT appear.

#### Scenario: Listing live WebViews

- **WHEN** two WebViews exist under distinct names
- **THEN** both appear, each with its own name, URL, title and host process identifier

#### Scenario: A destroyed WebView disappears from the list

- **WHEN** a WebView is destroyed and the list is requested again
- **THEN** it does not appear
- **AND** the remaining WebViews still appear with unchanged names and URLs

### Requirement: Target identifiers are read from the endpoint, not reported by the app

The app MUST NOT report a CDP target identifier, because it cannot obtain one: connecting to its own
devtools socket yields zero bytes (measured). A caller that needs the identifier SHALL read the
endpoint's target list and correlate it with the app's list by name.

#### Scenario: Correlating a name with its target

- **WHEN** a caller needs the CDP target identifier of a listed WebView
- **THEN** it reads the endpoint's target list and matches the entry belonging to that WebView
- **AND** the app's list does not claim to report an identifier

### Requirement: Destroying a WebView leaves neither a window nor a target

Destroying a WebView SHALL detach it from the window it was added to **and** release the reference
that keeps it alive. After a successful destroy, the system MUST stop reporting that WebView, and its
CDP target MUST no longer be addressable.

#### Scenario: Destroy removes the window and the target

- **WHEN** the caller destroys WebView `app-a`
- **THEN** its overlay window is removed
- **AND** it no longer appears in the list
- **AND** the CDP endpoint no longer exposes a target for it

#### Scenario: Destroying an unknown name

- **WHEN** the caller destroys a name that does not exist
- **THEN** the request fails with a message naming the unknown WebView
- **AND** no other WebView is affected

### Requirement: Session state is shared across WebViews in one app process

All WebViews hosted by the same app process SHALL share one browsing session: cookies, `localStorage`
and other per-origin storage are common to them. The system MUST report this as a known property
rather than presenting WebViews as isolated.

#### Scenario: Two WebViews see the same cookies

- **WHEN** one WebView sets a cookie for a host
- **THEN** another WebView in the same app process observes that cookie for the same host

#### Scenario: Isolation is not offered

- **WHEN** a caller asks for per-WebView isolation
- **THEN** the system reports that isolation requires a separate app process per WebView and is not
  provided by this capability

### Requirement: Each WebView is addressable as an independent CDP target

Every live WebView SHALL be reachable as its own CDP target, so that commands sent to one do not affect
another. The system SHALL NOT require two WebViews to share a debugging connection.

#### Scenario: Two WebViews have distinct targets

- **WHEN** two WebViews exist
- **THEN** the CDP target listing contains two entries with distinct target identifiers
- **AND** evaluating an expression against one target does not change the other

### Requirement: The hosting app's identity is discoverable

The system SHALL expose the process identifier of the app that hosts the WebViews, because that value
determines the name of the CDP socket an outside process must connect to.

#### Scenario: Reading the host process identifier

- **WHEN** the caller asks for the host process identifier
- **THEN** it receives the identifier of the running app process
- **AND** a process outside the app can use it to locate that app's CDP socket
