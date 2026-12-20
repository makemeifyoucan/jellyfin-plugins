'use strict';
// The checks of the page suites (health, log, page, sessions): tools/checks.js's, with each promise rejected with
// nothing to catch it counted as the pages' error. jsdom fires no unhandledrejection on the window: a promise a page
// leaves rejected reaches this process. Each counts as an error of the window watched last (its case's 'no errors'
// checks), and the suite's closing check, allCounted(), counts them all. One Node reports after main has returned is a
// FAIL of its own (tools/checks.js).
//   const { check, run, watch, allCounted, pageWindow, start } = pageChecks();
//   const errors = watch(w) in each window's open(): its script errors and the rejections while it is the last one;
//   await allCounted() as main's last step.
// The suites' window: const w = pageWindow(html, '<the page's name>'), then Dashboard and ApiClient set on it as each
// test needs, then const errors = await start(w, '<the page's element id>'): watched, its scripts run, the page shown.
const util = require('util');
const { JSDOM } = require('jsdom');
const { checks } = require('../../../tools/checks');

const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (ok, ms = 2000) => { for (const end = Date.now() + ms; !ok() && Date.now() < end;) { await wait(5); } };

// Any value: String() throws on a null-prototype object or a throwing toString (a template literal also on a Symbol).
const text = e => { try { return String(e); } catch { return util.inspect(e); } };

function pageChecks() {
    const unhandled = [];
    let errorsNow = null, stackShown = false;
    const { check, run } = checks({
        onRejection: (e, after) => {
            const shown = text(e);
            if (errorsNow) { errorsNow.push('unhandled: ' + shown); }
            // The stack of the first that has one only: a page that rejects on every tick would make the closing check's
            // FAIL line hundreds of KB.
            // Read inside a try: tools/checks.js's own fallback reads e.stack unguarded, so a throwing getter would end the run.
            let stack = null;
            try { stack = !stackShown && e && typeof e.stack === 'string' ? e.stack : null; } catch { /* a throwing getter */ }
            stackShown = stackShown || stack !== null;
            unhandled.push(`${stack || shown} (after "${after}")`);
        },
    });
    function watch(w) {
        const errors = [];
        errorsNow = errors;
        w.addEventListener('error', e => errors.push(e.message));
        return errors;
    }
    // The wait lets a rejection the last window leaves after main's last turn reach the list (run() exits one turn later).
    async function allCounted() {
        await new Promise(r => setTimeout(r, 150));
        check('no promise rejected unhandled', unhandled.length === 0, unhandled.join(' | '));
    }
    // A plugin page as jellyfin-web's dashboard opens it: at its configurationpage URL, scripts run by the suite.
    function pageWindow(html, name) {
        return new JSDOM(html, { url: 'http://srv/web/index.html#/configurationpage?name=' + name, runScripts: 'outside-only', pretendToBeVisual: true }).window;
    }
    async function start(w, pageId) {
        const errors = watch(w);
        for (const s of w.document.querySelectorAll('script')) { w.eval(s.textContent); }
        w.document.querySelector('#' + pageId).dispatchEvent(new w.Event('pageshow'));
        await wait(50);
        return errors;
    }
    return { check, run, watch, allCounted, pageWindow, start };
}

module.exports = { pageChecks, wait, until };
