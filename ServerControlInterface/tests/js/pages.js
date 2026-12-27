'use strict';
// The checks of the page suites (health, log, page, sessions): tools/checks.js's with pageErrors, so each promise
// rejected with nothing to catch it counts as an error of the window watched last (its case's 'no errors' checks), and
// run()'s last check counts them all.
//   const { check, run, pageWindow, start } = pageChecks();
//   const w = pageWindow(html, '<the page's name>'), then Dashboard and ApiClient set on it as the case needs, then
//   const errors = await start(w, '<the page's element id>'): its scripts run, the page shown, and from then on its
//   script errors and the rejections while it is the last window started.
// First, before jsdom: every timer, Date.now and performance.now of the run, the windows' included, run on a virtual
// clock (tools/virtual-clock.js says how; VCLOCK_OFF=1 runs on real time).
const virtualClock = require('../../../tools/virtual-clock');
const { JSDOM } = require('jsdom');
const { checks } = require('../../../tools/checks');

const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (ok, ms = 2000) => { for (const end = Date.now() + ms; !ok() && Date.now() < end;) { await wait(5); } };
// The page time as the server writes a time: new Date() alone stays on real time, which page time runs ahead of.
const nowUtc = () => new Date(Date.now()).toISOString();
// The focus gone to nothing, as a browser does when the button that has it is disabled (jsdom leaves it there, and its
// blur() does nothing on a disabled one).
const loseFocus = doc => {
    const other = doc.body.appendChild(doc.createElement('input'));
    other.focus();
    other.remove();
};

// A verdict's icon and its look (Server health, Updates).
const mark = doc => doc.querySelector('#sciMark').className.replace('material-icons sciIcon ', '');

function pageChecks() {
    // A passing check is progress for the clock (tools/checks.js says why).
    const { check, run, watch } = checks({ pageErrors: true, onPass: () => virtualClock.progress() });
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
    return { check, run, pageWindow, start };
}

module.exports = { pageChecks, wait, until, nowUtc, loseFocus, mark };
