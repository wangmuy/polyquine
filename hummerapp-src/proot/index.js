// proot Hummer app entry.
//
// The sandbox itself is driven from the dsh app's Rhino script
// (`dsh/lib/ProotHelper.js` -> `lib/ProotRuntime.js`), because the sandbox is an
// implementation detail of running DSH rather than something the user launches
// on its own. This app exists to own the proot runtime code and the large
// sandbox assets (proot binary + rootfs), so the launcher's src/main and its own
// assets stay free of them.
//
// The page below is therefore informational, plus a way to pre-extract the
// sandbox (which takes a while on first run) without starting DSH.

var Native = { extractProot: function () {} };

var mOutput = null;

function appendLine(text) {
    if (mOutput == null) return;
    mOutput.text = mOutput.text + "\n" + text;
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
        + 'Debian rootfs). Start DSH from the home screen to use it.';
    info.style = { width: '100%', padding: 16, fontSize: 15, color: '#333333' };
    root.appendChild(info);

    var btn = new Button();
    btn.text = 'Extract sandbox';
    btn.style = {
        width: 200, height: 44, marginLeft: 'auto', marginRight: 'auto',
        marginTop: 16, backgroundColor: '#00B4FF', color: '#FFFFFF',
        fontSize: 16, textAlign: 'center', borderRadius: 6
    };
    btn.pressed = { backgroundColor: '#0088CC', color: '#FFFFFF' };
    btn.addEventListener('tap', function () {
        appendLine('extracting...');
        Native.extractProot();
    });
    root.appendChild(btn);

    var output = new Text();
    output.text = 'Ready.';
    output.style = {
        width: '100%', flexGrow: 1, padding: 16, fontSize: 13, color: '#666666'
    };
    mOutput = output;
    root.appendChild(output);

    return root;
}

Hummer.render(ProotPage());
