// The plugin's settings page (configPage.html) in a simulated jellyfin-web dashboard (jsdom): settings loaded and
// saved, the scheduled restart and the recent restarts drawn from the server's state, odd states included.
// Run: node page.test.js (jsdom from the repository's node_modules)
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.ServerControlInterface/Configuration/configPage.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail === undefined ? '' : detail); }
}
const wait = ms => new Promise(r => setTimeout(r, ms));

const now = Date.now();
const iso = ms => new Date(ms).toISOString();
const fullStatus = {
    BootId: 'b', PendingRestart: true,
    WaitingPlugins: [{ Name: 'DogEar', Version: '0.9.2.0', Status: 'Restart' }, { Name: 'Old', Version: '1.0', Status: 'Deleted' }],
    FailedPlugins: [{ Name: 'Broken', Version: '2.0', Status: 'Malfunctioned' }],
    Streams: [{ User: 'Sam' }], Tasks: [],
    Plan: { Mode: 'idle', By: 'admin', CreatedUtc: iso(now) },
    TypicalSeconds: 24.6,
    History: [
        { StoppedUtc: iso(now - 60000), ReadyUtc: iso(now - 35000), Seconds: 25, Kind: 'restart', By: 'admin', How: 'idle', FailedPlugins: ['Broken 2.0'] },
        { StoppedUtc: iso(now - 7200000), ReadyUtc: iso(now - 7100000), Seconds: 100, Kind: 'shutdown', FailedPlugins: [] },
        { StoppedUtc: null, ReadyUtc: iso(now - 9000000), Seconds: null, Kind: 'unexpected', FailedPlugins: [] },
        { StoppedUtc: iso(now - 9900000), ReadyUtc: iso(now - 9890000), Seconds: 0.4, Kind: 'restart', FailedPlugins: [] },
        { ReadyUtc: iso(now - 10000000), Kind: 'first', FailedPlugins: [] }
    ]
};

async function open(status, opts = {}) {
    const dom = new JSDOM(html, { url: 'http://srv/web/index.html#/configurationpage?name=Server%20Control%20Interface', runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
    const shown = { loading: 0, alerts: [], saved: 0, ajax: [], updated: null, opened: 0 };
    w.Dashboard = {
        showLoadingMsg: () => { shown.loading++; },
        hideLoadingMsg: () => { shown.loading--; },
        processPluginConfigurationUpdateResult: () => { shown.loading--; shown.saved++; },
        alert: m => shown.alerts.push(m)
    };
    const config = Object.assign({ ReplaceRestartButton: true, ShowRestartCard: false, ReloadWhenBack: true, CountdownMinutes: 10, ViewerMessage: 'Back soon.' }, opts.config);
    w.ApiClient = {
        getUrl: p => 'http://srv/' + p,
        getJSON: () => status instanceof Error ? Promise.reject(status) : Promise.resolve(JSON.parse(JSON.stringify(status))),
        getPluginConfiguration: () => Promise.resolve(Object.assign({}, config)),
        updatePluginConfiguration: (id, c) => { shown.updated = c; return opts.saveFails ? Promise.reject(new Error('400')) : Promise.resolve({}); },
        ajax: o => { shown.ajax.push(o); return Promise.resolve(); }
    };
    if (opts.withScript) {
        w.ServerControlInterface = { openRestartDialog: () => { shown.opened++; } };
    }
    w.confirm = () => false;
    const errors = [];
    w.addEventListener('error', e => errors.push(e.message));
    w.onunhandledrejection = e => errors.push(String(e.reason));
    for (const s of w.document.querySelectorAll('script')) {
        w.eval(s.textContent);
    }
    w.document.querySelector('#ServerControlInterfacePage').dispatchEvent(new w.Event('pageshow'));
    await wait(50);
    return { w, doc: w.document, shown, errors };
}

(async () => {
    {
        const { doc, shown, errors } = await open(fullStatus, { withScript: true });
        check('settings: loaded, spinner gone', doc.querySelector('#ReplaceRestartButton').checked && !doc.querySelector('#ShowRestartCard').checked &&
            doc.querySelector('#ReloadWhenBack').checked && doc.querySelector('#CountdownMinutes').value === '10' &&
            doc.querySelector('#ViewerMessage').value === 'Back soon.' && shown.loading === 0, shown.loading);
        const plan = doc.querySelector('#sciPlan').textContent;
        check('plan: the scheduled restart, in words, with a dot', /When nobody is watching: waiting for 1 stream/.test(plan) && /Asked by admin/.test(plan) &&
            !!doc.querySelector('#sciPlan .sciDot'), plan);
        check('plan: Cancel offered', !doc.querySelector('#sciCancel').classList.contains('hide'));
        check('plan: plugins waiting, a removed one marked', /DogEar 0\.9\.2\.0, Old 1\.0 \(removed\)/.test(plan), plan);
        check('plan: a failed plugin in error text', /Failed to load: Broken 2\.0/.test(doc.querySelector('#sciPlan .sciError').textContent));
        const history = doc.querySelector('#sciHistory');
        check('history: usual time', /Usually back in 25s/.test(history.textContent), history.textContent.slice(0, 100));
        const rows = [...history.querySelectorAll('tbody tr')];
        check('history: one row per restart', rows.length === 5);
        check('history: how, in words', /Restart, when nobody was watching/.test(rows[0].textContent) && /Shut down, then started again/.test(rows[1].textContent) &&
            /Started without stopping cleanly/.test(rows[2].textContent) && /First start with this plugin/.test(rows[4].textContent), rows.map(r => r.textContent).join(' / '));
        check('history: a crash is error text', !!rows[2].querySelector('.sciError'));
        check('history: durations as words with units', /25s/.test(rows[0].textContent) && /1m 40s/.test(rows[1].textContent) && /Under 1s/.test(rows[3].textContent));
        check('history: no duration without a clean stop, faded', rows[2].cells[1].querySelector('.sciNothing') !== null);
        check('history: failed plugins named, all loaded faded', /Failed: Broken 2\.0/.test(rows[0].textContent) && rows[1].querySelector('.sciNothing') && /All loaded/.test(rows[1].textContent));
        check('history: each value cell names its column (shown on phones)', [...rows[0].querySelectorAll('.sciLabel')].map(l => l.textContent).join() === 'Took,How,Asked by,Plugins');
        check('history: empty cells marked, so phones hide them', rows[1].cells[3].classList.contains('sciEmpty') && !rows[0].cells[3].classList.contains('sciEmpty'));
        doc.querySelector('#sciRestart').click();
        check('Restart… opens the page script\'s dialog', shown.opened === 1);
        doc.querySelector('#sciCancel').click();
        await wait(20);
        check('Cancel restart: DELETE on the server', shown.ajax.length === 1 && shown.ajax[0].type === 'DELETE' && /ServerControlInterface\/Restart$/.test(shown.ajax[0].url));
        check('no errors', errors.length === 0, errors.join(' | '));
        check('colours only from Jellyfin\'s theme (no inline colours, hex only as a theme variable\'s fallback)', !/style="[^"]*color/.test(html) &&
            (html.match(/#[0-9a-fA-F]{6}\b|rgba?\(/g) || []).length === (html.match(/var\(--jf-palette-[\w-]+, (#[0-9a-fA-F]{6}|rgba?\()/g) || []).length);
        check('design: one style block scoped under the page id', (html.match(/<style>/g) || []).length === 1 &&
            html.split('<style>')[1].split('</style>')[0].split('\n').filter(l => /\{/.test(l) && !/@media/.test(l)).every(l => /#ServerControlInterfacePage/.test(l)));
    }
    {
        const { doc, shown, errors } = await open({ History: [], Plan: null });
        check('empty: no plan, faded', doc.querySelector('#sciPlan .sciNothing').textContent === 'None.' && doc.querySelector('#sciCancel').classList.contains('hide'));
        check('empty: no restarts yet', /No restarts yet/.test(doc.querySelector('#sciHistory').textContent));
        check('empty: no errors', errors.length === 0, errors.join(' | '));
        doc.querySelector('#CountdownMinutes').value = '99999';
        doc.querySelector('#ShowRestartCard').checked = true;
        doc.querySelector('#ViewerMessage').value = '  Hello  ';
        doc.querySelector('#ServerControlInterfaceForm').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
        await wait(50);
        check('save: saved, spinner gone', shown.saved === 1 && shown.loading === 0, JSON.stringify(shown));
        check('save: values kept in range and trimmed', shown.updated.CountdownMinutes === 1440 && shown.updated.ShowRestartCard === true && shown.updated.ViewerMessage === 'Hello', JSON.stringify(shown.updated));
        doc.querySelector('#sciRestart').click();
        check('Restart… without the page script: asks first (declined: nothing sent)', shown.ajax.length === 0);
    }
    {
        // Odd answers: missing lists, wrong types, names with markup.
        const odd = { Plan: { Mode: 'countdown', AtUtc: iso(now + 300000) }, Streams: 'x', WaitingPlugins: null, FailedPlugins: [{ Name: '<b>x</b>', Version: '1' }],
            History: [{ Kind: 'restart', ReadyUtc: 'not a date', Seconds: 'soon', FailedPlugins: null, By: '<i>me</i>' }] };
        const { doc, errors, shown } = await open(odd);
        check('odd: still draws', /After warning viewers, at/.test(doc.querySelector('#sciPlan').textContent) && doc.querySelectorAll('#sciHistory tbody tr').length === 1);
        check('odd: names escaped', !doc.querySelector('#sciPlan b') && !doc.querySelector('#sciHistory i') && /<i>me<\/i>/.test(doc.querySelector('#sciHistory').textContent));
        check('odd: no errors, spinner gone', errors.length === 0 && shown.loading === 0, errors.join(' | '));
    }
    {
        const { doc, errors, shown } = await open(new Error('500'));
        check('server error: says so, settings still load', /Couldn't load the server's state/.test(doc.querySelector('#sciPlan').textContent) &&
            doc.querySelector('#ReplaceRestartButton').checked && shown.loading === 0 && errors.length === 0, errors.join(' | '));
    }
    {
        const { doc, shown } = await open({ History: [] }, { saveFails: true });
        doc.querySelector('#ServerControlInterfaceForm').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
        await wait(50);
        check('failed save: spinner gone, says so', shown.saved === 0 && shown.loading === 0 && shown.alerts.length === 1, JSON.stringify(shown));
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
