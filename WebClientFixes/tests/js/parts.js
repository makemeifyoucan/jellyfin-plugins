'use strict';
// fixes.test.js's blocks split across processes: its blocks share nothing, and one process runs them on one core, so
// the run takes as long as their CPU work. WCF_PARTS=<n> (4 when not set, fewer on fewer cores): this process starts n
// runs of the suite, each with WCF_PART=<k> running the blocks whose index modulo n is k, passes their output on, and
// adds up their counts into the one "N passed, M failed" line build.sh reads. WCF_PARTS=1 runs every block in this
// process; WCF_PART set by hand runs that part alone (with the WCF_PARTS of the run it comes from, as the default
// depends on the cores). Stopping this process (SIGINT, SIGTERM) stops its parts.
const { spawn } = require('child_process');
const os = require('os');

function whole(name, value, min, max) {
    if (!/^[0-9]+$/.test(value) || Number(value) < min || Number(value) > max) {
        throw new Error(`${name} takes a whole number from ${min} to ${max}, not '${value}'`);
    }
    return Number(value);
}
// Four, or one a core where there are fewer: on two cores four would only take turns, each paying its start-up.
const count = process.env.WCF_PARTS === undefined ? Math.min(4, os.availableParallelism())
    : whole('WCF_PARTS', process.env.WCF_PARTS, 1, 64);
const part = process.env.WCF_PART === undefined ? null : whole('WCF_PART', process.env.WCF_PART, 0, count - 1);

// Whether block i (its index in the suite's order) runs in this process.
const mine = i => part === null || i % count === part;

// Runs file's n parts at once, then ends the process: exit 1 when a check failed or a part didn't reach its summary.
// A part's output comes whole as it ends, its summary left out.
function run(file) {
    let pass = 0, fail = 0;
    const SUMMARY = /^(\d+) passed, (\d+) failed$/;
    const children = [];
    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.once(signal, () => {
            children.forEach(c => c.kill(signal));
            process.kill(process.pid, signal); // ended as the signal ends it, now that the parts are told
        });
    }
    const ends = Array.from({ length: count }, (_, k) => new Promise(resolve => {
        const env = Object.assign({}, process.env, { WCF_PARTS: String(count), WCF_PART: String(k), WCF_STARTED: '1' });
        const child = spawn(process.execPath, [file], { env, stdio: ['ignore', 'pipe', 'inherit'] });
        children.push(child);
        let out = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', d => { out += d; });
        child.on('error', e => { fail++; console.log(`FAIL part ${k} of ${count} didn't start: ${e.message}`); resolve(); });
        child.on('close', (code, signal) => {
            const lines = out.replace(/\s+$/, '').split('\n');
            const summary = SUMMARY.exec(lines[lines.length - 1]);
            if (summary) {
                lines.pop();
                pass += Number(summary[1]);
                fail += Number(summary[2]);
            }
            const shown = lines.join('\n').replace(/\s+$/, '');
            if (shown) { console.log(shown); }
            // A part that failed no check yet exits non-zero, or stops before its summary, failed all the same.
            if (!summary || (code !== 0 && Number(summary[2]) === 0)) {
                fail++;
                console.log(`FAIL part ${k} of ${count} ended with ${signal || 'exit ' + code}${summary ? '' : ', with no summary'}`);
            }
            resolve();
        });
    }));
    Promise.all(ends).then(() => {
        console.log(`\n${pass} passed, ${fail} failed`);
        process.exit(fail ? 1 : 0);
    });
}

// started: a part this module started (its parent emptied the trace); parent: this process starts the parts.
module.exports = { count, part, mine, run, started: process.env.WCF_STARTED === '1', parent: part === null && count > 1 };
