'use strict';
// Web Client Fixes: device script tests in jsdom.
//   npm ci (once, at the repository root), then: node tests/js/fixes.test.js
// (or point NODE_PATH at any node_modules folder with the root package.json's packages; WCF_SCRIPT=<file> tests
// another copy of the script, such as the one the server sends; WCF_ONLY=<id>,<id> runs those fixes' tests alone)
//
// The tests are in files of their own: fixes/<id>.js for each fix, fixes/set-up.js and fixes/reports.js, in the
// catalogue's order (Fixes.cs), and shared/ for the helpers and the fixtures two of them use. This file runs them.
//
// Each test(group, fn) block has a window of its own and shares nothing with the others, so they all run at once, on the
// shared virtual clock (tools/virtual-clock.js), shared out among up to four processes (parts.js).
// A block's checks print their failures under its name: its group (the fix, as its file) and its number in that group.
// The windows a block opens (setup) are closed when it ends.

// ================================================================ the processes
// Up to four processes (one a core), each running its share of the blocks, unless WCF_PARTS says otherwise (parts.js
// says how): this one only starts them and adds up their counts, so it loads nothing else.
const parts = require('./parts');
// WCF_TRACE=<file>: every check's block, name and result, a JSON line each, to compare two runs (sorted: the blocks run
// at once, so their checks interleave differently from run to run). Emptied once per run, here: the parts it starts add
// to it.
const TRACE = process.env.WCF_TRACE;
if (TRACE && !parts.started) { require('fs').writeFileSync(TRACE, ''); }
if (parts.parent) {
    parts.run(__filename);
    return; // node runs this file as a function (CommonJS), so it can end here
}
// Not before here: a process that only starts the parts loads none of this.
const { tests, checker, opened, count } = require('./shared');
const fs = require('fs');
const path = require('path');

// ================================================================ the tests: a file per fix, in the catalogue's order
const catalogue = [...fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.WebClientFixes/Fixes.cs'), 'utf8').matchAll(/new FixInfo\("([^"]+)"/g)].map(m => m[1]);
const files = fs.readdirSync(path.join(__dirname, 'fixes')).map(file => file.replace(/\.js$/, ''));
const order = ['set-up', 'reports', ...catalogue].filter(name => files.includes(name));
const only = process.env.WCF_ONLY ? process.env.WCF_ONLY.split(',') : order;
const unknown = [...files, ...only].filter(name => !order.includes(name));
if (unknown.length) { throw new Error('no such fix, or no such file in tests/js/fixes: ' + unknown.join(', ')); }
order.filter(name => only.includes(name)).forEach(name => require('./fixes/' + name));

// ================================================================ the run
(async () => {
    // A run that stops before its end (a block awaiting what never comes, with no timer left to wait for) would exit 0
    // with no summary: build.sh fails that too, but this says which blocks were still running, and a run by hand exits 1.
    const mine = tests.filter((t, i) => parts.mine(i));
    const unfinished = new Set(mine.map(t => t.name));
    process.on('beforeExit', () => {
        count.fail++;
        console.log('FAIL the run reaches its end: it stopped in ' + [...unfinished].join(', '));
        console.log(`\n${count.pass} passed, ${count.fail} failed`);
        process.exit(1);
    });
    // A promise rejected with nothing to catch it (a throw in a callback of the script's, a fake's or a test's) is a
    // failed check, and the run goes on: Node would end the run there, with the checks after it never run. A test of an
    // older script (WCF_SCRIPT) meets these most.
    process.on('unhandledRejection', e => {
        count.fail++;
        console.log('FAIL a promise rejected with nothing to catch it: ' + String((e && e.stack) || e).replace(/\n/g, '\\n'));
    });
    // Started one at a time, with the timers due let run between them: on real time (VCLOCK_OFF=1) building every
    // block's first window takes seconds, and no timer of a block started early would fire until the last one had begun.
    const running = [];
    for (const t of mine) {
        const windows = [];
        running.push(opened.run(windows, () => t.fn(checker(t.name))).catch(e => {
            count.fail++;
            console.log('FAIL [' + t.name + '] threw: ' + ((e && e.stack) || e));
        }).finally(() => { unfinished.delete(t.name); windows.forEach(w => w.close()); }));
        await new Promise(r => setImmediate(r));
    }
    await Promise.all(running);
    await new Promise(r => setImmediate(r)); // a rejection the last block's last steps left is counted too
    console.log(`\n${count.pass} passed, ${count.fail} failed`);
    process.exit(count.fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
