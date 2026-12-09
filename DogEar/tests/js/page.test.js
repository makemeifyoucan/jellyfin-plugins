'use strict';
// DogEar: settings page tests in jsdom (Configuration/configPage.html with Jellyfin's ApiClient and Dashboard stubbed).
// npm ci (once, at the repository root), then: node tests/js/page.test.js
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.DogEar/Configuration/configPage.html'), 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0, lastCheck = 'none yet';
function check(name, ok, detail) {
    lastCheck = name;
    if (ok) { pass++; } else { fail++; console.log('FAIL ' + name + (detail !== undefined ? ' ' + detail : '')); }
}
// A promise rejected with nothing to catch it (a throw in a callback of the scripts', the fakes' or a test's) is a failed
// check, and the run goes on: Node would end the run there, with no FAIL line and the checks after it never run.
process.on('unhandledRejection', e => check(`a promise rejected with nothing to catch it, after "${lastCheck}"`, false, (e && e.stack) || e));
// A run that stops before its end (a test awaiting a promise nothing settles, with no timer left) would end with exit
// code 0 and no summary line, which build.sh (it reads the last line) passes.
process.on('beforeExit', () => {
    check(`the run reaches its end (it stopped after "${lastCheck}")`, false);
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(1);
});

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
// opts: load ('ok'|'fail'|'slow': 100 ms), save ('ok'|'fail'), health (array or 'fail'). s.failLoads makes later loads fail.
async function open(opts = {}) {
    const dom = new JSDOM(HTML, { runScripts: 'outside-only' });
    const w = dom.window;
    const s = { w, alerts: [], saved: [], loading: 0, pluginLists: 0 };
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
            if (/Health/.test(url)) {
                return opts.health === 'fail' ? Promise.reject(new Error('500')) : Promise.resolve(opts.health || []);
            }
            return Promise.reject(new Error('unexpected ' + url));
        },
        getPluginConfiguration: () => Promise.resolve(JSON.parse(JSON.stringify(CONFIG))),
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
    s.health = async () => {
        s.q('abHealthRun').click();
        await wait(20);
        return s.q('abHealth');
    };
    await s.show();
    return s;
}

(async () => {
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
            again.previousElementSibling.contains(s.q('ShowNewInSeriesShelf')) && again.previousElementSibling.previousElementSibling.contains(s.q('ShowNextInSeries')));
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

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
