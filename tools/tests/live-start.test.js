// tools/live-start.js without a live server: its options, how it reads the script's time from a Chromium trace, and
// its verdict against the budgets. Needs nothing installed (Playwright is only loaded for a live run).
// Run: node tools/tests/live-start.test.js
'use strict';
const { parseArgs, evaluationMs, scriptTimes, median, verdict, nameFromBuildYaml, splitPlugins, DEVICES } = require('../live-start.js');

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
        o.first === 5 && o.later === 10 && o.android === false && o.together === false, JSON.stringify(o));
    check('--together', parseArgs([...ARGS, '--together']).together === true);
    const more = parseArgs([...ARGS, '--total', '120,40', '--init', 'WebClientFixes/tools/every-fix-on.js']);
    check('--total and --init', more.total.first === 120 && more.total.later === 40 && more.init === 'WebClientFixes/tools/every-fix-on.js' &&
        o.total === undefined && o.init === undefined, JSON.stringify(more));
    check('--total 120: refused', throws(() => parseArgs([...ARGS, '--total', '120']), /--total is two numbers/));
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

// The script's total: its evaluation and the browser's calls into it
{
    const span = name => (url, ts, dur, tid = 1) => ({ name, ts, dur, tid, args: { data: { url } } });
    const call = span('FunctionCall'), ev = span('EvaluateScript');
    const F = 'http://srv/WebClientFixes/fixes.js?v=1';
    const t = trace([
        call(F, 0, 500),                           // the page before a reload, its last timer: not this load's
        ev(F, 1000, 10000),
        call(F, 5000, 2000),                       // inside the evaluation: counted once
        call(F, 20000, 3000), call(F, 21000, 1000), // a call inside a call: counted once
        call('http://srv/web/main.js', 30000, 9000), // another script's
        call('http://srv/old/WebClientFixes/fixes.js', 35000, 4000), // another script the part also names
        call(F, 40000, 1000, 2)                     // another thread
    ]);
    const r = scriptTimes(t, 'WebClientFixes/fixes.js');
    check('the evaluation, and the total with later calls on its thread, overlaps counted once', r.evaluation === 10 && r.total === 13, JSON.stringify(r));
    const reload = trace([ev(F.replace('v=1', 'v=2'), 1000, 1000), call(F, 3000, 1000)]);
    check('the same script with another query: counted', scriptTimes(reload, 'WebClientFixes/fixes.js').total === 2);
    check('never ran: both null', JSON.stringify(scriptTimes(trace([call(F, 1, 1)]), 'WebClientFixes/fixes.js')) === '{"evaluation":null,"total":null}');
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

// Totals in the verdict
{
    const times = { first: [30, 40, 50], later: [8, 9, 10] }, totals = { first: [60, 70, 80], later: [20, 30, 40] };
    const shown = verdict(times, { first: 80, later: 25 }, [], 'x', totals, null);
    check('totals without a budget: shown, never failing', shown.ok && /first visits, with its later work: median 70\.0 ms \(60\.0-80\.0\)$/.test(shown.lines[2]), shown.lines.join(' | '));
    const held = verdict(times, { first: 80, later: 25 }, [], 'x', totals, { first: 100, later: 25 });
    check('totals over their budget: fail', !held.ok && /reloads, with its later work: median 30\.0 ms .*budget 25 ms: OVER/.test(held.lines[3]), held.lines.join(' | '));
}

// Page errors
{
    const times = { first: [30], later: [8] };
    const own = verdict(times, { first: 80, later: 25 }, ['TypeError: x is undefined\n    at http://srv/web/WebClientFixes/fixes.js?v=1:12:3'], 'WebClientFixes/fixes.js');
    check("an error in the script fails the run, however fast it was", !own.ok && own.lines.some(l => /^error in the script: TypeError/.test(l)), own.lines.join(' | '));
    const other = verdict(times, { first: 80, later: 25 }, ['CancelledError\n    at http://srv/web/main.bundle.js:1:1'], 'WebClientFixes/fixes.js');
    const through = verdict(times, { first: 80, later: 25 }, ['TypeError: y is null\n    at http://srv/web/main.bundle.js:5:1\n    at http://srv/web/WebClientFixes/fixes.js?v=1:300:9'], 'WebClientFixes/fixes.js');
    check("an error thrown elsewhere, called through the script's wrapper: shown, doesn't fail the run", through.ok && through.lines.some(l => /^page error \(not the script's\): TypeError: y/.test(l)), through.lines.join(' | '));
    const bare = verdict(times, { first: 80, later: 25 }, ['SyntaxError: Unexpected token (http://srv/web/WebClientFixes/fixes.js?v=1)'], 'WebClientFixes/fixes.js');
    check('an error with no frames that names the script fails the run', !bare.ok, bare.lines.join(' | '));
    check("another script's error is shown but doesn't fail the run", other.ok && other.lines.some(l => /^page error \(not the script's\): CancelledError/.test(l)), other.lines.join(' | '));
}

// build.yaml and the server's plugin list
check('the name in a build.yaml, quoted', nameFromBuildYaml('name: "Web Client Fixes"\nversion: "1"', 'f') === 'Web Client Fixes');
check('unquoted too', nameFromBuildYaml('name: DogEar\n', 'f') === 'DogEar');
check('single-quoted, and a comment after it', nameFromBuildYaml("name: 'Home Load Probe' # in the catalog\n", 'f') === 'Home Load Probe' &&
    nameFromBuildYaml('name: "DogEar"  # x', 'f') === 'DogEar' && nameFromBuildYaml('name: DogEar # x', 'f') === 'DogEar');
check('no name: refused, naming the file', throws(() => nameFromBuildYaml('version: "1"', 'X/build.yaml'), /no name in X\/build\.yaml/));
{
    const plugins = [{ Name: 'DogEar', Status: 'Superseded', Version: '0.9.3.0' }, { Name: 'TMDb', Status: 'Active' },
        { Name: 'DogEar', Status: 'Active', Version: '0.9.4.0' }, { Name: 'Web Client Fixes', Status: 'Active' }];
    const { own, others } = splitPlugins(plugins, 'DogEar', ['DogEar', 'Web Client Fixes', 'Home Load Probe']);
    check("the plugin's active entry, past an older one listed first", own && own.Version === '0.9.4.0', JSON.stringify(own));
    check("others: only this repository's other plugins, not its own old entry or Jellyfin's", JSON.stringify(others) === '["Web Client Fixes"]', JSON.stringify(others));
    check('missing: the repository\'s plugins not installed', JSON.stringify(splitPlugins(plugins, 'DogEar', ['DogEar', 'Web Client Fixes', 'Home Load Probe']).missing) === '["Home Load Probe"]');
    check('not installed: no entry', splitPlugins(plugins, 'Home Load Probe', []).own === undefined);
}

// The Android app
{
    const window = {};
    DEVICES.android.init(window);
    const ni = window.NativeInterface;
    check("the app's NativeInterface, every method a function",
        ['getDeviceInformation', 'openUrl', 'updateMediaSession', 'execCast', 'exitApp'].every(m => typeof ni[m] === 'function'), Object.keys(ni || {}).join(','));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
