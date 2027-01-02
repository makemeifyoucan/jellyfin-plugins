// The plugin's settings page (configPage.html) in a simulated jellyfin-web dashboard (jsdom), fed stored reports of
// every shape, including ones kept from before the server checked them.
// Run: NODE_PATH=/path/to/node_modules/with/jsdom node page.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { checks } = require('../../../tools/checks');

const html = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.HomeLoadProbe/Configuration/configPage.html'), 'utf8');

const { check, run, watch } = checks({ pageErrors: true });
const wait = ms => new Promise(r => setTimeout(r, ms));

const good = (device, homeDone, active) => ({
    received: '2026-11-30T10:00:00Z', device, cache: 'warm', client: { browser: 'Firefox', os: 'Linux', layout: 'desktop' },
    t: { fcp: 300, firstRow: 600, homeDone, lcp: 700, audiobooksRows: active ? 650 : undefined }, long: { totalMs: 40 },
    req: { api: { n: 10, kb: 50 } },
    audiobooks: active ? { active: true, requests: [{ path: '/Audiobooks/Home?limit=12', start: 100, end: 300 }, { path: '/Audiobooks/Client/audiobooks.js', start: 0, end: 50 }] } : { active: false }
});

async function open(samples, opts = {}) {
    const dom = new JSDOM(html, { url: 'http://srv/web/index.html#/configurationpage?name=HomeLoadProbe', runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
    const shown = { loading: 0, alerts: [], saved: 0, asked: 0 };
    w.Dashboard = {
        showLoadingMsg: () => { shown.loading++; },
        hideLoadingMsg: () => { shown.loading--; },
        processPluginConfigurationUpdateResult: () => { shown.loading--; shown.saved++; },
        alert: m => shown.alerts.push(m)
    };
    w.ApiClient = {
        getUrl: p => 'http://srv/' + p,
        getJSON: () => opts.results || (opts.resultsFail ? Promise.reject(new Error('500')) : Promise.resolve(JSON.parse(JSON.stringify(samples)))),
        getPluginConfiguration: () => (opts.firstSettings && !shown.asked++) ? opts.firstSettings : Promise.resolve({ Enabled: true, ShowResultOnDevice: true, MaxSamples: 500 }),
        updatePluginConfiguration: () => opts.saveFails ? Promise.reject(new Error('400')) : Promise.resolve({}),
        ajax: () => opts.clearFails ? Promise.reject(new Error('500')) : Promise.resolve()
    };
    const errors = watch(w);
    for (const s of w.document.querySelectorAll('script')) {
        w.eval(s.textContent);
    }
    w.document.querySelector('#HomeLoadProbePage').dispatchEvent(new w.Event('pageshow'));
    await wait(50);
    return { w, doc: w.document, shown, errors };
}

run(async () => {
    {
        const { w, doc, shown, errors } = await open([good('Desktop', 900, true), good('Desktop', 800, false)]);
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
        // The look Jellyfin's dashboard has: every part in its panel, the results before how to compare (phones show them in this order).
        const page = doc.querySelector('#HomeLoadProbePage');
        check('look: every table and the settings are in Jellyfin\'s panel', [...page.querySelectorAll('table, .hlpItem')].every(x => x.closest('.paperList')) && page.querySelectorAll('.paperList table').length === 3);
        check('look: the results come before how to compare', !!(doc.querySelector('#hlpRecent').compareDocumentPosition(doc.querySelector('.hlpHow')) & w.Node.DOCUMENT_POSITION_FOLLOWING));
        check('look: a load without DogEar is faded, one with it isn\'t', without.cells[1].querySelector('.hlpNothing') && !withRow.cells[1].querySelector('.hlpNothing'));
        check('look: in the latest measurements the device and DogEar\'s requests take a line each, the requests named', doc.querySelectorAll('#hlpRecent .hlpLine.hlpBare').length === 2 && doc.querySelectorAll('#hlpRecent .hlpLine:not(.hlpBare)').length === 2 && !doc.querySelector('#hlpSummary .hlpLine'));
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
        // A value the page shows, sent as an object that can't become text: one such report left the page empty and the
        // settings not filled in, so that a Save switched the probe off.
        const bad = { toString: 1, valueOf: 1 };
        for (const [name, part] of Object.entries({
            browser: { client: { browser: bad } }, model: { client: { browser: 'x', model: bad } }, os: { client: { browser: 'x', os: bad } },
            layout: { client: { browser: 'x', layout: bad } }, cache: { cache: bad }, timings: { t: { firstRow: bad, homeDone: bad } },
            requests: { req: { api: { n: bad, kb: bad } } }, 'DogEar requests': { audiobooks: { active: true, requests: [{ path: '/Audiobooks/Home', start: bad, end: bad }] } }
        })) {
            const { doc, shown, errors } = await open([{ ...good('Hostile', 900, true), ...part }, good('Desktop', 900, true)]);
            check(`1.0.6: an object for ${name}: the page draws both, settings filled in`, /Hostile/.test(doc.querySelector('#hlpRecent').textContent) && /Desktop/.test(doc.querySelector('#hlpRecent').textContent)
                && doc.querySelector('#Enabled').checked && errors.length === 0 && shown.loading === 0, errors.join(' | '));
        }
        const { doc, shown } = await open([], { resultsFail: true });
        check('1.0.6: results that don\'t load leave the settings filled in, spinner gone', doc.querySelector('#Enabled').checked && doc.querySelector('#MaxSamples').value === '500' && shown.loading === 0);
        check('results that don\'t load: says so, not that there are none', /could not be loaded/.test(doc.querySelector('#hlpLoadError').textContent) && !/No measurements/.test(doc.querySelector('#hlpSummary').textContent));
        const opts = {}, kept = await open([good('Desktop', 900, true)], opts), refresh = async () => { kept.doc.querySelector('#hlpRefresh').click(); await wait(50); };
        opts.resultsFail = true;
        await refresh();
        check('a refresh that fails leaves the results there, and says so', /Desktop/.test(kept.doc.querySelector('#hlpRecent').textContent) && /could not be loaded/.test(kept.doc.querySelector('#hlpLoadError').textContent));
        opts.resultsFail = false;
        await refresh();
        check('the next one that works takes the message away', kept.doc.querySelector('#hlpLoadError').textContent === '');
        doc.querySelector('#hlpDownload').click();
        check('a download before any results says so, and hands over nothing', shown.alerts.length === 1 && /nothing was downloaded/.test(shown.alerts[0]) && !doc.querySelector('a[download]'));
        kept.doc.addEventListener('click', e => { if (e.target.download) { e.preventDefault(); } }); // jsdom can't follow it
        Object.assign(kept.w.URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} });
        kept.doc.querySelector('#hlpDownload').click();
        check('and with results it hands over the file', kept.doc.querySelector('a[download="home-load-probe.json"]') && kept.shown.alerts.length === 0);
        opts.resultsFail = true;
        kept.w.confirm = () => true;
        kept.doc.querySelector('#hlpClear').click();
        await wait(50);
        check('what Clear deleted is gone from the page, though the next load fails', !/Desktop/.test(kept.doc.querySelector('#hlpRecent').textContent) && /could not be loaded/.test(kept.doc.querySelector('#hlpLoadError').textContent));
        opts.resultsFail = false;
        let late;
        opts.results = new Promise((_, no) => { late = no; });
        kept.doc.querySelector('#hlpRefresh').click();
        delete opts.results;
        await refresh();
        late(new Error('timeout'));
        await wait(50);
        check('an older load that fails after a newer one says nothing', /Desktop/.test(kept.doc.querySelector('#hlpRecent').textContent) && kept.doc.querySelector('#hlpLoadError').textContent === '');
    }
    {
        const { doc, shown, errors } = await open([]);
        check('page: Clear and Download show the keyboard\'s focus', /\.button-flat:focus \{ background: [^;]+; color: /.test(doc.querySelector('style').textContent));
        check('no reports: says so', /No measurements yet/.test(doc.querySelector('#hlpSummary').textContent) && errors.length === 0);
        check('no reports: no headings over nothing', doc.querySelectorAll('.hlpBlock h4').length === 0 && doc.querySelector('#hlpDiff').innerHTML === '' && doc.querySelector('#hlpRecent').innerHTML === '');
        doc.querySelector('#HomeLoadProbeForm').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
        await wait(50);
        check('save: saved, spinner gone', shown.saved === 1 && shown.loading === 0, JSON.stringify(shown));
    }
    for (const clearFails of [false, true]) {
        const { w, doc, shown, errors } = await open([], { clearFails });
        w.confirm = () => true;
        doc.querySelector('#hlpClear').click();
        await wait(50);
        check('clear: says so only when it failed, fails: ' + clearFails, shown.alerts.length === (clearFails ? 1 : 0) && shown.alerts.every(a => /Not everything could be deleted/.test(a)) && errors.length === 0, shown.alerts.join(' | ') + errors.join(' | '));
    }
    {
        // Save writes what the fields hold: before the settings are in them, that is the probe off.
        const { doc, shown, errors } = await open([], { firstSettings: Promise.reject(new Error('500')) });
        doc.querySelector('#HomeLoadProbeForm').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
        await wait(50);
        check('1.0.6: Save before the settings have loaded saves nothing, and says so', shown.saved === 0 && shown.alerts.length === 1 && /nothing was saved/.test(shown.alerts[0]) && shown.loading === 0 && errors.length === 0, JSON.stringify(shown));
    }
    {
        // Left and shown again (Jellyfin keeps the page) while the first visit's settings were still on their way: they
        // may have changed since, so that late answer fills nothing in.
        let answer;
        const { w, doc, shown } = await open([], { firstSettings: new Promise(r => { answer = r; }) });
        doc.querySelector('#HomeLoadProbePage').dispatchEvent(new w.Event('pageshow'));
        await wait(50);
        answer({ Enabled: false, ShowResultOnDevice: true, MaxSamples: 50 });
        await wait(50);
        check('1.0.6: settings asked for on an earlier visit fill nothing in', doc.querySelector('#Enabled').checked && doc.querySelector('#MaxSamples').value === '500' && shown.loading === 0, JSON.stringify(shown));
    }
    {
        const { doc } = await open([{ ...good('Long', 900, true), cache: 'c'.repeat(60000), client: { browser: 'b'.repeat(60000) } }]);
        check('1.0.6: a text of 60 KB is cut where the page shows it', /Long/.test(doc.querySelector('#hlpRecent').textContent) && doc.querySelector('#hlpRecent').textContent.length < 2000 && doc.querySelector('#hlpSummary').textContent.length < 2000);
    }
    {
        const { doc, shown, errors } = await open([], { saveFails: true });
        doc.querySelector('#HomeLoadProbeForm').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
        await wait(50);
        check('failed save: spinner gone, no errors', shown.saved === 0 && shown.loading === 0 && errors.length === 0, JSON.stringify(shown) + ' ' + errors.join(' | '));
    }
});
