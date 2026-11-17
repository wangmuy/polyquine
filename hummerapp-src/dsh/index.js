// dsh Hummer app entry — the row the home page renders.
//
// ## Why this file exists
//
// dsh used to be special-cased in the launcher: `listApps` skips any app without an
// `index.js`, and dsh had only a scripted component (`DshWebViewActivity.js`) plus its
// page bridge, so `home/index.js` carried a hand-written "DeepSeek Harness / Start DSH"
// row pinned above the list. That made one app look like a launcher feature — it could
// not be updated or backed up like the others, and it was the only app whose button had
// a different shape. An `index.js` removes the special case.
//
// ## Engine
//
// `polyapp.json` declares no `render`, which means Hummer (declarative): build a view
// tree, set `style` objects, and hand the root to `Hummer.render(...)`. Rhino style
// (`this.style = ...` on a page object) renders as a blank page here.
//
// `Native.*` comes from `page.js`, which registers every top-level `native_*` function.

/** One line saying what the button does, so this is not a bare button. */
var DESCRIPTION = "Runs the DeepSeek Harness inside the bundled proot + Debian sandbox, "
    + "then opens its web UI on 127.0.0.1:3080.";

function DshPage() {
    var root = new View();
    root.style = {
        width: '100%',
        height: '100%',
        backgroundColor: '#F5F6FA',
        flexDirection: 'column',
        padding: 16,
    };

    var title = new Text();
    title.text = 'DeepSeek Harness';
    title.style = {
        width: '100%',
        fontSize: 22,
        fontWeight: 'bold',
        color: '#333333',
        textAlign: 'center',
        marginTop: 40,
        marginBottom: 16,
    };
    root.appendChild(title);

    var info = new Text();
    info.text = DESCRIPTION;
    info.style = {
        width: '100%',
        fontSize: 14,
        color: '#666666',
        textAlign: 'center',
        marginBottom: 32,
    };
    root.appendChild(info);

    var buttonRow = new View();
    buttonRow.style = {
        width: '100%',
        height: 56,
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'center',
    };

    var startBtn = new Button();
    startBtn.text = 'Start';
    startBtn.style = {
        width: 140,
        height: 44,
        backgroundColor: '#00B4FF',
        color: '#FFFFFF',
        fontSize: 16,
        textAlign: 'center',
        borderRadius: 6,
    };
    startBtn.pressed = { backgroundColor: '#0088CC', color: '#FFFFFF' };
    startBtn.addEventListener('tap', function () {
        // The scripted activity owns the sandbox boot; this page only hands off, which
        // keeps "what Load means" inside the app instead of in the launcher.
        Native.startDsh();
    });
    buttonRow.appendChild(startBtn);

    root.appendChild(buttonRow);
    return root;
}

Hummer.render(DshPage());
