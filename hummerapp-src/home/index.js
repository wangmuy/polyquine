// Home app: lists all apps under files/polyapps and shows a "Load" button
// for each. The list of names is fetched from native via Native.getSubApps().
//
// Long-running native operations (DSH extract/start) report completion through
// the generic global callback `onProgressDone(slotName, isSuccess, message)`.
// Each operation owns an independent loading slot with its own overlay.

class RootView extends View {
    constructor() {
        super();

        this.slots = {}; // slotName -> { overlay, text, active }
        // Which slots show a live log panel (vs a simple spinner card).
        this.slotConfig = {
            'dshExtract': { withLog: false },
            'dshStart': { withLog: true },
        };

        this.style = {
            width: '100%',
            height: '100%',
            backgroundColor: '#F5F6FA',
            flexDirection: 'column',
        };

        // Title bar
        let title = new Text();
        title.text = "Polyquine";
        title.style = {
            width: '100%',
            fontSize: 22,
            fontWeight: 'bold',
            color: '#FFFFFF',
            textAlign: 'center',
            paddingTop: 20,
            paddingBottom: 20,
            backgroundColor: '#00B4FF',
        };
        this.appendChild(title);

        // DeepSeek Harness launcher: boot dsh inside the bundled proot+Linux
        // sandbox, then open its web UI once it is listening on 127.0.0.1:3080.
        let dshRow = new View();
        dshRow.style = {
            width: '100%',
            height: 64,
            flexDirection: 'row',
            alignItems: 'center',
            backgroundColor: '#FFFFFF',
            paddingLeft: 12,
            paddingRight: 12,
            marginTop: 12,
        };
        this.appendChild(dshRow);

        let dshLabel = new Text();
        dshLabel.text = "DeepSeek Harness";
        dshLabel.style = {
            flexGrow: 1,
            fontSize: 16,
            color: '#333333',
        };
        dshRow.appendChild(dshLabel);

        let extractDshBtn = new Button();
        extractDshBtn.text = 'Extract';
        extractDshBtn.style = {
            width: 90,
            height: 44,
            marginRight: 8,
            backgroundColor: '#00B4FF',
            color: '#FFFFFF',
            fontSize: 15,
            textAlign: 'center',
            borderRadius: 6,
        };
        extractDshBtn.pressed = {
            backgroundColor: '#0088CC',
            color: '#FFFFFF',
        };
        extractDshBtn.addEventListener('tap', () => {
            Native.extractDsh();
        });
        dshRow.appendChild(extractDshBtn);

        let startDshBtn = new Button();
        startDshBtn.text = 'Start DSH';
        startDshBtn.style = {
            width: 120,
            height: 44,
            backgroundColor: '#00B4FF',
            color: '#FFFFFF',
            fontSize: 15,
            textAlign: 'center',
            borderRadius: 6,
        };
        startDshBtn.pressed = {
            backgroundColor: '#0088CC',
            color: '#FFFFFF',
        };
        startDshBtn.addEventListener('tap', () => {
            Native.startDsh();
        });
        dshRow.appendChild(startDshBtn);

        // Scrollable list container
        let scroller = new Scroller();
        scroller.style = {
            width: '100%',
            flexGrow: 1,
            flexDirection: 'column',
            padding: 16,
        };
        this.appendChild(scroller);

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
            names.forEach((name) => {
                let row = new View();
                row.style = {
                    width: '100%',
                    height: 64,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    backgroundColor: '#FFFFFF',
                    borderRadius: 8,
                    marginBottom: 12,
                    paddingLeft: 16,
                    paddingRight: 16,
                };

                let nameText = new Text();
                nameText.text = name;
                nameText.style = {
                    fontSize: 18,
                    color: '#333333',
                    flexGrow: 1,
                };
                row.appendChild(nameText);

                let loadBtn = new Button();
                loadBtn.text = "Load";
                loadBtn.style = {
                    width: 80,
                    height: 40,
                    backgroundColor: '#00B4FF',
                    color: '#FFFFFF',
                    fontSize: 16,
                    textAlign: 'center',
                    borderRadius: 6,
                };
                loadBtn.pressed = {
                    backgroundColor: '#0088CC',
                    color: '#FFFFFF',
                };
                loadBtn.addEventListener('tap', () => {
                    Native.loadSubApp(name);
                });
                // No Load for the launcher's own row: "loading" home from home is the page
                // re-entering itself, which is not what the button means. It appears only to
                // carry an Update button.
                if (name !== 'home') {
                    row.appendChild(loadBtn);
                }

                // The Update button appears only when the bundled zip differs from what is
                // unpacked. It is deliberately *not* an automatic prompt: a rebuild touches
                // every app at once, and a modal per app would be unusable. The user comes here
                // when they want to update.
                const update = updatesByName[name];
                if (update) {
                    let updBtn = new Button();
                    // The marker says the extracted copy was edited, so the decision has
                    // consequences worth flagging before the dialog opens.
                    updBtn.text = update.modified ? "Update*" : "Update";
                    updBtn.style = {
                        width: 88,
                        height: 40,
                        marginLeft: 8,
                        backgroundColor: update.modified ? '#E8A33D' : '#5E7CE2',
                        color: '#FFFFFF',
                        fontSize: 15,
                        textAlign: 'center',
                        borderRadius: 6,
                    };
                    updBtn.pressed = {
                        backgroundColor: '#3F5BB5',
                        color: '#FFFFFF',
                    };
                    updBtn.addEventListener('tap', () => {
                        this.showUpdateDialog(name, update.modified);
                    });
                    row.appendChild(updBtn);
                }

                scroller.appendChild(row);
            });
        }

        this.buildUpdateDialog();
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

