// The plugin's settings page (configPage.html) in a simulated jellyfin-web dashboard (jsdom), fed stored reports of
// every shape, including ones kept from before the server checked them.
// Run: NODE_PATH=/path/to/node_modules/with/jsdom node page.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.HomeLoadProbe/Configuration/configPage.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail === undefined ? '' : detail); }
}
const wait = ms => new Promise(r => setTimeout(r, ms));

// A page script's rejected promise nobody handles. jsdom (24.1.3, Node 22) never fires unhandledrejection on the window:
// it reaches only Node's own event, which would otherwise end the suite with no FAIL line and no count. Each one goes in
// the open case's errors, and a last check counts them all.
const unhandled = [];
let errorsNow = null;
process.on('unhandledRejection', e => {
    const said = (e && e.stack) || String(e);
    unhandled.push(said);
    if (errorsNow) {
        errorsNow.push('unhandled: ' + said);
    }
});

const good = (device, homeDone, active) => ({
    received: '2026-11-30T10:00:00Z', device, cache: 'warm', client: { browser: 'Firefox', os: 'Linux', layout: 'desktop' },
    t: { fcp: 300, firstRow: 600, homeDone, lcp: 700, audiobooksRows: active ? 650 : undefined }, long: { totalMs: 40 },
    req: { api: { n: 10, kb: 50 } },
    audiobooks: active ? { active: true, requests: [{ path: '/Audiobooks/Home?limit=12', start: 100, end: 300 }, { path: '/Audiobooks/Client/audiobooks.js', start: 0, end: 50 }] } : { active: false }
});

async function open(samples, opts = {}) {
    const dom = new JSDOM(html, { url: 'http://srv/web/index.html#/configurationpage?name=HomeLoadProbe', runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
    const shown = { loading: 0, alerts: [], saved: 0 };
    w.Dashboard = {
        showLoadingMsg: () => { shown.loading++; },
        hideLoadingMsg: () => { shown.loading--; },
        processPluginConfigurationUpdateResult: () => { shown.loading--; shown.saved++; },
        alert: m => shown.alerts.push(m)
    };
    w.ApiClient = {
        getUrl: p => 'http://srv/' + p,
        getJSON: () => Promise.resolve(JSON.parse(JSON.stringify(samples))),
        getPluginConfiguration: () => Promise.resolve({ Enabled: true, ShowResultOnDevice: true, MaxSamples: 500 }),
        updatePluginConfiguration: () => opts.saveFails ? Promise.reject(new Error('400')) : Promise.resolve({}),
        ajax: () => Promise.resolve()
    };
    const errors = [];
    errorsNow = errors;
    w.addEventListener('error', e => errors.push(e.message));
    for (const s of w.document.querySelectorAll('script')) {
        w.eval(s.textContent);
    }
    w.document.querySelector('#HomeLoadProbePage').dispatchEvent(new w.Event('pageshow'));
    await wait(50);
    return { w, doc: w.document, shown, errors };
}

(async () => {
    {
        const { doc, shown, errors } = await open([good('Desktop', 900, true), good('Desktop', 800, false)]);
        const summary = doc.querySelector('#hlpSummary').textContent;
        check('reports: summary per device, with and without DogEar', /with/.test(summary) && /without/.test(summary) && /0\.90/.test(summary) && /0\.80/.test(summary), summary.slice(0, 200));
        check('reports: what DogEar adds', /\+0\.10|0\.10/.test(doc.querySelector('#hlpDiff').textContent), doc.querySelector('#hlpDiff').textContent.slice(0, 200));
        check('reports: DogEar requests listed, its own files left out', /Home 0\.10–0\.30/.test(doc.querySelector('#hlpRecent').textContent) && !/audiobooks\.js/.test(doc.querySelector('#hlpRecent').textContent));
        check('reports: settings loaded, spinner gone', doc.querySelector('#Enabled').checked && doc.querySelector('#MaxSamples').value === '500' && shown.loading === 0, shown.loading);
        check('reports: no errors', errors.length === 0, errors.join(' | '));
        // 1.0.4: on phones each row becomes a block, the column names beside the values.
        const rows = [...doc.querySelectorAll('#hlpSummary tbody tr')];
        const withRow = rows.find(r => r.cells[1].querySelector('b')), without = rows.find(r => !r.cells[1].querySelector('b'));
        check('1.0.4 page: each value cell names its column (shown on phones)', withRow && [...withRow.querySelectorAll('.hlpLabel')].map(l => l.textContent).join() ===
            'DogEar,Cache,Loads,First paint,First row,Home complete,Largest paint,DogEar rows,Busy,Requests', rows.map(r => r.innerHTML.slice(0, 200)).join(' / '));
        check('1.0.4 page: an empty cell is marked, so phones hide it (DogEar rows, without DogEar)', without && withRow &&
            [...without.querySelectorAll('.hlpEmpty .hlpLabel')].map(l => l.textContent).join() === 'DogEar rows' && !withRow.querySelector('.hlpEmpty'));
        check('1.0.4 page: colours only from Jellyfin\'s theme (no inline colours, hex only as a theme variable\'s fallback)', !/style="[^"]*color/.test(html) &&
            (html.match(/#[0-9a-fA-F]{6}\b|rgba?\(/g) || []).length === (html.match(/var\(--jf-palette-[\w-]+, (#[0-9a-fA-F]{6}|rgba?\()/g) || []).length);
    }
    {
        // kept from before 1.0.1: no timings, the wrong types, junk entries
        const odd = [
            null, 'text', 7,
            { received: '2026-11-30T10:00:00Z', device: 'Old phone' },
            { received: '2026-11-30T10:00:00Z', device: 'Wrong types', t: 'x', long: 5, req: 'y', client: 'z', audiobooks: 'w' },
            { received: '2026-11-30T10:00:00Z', device: 'Bad requests', t: {}, audiobooks: { active: true, requests: { path: 1 } } },
            { received: '2026-11-30T10:00:00Z', device: 'Bad paths', t: { homeDone: 'soon' }, audiobooks: { active: true, requests: [null, { path: 5 }, { path: '/Audiobooks/Home' }] } },
            good('Desktop <b>', 900, true)
        ];
        const { doc, shown, errors } = await open(odd);
        const recent = doc.querySelector('#hlpRecent');
        check('malformed reports: the page still draws', !!recent.querySelector('table') && /Old phone/.test(recent.textContent) && /Bad paths/.test(recent.textContent), recent.textContent.slice(0, 200));
        check('malformed reports: good entries kept beside them', /Home 0\.10–0\.30/.test(recent.textContent));
        check('malformed reports: names escaped', !doc.querySelector('#hlpRecent b b') && /Desktop <b>/.test(recent.textContent));
        check('malformed reports: no errors, spinner gone', errors.length === 0 && shown.loading === 0, errors.join(' | '));
    }
    {
        const { doc, shown, errors } = await open([]);
        check('no reports: says so', /No measurements yet/.test(doc.querySelector('#hlpSummary').textContent) && errors.length === 0);
        doc.querySelector('#HomeLoadProbeForm').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
        await wait(50);
        check('save: saved, spinner gone', shown.saved === 1 && shown.loading === 0, JSON.stringify(shown));
    }
    {
        const { doc, shown, errors } = await open([], { saveFails: true });
        doc.querySelector('#HomeLoadProbeForm').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
        await wait(50);
        check('failed save: spinner gone, no errors', shown.saved === 0 && shown.loading === 0 && errors.length === 0, JSON.stringify(shown) + ' ' + errors.join(' | '));
    }

    await wait(200); // a rejection the last case's page leaves a little later still counts
    check('no promise rejected unhandled', unhandled.length === 0, unhandled.join(' | '));
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
