// File manager app - edit page (edit.js).
// Edits a single text file. The file's relative path (to filesDir) is passed
// in via Navigator params; content is loaded on open and saved via
// Native.writeFile.

class RootView extends View {
    constructor() {
        super();

        this.currentPath = null;

        this.style = {
            width: '100%',
            height: '100%',
            backgroundColor: '#FFFFFF',
            flexDirection: 'column',
        };

        // Title bar
        let titleBar = new View();
        titleBar.style = {
            width: '100%',
            height: 56,
            flexDirection: 'row',
            alignItems: 'center',
            backgroundColor: '#00B4FF',
            paddingLeft: 12,
            paddingRight: 12,
        };
        this.appendChild(titleBar);

        let backBtn = new Button();
        backBtn.text = "Back";
        backBtn.style = {
            width: 64,
            height: 40,
            backgroundColor: '#0088CC',
            color: '#FFFFFF',
            fontSize: 14,
            textAlign: 'center',
            borderRadius: 6,
        };
        backBtn.pressed = { backgroundColor: '#006699', color: '#FFFFFF' };
        backBtn.addEventListener('tap', () => {
            Navigator.popPage({ animated: true });
        });
        titleBar.appendChild(backBtn);

        this.fileNameText = new Text();
        this.fileNameText.text = "";
        this.fileNameText.style = {
            flexGrow: 1,
            fontSize: 16,
            color: '#FFFFFF',
            textOverflow: 'ellipsis',
            marginLeft: 12,
        };
        titleBar.appendChild(this.fileNameText);

        let saveBtn = new Button();
        saveBtn.text = "Save";
        saveBtn.style = {
            width: 72,
            height: 40,
            marginLeft: 8,
            backgroundColor: '#0088CC',
            color: '#FFFFFF',
            fontSize: 14,
            textAlign: 'center',
            borderRadius: 6,
        };
        saveBtn.pressed = { backgroundColor: '#006699', color: '#FFFFFF' };
        saveBtn.addEventListener('tap', () => this.save());
        titleBar.appendChild(saveBtn);

        // Editor body
        this.textArea = new TextArea();
        this.textArea.text = "";
        this.textArea.placeholder = "Empty file...";
        this.textArea.style = {
            width: '100%',
            flexGrow: 1,
            fontSize: 15,
            color: '#333333',
            placeholderColor: '#BBBBBB',
            padding: 12,
        };
        this.appendChild(this.textArea);

        // Load the file passed in via Navigator params.
        if (Hummer.pageInfo && Hummer.pageInfo.params && Hummer.pageInfo.params.path) {
            this.loadFile(Hummer.pageInfo.params.path);
        }
    }

    loadFile(path) {
        let content = Native.readFile(path);
        if (content === null || content === undefined) {
            Toast.show("Cannot read file: " + path);
            return;
        }
        this.currentPath = path;
        this.fileNameText.text = path;
        this.textArea.text = content;
    }

    save() {
        if (!this.currentPath) {
            Toast.show("No file open");
            return;
        }
        let ok = Native.writeFile(this.currentPath, this.textArea.text);
        if (ok) {
            Toast.show("Saved: " + this.currentPath);
        } else {
            Toast.show("Save failed: " + this.currentPath);
        }
    }
}

Hummer.render(new RootView());
