'use strict';
// The checks of the page suites (health, log, page, sessions): tools/checks.js's, with each promise rejected with
// nothing to catch it counted as the pages' error. jsdom fires no unhandledrejection on the window: a promise a page
// leaves rejected reaches this process. Each counts as an error of the window watched last (its case's 'no errors'
// checks), and the suite's closing check, allCounted(), counts them all. One Node reports after main has returned is a
// FAIL of its own (tools/checks.js).
//   const { check, run, watch, allCounted } = pageChecks();
//   const errors = watch(w) in each window's open(): its script errors and the rejections while it is the last one;
//   await allCounted() as main's last step.
const util = require('util');
const { checks } = require('../../../tools/checks');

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
    return { check, run, watch, allCounted };
}

module.exports = { pageChecks };
