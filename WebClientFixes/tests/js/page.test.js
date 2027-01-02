'use strict';
// Web Client Fixes: settings page tests in jsdom (Configuration/configPage.html with Jellyfin's ApiClient and
// Dashboard stubbed).   npm ci (once, at the repository root), then: node tests/js/page.test.js
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const { checks } = require('../../../tools/checks');

const HTML = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.WebClientFixes/Configuration/configPage.html'), 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));
// A promise rejected with nothing to catch it is a FAIL and the run goes on; a run that stops early says where.
const { check, run } = checks();

// What a check needs comes from the server (CleanNeeded, DaysNeeded, DevicesNeeded): not 5, 2 and 2 here, to show the
// page reads them.
const STATUS = [
    { Id: 'native-subtitles', Name: 'Subtitles vanishing in fullscreen (Chromium)', Enabled: true, Mode: 'Checking', Waiting: 'a video with subtitles in a Chromium browser on a computer', Until: '2026-12-31T00:00:00Z', Clean: 0, CleanDays: 0, CleanDevices: 0, CleanNeeded: 5, DaysNeeded: 2, DevicesNeeded: 2, Count: 0, VersionCount: 0, JellyfinVersion: '12.5.0' },
    { Id: 'pause-key', Name: 'Remote\'s Pause key ignored (LG TVs)', Enabled: true, Mode: 'Checking', Until: '2026-12-31T00:00:00Z', Clean: 2, CleanDays: 1, CleanDevices: 1, NeedsAgreement: true, CleanNeeded: 6, DaysNeeded: 3, DevicesNeeded: 4, Count: 40, VersionCount: 3, CountVersion: '12.5.0', CountSince: '2026-11-01T00:00:00Z', LastUtc: '2026-11-30T20:00:00Z', LastDevice: 'Living room', LastClient: 'Jellyfin for webOS', LastDetail: 'keyCode 19' },
    { Id: 'stale-player', Enabled: true, Mode: 'Retired', Count: 0, VersionCount: 0, Reason: '<b>not markup</b>' }
];

// A fix's row with nothing beside its switch.
const blank = r => r.querySelector('.wcfResult').innerHTML === '';

// status / config: 'ok' or 'fail'
async function open(status, config) {
    // jsdom can't load a page again, and says so: that is the page's reload, counted.
    const virtualConsole = new VirtualConsole();
    const dom = new JSDOM(HTML, { runScripts: 'outside-only', virtualConsole });
    const w = dom.window;
    const s = { w, alerts: [], saved: [], restored: [], reloads: 0, sessions: [{}], asked: [], questions: [] };
    virtualConsole.on('jsdomError', e => { /navigation/.test(e.message) ? s.reloads++ : console.error(e); });
    w.Dashboard = { showLoadingMsg() {}, hideLoadingMsg() {}, alert(m) { s.alerts.push(m); }, confirm(o, title, answer) { s.questions.push({ ...o, answer }); }, processPluginConfigurationUpdateResult() {} };
    w.ApiClient = {
        getUrl: (p, q) => p + (q ? '?fix=' + q.fix : ''),
        getJSON: () => status === 'ok' ? Promise.resolve(STATUS) : Promise.reject(new Error('500')),
        getPluginConfiguration: () => config === 'ok' ? Promise.resolve({ FixStalePlayer: true, FixNowPlayingStop: false, Other: 'kept' }) : Promise.reject(new Error('500')),
        deviceId: () => 'this-device',
        getSessions: o => { s.asked.push(o.deviceId); return s.sessions ? Promise.resolve(s.sessions) : Promise.reject(new Error('500')); },
        updatePluginConfiguration: (id, c) => { s.saved.push(c); return Promise.resolve({}); },
        ajax: req => { s.restored.push(req.url); return Promise.resolve(); }
    };
    w.eval(w.document.querySelector('script').textContent);
    s.q = id => w.document.getElementById(id);
    s.row = id => w.document.querySelector('.wcfFix[data-fix="' + id + '"]');
    s.summary = () => s.q('wcfSummary').innerHTML;
    s.said = id => s.row(id).querySelector('.wcfResult').innerHTML;
    s.status = () => s.q('wcfFixes').innerHTML;
    // The fixes Search and Show leave listed.
    s.listed = () => [...w.document.querySelectorAll('.wcfGroup:not(.hide) .wcfFix:not(.hide)')].map(r => r.getAttribute('data-fix'));
    s.find = (words, show) => {
        s.q('wcfSearch').value = words;
        s.q('wcfSearch').dispatchEvent(new w.Event('input', { bubbles: true }));
        s.q('wcfShow').value = show;
        s.change('wcfShow');
        return s.listed().join();
    };
    s.change = id => s.q(id).dispatchEvent(new w.Event('change', { bubbles: true }));
    s.save = async () => {
        s.q('WebClientFixesForm').querySelector('[type="submit"]').click();
        await wait(20);
    };
    s.show = () => w.document.querySelector('#WebClientFixesPage').dispatchEvent(new w.Event('pageshow'));
    s.show();
    await wait(20);
    return s;
}

run(async () => {
    {
        const s = await open('ok', 'ok');
        check('page: switches show the stored settings (missing ones on)', s.q('FixStalePlayer').checked && !s.q('FixNowPlayingStop').checked && s.q('FixPauseKey').checked && s.q('AutoRetire').checked);
        check('page: a fix checked by clean passes shows its count, days and devices, of what the server says a check needs', /handled it 2 of 6 times, on 1 of 3 days, on 1 of 4 devices/.test(s.status()), s.status());
        check('page: a check with reports from one ordinary user alone says who else it needs, and no other check does', /of 4 devices<\/small><br><small[^>]*>Still needs a report from an administrator or a second user<\/small>/.test(s.said('pause-key')) && !/Still needs/.test(s.said('native-subtitles')), s.said('pause-key'));
        check('0.11 page: the subtitle fix (checked by one look) says what it waits for (its Waiting, from the server), not a count', /Waiting for a video with subtitles in a Chromium browser on a computer/.test(s.status()) && !/handled it 0 of 5/.test(s.status()), s.status());
        check('page: server text is escaped', s.status().includes('&lt;b&gt;not markup&lt;/b&gt;'));
        // A fix's row has its switch and what it is doing, found by the fix's id.
        check('0.18 page: a fix\'s status shows in its switch\'s row', /checking until/.test(s.said('pause-key')) && /Retired/.test(s.said('stale-player')), s.row('pause-key').innerHTML);
        check('0.18 page: a fix the server gave no status for says nothing', blank(s.row('nowplaying-stop')) && blank(s.row('home-empty')));
        check('0.14 page: Stepped in on the version running, and in all since counting began', /^.*Stepped in 3 times on 12\.5\.0<span[^>]*>, 40 since /.test(s.said('pause-key')), s.said('pause-key'));
        check('page: a fix that never stepped in doesn\'t say so, and isn\'t called on: its switch shows that', !/tepped in|never/.test(s.said('native-subtitles')) && !/>On</.test(s.status()), s.said('native-subtitles'));
        // 0.15: the fixes at a glance, a dot beside Checking and Watching.
        check('0.15 page: a summary counts the fixes by state, after the Jellyfin version', s.summary() === 'Jellyfin 12.5.0 · 0 on, 2 checking, 1 retired. 1 stepped in on this version: a fix with nothing beside it hasn\'t been needed yet.', s.summary());
        const rows = ['native-subtitles', 'pause-key', 'stale-player'].map(s.row);
        check('0.15 page: a fix being checked has the dot, a retired one doesn\'t', rows[0].querySelector('.wcfDot') && rows[1].querySelector('.wcfDot') && !rows[2].querySelector('.wcfDot'));
        check('0.15 page: when it last stepped in, then the device and app, then the detail', /<br><small[^>]*>Last [^<]+ · Living room · Jellyfin for webOS · keyCode 19<\/small>/.test(s.said('pause-key')), s.said('pause-key'));
        // Every fix's switch (the page's two others, UseFixes and AutoRetire, govern them all).
        const SWITCHES = ['FixStalePlayer', 'FixNowPlayingStop', 'WakeAudio', 'FixNativeSubtitles', 'FixMkvSound', 'FixPauseKey', 'FixBitrateCap', 'FixSubtitleOffset', 'FixDashboardPages', 'FixSidebarLinks', 'FixHomeRefresh', 'FixAppFullscreen', 'FixHomeRows', 'FixNextUpList', 'FixLandingTab', 'FixBookReader', 'FixListPick', 'FixDeletedRows', 'FixDeleteFolder', 'FixTranscodeFolder', 'FixCacheFolder', 'FixShuffleOrder', 'FixFilteredPlay', 'FixRepeatMode', 'FixLibraryFlash', 'FixBackPlace', 'FixRandomSort', 'FixGenresRefresh', 'FixAppLinks', 'FixAppBack', 'FixStreamPosition', 'FixAppAutoplay', 'FixAppBitrate', 'FixMouseCursor', 'FixVideoLandscape', 'FixDescriptionSelect', 'FixEdgeSwipe', 'FixLetterBar', 'FixCardOverlay', 'FixNarrowBar', 'FixKdeMediaKeys', 'FixEpisodeEnd', 'FixPlayingFavorite', 'FixLateStop', 'FixStopAnswered', 'FixRemoteSessions', 'FixAudioFade', 'FixUserPolicy', 'FixTvHeader', 'FixTvGuideScroll', 'FixServerName', 'FixParentalRefusal', 'FixCastRejoin', 'FixAppScriptCache', 'FixCastRepair', 'FixUiLanguage', 'FixAudioRoute', 'FixHomeEmpty', 'FixAppNotification', 'FixStillWatching', 'FixDashboardLive', 'FixStreamSpeed', 'FixStreamStop', 'FixStreamEarly', 'FixServerWait', 'FixNextStop', 'FixEarlyTracks', 'FixUnflaggedSound', 'FixEarlyPause', 'FixNextTwice', 'FixNextRepeat', 'FixPlaylistTwice', 'FixOldSegments', 'FixNextEpisodeBox', 'FixSkippedLoad', 'FixLoadingPlace', 'FixKeepSignIn', 'FixMoviePosters', 'FixEpisodePoster', 'FixEmptyImages', 'FixPluginScripts', 'FixQueueSpace', 'FixSessionsHardware', 'FixLibraryAddScan', 'FixLibraryOptions'];
        check('0.15 page: every switch the script loads is on the page once, under a heading', SWITCHES.every(id => s.w.document.querySelectorAll('#' + id).length === 1 && s.q(id).closest('.wcfGroup').querySelector('h4')));
        // UseFixes and AutoRetire govern every fix: at the top, not among their rows.
        check('0.18 page: Turn off fixes Jellyfin no longer needs is at the top, above the fixes, not among them', s.q('WebClientFixesForm').querySelectorAll('input[type="checkbox"]')[1] === s.q('AutoRetire') && !s.q('AutoRetire').closest('#wcfFixes'));
        check('page: every row has its switch, what it did and what it is about, in a panel', [...s.w.document.querySelectorAll('.wcfFix')].every(r => r.children.length === 3 && ['checkboxContainer', 'wcfResult', 'wcfAbout'].every((c, i) => r.children[i].classList.contains(c)) && r.closest('.paperList')));
        check('page: each group says how many fixes it has', [...s.w.document.querySelectorAll('.wcfGroup')].every(g => g.querySelector('.wcfCount').textContent === g.querySelectorAll('.wcfFix').length + ' fixes'));
        // In the style and the script (the page's text has issue numbers such as #8900): any hex, rgb() or hsl() colour.
        const code = [...HTML.matchAll(/<(style|script)[^>]*>([\s\S]*?)<\/\1>/g)].map(m => m[2]).join('\n');
        const COLOUR = '#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\\b|(?:rgb|hsl)a?\\(';
        check('0.18 page: colours only from Jellyfin\'s theme (no inline colours, a colour only as a theme variable\'s fallback)', !/style="[^"]*color/.test(HTML) &&
            (code.match(new RegExp(COLOUR, 'g')) || []).length === (code.match(new RegExp('var\\(--jf-palette-[\\w-]+, (?:' + COLOUR + ')', 'g')) || []).length);
        check('0.15 page: the four new switches show (on by default)', ['FixHomeRows', 'FixShuffleOrder', 'FixAppLinks', 'FixStreamPosition'].every(id => s.q(id).checked));
        // A fix's row: under its device's heading, with what the user sees, then the cause with its issues' links (none: no link).
        const fixRow = (id, heading, issues) => {
            const about = s.q(id).closest('.wcfFix').querySelector('.wcfAbout');
            return s.q(id).closest('.wcfGroup').querySelector('h4').firstChild.data === heading && about.querySelector('summary[aria-label]') && about.children.length === 3 && [...about.children].slice(1).every(d => d.textContent.trim()) &&
                (issues.length ? issues.every(issue => about.querySelector('a.button-link[target="_blank"][rel="noopener"][href="https://github.com/jellyfin/' + issue + '"]')) : !about.querySelector('a'));
        };
        // The switches from later in 0.15 on: heading and issues (user-policy, audio-route, app-back, app-script-cache, app-notification, edge-swipe, home-empty, stream-speed, stream-stop, stream-early, server-wait, next-stop, loading-place, early-tracks, early-pause, next-twice, skipped-load, audio-fade, late-stop, stop-answered, queue-space, sessions-hardware, plugin-scripts and library-add-scan weren't reported to Jellyfin:
        // no link; stream-speed names jellyfin-android #1023, the app's own player's report, unlinked). Their order on the page is the catalogue's (the server tests check it).
        const ROWS = {
            FixAudioRoute: ['Android', []], FixAppAutoplay: ['Android', ['jellyfin-android/issues/2259']], FixAppBitrate: ['Android', ['jellyfin-android/issues/2227']], FixCastRejoin: ['Android', ['jellyfin-android/issues/459']],
            FixAppBack: ['Android', []], FixAppScriptCache: ['Android', []], FixAppNotification: ['Android', []],
            FixMouseCursor: ['Phones', ['jellyfin-web/issues/8716']], FixVideoLandscape: ['Phones', ['jellyfin-web/issues/8974']], FixDescriptionSelect: ['Phones', ['jellyfin-web/issues/8285']], FixEdgeSwipe: ['Phones', []], FixHomeEmpty: ['Phones', []], FixTvHeader: ['TVs', ['jellyfin-web/issues/8868']], FixTvGuideScroll: ['TVs', ['jellyfin-web/issues/5705']],
            FixMkvSound: ['Computers', ['jellyfin-web/pull/8823']], FixLetterBar: ['Computers', ['jellyfin-web/issues/8562']], FixCardOverlay: ['Computers', ['jellyfin-web/issues/8542']], FixNarrowBar: ['Computers', ['jellyfin-web/issues/8685']],
            FixKdeMediaKeys: ['Computers', ['jellyfin-web/issues/5208', 'jellyfin-web/issues/5087']], FixEpisodeEnd: ['Computers', ['jellyfin-desktop/issues/634']], FixQueueSpace: ['Computers', []],
            FixPlayingFavorite: ['Every device', ['jellyfin/issues/14981']], FixLateStop: ['Every device', []], FixStopAnswered: ['Every device', []], FixRemoteSessions: ['Every device', ['jellyfin/issues/18286']], FixEarlyPause: ['Every device', []], FixNextTwice: ['Every device', []], FixNextRepeat: ['Every device', ['jellyfin-web/issues/7246']], FixPlaylistTwice: ['Every device', ['jellyfin-web/issues/8957']], FixOldSegments: ['Every device', ['jellyfin-web/pull/8588']], FixNextEpisodeBox: ['Every device', ['jellyfin-web/issues/8977']], FixSkippedLoad: ['Every device', []], FixLoadingPlace: ['Every device', []], FixAudioFade: ['Every device', []], FixStillWatching: ['Every device', ['jellyfin-web/issues/8492']], FixSidebarLinks: ['Every device', []], FixUserPolicy: ['Every device', []], FixDashboardLive: ['Every device', ['jellyfin-web/issues/7561']], FixSessionsHardware: ['Every device', []], FixLibraryAddScan: ['Every device', []], FixLibraryOptions: ['Every device', ['jellyfin-web/issues/8955']], FixStreamSpeed: ['Every device', []], FixStreamStop: ['Every device', []], FixStreamEarly: ['Every device', []], FixServerWait: ['Every device', []], FixNextStop: ['Every device', []], FixEarlyTracks: ['Every device', []], FixUnflaggedSound: ['Every device', ['jellyfin/issues/18123']], FixServerName: ['Every device', ['jellyfin-web/issues/8753']],
            FixUiLanguage: ['Every device', ['jellyfin/issues/18516', 'jellyfin-web/issues/8708']], FixMoviePosters: ['Every device', ['jellyfin-web/issues/8485']], FixEpisodePoster: ['Every device', ['jellyfin-web/issues/8784']], FixEmptyImages: ['Every device', ['jellyfin/issues/17135']], FixPluginScripts: ['Every device', []], FixCastRepair: ['Every device', ['jellyfin-android/issues/1842', 'jellyfin-web/issues/35']],
            FixParentalRefusal: ['Every device', ['jellyfin/issues/17740', 'jellyfin-web/issues/4447']], FixKeepSignIn: ['Every device', ['jellyfin-web/issues/8905']],
            FixDeletedRows: ['Every device', ['jellyfin/discussions/10700']], FixDeleteFolder: ['Every device', ['jellyfin/issues/18919']], FixTranscodeFolder: ['Every device', ['jellyfin/issues/19012']], FixCacheFolder: ['Every device', ['jellyfin/issues/9785', 'jellyfin/issues/15849']],
            FixNextUpList: ['Every device', ['jellyfin-web/pull/8844']],
            FixLandingTab: ['Every device', ['jellyfin-web/issues/8814', 'jellyfin/issues/18159']],
            FixBookReader: ['Every device', ['jellyfin/issues/8187']],
            FixFilteredPlay: ['Every device', ['jellyfin-web/issues/8505', 'jellyfin-web/issues/8834', 'jellyfin-web/issues/6955']],
            FixListPick: ['Every device', ['jellyfin-web/issues/8419', 'jellyfin-web/issues/5374']],
            FixRepeatMode: ['Every device', ['jellyfin-web/issues/6908', 'jellyfin-web/issues/8595']], FixLibraryFlash: ['Every device', ['jellyfin-web/issues/8489']], FixBackPlace: ['Every device', ['jellyfin-android/issues/2157']], FixRandomSort: ['Every device', ['jellyfin-web/issues/8892']], FixGenresRefresh: ['Every device', ['jellyfin-web/issues/8993']]
        };
        const misplaced = Object.keys(ROWS).filter(id => !s.q(id).checked || !fixRow(id, ROWS[id][0], ROWS[id][1])).join();
        check('0.15 page: the newer switches show (on by default), each under its device\'s heading, with what the user sees, then the cause and its issues', !misplaced, misplaced);
        const lastInGroup = id => [...s.q(id).closest('.wcfGroup').querySelectorAll('.checkboxContainer')].pop() === s.q(id).closest('.checkboxContainer');
        check('page: queue-space is the last switch under Computers', lastInGroup('FixQueueSpace'));
        check('page: keep-sign-in is the last switch under Every device', lastInGroup('FixKeepSignIn'));
        check('0.17.2 page: app-notification and home-empty are the last switches under Android and Phones', ['FixAppNotification', 'FixHomeEmpty'].every(lastInGroup));
        // A switch changed and not yet saved says so in its row, and stops saying so when changed back.
        s.q('FixPauseKey').checked = false;
        s.change('FixPauseKey');
        check('0.18 page: a switch turned off and not saved says it turns off when you save', /Turns off when you save/.test(s.said('pause-key')), s.row('pause-key').innerHTML);
        s.q('FixNowPlayingStop').checked = true;
        s.change('FixNowPlayingStop');
        check('0.18 page: ...and one turned on, with no status of its own', /Turns on when you save/.test(s.said('nowplaying-stop')), s.said('nowplaying-stop'));
        s.q('FixNowPlayingStop').checked = false;
        s.change('FixNowPlayingStop');
        check('0.18 page: ...changed back, it says nothing', blank(s.row('nowplaying-stop')), s.row('nowplaying-stop').innerHTML);
        // Saving AutoRetire changes every fix's State, so it says so too, under its description.
        s.q('AutoRetire').checked = false;
        s.change('AutoRetire');
        check('0.18 page: Turn off fixes Jellyfin no longer needs, changed and not saved, says so', /Turns off when you save/.test(s.q('wcfAutoRetireNote').innerHTML), s.q('wcfAutoRetireNote').innerHTML);
        s.q('AutoRetire').checked = true;
        s.change('AutoRetire');
        check('0.18 page: ...changed back, it says nothing', s.q('wcfAutoRetireNote').innerHTML === '', s.q('wcfAutoRetireNote').innerHTML);
        // The status reloaded after a save hasn't answered yet: the rows stop saying they change all the same.
        const getJSON = s.w.ApiClient.getJSON;
        s.w.ApiClient.getJSON = () => new Promise(() => {});
        await s.save();
        check('0.18 page: saved, the switch no longer says it changes, before the status comes back', !/when you save/.test(s.status()), s.row('pause-key').innerHTML);
        s.w.ApiClient.getJSON = getJSON;
        check('page: a save that works says nothing of its own', !s.alerts.length, s.alerts.join());
        check('page: save writes the switches over the stored settings', s.saved.length === 1 && s.saved[0].FixPauseKey === false && s.saved[0].FixStalePlayer === true && s.saved[0].Other === 'kept' && s.saved[0].FixHomeRows === true && s.saved[0].FixStreamPosition === true && ['FixAppAutoplay', 'FixAppBitrate', 'FixMouseCursor', 'FixVideoLandscape', 'FixDescriptionSelect', 'FixLetterBar', 'FixCardOverlay', 'FixPlayingFavorite', 'FixStillWatching', 'FixCastRejoin', 'FixAppScriptCache', 'FixCastRepair'].every(id => s.saved[0][id] === true));
        const boxes = [...s.q('WebClientFixesForm').querySelectorAll('input[type="checkbox"]')];
        check('page: every checkbox on the page is saved, under its id', boxes.length === SWITCHES.length + 2 && boxes.every(b => s.saved[0][b.id] === b.checked), boxes.map(b => b.id).join());
        check('0.18 page: Turn back on shows only in a retired or watching fix\'s row', s.q('wcfFixes').querySelectorAll('.wcfRestore').length === 1 && s.row('stale-player').querySelector('.wcfRestore'));
        s.q('wcfFixes').querySelector('.wcfRestore').click();
        await wait(20);
        check('page: Turn back on asks for that fix', s.restored.length === 1 && /Restore\?fix=stale-player/.test(s.restored[0]), s.restored.join());
        s.w.close();
    }
    // ---------------- Settings that come late, or not at all
    {
        const s = await open('ok', 'ok');
        let come;
        s.w.ApiClient.getPluginConfiguration = () => new Promise(r => { come = r; });
        s.q('FixPauseKey').focus();
        s.show();
        check('page: shown again, the switch keeps the focus Jellyfin gave it', s.w.document.activeElement === s.q('FixPauseKey') && !s.q('FixPauseKey').disabled);
        s.q('FixPauseKey').checked = false;
        s.change('FixPauseKey');
        come({ FixPauseKey: true, FixHomeRows: false });
        await wait(5);
        check('page: a switch changed before the settings came stays changed, and says it isn\'t saved', !s.q('FixPauseKey').checked && /Turns off when you save/.test(s.said('pause-key')) && !s.q('FixHomeRows').checked, s.said('pause-key'));
        s.show();
        for (const on of [true, false]) {
            s.q('FixPauseKey').checked = on;
            s.change('FixPauseKey');
        }
        come({ FixPauseKey: true });
        await wait(5);
        check('page: a switch changed and put back before the settings came goes by them', s.q('FixPauseKey').checked && !/when you save/.test(s.said('pause-key')), s.said('pause-key'));
        const problem = () => s.q('wcfProblem') ? s.q('wcfProblem').textContent : '';
        const fine = problem();
        s.w.ApiClient.getPluginConfiguration = () => Promise.reject(new Error('503'));
        s.show();
        await wait(5);
        check('page: the settings failed to load: it says so', fine === '' && /couldn't be loaded/.test(problem()), problem());
        const shown = !s.q('wcfProblem').classList.contains('wcfError');
        s.w.ApiClient.getPluginConfiguration = () => Promise.resolve({ UnreadSince: '2027-01-02T08:00:00Z' });
        s.w.ApiClient.getJSON = () => Promise.reject(new Error('500'));
        s.show();
        await wait(5);
        check('page: the settings file can\'t be read: it says that these are the defaults, and what saving does', shown && /can't read the file/.test(problem()) && /replaces/.test(problem()), problem());
        // The file reads again by the time Refresh is pressed.
        const late = s.w.ApiClient.getPluginConfiguration;
        s.w.ApiClient.getPluginConfiguration = () => Promise.resolve({ FixHomeRows: false });
        s.q('FixPauseKey').checked = false;
        s.change('FixPauseKey');
        s.q('wcfRefresh').click();
        await wait(5);
        check('page: Refresh asks for settings that couldn\'t be read too, and keeps a switch changed here', problem() === '' && !s.q('FixHomeRows').checked && !s.q('FixPauseKey').checked && /Turns off when you save/.test(s.said('pause-key')), problem());
        s.w.ApiClient.getPluginConfiguration = late;
        s.show();
        await wait(5);
        await s.save();
        check('page: ...and once saved, nothing', problem() === '' && !s.saved[0].UnreadSince, problem());
        s.w.close();
    }
    // ---------------- Use the fixes: every fix off at once
    {
        const s = await open('ok', 'ok');
        // The server's settings, as it keeps them: another device can change them too.
        let server = { FixStalePlayer: true, FixNowPlayingStop: false };
        s.w.ApiClient.getPluginConfiguration = () => Promise.resolve({ ...server });
        s.w.ApiClient.updatePluginConfiguration = (id, c) => { server = { ...c }; s.saved.push(c); return Promise.resolve({}); };
        const set = (id, on) => { s.q(id).checked = on; s.change(id); };
        const use = on => set('UseFixes', on);
        const last = () => s.saved[s.saved.length - 1];
        const shows = id => !s.q(id).classList.contains('hide') && s.q(id).textContent !== '';
        check('all off: Use the fixes is the first switch, on by default, with no notice while it is', s.q('WebClientFixesForm').querySelector('input[type="checkbox"]') === s.q('UseFixes') && s.q('UseFixes').checked && !shows('wcfAllOff'));
        set('FixPauseKey', false);
        await s.save();
        check('all off: saving another switch reloads nothing, and asks the server nothing', s.saved.length === 1 && s.reloads === 0 && !s.asked.length, s.reloads);
        use(false);
        check('all off: turned off and not saved, it says so, and nothing reloads', /Turns off when you save/.test(s.q('wcfUseFixesNote').innerHTML) && s.reloads === 0 && !shows('wcfAllOff'), s.q('wcfUseFixesNote').innerHTML);
        // The server's status once it is saved: since when, and the fixes that stay on.
        const status = [...STATUS, { Id: 'delete-folder', Enabled: true, Mode: 'Active', Count: 0, VersionCount: 0, ProtectsFiles: true }, { Id: 'wake-audio', Enabled: true, Mode: 'Watching', Until: '2026-12-31T00:00:00Z', Reason: 'off, and devices watch for the bug', Count: 0, VersionCount: 0 }, { Id: 'bitrate-cap', Enabled: true, Mode: 'Active', Reason: 'stays on until the next upgrade', Count: 0, VersionCount: 0 }];
        let off = status.map(f => ({ ...f, JellyfinVersion: '12.5.0', AllOffSince: '2026-12-20T12:00:00Z' }));
        s.w.ApiClient.getJSON = () => Promise.resolve(off);
        await s.save();
        check('all off: saved, this page reloads once: the server has nothing playing on this device', last().UseFixes === false && s.reloads === 1 && s.asked.join() === 'this-device', s.reloads);
        check('all off: the fixes\' own switches are saved as they were', last().FixStalePlayer === true && last().FixPauseKey === false && last().FixNowPlayingStop === false && last().AutoRetire === true);
        const notice = s.q('wcfAllOff').textContent;
        check('all off: a notice says so, since when, and what those that protect files do', shows('wcfAllOff') && notice.includes('off since ' + new Date('2026-12-20T12:00:00Z').toLocaleDateString() + '. Those that keep Jellyfin from deleting your files go by their own switches. To have the rest back as their own switches say, turn on Use the fixes and save.'), notice);
        check('all off: the summary counts none as on but those that protect files', s.summary() === 'Jellyfin 12.5.0 · all off but 1. 1 stepped in on this version.', s.summary());
        check('all off: a fix that protects files says it is on, another that it is off, without the reason it would stay on', /On: it protects your files/.test(s.said('delete-folder')) && /Off with all the fixes/.test(s.said('bitrate-cap')) && !/stays on/.test(s.said('bitrate-cap')), s.said('bitrate-cap'));
        check('all off: a check and a watch say they wait, and give no end date', /Check waiting/.test(s.said('native-subtitles')) && /not watching/.test(s.said('wake-audio')) && !/until \d|devices watch/.test(s.said('wake-audio')), s.said('wake-audio'));
        off = off.map(f => ({ ...f, Enabled: !f.ProtectsFiles }));
        s.q('wcfRefresh').click();
        await wait(5);
        check('all off: with those that protect files switched off too, the summary counts none as on', /all off\. /.test(s.summary()), s.summary());
        // The settings fail to load, the status doesn't: the status says it.
        const load = s.w.ApiClient.getPluginConfiguration;
        s.w.ApiClient.getPluginConfiguration = () => Promise.reject(new Error('500'));
        s.show();
        await wait(20);
        check('all off: the settings not loaded, the status tells it', shows('wcfAllOff') && /all off/.test(s.summary()), s.summary());
        s.w.ApiClient.getPluginConfiguration = load;
        s.show();
        await wait(20);
        use(true);
        await s.save();
        check('all off: turned on again and saved, this page reloads, and the notice goes', last().UseFixes === true && s.reloads === 2 && !shows('wcfAllOff'), s.reloads);

        // This browser plays something, as the server has it (the TV layout shows no playing bar): a reload would stop it.
        s.sessions = [{}, { NowPlayingItem: { Name: 'a song' } }];
        use(false);
        await s.save();
        check('all off: with something playing here, saved, it asks instead of reloading, in Jellyfin\'s dialog', last().UseFixes === false && s.reloads === 2 && s.questions.length === 1 && /playing in this browser/.test(s.questions[0].text) && s.questions[0].confirmText === 'Reload now' && s.questions[0].cancelText === 'Later', s.reloads);
        s.questions[0].answer(false);
        check('all off: Later reloads nothing', s.reloads === 2);
        use(true);
        await s.save();
        s.questions[1].answer(true);
        check('all off: Reload now reloads', s.reloads === 3, s.reloads);
        use(false);
        await s.save();
        s.questions[2].answer(false);
        // Another device's player shows its bar here too: this browser plays nothing.
        s.sessions = [{}];
        s.w.document.body.insertAdjacentHTML('beforeend', '<div class="nowPlayingBar"></div>');
        use(true);
        await s.save();
        check('all off: only controlling another device, it reloads without asking', s.reloads === 4 && s.questions.length === 3, s.reloads);
        s.sessions = null;
        use(false);
        await s.save();
        check('all off: the server doesn\'t say what plays: it asks', s.reloads === 4 && s.questions.length === 4, s.reloads);
        s.sessions = [{}];

        // Changed on another device since this page loaded it.
        server.UseFixes = true;
        server.FixShuffleOrder = false;
        set('FixPauseKey', true);
        await s.save();
        check('all off: another device changed it, and another switch: saving one here leaves both, shows them, and reloads nothing', last().UseFixes === true && last().FixShuffleOrder === false && last().FixPauseKey === true && s.q('UseFixes').checked && !s.q('FixShuffleOrder').checked && s.reloads === 4, s.reloads);

        // Switched and put back before any save, then changed on another device: not this page's to write.
        set('FixHomeRows', false);
        set('FixHomeRows', true);
        server.FixHomeRows = false;
        await s.save();
        check('page: a switch put back before a save isn\'t written over another device\'s change, and shows it', server.FixHomeRows === false && !s.q('FixHomeRows').checked, server.FixHomeRows);

        // A save that never got to writing: a switch put back isn't written over another device's change either.
        const settings = s.w.ApiClient.getPluginConfiguration;
        s.w.ApiClient.getPluginConfiguration = () => Promise.reject(new Error('503'));
        set('FixAudioFade', false);
        await s.save();
        s.w.ApiClient.getPluginConfiguration = settings;
        set('FixAudioFade', true);
        server.FixAudioFade = false;
        await s.save();
        check('page: a save that never reached the server leaves nothing to write again', server.FixAudioFade === false && s.alerts.pop() && !s.alerts.length, server.FixAudioFade);

        // A save that fails, and one that ends after the page was left.
        const update = s.w.ApiClient.updatePluginConfiguration;
        s.w.ApiClient.updatePluginConfiguration = () => Promise.reject(new Error('500'));
        use(false);
        await s.save();
        check('page: a save that fails says so, keeps the change unsaved, and reloads nothing', s.alerts.length === 1 && /couldn't be saved/.test(s.alerts[0]) && /Turns off when you save/.test(s.q('wcfUseFixesNote').innerHTML) && s.reloads === 4, s.alerts.join());
        s.w.ApiClient.updatePluginConfiguration = update;
        // The answer of a save that reached the server is lost: put back and saved, the switch is written.
        await wait(5);
        s.w.ApiClient.updatePluginConfiguration = (id, c) => { server = { ...c }; return Promise.reject(new Error('lost')); };
        await s.save();
        s.w.ApiClient.updatePluginConfiguration = update;
        use(true);
        await s.save();
        check('page: a save whose answer was lost, its switch put back and saved: written', server.UseFixes === true && s.reloads === 4 && s.alerts.length === 2, `${server.UseFixes} ${s.reloads}`);

        // A switch put back while a save is under way: one save at a time, and the switch is still to save.
        const slow = (reaches = true) => { let go; const gate = new Promise(r => { go = r; }); s.w.ApiClient.updatePluginConfiguration = (id, c) => { const answer = reaches && update(id, c); return gate.then(() => answer || update(id, c)); }; return () => { s.w.ApiClient.updatePluginConfiguration = update; go(); }; };
        let go = slow();
        set('FixPauseKey', false);
        await s.save();
        set('FixPauseKey', true);
        await s.save();
        go();
        await wait(20);
        const between = [server.FixPauseKey, s.q('FixPauseKey').checked, /Turns on when you save/.test(s.said('pause-key'))].join();
        await s.save();
        check('page: a switch put back while its save is under way: one save at a time, and the next one writes it', between === 'false,true,true' && server.FixPauseKey === true && s.q('FixPauseKey').checked && !/when you save/.test(s.said('pause-key')), `${between} ${server.FixPauseKey}`);
        go = slow();
        const button = s.q('WebClientFixesForm').querySelector('[type="submit"]');
        button.focus();
        await s.save();
        check('page: Save keeps the focus while it saves: a remote or keyboard stays where it was', !button.disabled && button.getAttribute('aria-disabled') === 'true' && s.w.document.activeElement === button);
        go();
        await wait(20);
        // Left and shown again before a save ends: what the server had before it isn't shown as a change.
        go = slow(false);
        set('FixPauseKey', false);
        await s.save();
        s.show();
        await wait(20);
        go();
        await wait(20);
        check('page: left and shown again while a save is under way: the switch shows what was saved', server.FixPauseKey === false && !s.q('FixPauseKey').checked && !/when you save/.test(s.said('pause-key')), s.said('pause-key'));
        // Save pressed twice: one question.
        s.sessions = null;
        go = slow();
        use(false);
        await s.save();
        await s.save();
        go();
        await wait(20);
        check('all off: Save pressed twice: it asks once, and doesn\'t claim that something plays', s.questions.length === 5 && !/is playing something/.test(s.questions[4].text), s.questions.length);
        // Jellyfin's late Stop can leave the server without what plays: this page's own player tells.
        s.sessions = [{}];
        s.w.document.body.insertAdjacentHTML('beforeend', '<audio class="mediaPlayerAudio" src="blob:x"></audio>');
        use(true);
        await s.save();
        check('all off: a song plays here and the server doesn\'t know: it asks', s.reloads === 4 && s.questions.length === 6, `${s.reloads} ${s.questions.length}`);
        s.w.document.querySelector('.mediaPlayerAudio').remove();
        // A switch changed while Use the fixes is saved: a reload would drop it.
        go = slow();
        use(false);
        await s.save();
        set('FixPauseKey', true);
        go();
        await wait(20);
        check('all off: a switch changed meanwhile and not saved: it asks', s.reloads === 4 && s.questions.length === 7 && /drops changes/.test(s.questions[6].text), `${s.reloads} ${s.questions.length}`);
        await s.save();
        // The status fails while all are off: the notice doesn't need it.
        const getStatus = s.w.ApiClient.getJSON;
        s.w.ApiClient.getJSON = () => Promise.reject(new Error('500'));
        s.q('wcfRefresh').click();
        await wait(5);
        check('all off: the status failed, the notice says the same', /go by their own switches/.test(s.q('wcfAllOff').textContent), s.q('wcfAllOff').textContent);
        s.w.ApiClient.getJSON = getStatus;
        const before = s.reloads;
        use(true);
        const left = s.save();
        s.w.document.querySelector('#WebClientFixesPage').classList.add('hide');
        await left;
        check('all off: the page left before the save ended: saved, and nothing reloads', last().UseFixes === true && s.reloads === before, s.reloads);
        s.w.close();
    }
    {
        // Two status requests answered out of order (Refresh, then Turn back on): the older answer, arriving last, isn't shown.
        const s = await open('ok', 'ok');
        const answers = [];
        s.w.ApiClient.getJSON = () => new Promise(r => answers.push(r));
        s.q('wcfRefresh').click();
        s.q('wcfRefresh').click();
        answers[1]([{ ...STATUS[2], Mode: 'Active' }]);
        await wait(5);
        answers[0](STATUS);
        await wait(5);
        check('0.18 page: an older status answer arriving last doesn\'t put back what a newer one changed', !/Retired/.test(s.said('stale-player')) && !s.row('stale-player').querySelector('.wcfRestore'), s.row('stale-player').innerHTML);
        // Shown again from Jellyfin's cache with a switch left unsaved, and the settings fail to load this time: Save
        // doesn't write the last visit's switches.
        s.q('FixPauseKey').checked = false;
        s.change('FixPauseKey');
        s.w.ApiClient.getPluginConfiguration = () => Promise.reject(new Error('500'));
        s.show();
        await wait(20);
        await s.save();
        check('0.18 page: shown again, Save waits for this visit\'s settings, not the last one\'s', s.saved.length === 0 && s.alerts.length === 1 && !/when you save/.test(s.status()), s.alerts.join());
        s.w.close();
    }
    {
        // Shown three times, the settings answered out of order: only the last visit's fill the switches in.
        const s = await open('ok', 'ok');
        const answers = [], held = () => new Promise(r => answers.push(r));
        s.w.ApiClient.getPluginConfiguration = held;
        s.show(); s.show(); s.show();
        await wait(5);
        answers[0]({});
        await wait(5);
        await s.save();
        check('page: an earlier visit\'s settings, arriving first, don\'t let Save write', s.saved.length === 0 && s.alerts.length === 1, s.alerts.join());
        answers[2]({ FixPauseKey: false });
        await wait(5);
        answers[1]({});
        await wait(5);
        check('page: ...arriving last, they don\'t put back what this visit\'s show', !s.q('FixPauseKey').checked);
        // Saved on a slow connection, the page left and shown again: the settings asked for meanwhile, arriving after the
        // save, are older than what it wrote.
        let written;
        s.w.ApiClient.updatePluginConfiguration = (id, c) => { s.saved.push(c); return new Promise(r => { written = r; }); };
        s.q('FixAudioFade').checked = false;
        s.change('FixAudioFade');
        await s.save();
        answers[3]({ FixPauseKey: false });
        await wait(5);
        s.show();
        await s.save();
        check('page: shown again while a save is under way, Save waits', s.saved.length === 1 && s.alerts.length === 1, s.alerts.join());
        written({});
        await wait(5);
        answers[4]({ FixPauseKey: false });
        await wait(5);
        check('page: ...and settings asked for before the save was through don\'t put back what it changed', answers.length === 5 && s.saved[0].FixAudioFade === false && !s.q('FixAudioFade').checked && !/when you save/.test(s.status()), s.said('audio-fade'));
        s.w.close();
    }
    {
        // 0.10 loaded the settings and the status together: a failed status left every switch unticked, and Save then
        // turned every fix off.
        const s = await open('fail', 'ok');
        check('0.11 page: the status failing doesn\'t keep the settings from showing', s.q('FixStalePlayer').checked && s.q('FixPauseKey').checked && !s.q('FixNowPlayingStop').checked);
        check('0.11 page: ...and says it failed', /Couldn't load what the fixes are doing/.test(s.summary()) && s.q('wcfSummary').classList.contains('wcfError') && blank(s.row('pause-key')), s.summary());
        await s.save();
        check('0.11 page: ...and Save keeps the settings', s.saved.length === 1 && s.saved[0].FixStalePlayer === true && s.saved[0].FixPauseKey === true);
        s.w.close();
    }
    {
        // Search and Show list fewer fixes; Save still writes every switch.
        const s = await open('ok', 'ok');
        const all = s.w.document.querySelectorAll('.wcfFix').length;
        check('search: every fix is listed at first', s.listed().length === all && s.q('wcfNone').textContent === '');
        check('search: finds a fix by its name, whatever the case and order of the words', s.find('PAUSE remote\'s', '') === 'pause-key', s.listed().join());
        check('search: finds one by what is under its arrow (an issue\'s number)', s.find('#8900', '') === 'stale-player', s.listed().join());
        check('search: finds one by what it did (a device)', s.find('living room', '') === 'pause-key', s.listed().join());
        check('search: finds a word whose apostrophe the iPhone\'s keyboard curled', s.find('can\u2019t be selected', '') === 'description-select' && s.find('remote\u2018s', '') === 'pause-key', s.listed().join());
        s.find('living room', '');
        const group = s.row('pause-key').closest('.wcfGroup');
        check('search: a group says how many of its fixes are listed, one with none is hidden', group.querySelector('.wcfCount').textContent === '1 of ' + group.querySelectorAll('.wcfFix').length + ' fixes' && s.w.document.querySelectorAll('.wcfGroup:not(.hide)').length === 1, group.querySelector('.wcfCount').textContent);
        check('search: nothing found says so', s.find('nosuchfix', '') === '' && s.q('wcfNone').textContent === 'No fix matches.');
        check('show: the fixes that stepped in on this version', s.find('', 'stepped') === 'pause-key', s.listed().join());
        check('show: the fixes being checked, watched or retired', s.find('', 'checked').split(',').sort().join() === 'native-subtitles,pause-key,stale-player', s.listed().join());
        check('show: together with the search', s.find('subtitles', 'checked') === 'native-subtitles', s.listed().join());
        s.w.ApiClient.getJSON = () => Promise.resolve([{ ...STATUS[2], Enabled: false }]);
        s.find('', 'off');
        s.q('wcfRefresh').click();
        await wait(5);
        check('show: a new status changes what is listed', s.listed().join() === 'stale-player', s.listed().join());
        const answer = s.w.ApiClient.getJSON;
        s.w.ApiClient.getJSON = () => Promise.reject(new Error('down'));
        s.q('wcfRefresh').click();
        await wait(5);
        check('show: with no status to go by, every fix is listed', s.listed().length === all && s.q('wcfNone').textContent === '', s.listed().length);
        s.w.ApiClient.getJSON = answer;
        s.q('wcfRefresh').click();
        await wait(5);
        s.q('FixStalePlayer').checked = false;
        s.change('FixStalePlayer');
        check('show: a switch changed keeps its row where it is', s.listed().join() === 'stale-player' && /Turns off when you save/.test(s.said('stale-player')));
        const enter = new s.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        s.q('wcfSearch').dispatchEvent(enter);
        check('search: Enter doesn\'t save', enter.defaultPrevented);
        await s.save();
        check('search: Save writes every switch, the ones not listed too', s.saved.length === 1 && s.saved[0].FixStalePlayer === false && s.saved[0].FixPauseKey === true && Object.keys(s.saved[0]).length >= all + 2, JSON.stringify(s.saved[0]));
        s.w.close();
    }
    {
        const s = await open('ok', 'fail');
        await s.save();
        check('0.11 page: settings that didn\'t load aren\'t saved over (they\'d all read as off)', s.saved.length === 0 && s.alerts.length === 1, s.alerts.join());
        s.w.close();
    }
});
