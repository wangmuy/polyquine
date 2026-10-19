// opencode Hummer app entry.
//
// A small landing page with one action: open opencode's web UI. The heavy lifting
// (booting the sandbox, installing opencode, streaming the startup log and loading
// the web UI once the server answers) belongs to the scripted WebView activity,
// reached through `Native.openWeb()` from this app's `page.js`.
//
// This app *has* an index.js, unlike dsh, and that is deliberate: `listApps`
// requires one, so providing it is what makes opencode appear in the launcher list
// with no Kotlin or home-page change. dsh is special-cased with a pinned row in
// `home`, which does not generalise to the next app.
//
// `Native.*` comes from this app's `page.js`, which registers every top-level
// `native_*` function by convention.

var mStatus = null;

function appendStatus(text) {
    if (mStatus == null) return;
    mStatus.text = text;
}

function refreshStatus() {
    if (mStatus == null) return;
    var staged = false;
    try {
        staged = Native.isSandboxStaged() === true;
    } catch (e) {
        appendStatus('Sandbox status unknown — start anyway to see the log.');
        return;
    }
    mStatus.text = staged
        ? 'Sandbox ready. Tap "Open OpenCode" — the first run installs OpenCode and may take a few minutes.'
        : 'Sandbox not extracted yet. It is created automatically on first start.';
}

function openWeb() {
    appendStatus('Starting OpenCode…');
    try {
        Native.openWeb();
    } catch (e) {
        appendStatus('Could not start OpenCode: ' + e);
    }
}

function OpenCodePage() {
    var root = new View();
    root.style = {
        width: '100%', height: '100%', flexDirection: 'column',
        backgroundColor: '#F5F6FA'
    };

    var title = new Text();
    title.text = 'OpenCode';
    title.style = {
        width: '100%', fontSize: 20, fontWeight: 'bold', color: '#FFFFFF',
        textAlign: 'center', paddingTop: 20, paddingBottom: 20,
        backgroundColor: '#00B4FF'
    };
    root.appendChild(title);

    var info = new Text();
    info.text = 'Runs the OpenCode AI coding agent inside the bundled Linux sandbox '
        + 'and serves its web interface on 127.0.0.1:4096.';
    info.style = { width: '100%', padding: 16, fontSize: 15, color: '#333333' };
    root.appendChild(info);

    var status = new Text();
    status.text = 'Checking sandbox…';
    status.style = { width: '100%', paddingLeft: 16, paddingRight: 16, fontSize: 13, color: '#666666' };
    mStatus = status;
    root.appendChild(status);

    var openBtn = new Button();
    openBtn.text = 'Open OpenCode';
    openBtn.style = {
        width: '90%', height: 48, marginTop: 24, marginLeft: '5%',
        fontSize: 16, color: '#FFFFFF', backgroundColor: '#00B4FF', borderRadius: 8
    };
    openBtn.pressed = { opacity: 0.7 };
    openBtn.addEventListener('tap', openWeb);
    root.appendChild(openBtn);

    // Show the real state on entry rather than a hardcoded message, so a stale
    // "not extracted" line cannot mislead after a previous run staged it.
    refreshStatus();

    return root;
}

// Pages are rendered by a single call at the end of the file; the framework walks
// the returned tree. (Not an `onCreate` hook -- that shape belongs to the scripted
// components, which is a different loading path.)
Hummer.render(OpenCodePage());
