// proot Hummer app entry.
//
// This app owns the sandbox runtime code and its large assets (proot binary +
// rootfs). The page is a small control panel rather than a sandbox console: a
// terminal needs a real PTY and a terminal emulator, which is what the `tui` app
// provides, so "start a shell" hands off there instead of reimplementing one.
//
// `Native.*` comes from this app's `page.js` (Rhino), which registers every
// top-level `native_*` function by convention.

var mStatus = null;
var mLog = null;

function appendLog(text) {
    if (mLog == null) return;
    mLog.text = mLog.text + "\n" + text;
}

/** Refresh the status line from the sandbox's on-disk state. */
function refreshStatus() {
    if (mStatus == null) return;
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
        + 'Debian rootfs).';
    info.style = { width: '100%', padding: 16, fontSize: 15, color: '#333333' };
    root.appendChild(info);

    // Primary action: open an interactive shell in the sandbox.
    var shellBtn = new Button();
    shellBtn.text = 'Start shell';
    shellBtn.style = {
        width: 220, height: 48, marginLeft: 'auto', marginRight: 'auto',
        marginTop: 8, backgroundColor: '#00B4FF', color: '#FFFFFF',
        fontSize: 16, textAlign: 'center', borderRadius: 6
    };
    shellBtn.pressed = { backgroundColor: '#0088CC', color: '#FFFFFF' };
    shellBtn.addEventListener('tap', function () {
        // A shell needs the rootfs to exist, and extraction can take a while on
        // first run; starting without it would give a confusing failure inside
        // the terminal rather than an actionable message here.
        if (!refreshStatus()) {
            appendLog('cannot start a shell before the sandbox is extracted');
            return;
        }
        appendLog('starting shell...');
        Native.startShell();
    });
    root.appendChild(shellBtn);

    var extractBtn = new Button();
    extractBtn.text = 'Extract sandbox';
    extractBtn.style = {
        width: 220, height: 44, marginLeft: 'auto', marginRight: 'auto',
        marginTop: 12, backgroundColor: '#78909C', color: '#FFFFFF',
        fontSize: 15, textAlign: 'center', borderRadius: 6
    };
    extractBtn.pressed = { backgroundColor: '#546E7A', color: '#FFFFFF' };
    extractBtn.addEventListener('tap', function () {
        appendLog('extracting...');
        var ok = Native.extract();
        appendLog(ok ? 'extracted.' : 'extraction failed (see logcat).');
        refreshStatus();
    });
    root.appendChild(extractBtn);

    var status = new Text();
    status.text = '';
    status.style = {
        width: '100%', paddingLeft: 16, paddingRight: 16, paddingTop: 12,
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
