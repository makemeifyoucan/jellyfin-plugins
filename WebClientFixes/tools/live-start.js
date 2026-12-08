'use strict';
// The startup guard: how long Web Client Fixes' script takes to start in a real Jellyfin, held to a budget.
//   ./build.sh --plugin WebClientFixes && JELLYFIN_LIVE_PLUGINS=WebClientFixes ./tools/live-server.sh
//   node WebClientFixes/tools/live-start.js
// (Before a release, again with every plugin installed: ./tools/live-server.sh with no setting.)
// Loads the web client in Chromium with the CPU slowed SLOWDOWN times, to stand in for a phone, as a computer's browser
// and as the Android app (its user agent and NativeInterface, where the app's fixes start): FIRST times as a device's
// first visit (a new browser context each time: the script downloaded and compiled), then LATER times reloaded (from
// the cache). Each time it reads, from Chromium's trace, how long compiling and running the script took, and how long the
// script took from its first line to the end of its start (window.__webClientFixes.startMs). Fails when either median
// passes its budget, or when a fix in the script isn't on (the budgets are for every fix running). The live server
// keeps its settings between runs, so every switch is turned on for the run and the saved settings put back after it.
// The page needs no sign-in, as the script starts before jellyfin-web; the last reload waits for the whole page, for
// script errors.
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = 'http://127.0.0.1:8096/web/';
const SETTINGS = 'http://127.0.0.1:8096/Plugins/5c06f9a1-db75-4a1f-9e8a-be7e667c082d/Configuration'; // Plugin.PluginGuid
const AUTH = 'MediaBrowser Client="live-start", Device="container", DeviceId="jellyfin-plugins-live", Version="1.0"';
const FIRST = 5;
const LATER = 10;
const SLOWDOWN = 4;
// Budgets for the script's evaluation (compile and run), in ms at SLOWDOWN: the medians of the first and later loads.
// With every switch on (0.24, in the cloud container): first visits 20-40 ms, reloads 8 ms.
const BUDGET = { first: 80, later: 25 };
const DEVICES = [
    ['a computer', {}],
    ['the Android app', {
        userAgent: 'Mozilla/5.0 (Linux; Android 16; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.0.0 Mobile Safari/537.36',
        init: () => { window.NativeInterface = {}; }
    }]
];
const SCRIPT = path.join(__dirname, '../Jellyfin.Plugin.WebClientFixes/Web/fixes.js');
const IN_SCRIPT = [...fs.readFileSync(SCRIPT, 'utf8').matchAll(/^ {4}FIXES\['([a-z-]+)'\] = /gm)].map(m => m[1]);

// The evaluation of fixes.js in a Chromium trace: its EvaluateScript event's length, in ms.
function evaluation(trace) {
    const events = JSON.parse(trace.toString('utf8')).traceEvents || [];
    const e = events.find(x => x.name === 'EvaluateScript' && x.args && x.args.data && /WebClientFixes\/fixes\.js/.test(x.args.data.url || ''));
    return e && typeof e.dur === 'number' ? e.dur / 1000 : null;
}

// Signs in as the live server's admin; returns a call to the API with that sign-in.
async function api() {
    const signIn = await fetch('http://127.0.0.1:8096/Users/AuthenticateByName', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: AUTH },
        body: JSON.stringify({ Username: 'admin', Pw: process.env.JELLYFIN_LIVE_PASSWORD || 'live-test' })
    });
    if (!signIn.ok) {
        throw new Error('couldn\'t sign in as admin: ' + signIn.status);
    }
    const auth = AUTH + ', Token="' + (await signIn.json()).AccessToken + '"';
    return async (url, body) => {
        const r = await fetch(url, body === undefined ? { headers: { Authorization: auth } }
            : { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify(body) });
        if (!r.ok) {
            throw new Error(url + ': ' + r.status);
        }
        return body === undefined ? r.json() : null;
    };
}

const median = list => { const s = list.slice().sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const ms = v => (v === null || v === undefined ? '?' : v.toFixed(1) + ' ms');

async function slowPage(browser, device, errors) {
    const context = await browser.newContext(device.userAgent ? { userAgent: device.userAgent } : {});
    if (device.init) {
        await context.addInitScript(device.init);
    }
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: SLOWDOWN });
    return { context, page };
}

// One load of page by go(), traced until the script has started: its evaluation's length and the script's figures.
async function load(browser, page, go) {
    await browser.startTracing(page, { categories: ['devtools.timeline'] });
    await go();
    await page.waitForFunction(() => window.__webClientFixes && 'startMs' in window.__webClientFixes, null, { timeout: 30000 });
    const W = await page.evaluate(() => ({ startMs: window.__webClientFixes.startMs, on: Object.keys(window.__webClientFixes.fixes), version: window.__webClientFixes.version }));
    return { ...W, evalMs: evaluation(await browser.stopTracing()) };
}

(async () => {
    const call = await api(), saved = await call(SETTINGS), allOn = { ...saved };
    // Every switch: each bool in PluginConfiguration is a fix's, or AutoRetire (on by default).
    Object.keys(allOn).filter(k => typeof allOn[k] === 'boolean').forEach(k => { allOn[k] = true; });
    await call(SETTINGS, allOn);
    const browser = await chromium.launch();
    let failed = 0;
    const check = (name, ok, detail) => {
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
        failed += ok ? 0 : 1;
    };
    try {
        for (const [name, device] of DEVICES) {
            const errors = [], first = [], later = [];
            let open = null;
            for (let i = 0; i < FIRST; i++) {
                if (open) {
                    await open.context.close();
                }
                open = await slowPage(browser, device, errors);
                const page = open.page;
                first.push(await load(browser, page, () => page.goto(BASE + '#/login', { waitUntil: 'commit' })));
            }
            for (let j = 0; j < LATER; j++) {
                const last = j === LATER - 1;
                later.push(await load(browser, open.page, () => open.page.reload({ waitUntil: last ? 'load' : 'commit' })));
            }
            await open.context.close();

            const runs = first.concat(later), off = IN_SCRIPT.filter(id => runs[0].on.indexOf(id) < 0);
            console.log(`     ${name}: fixes.js ${runs[0].version}, ${runs[0].on.length} fixes on, CPU slowed ${SLOWDOWN}x`);
            check(`${name}: every fix in the script on`, !off.length, off.join(', '));
            const untimed = runs.filter(r => typeof r.startMs !== 'number' || r.evalMs === null);
            check(`${name}: the script timed on every load`, !untimed.length, untimed.length + ' of ' + runs.length + ' not');
            [['first', first], ['later', later]].forEach(([kind, list]) => {
                const evalMs = median(list.map(r => (r.evalMs === null ? Infinity : r.evalMs)));
                check(`${name}: ${kind} loads compiled and ran within ${BUDGET[kind]} ms (the median of ${list.length})`, evalMs <= BUDGET[kind],
                    `${ms(evalMs)}, its start ${ms(median(list.map(r => r.startMs)))} (each: ${list.map(r => ms(r.evalMs)).join(', ')})`);
            });
            check(`${name}: no script errors`, !errors.length, errors.join(' | '));
        }
    } finally {
        await browser.close();
        await call(SETTINGS, saved);
    }
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
