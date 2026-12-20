'use strict';
// How long a device script takes to start in a real Jellyfin, held to a budget: the start-up check the root CLAUDE.md
// (*Scripts every device loads*) asks of every device script over 2,000 lines.
//
//   (inside the build lock, with the server:
//   flock -o "$(CDPATH= cd -- "$(git rev-parse --git-common-dir)" >/dev/null && pwd -P)/build.lock" bash -c \
//   'trap "./tools/live-server.sh stop" EXIT; export JELLYFIN_LIVE_PLUGINS=<Folder>; ./tools/live-server.sh &&
//   node tools/live-start.js ...')
//   node tools/live-start.js --plugin <Folder> --script <url part> --budget <first>,<later> [--android]
//                            [--total <first>,<later>] [--init <file> | --init-module <file>]
//                            [--first <n>] [--later <n>] [--together]
//
//   --plugin   the plugin folder whose script it is; it must be installed and active on the live server, and alone:
//              the run stops when another of this repository's plugins is installed beside it
//   --together the final check before a release: every plugin installed (./tools/live-server.sh with no setting);
//              the run stops when one is missing
//   --script   a part of the script's URL that names it alone, as the page loads it: WebClientFixes/fixes.js
//   --budget   the most the median may take, in ms, of the first visits and of the reloads: 80,25
//   --total    a budget, as --budget, for the script's first run with its later work during the load: every call
//              the browser makes into the script (its event listeners and timers) until the network is quiet. Its
//              promise callbacks and jellyfin-web's calls into its wrappers aren't counted (they have no trace event).
//              Always printed; held to a budget only when given.
//   --init     a script the plugin keeps, run in the page before anything else: to set the plugin up as its budgets
//              assume (every feature on, say), whatever the live server has saved
//   --init-module   in place of --init, a Node module that works the set-up out first: it exports page, the function
//              to run in the page before anything else, and arg, what page is called with, or a function that returns
//              it (run once, in Node: the fix ids read from the plugin's script, say). page is sent to the page as its
//              source, so it can use nothing of the module's, and is a plain function, arrow function or method (not
//              async, a generator or a class; strict only if its own body says so); arg is JSON as it is, there at
//              once. Errors in page count as --init's
//   --android  also as the Android app, where a script may start more: its user agent, a window.NativeInterface
//              stub before the page, and the app's own scripts as the app loads them (its nativeshell.js, which sets
//              window.NativeShell, in place of jellyfin-web's main bundle, then the bundle), taken from the
//              jellyfin-android checkout in ../jellyfin/jellyfin-android (or $JELLYFIN_ANDROID). Not emulated: the
//              app's other bridges (NativePlayer, ExternalPlayer, MediaSegments, which its players and a signed-in
//              page use) and its cast script (chrome.cast.js for cast_sender.js)
//   --first, --later   how many first visits (default 5) and reloads (default 10)
//
// Loads the web client at #/login (no sign-in: device scripts start before jellyfin-web) in Chromium with the CPU
// slowed 4 times, to stand in for a phone: first visits in a new browser context each (downloaded and compiled), then
// reloads in one context (from the cache). Each load is traced; the script's time is its EvaluateScript event: its run,
// and the part of its compile done on the main thread (Chromium compiles a large download partly on a background thread,
// which the slowdown doesn't reach, and reloads use V8's code cache). Fails when a median passes its budget, the script
// never ran, or the script or the --init script threw. Prints each median and the page's errors.
// Uses the Playwright that comes with the cloud container (require('playwright') works from any folder).
const fs = require('fs');
const path = require('path');
const util = require('util');
const vm = require('vm');

const BASE = 'http://127.0.0.1:8096';
const PASSWORD = process.env.JELLYFIN_LIVE_PASSWORD || 'live-test';
const AUTH = 'MediaBrowser Client="live-start", Device="container", DeviceId="jellyfin-plugins-live-start", Version="1.0"';
const ROOT = path.join(__dirname, '..');
const SLOWDOWN = 4;
// A load counts as done once the network has been quiet for 500 ms after the load event (Playwright's networkidle),
// which catches a script that another script adds after it; this is the most it may take.
const QUIET = { waitUntil: 'networkidle', timeout: 30000 };
// The --init script's name in the page, so its errors can be told apart (an init script otherwise has no URL).
const INIT_URL = 'live-start-init.js';
// The app's scripts it serves the page from its own files (jellyfin-android app/src/main/assets/native).
const APP_ASSETS = path.join(process.env.JELLYFIN_ANDROID || path.join(ROOT, '..', 'jellyfin', 'jellyfin-android'),
    'app', 'src', 'main', 'assets', 'native');
const DEVICES = {
    computer: { label: 'As a computer\'s browser' },
    android: {
        label: 'As the Android app',
        userAgent: 'Mozilla/5.0 (Linux; Android 16; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.0.0 Mobile Safari/537.36',
        app: true,
        // Every method of the app's NativeInterface (jellyfin-android bridge/NativeInterface.kt), doing nothing, but
        // the two the app's nativeshell.js reads as it starts, which return JSON as the app's do.
        init: (w = window) => {
            w.NativeInterface = {};
            for (const name of ['hasChromecast', 'enableFullscreen', 'disableFullscreen', 'openUrl', 'updateMediaSession',
                'hideMediaSession', 'updateVolumeLevel', 'downloadFiles', 'openDownloadManager', 'openClientSettings',
                'openServerSelection', 'exitApp', 'execCast']) {
                w.NativeInterface[name] = () => false;
            }
            w.NativeInterface.getDeviceInformation = () => JSON.stringify({ deviceId: 'live-start', deviceName: 'live-start', appName: 'Jellyfin Android', appVersion: '2.6.3' });
            w.NativeInterface.getCodecCapabilities = () => JSON.stringify({ h264MaxLevel: '41' });
        }
    }
};
const LABEL = { first: 'first visits', later: 'reloads' };
const USAGE = 'usage: node tools/live-start.js --plugin <Folder> --script <url part> --budget <first>,<later> [--total <first>,<later>] [--init <file> | --init-module <file>] [--android] [--first <n>] [--later <n>] [--together]';

// ---- Pure helpers (tools/tests/live-start.test.js) ----

// The options, or throws with what is wrong.
function parseArgs(argv) {
    const options = { android: false, together: false, first: 5, later: 10 };
    for (let i = 0; i < argv.length; i++) {
        const name = argv[i];
        if (name === '--android' || name === '--together') {
            options[name.slice(2)] = true;
            continue;
        }
        if (!['--plugin', '--script', '--budget', '--total', '--init', '--init-module', '--first', '--later'].includes(name)) throw new Error('unknown option: ' + name);
        const value = argv[++i];
        if (!value || value.startsWith('--')) throw new Error(name + ' needs a value'); // '' too: an unset variable, say
        options[name === '--init-module' ? 'initModule' : name.slice(2)] = value;
    }
    for (const name of ['plugin', 'script', 'budget']) {
        if (!options[name]) throw new Error('--' + name + ' is required');
    }
    if (options.init && options.initModule) throw new Error('--init and --init-module: one or the other');
    for (const name of ['budget', 'total']) {
        if (options[name] === undefined) continue;
        const [first, later, ...extra] = options[name].split(',').map(Number);
        if (extra.length || !(first > 0 && later > 0)) throw new Error(`--${name} is two numbers of ms, first visits and reloads: 80,25`);
        options[name] = { first, later };
    }
    for (const name of ['first', 'later']) {
        options[name] = Number(options[name]);
        if (!Number.isInteger(options[name]) || options[name] < 1) throw new Error('--' + name + ' is a whole number of loads, 1 or more');
    }
    return options;
}

// An --init-module's set-up, as the script each page runs before anything else: its page function called with its arg
// (worked out here, once). Throws with what is wrong with the module. Not Playwright's addInitScript(fn, arg), which
// builds the same call: its script has no name (pageError tells --init's errors by INIT_URL), it can't send a method,
// and it would find a bad module only in the page.
function moduleScript(file) {
    const where = '--init-module ' + file, usage = 'module.exports = { page: function (arg) { … }, arg }';
    let resolved, mod;
    try {
        resolved = require.resolve(path.resolve(file)); // as require finds it: without .js, say
    } catch {
        throw new Error('no --init-module file ' + file);
    }
    try {
        mod = require(resolved);
    } catch (e) {
        throw new Error(`${where} can't be loaded: ${located(e)}`);
    }
    const page = mod?.page;
    if (typeof page !== 'function') throw new Error(`${where} exports no page function: ${usage}`);
    // An async function or a generator would leave its work undone as the page goes on, and a class can't be called.
    if (Object.getPrototypeOf(page) !== Function.prototype || /^class\s*[{\w$]/.test(page.toString())) { // not class(a) { … }
        throw new Error(`${where}: page is a plain function, arrow function or method, not async, a generator or a class`);
    }
    // A method (page(arg) { … }) is no expression until it is a function's.
    const source = [page.toString(), 'function ' + page.toString()].find(isExpression);
    if (!source) throw new Error(`${where}: page can't be sent to the page as its source (${usage})`);
    let value;
    try {
        value = typeof mod.arg === 'function' ? mod.arg() : mod.arg; // on the module, for an arg() that uses this
    } catch (e) {
        throw new Error(`${where}: its arg function threw: ${located(e)}`);
    }
    if (typeof value?.then === 'function') throw new Error(`${where}: arg gave a promise: it gives its value at once (not async)`);
    let json;
    try {
        json = JSON.stringify(value);
    } catch {
        // a BigInt or a cycle: not JSON, as below
    }
    // JSON drops what it can't hold (a Set becomes {}, an undefined field goes), so the page would get another set-up.
    if (value !== undefined && (json === undefined || !util.isDeepStrictEqual(JSON.parse(json), value))) {
        throw new Error(`${where}: arg isn't JSON as it is, so it can't be sent to the page unchanged`);
    }
    return `(${source})(${json ?? ''});`;
}

// An error's message, with where in its file for a syntax error (Node gives that as its stack's first line).
function located(e) {
    const first = e instanceof SyntaxError && String(e.stack).split('\n')[0];
    return first && !first.startsWith('SyntaxError') ? `${first}: ${e.message}` : e.message;
}

function isExpression(source) {
    try {
        new vm.Script('(' + source + ')');
        return true;
    } catch (e) {
        return false;
    }
}

// The trace's events that ran the script's code (EvaluateScript, FunctionCall) and have a length.
function scriptEvents(trace, scriptPart) {
    return (JSON.parse(trace.toString('utf8')).traceEvents || []).filter(e =>
        (e.name === 'EvaluateScript' || e.name === 'FunctionCall') && typeof e.dur === 'number' &&
        String(e.args?.data?.url ?? '').includes(scriptPart));
}

// The script's evaluation among its events: its EvaluateScript event's length in ms, or null.
// Throws when the part names more than one script (its query left out): the time would be whichever came first.
function evaluationFrom(events, scriptPart) {
    const evaluations = events.filter(e => e.name === 'EvaluateScript').sort((a, b) => a.ts - b.ts);
    const scripts = [...new Set(evaluations.map(e => e.args.data.url.split('?')[0]))];
    if (scripts.length > 1) throw new Error(`--script ${scriptPart} matches more than one script: ${scripts.join(', ')}`);
    return evaluations.length ? evaluations[0].dur / 1000 : null;
}

// The script's evaluation in a Chromium trace (devtools.timeline), in ms, or null.
function evaluationMs(trace, scriptPart) {
    return evaluationFrom(scriptEvents(trace, scriptPart), scriptPart);
}

// The script's main-thread time in a trace, in ms: its evaluation, and its total with every call the browser made into
// it from then on (FunctionCall events whose function is the script's: listeners, timers), on the evaluation's thread,
// overlapping events counted once. Calls before it are the page a reload leaves; other threads and other scripts the
// part also names aren't the script's. Promise callbacks (microtasks) and calls into its wrappers from jellyfin-web's
// own code have no event of their own, so they aren't counted. Both null when it never ran.
function scriptTimes(trace, scriptPart) {
    const events = scriptEvents(trace, scriptPart);
    const evaluation = evaluationFrom(events, scriptPart);
    if (evaluation === null) return { evaluation: null, total: null };
    const start = events.filter(e => e.name === 'EvaluateScript').reduce((a, b) => (b.ts < a.ts ? b : a)), script = start.args.data.url.split('?')[0];
    const spans = events.filter(e => e.tid === start.tid && e.ts >= start.ts && e.args.data.url.split('?')[0] === script)
        .map(e => [e.ts, e.ts + e.dur]).sort((a, b) => a[0] - b[0]);
    let total = 0, end = -Infinity;
    for (const [from, to] of spans) if (to > end) { total += to - Math.max(from, end); end = to; }
    return { evaluation, total: total / 1000 };
}

function median(list) {
    const sorted = list.slice().sort((a, b) => a - b), mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// What the run found against its budgets: a line per set and per page error (pageError's), and whether it passed. An
// error thrown in the script fails the run (a script that throws early starts fast), and so does one in the --init
// script (the run would time the plugin as the server has it set up).
function verdict(times, budget, errors = [], scriptPart = '', totals = null, totalBudget = null) {
    const lines = [];
    let ok = true;
    const report = (label, list, limit) => {
        const m = median(list), pass = !limit || m <= limit;
        ok = ok && pass;
        lines.push(`${label}: median ${m.toFixed(1)} ms (${Math.min(...list).toFixed(1)}-${Math.max(...list).toFixed(1)})` +
            (limit ? `, budget ${limit} ms: ${pass ? 'ok' : 'OVER'}` : ''));
    };
    for (const set of ['first', 'later']) {
        const list = times[set];
        const missing = list.filter(v => v === null).length;
        if (missing) {
            ok = false;
            lines.push(`${LABEL[set]}: the script never ran in ${missing} of ${list.length} loads`);
            continue;
        }
        report(LABEL[set], list, budget[set]);
    }
    for (const set of totals ? ['first', 'later'] : []) {
        const list = totals[set].filter(v => v !== null);
        if (list.length) report(LABEL[set] + ', with its later work', list, totalBudget && totalBudget[set]);
    }
    for (const error of errors) {
        const own = scriptPart && error.url.includes(scriptPart), init = error.url === INIT_URL;
        ok = ok && !own && !init;
        lines.push(`${own ? 'error in the script' : init ? 'error in --init' : 'page error (not the script\'s)'}: ${error.text}`);
    }
    return { ok, lines };
}

// An uncaught error as Chromium reports it (Runtime.exceptionThrown's exceptionDetails): its first line, and the URL
// of the script it was thrown in: the top frame that has one (built-ins have none), or with no frames (a syntax error)
// the script's. Playwright's pageerror has neither for a syntax error or a thrown string.
function pageError(details) {
    const e = details.exception || {};
    const text = String(e.description ?? (e.value !== undefined ? e.value : details.text)).split('\n')[0];
    const url = (details.stackTrace?.callFrames || []).find(f => f.url)?.url ?? details.url ?? '';
    return { text, url };
}

// The app's file it serves for a request, as jellyfin-android's JellyfinWebViewClient.shouldInterceptRequest does:
// its injectionScript.js in place of jellyfin-web's main bundle (which then loads nativeshell.js, and the bundle again
// with ?deferred=true), and its /native/ files. Null for every other request.
function appAsset(url) {
    const { pathname, search } = new URL(url), lower = pathname.toLowerCase();
    if (/\/main\.[^/\s]+\.bundle\.js$/.test(lower) && !search.includes('deferred')) return 'injectionScript.js';
    if (lower.includes('/native/')) return path.basename(pathname);
    return null;
}

// The name in a build.yaml, quoted (either way) or not, with any comment after it left out.
function nameFromBuildYaml(text, file) {
    const match = text.match(/^name: *(?:"([^"]*)"|'([^']*)'|([^\s#][^#]*?)) *(?:#.*)?$/m);
    if (!match) throw new Error('no name in ' + file);
    return match[1] ?? match[2] ?? match[3];
}

// The server's entry for the plugin (the active one when it lists several versions), and this repository's other
// plugins installed beside it (Jellyfin's own, TMDb and the like, are always there and don't count), and those not
// running (not installed, or with their status when installed but not active).
function splitPlugins(plugins, name, ours) {
    const own = plugins.find(p => p.Name === name && p.Status === 'Active') || plugins.find(p => p.Name === name);
    const others = [...new Set(plugins.filter(p => p.Name !== name && ours.includes(p.Name)).map(p => p.Name))];
    const missing = ours.filter(n => n !== name && !plugins.some(p => p.Name === n && p.Status === 'Active'))
        .map(n => { const entry = plugins.find(p => p.Name === n); return entry ? `${n} (${entry.Status})` : n; });
    return { own, others, missing };
}

// This repository's plugins by the server's list (the others, Jellyfin's own TMDb and the like, don't count): the names
// of those active, of those listed but not, with their statuses (Disabled, Malfunctioned, NotSupported, Restart; one
// listed in several versions is active when one of them is, as in splitPlugins), and of those not listed. For
// tools/live-pages.js and the plugins' own live checks.
function pluginsToCheck(plugins, ours) {
    const active = [], inactive = [], absent = [];
    for (const name of ours) {
        const entries = plugins.filter(p => p.Name === name);
        if (entries.some(p => p.Status === 'Active')) active.push(name);
        else if (entries.length) inactive.push(`${name} (${entries.map(p => p.Status).join(', ')})`);
        else absent.push(name);
    }
    return { active, inactive, absent };
}

// ---- The live server ----

// The plugin's name as Jellyfin lists it: the name in its build.yaml.
function pluginName(folder) {
    const file = path.join(ROOT, folder, 'build.yaml');
    if (!fs.existsSync(file)) throw new Error('no plugin folder ' + folder + ' (with a build.yaml) in ' + ROOT);
    return nameFromBuildYaml(fs.readFileSync(file, 'utf8'), file);
}

// Every plugin's name, from the plugin folders as live-server.sh's "$ROOT"/*/build.yaml finds them: no hidden folder.
function ourPlugins() {
    return fs.readdirSync(ROOT).filter(d => !d.startsWith('.') && fs.existsSync(path.join(ROOT, d, 'build.yaml')))
        .map(pluginName);
}

// Every plugin the live server has, as { Name, Status }; throws when the server can't be reached or signed in to.
async function installedPlugins() {
    const json = { 'Content-Type': 'application/json', Authorization: AUTH };
    const signIn = await fetch(BASE + '/Users/AuthenticateByName', { method: 'POST', headers: json, body: JSON.stringify({ Username: 'admin', Pw: PASSWORD }) })
        .catch(e => { throw new Error('no live server at ' + BASE + ' (start it with tools/live-server.sh, inside the build lock): ' + e.message); });
    if (!signIn.ok) throw new Error('signing in to the live server failed: ' + signIn.status);
    const token = (await signIn.json()).AccessToken;
    const plugins = await fetch(BASE + '/Plugins', { headers: { Authorization: `${AUTH}, Token="${token}"` } });
    if (!plugins.ok) throw new Error('listing the live server\'s plugins failed: ' + plugins.status);
    return plugins.json();
}

// ---- Loading the page ----

// An app file's body in base64, read once (the page waits on the request while it's read), or null when missing.
const appFiles = new Map(), JS = [{ name: 'Content-Type', value: 'application/javascript' }];
function appFile(name) {
    if (!appFiles.has(name)) {
        const file = path.join(APP_ASSETS, name);
        appFiles.set(name, fs.existsSync(file) ? fs.readFileSync(file).toString('base64') : null);
    }
    return appFiles.get(name);
}

// A new context and page for the device, slowed, with the --init set-up (main's) before anything else.
async function slowPage(browser, device, errors, init) {
    const context = await browser.newContext(device.userAgent ? { userAgent: device.userAgent } : {});
    if (device.init) await context.addInitScript(device.init);
    if (init) await context.addInitScript({ content: init + '\n//# sourceURL=' + INIT_URL });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
        const error = pageError(exceptionDetails);
        errors.set(error.url + '\n' + error.text, error);
    });
    await cdp.send('Runtime.enable');
    if (device.app) {
        // Only these requests are paused, so every other one keeps the browser's cache (Playwright's page.route
        // turns the cache off for all of them).
        cdp.on('Fetch.requestPaused', ({ requestId, request }) => {
            let name, body;
            try {
                name = appAsset(request.url);
                body = name && appFile(name);
            } catch (e) {
                // A request left paused would hold the page until the load times out, with no word of why.
                console.error(`serving ${request.url} as the app failed: ${e.message}`);
                name = null;
            }
            const reply = !name ? cdp.send('Fetch.continueRequest', { requestId })
                : cdp.send('Fetch.fulfillRequest', { requestId, ...(body ? { responseCode: 200, responseHeaders: JS, body } : { responseCode: 404 }) });
            reply.catch(() => {}); // the page may be gone
        });
        // The requests appAsset can serve; it decides which it does (the deferred bundle it lets through). The patterns
        // match case, where the app lowercases first: jellyfin-web's paths are lowercase.
        await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/main.*.bundle.js*' }, { urlPattern: '*/native/*' }] });
    }
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: SLOWDOWN });
    return { context, page };
}

// One load by go(), traced: the script's times in ms (scriptTimes). A page that never goes quiet still has its trace read.
async function tracedLoad(browser, page, go, scriptPart) {
    await browser.startTracing(page, { categories: ['devtools.timeline'] });
    await go().catch(e => { if (e.name !== 'TimeoutError') throw e; });
    return scriptTimes(await browser.stopTracing(), scriptPart);
}

async function measure(browser, device, options) {
    const errors = new Map();
    const url = BASE + '/web/#/login';
    const times = { first: [], later: [] }, totals = { first: [], later: [] };
    const note = (set, t) => { times[set].push(t.evaluation); totals[set].push(t.total); };
    for (let i = 0; i < options.first; i++) {
        const { context, page } = await slowPage(browser, device, errors, options.setUp);
        note('first', await tracedLoad(browser, page, () => page.goto(url, QUIET), options.script));
        await context.close();
    }
    const { context, page } = await slowPage(browser, device, errors, options.setUp);
    await page.goto(url, { waitUntil: 'load' });
    for (let i = 0; i < options.later; i++) {
        note('later', await tracedLoad(browser, page, () => page.reload(QUIET), options.script));
    }
    await context.close();
    return { times, totals, errors: [...errors.values()] };
}

async function main() {
    let options;
    try {
        options = parseArgs(process.argv.slice(2));
    } catch (e) {
        console.error(e.message + '\n' + USAGE);
        process.exit(2);
    }
    // The set-up is read, or worked out, once: every page gets the same.
    const initFile = options.init || options.initModule;
    if (initFile) {
        const file = path.resolve(initFile);
        try {
            if (options.init && !fs.existsSync(file)) throw new Error('no --init file ' + file);
            options.setUp = options.init ? fs.readFileSync(file, 'utf8') : moduleScript(file);
        } catch (e) {
            console.error(e.message);
            process.exit(2);
        }
    }
    const shell = path.join(APP_ASSETS, 'nativeshell.js');
    if (options.android && !fs.existsSync(shell)) {
        console.error(`--android needs the app's scripts: no ${shell} (clone jellyfin-android there, or set JELLYFIN_ANDROID to a checkout)`);
        process.exit(2);
    }
    const name = pluginName(options.plugin);
    const plugins = await installedPlugins();
    const ours = ourPlugins();
    const { own, others, missing } = splitPlugins(plugins, name, ours);
    if (!own || own.Status !== 'Active') {
        console.error(`${name} isn't active on the live server (${own ? own.Status : 'not installed'}): ./build.sh --plugin ${options.plugin}, then JELLYFIN_LIVE_PLUGINS=${options.plugin} ./tools/live-server.sh, inside the build lock`);
        process.exit(2);
    }
    if (others.length && !options.together) {
        console.error(`also installed: ${others.join(', ')}. Check ${name} alone (JELLYFIN_LIVE_PLUGINS=${options.plugin} ./tools/live-server.sh, inside the build lock), or pass --together for the final check before a release.`);
        process.exit(2);
    }
    if (options.together && missing.length) {
        console.error(`--together needs every plugin installed and active; not running: ${missing.join(', ')}. Start the live server with every plugin (./tools/live-server.sh with no setting, inside the build lock).`);
        process.exit(2);
    }
    console.log(`${name} ${own.Version}, ${options.script}${initFile ? ', set up by ' + initFile : ''}, CPU slowed ${SLOWDOWN}x, ${options.first} first visits and ${options.later} reloads` +
        (others.length ? `; also installed: ${others.join(', ')}` : ', alone'));

    const { chromium } = require('playwright');
    const browser = await chromium.launch();
    let ok = true;
    try {
        for (const device of options.android ? Object.values(DEVICES) : [DEVICES.computer]) {
            const { times, totals, errors } = await measure(browser, device, options);
            const result = verdict(times, options.budget, errors, options.script, totals, options.total);
            ok = ok && result.ok;
            console.log(`\n${device.label}:`);
            for (const line of result.lines) console.log('  ' + line);
        }
    } finally {
        await browser.close();
    }
    console.log(ok ? '\nWithin budget.' : '\nOVER BUDGET, the script never ran, or it or --init threw.');
    process.exit(ok ? 0 : 1);
}

if (require.main === module) {
    main().catch(e => { console.error(e.message || e); process.exit(2); });
}
module.exports = { parseArgs, moduleScript, evaluationMs, scriptTimes, median, verdict, pageError, appAsset, APP_ASSETS,
    nameFromBuildYaml, splitPlugins, pluginsToCheck, ourPlugins, installedPlugins, DEVICES };
