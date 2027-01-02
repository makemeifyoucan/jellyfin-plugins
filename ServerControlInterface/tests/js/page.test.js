// The plugin's settings page (configPage.html) in a simulated jellyfin-web dashboard (jsdom): settings loaded and
// saved, the scheduled restart and the recent restarts drawn from the server's state, odd states included.
// Run: node page.test.js (jsdom from the repository's node_modules)
'use strict';
const fs = require('fs');
const path = require('path');
const { pageChecks, wait, until } = require('./pages');

const html = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.ServerControlInterface/Configuration/configPage.html'), 'utf8');

const { check, run, pageWindow, start } = pageChecks();

const now = Date.now();
const iso = ms => new Date(ms).toISOString();
const fullStatus = {
    BootId: 'b', PendingRestart: true,
    WaitingPlugins: [{ Name: 'DogEar', Version: '0.9.2.0', Status: 'Restart' }, { Name: 'Old', Version: '1.0', Status: 'Deleted' }],
    FailedPlugins: [{ Name: 'Broken', Version: '2.0', Status: 'Malfunctioned' }],
    Streams: [{ User: 'Sam' }], Tasks: [],
    Plan: { Id: 'p1', Mode: 'idle', By: 'admin', CreatedUtc: iso(now) },
    TypicalSeconds: 24.6,
    History: [
        { StoppedUtc: iso(now - 60000), ReadyUtc: iso(now - 35000), Seconds: 25, Kind: 'restart', By: 'admin', How: 'idle', FailedPlugins: ['Broken 2.0'] },
        { StoppedUtc: iso(now - 7200000), ReadyUtc: iso(now - 7100000), Seconds: 100, Kind: 'shutdown', FailedPlugins: [] },
        { StoppedUtc: null, ReadyUtc: iso(now - 9000000), Seconds: null, Kind: 'unexpected', FailedPlugins: [] },
        { StoppedUtc: iso(now - 9900000), ReadyUtc: iso(now - 9890000), Seconds: 0.4, Kind: 'restart', FailedPlugins: [] },
        { StoppedUtc: iso(now - 3 * 864e5), ReadyUtc: iso(now - 9950000), Seconds: 249250, Kind: 'restart', By: 'admin', How: 'now', FailedPlugins: [] },
        { StoppedUtc: iso(now - 5 * 864e5), ReadyUtc: iso(now - 4 * 864e5), Seconds: 86400, Kind: 'shutdown', FailedPlugins: [] },
        { ReadyUtc: iso(now - 6 * 864e5), Kind: 'first', FailedPlugins: [] }
    ]
};

async function open(status, opts = {}) {
    const w = pageWindow(html, 'Server%20Control%20Interface');
    const shown = { loading: 0, alerts: [], saved: 0, ajax: [], updated: null, opened: 0, cornered: 0, gets: 0 };
    // state.hold: each /Status request waits for the test to answer it (state.held[i](status or Error)); state.holdConfig the
    // same for each settings read (state.heldConfig[i](settings or Error)). state.known: the state the page script knows.
    // state.holdScript: each refresh() of the page script waits for the test (state.scriptHeld[i](answer)), then answers
    // with that answer without keeping it, as sci.js's loadStatus does when a newer look of its own is out or the sign-in
    // changed since it asked: its state stays as it was, and it sends no sci-status.
    const state = { status, loadFails: opts.loadFails || 0, hold: false, held: [], holdConfig: false, heldConfig: [], known: null, holdScript: false, scriptHeld: [] };
    w.Dashboard = {
        showLoadingMsg: () => { shown.loading++; },
        hideLoadingMsg: () => { shown.loading--; },
        processPluginConfigurationUpdateResult: () => { shown.loading--; shown.saved++; },
        alert: m => shown.alerts.push(m)
    };
    const config = Object.assign({ ReplaceRestartButton: true, ShowRestartCard: false, ReloadWhenBack: true, HealthAlerts: false, CountdownMinutes: 10, ViewerMessage: 'Back soon.' }, opts.config);
    w.ApiClient = {
        getUrl: p => 'http://srv/' + p,
        getJSON: () => {
            shown.gets++;
            if (state.hold) {
                return new Promise((resolve, reject) => state.held.push(a => a instanceof Error ? reject(a) : resolve(JSON.parse(JSON.stringify(a)))));
            }
            const s = state.status;
            const answer = () => s instanceof Error ? Promise.reject(s) : Promise.resolve(JSON.parse(JSON.stringify(s)));
            return opts.delay ? wait(opts.delay).then(answer) : answer();
        },
        getPluginConfiguration: () => state.holdConfig
            ? new Promise((resolve, reject) => state.heldConfig.push(c => c instanceof Error ? reject(c) : resolve(Object.assign({}, config, c))))
            : state.loadFails-- > 0 ? Promise.reject(new Error('500')) : Promise.resolve(Object.assign({}, config)),
        updatePluginConfiguration: (id, c) => { shown.updated = c; return opts.saveFails ? Promise.reject(new Error('400')) : Promise.resolve({}); },
        // A failed request rejects with the response, as jellyfin-apiclient's ajax does: its status (ajaxFails: true is a 500).
        ajax: o => {
            shown.ajax.push(o);
            const status = opts.ajaxFails === true ? 500 : opts.ajaxFails;
            return status ? Promise.reject(Object.assign(new Error(String(status)), { status, json: () => Promise.resolve({ BootId: opts.runs }) })) : Promise.resolve();
        }
    };
    // opts.knows: the page script says what it knows (state(), as sci.js does), and its refresh() reads the server's state
    // that many ms later (a get, counted with the page's), sends sci-status, as sci.js does on a change, and answers with the object it keeps (the one its
    // corner card edits in place). opts.scriptFails: its refresh() fails (its request did).
    if (opts.withScript) {
        w.ServerControlInterface = {
            openRestartDialog: () => { shown.opened++; return opts.dialogFails ? false : true; },
            refresh: () => {
                shown.cornered++;
                if (opts.scriptThrows) { throw new Error('refresh threw'); }
                if (opts.scriptFails) { return Promise.reject(new Error('500')); }
                if (state.holdScript) {
                    return new Promise(resolve => state.scriptHeld.push(answer => {
                        shown.gets++;
                        resolve(JSON.parse(JSON.stringify(answer)));
                    }));
                }
                return !opts.knows ? Promise.resolve() : wait(opts.knows).then(() => {
                    shown.gets++; // its own /Status request, to the same server
                    state.known = JSON.parse(JSON.stringify(state.status));
                    w.dispatchEvent(new w.Event('sci-status'));
                    return state.known;
                });
            }
        };
        if (opts.knows) { w.ServerControlInterface.state = () => ({ admin: true, status: state.known }); }
    }
    w.confirm = () => { shown.asked = (shown.asked || 0) + 1; return !!opts.confirm; };
    const errors = await start(w, 'ServerControlInterfacePage');
    return { w, doc: w.document, shown, errors, state };
}

run(async () => {
    {
        const { doc, shown, errors } = await open(fullStatus, { withScript: true });
        check('settings: loaded, spinner gone', doc.querySelector('#ReplaceRestartButton').checked && !doc.querySelector('#ShowRestartCard').checked &&
            doc.querySelector('#ReloadWhenBack').checked && !doc.querySelector('#HealthAlerts').checked && doc.querySelector('#CountdownMinutes').value === '10' &&
            doc.querySelector('#ViewerMessage').value === 'Back soon.' && shown.loading === 0, shown.loading);
        const dialogRow = doc.querySelector('#ReplaceRestartButton').closest('.checkboxContainer');
        check('settings: the dialog\'s setting names the Shut down button too',
            /Ask when and how to restart, and before shutting down/.test(dialogRow.textContent) && /Shut down button/.test(dialogRow.textContent), dialogRow.textContent);
        const plan = doc.querySelector('#sciPlan').textContent;
        check('plan: the scheduled restart, in words, with a dot', /When nobody is watching: waiting for 1 stream/.test(plan) && /Asked by admin/.test(plan) &&
            !!doc.querySelector('#sciPlan .sciDot'), plan);
        check('plan: Cancel offered', !doc.querySelector('#sciCancel').classList.contains('hide'));
        check('plan: plugins waiting, a removed one marked', /DogEar 0\.9\.2\.0, Old 1\.0 \(removed\)/.test(plan), plan);
        check('plan: a failed plugin in error text', /Failed to load: Broken 2\.0/.test(doc.querySelector('#sciPlan .sciError').textContent));
        const history = doc.querySelector('#sciHistory');
        check('history: usual time', /Usually back in 25s/.test(history.textContent), history.textContent.slice(0, 100));
        const rows = [...history.querySelectorAll('tbody tr')];
        check('history: one row per restart', rows.length === 7);
        check('history: how, in words', /Restart, when nobody was watching/.test(rows[0].textContent) && /Shut down, then started again/.test(rows[1].textContent) &&
            /Started without stopping cleanly/.test(rows[2].textContent) && /^First start with this plugin$/.test(rows[6].cells[2].lastChild.textContent), rows.map(r => r.textContent).join(' / '));
        // Nothing tells a server that was off from one that ran without the plugin meanwhile (turned off, or it failed to load).
        check('history: a restart whose start came long after: when that was, and what it can mean, no time taken', /–/.test(rows[4].cells[1].textContent) &&
            /Restart, now/.test(rows[4].cells[2].textContent) && /Started again .+: the server may have been off or asleep in between, or run without this plugin\./.test(rows[4].cells[2].textContent) &&
            /admin/.test(rows[4].cells[3].textContent), rows[4].textContent);
        check('history: ...and after a shutdown', /–/.test(rows[5].cells[1].textContent) && /Shut down, then started again/.test(rows[5].cells[2].textContent) &&
            /Started again/.test(rows[5].cells[2].textContent), rows[5].textContent);
        check('history: a crash is error text', !!rows[2].querySelector('.sciError'));
        check('history: durations as words with units', /25s/.test(rows[0].textContent) && /1m 40s/.test(rows[1].textContent) && /Under 1s/.test(rows[3].textContent));
        check('history: no duration without a clean stop, faded', rows[2].cells[1].querySelector('.sciNothing') !== null);
        check('history: failed plugins named, all loaded faded', /Failed: Broken 2\.0/.test(rows[0].textContent) && rows[1].querySelector('.sciNothing') && /All loaded/.test(rows[1].textContent));
        check('history: each value cell names its column (shown on phones)', [...rows[0].querySelectorAll('.sciLabel')].map(l => l.textContent).join() === 'Took,How,Asked by,Plugins');
        check('history: empty cells marked, so phones hide them', rows[1].cells[3].classList.contains('sciEmpty') && !rows[0].cells[3].classList.contains('sciEmpty'));
        doc.querySelector('#sciRestart').click();
        check('Restart… opens the page script\'s dialog', shown.opened === 1 && !shown.asked);
        doc.querySelector('#sciCancel').click();
        await wait(20);
        check('Cancel restart: DELETE on the server, of the plan shown', shown.ajax.length === 1 && shown.ajax[0].type === 'DELETE' && /ServerControlInterface\/Restart\?plan=p1$/.test(shown.ajax[0].url), JSON.stringify(shown.ajax));
        check('Cancel restart: the page script\'s corner card follows at once (it said a restart was scheduled)', shown.cornered === 1, shown.cornered);
        check('no errors', errors.length === 0, errors.join(' | '));
        check('colours only from Jellyfin\'s theme (no inline colours, hex only as a theme variable\'s fallback)', !/style="[^"]*color/.test(html) &&
            (html.match(/#[0-9a-fA-F]{6}\b|rgba?\(/g) || []).length === (html.match(/var\(--jf-palette-[\w-]+, (#[0-9a-fA-F]{6}|rgba?\()/g) || []).length);
        check('design: one style block scoped under the page id', (html.match(/<style>/g) || []).length === 1 &&
            html.split('<style>')[1].split('</style>')[0].split('\n').filter(l => /\{/.test(l) && !/@media/.test(l)).every(l => /#ServerControlInterfacePage/.test(l)));
        const fields = [...doc.querySelectorAll('.checkboxContainer, .inputContainer, .selectContainer')];
        check('design: every switch and field in one of Jellyfin\'s panels', fields.length > 8 && fields.every(f => f.closest('.paperList.sciPanel')), fields.filter(f => !f.closest('.paperList')).map(f => f.outerHTML.slice(0, 80)).join(' / '));
        const intro = doc.querySelector('.sciIntro').textContent;
        check('intro: the health alerts as what they are, a corner card (no sound)', /see in a corner card when a health check turns bad/.test(intro) && !/\bhear\b/.test(intro), intro);
    }
    {
        const missed = { History: [], Plan: { Id: 'p1', Mode: 'at', By: 'admin', AtUtc: iso(now - 36e5), Missed: true } };
        const { doc, shown, state, errors } = await open(missed);
        const plan = doc.querySelector('#sciPlan').textContent, button = doc.querySelector('#sciCancel');
        check('plan: a missed restart: says so, with its time, and offers Dismiss', /^Missed: Jellyfin didn't restart on .*\d.*\. The server was asleep then, or its clock was changed\.Asked by admin\.$/.test(plan) &&
            button.textContent === 'Dismiss' && !button.classList.contains('hide'), plan + ' / ' + button.textContent);
        state.status = { History: [], Plan: { Id: 'p2', Mode: 'idle', By: 'Sam' } }; // another administrator's, planned meanwhile
        button.click();
        await wait(20);
        check('plan: Dismiss asks for the missed one alone, and shows one planned meanwhile', shown.ajax.length === 1 && /\/Restart\?plan=p1$/.test(shown.ajax[0].url) && shown.ajax[0].type === 'DELETE' &&
            shown.alerts.length === 0 && /When nobody is watching/.test(doc.querySelector('#sciPlan').textContent) && button.textContent === 'Cancel restart' && errors.length === 0,
            JSON.stringify(shown.ajax) + shown.alerts.join(' | ') + doc.querySelector('#sciPlan').textContent);
    }
    {
        // Another administrator's plan took the place of the one shown, and no answer of the plugin's came: nothing to say
        // but the new one.
        const { doc, shown, state, errors } = await open({ History: [], Plan: { Id: 'p1', Mode: 'idle', By: 'admin' } }, { ajaxFails: 404 });
        const button = doc.querySelector('#sciCancel');
        button.click();
        await wait(20);
        const refused = shown.alerts.join(' | ');
        state.status = { History: [], Plan: { Id: 'p2', Mode: 'at', By: 'Sam', AtUtc: iso(now + 36e5) } };
        button.click();
        await wait(20);
        check('plan: Cancel restart refused: said while that plan is still there, not once another has taken its place, which is shown', /wasn't cancelled/.test(refused) && shown.alerts.length === 1 &&
            /Asked by Sam/.test(doc.querySelector('#sciPlan').textContent) && !button.classList.contains('hide') && errors.length === 0, shown.alerts.join(' | ') + ' / ' + doc.querySelector('#sciPlan').textContent);
    }
    {
        const { doc, shown, errors } = await open({ History: [], Plan: null });
        check('empty: no plan, faded', doc.querySelector('#sciPlan .sciNothing').textContent === 'None.' && doc.querySelector('#sciCancel').classList.contains('hide'));
        check('empty: no restarts yet', /No restarts yet/.test(doc.querySelector('#sciHistory').textContent));
        check('empty: no errors', errors.length === 0, errors.join(' | '));
        doc.querySelector('#CountdownMinutes').value = '99999';
        doc.querySelector('#ShowRestartCard').checked = true;
        doc.querySelector('#HealthAlerts').checked = true;
        doc.querySelector('#ViewerMessage').value = '  Hello  ';
        doc.querySelector('#ServerControlInterfaceForm').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
        await wait(50);
        check('save: saved, spinner gone', shown.saved === 1 && shown.loading === 0, JSON.stringify(shown));
        check('save: values kept in range and trimmed', shown.updated.CountdownMinutes === 1440 && shown.updated.ShowRestartCard === true && shown.updated.ViewerMessage === 'Hello', JSON.stringify(shown.updated));
        check('save: the health alerts switch', shown.updated.HealthAlerts === true, JSON.stringify(shown.updated));
        doc.querySelector('#sciRestart').click();
        check('Restart… without the page script: asks first (declined: nothing sent)', shown.ajax.length === 0 && shown.asked === 1);
    }
    {
        // The settings always name HealthAlerts: Jellyfin sends the ones Plugin.LoadSettings loaded, where a file saved by
        // 0.1.0.0 gets it off with the dialog and the card both off, on otherwise (README's table). The page's `!== false`
        // covers only an answer without it. Read off over a box ticked by an earlier read (shown again, the settings changed
        // meanwhile): unticked.
        const { w, doc, state } = await open({ History: [], Plan: null }, { config: { HealthAlerts: true } });
        const box = doc.querySelector('#HealthAlerts');
        const ticked = box.checked;
        state.holdConfig = true;
        const pageEl = doc.querySelector('#ServerControlInterfacePage');
        pageEl.dispatchEvent(new w.Event('pagehide'));
        pageEl.dispatchEvent(new w.Event('pageshow'));
        state.heldConfig[0]({ HealthAlerts: false });
        await wait(10);
        check('settings: the health alerts read off over a ticked box: unticked', ticked && !box.checked, ticked + ' / ' + box.checked);
    }
    {
        // The page script's dialog failing to open: the page asks as it would without it.
        const { doc, shown, errors } = await open({ History: [], Plan: null }, { withScript: true, dialogFails: true });
        doc.querySelector('#sciRestart').click();
        check('Restart… when the page script\'s dialog can\'t open: asks first (declined: nothing sent)', shown.opened === 1 && shown.asked === 1 && shown.ajax.length === 0 && errors.length === 0);
    }
    {
        // A restart scheduled through the page script's dialog: the page script says the state changed, the page follows.
        const { w, doc, shown, state } = await open({ History: [], Plan: null }, { withScript: true });
        doc.querySelector('#sciRestart').click();
        state.status = { History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [] };
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(20);
        check('the page script\'s sci-status: the scheduled restart shown, Cancel offered', shown.opened === 1 && /When nobody is watching/.test(doc.querySelector('#sciPlan').textContent) &&
            !doc.querySelector('#sciCancel').classList.contains('hide'), doc.querySelector('#sciPlan').textContent);
        const pageEl = doc.querySelector('#ServerControlInterfacePage');
        pageEl.dispatchEvent(new w.Event('pagehide'));
        const gets = shown.gets;
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(20);
        check('sci-status: not listened to once the page is left', shown.gets === gets, shown.gets - gets);
    }
    {
        // sci-status while a refresh is out: that refresh may answer with the state from before the change, so the page
        // asks once more when it settles (not at the same time).
        const { w, doc, shown, state } = await open({ History: [], Plan: null }, { withScript: true, delay: 30 });
        const gets = shown.gets;
        doc.querySelector('#sciRefresh').click();
        state.status = { History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [] };
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(10);
        check('sci-status while a refresh is out: no second request while it is out', shown.gets === gets + 1, shown.gets - gets);
        await wait(80);
        check('sci-status while a refresh is out, answered with the state from before: asked once more, the new state drawn', shown.gets === gets + 2 &&
            /When nobody is watching/.test(doc.querySelector('#sciPlan').textContent) && !doc.querySelector('#sciCancel').classList.contains('hide'),
            (shown.gets - gets) + ' / ' + doc.querySelector('#sciPlan').textContent);
        doc.querySelector('#sciRefresh').click();
        w.dispatchEvent(new w.Event('sci-status'));
        doc.querySelector('#ServerControlInterfacePage').dispatchEvent(new w.Event('pagehide'));
        const left = shown.gets;
        await wait(80);
        check('sci-status while a refresh is out, then the page left: nothing more asked', shown.gets === left, shown.gets - left);
    }
    {
        // The same with a page script that says what it knows: the refresh out answered with the state from before the
        // change it knows of, so asked once more.
        const { w, doc, shown, state } = await open({ History: [], Plan: null }, { withScript: true, delay: 30, knows: 5 });
        const gets = shown.gets;
        doc.querySelector('#sciRefresh').click();
        state.status = state.known = { History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [] };
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(100);
        check('sci-status while a refresh is out, the page script knowing the new state: asked once more, the new state drawn', shown.gets === gets + 2 &&
            /When nobody is watching/.test(doc.querySelector('#sciPlan').textContent), (shown.gets - gets) + ' / ' + doc.querySelector('#sciPlan').textContent);
        state.status = state.known = { History: [], Plan: null, Streams: [], Tasks: [] };
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(60);
        check('sci-status, the page script knowing a state the page doesn\'t show: drawn, nothing asked', shown.gets === gets + 2 &&
            !/When nobody is watching/.test(doc.querySelector('#sciPlan').textContent) && doc.querySelector('#sciCancel').classList.contains('hide'), (shown.gets - gets) + ' / ' + doc.querySelector('#sciPlan').textContent);
    }
    {
        // An action on the page, with a page script that says what it knows: the page asks the server's state once. The
        // page script's sci-status, for the change its corner card's look saw, asks nothing more once the page shows it:
        // whether it comes while the page's refresh is out or after it.
        const { w, doc, shown, state, errors } = await open({ History: [], Maintenance: { On: false } }, { withScript: true, delay: 30, knows: 5 });
        let gets = shown.gets;
        state.status = { History: [], Maintenance: { On: true, Message: 'Moving', Mode: 'new' } };
        doc.querySelector('#sciMaintMessage').value = 'Moving';
        doc.querySelector('#sciMaintForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(120);
        check('maintenance on, the page script telling of it while the page\'s refresh is out: asked once', shown.gets === gets + 1 && shown.cornered === 1 &&
            /Viewers see: Moving/.test(doc.querySelector('#sciMaint').textContent) && errors.length === 0, (shown.gets - gets) + ' / ' + doc.querySelector('#sciMaint').textContent);
        const second = await open({ History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [] }, { withScript: true, knows: 20 });
        gets = second.shown.gets;
        second.state.status = { History: [], Plan: null, Streams: [], Tasks: [] };
        second.doc.querySelector('#sciCancel').click();
        await wait(80);
        check('Cancel restart, the page script telling of it after the page\'s refresh: asked once', second.shown.gets === gets + 1 && second.shown.cornered === 1 &&
            second.doc.querySelector('#sciCancel').classList.contains('hide') && second.errors.length === 0, (second.shown.gets - gets) + ' / ' + second.doc.querySelector('#sciPlan').textContent);
    }
    {
        // Turn off with a page script that says what it knows: its refresh reads the server's state, and the page draws
        // that answer rather than asking again.
        const { doc, shown, state, errors } = await open({ History: [], Maintenance: { On: true, Message: 'Moving' } }, { withScript: true, knows: 5 });
        const gets = shown.gets;
        state.status = { History: [], Maintenance: { On: false, Message: 'Moving' } };
        doc.querySelector('#sciMaintOff').click();
        await wait(40);
        check('Turn off, the page script reading the server\'s state: asked once, Off drawn', shown.gets === gets + 1 && shown.cornered === 1 &&
            /Off\./.test(doc.querySelector('#sciMaint').textContent) && shown.loading === 0 && errors.length === 0,
            (shown.gets - gets) + ' / ' + doc.querySelector('#sciMaint').textContent);
    }
    {
        // While maintenance mode refuses requests, the page script's look sees the count move and sends sci-status: the
        // page draws what the page script read rather than asking for it again.
        const m = { On: true, Message: 'Moving', Refused: 12 };
        const { w, doc, shown, state, errors } = await open({ History: [], Maintenance: m }, { withScript: true, knows: 5 });
        const gets = shown.gets;
        state.status = state.known = { History: [], Maintenance: Object.assign({}, m, { Refused: 13 }) };
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(20);
        check('sci-status, the page script knowing a new refused count: drawn, nothing asked', shown.gets === gets &&
            /Kept out 13 requests so far/.test(doc.querySelector('#sciMaint').textContent) && errors.length === 0,
            (shown.gets - gets) + ' / ' + doc.querySelector('#sciMaint').textContent);
    }
    {
        // The page script's corner card acting after the page drew its state: it edits the object it keeps in place, then
        // sends sci-status. The page follows, whether it drew that state after an action of its own or on a sci-status.
        const plan = { Mode: 'idle', By: 'admin' };
        const { w, doc, state, errors } = await open({ History: [], Plan: plan, Streams: [], Tasks: [], Maintenance: { On: false } }, { withScript: true, knows: 5 });
        state.status = { History: [], Plan: plan, Streams: [], Tasks: [], Maintenance: { On: true, Message: 'Moving' } };
        doc.querySelector('#sciMaintMessage').value = 'Moving';
        doc.querySelector('#sciMaintForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(40);
        const on = /Viewers see: Moving/.test(doc.querySelector('#sciMaint').textContent);
        state.known.Plan = state.status.Plan = null; // the card's Cancel
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(20);
        check('the corner card cancelling in place after the page\'s action: the page follows', on && /None\./.test(doc.querySelector('#sciPlan').textContent) &&
            doc.querySelector('#sciCancel').classList.contains('hide') && errors.length === 0, on + ' / ' + doc.querySelector('#sciPlan').textContent);
        state.known.Maintenance = state.status.Maintenance = { On: false, Message: 'Moving' }; // the card's Turn off
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(20);
        check('the corner card turning maintenance mode off in place after a sci-status: the page follows', /Off\./.test(doc.querySelector('#sciMaint').textContent) &&
            doc.querySelector('#sciMaintOff').classList.contains('hide') && errors.length === 0, doc.querySelector('#sciMaint').textContent);
    }
    {
        // The page's Refresh drawing what changed since the page script's last look (a plugin waiting for a restart, a
        // restart listed), then the corner card cancelling in place: the page takes the plan from the page script, and
        // keeps the rest of its own newer answer.
        const plan = { Mode: 'idle', By: 'admin' };
        const { w, doc, shown, state, errors } = await open({ History: [], Plan: plan, Streams: [], Tasks: [], Maintenance: { On: false } }, { withScript: true, knows: 5 });
        state.known = JSON.parse(JSON.stringify(state.status)); // the page script's look, which it tells of
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(10);
        state.status = Object.assign({}, state.status, {
            WaitingPlugins: [{ Name: 'DogEar', Version: '1.0', Status: 'Restart' }],
            History: [{ StoppedUtc: iso(now - 60000), ReadyUtc: iso(now - 35000), Seconds: 25, Kind: 'restart', FailedPlugins: [] }]
        });
        doc.querySelector('#sciRefresh').click();
        await wait(10);
        const gets = shown.gets;
        state.known.Plan = state.status.Plan = null; // the card's Cancel
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(20);
        const planText = doc.querySelector('#sciPlan').textContent;
        check('the corner card cancelling in place after the page\'s Refresh drew a newer state: the plan followed, the newer plugins and restarts kept', /None\./.test(planText) &&
            /Waiting for a restart: DogEar 1\.0/.test(planText) && doc.querySelector('#sciCancel').classList.contains('hide') &&
            doc.querySelectorAll('#sciHistory tbody tr').length === 1 && shown.gets === gets && errors.length === 0,
            planText + ' / ' + doc.querySelectorAll('#sciHistory tbody tr').length + ' / ' + (shown.gets - gets));
    }
    {
        // A restart scheduled for when nobody is watching through the page script's dialog, which sets the plan in place
        // on its last look (two streams then) and tells of it so when its own look fails; one viewer has stopped since.
        // The plan's words count the streams the server has now: the page asks the page script once, rather than taking
        // the counts of that older look.
        const { w, doc, shown, state, errors } = await open({ History: [], Plan: null, Streams: [{ User: 'Sam' }, { User: 'Ann' }], Tasks: [], Maintenance: { On: false } }, { withScript: true, knows: 5 });
        state.known = JSON.parse(JSON.stringify(state.status)); // the page script's last look
        state.status = { History: [], Plan: null, Streams: [{ User: 'Sam' }], Tasks: [], Maintenance: { On: false } };
        const gets = shown.gets;
        state.known.Plan = state.status.Plan = { Mode: 'idle', By: 'admin' }; // the dialog's plan, in place
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(30);
        const planText = doc.querySelector('#sciPlan').textContent;
        check('an idle plan set in place on an older look: its words count the streams the server has now, asked once', /waiting for 1 stream(?!s)/.test(planText) &&
            shown.gets === gets + 1 && errors.length === 0, planText + ' / ' + (shown.gets - gets));
    }
    {
        // The same idle plan, its IdleSinceUtc moved (the last viewer stopped), seen by the page script's poll: only a look
        // changes it (the dialog and the card replace the whole plan), so that look's streams and tasks are as fresh as
        // the plan. Drawn with them, nothing asked.
        const plan = { Mode: 'idle', CreatedUtc: '2026-12-09T08:00:00Z', IdleSinceUtc: null, By: 'admin' };
        const { w, doc, shown, state, errors } = await open({ History: [], Plan: plan, Streams: [{ User: 'Sam' }], Tasks: [], Maintenance: { On: false } }, { withScript: true, knows: 5 });
        state.known = JSON.parse(JSON.stringify(state.status)); // the page script's look, which it tells of
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(10);
        const waiting = /waiting for 1 stream/.test(doc.querySelector('#sciPlan').textContent);
        const gets = shown.gets, cornered = shown.cornered;
        state.status = state.known = { History: [], Plan: Object.assign({}, plan, { IdleSinceUtc: '2026-12-09T09:00:00Z' }), Streams: [], Tasks: [], Maintenance: { On: false } };
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(20);
        const planText = doc.querySelector('#sciPlan').textContent;
        check('the same idle plan, its IdleSinceUtc moved: drawn with the look\'s streams and tasks, nothing asked', waiting && /about to restart/.test(planText) &&
            shown.gets === gets && shown.cornered === cornered && errors.length === 0, waiting + ' / ' + planText + ' / ' + (shown.gets - gets));
    }
    {
        // Maintenance mode turned on elsewhere and shown by the page's Refresh, which the page script's older look hasn't
        // seen; then a plan set in place (its dialog's, its own look failing; the card's Cancel and Turn off act the same
        // way on theirs). The page takes the plan it tells of, and keeps maintenance mode on: the page script's word was
        // about the plan alone.
        const { w, doc, shown, state, errors } = await open({ History: [], Plan: null, Streams: [], Tasks: [], Maintenance: { On: false } }, { withScript: true, knows: 5 });
        state.known = JSON.parse(JSON.stringify(state.status)); // the page script's look, which it tells of
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(10);
        state.status = { History: [], Plan: null, Streams: [], Tasks: [], Maintenance: { On: true, Message: 'Moving' } };
        doc.querySelector('#sciRefresh').click();
        await wait(10);
        const on = /Viewers see: Moving/.test(doc.querySelector('#sciMaint').textContent);
        const gets = shown.gets;
        state.known.Plan = state.status.Plan = { Mode: 'at', AtUtc: iso(now + 3600000), By: 'admin' }; // the dialog's plan, in place
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(1);
        check('a plan set in place after the page\'s Refresh drew a newer maintenance mode: the plan taken, maintenance mode kept, nothing asked', on &&
            /^At /.test(doc.querySelector('#sciPlan').textContent) && /Viewers see: Moving/.test(doc.querySelector('#sciMaint').textContent) &&
            shown.gets === gets && errors.length === 0, on + ' / ' + doc.querySelector('#sciPlan').textContent + ' / ' + doc.querySelector('#sciMaint').textContent);
    }
    {
        // The page script's refresh throwing on the spot (an older or broken copy): the page asks itself, the spinner goes,
        // and a later sci-status is still drawn (no refresh left counted as out; its idle plan read again, asked itself).
        const { w, doc, shown, state, errors } = await open({ History: [], Plan: null, Maintenance: { On: true, Message: 'Moving' } }, { withScript: true, knows: 5, scriptThrows: true });
        state.status = { History: [], Plan: null, Maintenance: { On: false, Message: 'Moving' } };
        doc.querySelector('#sciMaintOff').click();
        await wait(40);
        const off = /Off\./.test(doc.querySelector('#sciMaint').textContent) && shown.loading === 0;
        state.status = state.known = { History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [], Maintenance: { On: false, Message: 'Moving' } };
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(20);
        check('the page script\'s refresh throwing: the page asks itself, the spinner goes, a later sci-status drawn', off &&
            /When nobody is watching/.test(doc.querySelector('#sciPlan').textContent) && errors.length === 0,
            off + ' / ' + doc.querySelector('#sciPlan').textContent + ' / ' + errors.join('; '));
    }
    {
        // sci-status while the page has no state to draw the plan over (its first answer failed): the page asks.
        const { w, doc, shown, state, errors } = await open(new Error('500'), { withScript: true, knows: 5 });
        const failed = /Couldn't load/.test(doc.querySelector('#sciPlan').textContent);
        const gets = shown.gets;
        state.status = { History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [], WaitingPlugins: [{ Name: 'DogEar', Version: '1.0', Status: 'Restart' }] };
        state.known = { History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [] };
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(20);
        const planText = doc.querySelector('#sciPlan').textContent;
        check('sci-status while the page has no state: asked, the server\'s state drawn', failed && shown.gets === gets + 1 &&
            /When nobody is watching/.test(planText) && /Waiting for a restart: DogEar 1\.0/.test(planText) && errors.length === 0,
            failed + ' / ' + (shown.gets - gets) + ' / ' + planText);
    }
    {
        // After the page's action, the page script's refresh answering with an answer it didn't keep: a look of its own,
        // sent after the page's, was kept (and told of) first, and has a plugin waiting that the page's older answer
        // lacks. The page asks rather than drawing the dropped answer.
        const { w, doc, shown, state, errors } = await open({ History: [], Maintenance: { On: true, Message: 'Moving' } }, { withScript: true, knows: 5 });
        state.holdScript = true;
        const older = { History: [], Maintenance: { On: false, Message: 'Moving' } };
        state.status = older;
        doc.querySelector('#sciMaintOff').click();
        await wait(10);
        const gets = shown.gets;
        state.status = Object.assign({}, older, { WaitingPlugins: [{ Name: 'DogEar', Version: '1.0', Status: 'Restart' }] });
        state.known = JSON.parse(JSON.stringify(state.status)); // the page script's newer look, kept
        w.dispatchEvent(new w.Event('sci-status'));
        state.scriptHeld[0](older); // the page's, answered after it and not kept
        await wait(20);
        check('after an action, the page script answering with a state it didn\'t keep: the page asks, the newer state drawn', state.scriptHeld.length === 1 &&
            shown.gets === gets + 2 && /Waiting for a restart: DogEar 1\.0/.test(doc.querySelector('#sciPlan').textContent) &&
            /Off\./.test(doc.querySelector('#sciMaint').textContent) && shown.loading === 0 && errors.length === 0,
            (shown.gets - gets) + ' / ' + doc.querySelector('#sciPlan').textContent + ' / ' + doc.querySelector('#sciMaint').textContent);
    }
    {
        // The page script's refresh failing, or answering nothing (an older page script): the page asks the server itself.
        const failing = await open({ History: [], Maintenance: { On: true, Message: 'Moving' } }, { withScript: true, knows: 5, scriptFails: true });
        failing.state.status = { History: [], Maintenance: { On: false, Message: 'Moving' } };
        failing.doc.querySelector('#sciMaintOff').click();
        await wait(40);
        check('Turn off, the page script\'s refresh failing: the page asks itself, Off drawn', failing.shown.cornered === 1 &&
            /Off\./.test(failing.doc.querySelector('#sciMaint').textContent) && failing.shown.loading === 0 && failing.errors.length === 0,
            failing.doc.querySelector('#sciMaint').textContent);
        const older = await open({ History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [] }, { withScript: true });
        older.state.status = { History: [], Plan: null, Streams: [], Tasks: [] };
        older.doc.querySelector('#sciCancel').click();
        await wait(40);
        check('Cancel restart, the page script\'s refresh answering nothing: the page asks itself, None drawn', older.shown.cornered === 1 &&
            /None\./.test(older.doc.querySelector('#sciPlan').textContent) && older.doc.querySelector('#sciCancel').classList.contains('hide') && older.errors.length === 0,
            older.doc.querySelector('#sciPlan').textContent);
    }
    {
        // sci-status from a page script that has no state yet (none read, or cleared on a sign-out): the page asks.
        const { w, doc, shown, state } = await open({ History: [], Plan: null }, { withScript: true, knows: 5 });
        const gets = shown.gets;
        state.status = { History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [] };
        w.dispatchEvent(new w.Event('sci-status'));
        await wait(20);
        check('sci-status, the page script with no state yet: asked, drawn', state.known === null && shown.gets === gets + 1 &&
            /When nobody is watching/.test(doc.querySelector('#sciPlan').textContent), (shown.gets - gets) + ' / ' + doc.querySelector('#sciPlan').textContent);
    }
    {
        // Two refreshes out (an action's and a sci-status one, or Refresh pressed twice), the second answering first: the
        // first's older answer isn't drawn over it.
        const { doc, state, errors } = await open({ History: [], Plan: null }, { withScript: true });
        state.hold = true;
        doc.querySelector('#sciRefresh').click();
        doc.querySelector('#sciRefresh').click();
        state.held[1]({ History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [], Maintenance: { On: true, Message: 'Moving' } });
        await wait(10);
        state.held[0]({ History: [], Plan: null, Maintenance: { On: false } });
        await wait(10);
        check('two refreshes out, the second answering first: the first\'s older answer not drawn over it', /When nobody is watching/.test(doc.querySelector('#sciPlan').textContent) &&
            !doc.querySelector('#sciCancel').classList.contains('hide') && /Viewers see: Moving/.test(doc.querySelector('#sciMaint').textContent) && errors.length === 0,
            doc.querySelector('#sciPlan').textContent + ' / ' + doc.querySelector('#sciMaint').textContent);
    }
    {
        // Restart… without the page script, confirmed: says it is restarting, or that it didn't.
        const { doc, errors } = await open({ History: [], Plan: null }, { confirm: true });
        doc.querySelector('#sciRestart').click();
        await wait(20);
        check('Restart… without the page script, confirmed: says it is restarting', /Restarting now\./.test(doc.querySelector('#sciPlan').textContent) && !!doc.querySelector('#sciPlan .sciDot') &&
            errors.length === 0, doc.querySelector('#sciPlan').textContent);
    }
    {
        const { doc, shown, errors } = await open({ History: [], Plan: null }, { confirm: true, ajaxFails: true });
        doc.querySelector('#sciRestart').click();
        await wait(20);
        check('Restart… without the page script, the request failing: says so', shown.alerts.length === 1 && /didn't restart/.test(shown.alerts[0]) &&
            errors.length === 0, shown.alerts.join(' | ') + ' / ' + errors.join(' | '));
    }
    {
        // Asked of the start the page shows: Jellyfin restarted since, so it isn't restarted again, and the page shows it now.
        const { doc, shown, state } = await open({ BootId: 'boot-1', History: [], Plan: null }, { confirm: true, ajaxFails: 412, runs: 'boot-2' });
        const gets = shown.gets;
        state.status = { BootId: 'boot-2', History: [], Plan: null };
        doc.querySelector('#sciRestart').click();
        await wait(20);
        check('Restart… without the page script, Jellyfin restarted since the page was drawn (412): nothing done, said, the state asked again', JSON.parse(shown.ajax[0].data).BootId === 'boot-1' &&
            /already restarted/.test(shown.alerts.join()) && shown.alerts.length === 1 && shown.gets === gets + 1, shown.ajax[0].data + ' ' + shown.alerts.join(' | '));
        const read = shown.ajax.length;
        state.status = new Error('503');
        doc.querySelector('#sciRestart').click();
        await wait(20);
        doc.querySelector('#sciRestart').click();
        await wait(20);
        check('...asked again: of the start that runs, also when the state can\'t be read', JSON.parse(shown.ajax[read].data).BootId === 'boot-2' && JSON.parse(shown.ajax[read + 1].data).BootId === 'boot-2', shown.ajax[read + 1].data);
    }
    {
        const { doc, shown } = await open({ History: [], Plan: null }, { confirm: true, ajaxFails: 502 });
        doc.querySelector('#sciRestart').click();
        await wait(20);
        check('Restart… without the page script, a proxy answering for a server gone (502): it may be restarting', shown.alerts.length === 1 && /may be restarting/.test(shown.alerts[0]), shown.alerts.join(' | '));
    }
    {
        // A restart already under way, or Jellyfin shutting down: the server's 409 is said as that, not as a failure.
        const { doc, shown } = await open({ History: [], Plan: null }, { confirm: true, ajaxFails: 409 });
        doc.querySelector('#sciRestart').click();
        await wait(20);
        check('Restart… without the page script, Jellyfin already restarting (409): says so, not "try again"',
            shown.alerts.length === 1 && /already restarting or shutting down/.test(shown.alerts[0]), shown.alerts.join(' | '));
    }
    {
        // The settings failing to load: said, and Save writes nothing until a load succeeds.
        const { w, doc, shown } = await open({ History: [] }, { loadFails: 1 });
        const save = doc.querySelector('#ServerControlInterfaceForm [type="submit"]');
        check('settings failed to load: says so, Save off, spinner gone', shown.alerts.length === 1 && /settings couldn't be loaded/.test(shown.alerts[0]) && save.disabled &&
            shown.loading === 0, shown.alerts.join(' | '));
        doc.querySelector('#ServerControlInterfaceForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(30);
        check('settings failed to load: Save writes nothing', shown.updated === null && shown.loading === 0, JSON.stringify(shown.updated));
        doc.querySelector('#ServerControlInterfacePage').dispatchEvent(new w.Event('pageshow'));
        await wait(30);
        doc.querySelector('#ServerControlInterfaceForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(30);
        check('settings loaded the next time: Save on, saves what was read', !save.disabled && shown.saved === 1 && shown.updated.ShowRestartCard === false &&
            shown.updated.ReplaceRestartButton === true, JSON.stringify(shown.updated));
    }
    {
        // Shown, left and shown again while the settings read is out: the first read, answering last, doesn't fill the form
        // over the second's (and what was changed since), nor, failing last, say Save is off when it isn't.
        const { w, doc, shown, state, errors } = await open({ History: [] }, { config: { ShowRestartCard: false } });
        const pageEl = doc.querySelector('#ServerControlInterfacePage');
        const save = doc.querySelector('#ServerControlInterfaceForm [type="submit"]');
        const showAgain = () => { pageEl.dispatchEvent(new w.Event('pagehide')); pageEl.dispatchEvent(new w.Event('pageshow')); };
        state.holdConfig = true;
        showAgain();
        showAgain();
        state.heldConfig[1]({ ShowRestartCard: true });
        await wait(10);
        doc.querySelector('#ReplaceRestartButton').checked = false; // changed since
        state.heldConfig[0]({ ShowRestartCard: false });
        await wait(10);
        check('shown again while the settings read is out, the first answering last: the form keeps the second\'s, and what was changed since', state.heldConfig.length === 2 &&
            doc.querySelector('#ShowRestartCard').checked && !doc.querySelector('#ReplaceRestartButton').checked && !save.disabled,
            doc.querySelector('#ShowRestartCard').checked + ' / ' + doc.querySelector('#ReplaceRestartButton').checked + ' / ' + save.disabled);
        showAgain();
        showAgain();
        state.heldConfig[3]({});
        await wait(10);
        state.heldConfig[2](new Error('500'));
        await wait(10);
        check('shown again while the settings read is out, the first failing last: nothing said, Save stays on', shown.alerts.length === 0 && !save.disabled && errors.length === 0,
            shown.alerts.join(' | ') + ' / ' + save.disabled);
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

    {
        // Maintenance mode, off: the form, with the last message; turning it on.
        const { doc, shown, errors } = await open({ History: [], Maintenance: { On: false, Message: 'Last time\'s words.' } }, { withScript: true });
        check('maintenance off: says Off, faded, offers the form with the last message', doc.querySelector('#sciMaint .sciNothing').textContent === 'Off.' &&
            !doc.querySelector('#sciMaintForm').classList.contains('hide') && doc.querySelector('#sciMaintOff').classList.contains('hide') &&
            doc.querySelector('#sciMaintMessage').value === 'Last time\'s words.');
        doc.querySelector('#sciMaintMessage').value = '  Moving the server  ';
        doc.querySelector('#sciMaintMode').value = 'finish';
        doc.querySelector('#sciMaintHours').value = '4';
        doc.querySelector('#sciMaintForm').dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
        await wait(30);
        const sent = shown.ajax.find(a => a.type === 'POST');
        check('maintenance on: POST with the message, the choice and the hours', !!sent && /ServerControlInterface\/Maintenance$/.test(sent.url) &&
            JSON.stringify(JSON.parse(sent.data)) === JSON.stringify({ Message: 'Moving the server', Mode: 'finish', Hours: 4 }), sent && sent.data);
        check('maintenance on: spinner gone, no errors', shown.loading === 0 && errors.length === 0, errors.join(' | '));
    }
    {
        // Maintenance mode, on: the state in words, Turn off.
        const m = { On: true, Message: '<b>Back</b> soon', SinceUtc: iso(now - 600000), By: 'admin', UntilUtc: iso(now + 3600000), Mode: 'finish', Finishing: ['Sam on TV: Pilot'], Refused: 12 };
        const { doc, shown, errors } = await open({ History: [], Maintenance: m });
        const text = doc.querySelector('#sciMaint').textContent;
        check('maintenance on: since, by whom, with a dot', /^On since .*, by admin: only administrators can use Jellyfin\./.test(text) && !!doc.querySelector('#sciMaint .sciDot'), text);
        check('maintenance on: the message escaped, the end, who finishes, how many kept out', /Viewers see: <b>Back<\/b> soon/.test(text) && !doc.querySelector('#sciMaint b') &&
            /Turns off by itself/.test(text) && /Finishing what they watch: Sam on TV: Pilot/.test(text) && /Kept out 12 requests so far/.test(text), text);
        check('maintenance on: Turn off offered, the form hidden', !doc.querySelector('#sciMaintOff').classList.contains('hide') && doc.querySelector('#sciMaintForm').classList.contains('hide'));
        doc.querySelector('#sciMaintOff').click();
        await wait(20);
        check('maintenance off: DELETE', shown.ajax.some(a => a.type === 'DELETE' && /Maintenance$/.test(a.url)) && errors.length === 0);
    }
    {
        // Turn off and Cancel restart failing (a 500): each said, the spinner gone, the state asked again.
        const state = { History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [], Maintenance: { On: true, Message: 'Moving' } };
        const { doc, shown, errors } = await open(state, { withScript: true, ajaxFails: 500 });
        const gets = shown.gets;
        doc.querySelector('#sciMaintOff').click();
        await wait(20);
        check('Turn off failing: says so, spinner gone, the state asked again', shown.alerts.length === 1 && /Maintenance mode didn't turn off/.test(shown.alerts[0]) &&
            shown.loading === 0 && shown.gets === gets + 1 && errors.length === 0, shown.alerts.join(' | ') + ' / ' + shown.loading);
        doc.querySelector('#sciCancel').click();
        await wait(20);
        check('Cancel restart failing: says so, spinner gone, the state asked again', shown.alerts.length === 2 && /scheduled restart wasn't cancelled/.test(shown.alerts[1]) &&
            shown.loading === 0 && shown.gets === gets + 2 && errors.length === 0, shown.alerts.join(' | ') + ' / ' + shown.loading);
    }
    {
        // The answers lost, the changes made (a proxy's 504, a connection that dropped): the state asked again shows them, so
        // nothing says they failed. With no state either, it isn't known.
        const state = { History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [], Maintenance: { On: true, Message: 'Moving' } };
        const { w, doc, shown, errors } = await open(state, { withScript: true, ajaxFails: 504 });
        state.Maintenance.On = false;
        doc.querySelector('#sciMaintOff').click();
        await wait(20);
        const off = /^Off/.test(doc.querySelector('#sciMaint').textContent);
        state.Plan = null;
        doc.querySelector('#sciCancel').click();
        await wait(20);
        const none = /^None/.test(doc.querySelector('#sciPlan').textContent);
        state.Maintenance.On = true;
        doc.querySelector('#sciMaintForm').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
        await wait(20);
        const on = /^On/.test(doc.querySelector('#sciMaint').textContent);
        check('an answer lost, the change made: Turn off, Cancel restart and Turn on each show it, and none says it failed', off && none && on && shown.alerts.length === 0 && shown.loading === 0 && errors.length === 0,
            [off, none, on, shown.alerts.join(' | '), shown.loading].join());
    }
    {
        const { w, doc, shown, state } = await open({ History: [], Maintenance: { On: false, Message: '' } }, { ajaxFails: 504 });
        state.status = new Error('504');
        doc.querySelector('#sciMaintForm').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
        await wait(20);
        check('Turn on, with no answer and no state either: not said to have failed', shown.alerts.length === 1 && /isn't known whether that was done/.test(shown.alerts[0]), shown.alerts.join(' | '));
    }
    {
        // A change the server couldn't save: said, on and off.
        const said = [];
        for (const On of [true, false]) {
            const { doc } = await open({ History: [], Maintenance: { On, Message: 'M', Unsaved: 'Couldn\'t be <saved>.' } });
            said.push([...doc.querySelectorAll('#sciMaint .sciError')].map(e => e.textContent).join());
        }
        check('maintenance: a change that couldn\'t be saved is said, on and off', said.join('|') === 'Couldn\'t be <saved>.|Couldn\'t be <saved>.', said.join('|'));
        const { doc } = await open({ History: [], Maintenance: { On: true, Message: 'M', Unsaved: 'Still being saved.', Saving: true } });
        check('maintenance: one still being saved is said, not as an error', /Still being saved\./.test(doc.querySelector('#sciMaint').textContent) && !doc.querySelector('#sciMaint .sciError'), doc.querySelector('#sciMaint').innerHTML);
    }
    {
        // Cancel restart answered 404 by a proxy: with the plan there still, or gone meanwhile (cancelled elsewhere), as wanted.
        const state = { History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [] };
        const { doc, shown, errors } = await open(state, { withScript: true, ajaxFails: 404 });
        doc.querySelector('#sciCancel').click();
        await wait(20);
        check('Cancel restart answered 404 with the plan still there (a proxy\'s): said', shown.alerts.length === 1 && /wasn't cancelled/.test(shown.alerts[0]) && shown.loading === 0, shown.alerts.join(' | '));
        shown.alerts.length = shown.cornered = 0;
        state.Plan = null;
        doc.querySelector('#sciCancel').click();
        await wait(20);
        check('Cancel restart answered 404 by a proxy, the plan gone all the same: nothing said, the corner card follows, spinner gone', shown.alerts.length === 0 && shown.cornered === 1 &&
            shown.loading === 0 && errors.length === 0, shown.alerts.join(' | ') + ' / ' + shown.cornered);
    }
    {
        // The plan came due as Cancel was pressed: the server has no plan either way, so its 409 is said.
        const state = { History: [], Plan: { Mode: 'idle', By: 'admin' }, Streams: [], Tasks: [] };
        const { doc, shown } = await open(state, { withScript: true, ajaxFails: 409 });
        state.Plan = null;
        doc.querySelector('#sciCancel').click();
        await wait(20);
        check('Cancel restart with the restart under way (409): says so', shown.alerts.join() === 'Jellyfin is already restarting or shutting down.' && shown.loading === 0, shown.alerts.join(' | '));
    }
    {
        const { doc } = await open({ History: [] });
        check('maintenance: an older server without it shows nothing of it', doc.querySelector('#sciMaint').innerHTML === '' && doc.querySelector('#sciMaintForm').classList.contains('hide') &&
            doc.querySelector('#sciMaintOff').classList.contains('hide'));
    }
});
