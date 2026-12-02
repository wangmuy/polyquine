// Home app: the launcher. Shows every app under files/polyapps as a grid of icon tiles; tapping
// one launches it. The list of names is fetched from native via Native.getSubApps().
//
// Long-running native operations (DSH extract/start) report completion through
// the generic global callback `onProgressDone(slotName, isSuccess, message)`.
// Each operation owns an independent loading slot with its own overlay.

/**
 * The letter shown on an app's tile.
 *
 * Bundled apps have no icon resource: their zips hold JS, a manifest and sometimes a dex, and
 * nothing in the packaging pipeline renders a drawable. The initial is therefore the identity —
 * it is derived, so a new app needs no asset to look like it belongs.
 */
function iconLetter(name) {
    const s = String(name || '?');
    return s.length > 0 ? s.substring(0, 1).toUpperCase() : '?';
}

/**
 * A stable colour per app name.
 *
 * A hash rather than a lookup table: a table would need a new entry for every app an agent adds,
 * and would fall back to one colour for anything unnamed. Hashing means two apps differ without
 * anyone maintaining anything, and the same app always looks the same.
 *
 * The palette is fixed (rather than a raw hash colour) so every tile stays dark enough for white
 * text on it — a hash straight into RGB regularly produces pale tiles that make the initial
 * unreadable.
 */
const ICON_COLORS = [
    '#4C8DFF', '#7C5CE6', '#E0605E', '#2FA37C',
    '#E08A2C', '#3AA6C4', '#C2549B', '#5A6B7C',
];

function iconColor(name) {
    const s = String(name || '');
    let h = 0;
    for (let i = 0; i < s.length; i++) {
        // Classic 31-multiplier hash; the modulo is applied once at the end so the low bits of
        // every character contribute, which a per-step modulo would bias away.
        h = (h * 31 + s.charCodeAt(i)) | 0;
    }
    return ICON_COLORS[Math.abs(h) % ICON_COLORS.length];
}

class RootView extends View {
    constructor() {
        super();

        this.slots = {}; // slotName -> { overlay, text, active }
        // Which slots show a live log panel (vs a simple spinner card).
        this.slotConfig = {

            'dshStart': { withLog: true },
        };

        this.style = {
            width: '100%',
            height: '100%',
            backgroundColor: '#F5F6FA',
            flexDirection: 'column',
        };

        // No title bar.
        //
        // A full-width blue "Polyquine" strip above a grid of app icons is the heading of a page
        // inside an app, not of a home screen — a phone's launcher does not name itself at the top.
        // The window is already titled by the system (recents, task switcher), so this was the same
        // word twice. The grid moving up also gives back the vertical space the strip took.

        // No pinned launcher row.
        //
        // dsh used to be special-cased here ("DeepSeek Harness" + a "Start DSH" button
        // above the list) because it had no `index.js` and therefore did not appear in
        // `getSubApps()`. That made one app look like a launcher feature: it could not
        // be updated or backed up like the others, and it was the only app with a
        // differently-shaped button. It now ships an `index.js`, so it renders in the
        // list below like every other app — see `hummerapp-src/dsh/index.js`.
        this.rebuildGrid();

        this.buildUpdateDialog();
    }

    /**
     * Build (or rebuild) the app grid from a live scan of `files/polyapps`.
     *
     * Called from `constructor` and from the `onHomeResumed` hook (see the global function of that name at the
     * bottom of this file). It is a method rather than inline constructor code because the grid is the one part of
     * this page that can go stale while the page is alive: apps are plain directories, so an agent can add or
     * delete one without touching the APK, and until this existed the only way to see the change was to destroy
     * the Activity.
     *
     * Rebuilding **removes** the previous scroller instead of appending a second one — `HummerRegister$$hummer_component`
     * defines `appendChild` / `removeChild` / `removeAll` over `invoke('View', …)`, so this is supported. Without the
     * removal each resume would stack another grid on top of the last.
     *
     * The loading panels are unaffected: their overlays are children of `this`, not of the scroller.
     */
    rebuildGrid() {
        // Drop the previous scroller before building a new one.
        //
        // `removeChild` on something that is not a child is harmless, so the first call from the constructor needs
        // no special case; `this.scroller` starts undefined, which also skips this branch.
        if (this.scroller) {
            this.removeChild(this.scroller);
            this.scroller = null;
        }

        // Scrollable grid container.
        //
        // `paddingTop` is larger than the other sides because the window draws edge to edge: the old title strip
        // happened to separate the first row from the status bar, and removing it left the tiles underneath the
        // clock.
        let scroller = new Scroller();
        scroller.style = {
            width: '100%',
            flexGrow: 1,
            flexDirection: 'column',
            paddingLeft: 16,
            paddingRight: 16,
            paddingBottom: 16,
            paddingTop: 40,
        };
        this.appendChild(scroller);
        this.scroller = scroller;

        let names = [];
        try {
            let result = Native.getSubApps();
            if (result != null) {
                if (Array.isArray(result)) {
                    names = result;
                } else if (typeof result === 'string') {
                    names = [result];
                }
            }
        } catch (e) {
            console.log('getSubApps error: ' + e);
        }

        // Pending updates, keyed by name. `getSubApps` deliberately excludes `home`, so the
        // launcher's own pending update would otherwise be invisible — and that is the one case
        // where stale code is most confusing, because the page being displayed is itself the
        // thing with an update. So `home` is appended as a row when it has one.
        let updatesByName = {};
        try {
            let list = Native.listUpdates();
            for (let i = 0; i < list.length; i++) {
                updatesByName[list[i].name] = list[i];
            }
            if (updatesByName['home'] && names.indexOf('home') < 0) {
                names = ['home'].concat(names);
            }
        } catch (e) {
            console.log('listUpdates error: ' + e);
        }

        if (names.length === 0) {
            let empty = new Text();
            empty.text = "No apps found under files/polyapps";
            empty.style = {
                width: '100%',
                fontSize: 16,
                color: '#999999',
                textAlign: 'center',
                marginTop: 40,
            };
            scroller.appendChild(empty);
        } else {
            // A launcher grid, not a list of rows.
            //
            // Each app is one cell: a rounded icon tile with the app's initial, then its name
            // underneath. Rows with a Load button per line read as a settings screen; this reads
            // as a home screen, which is what this page is.
            //
            // The tile is drawn, not loaded: a bundled app has no icon resource of its own — the
            // zips carry JS, a manifest, and (for some) a dex, and nothing in the pipeline produces
            // a drawable. So the initial plus a colour derived from the name is the identity. The
            // colour is a hash of the name, which means it is stable across launches and different
            // between apps without anything having to be maintained.
            let grid = new View();
            grid.style = {
                width: '100%',
                flexDirection: 'row',
                flexWrap: 'wrap',
                justifyContent: 'flex-start',
            };
            scroller.appendChild(grid);

            names.forEach((name) => {
                let cell = new View();
                cell.style = {
                    // Four per row: 25% each, with the gaps taken out of the cell padding so the
                    // columns line up without a gap-specific style the layout may not support.
                    width: '25%',
                    paddingLeft: 6,
                    paddingRight: 6,
                    marginBottom: 20,
                    alignItems: 'center',
                };

                let tile = new View();
                tile.style = {
                    width: 60,
                    height: 60,
                    borderRadius: 16,
                    backgroundColor: iconColor(name),
                    alignItems: 'center',
                    justifyContent: 'center',
                };

                let initial = new Text();
                initial.text = iconLetter(name);
                initial.style = {
                    fontSize: 26,
                    fontWeight: 'bold',
                    color: '#FFFFFF',
                    textAlign: 'center',
                };
                tile.appendChild(initial);
                cell.appendChild(tile);

                let nameText = new Text();
                nameText.text = name;
                nameText.style = {
                    width: '100%',
                    marginTop: 6,
                    fontSize: 12,
                    color: '#333333',
                    textAlign: 'center',
                };
                // A long name would otherwise widen the cell and break the column: clip it here
                // rather than relying on the text view's own overflow behaviour, which differs
                // between engines.
                nameText.text = name.length > 12 ? name.substring(0, 11) + '…' : name;
                cell.appendChild(nameText);

                // Tapping the cell launches the app. `home` is the exception: "loading" home from
                // home re-enters this page, which is not what a home icon means, so its cell only
                // reports an update when there is one.
                //
                // When an update is pending, the tap opens the update dialog instead of launching.
                // That ordering is deliberate: launching a stale copy is the more expensive
                // mistake, and the dialog's first choice is still "just open it".
                //
                // The listener goes on `cell`, not on `tile`. The tile is only the 60x60 icon, so a
                // listener there left the app name below it inert — tapping the label, which is the
                // larger and more obvious target, did nothing. `cell` contains both, so the whole
                // column is the hit area. `pressed` stays on the tile so the highlight still marks
                // the icon rather than lighting up the entire cell.
                const update = updatesByName[name];
                if (name !== 'home' || update) {
                    tile.pressed = { backgroundColor: '#00000022' };
                    cell.pressed = { backgroundColor: '#00000010' };
                    cell.addEventListener('tap', () => {
                        if (update) {
                            this.showUpdateDialog(name, update.modified);
                        } else {
                            Native.loadSubApp(name);
                        }
                    });
                }

                // The update marker rides on the tile as a dot rather than a second button: a
                // grid cell has no room for a labelled button, and a rebuild touches every app at
                // once, so a per-cell button was never the right affordance anyway.
                //
                // Absolutely positioned over the cell, not offset with a negative margin: measured,
                // a negative `marginTop` here did not draw at all (scanning the rendered row for
                // the dot colour found nothing), while `position: 'absolute'` is already proven in
                // this file by the loading overlay. The cell needs `position: 'relative'` for the
                // dot to be placed against it rather than the page.
                if (update) {
                    cell.style.position = 'relative';

                    let dot = new View();
                    dot.style = {
                        position: 'absolute',
                        width: 12,
                        height: 12,
                        borderRadius: 6,
                        backgroundColor: update.modified ? '#E8A33D' : '#5E7CE2',
                        // The tile is centred in the cell, so the dot is placed from the cell's
                        // right edge at roughly the tile's top-right corner.
                        right: 14,
                        top: 2,
                    };
                    cell.appendChild(dot);
                }

                grid.appendChild(cell);
            });
        }
    }


    /**
     * The update confirmation dialog, built once and shown/hidden by style.
     *
     * Built up front rather than on demand because Hummer needs the subtree to exist before it
     * can be displayed, and because two of the three answers only close the dialog — creating it
     * per open would leave listeners pointing at whatever target was current back then.
     */
    buildUpdateDialog() {
        this.updateTarget = '';

        let dialog = new View();
        dialog.style = this.overlayStyle('none');
        this.appendChild(dialog);
        this.updateDialog = dialog;

        let card = new View();
        card.style = {
            width: '86%',
            backgroundColor: '#FFFFFF',
            borderRadius: 12,
            padding: 20,
            flexDirection: 'column',
        };
        dialog.appendChild(card);

        let title = new Text();
        title.text = "";
        title.style = {
            width: '100%',
            fontSize: 17,
            fontWeight: 'bold',
            color: '#333333',
        };
        card.appendChild(title);
        this.updateDialogTitle = title;

        let hint = new Text();
        hint.text = "";
        hint.style = {
            width: '100%',
            fontSize: 13,
            color: '#777777',
            marginTop: 8,
            marginBottom: 16,
        };
        card.appendChild(hint);
        this.updateDialogHint = hint;

        const makeChoice = (label, bg, onTap) => {
            let b = new Button();
            b.text = label;
            b.style = {
                width: '100%',
                height: 44,
                backgroundColor: bg,
                color: '#FFFFFF',
                fontSize: 15,
                textAlign: 'center',
                borderRadius: 8,
                marginTop: 8,
            };
            b.pressed = { backgroundColor: '#3F5BB5', color: '#FFFFFF' };
            b.addEventListener('tap', onTap);
            card.appendChild(b);
            return b;
        };

        // Backup first: the non-destructive option should be the one a rushed tap hits.
        this.updateDialogChoiceBackup =
            makeChoice("Backup & update", '#5E7CE2', () => this.applyUpdate('backup'));
        this.updateDialogChoiceOverwrite =
            makeChoice("Overwrite", '#E8A33D', () => this.applyUpdate('overwrite'));
        this.updateDialogChoiceCancel =
            makeChoice("Cancel", '#9AA0A6', () => this.hideUpdateDialog());
    }

    /**
     * Ask what to do about a pending update, then apply it.
     *
     * The dialog exists because the two cases are genuinely different and the app cannot pick
     * for the user: overwriting a tree that was edited destroys that work, while backing it up
     * costs disk. Rather than guess, four explicit choices are offered — and `Cancel` is one of
     * them, because "not now" is the common answer after a rebuild that touched every app.
     *
     * [modified] comes from the `.content` marker and only changes the wording: the choice still
     * has to be offered in the unmodified case, since the user may simply want to keep the
     * current version.
     */
    showUpdateDialog(name, modified) {
        this.updateTarget = name;
        this.updateDialogTitle.text = modified
            ? ("Update '" + name + "'? Its files were edited.")
            : ("Update '" + name + "'?");
        this.updateDialogHint.text = modified
            ? "Backup keeps your changes beside the app; Overwrite discards them."
            : "Nothing here was edited; either choice gives the same result.";
        this.updateDialog.style = this.overlayStyle('flex');
    }

    /**
     * Apply the pending update for the app the dialog is about.
     *
     * The handlers are bound once in the constructor and read [updateTarget] here, rather than
     * being reassigned per open: Hummer components expose events through `addEventListener`, and
     * there is no per-instance callback property to overwrite.
     */
    applyUpdate(mode) {
        const name = this.updateTarget;
        this.updateTarget = '';
        this.hideUpdateDialog();
        if (!name) return;
        let result = null;
        try {
            result = Native.applyUpdate(name, mode);
        } catch (e) {
            console.log('applyUpdate error: ' + e);
        }
        // Re-render either way: the row's Update button must disappear once the update is
        // applied, and if `home` itself changed, the running page is now stale.
        if (result && result.reloadHome) {
            Hummer.render(new RootView());
        } else {
            Hummer.render(new RootView());
        }
    }

    hideUpdateDialog() {
        this.updateDialog.style = this.overlayStyle('none');
    }

    /**
     * Build the full style object for a loading overlay, parameterized by its
     * display state. Hummer only applies a style change when the whole `style`
     * object is reassigned (the style setter calls Native `setStyle`); mutating
     * `overlay.style.display` directly does nothing, so we rebuild the object.
     */
    overlayStyle(display) {
        return {
            position: 'absolute',
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            justifyContent: 'center',
            alignItems: 'center',
            backgroundColor: '#00000040',
            display: display,
        };
    }

    /**
     * Create an independent full-screen loading overlay for a slot. Each slot
     * gets its own overlay so different operations can be shown/hidden
     * independently.
     *
     * @param withLog When true, the panel includes a scrollable log area (used
     *                by the DSH start slot to stream sandbox output); otherwise
     *                it is a compact spinner card.
     */
    createSlotOverlay(withLog) {
        let overlay = new View();
        overlay.style = this.overlayStyle('none');

        let card = new View();
        card.style = withLog ? {
            width: '90%',
            height: '80%',
            flexDirection: 'column',
            backgroundColor: '#FFFFFF',
            borderRadius: 12,
            padding: 16,
        } : {
            width: 200,
            height: 140,
            flexDirection: 'column',
            justifyContent: 'center',
            alignItems: 'center',
            backgroundColor: '#FFFFFF',
            borderRadius: 12,
        };

        // Header: spinner + message text.
        let header = new View();
        header.style = withLog ? {
            width: '100%',
            height: 48,
            flexDirection: 'row',
            alignItems: 'center',
        } : {
            width: '100%',
            flexDirection: 'column',
            alignItems: 'center',
        };

        let spinner = new Loading();
        spinner.style = {
            width: 32,
            height: 32,
        };
        header.appendChild(spinner);

        let text = new Text();
        text.text = "";
        text.style = withLog ? {
            flexGrow: 1,
            fontSize: 14,
            color: '#333333',
            marginLeft: 12,
            textAlign: 'left',
        } : {
            width: '100%',
            fontSize: 14,
            color: '#666666',
            textAlign: 'center',
            marginTop: 12,
            paddingLeft: 12,
            paddingRight: 12,
        };
        header.appendChild(text);

        card.appendChild(header);

        // Log area (only for withLog slots).
        let logScroller = null;
        let logText = null;
        if (withLog) {
            logScroller = new Scroller();
            logScroller.style = {
                width: '100%',
                flexGrow: 1,
                backgroundColor: '#F5F6FA',
                borderRadius: 6,
                padding: 8,
                marginTop: 12,
            };

            logText = new Text();
            logText.text = "";
            logText.style = {
                width: '100%',
                fontSize: 11,
                color: '#444444',
                lineSpacingMulti: 1.2,
            };
            logScroller.appendChild(logText);
            card.appendChild(logScroller);
        }

        overlay.appendChild(card);
        this.appendChild(overlay);

        return { overlay: overlay, text: text, logScroller: logScroller, logText: logText, logLines: [] };
    }

    /** Lazily create and return the slot state for a slot name. */
    getSlot(slotName) {
        if (!this.slots[slotName]) {
            const config = this.slotConfig[slotName] || { withLog: false };
            const slot = this.createSlotOverlay(config.withLog);
            slot.active = false;
            this.slots[slotName] = slot;
        }
        return this.slots[slotName];
    }

    showLoading(slotName, message) {
        const slot = this.getSlot(slotName);
        slot.active = true;
        slot.text.text = message || "";
        // Reset any previous log content.
        if (slot.logText) {
            slot.logLines = [];
            slot.logText.text = "";
        }
        // Reassign the whole style object to trigger Native setStyle.
        slot.overlay.style = this.overlayStyle('flex');
    }

    hideLoading(slotName) {
        const slot = this.slots[slotName];
        if (!slot) return;
        slot.active = false;
        slot.overlay.style = this.overlayStyle('none');
    }

    isSlotActive(slotName) {
        const slot = this.slots[slotName];
        return !!slot && slot.active;
    }

    /**
     * Append a line to a slot's log area (no-op for slots without a log panel).
     * Keeps at most 200 lines and scrolls to the bottom.
     */
    appendLog(slotName, line) {
        const slot = this.getSlot(slotName);
        if (!slot.logText) return;
        slot.logLines.push(line);
        while (slot.logLines.length > 200) {
            slot.logLines.shift();
        }
        slot.logText.text = slot.logLines.join('\n');
        // Defer + throttle scrolling: the text change is laid out asynchronously,
        // so an immediate scrollToBottom would scroll to the previous content
        // height. Coalesce rapid appends into a single scroll shortly after the
        // last line lands.
        this.scheduleScrollToBottom(slot);
    }

    /** Scroll a slot's log panel to the bottom after its content re-layouts. */
    scheduleScrollToBottom(slot) {
        if (!slot.logScroller) return;
        if (slot.scrollTimer) {
            clearTimeout(slot.scrollTimer);
        }
        const scroller = slot.logScroller;
        slot.scrollTimer = setTimeout(() => {
            slot.scrollTimer = null;
            scroller.scrollToBottom();
        }, 30);
    }

    /** Generic completion callback, routed by slot name. */
    onProgressDone(slotName, isSuccess, message) {
        this.hideLoading(slotName);
        if (message) {
            Toast.show(message);
        }
    }
}

let rootView = new RootView();
Hummer.render(rootView);


// The launcher is visible again — rebuild the grid.
//
// Called by `HummerPageActivity.onResume` through `invokePageFunction`. It has to be a top-level function in this
// file because that is how `RhinoHummerPageComponent` reaches the page by name.
//
// **Why this is needed**: the grid comes from `Native.getSubApps()`, a live directory scan, but nothing re-asked it.
// Apps are plain directories under `files/polyapps`, so an agent can add or delete one at any time without touching
// the APK — and the launcher kept showing whatever existed when it first rendered. Measured before this hook:
// created `/root/polyapps/resumetest`, returned from a child app with BACK, pid unchanged, grid still showed 14
// apps; only `force-stop` + relaunch made it 15.
//
// **What it deliberately does not do**: re-run the page. That would reset the scroll position and wipe the live
// loading panels, which are exactly what a user notices coming back from a child app. Only the grid is rebuilt, and
// `rebuildGrid()` removes the old scroller itself, so repeated resumes do not stack grids.
function onHomeResumed() {
    if (rootView) {
        rootView.rebuildGrid();
    }
}


// Native calls this global function when a long-running operation starts, so
// the loading overlay shows even when the operation is initiated from native
// (e.g. an app shortcut) rather than a JS button tap.
function onProgressStart(slotName, message) {
    if (rootView) {
        rootView.showLoading(slotName, message);
    }
}

// Native calls this global function to stream a log line into a slot's panel.
function onProgressLog(slotName, line) {
    if (rootView) {
        rootView.appendLog(slotName, line);
    }
}

// Native calls this global function when a long-running operation completes.
function onProgressDone(slotName, isSuccess, message) {
    if (rootView) {
        rootView.onProgressDone(slotName, isSuccess, message);
    }
}

