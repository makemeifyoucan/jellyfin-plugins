'use strict';
// DogEar: settings page tests in jsdom (Configuration/configPage.html with Jellyfin's ApiClient and Dashboard stubbed).
// npm ci (once, at the repository root), then: node tests/js/page.test.js
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { checks } = require('../../../tools/checks');

const HTML = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.DogEar/Configuration/configPage.html'), 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));
const { check, run } = checks();

const BOOLS = ['AutoResumeSingleFile', 'AutoResumeMultiFile', 'InjectWebClient', 'ShowHomeShelf', 'ShowRecentlyAddedShelf', 'ShowNextInSeries',
    'ShowNewInSeriesShelf', 'ShowListenAgainShelf', 'HideNativeContinueListening', 'HideNativeRecentlyAdded', 'OpenLibrariesInBrowser', 'ShowDetailButtons', 'AlwaysShowNativeStopButton',
    'FetchMetadataAfterScan', 'OverwriteExistingMetadata', 'UseOnlineTitles', 'ReadSidecarChapters', 'UseAudibleChapters', 'SmartRewind',
    'SkipCredits', 'AutoPlayNextInSeries', 'EnableVoiceBoost', 'NowPlayingBarChapters'];
const CONFIG = {
    AutoResumeSingleFile: true, AutoResumeMultiFile: false, InjectWebClient: true, ShowHomeShelf: true, ShowRecentlyAddedShelf: false,
    ShowNextInSeries: true, ShowNewInSeriesShelf: true, ShowListenAgainShelf: false, HideNativeContinueListening: true, HideNativeRecentlyAdded: false, OpenLibrariesInBrowser: true,
    ShowDetailButtons: true, AlwaysShowNativeStopButton: false, FetchMetadataAfterScan: true, OverwriteExistingMetadata: false,
    UseOnlineTitles: false, ReadSidecarChapters: true, UseAudibleChapters: false, SmartRewind: true, SkipCredits: false,
    AutoPlayNextInSeries: true, EnableVoiceBoost: true, NowPlayingBarChapters: false,
    SkipBackSeconds: 15, SkipForwardSeconds: 45, ResumeRewindSeconds: 5, PreviousChapterThresholdSeconds: 3, HomeShelfLimit: 8, AutoPlayCountdownSeconds: 10,
    MatchThreshold: 0.8, MetadataSources: ['Audible', 'iTunes'], AudibleRegion: 'uk', CardSize: 'large', TextSize: 'jellyfin', CreditsPattern: '',
    LibraryIds: ['AAAA-1111'], Other: 'kept'
};
const FOLDERS = [
    { Name: 'Audiobooks', CollectionType: 'books', ItemId: 'aaaa1111', LibraryOptions: { EnableRealtimeMonitor: true } },
    { Name: 'Kids <books>', CollectionType: 'books', ItemId: 'bbbb2222', LibraryOptions: { EnableRealtimeMonitor: false } },
    { Name: 'Movies', CollectionType: 'movies', ItemId: 'cccc3333' }
];
const READ = { Settings: 'read', SettingsPath: '/config/plugins/configurations/Jellyfin.Plugin.DogEar.xml', UnreadFiles: [] };
// opts: load ('ok'|'fail'|'slow': 100 ms), save ('ok'|'fail'), health (array or 'fail'), status (what DogEar can't read,
// as Audiobooks/DataStatus answers; 'fail' fails the request). s.failLoads makes later loads fail; s.status changes the
// status from then on; s.onStatus(s) runs as the status is answered. The page's 30-second status timer is held in s.timers and run by s.tick(); s.hidden hides the page.
async function open(opts = {}) {
    const dom = new JSDOM(HTML, { runScripts: 'outside-only' });
    const w = dom.window;
    const s = { w, alerts: [], saved: [], loading: 0, pluginLists: 0, onStatus: opts.onStatus, status: opts.status || READ, statusReads: 0, configReads: 0, timers: [], hidden: false };
    const realSetTimeout = w.setTimeout.bind(w), realClearTimeout = w.clearTimeout.bind(w);
    w.setTimeout = (fn, ms) => {
        if (ms < 30000) {
            return realSetTimeout(fn, ms);
        }
        const t = { fn };
        s.timers.push(t);
        return t;
    };
    w.clearTimeout = t => {
        if (!t || !t.fn) {
            realClearTimeout(t);
        } else if (s.timers.indexOf(t) >= 0) {
            s.timers.splice(s.timers.indexOf(t), 1);
        }
    };
    Object.defineProperty(w.document, 'hidden', { get: () => s.hidden, configurable: true });
    w.Dashboard = {
        showLoadingMsg() { s.loading++; }, hideLoadingMsg() { s.loading--; }, alert(m) { s.alerts.push(m); },
        processPluginConfigurationUpdateResult() { s.loading--; }
    };
    w.ApiClient = {
        getUrl: p => p,
        getInstalledPlugins: () => { s.pluginLists++; return Promise.resolve([]); },
        getJSON: url => {
            if (/VirtualFolders/.test(url)) {
                return opts.load === 'fail' || s.failLoads ? Promise.reject(new Error('500'))
                    : opts.load === 'slow' ? wait(100).then(() => FOLDERS) : Promise.resolve(FOLDERS);
            }
            if (/Audiobooks\/DataStatus/.test(url)) {
                s.statusReads++;
                if (s.onStatus) {
                    s.onStatus(s);
                }
                return s.status === 'fail' ? Promise.reject(new Error('500')) : Promise.resolve(JSON.parse(JSON.stringify(s.status)));
            }
            if (/Health/.test(url)) {
                return opts.health === 'fail' ? Promise.reject(new Error('500')) : Promise.resolve(opts.health || []);
            }
            return Promise.reject(new Error('unexpected ' + url));
        },
        getPluginConfiguration: () => { s.configReads++; return Promise.resolve(JSON.parse(JSON.stringify(s.config || CONFIG))); },
        updatePluginConfiguration: (id, c) => { s.saved.push(c); return opts.save === 'fail' ? Promise.reject(new Error('400')) : Promise.resolve({}); }
    };
    w.eval(w.document.querySelector('script').textContent);
    s.q = id => w.document.getElementById(id);
    s.save = async () => {
        s.q('AudiobooksConfigForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(20);
    };
    s.show = async () => {
        w.document.querySelector('#AudiobooksConfigPage').dispatchEvent(new w.Event('pageshow'));
        await wait(20);
    };
    s.hide = () => w.document.querySelector('#AudiobooksConfigPage').dispatchEvent(new w.Event('pagehide'));
    s.tick = async () => {
        s.timers.splice(0).forEach(t => t.fn());
        await wait(20);
    };
    s.notice = () => s.w.document.querySelector('#AudiobooksConfigPage .infoBanner');
    s.noticeHtml = () => (s.notice() ? s.notice().innerHTML : '');
    s.line = () => (s.notice() ? s.notice().textContent : '');
    s.saveOff = () => w.document.querySelector('.abSave button').disabled;
    s.health = async () => {
        s.q('abHealthRun').click();
        await wait(20);
        return s.q('abHealth');
    };
    await s.show();
    return s;
}

run(async () => {
    {
        const s = await open();
        check('page: every switch shows the stored setting', BOOLS.every(k => s.q(k).checked === CONFIG[k]), BOOLS.filter(k => s.q(k).checked !== CONFIG[k]).join());
        check('page: numbers, lists and choices show the stored settings', s.q('SkipBackSeconds').value === '15' && s.q('HomeShelfLimit').value === '8' &&
            s.q('MatchThreshold').value === '0.8' && s.q('MetadataSources').value === 'Audible, iTunes' && s.q('AudibleRegion').value === 'uk' &&
            s.q('CardSize').value === 'large' && s.q('TextSize').value === 'jellyfin');
        const libs = s.q('abLibraries');
        check('page: only Books libraries are listed, the chosen one ticked', libs.querySelectorAll('.abLib').length === 2 &&
            libs.querySelector('[data-id="aaaa1111"]').checked && !libs.querySelector('[data-id="bbbb2222"]').checked);
        check('page: each library says whether real-time monitoring is on', /real-time monitoring on/.test(libs.textContent) && /real-time monitoring off/.test(libs.textContent));
        check('page: library names are escaped', libs.innerHTML.includes('Kids &lt;books&gt;'));
        check('0.5.3 page: monitoring off has the dot beside the words, on has none', libs.querySelector('[data-id="bbbb2222"]').closest('label').querySelector('.abDot') &&
            !libs.querySelector('[data-id="aaaa1111"]').closest('label').querySelector('.abDot'));
        check('0.5.3 page: every switch is on the page once, under a heading', BOOLS.every(k => { const g = s.q(k) && s.q(k).closest('.abGroup'); return s.w.document.querySelectorAll('#' + k).length === 1 && g && g.querySelector('h3'); }),
            BOOLS.filter(k => !(s.q(k) && s.q(k).closest('.abGroup'))).join());
        check('0.5.3 page: colours only from Jellyfin\'s theme (no inline colours, hex only as a theme variable\'s fallback)', !/style="[^"]*color/.test(HTML) &&
            (HTML.match(/#[0-9a-fA-F]{6}\b|rgba?\(/g) || []).length === (HTML.match(/var\(--jf-palette-[\w-]+, (#[0-9a-fA-F]{6}|rgba?\()/g) || []).length);
        check('page: DogEar runs without Web Client Fixes: no notice for it, and the installed plugins aren\'t asked for',
            !/Web Client Fixes/.test(HTML) && !s.w.document.querySelector('.infoBanner') && s.pluginLists === 0);
        check('page: loaded, spinner gone', s.loading === 0, s.loading);
        const again = s.q('ShowListenAgainShelf').closest('.checkboxContainer-withDescription');
        check('page: the Listen Again switch, with its sentence, under the home rows', again && /Listen Again/.test(again.textContent) &&
            again.querySelector('.fieldDescription.checkboxFieldDescription') && again.closest('.abGroup').querySelector('h3').textContent === 'Web and Android app' &&
            again.closest('.abItem').previousElementSibling.contains(s.q('ShowNewInSeriesShelf')) && again.closest('.abItem').previousElementSibling.previousElementSibling.contains(s.q('ShowNextInSeries')));
        check('page: every switch and field is in a panel', [...s.q('AudiobooksConfigForm').querySelectorAll('input, select')].every(x => x.closest('.paperList.abPanel')));
        const UNDER = { SmartRewind: 'ResumeRewindSeconds', SkipCredits: 'CreditsPattern', AutoPlayNextInSeries: 'AutoPlayCountdownSeconds' };
        check('page: a field that belongs to a switch is right under it', Object.keys(UNDER).every(k => {
            const next = s.q(k).closest('.checkboxContainer').nextElementSibling;
            return next && next.contains(s.q(UNDER[k]));
        }));
        s.q('SkipCredits').checked = true;
        s.q('ShowListenAgainShelf').checked = true;
        s.q('ShowNewInSeriesShelf').checked = false;
        s.q('SkipBackSeconds').value = '20';
        s.q('ResumeRewindSeconds').value = ''; // emptied while editing
        s.q('PreviousChapterThresholdSeconds').value = '0';
        s.q('MetadataSources').value = ' OpenLibrary , Audible ,';
        libs.querySelector('[data-id="bbbb2222"]').checked = true;
        await s.save();
        const c = s.saved[0];
        check('save: writes the page over the stored settings', s.saved.length === 1 && c.SkipCredits === true && c.ShowListenAgainShelf === true && c.ShowNewInSeriesShelf === false && c.SkipBackSeconds === 20 &&
            c.MetadataSources.join() === 'OpenLibrary,Audible' && c.LibraryIds.join() === 'aaaa1111,bbbb2222' && c.Other === 'kept' && c.AudibleRegion === 'uk');
        check('save: an emptied number keeps its stored value; 0 is saved as 0', c.ResumeRewindSeconds === CONFIG.ResumeRewindSeconds && c.PreviousChapterThresholdSeconds === 0,
            c.ResumeRewindSeconds + ' ' + c.PreviousChapterThresholdSeconds);
        check('save: spinner gone', s.loading === 0, s.loading);
        s.w.close();
    }
    {
        const s = await open({ load: 'fail' });
        check('page: settings that fail to load: says so, spinner gone', s.alerts.length === 1 && s.loading === 0, s.alerts.join());
        // Every switch reads as off and no library as chosen: a Save would turn them all off.
        await s.save();
        check('save: refused while the settings haven\'t loaded, and says so: nothing saved, no spinner', s.saved.length === 0 && s.alerts.length === 2 &&
            /nothing was saved/.test(s.alerts[1]) && s.loading === 0, s.alerts.join(' | '));
        s.w.close();
    }
    {
        const s = await open({ load: 'slow' });
        await s.save();
        check('save: refused while the settings are still loading', s.saved.length === 0 && /nothing was saved/.test(s.alerts.join()), s.alerts.join(' | '));
        await wait(150);
        await s.save();
        check('save: once they have loaded, saved as shown', s.saved.length === 1 && s.saved[0].ShowHomeShelf === CONFIG.ShowHomeShelf &&
            s.saved[0].LibraryIds.join() === 'aaaa1111' && s.loading === 0, JSON.stringify(s.saved[0]));
        s.w.close();
    }
    {
        // Jellyfin shows a page again from its cache, with the last visit's settings on it.
        const s = await open();
        s.failLoads = true;
        await s.show();
        await s.save();
        check('save: refused when the page is shown again and this visit\'s settings fail to load', s.saved.length === 0 && /nothing was saved/.test(s.alerts.join()), s.alerts.join(' | '));
        s.w.close();
    }
    {
        // Shown, left and shown again on a slow server: the first showing's load answers after the second's has failed.
        const s = await open({ load: 'slow' });
        s.failLoads = true;
        await s.show();
        await wait(150);
        await s.save();
        check('save: refused when an earlier showing\'s load answers after this one\'s failed, and the form isn\'t filled from it',
            s.saved.length === 0 && /nothing was saved/.test(s.alerts.join()) && s.q('abLibraries').querySelectorAll('.abLib').length === 0, s.alerts.join(' | '));
        s.w.close();
    }
    {
        const s = await open({ save: 'fail' });
        await s.save();
        check('save fails: says so, spinner gone', s.alerts.length === 1 && s.loading === 0, s.alerts.join());
        s.w.close();
    }
    {
        // R4: the settings file can't be read for now. The page shows the defaults DogEar runs on, says so and keeps Save
        // off, reads the status again every 30 seconds (not while hidden), and loads the settings once they read.
        const s = await open({ status: Object.assign({}, READ, { Settings: 'unavailable' }) });
        check('R4 page: a Save that is off looks off (Jellyfin\'s raised button has no look of its own for it)', /\.abSave button:disabled \{ opacity: \.5/.test(HTML));
        check('R4 page: settings that can\'t be read for now: a notice names the file, Save is off',
            s.notice() && /can't read its settings file just now/.test(s.line()) && s.line().includes(READ.SettingsPath) && s.saveOff(), s.line());
        await s.save();
        check('R4 save: refused while the settings can\'t be read, and says so', s.saved.length === 0 && /nothing was saved/.test(s.alerts.join()) && s.loading === 0, s.alerts.join(' | '));
        s.hidden = true;
        const readsHidden = s.statusReads;
        await s.tick();
        check('R4 page: no status read while the page is hidden, and one waits', s.statusReads === readsHidden && s.timers.length === 1, `${s.statusReads - readsHidden} ${s.timers.length}`);
        s.hidden = false;
        await s.tick();
        check('R4 page: still unreadable: the notice stays, Save off, and another read waits', s.saveOff() && /can't read its settings/.test(s.line()) && s.timers.length === 1);
        s.config = Object.assign({}, CONFIG, { SkipBackSeconds: 25 });
        s.status = READ;
        const configsBefore = s.configReads;
        await s.tick();
        check('R4 page: once they read, the page loads them, the notice goes and Save is on, with no more reads',
            s.configReads === configsBefore + 1 && s.q('SkipBackSeconds').value === '25' && !s.notice() && !s.saveOff() && s.timers.length === 0,
            `${s.configReads - configsBefore} ${s.q('SkipBackSeconds').value} ${s.line()} ${s.saveOff()} ${s.timers.length}`);
        await s.save();
        check('R4 save: then saves as shown', s.saved.length === 1 && s.saved[0].SkipBackSeconds === 25, JSON.stringify(s.saved));
        s.w.close();
    }
    {
        // R4: broken settings at load, then read (another admin saved them, or Jellyfin restarted and read them): the form
        // holds the defaults, so Save doesn't write them over the settings: it loads them and says so.
        const s = await open({ status: Object.assign({}, READ, { Settings: 'broken' }) });
        check('R4 page: broken settings: the notice says Save replaces the broken file, and Save is on',
            /settings file is broken/.test(s.line()) && /Save replaces the broken file/.test(s.line()) && !s.saveOff(), s.line());
        s.status = READ;
        s.config = Object.assign({}, CONFIG, { SkipBackSeconds: 25 });
        s.q('SkipForwardSeconds').value = '60';
        await s.save();
        check('R4 save: settings unread at load and read now aren\'t saved over: loaded, and said so',
            s.saved.length === 0 && /changed since this page loaded \(they were read again, or saved elsewhere\), so nothing was saved/.test(s.alerts.join()) && s.q('SkipBackSeconds').value === '25' &&
            !s.notice() && s.loading === 0, `${s.saved.length} ${s.alerts.join(' | ')} ${s.q('SkipBackSeconds').value} ${s.loading}`);
        await s.save();
        check('R4 save: then saves as shown', s.saved.length === 1 && s.saved[0].SkipBackSeconds === 25, JSON.stringify(s.saved));
        s.w.close();
    }
    {
        // R4: broken at load and at Save: Save replaces the file, the notice goes, and the next Save isn't held up.
        const s = await open({ status: Object.assign({}, READ, { Settings: 'broken' }) });
        await s.save();
        const first = s.saved.length;
        s.status = READ;
        await wait(20);
        await s.save();
        check('R4 save: broken settings are saved over, the notice then goes, and a later Save goes through',
            first === 1 && s.saved.length === 2 && !s.notice() && s.alerts.length === 0 && s.loading === 0,
            `${first} ${s.saved.length} ${s.line()} ${s.alerts.join(' | ')}`);
        s.w.close();
    }
    {
        // R4: data files that can't be read: named (escaped), Save on; read again every 30 seconds until they read.
        const s = await open({ status: Object.assign({}, READ, { UnreadFiles: ['/data/progress.json', '/data/<odd>.json'] }) });
        check('R4 page: unread data files are named, escaped, and Save stays on',
            /can't read these saved-data files just now/.test(s.line()) && s.line().includes('/data/progress.json') && s.noticeHtml().includes('&lt;odd&gt;') &&
            !s.saveOff() && s.timers.length === 1, s.line());
        s.hide();
        const readsBefore = s.statusReads;
        await s.tick();
        check('R4 page: left: no more status reads', s.statusReads === readsBefore && s.timers.length === 0, `${s.statusReads - readsBefore} ${s.timers.length}`);
        await s.show();
        s.status = READ;
        await s.tick();
        check('R4 page: shown again and the files read: the notice goes, no more reads', !s.notice() && s.timers.length === 0, s.line());
        s.w.close();
    }
    {
        // R4: a status that can't be asked for doesn't stand in the way: no notice, and Save saves.
        const s = await open({ status: 'fail' });
        await s.save();
        check('R4 page: a status request that fails: no notice, and Save saves', !s.notice() && !s.saveOff() && s.saved.length === 1 && s.loading === 0);
        s.w.close();
    }
    {
        // Review rounds 1 and 2: the status can't be asked at load (the form may hold the defaults). At Save, settings
        // that changed since are loaded and not saved over; settings as they were are saved at once.
        const s = await open({ status: 'fail' });
        s.status = READ;
        s.config = Object.assign({}, CONFIG, { SkipBackSeconds: 25 });
        await s.save();
        const first = s.saved.length;
        await s.save();
        check('R4 save: status unknown at load, settings changed by Save: loaded, not saved over, and said so; then saved',
            first === 0 && /changed since this page loaded/.test(s.alerts.join()) && s.q('SkipBackSeconds').value === '25' && s.saved.length === 1 && s.loading === 0,
            `${first} ${s.alerts.join(' | ')} ${s.q('SkipBackSeconds').value} ${s.saved.length}`);
        s.w.close();
        const t = await open({ status: 'fail' });
        t.status = READ;
        t.q('SkipForwardSeconds').value = '50';
        await t.save();
        check('R4 save: status unknown at load, settings as they were: saved at once, what was typed kept',
            t.saved.length === 1 && t.saved[0].SkipForwardSeconds === 50 && t.alerts.length === 0, `${t.saved.length} ${t.alerts.join(' | ')}`);
        t.w.close();
    }
    {
        // The settings read again as the page opens: the status answers "read" once they have, and the page shows them,
        // not the defaults it would have fetched alongside the status (review round 3).
        const s = await open({ onStatus: t => { t.config = Object.assign({}, CONFIG, { HomeShelfLimit: 20 }); } });
        check('R4 load: settings that read as the page opens are shown, not the defaults fetched before the read',
            s.q('HomeShelfLimit').value === '20', s.q('HomeShelfLimit').value);
        s.w.close();
    }
    {
        // Another admin saved meanwhile: not written over; a change the page doesn't write (Recently Added's record)
        // doesn't stop a Save.
        const s = await open();
        s.config = Object.assign({}, CONFIG, { HomeShelfLimit: 20 });
        await s.save();
        const first = s.saved.length;
        s.config = Object.assign({}, CONFIG, { HomeShelfLimit: 20, ExcludedForUsers: [{ UserId: 'u1', LibraryIds: ['aaaa1111'] }] });
        await s.save();
        check('R4 save: settings another admin saved since load are loaded, not saved over; a change the page doesn\'t write doesn\'t stop a Save',
            first === 0 && /changed since this page loaded/.test(s.alerts.join()) && s.q('HomeShelfLimit').value === '20' && s.saved.length === 1 && s.loading === 0,
            `${first} ${s.alerts.join(' | ')} ${s.q('HomeShelfLimit').value} ${s.saved.length}`);
        s.w.close();
    }
    {
        let s = await open();
        let box = await s.health();
        check('health: nothing found says so', /Everything looks fine/.test(box.textContent), box.textContent);
        s.w.close();
        s = await open({ health: [
            { Kind: 'layout', BookId: 'b1', Title: 'Loose <file>', Author: 'A. Writer', Detail: 'Not in a book folder', Path: '/books/loose.mp3' },
            { Kind: 'layout', BookId: 'b2', Title: 'Another', Detail: 'Too deep' },
            { Kind: 'nocover', BookId: 'b3', Title: 'Bare', Detail: 'No cover image' }
        ] });
        box = await s.health();
        check('health: a count, then each kind with its number', /3 items/.test(box.textContent) && /Folder layout \(2\)/.test(box.textContent) && /No cover \(1\)/.test(box.textContent), box.textContent);
        check('health: each book links to its page, names escaped', box.querySelector('a[href="#/home?abpBook=b1"]') && box.innerHTML.includes('Loose &lt;file&gt;') && /\/books\/loose\.mp3/.test(box.textContent));
        s.w.close();
        s = await open({ health: 'fail' });
        box = await s.health();
        check('health: a failed check says so', /Could not check the library/.test(box.textContent), box.textContent);
        s.w.close();
    }
    {
        // A picked library Jellyfin no longer has (dogear-bug-library-renamed-settings): with no row for it, saving any
        // setting stored no pick, which means every Books library.
        const s = await open();
        s.config = Object.assign({}, CONFIG, {
            LibraryIds: ['dddd-4444', 'AAAA-1111', 'eeee5555', 'dddd4444', 'cccc3333'],
            KnownLibraries: [{ Id: 'DDDD-4444', Name: 'Old <name>', Folders: ['/books'], Gone: true }, { Id: 'aaaa1111', Name: 'Audiobooks', Folders: ['/a'] }]
        });
        await s.show();
        const libs = s.q('abLibraries');
        const gone = libs.querySelector('[data-id="dddd4444"]'), unknown = libs.querySelector('[data-id="eeee5555"]');
        check('page: a picked library that is gone has a ticked row of its own, once, under its last name, escaped',
            libs.querySelectorAll('.abLib').length === 5 && libs.querySelectorAll('[data-id="dddd4444"]').length === 1 && gone.checked &&
            gone.closest('label').innerHTML.includes('Old &lt;name&gt;'), libs.innerHTML);
        check('page: the row says the library wasn\'t found, in the theme\'s error colour',
            /Library Not Found: did you rename\/delete it\?/.test(gone.closest('label').querySelector('.abLibState.abError').textContent) &&
            /\.abError \{ color: var\(--jf-palette-error-light, #f44336\); \}/.test(HTML) &&
            !/Not Found/.test(libs.querySelector('[data-id="aaaa1111"]').closest('label').textContent), gone.closest('label').textContent);
        check('page: a gone pick with no name on record still has its row', unknown && unknown.checked && /^A library\s/.test(unknown.closest('label').textContent.trim() + ' '),
            unknown && unknown.closest('label').textContent);
        const retyped = libs.querySelector('[data-id="cccc3333"]');
        check('page: a pick Jellyfin has under another kind of library (its name taken by a new one) has the "not found" row too',
            retyped && retyped.checked && /Library Not Found/.test(retyped.closest('label').textContent), libs.innerHTML);
        s.q('SkipBackSeconds').value = '20';
        await s.save();
        check('save: another setting saved keeps the gone picks', s.saved.length === 1 && s.saved[0].SkipBackSeconds === 20 &&
            s.saved[0].LibraryIds.join() === 'aaaa1111,dddd4444,eeee5555,cccc3333', s.saved[0] && s.saved[0].LibraryIds.join());
        s.config = s.saved[0]; // the server has what was saved
        gone.checked = false;
        await s.save();
        check('save: a gone library unticked is no longer picked', s.saved.length === 2 && s.saved[1].LibraryIds.join() === 'aaaa1111,eeee5555,cccc3333', s.saved[1] && s.saved[1].LibraryIds.join());
        s.w.close();
    }
});
