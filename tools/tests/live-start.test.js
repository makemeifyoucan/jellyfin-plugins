// tools/live-start.js without a live server: its options, how it reads the script's time from a Chromium trace, and
// its verdict against the budgets. Needs nothing installed (Playwright is only loaded for a live run).
// Run: node tools/tests/live-start.test.js
'use strict';
const { parseArgs, moduleScript, evaluationMs, scriptTimes, median, verdict, pageError, appAsset, APP_ASSETS, nameFromBuildYaml, splitPlugins, DEVICES } = require('../live-start.js');
const fs = require('fs'), os = require('os'), path = require('path'), vm = require('vm');

let pass = 0, fail = 0, skipped = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail); }
}
const throws = (f, pattern) => { try { f(); return false; } catch (e) { return pattern.test(e.message); } };
// Code run in a page of its own, with these globals: the page, with what the code left on it.
function runInPage(code, globals = {}) {
    const page = { ...globals };
    page.window = page;
    vm.runInNewContext(code, page);
    return page;
}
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
check('an empty value (an unset variable): refused', throws(() => parseArgs([...ARGS, '--init-module', '']), /--init-module needs a value/));
for (const budget of ['80', '80,25,10', '80,x', '0,25', '-1,25']) {
    check('--budget ' + budget + ': refused', throws(() => parseArgs(['--plugin', 'P', '--script', 's', '--budget', budget]), /--budget is two numbers/));
}
check('--first 0: refused', throws(() => parseArgs([...ARGS, '--first', '0']), /--first is a whole number/));
check('--later 2.5: refused', throws(() => parseArgs([...ARGS, '--later', '2.5']), /--later is a whole number/));
check('--init-module', parseArgs([...ARGS, '--init-module', 'x/set-up.js']).initModule === 'x/set-up.js');
check('--init and --init-module together: refused',
    throws(() => parseArgs([...ARGS, '--init', 'a.js', '--init-module', 'b.js']), /--init and --init-module: one or the other/));

// An --init-module's set-up, as each page gets it
{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-start-init-'));
    process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
    let n = 0;
    const file = text => {
        const f = path.join(dir, `set-up-${n++}.js`);
        fs.writeFileSync(f, text);
        return f;
    };
    const value = file('module.exports = { page: function (ids) { window.ids = ids; }, arg: ["a", "b"] };');
    check('--init-module: page called with arg, in the page', JSON.stringify(runInPage(moduleScript(value)).ids) === '["a","b"]');
    const worked = file('let calls = 0;\nmodule.exports = { page: ids => { window.ids = ids; }, arg: () => { calls++; return "a,b," + calls; } };');
    check('--init-module: an arg function is run in Node, and page gets what it returns', runInPage(moduleScript(worked)).ids === 'a,b,1');
    const method = file('module.exports = { page(arg) { window.got = arg; }, arg: 3 };');
    check('--init-module: page written as a method', runInPage(moduleScript(method)).got === 3);
    const none = file('module.exports = { page(arg) { window.got = arguments.length; } };');
    check('--init-module: no arg, page called with nothing', runInPage(moduleScript(none)).got === 0);
    check('--init-module without a page function: refused',
        throws(() => moduleScript(file('module.exports = { arg: 1 };')), /exports no page function/));
    for (const [what, page] of [['an async method', 'async page() {}'], ['an async function', 'page: async () => {}'],
        ['a generator method', '*page() {}'], ['a class', 'page: class { constructor() { window.got = 1; } }']]) {
        check(`--init-module whose page is ${what}: refused, as it can't do the set-up`,
            throws(() => moduleScript(file(`module.exports = { ${page} };`)), /page is a plain function, arrow function or method/));
    }
    check('--init-module whose page can\'t be sent as source (a method with a computed name): refused',
        throws(() => moduleScript(file('module.exports = { ["pa" + "ge"](a) {} };')), /page can't be sent to the page/));
    for (const [what, arg] of [['a function\'s result that is a function', '() => () => 1'], ['a BigInt', '10n'],
        ['a Set (JSON would make it {})', 'new Set(["a"])'], ['an object with an undefined field', '{ ids: ["a"], off: undefined }'],
        ['a Map in an array', '[new Map()]']]) {
        check(`--init-module whose arg is ${what}: refused`,
            throws(() => moduleScript(file(`module.exports = { page() {}, arg: ${arg} };`)), /arg isn't JSON as it is/));
    }
    check('--init-module whose arg function is async: refused, naming the promise',
        throws(() => moduleScript(file('module.exports = { page() {}, arg: async () => ["a"] };')), /arg gave a promise/));
    const self = file('module.exports = { ids: ["a"], page(ids) { window.ids = ids; }, arg() { return this.ids; } };');
    check('--init-module: an arg method can use this (the module)', JSON.stringify(runInPage(moduleScript(self)).ids) === '["a"]');
    check('--init-module: a path without .js, as require takes it', runInPage(moduleScript(value.replace(/\.js$/, ''))).ids.length === 2);
    check('--init-module: a path from the working folder', runInPage(moduleScript(path.relative(process.cwd(), value))).ids.length === 2);
    // A method named class is no class, but a reserved word can't name a function either.
    const named = file('module.exports = { page: { class(a) { window.got = a; } }.class, arg: 5 };');
    check('--init-module: a page method named class: refused as one that can\'t be sent, not as a class',
        throws(() => moduleScript(named), /page can't be sent to the page/));
    check('--init-module that is missing: refused, named', throws(() => moduleScript(path.join(dir, 'none.js')), /no --init-module file .*none\.js/));
    const broken = file('module.exports = {\n    page() {} oops\n};');
    check('--init-module with a syntax error: refused, naming the module and the line',
        throws(() => moduleScript(broken), new RegExp(`--init-module .* can't be loaded: .*${path.basename(broken).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:2: `)));
    check('--init-module exporting null: refused as having no page',
        throws(() => moduleScript(file('module.exports = null;')), /exports no page function/));
    check('--init-module whose arg function throws: refused, naming the module',
        throws(() => moduleScript(file('module.exports = { page() {}, arg() { throw new Error("boom"); } };')), /--init-module .*: its arg function threw: boom/));
}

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
    const unsorted = trace([call(F, 3000, 1000), ev(F, 5000, 2000), ev(F, 1000, 1000)]);
    check('evaluations out of order in the trace: the earliest is the start', JSON.stringify(scriptTimes(unsorted, 'WebClientFixes/fixes.js')) === '{"evaluation":1,"total":4}', JSON.stringify(scriptTimes(unsorted, 'WebClientFixes/fixes.js')));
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

// Page errors, as Chromium reports them (Runtime.exceptionThrown's exceptionDetails, shapes from a probe)
{
    const times = { first: [30], later: [8] }, budget = { first: 80, later: 25 }, part = 'WebClientFixes/fixes.js';
    const F = 'http://srv/web/WebClientFixes/fixes.js?v=1', M = 'http://srv/web/main.bundle.js';
    const frames = (...urls) => ({ callFrames: urls.map(url => ({ url })) });
    const thrown = (description, url, stackTrace) => ({ text: 'Uncaught', url, stackTrace, exception: { type: 'object', subtype: 'error', description } });
    const run = (...details) => verdict(times, budget, details.map(pageError), part);
    const own = run(thrown('TypeError: x is undefined\n    at ' + F + ':12:3', F, frames(F)));
    check("an error in the script fails the run, however fast it was", !own.ok && own.lines.some(l => /^error in the script: TypeError: x is undefined$/.test(l)), own.lines.join(' | '));
    const other = run(thrown('CancelledError\n    at ' + M + ':1:1', M, frames(M)));
    check("another script's error is shown but doesn't fail the run", other.ok && other.lines.some(l => /^page error \(not the script's\): CancelledError$/.test(l)), other.lines.join(' | '));
    const through = run(thrown('TypeError: y is null', M, frames(M, F)));
    check("an error thrown elsewhere, called through the script's wrapper: shown, doesn't fail the run", through.ok && through.lines.some(l => /^page error \(not the script's\): TypeError: y/.test(l)), through.lines.join(' | '));
    const syntax = run(thrown("SyntaxError: Unexpected token ';'", F));
    check("a syntax error in the script (no frames): fails the run", !syntax.ok && syntax.lines.some(l => /^error in the script: SyntaxError/.test(l)), syntax.lines.join(' | '));
    const native = run(thrown('TypeError: Cannot redefine property: a\n    at Object.defineProperty (<anonymous>)\n    at ' + F + ':1:8', F, frames(F)));
    check('raised by a built-in the script called: fails the run', !native.ok, native.lines.join(' | '));
    const string = run({ text: 'Uncaught', url: F, stackTrace: frames(F), exception: { type: 'string', value: 'x' } });
    check('a thrown string: fails the run, with its text', !string.ok && string.lines.some(l => /^error in the script: x$/.test(l)), string.lines.join(' | '));
    const init = run(thrown('Error: init broke\n    at live-start-init.js:2:13', 'live-start-init.js', frames('live-start-init.js', 'live-start-init.js')));
    check('an error in the --init script fails the run', !init.ok && init.lines.some(l => /^error in --init: Error: init broke$/.test(l)), init.lines.join(' | '));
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
    const off = splitPlugins([...plugins, { Name: 'Home Load Probe', Status: 'Malfunctioned' }], 'DogEar', ['DogEar', 'Web Client Fixes', 'Home Load Probe']);
    check('missing: a plugin installed but not active counts, with its status', JSON.stringify(off.missing) === '["Home Load Probe (Malfunctioned)"]', JSON.stringify(off.missing));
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
    check('the app serves its injectionScript.js in place of the main bundle', appAsset('http://srv/web/main.jellyfin.bundle.js?abc') === 'injectionScript.js');
    check('then the bundle itself, deferred', appAsset('http://srv/web/main.jellyfin.bundle.js?deferred=true&ts=1') === null);
    check('and its own scripts', appAsset('http://srv/native/nativeshell.js') === 'nativeshell.js' && appAsset('http://srv/web/native/EventEmitter.js') === 'EventEmitter.js');
    check('not other scripts', appAsset('http://srv/web/WebClientFixes/fixes.js?v=1') === null && appAsset('http://srv/web/runtime.bundle.js') === null);
    // The app's nativeshell.js runs against the stub and sets window.NativeShell (where the jellyfin-android checkout is)
    const shell = path.join(APP_ASSETS, 'nativeshell.js');
    if (fs.existsSync(shell)) {
        const page = runInPage(fs.readFileSync(shell, 'utf8'), { NativeInterface: ni });
        check("the app's nativeshell.js starts against the stub, and sets NativeShell", typeof page.NativeShell?.AppHost?.deviceName === 'function' && page.NativeShell.AppHost.deviceName() === 'live-start');
    } else {
        skipped++;
        console.log('skipped (the pass count is one short): no ' + shell);
    }
}

console.log(`\n${pass} passed, ${fail} failed` + (skipped ? `, ${skipped} skipped` : ''));
process.exit(fail ? 1 : 0);
