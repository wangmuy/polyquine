// File manager app - file explorer home (index.js).
// Browses the app's files/ directory. Tapping a directory enters it, tapping a
// text file opens it in edit.js, and long-pressing a file shows a context menu
// (Edit / Export / Cancel). An Import button at the top opens SAF to pull a
// file from /sdcard into files/.

class RootView extends View {
    constructor() {
        super();

        this.currentDir = '';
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

        let importBtn = new Button();
        importBtn.text = "Import";
        importBtn.style = {
            width: 72,
            height: 40,
            backgroundColor: '#0088CC',
            color: '#FFFFFF',
            fontSize: 14,
            textAlign: 'center',
            borderRadius: 6,
        };
        importBtn.pressed = { backgroundColor: '#006699', color: '#FFFFFF' };
        importBtn.addEventListener('tap', () => {
            Native.importFile();
        });
        toolbar.appendChild(importBtn);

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
                Native.importFileTo(this.currentDir);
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
            width: 240,
            flexDirection: 'column',
            backgroundColor: '#FFFFFF',
            borderRadius: 12,
            padding: 12,
        };

        let title = new Text();
        title.text = "File actions";
        title.style = {
            width: '100%',
            fontSize: 16,
            fontWeight: 'bold',
            color: '#333333',
            textAlign: 'center',
            marginBottom: 12,
        };
        menuCard.appendChild(title);

        let editBtn = new Button();
        editBtn.text = "Edit";
        editBtn.style = this.menuButtonStyle('#00B4FF');
        editBtn.addEventListener('tap', () => {
            let path = this.longPressedPath;
            this.hideMenu();
            if (path) this.openEditPage(path);
        });
        menuCard.appendChild(editBtn);

        let exportBtn = new Button();
        exportBtn.text = "Export";
        exportBtn.style = this.menuButtonStyle('#FF9F0A');
        exportBtn.addEventListener('tap', () => {
            let path = this.longPressedPath;
            this.hideMenu();
            if (path) Native.exportFile(path);
        });
        menuCard.appendChild(exportBtn);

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

    showMenu(path) {
        this.longPressedPath = path;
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
                        Native.importFileTo(entry.path);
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

            if (!entry.isDir) {
                row.addEventListener('longPress', () => {
                    this.showMenu(entry.path);
                });
            }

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
        this.importBannerText.text = "Importing '" + name + "' — tap a directory, or tap here to import into /" + (this.currentDir || '');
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

// Native calls this when SAF has picked a file to import; enter destination-pick mode.
function onImportPicked(name) {
    if (rootView) {
        rootView.startImportMode(name);
    }
}
