// File manager app - file explorer home (index.js).
// Browses the app's files/ directory. Tapping a directory enters it, tapping a
// text file opens it in edit.js.
//
// Long-press opens a context menu for **both** files and directories:
//   - a text file   -> Edit, Export
//   - a binary file -> Export
//   - a directory   -> Export (copies the whole tree to a SAF destination)
// Export goes through `FileTransfer` in lib/ so the file and directory cases share one
// implementation; see page.js for the SAF half.
// An Import button at the top opens SAF to pull a file from /sdcard into files/.

class RootView extends View {
    constructor() {
        super();

        // Starting directory. `native_initialPath` reads an optional `extra_initial_path` from the launch Intent
        // and returns it relative to `filesDir`; `''` means `filesDir` itself, which is the pre-existing
        // behaviour for every launch that does not pass the extra.
        //
        // Guarded because the function is a page bridge and may be absent on an assets fallback load, where the
        // page's own `page.js` was not evaluated.
        let initial = '';
        try {
            if (typeof Native !== 'undefined' && Native.initialPath) initial = Native.initialPath();
        } catch (e) {
            initial = '';
        }
        this.currentDir = typeof initial === 'string' ? initial : '';
        this.longPressedPath = null;
        this.importMode = false;
        this.pendingImportName = '';

        this.style = {
            width: '100%',
            height: '100%',
            backgroundColor: '#F5F6FA',
            flexDirection: 'column',
        };

        // Toolbar
        let toolbar = new View();
        toolbar.style = {
            width: '100%',
            height: 56,
            flexDirection: 'row',
            alignItems: 'center',
            backgroundColor: '#00B4FF',
            paddingLeft: 8,
            paddingRight: 8,
        };
        this.appendChild(toolbar);

        let upBtn = new Button();
        upBtn.text = "Up";
        upBtn.style = {
            width: 56,
            height: 40,
            backgroundColor: '#0088CC',
            color: '#FFFFFF',
            fontSize: 14,
            textAlign: 'center',
            borderRadius: 6,
        };
        upBtn.pressed = { backgroundColor: '#006699', color: '#FFFFFF' };
        upBtn.addEventListener('tap', () => this.goUp());
        toolbar.appendChild(upBtn);

        this.pathText = new Text();
        this.pathText.text = "/";
        this.pathText.style = {
            flexGrow: 1,
            fontSize: 14,
            color: '#FFFFFF',
            textAlign: 'center',
            textOverflow: 'ellipsis',
        };
        toolbar.appendChild(this.pathText);

        // Two import buttons rather than one: a file and a directory need different SAF
        // actions (`OPEN_DOCUMENT` vs `OPEN_DOCUMENT_TREE`), and folding them behind a single
        // button would mean guessing which the user wanted.
        let importFileBtn = new Button();
        importFileBtn.text = "Imp.F";
        importFileBtn.style = {
            width: 64,
            height: 40,
            backgroundColor: '#0088CC',
            color: '#FFFFFF',
            fontSize: 13,
            textAlign: 'center',
            borderRadius: 6,
        };
        importFileBtn.pressed = { backgroundColor: '#006699', color: '#FFFFFF' };
        importFileBtn.addEventListener('tap', () => {
            Native.importFile();
        });
        toolbar.appendChild(importFileBtn);

        let importDirBtn = new Button();
        importDirBtn.text = "Imp.D";
        importDirBtn.style = {
            width: 64,
            height: 40,
            marginLeft: 4,
            backgroundColor: '#0088CC',
            color: '#FFFFFF',
            fontSize: 13,
            textAlign: 'center',
            borderRadius: 6,
        };
        importDirBtn.pressed = { backgroundColor: '#006699', color: '#FFFFFF' };
        importDirBtn.addEventListener('tap', () => {
            Native.importDirectory();
        });
        toolbar.appendChild(importDirBtn);

        // Import-mode banner (shown while picking a destination directory).
        this.importBanner = new View();
        this.importBanner.style = {
            width: '100%',
            flexDirection: 'row',
            alignItems: 'center',
            backgroundColor: '#FFF3CD',
            paddingLeft: 12,
            paddingRight: 12,
            display: 'none',
        };
        this.importBannerText = new Text();
        this.importBannerText.text = "";
        this.importBannerText.style = {
            flexGrow: 1,
            fontSize: 13,
            color: '#8A6D3B',
            paddingTop: 8,
            paddingBottom: 8,
        };
        this.importBanner.appendChild(this.importBannerText);
        this.importBanner.addEventListener('tap', () => {
            if (this.importMode) {
                // Import into the current directory.
                Native.importTo(this.currentDir);
                this.endImportMode();
                this.renderDir(this.currentDir);
            }
        });
        this.appendChild(this.importBanner);

        // File list
        this.listScroller = new Scroller();
        this.listScroller.style = {
            width: '100%',
            flexGrow: 1,
            flexDirection: 'column',
            padding: 12,
        };
        this.appendChild(this.listScroller);

        // Context menu (hidden by default; shown on long-press of a file).
        this.buildContextMenu();

        this.renderDir(this.currentDir);
    }

    /**
     * The long-press menu. One overlay, two shapes.
     *
     * A file and a directory do not offer the same actions, and showing a greyed-out "Edit" for
     * a directory (or for a binary file) is worse than not showing it: the user has to guess
     * why it does nothing. So the buttons are built once and then *shown or hidden* per target,
     * which is also why `Edit` is not just disabled for non-text files.
     */
    buildContextMenu() {
        this.menuOverlay = new View();
        this.menuOverlay.style = {
            position: 'absolute',
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            justifyContent: 'center',
            alignItems: 'center',
            backgroundColor: '#00000040',
            display: 'none',
        };

        let menuCard = new View();
        menuCard.style = {
            width: 260,
            flexDirection: 'column',
            backgroundColor: '#FFFFFF',
            borderRadius: 12,
            padding: 12,
        };

        this.menuTitle = new Text();
        this.menuTitle.text = "";
        this.menuTitle.style = {
            width: '100%',
            fontSize: 15,
            fontWeight: 'bold',
            color: '#333333',
            textAlign: 'center',
            marginBottom: 12,
        };
        menuCard.appendChild(this.menuTitle);

        this.menuEditBtn = new Button();
        this.menuEditBtn.text = "Edit";
        this.menuEditBtn.style = this.menuButtonStyle('#00B4FF');
        this.menuEditBtn.addEventListener('tap', () => {
            let path = this.longPressedPath;
            this.hideMenu();
            if (path) this.openEditPage(path);
        });
        menuCard.appendChild(this.menuEditBtn);

        this.menuExportBtn = new Button();
        this.menuExportBtn.text = "Export";
        this.menuExportBtn.style = this.menuButtonStyle('#FF9F0A');
        this.menuExportBtn.addEventListener('tap', () => {
            let path = this.longPressedPath;
            this.hideMenu();
            if (path) Native.exportFile(path);
        });
        menuCard.appendChild(this.menuExportBtn);

        // Copy the **absolute** path, not the filesDir-relative one this page uses
        // internally: the clipboard is read by other apps and by a terminal, where a
        // relative path means nothing.
        this.menuCopyPathBtn = new Button();
        this.menuCopyPathBtn.text = "Copy path";
        this.menuCopyPathBtn.style = this.menuButtonStyle('#5E7CE2');
        this.menuCopyPathBtn.addEventListener('tap', () => {
            let path = this.longPressedPath;
            this.hideMenu();
            if (path) Native.copyPath(path);
        });
        menuCard.appendChild(this.menuCopyPathBtn);

        let cancelBtn = new Button();
        cancelBtn.text = "Cancel";
        cancelBtn.style = this.menuButtonStyle('#999999');
        cancelBtn.addEventListener('tap', () => this.hideMenu());
        menuCard.appendChild(cancelBtn);

        this.menuOverlay.appendChild(menuCard);
        this.appendChild(this.menuOverlay);
    }

    menuButtonStyle(color) {
        return {
            width: '100%',
            height: 44,
            marginBottom: 8,
            backgroundColor: color,
            color: '#FFFFFF',
            fontSize: 15,
            textAlign: 'center',
            borderRadius: 6,
        };
    }

    /**
     * Show the menu for [entry]: Edit only for text files, Export always (files and folders).
     *
     * `display` has to be reassigned as a whole style object — Hummer only forwards `setStyle`
     * when the object is replaced, and mutating `style.display` does nothing.
     */
    showMenu(entry) {
        this.longPressedPath = entry.path;
        this.menuTitle.text = entry.name;

        let canEdit = !entry.isDir && Native.isTextFile(entry.path);
        this.menuEditBtn.style = Object.assign({}, this.menuButtonStyle('#00B4FF'),
                { display: canEdit ? 'flex' : 'none' });

        this.menuOverlay.style = Object.assign({}, this.menuOverlay.style, { display: 'flex' });
    }

    hideMenu() {
        this.longPressedPath = null;
        this.menuOverlay.style = Object.assign({}, this.menuOverlay.style, { display: 'none' });
    }

    openEditPage(path) {
        let pageInfo = {
            url: './edit.js',
            animated: true,
            params: { path: path },
        };
        Navigator.openPage(pageInfo, () => {
            // After returning from the editor, refresh the listing.
            this.renderDir(this.currentDir);
        });
    }

    renderDir(dir) {
        this.currentDir = dir;
        this.pathText.text = "/" + dir;
        this.listScroller.removeAll();

        let entries = Native.listFiles(dir);
        if (entries === null || entries === undefined) {
            this.showEmpty("Cannot list directory: " + dir);
            return;
        }
        if (entries.length === 0) {
            this.showEmpty("(empty directory)");
            return;
        }

        entries.forEach((entry) => {
            let row = new View();
            row.style = {
                width: '100%',
                height: 56,
                flexDirection: 'row',
                alignItems: 'center',
                backgroundColor: '#FFFFFF',
                borderRadius: 8,
                marginBottom: 8,
                paddingLeft: 16,
                paddingRight: 16,
            };

            let nameText = new Text();
            nameText.text = entry.isDir ? "📁 " + entry.name : "📄 " + entry.name;
            nameText.style = {
                flexGrow: 1,
                fontSize: 16,
                color: '#333333',
                textOverflow: 'ellipsis',
            };
            row.appendChild(nameText);

            row.addEventListener('tap', () => {
                if (this.importMode) {
                    // Picking a destination directory: only directories are selectable.
                    if (entry.isDir) {
                        Native.importTo(entry.path);
                        this.endImportMode();
                        this.renderDir(this.currentDir);
                    }
                    return;
                }
                if (entry.isDir) {
                    this.renderDir(entry.path);
                } else if (Native.isTextFile(entry.path)) {
                    this.openEditPage(entry.path);
                } else {
                    Toast.show("Not an editable text file");
                }
            });

            // Long-press works on **both** files and directories: a folder needs export at
            // least as much as a file does, and it is the only way to get a whole app
            // directory off the device.
            row.addEventListener('longPress', () => {
                this.showMenu(entry);
            });

            this.listScroller.appendChild(row);
        });
    }

    showEmpty(msg) {
        let empty = new Text();
        empty.text = msg;
        empty.style = {
            width: '100%',
            fontSize: 15,
            color: '#999999',
            textAlign: 'center',
            marginTop: 40,
        };
        this.listScroller.appendChild(empty);
    }

    goUp() {
        if (!this.currentDir) {
            return;
        }
        let idx = this.currentDir.lastIndexOf('/');
        let parent = idx < 0 ? '' : this.currentDir.substring(0, idx);
        this.renderDir(parent);
    }

    startImportMode(name) {
        this.importMode = true;
        this.pendingImportName = name;
        this.importBannerText.text = "Importing '" + name
            + "' — tap a directory, or tap here for the current one (/"
            + (this.currentDir || '') + ")";
        this.importBanner.style = Object.assign({}, this.importBanner.style, { display: 'flex' });
    }

    endImportMode() {
        this.importMode = false;
        this.pendingImportName = '';
        this.importBanner.style = Object.assign({}, this.importBanner.style, { display: 'none' });
    }
}

let rootView = new RootView();
Hummer.render(rootView);

// Native calls this when SAF has picked something to import; enter destination-pick mode.
function onImportPicked(name) {
    if (rootView) {
        rootView.startImportMode(name);
    }
}

/** Called from `page.js` when the import finished (or was cancelled). */
function onImportFinished(message) {
    if (rootView) {
        rootView.endImportMode();
        rootView.renderDir(rootView.currentDir);
    }
}

function onImportCancelled() {
    if (rootView) {
        rootView.endImportMode();
    }
}

/**
 * Called from `page.js` once an export has finished.
 *
 * The two scripts run in different engines (this one in Hummer, `page.js` in Rhino), so it
 * cannot reach `rootView` directly; it calls back by name instead. Refreshing matters because
 * the toast is brief and the listing is what the user is looking at.
 */
function onExportFinished(path) {
    if (rootView) {
        rootView.renderDir(rootView.currentDir);
    }
}
