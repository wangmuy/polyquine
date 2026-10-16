// proot Hummer app entry.
//
// This app owns the sandbox runtime code and its large assets (proot binary +
// rootfs). The page is a small control panel rather than a sandbox console: a
// terminal needs a real PTY and a terminal emulator, which is what the `tui` app
// provides, so "Start" hands off there instead of reimplementing one.
//
// `Native.*` comes from this app's `page.js` (Rhino), which registers every
// top-level `native_*` function by convention.

var mStatus = null;
var mLog = null;
var mCommandInput = null;
var mAndroidSwitch = null;

/**
 * Whether the user asked for Android's system paths.
 *
 * Tracked here rather than read back from the Switch. `Switch.checked` in the SDK
 * is a JS-side cache: its getter returns `this._checked`, which only the *setter*
 * updates. Reading it after the user flips the control would therefore return the
 * last value we set, not the current state. The `switch` event is the only
 * reliable signal, so this variable is the source of truth.
 */
var mAndroidEnabled = false;

function appendLog(text) {
    if (mLog == null) return;
    mLog.text = mLog.text + "\n" + text;
}

/** Refresh the status line from the sandbox's on-disk state. */
function refreshStatus() {
    if (mStatus == null) return false;
    var staged = false;
    try {
        staged = Native.isStaged() === true;
    } catch (e) {
        appendLog('status check failed: ' + e);
    }
    mStatus.text = staged
        ? 'Sandbox ready.'
        : 'Sandbox not extracted yet — tap "Extract sandbox" first.';
    return staged;
}

/** Current text of the command box, or '' if it is not built yet. */
function commandText() {
    if (mCommandInput == null) return '';
    try {
        return String(mCommandInput.text == null ? '' : mCommandInput.text);
    } catch (e) {
        return '';
    }
}

function startCommand() {
    if (!refreshStatus()) {
        appendLog('cannot start before the sandbox is extracted');
        return;
    }
    var text = commandText().trim();
    appendLog('starting: ' + (text.length > 0 ? text : '(default) bash')
        + (mAndroidEnabled ? '  [android commands]' : ''));
    try {
        Native.startCommand(text, mAndroidEnabled);
    } catch (e) {
        appendLog('start failed: ' + e);
    }
}

function ProotPage() {
    var root = new View();
    root.style = {
        width: '100%', height: '100%', flexDirection: 'column',
        backgroundColor: '#F5F6FA'
    };

    var title = new Text();
    title.text = 'Proot Sandbox';
    title.style = {
        width: '100%', fontSize: 20, fontWeight: 'bold', color: '#FFFFFF',
        textAlign: 'center', paddingTop: 20, paddingBottom: 20,
        backgroundColor: '#00B4FF'
    };
    root.appendChild(title);

    var info = new Text();
    info.text = 'Owns the proot runtime and the sandbox assets (proot binary + '
        + 'Debian rootfs). Start opens a terminal in the sandbox.';
    info.style = { width: '100%', padding: 16, fontSize: 15, color: '#333333' };
    root.appendChild(info);

    // Command box. Whitespace-separated argv, so a shell name alone is enough and
    // a blank box means the default (interactive bash).
    var input = new Input();
    input.placeholder = 'command (default: bash)';
    input.text = Native.defaultCommand();
    input.style = {
        width: '100%', height: 44, marginLeft: 16, marginRight: 16,
        marginBottom: 8, paddingLeft: 10, paddingRight: 10,
        fontSize: 14, color: '#333333',
        backgroundColor: '#FFFFFF', borderRadius: 6
    };
    mCommandInput = input;
    root.appendChild(input);

    // Android system commands toggle. Off by default: mounting Android's system
    // paths changes what the guest can reach, so it has to be asked for.
    var switchRow = new View();
    switchRow.style = {
        width: '100%', height: 52, flexDirection: 'row',
        alignItems: 'center', paddingLeft: 16, paddingRight: 16
    };

    var switchLabel = new Text();
    switchLabel.text = 'Android system commands';
    switchLabel.style = {
        flexGrow: 1, fontSize: 14, color: '#333333'
    };
    switchRow.appendChild(switchLabel);

    var androidSwitch = new Switch();
    androidSwitch.checked = false;
    androidSwitch.onColor = '#00B4FF';
    androidSwitch.style = { width: 56, height: 32 };
    // The event is the source of truth (see mAndroidEnabled). The handler is
    // written to *toggle* rather than to read a payload: the SDK's SwitchEvent
    // carries a state, but depending on its exact JS shape would make this
    // silently stop tracking if that shape differs from expectation, and a
    // toggle is correct for a two-state control regardless.
    androidSwitch.addEventListener('switch', function () {
        mAndroidEnabled = !mAndroidEnabled;
        appendLog('android system commands: ' + (mAndroidEnabled ? 'ON' : 'OFF'));
    });
    mAndroidSwitch = androidSwitch;
    switchRow.appendChild(androidSwitch);

    root.appendChild(switchRow);

    var switchHint = new Text();
    switchHint.text = 'Mounts /data, /vendor, /odm, /product, /system_ext and puts '
        + '/system/bin on PATH, so getprop / pm / am / dumpsys work by name.';
    switchHint.style = {
        width: '100%', paddingLeft: 16, paddingRight: 16, paddingBottom: 8,
        fontSize: 11, color: '#888888'
    };
    root.appendChild(switchHint);

    var row = new View();
    row.style = {
        width: '100%', height: 56, flexDirection: 'row',
        justifyContent: 'center', alignItems: 'center'
    };

    var startBtn = new Button();
    startBtn.text = 'Start';
    startBtn.style = {
        width: 140, height: 44, marginRight: 8,
        backgroundColor: '#00B4FF', color: '#FFFFFF',
        fontSize: 16, textAlign: 'center', borderRadius: 6
    };
    startBtn.pressed = { backgroundColor: '#0088CC', color: '#FFFFFF' };
    startBtn.addEventListener('tap', startCommand);
    row.appendChild(startBtn);

    var extractBtn = new Button();
    extractBtn.text = 'Extract sandbox';
    extractBtn.style = {
        width: 160, height: 44,
        backgroundColor: '#78909C', color: '#FFFFFF',
        fontSize: 15, textAlign: 'center', borderRadius: 6
    };
    extractBtn.pressed = { backgroundColor: '#546E7A', color: '#FFFFFF' };
    extractBtn.addEventListener('tap', function () {
        appendLog('extracting...');
        var ok = Native.extract();
        appendLog(ok ? 'extracted.' : 'extraction failed (see logcat).');
        refreshStatus();
    });
    row.appendChild(extractBtn);

    root.appendChild(row);

    var status = new Text();
    status.text = '';
    status.style = {
        width: '100%', paddingLeft: 16, paddingRight: 16, paddingTop: 4,
        fontSize: 14, color: '#333333'
    };
    mStatus = status;
    root.appendChild(status);

    var log = new Text();
    log.text = 'Ready.';
    log.style = {
        width: '100%', flexGrow: 1, padding: 16, fontSize: 12, color: '#666666'
    };
    mLog = log;
    root.appendChild(log);

    // Show the real state on entry rather than a hardcoded message, so a stale
    // "not extracted" line cannot mislead after a previous run staged it.
    refreshStatus();

    return root;
}

Hummer.render(ProotPage());
