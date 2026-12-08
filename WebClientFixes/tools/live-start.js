'use strict';
// The startup guard: how long Web Client Fixes' script takes to start in a real Jellyfin, held to a budget.
//   ./build.sh --plugin WebClientFixes && JELLYFIN_LIVE_PLUGINS=WebClientFixes ./tools/live-server.sh
//   node WebClientFixes/tools/live-start.js
// (Before a release, again with every plugin installed: ./tools/live-server.sh with no setting.)
// Loads the web client in Chromium with the CPU slowed SLOWDOWN times, to stand in for a phone: FIRST times as a device's
// first visit (a new browser context each time: the script downloaded and compiled), then LATER times reloaded (from the
// cache). Each time it reads, from Chromium's trace, how long compiling and running the script took, and how long the
// script took from its first line to the end of its start (window.__webClientFixes.startMs). Fails when the median of
// either passes its budget. Every fix runs as the server has it (all on, by default); the page needs no sign-in, as the
// script starts before jellyfin-web.
const { chromium } = require('playwright');

const BASE = 'http://127.0.0.1:8096/web/';
const FIRST = 5;
const LATER = 10;
const SLOWDOWN = 4;
// Budgets for the script's evaluation (compile and run), in ms at SLOWDOWN: the medians of the first and later loads.
// With 46 fixes on (0.24, in the cloud container): about 20-30 ms and 8 ms.
const BUDGET = { first: 60, later: 25 };

// The evaluation of fixes.js in a Chromium trace: its EvaluateScript event's length, in ms.
function evaluation(trace) {
    const events = JSON.parse(trace.toString('utf8')).traceEvents || [];
    const e = events.find(x => x.name === 'EvaluateScript' && x.args && x.args.data && /WebClientFixes\/fixes\.js/.test(x.args.data.url || ''));
    return e && typeof e.dur === 'number' ? e.dur / 1000 : null;
}

const median = list => { const s = list.slice().sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const ms = v => (v === null || v === undefined ? '?' : v.toFixed(1) + ' ms');

// The script on one load of page: its window object's figures and the evaluation's length from the trace.
async function load(browser, page, go) {
    await browser.startTracing(page, { categories: ['devtools.timeline'] });
    await go();
    const info = await page.evaluate(() => {
        const W = window.__webClientFixes;
        return W ? { startMs: W.startMs, fixes: Object.keys(W.fixes).length, version: W.version } : null;
    });
    return { info, evalMs: evaluation(await browser.stopTracing()) };
}

async function slowPage(browser, errors) {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: SLOWDOWN });
    return { context, page };
}

(async () => {
    const browser = await chromium.launch();
    const errors = [], first = [], later = [];
    for (let i = 0; i < FIRST; i++) {
        const { context, page } = await slowPage(browser, errors);
        first.push(await load(browser, page, () => page.goto(BASE + '#/login', { waitUntil: 'load' })));
        if (i < FIRST - 1) {
            await context.close();
            continue;
        }
        for (let j = 0; j < LATER; j++) {
            later.push(await load(browser, page, () => page.reload({ waitUntil: 'load' })));
        }
    }
    await browser.close();

    let failed = 0;
    const check = (name, ok, detail) => {
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
        failed += ok ? 0 : 1;
    };
    const runs = first.concat(later);
    const info = (runs.find(r => r.info) || {}).info;
    if (info) {
        console.log(`     fixes.js ${info.version}, ${info.fixes} fixes on, CPU slowed ${SLOWDOWN}x`);
    }
    check('the script ran and was timed on every load', runs.every(r => r.info && typeof r.info.startMs === 'number' && r.evalMs !== null),
        runs.filter(r => !r.info || typeof r.info.startMs !== 'number' || r.evalMs === null).length + ' of ' + runs.length + ' not');
    [['first', first], ['later', later]].forEach(([name, list]) => {
        const evalMs = median(list.map(r => (r.evalMs === null ? Infinity : r.evalMs)));
        const startMs = median(list.map(r => (r.info && typeof r.info.startMs === 'number' ? r.info.startMs : Infinity)));
        check(`${name} loads: compiled and ran within ${BUDGET[name]} ms (the median of ${list.length})`, evalMs <= BUDGET[name],
            `${ms(evalMs)}, its start ${ms(startMs)} (each: ${list.map(r => ms(r.evalMs)).join(', ')})`);
    });
    check('no script errors', !errors.length, errors.join(' | '));
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
