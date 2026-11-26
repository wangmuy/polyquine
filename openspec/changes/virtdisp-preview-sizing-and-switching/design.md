# Design

## Context

Everything below was measured on the device during exploration, because the existing code and its comments
disagreed about the central fact.

**The overlay and the panel already share one privileged process.** `ps` shows a single
`io.github.wangmuy.polyquine:virtdisp` (pid 16659) before and after both creating a display from the panel and
starting a preview from the service. `Virtdisp.js` hard-codes the Shizuku UserService tag as `"virtdisp"`, and
`UserServiceBinder` keys its bindings by tag — so the second caller reuses the first's process.

```
snapshot A  (panel opened)     16659  :virtdisp
snapshot B  (display created)  16659  :virtdisp   <- same
snapshot C  (preview started)  16659  :virtdisp   <- still same
```

**They do not share a Rhino scope, because every op call rebuilds it.** The preview's own log shows the
handler being loaded again — `KeepAliveService: load: handle=2` — immediately before it creates display 505.
`owned` is a module-level literal, so it is re-initialised per load. That is the real cause of the
`display N is not owned by this capability (owned: 0)` measurement that `service.js` records; the comment
blames "separate processes", which is not what is happening.

**`SingletonRegistry` is the process-wide island.** `ProotRuntime` already parks a `Process` and its streams
there, with a comment stating the rule that matters here: only **Java-side state** may be registered, because
JS callbacks belong to the scope that created them and are dead once it closes.

**`owned` contains no JS callbacks.** Each entry is `{reader, vd, width, height, logicalId, flags}` —
`ImageReader` and `VirtualDisplay` (Java), plus numbers. It satisfies that rule.

**The ROM allows one overlay per app.** Recorded in `service.js`: two `TYPE_APPLICATION_OVERLAY` windows both
come back `mForceHideNonSystemOverlayWindow=true`, `mPolicyVisibility=false`, `NOT_VISIBLE`.

**`createVirtualDisplay` honours the width and height it is given.** No orientation inference happens inside
it, so asking for a wide buffer yields a wide display.

**`preview <id>` currently discards the id.** The CLI sends `{"op":"preview","id":"12"}`; `handler.preview`
reads only `stop`, `width`, `height`, `dpi`, `package`, `activity`. The id is used solely by the panel
(`index.js`) to resolve a package name, so on the CLI path it has no effect at all.

## Goals / Non-Goals

**Goals**

- Size the overlay from a fraction of the physical screen, with optional absolute caps.
- Let the created display be born in the requested orientation.
- Make `preview <id>` mean what it says.
- Make display ownership process-wide, so any part of the app can see any display.
- Allow choosing among displays from inside one overlay window.

**Non-Goals**

- Showing several displays simultaneously in separate windows — the ROM forbids it.
- A grid of displays in one window. The user explicitly ruled this out; the chooser covers the need.
- Changing `ROTATES_WITH_CONTENT`. That flag lets content re-orient the display, which is a separate question
  and a separate risk; it is left as it is.
- Touching `screenops`, `clipboard` or the other capabilities.

## Decisions

### D1 — `owned` moves into `SingletonRegistry`, keyed once

`owned` and `byLogical` become accessors over a registry-stored object rather than module literals:

```
function ownedMap()   { return registryState("owned",   function () { return {}; }); }
function logicalMap() { return registryState("byLogical", function () { return {}; }); }
```

The stored object is created once per **process** and found again by every later load, which is exactly what
`ProotRuntime` does for its session state.

*Alternative considered:* teaching the service to re-create the display it wants to show (B2 in the
exploration). Rejected because it restarts the app living on that display, so "switch to display 2" would
restart whatever runs there — a visible regression for the operation being added.

*Alternative considered:* a socket between the two components. Rejected as unnecessary after the measurement
above: they share a process, so IPC would be a slower way to reach the same memory.

### D2 — Release is by creator, not by teardown

Today `onDestroy` releases everything in `owned` and clears it. Once `owned` is process-wide that would let one
context destroy displays another still needs.

The rule becomes: **whoever creates releases.** The panel releases a display when the user destroys it; the
preview service releases one it created when the preview stops. `onDestroy` no longer sweeps `owned`; it
releases only what that context itself still owns, tracked in a per-scope list of ids it created.

This is also what makes the "display survives its creator's context" requirement testable: the panel closing
must not remove a display the user asked to keep.

### D3 — Size: fraction first, absolute cap second

`attachOverlay` currently computes `maxW = dm.widthPixels * 0.55` with no parameter. The replacement:

```
maxW = scale * dm.widthPixels       // scale defaults to 0.55
maxH = scale * dm.heightPixels
if (maxWidth  is given) maxW = min(maxW, maxWidth)
if (maxHeight is given) maxH = min(maxH, maxHeight)
size = previewSize(cfgW, cfgH, maxW, maxH - barH)   // unchanged: aspect-preserving fit
```

`previewSize` is not touched. It already does the right thing — preserve aspect ratio inside a box — and the
only change is where the box comes from.

Fraction-of-**physical**-display is kept rather than fraction-of-previewed-display because the window floats
over the user's screen; 60% of a 4K virtual display would cover the entire phone.

### D4 — Orientation swaps before create; it does not rotate after

```
if (orientation === "landscape" && height > width)  swap(w, h)
if (orientation === "portrait"  && width  > height) swap(w, h)
```

*Alternative considered:* create, then `wm user-rotation lock 1`. Rejected for two reasons recorded in the
codebase: a rotation lock **outlives the display that set it** and applies to the next one (it once broke an
unrelated test's bounds assertion), and running `wm` from inside `create` throws an opaque
`ClassCastException`. Creation-time sizing has neither problem.

`rotate` stays available for changing a live display; that is a different operation with different semantics,
and the two do not need to agree on mechanism.

### D5 — The chooser lists what the app owns, from the shared map

The title bar label becomes a button. Pressing it lists `list`'s output — which after D1 is every display the
app owns, not just this scope's — and picking one sets `mDisplayId` and takes a frame immediately.

Switching does not destroy the window, and does not create anything: the frame source is
`frame(id)`, which after D1 can reach any owned display. Where the `ImageReader` is dry, `frame` already falls
back to `screencap`, so a display created by a different context still renders — at ~500 ms per frame instead
of near-zero, a cost the existing 1200 ms tick absorbs.

*Alternative considered:* a separate window per display. Forbidden by the ROM (one overlay per app), and
verified rather than assumed.

### D6 — `preview` honours `id`, and creates only when none is given

`handler.preview` reads `opts.id`; if present it is resolved against `owned` and passed to the service as
`preview_display`. The service then shows it directly. When the id is absent — or names a display that no
longer exists — the previous behaviour applies: create one, show it.

For a missing id the request **fails with a message naming it** rather than silently creating a substitute: a
window that quietly shows something else is worse than one that says it cannot find what was asked for.

## Risks / Trade-offs

**`ImageReader` across contexts.** It is Java-side, so it may be registered; but it is also a buffer tied to
the display that feeds it. If reading it from a different context misbehaves, `frame`'s existing `screencap`
fallback covers the display — slower, not broken. Worth measuring before assuming the reader path works.

**Lifecycle is the real cost.** D2 changes who cleans up. A display created and then forgotten by its creator
leaks until the process dies. The mitigation is that only two callers create displays (the panel and the
preview service) and both have an explicit "user asked for it to go" moment — but this is the part of the
change most likely to need iteration.

**`--scale` is a fraction of the physical display, which differs per device.** A user who likes 40% on a small
phone gets a much larger window in absolute terms on a tablet. That is inherent to the parameter and is why
`--max-width`/`--max-height` exist alongside it.

**The chooser makes the overlay taller.** Adding a control to the title bar costs vertical space, which the
size cap must account for. `previewSize` is already given `maxH - barH`, so the arithmetic exists; the bar's
height will grow slightly.

**One behaviour change that callers may notice.** `preview <id>` previously created a 720×1280 look-alike; it
will now show the named display. Anything that relied on the old behaviour — likely only the panel, which is
being updated in the same change — sees a different display.

### D7 — Resize is a handle, and the handle is a child of the window

The overlay grows a small drag handle at its bottom-right corner. It is a plain `View` added to the existing
`rootView`, with its own `OnTouchListener`.

*Alternative considered:* making the picture itself resizable when dragged near an edge. Rejected because the
picture already has a meaning for touch in both modes — drag the window, or inject into the display — and a
third meaning distinguished by proximity to an edge is exactly the ambiguity that makes an overlay feel
broken.

The handle receives touches before `rootView` does, because Android dispatches from child to parent, so the
existing whole-window drag listener does not need to change. This is the same lesson as the chooser: a parent
`OnTouchListener` that returns true swallows the gesture, so a new control must be a child rather than a
region of an existing one.

One degree of freedom is deliberate. The handle's horizontal delta sets a scale, and height follows from the
display's own ratio, so the picture cannot be distorted — which is what the requirement asks for and also
removes the question of what a non-proportional preview should look like.

### D8 — Geometry lives in one place

Three values have to move together whenever the window or the display changes shape:

```
mViewW / mViewH   the picture's on-screen size   (touch mapping, resize)
mDispW / mDispH   the display's size            (touch mapping, rotate, switch)
params.width/height and the picture's LayoutParams (resize, switch)
```

Resize changes the first and third; rotate and switch change the second and third. Writing those in three
places is how the `rotate` size bug happened in the first place, so both new features go through one
`applyGeometry()` that sets all of them from `(dispW, dispH, scaleOrSize)` and re-lays out the window.

### D9 — The orientation control reuses `wm user-rotation`, not create-time swapping

Measured during the spike: rotating a display with a running app left its **pid unchanged** (`29981` before and
after, both directions), the platform reported `cur=1280x720`, and `screencap` returned a 1280x720 frame. The
system pushed a configuration change to the activity record rather than relaunching it.

So the control calls the existing `rotate` op — the same one the CLI has — and does **not** destroy and
recreate the display. That is precisely the difference from `--orientation`, which sizes a *new* display at
creation time and is still the right tool for a preview that has not started yet.

The spike also found that `rotate` did not record the new size, which is why `list` could disagree with
`dumpsys`. That is fixed separately (it was a bug, not a feature); this control depends on the fix, because the
overlay re-derives its aspect ratio from the reported size.
