'use strict';
// Web Client Fixes: settings page tests in jsdom (Configuration/configPage.html with Jellyfin's ApiClient and
// Dashboard stubbed).   npm ci (once, at the repository root), then: node tests/js/page.test.js
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.WebClientFixes/Configuration/configPage.html'), 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL ' + name + (detail !== undefined ? ' ' + detail : '')); }
}

const STATUS = [
    { Id: 'native-subtitles', Name: 'Subtitles vanishing in fullscreen (Chromium)', Enabled: true, Mode: 'Checking', Checks: 'probe', Until: '2026-12-31T00:00:00Z', Clean: 0, CleanDays: 0, Count: 0, JellyfinVersion: '12.5.0' },
    { Id: 'pause-key', Name: 'Remote\'s Pause key ignored (LG TVs)', Enabled: true, Mode: 'Checking', Checks: 'evidence', Until: '2026-12-31T00:00:00Z', Clean: 2, CleanDays: 1, CleanDevices: 1, Count: 40, VersionCount: 3, CountVersion: '12.5.0', CountSince: '2026-11-01T00:00:00Z', LastUtc: '2026-11-30T20:00:00Z', LastDevice: 'Living room', LastClient: 'Jellyfin for webOS', LastDetail: 'keyCode 19' },
    { Id: 'stale-player', Enabled: true, Mode: 'Retired', Checks: 'evidence', Count: 0, Reason: '<b>not markup</b>' }
];

// status / config: 'ok' or 'fail'
async function open(status, config) {
    const dom = new JSDOM(HTML, { runScripts: 'outside-only' });
    const w = dom.window;
    const s = { w, alerts: [], saved: [], restored: [] };
    w.Dashboard = { showLoadingMsg() {}, hideLoadingMsg() {}, alert(m) { s.alerts.push(m); }, processPluginConfigurationUpdateResult() {} };
    w.ApiClient = {
        getUrl: (p, q) => p + (q ? '?fix=' + q.fix : ''),
        getJSON: () => status === 'ok' ? Promise.resolve(STATUS) : Promise.reject(new Error('500')),
        getPluginConfiguration: () => config === 'ok' ? Promise.resolve({ FixStalePlayer: true, FixNowPlayingStop: false, Other: 'kept' }) : Promise.reject(new Error('500')),
        updatePluginConfiguration: (id, c) => { s.saved.push(c); return Promise.resolve({}); },
        ajax: req => { s.restored.push(req.url); return Promise.resolve(); }
    };
    w.eval(w.document.querySelector('script').textContent);
    s.q = id => w.document.getElementById(id);
    s.status = () => s.q('wcfStatus').innerHTML;
    s.save = async () => {
        s.q('WebClientFixesForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(20);
    };
    w.document.querySelector('#WebClientFixesPage').dispatchEvent(new w.Event('pageshow'));
    await wait(20);
    return s;
}

(async () => {
    {
        const s = await open('ok', 'ok');
        check('page: switches show the stored settings (missing ones on)', s.q('FixStalePlayer').checked && !s.q('FixNowPlayingStop').checked && s.q('FixPauseKey').checked && s.q('AutoRetire').checked);
        check('page: a fix checked by clean passes shows its count, days and devices', /handled it 2 of 5 times, on 1 of 2 days, on 1 of 2 devices/.test(s.status()), s.status());
        check('0.11 page: the subtitle fix (checked by one look) says what it waits for, not a count', /Waiting for a video with subtitles/.test(s.status()) && !/handled it 0 of 5/.test(s.status()), s.status());
        check('page: server text is escaped', s.status().includes('&lt;b&gt;not markup&lt;/b&gt;'));
        check('0.14 page: each fix named by the server (no list of names of its own)', s.status().includes("Remote's Pause key ignored (LG TVs)") && s.status().includes('>stale-player<'), s.status());
        check('0.14 page: Stepped in on the version running, and in all since counting began', /3 on 12\.5\.0<br><small[^>]*>40 since /.test(s.status()), s.status());
        check('0.14 page: a fix never stepped in: "never", not "since the server started"', /never/.test(s.status()) && !/since the server started/.test(s.status()));
        // 0.15: the State column at a glance, a dot beside Checking and Watching, labels for the phone layout.
        check('0.15 page: a summary counts the fixes by state, after the Jellyfin version', /Jellyfin 12\.5\.0 · 0 on, 2 checking, 1 retired<\/p>/.test(s.status()), s.status());
        const rows = s.q('wcfStatus').querySelectorAll('tbody tr');
        check('0.15 page: a fix being checked has the dot, a retired one doesn\'t', rows.length === 3 && rows[0].querySelector('.wcfDot') && rows[1].querySelector('.wcfDot') && !rows[2].querySelector('.wcfDot'));
        check('0.15 page: each value cell names its column (shown on phones)', [...rows[1].querySelectorAll('.wcfLabel')].map(l => l.textContent).join() === 'State,Stepped in,Last');
        check('0.15 page: Last gives the time, then the device and app, then the detail', /<span class="wcfLabel secondaryText">Last<\/span>[^<]+<br><small[^>]*>Living room · Jellyfin for webOS<\/small><br><small[^>]*>keyCode 19<\/small>/.test(rows[1].innerHTML), rows[1].innerHTML);
        check('0.15 page: every switch the script loads is on the page once, under a heading', ['FixStalePlayer', 'FixNowPlayingStop', 'WakeAudio', 'FixNativeSubtitles', 'FixPauseKey', 'FixBitrateCap', 'FixSubtitleOffset', 'FixDashboardPages', 'FixHomeRefresh', 'FixAppFullscreen', 'FixHomeRows', 'FixShuffleOrder', 'FixAppLinks', 'FixStreamPosition', 'FixAppAutoplay', 'FixAppBitrate', 'FixMouseCursor', 'FixLetterBar', 'FixCardOverlay', 'FixKdeMediaKeys', 'FixPlayingFavorite', 'FixUserPolicy', 'FixTvHeader', 'FixServerName', 'AutoRetire'].every(id => s.w.document.querySelectorAll('#' + id).length === 1 && s.q(id).closest('.wcfGroup').querySelector('h3')));
        check('0.15 page: the four new switches show (on by default)', ['FixHomeRows', 'FixShuffleOrder', 'FixAppLinks', 'FixStreamPosition'].every(id => s.q(id).checked));
        // The six fixes added later in 0.15, each under its device's heading, with a Details toggle naming its issue.
        const SIX = { FixAppAutoplay: ['Android', 'jellyfin-android/issues/2259'], FixAppBitrate: ['Android', 'jellyfin-android/issues/2227'], FixMouseCursor: ['Phones', 'jellyfin-web/issues/8716'],
            FixLetterBar: ['Computers', 'jellyfin-web/issues/8562'], FixCardOverlay: ['Computers', 'jellyfin-web/issues/8542'], FixPlayingFavorite: ['Every device', 'jellyfin/issues/14981'] };
        const fixRow = (id, heading, issue) => {
            const row = s.q(id).closest('.checkboxContainer');
            return s.q(id).closest('.wcfGroup').querySelector('h3').textContent === heading && row.classList.contains('checkboxContainer-withDescription') &&
                row.querySelector('.fieldDescription.checkboxFieldDescription') && row.querySelector('details.wcfMore > summary.button-link') &&
                row.querySelector('details a.button-link[target="_blank"][rel="noopener"][href="https://github.com/jellyfin/' + SIX[id][1] + '"]');
        }));
        {
            // 0.16: server-name, last under Every device, written like the rows before it.
            const row = s.q('FixServerName').closest('.checkboxContainer'), group = s.q('FixServerName').closest('.wcfGroup');
            check('0.16 page: the server-name switch shows (on by default), last under Every device', s.q('FixServerName').checked && group.querySelector('h3').textContent === 'Every device' &&
                [...group.querySelectorAll('.checkboxContainer')].pop() === row, group.querySelector('h3').textContent);
            check('0.16 page: ...with a description and Details linking its issue', row.classList.contains('checkboxContainer-withDescription') && row.querySelector('.fieldDescription.checkboxFieldDescription') &&
                row.querySelector('details.wcfMore > summary.button-link') && row.querySelector('details a.button-link[target="_blank"][rel="noopener"][href="https://github.com/jellyfin/jellyfin-web/issues/8753"]'));
        }
        const kde = s.q('FixKdeMediaKeys'), kdeRow = kde.closest('.checkboxContainer');
        check('kde-media-keys page: its switch shows (on by default) under Computers, after the card fix, with a description and Details linking both issues', kde.checked &&
            kde.closest('.wcfGroup').querySelector('h3').textContent === 'Computers' && kdeRow.previousElementSibling.contains(s.q('FixCardOverlay')) &&
            kdeRow.classList.contains('checkboxContainer-withDescription') && kdeRow.querySelector('.fieldDescription.checkboxFieldDescription') && kdeRow.querySelector('details.wcfMore > summary.button-link') &&
            ['5208', '5087'].every(n => kdeRow.querySelector('details a.button-link[target="_blank"][rel="noopener"][href="https://github.com/jellyfin/jellyfin-web/issues/' + n + '"]')));
                row.querySelector('details a.button-link[target="_blank"][rel="noopener"][href="https://github.com/jellyfin/' + issue + '"]');
        };
        check('0.15 page: the six newer switches show (on by default)', Object.keys(SIX).every(id => s.q(id).checked));
        check('0.15 page: ...each under its device\'s heading, with a description and Details linking its issue', Object.keys(SIX).every(id => fixRow(id, SIX[id][0], SIX[id][1])));
        check('0.16 page: the TV header switch shows (on by default), under TVs after the Pause key, with a description and Details linking its issue',
            s.q('FixTvHeader').checked && fixRow('FixTvHeader', 'TVs', 'jellyfin-web/issues/8868') &&
            s.q('FixPauseKey').closest('.checkboxContainer').nextElementSibling === s.q('FixTvHeader').closest('.checkboxContainer'));
        s.q('FixPauseKey').checked = false;
        await s.save();
        check('page: save writes the switches over the stored settings', s.saved.length === 1 && s.saved[0].FixPauseKey === false && s.saved[0].FixStalePlayer === true && s.saved[0].Other === 'kept' && s.saved[0].FixHomeRows === true && s.saved[0].FixStreamPosition === true && ['FixAppAutoplay', 'FixAppBitrate', 'FixMouseCursor', 'FixLetterBar', 'FixCardOverlay', 'FixPlayingFavorite', 'FixUserPolicy', 'FixTvHeader'].every(id => s.saved[0][id] === true));
            // user-policy: not reported to Jellyfin, so its Details name no issue.
            const row = s.q('FixUserPolicy').closest('.checkboxContainer');
            check('page: the user-policy switch shows (on by default), under Every device, after the dashboard crash fix, with a description and Details',
                s.q('FixUserPolicy').checked && s.q('FixUserPolicy').closest('.wcfGroup').querySelector('h3').textContent === 'Every device' &&
                row.previousElementSibling.querySelector('#FixDashboardPages') && row.classList.contains('checkboxContainer-withDescription') &&
                row.querySelector('.fieldDescription.checkboxFieldDescription') && row.querySelector('details.wcfMore > summary.button-link') && !row.querySelector('details a'));
        const boxes = [...s.q('WebClientFixesForm').querySelectorAll('input[type="checkbox"]')];
        check('page: every checkbox on the page is saved, under its id', boxes.length === 22 && boxes.every(b => s.saved[0][b.id] === b.checked), boxes.map(b => b.id).join());
        s.q('wcfStatus').querySelector('.wcfRestore').click();
        await wait(20);
        check('page: Turn back on asks for that fix', s.restored.length === 1 && /Restore\?fix=stale-player/.test(s.restored[0]), s.restored.join());
        s.w.close();
    }
    {
        // 0.10 loaded the settings and the status together: a failed status left every switch unticked, and Save then
        // turned every fix off.
        const s = await open('fail', 'ok');
        check('0.11 page: the status failing doesn\'t keep the settings from showing', s.q('FixStalePlayer').checked && s.q('FixPauseKey').checked && !s.q('FixNowPlayingStop').checked);
        check('0.11 page: ...and says it failed', /Couldn't load the status/.test(s.status()), s.status());
        await s.save();
        check('0.11 page: ...and Save keeps the settings', s.saved.length === 1 && s.saved[0].FixStalePlayer === true && s.saved[0].FixPauseKey === true);
        s.w.close();
    }
    {
        const s = await open('ok', 'fail');
        await s.save();
        check('0.11 page: settings that didn\'t load aren\'t saved over (they\'d all read as off)', s.saved.length === 0 && s.alerts.length === 1, s.alerts.join());
        s.w.close();
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
