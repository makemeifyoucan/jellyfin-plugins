// tools/live-start.js without a live server: its options, how it reads the script's time from a Chromium trace, and
// its verdict against the budgets. Needs nothing installed (Playwright is only loaded for a live run).
// Run: node tools/tests/live-start.test.js
'use strict';
const { parseArgs, evaluationMs, median, verdict } = require('../live-start.js');

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail); }
}
const throws = (f, pattern) => { try { f(); return false; } catch (e) { return pattern.test(e.message); } };
const ARGS = ['--plugin', 'WebClientFixes', '--script', 'WebClientFixes/fixes.js', '--budget', '80,25'];

// Options
{
    const o = parseArgs(ARGS);
    check('the three required options, defaults for the rest',
        o.plugin === 'WebClientFixes' && o.script === 'WebClientFixes/fixes.js' && o.budget.first === 80 && o.budget.later === 25 &&
        o.first === 5 && o.later === 10 && o.android === false, JSON.stringify(o));
    const all = parseArgs([...ARGS, '--android', '--first', '3', '--later', '7']);
    check('--android, --first and --later', all.android && all.first === 3 && all.later === 7, JSON.stringify(all));
}
for (const missing of ['--plugin', '--script', '--budget']) {
    const argv = ARGS.slice();
    argv.splice(argv.indexOf(missing), 2);
    check(missing + ' missing: refused, named', throws(() => parseArgs(argv), new RegExp(missing + ' is required')));
}
check('an unknown option: refused', throws(() => parseArgs([...ARGS, '--budgets', '1,2']), /unknown option: --budgets/));
check('an option without its value: refused', throws(() => parseArgs(['--plugin', '--script', 'x', '--budget', '1,2']), /--plugin needs a value/));
for (const budget of ['80', '80,25,10', '80,x', '0,25', '-1,25']) {
    check('--budget ' + budget + ': refused', throws(() => parseArgs(['--plugin', 'P', '--script', 's', '--budget', budget]), /--budget is two numbers/));
}
check('--first 0: refused', throws(() => parseArgs([...ARGS, '--first', '0']), /--first is a whole number/));
check('--later 2.5: refused', throws(() => parseArgs([...ARGS, '--later', '2.5']), /--later is a whole number/));

// The trace
const trace = events => Buffer.from(JSON.stringify({ traceEvents: events }));
const evaluate = (url, dur) => ({ name: 'EvaluateScript', ph: 'X', dur, args: { data: { url } } });
{
    const t = trace([
        { name: 'ParseHTML', dur: 9000, args: { data: { url: 'http://srv/web/WebClientFixes/fixes.js?v=1' } } },
        evaluate('http://srv/web/main.bundle.js', 50000),
        evaluate('http://srv/web/WebClientFixes/fixes.js?v=1', 12345)
    ]);
    check("the script's EvaluateScript event, in ms; other events and scripts ignored", evaluationMs(t, 'WebClientFixes/fixes.js') === 12.345, evaluationMs(t, 'WebClientFixes/fixes.js'));
    check('the script never evaluated: null', evaluationMs(t, 'Audiobooks/Client/audiobooks.js') === null);
    check('an event without a length: not counted',
        evaluationMs(trace([{ name: 'EvaluateScript', args: { data: { url: 'x/fixes.js' } } }]), 'fixes.js') === null);
    check('a trace without events: null', evaluationMs(Buffer.from('{}'), 'fixes.js') === null);
    const two = trace([evaluate('http://srv/Audiobooks/Client/player.js?v=1', 3000), evaluate('http://srv/Audiobooks/Client/audiobooks.js?v=1', 9000)]);
    check('a part that names two scripts: refused, with both', throws(() => evaluationMs(two, 'Audiobooks/Client/'),
        /--script Audiobooks\/Client\/ matches more than one script: .*player\.js.*audiobooks\.js/));
    const versions = trace([evaluate('http://srv/x/fixes.js?v=1', 4000), evaluate('http://srv/x/fixes.js?v=2', 5000)]);
    check('the same script with another query: still one script', evaluationMs(versions, 'x/fixes.js') === 4);
}

// Medians and the verdict
check('median of an odd count', median([5, 1, 3]) === 3);
check('median of an even count', median([4, 1, 3, 2]) === 2.5);
{
    const v = verdict({ first: [30, 90, 40], later: [8, 9, 30] }, { first: 80, later: 25 });
    check('both medians within budget: ok, one outlier allowed', v.ok && /first visits: median 40\.0 ms \(30\.0-90\.0\), budget 80 ms: ok/.test(v.lines[0]), v.lines.join(' | '));
}
{
    const v = verdict({ first: [30, 40, 50], later: [26, 30, 8] }, { first: 80, later: 25 });
    check('a median over its budget: fails, says OVER', !v.ok && /reloads: median 26\.0 ms.*OVER/.test(v.lines[1]), v.lines.join(' | '));
}
{
    const v = verdict({ first: [30, null, 40], later: [8, 8] }, { first: 80, later: 25 });
    check('the script missing from a load: fails, says in how many', !v.ok && /never ran in 1 of 3 loads/.test(v.lines[0]), v.lines.join(' | '));
}
{
    const v = verdict({ first: [80], later: [25] }, { first: 80, later: 25 });
    check('a median equal to its budget passes', v.ok, v.lines.join(' | '));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
