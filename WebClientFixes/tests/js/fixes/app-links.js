// ================================================================ app-links (#8394)
'use strict';
const { appliedCount, logDetail, setup, test } = require('../shared');

// Android app: a Markdown link (plain <a href>) to another site; the app's NativeInterface bridge opens URLs in the
// phone's browser, as NativeShell.openUrl does for jellyfin-web's own link buttons.
async function appLinks(fixes, opts = {}) {
    const opened = [];
    const s = await setup(fixes, {
        before: win => {
            if (opts.app !== false) { win.NativeInterface = { openUrl(u) { opened.push('bridge ' + u); return true; } }; }
            if (opts.shell) { win.NativeShell = { openUrl(u, t) { opened.push('shell ' + u + ' ' + t); } }; }
            win.document.body.innerHTML = '<div class="markdown"><a id="ext" href="https://github.com/owner/plugin/releases">changelog</a>' +
                '<a id="int" href="#/details?id=1">an item</a><a id="blank" href="https://example.org/" target="_blank">new window</a>' +
                '<a id="handled" href="https://example.org/x">handled</a><span id="inner"><a id="nested" href="https://example.org/y"><b id="bold">bold</b></a></span></div>';
            win.document.getElementById('handled').addEventListener('click', e => e.preventDefault()); // jellyfin-web's own handler
        }
    });
    const click = id => { const e = new s.w.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }); s.doc.getElementById(id).dispatchEvent(e); return e.defaultPrevented; };
    return Object.assign(s, { opened, click });
}
test('app-links', async check => {
    const a = await appLinks(['app-links']);
    check('0.15 app-links: a link to another site goes to the phone\'s browser', a.click('ext') === true && a.opened.join() === 'bridge https://github.com/owner/plugin/releases', a.opened.join());
    check('0.15 app-links: counted, with the site', appliedCount(a.w, 'app-links') === 1 && logDetail(a.w, 0) === 'github.com');
    check('0.15 app-links: a click on something inside the link counts too', a.click('bold') === true && a.opened.length === 2 && /example\.org\/y/.test(a.opened[1]));
    a.click('int');
    check('0.15 app-links: Jellyfin\'s own pages left alone', a.opened.length === 2);
});
test('app-links', async check => {
    const a = await appLinks(['app-links'], { shell: true });
    a.click('ext');
    check('0.15 app-links: through NativeShell.openUrl when the shell has it', a.opened.join() === 'shell https://github.com/owner/plugin/releases _blank', a.opened.join());
    a.click('handled');
    check('0.15 app-links: a click jellyfin-web handled itself is left alone', a.opened.length === 1);
});
test('app-links', async check => {
    const a = await appLinks(['app-links'], { app: false });
    a.click('handled');
    check('0.15 app-links: not in the Android app: nothing installed', !a.opened.length && !appliedCount(a.w, 'app-links'));
});
