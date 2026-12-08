'use strict';
// How long a device script takes to start in a real Jellyfin, held to a budget: the start-up check the root CLAUDE.md
// (*Scripts every device loads*) asks of every device script over 2,000 lines.
//
//   JELLYFIN_LIVE_PLUGINS=<Folder> ./tools/live-server.sh
//   node tools/live-start.js --plugin <Folder> --script <url part> --budget <first>,<later> [--android]
//                            [--first <n>] [--later <n>]
//
//   --plugin   the plugin folder whose script it is; it must be installed and active on the live server. This
//              repository's other plugins installed beside it are named (alone is the rule, except in the final check
//              before a release).
//   --script   a part of the script's URL that names it alone, as the page loads it: WebClientFixes/fixes.js
//   --budget   the most the median may take, in ms, of the first visits and of the reloads: 80,25
//   --android  also as the Android app (its user agent, and window.NativeInterface before the page), where a script
//              may start more
//   --first, --later   how many first visits (default 5) and reloads (default 10)
//
// Loads the web client at #/login (no sign-in: device scripts start before jellyfin-web) in Chromium with the CPU
// slowed 4 times, to stand in for a phone: first visits in a new browser context each (downloaded and compiled), then
// reloads in one context (from the cache). Each load is traced; the script's time is its EvaluateScript event (compile
// and run). Fails when a median passes its budget, or the script never ran. Prints each median and the page's errors.
// Uses the Playwright that comes with the cloud container (require('playwright') works from any folder).
const fs = require('fs');
const path = require('path');

const BASE = 'http://127.0.0.1:8096';
const PASSWORD = process.env.JELLYFIN_LIVE_PASSWORD || 'live-test';
const AUTH = 'MediaBrowser Client="live-start", Device="container", DeviceId="jellyfin-plugins-live-start", Version="1.0"';
const ROOT = path.join(__dirname, '..');
const SLOWDOWN = 4;
// After the page's load event and the script's response: how long the network stays quiet before a load counts as
// done, and the most a load may take. The quiet window catches a script that another script adds after the load event.
const QUIET_MS = 500;
const LOAD_TIMEOUT_MS = 30000;
const DEVICES = {
    computer: { label: 'As a computer\'s browser' },
    android: {
        label: 'As the Android app',
        userAgent: 'Mozilla/5.0 (Linux; Android 16; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.0.0 Mobile Safari/537.36',
        init: () => { window.NativeInterface = {}; }
    }
};
const LABEL = { first: 'first visits', later: 'reloads' };
const USAGE = 'usage: node tools/live-start.js --plugin <Folder> --script <url part> --budget <first>,<later> [--android] [--first <n>] [--later <n>]';

// ---- Pure helpers (tools/tests/live-start.test.js) ----

// The options, or throws with what is wrong.
function parseArgs(argv) {
    const options = { android: false, first: 5, later: 10 };
    for (let i = 0; i < argv.length; i++) {
        const name = argv[i];
        if (name === '--android') {
            options.android = true;
            continue;
        }
        if (!['--plugin', '--script', '--budget', '--first', '--later'].includes(name)) throw new Error('unknown option: ' + name);
        const value = argv[++i];
        if (value === undefined || value.startsWith('--')) throw new Error(name + ' needs a value');
        options[name.slice(2)] = value;
    }
    for (const name of ['plugin', 'script', 'budget']) {
        if (!options[name]) throw new Error('--' + name + ' is required');
    }
    const [first, later, ...extra] = options.budget.split(',').map(Number);
    if (extra.length || !(first > 0 && later > 0)) throw new Error('--budget is two numbers of ms, first visits and reloads: 80,25');
    options.budget = { first, later };
    for (const name of ['first', 'later']) {
        options[name] = Number(options[name]);
        if (!Number.isInteger(options[name]) || options[name] < 1) throw new Error('--' + name + ' is a whole number of loads, 1 or more');
    }
    return options;
}

// The script's evaluation in a Chromium trace (devtools.timeline): its EvaluateScript event's length in ms, or null.
// Throws when the part names more than one script (its query left out): the time would be whichever came first.
function evaluationMs(trace, scriptPart) {
    const events = (JSON.parse(trace.toString('utf8')).traceEvents || []).filter(e => e.name === 'EvaluateScript' &&
        String(e.args?.data?.url ?? '').includes(scriptPart) && typeof e.dur === 'number');
    const scripts = [...new Set(events.map(e => e.args.data.url.split('?')[0]))];
    if (scripts.length > 1) throw new Error(`--script ${scriptPart} matches more than one script: ${scripts.join(', ')}`);
    return events.length ? events[0].dur / 1000 : null;
}

function median(list) {
    const sorted = list.slice().sort((a, b) => a - b), mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// What the run found against its budgets: a line per set, and whether it passed.
function verdict(times, budget) {
    const lines = [];
    let ok = true;
    for (const set of ['first', 'later']) {
        const list = times[set];
        const missing = list.filter(v => v === null).length;
        if (missing) {
            ok = false;
            lines.push(`${LABEL[set]}: the script never ran in ${missing} of ${list.length} loads`);
            continue;
        }
        const m = median(list);
        const pass = m <= budget[set];
        ok = ok && pass;
        lines.push(`${LABEL[set]}: median ${m.toFixed(1)} ms (${Math.min(...list).toFixed(1)}-${Math.max(...list).toFixed(1)}), budget ${budget[set]} ms: ${pass ? 'ok' : 'OVER'}`);
    }
    return { ok, lines };
}

// ---- The live server ----

// The plugin's name as Jellyfin lists it: the name in its build.yaml.
function pluginName(folder) {
    const file = path.join(ROOT, folder, 'build.yaml');
    if (!fs.existsSync(file)) throw new Error('no plugin folder ' + folder + ' (with a build.yaml) in ' + ROOT);
    return fs.readFileSync(file, 'utf8').match(/^name: *"(.*)"/m)[1];
}

// Every plugin the live server has, as { Name, Status }; throws when the server can't be reached or signed in to.
async function installedPlugins() {
    const json = { 'Content-Type': 'application/json', Authorization: AUTH };
    const signIn = await fetch(BASE + '/Users/AuthenticateByName', { method: 'POST', headers: json, body: JSON.stringify({ Username: 'admin', Pw: PASSWORD }) })
        .catch(e => { throw new Error('no live server at ' + BASE + ' (start it with tools/live-server.sh): ' + e.message); });
    if (!signIn.ok) throw new Error('signing in to the live server failed: ' + signIn.status);
    const token = (await signIn.json()).AccessToken;
    const plugins = await fetch(BASE + '/Plugins', { headers: { Authorization: `${AUTH}, Token="${token}"` } });
    if (!plugins.ok) throw new Error('listing the live server\'s plugins failed: ' + plugins.status);
    return plugins.json();
}

// ---- Loading the page ----

async function slowPage(browser, device, errors) {
    const context = await browser.newContext(device.userAgent ? { userAgent: device.userAgent } : {});
    if (device.init) await context.addInitScript(device.init);
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: SLOWDOWN });
    return { context, page };
}

// One load by go(), traced until the script has come and the network has been quiet: the script's evaluation in ms.
async function tracedLoad(browser, page, go, scriptPart) {
    let pending = 0, last = Date.now();
    const onRequest = () => { pending++; last = Date.now(); };
    const onDone = () => { pending = Math.max(0, pending - 1); last = Date.now(); };
    page.on('request', onRequest);
    page.on('requestfinished', onDone);
    page.on('requestfailed', onDone);
    await browser.startTracing(page, { categories: ['devtools.timeline'] });
    try {
        const script = page.waitForResponse(r => r.url().includes(scriptPart), { timeout: LOAD_TIMEOUT_MS }).catch(() => null);
        await go();
        await script;
        const end = Date.now() + LOAD_TIMEOUT_MS;
        while (Date.now() < end && (pending > 0 || Date.now() - last < QUIET_MS)) await page.waitForTimeout(100);
    } finally {
        page.off('request', onRequest);
        page.off('requestfinished', onDone);
        page.off('requestfailed', onDone);
    }
    return evaluationMs(await browser.stopTracing(), scriptPart);
}

async function measure(browser, device, options) {
    const errors = [];
    const url = BASE + '/web/#/login';
    const times = { first: [], later: [] };
    for (let i = 0; i < options.first; i++) {
        const { context, page } = await slowPage(browser, device, errors);
        times.first.push(await tracedLoad(browser, page, () => page.goto(url, { waitUntil: 'load' }), options.script));
        await context.close();
    }
    const { context, page } = await slowPage(browser, device, errors);
    await page.goto(url, { waitUntil: 'load' });
    for (let i = 0; i < options.later; i++) {
        times.later.push(await tracedLoad(browser, page, () => page.reload({ waitUntil: 'load' }), options.script));
    }
    await context.close();
    return { times, errors: [...new Set(errors)] };
}

async function main() {
    let options;
    try {
        options = parseArgs(process.argv.slice(2));
    } catch (e) {
        console.error(e.message + '\n' + USAGE);
        process.exit(2);
    }
    const name = pluginName(options.plugin);
    const plugins = await installedPlugins();
    const own = plugins.find(p => p.Name === name);
    if (!own || own.Status !== 'Active') {
        console.error(`${name} isn't active on the live server (${own ? own.Status : 'not installed'}): ./build.sh --plugin ${options.plugin}, then JELLYFIN_LIVE_PLUGINS=${options.plugin} ./tools/live-server.sh`);
        process.exit(2);
    }
    // Jellyfin's own plugins (TMDb, MusicBrainz and the like) are always there: only this repository's count.
    const ours = fs.readdirSync(ROOT).filter(d => fs.existsSync(path.join(ROOT, d, 'build.yaml'))).map(pluginName);
    const others = plugins.filter(p => p !== own && ours.includes(p.Name)).map(p => p.Name);
    console.log(`${name} ${own.Version}, ${options.script}, CPU slowed ${SLOWDOWN}x, ${options.first} first visits and ${options.later} reloads` +
        (others.length ? `; also installed: ${others.join(', ')}` : ', alone'));

    const { chromium } = require('playwright');
    const browser = await chromium.launch();
    let ok = true;
    try {
        for (const device of options.android ? Object.values(DEVICES) : [DEVICES.computer]) {
            const { times, errors } = await measure(browser, device, options);
            const result = verdict(times, options.budget);
            ok = ok && result.ok;
            console.log(`\n${device.label}:`);
            for (const line of result.lines) console.log('  ' + line);
            for (const error of errors) console.log('  page error: ' + error);
        }
    } finally {
        await browser.close();
    }
    console.log(ok ? '\nWithin budget.' : '\nOVER BUDGET, or the script never ran.');
    process.exit(ok ? 0 : 1);
}

if (require.main === module) {
    main().catch(e => { console.error(e.message || e); process.exit(2); });
}
module.exports = { parseArgs, evaluationMs, median, verdict };
