// ================================================================ shared: the runner (the script, waits, test, check)
'use strict';
// First, before jsdom: every timer, Date.now and performance.now of the run, the windows' included, run on the shared
// virtual clock (tools/virtual-clock.js says how; VCLOCK_OFF=1 runs on real time), so a wait for fixes.js's own seconds
// takes none.
const virtualClock = require('../../../../tools/virtual-clock');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { whole } = require('../../../../tools/strip');
const TRACE = process.env.WCF_TRACE; // every check's result, in a file (fixes.test.js)

const opened = new AsyncLocalStorage(); // the running block's windows

// Whole, its parts in place (tools/strip.js).
const SCRIPT = whole(process.env.WCF_SCRIPT || path.join(__dirname, '../../../Jellyfin.Plugin.WebClientFixes/Web/fixes.js')).text;
const SCRIPT_FIXES = require('../../../tools/live-start-init.js').fixIds(SCRIPT); // every fix with a file, in order
// A wait of ms, after the timers already set with no delay (the script's, or jsdom's for a hashchange) and before
// moving on, after every timer due by its end. Node runs a list of due timers whole before the next list, so while the
// blocks run at once a bare 20 ms wait could end before a 0 ms timer set ahead of it.
const sleep = ms => new Promise(r => setTimeout(r, ms));
const wait = ms => sleep(0).then(() => sleep(ms)).then(() => sleep(0));
// After a chain of 0 ms timers, each setting the next (a cast reconnect: send, initialize, playbackstop): a wait can come
// back ahead of its last steps while the blocks run at once, another block's timer of the same delay running its sleep
// early; 0 ms timers keep their order with the chain's.
const settle = async () => { for (let i = 0; i < 8; i++) { await sleep(0); } };
// What needs no timer (a chain of promises): no time passes, and no other block's timer runs.
const turns = async () => { for (let i = 0; i < 50; i++) { await null; } };
// A media element of the shared fake from its length known to playing, or to its play refused: its events come a timer's
// turn apart (four of them), then what hangs on its play's promise.
const elementTurns = async () => { for (let i = 0; i < 4; i++) { await sleep(0); } await turns(); };
// What follows a step with no wait of the test's: promises and timers of no delay (a fix's own, a fake element's
// events), in two rounds; between() runs in each (a gate the step's flow is to pass).
const followed = async (between = () => {}) => {
    for (let i = 0; i < 2; i++) { await turns(); between(); await settle(); }
    between();
    await turns();
};
// Until cond() holds, looked at every 5 ms, for at most ms: after a fixed wait for the end of a chain of timers, which a
// busy machine (the blocks running at once, other work) can stretch past it. The check after it still decides.
const until = async (cond, ms = 3000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) { await sleep(5); } };
const count = { pass: 0, fail: 0 }; // the checks
const tests = [], inGroup = {};
function test(group, fn) {
    inGroup[group] = (inGroup[group] || 0) + 1;
    tests.push({ name: group + ' ' + inGroup[group], fn });
}
function checker(block) {
    return (name, ok, detail) => {
        if (TRACE) { fs.appendFileSync(TRACE, JSON.stringify({ block, name, ok: !!ok }) + '\n'); }
        if (ok) { count.pass++; virtualClock.progress(); } else { count.fail++; console.log('FAIL [' + block + '] ' + name + (detail !== undefined ? ' ' + detail : '')); }
    };
}

module.exports = {
    opened, SCRIPT, SCRIPT_FIXES, sleep, wait, settle, turns, elementTurns, followed, until, tests, test, checker, count
};
