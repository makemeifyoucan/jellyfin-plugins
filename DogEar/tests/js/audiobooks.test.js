// Exercises audiobooks.js inside a simulated jellyfin-web page (jsdom), with a fake ApiClient and server. DogEar's player
// (player.js) is registered as jellyfin-web registers it, with fake-jellyfin.js's playbackManager and browser media
// element: a book plays on the page through Jellyfin's queue and DogEar's player, as in a browser, and audiobooks.js
// follows it through window.__dogearPlayer.
'use strict';
// First, before jsdom: every timer, Date.now and performance.now of the run, the windows' included, run on a virtual
// clock (virtual-clock.js says how; VCLOCK_OFF=1 runs on real time).
const virtualClock = require('../../../tools/virtual-clock');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { installFakeMedia, makePlaybackManager, makeDeps, eventsOf } = require('../../../tools/fake-jellyfin');
const { checks } = require('../../../tools/checks');
const { ownPlayers, leftEmpty, playsSong } = require('./own-players');

const TICKS = 10000000;
const MIN = 60 * TICKS;
// DOGEAR_WEB=<folder>: the scripts of another version, to see a new test fail on the code before its fix.
const WEB = path.join(process.env.DOGEAR_WEB || path.join(__dirname, '../../Jellyfin.Plugin.DogEar/Web'), '/');
const script = fs.readFileSync(WEB + 'audiobooks.js', 'utf8');
const playerScript = fs.readFileSync(WEB + 'player.js', 'utf8');

// A passing check is progress for the clock (tools/checks.js says why).
const { check, run } = checks({ onPass: () => virtualClock.progress() });
const wait = ms => new Promise(r => setTimeout(r, ms));
// Waits until cond() holds, at most ms of page time (checked every 50 ms): for what DogEar does on a timer of its own,
// which the clock's switches (VCLOCK_LATE, VCLOCK_JITTER, VCLOCK_CPU) can run late.
const waitFor = async (cond, ms = 3000) => {
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) {
        await wait(50);
    }
};
// The id of the item in DogEar's player.
const playingItem = t => t.hub.item() && t.hub.item().Id;
// A few turns of the event loop: the element's queued events, jellyfin-web's promise chains.
const turns = async (n = 10) => { for (let i = 0; i < n; i++) { await wait(0); } };
// A page the browser hides (a locked phone, a tab in the background) or shows again: document.hidden and visibilityState
// from now on, and the visibilitychange event a browser fires when they change.
const setHidden = (doc, hidden, quiet) => {
    const was = doc.hidden;
    Object.defineProperty(doc, 'hidden', { get: () => hidden, configurable: true });
    Object.defineProperty(doc, 'visibilityState', { get: () => (hidden ? 'hidden' : 'visible'), configurable: true });
    if (was !== hidden && !quiet) {
        doc.dispatchEvent(new doc.defaultView.Event('visibilitychange'));
    }
};
// The page's clock set back by ms (a phone correcting its time).
const setClockBack = (w, ms) => {
    const now = w.Date.now;
    w.Date.now = () => now() - ms;
};
// Counts the calls of obj[name] from now on (only those whose arguments match, when given): the count, as a function.
const countCalls = (obj, name, match = () => true) => {
    let n = 0;
    const f = obj[name];
    obj[name] = function (...args) {
        if (match(...args)) {
            n++;
        }
        return f.apply(this, args);
    };
    return () => n;
};
const favoritesLookups = doc => countCalls(doc, 'querySelectorAll', sel => /favoritesTab/.test(sel)); // watchFavorites'
// watchFavorites' lookup throwing from now on (another script's broken DOM), what thrown() gives: a function that puts
// it back.
const failFavorites = (doc, thrown = () => new Error('a wrapper failed')) => {
    const querySelectorAll = doc.querySelectorAll;
    doc.querySelectorAll = function (sel) {
        if (/favoritesTab/.test(sel)) {
            throw thrown();
        }
        return querySelectorAll.apply(this, arguments);
    };
    return () => { doc.querySelectorAll = querySelectorAll; };
};

// What Jellyfin's ApiClient gives for a request the server refuses (a restart, say).
const REFUSED = () => Promise.reject(Object.assign(new Error('503'), { status: 503 }));
// A response as Jellyfin's ApiClient and fetch fail with: its status, and its body read once.
const refusal = (status, body) => { let read = false; return { ok: false, status, text: () => (read ? Promise.reject(new TypeError('body used')) : (read = true, Promise.resolve(body))) }; };
// A page hidden from its start (the Android app opened in the background) whose first `refusals` asks for DogEar's
// settings are refused: setup's __before is .before, and .asks counts the asks.
const refusingConfig = (refusals = 1) => {
    const r = { asks: 0 };
    r.before = d => {
        setHidden(d, true);
        const api = d.defaultView.ApiClient, getJSON = api.getJSON;
        api.getJSON = url => (/Client\/Config/.test(url) && r.asks++ < refusals ? REFUSED() : getJSON(url));
    };
    return r;
};
// ApiClient's getCurrentUserId throwing once, the first time when() holds (another script's wrapper of it failing);
// next gives the user otherwise. .threw counts the throws.
const userIdThrowing = (api, when, next = api.getCurrentUserId) => {
    const r = { threw: 0 };
    api.getCurrentUserId = function () {
        if (!r.threw && when()) {
            r.threw++;
            throw new Error('a wrapper failed');
        }
        return next.apply(this, arguments);
    };
    return r;
};
// jellyfin-web's Events refusing listeners for one event (another script's wrapper failing, a later version): setup's
// __before.
const refusingListener = name => d => {
    const events = d.defaultView.Events, on = events.on;
    events.on = function (obj, event) {
        if (event === name) {
            throw new Error('a wrapper failed');
        }
        return on.apply(this, arguments);
    };
};
// The page's 1 s timers running (eachSecond's is its only one), followed from before the script starts: setup's
// __before is .before, and .live holds their ids.
const secondTimers = () => {
    const r = { live: new Set() };
    r.before = d => {
        const win = d.defaultView, setI = win.setInterval.bind(win), clearI = win.clearInterval.bind(win);
        win.setInterval = (fn, ms, ...args) => {
            const id = setI(fn, ms, ...args);
            if (ms === 1000) {
                r.live.add(id);
            }
            return id;
        };
        win.clearInterval = id => { r.live.delete(id); return clearI(id); };
    };
    return r;
};

// The page's timers from now on, each with when it is due by the page's clock (w.Date.now, which a test may shift):
// dueIn(from, to) gives one still waiting (neither run nor cleared) that is due between those times, and its run() runs
// it now; runDue() runs, soonest first, those due by now (and those they set that are due too), as when that much time
// has passed.
const captureTimers = w => {
    const setT = w.setTimeout.bind(w), clearT = w.clearTimeout.bind(w), waiting = new Map();
    w.setTimeout = (fn, ms, ...args) => {
        const id = setT((...a) => { waiting.delete(id); fn(...a); }, ms, ...args);
        waiting.set(id, { due: w.Date.now() + (ms || 0), run: () => { clearT(id); waiting.delete(id); fn(...args); } });
        return id;
    };
    w.clearTimeout = id => { waiting.delete(id); return clearT(id); };
    const runDue = () => {
        for (let i = 0; i < 100; i++) {
            const due = [...waiting.values()].filter(x => x.due <= w.Date.now()).sort((x, y) => x.due - y.due)[0];
            if (!due) {
                return;
            }
            due.run();
        }
    };
    return { dueIn: (from, to) => [...waiting.values()].find(x => x.due >= from && x.due <= to), runDue };
};

// ---- fake library: one big m4b with embedded chapters, one multi-file book
const single = {
    Book: { Id: 'book1', Title: 'Project Hail Mary', Author: 'Andy Weir', DurationTicks: 30 * MIN, FileCount: 1, ImageItemId: 'book1', Progress: { IsStarted: true, IsFinished: false, FileIndex: 0, PositionTicks: 12 * MIN, BookPositionTicks: 12 * MIN, Percent: 40, ChapterIndex: 1 } },
    Overview: 'A lone astronaut.', Genres: [], People: [{ Name: 'Ray Porter', Role: 'Narrator' }],
    Files: [{ Index: 0, ItemId: 'aaaa1111aaaa1111aaaa1111aaaa1111', Name: 'Project Hail Mary', RuntimeTicks: 30 * MIN, BookStartTicks: 0 }],
    Chapters: [
        { Index: 0, Title: 'Chapter 1', FileIndex: 0, ItemId: 'aaaa1111aaaa1111aaaa1111aaaa1111', StartTicks: 0, BookStartTicks: 0, DurationTicks: 10 * MIN },
        { Index: 1, Title: 'Chapter 2', FileIndex: 0, ItemId: 'aaaa1111aaaa1111aaaa1111aaaa1111', StartTicks: 10 * MIN, BookStartTicks: 10 * MIN, DurationTicks: 10 * MIN },
        { Index: 2, Title: 'Chapter 3', FileIndex: 0, ItemId: 'aaaa1111aaaa1111aaaa1111aaaa1111', StartTicks: 20 * MIN, BookStartTicks: 20 * MIN, DurationTicks: 10 * MIN }
    ],
    Bookmarks: [], HasEmbeddedChapters: true, ProviderIds: {}
};
const multiFiles = ['bbbb0001', 'bbbb0002', 'bbbb0003'].map((p, i) => ({ Index: i, ItemId: p + '000000000000000000000000', Name: 'Part ' + (i + 1), RuntimeTicks: 5 * MIN, BookStartTicks: i * 5 * MIN }));
const MULTI_IDS = multiFiles.map(f => f.ItemId);
const multi = {
    Book: { Id: 'book2', Title: 'The Final Empire', Author: 'Brandon Sanderson', Series: 'Mistborn', SeriesIndex: 1, DurationTicks: 15 * MIN, FileCount: 3, Progress: { IsStarted: false } },
    Overview: null, Genres: [], People: [], Files: multiFiles,
    Chapters: multiFiles.map((f, i) => ({ Index: i, Title: f.Name, FileIndex: i, ItemId: f.ItemId, StartTicks: 0, BookStartTicks: f.BookStartTicks, DurationTicks: 5 * MIN })),
    Bookmarks: [], HasEmbeddedChapters: false, ProviderIds: {}
};

// `multi`, its first file one Jellyfin hasn't measured: of no length, the others placed as if it had none.
const unmeasured = () => {
    const b = JSON.parse(JSON.stringify(multi));
    b.Files[0].RuntimeTicks = b.Chapters[0].DurationTicks = 0;
    [1, 2].forEach(i => { b.Files[i].BookStartTicks = b.Chapters[i].BookStartTicks = (i - 1) * 5 * MIN; });
    b.Book.DurationTicks = 10 * MIN;
    return b;
};

const CFG16 = { SkipCredits: true, AutoPlayNextInSeries: true, AutoPlayCountdownSeconds: 10, SmartRewind: true, EnableVoiceBoost: true };
const CRED = 'cccc5555cccc5555cccc5555cccc5555';
const credits = {
    Book: { Id: 'book5', Title: 'Saga Book One', Author: 'J. Doe', Series: 'Saga', SeriesIndex: 1, DurationTicks: 30 * MIN, FileCount: 1, Progress: { IsStarted: false } },
    Overview: null, Genres: [], People: [], HasEmbeddedChapters: true, ProviderIds: {}, Bookmarks: [],
    Files: [{ Index: 0, ItemId: CRED, Name: 'Saga Book One', RuntimeTicks: 30 * MIN, BookStartTicks: 0 }],
    Chapters: [
        { Index: 0, Title: 'Opening Credits', FileIndex: 0, ItemId: CRED, StartTicks: 0, BookStartTicks: 0, DurationTicks: 1 * MIN, IsCredits: true },
        { Index: 1, Title: 'Chapter 1', FileIndex: 0, ItemId: CRED, StartTicks: 1 * MIN, BookStartTicks: 1 * MIN, DurationTicks: 13 * MIN },
        { Index: 2, Title: 'Chapter 2', FileIndex: 0, ItemId: CRED, StartTicks: 14 * MIN, BookStartTicks: 14 * MIN, DurationTicks: 14 * MIN },
        { Index: 3, Title: 'End Credits', FileIndex: 0, ItemId: CRED, StartTicks: 28 * MIN, BookStartTicks: 28 * MIN, DurationTicks: 2 * MIN, IsCredits: true }
    ],
    NextBook: { Id: 'book6', Title: 'Saga Book Two', SeriesIndex: 2 }
};
const book6 = Object.assign({}, single, { Book: Object.assign({}, single.Book, { Id: 'book6', Title: 'Saga Book Two' }) });
// Jellyfin 12.4's home page in its default order: ten slots, .section0 … .section9 (homesections.js). Jellyfin's
// "Recently Added in …" rows sit inside their slot, which loses verticalSection; their titles link to the library tab.
const DEFAULT_SECTIONS = ['smalllibrarytiles', 'resume', 'resumeaudio', 'resumebook', 'livetv', 'nextup', 'latestmedia', 'none', 'none', 'none'];
function homeSlots(order, offset = 0) {
    const inner = {
        smalllibrarytiles: () => 'Native section',
        resume: () => '<div class="itemsContainer" data-monitor="videoplayback,markplayed"></div>',
        resumeaudio: () => '<div class="itemsContainer" data-monitor="audioplayback,markplayed"></div>',
        resumebook: () => '<div class="itemsContainer" data-monitor="markplayed"></div>',
        nextup: () => '<div class="itemsContainer" data-monitor="videoplayback,markplayed"></div>',
        latestmedia: () => '<div class="verticalSection"><div class="sectionTitleContainer"><a href="#/movies?topParentId=m1&collectionType=movies&tab=1">Recently Added in Movies</a></div></div>'
    };
    return order.map((type, i) => type === 'latestmedia'
        ? `<div class="section${i + offset} nativeLatest">${inner.latestmedia()}</div>`
        : `<div class="verticalSection section${i + offset}">${(inner[type] || (() => ''))()}</div>`).join('');
}
const HOME_SLOTS = homeSlots(DEFAULT_SECTIONS);
const CRED_ROUTES = { 'Audiobooks/Books/book5': credits, ['Audiobooks/Resolve/' + CRED]: credits.Book, 'Audiobooks/Books/book6': book6, __cfg: CFG16 };
// The credits book with its end credits in a file of their own: Part 1, Part 2, End Credits (5 min each).
const SPLIT_IDS = ['dddd0001', 'dddd0002', 'dddd0003'].map(p => p + '000000000000000000000000');
const SPLIT = Object.assign({}, credits, {
    Book: Object.assign({}, credits.Book, { DurationTicks: 15 * MIN, FileCount: 3 }),
    Files: SPLIT_IDS.map((id, i) => ({ Index: i, ItemId: id, Name: ['Part 1', 'Part 2', 'End Credits'][i], RuntimeTicks: 5 * MIN, BookStartTicks: i * 5 * MIN })),
    Chapters: SPLIT_IDS.map((id, i) => ({ Index: i, Title: ['Part 1', 'Part 2', 'End Credits'][i], FileIndex: i, ItemId: id, StartTicks: 0, BookStartTicks: i * 5 * MIN, DurationTicks: 5 * MIN, IsCredits: i === 2 }))
});
const SPLIT_ROUTES = Object.assign({ 'Audiobooks/Books/book5': SPLIT }, ...SPLIT_IDS.map(id => ({ ['Audiobooks/Resolve/' + id]: SPLIT.Book })));

// A browser's device profile, as appHost gives it: the books' m4b files play directly, a transcode is mp3 over http.
const PROFILE = {
    MaxStreamingBitrate: 120000000, MaxStaticBitrate: 100000000, MusicStreamingTranscodingBitrate: 384000,
    DirectPlayProfiles: [{ Container: 'm4b,m4a,mp4,mp3,flac', AudioCodec: 'aac,mp3,flac', Type: 'Audio' }],
    TranscodingProfiles: [{ Container: 'mp3', Type: 'Audio', AudioCodec: 'mp3', Context: 'Streaming', Protocol: 'http', MaxAudioChannels: '2' }],
    ContainerProfiles: [], CodecProfiles: [], SubtitleProfiles: []
};

async function setup(hash, overrides) {
    const dom = new JSDOM(`<!DOCTYPE html><html><head></head><body>
        <div class="page"><div class="homeSectionsContainer">${HOME_SLOTS}</div></div>
        <div class="page itemDetailPage"><div class="mainDetailButtons"><button class="btnPlay">Play</button></div></div>
        <div class="layout-mobile"><div class="nowPlayingBar"><div class="nowPlayingBarTop"><div class="nowPlayingBarPositionContainer sliderContainer"><input type="range" class="nowPlayingBarPositionSlider"></div><div class="nowPlayingBarInfoContainer"><div class="nowPlayingImage"></div><div class="nowPlayingBarText"><div><a>Track title</a></div></div></div><div class="nowPlayingBarRight"><button class="playPauseButton"></button></div></div></div></div>
        </body></html>`, { url: 'http://srv/web/index.html' + hash, runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
    // The layout reads the plugin makes, counted in w.__layoutReads (root CLAUDE.md, "Scripts every device loads": none
    // on a page that isn't its own). jsdom lays nothing out: an element's offsetParent is its parent.
    w.__layoutReads = 0;
    Object.defineProperty(w.HTMLElement.prototype, 'offsetParent', { get() { w.__layoutReads++; return this.parentNode; } });
    ['getBoundingClientRect', 'getClientRects'].forEach(name => {
        const read = w.Element.prototype[name];
        w.Element.prototype[name] = function () { w.__layoutReads++; return read.apply(this, arguments); };
    });
    const computedStyle = w.getComputedStyle;
    w.getComputedStyle = function () { w.__layoutReads++; return computedStyle.apply(this, arguments); };
    w.HTMLElement.prototype.scrollIntoView = function () {};
    w.HTMLElement.prototype.scrollBy = function () {};
    w.scrollTo = () => {};
    const calls = [];
    const routes = {
        'Audiobooks/Client/Config': { SkipBackSeconds: 30, SkipForwardSeconds: 30, ResumeRewindSeconds: 5, SmartRewindSteps: [[0, 0], [10, 2], [60, 5], [600, 10], [3600, 20], [86400, 30]], PreviousChapterThresholdSeconds: 5, ShowHomeShelf: true, ShowDetailButtons: true, AlwaysShowNativeStopButton: true, HomeShelfLimit: 12, IsAdmin: true,
            ShowRecentlyAddedShelf: true, HideNativeContinueListening: true, OpenLibrariesInBrowser: true, LibraryIds: ['abc00000000000000000000000000001'], CardScale: 1.25, TextScale: 1.1 },
        'Audiobooks/Home': { ContinueListening: [single.Book, Object.assign({}, multi.Book, { Id: 'book9', Title: 'The Well of Ascension', NextInSeries: true, Progress: { IsStarted: false, IsFinished: false, Percent: 0 } })], RecentlyAdded: [multi.Book], Sections: DEFAULT_SECTIONS },
        'Audiobooks/Locate/fedc0000000000000000000000000001': { LibraryId: 'abc00000000000000000000000000001', BookId: 'book1', Author: 'Andy Weir' },
        'Audiobooks/Locate/fedc0000000000000000000000000002': { LibraryId: 'abc00000000000000000000000000001', Author: 'Brandon Sanderson', Series: 'Mistborn' },
        'Audiobooks/Books/book1/Edit': { ItemId: 'book1', Title: 'Project Hail Mary', FolderTitle: 'Project Hail Mary', Author: 'Andy Weir', Series: null, SeriesIndex: null, Year: 2021, Overview: 'A lone astronaut.', Genres: ['Sci-Fi'], Narrators: ['Ray Porter'], Publisher: 'Audible', Asin: 'B08G9PRS1K' },
        'Audiobooks/Books': [single.Book, multi.Book],
        'Audiobooks/Books/book1': single,
        'Audiobooks/Books/book2': multi,
        'Audiobooks/Resolve/aaaa1111aaaa1111aaaa1111aaaa1111': single.Book,
        'Audiobooks/Resolve/detailitem': multi.Book
    };
    multiFiles.forEach(f => { routes['Audiobooks/Resolve/' + f.ItemId] = multi.Book; });
    const extra = Object.assign({}, overrides || {});
    if (extra.__cfg) {
        Object.assign(routes['Audiobooks/Client/Config'], extra.__cfg);
        delete extra.__cfg;
    }
    const withAudio = extra.__audio; // Web Audio in this browser (the voice boost's sound path)
    delete extra.__audio;
    const playHook = extra.__play;
    delete extra.__play;
    const htmlClass = extra.__htmlClass;
    delete extra.__htmlClass;
    if (htmlClass) {
        w.document.documentElement.className = htmlClass;
    }
    const storage = extra.__storage;
    delete extra.__storage;
    const apiExtra = extra.__api; // more of Jellyfin's ApiClient: (calls) => methods
    delete extra.__api;
    const beforeScript = extra.__before; // (document) => changes to the page before the plugin's script runs
    delete extra.__before;
    const noPlayerScript = extra.__noPlayerScript; // player.js's request failed: only audiobooks.js ran
    delete extra.__noPlayerScript;
    const noPlayer = extra.__noPlayer || noPlayerScript; // jellyfin-web never made DogEar's player (a config.json without its plugin list)
    delete extra.__noPlayer;
    const durationOf = extra.__durations; // (url, item id) => the element's duration in s for a stream; null: not known yet
    delete extra.__durations;
    const moreItems = extra.__items || {}; // more of Jellyfin's items, by id (an AudioBook item of no book DogEar knows)
    delete extra.__items;
    const moreDeps = extra.__deps; // more of what jellyfin-web hands its plugins
    delete extra.__deps;
    const morePm = extra.__pm; // more of the playbackManager's options (fake-jellyfin.js)
    delete extra.__pm;
    const withOwn = extra.__own; // Jellyfin's own players beside DogEar's (own-players.js): t.own
    delete extra.__own;
    const made = extra.__made; // (playbackManager, deps) => ...: as jellyfin-web has made them, before DogEar's player is
    delete extra.__made;
    Object.keys(storage || {}).forEach(k => w.localStorage.setItem(k, storage[k]));
    Object.assign(routes, extra);
    const parse = url => {
        const u = new URL(url);
        return { path: u.pathname.replace(/^\//, ''), query: Object.fromEntries(u.searchParams) };
    };
    w.ApiClient = {
        getUrl: (p, q) => 'http://srv/' + p + (q ? '?' + new URLSearchParams(Object.entries(q).filter(([, v]) => v != null)).toString() : ''),
        getCurrentUserId: () => 'user1',
        serverId: () => 'srv1',
        updateFavoriteStatus: (uid, id, fav) => { calls.push({ type: 'FAVORITE', path: id, fav }); return Promise.resolve({ IsFavorite: fav }); },
        accessToken: () => 'token',
        // jellyfin-apiclient 1.11.0: how each of its requests is signed.
        setRequestHeaders: h => { h.Authorization = 'MediaBrowser Client="Jellyfin Web", Device="Chrome", DeviceId="dev1", Version="12.4", Token="token"'; },
        getJSON: url => {
            const { path: p, query } = parse(url);
            calls.push({ type: 'GET', path: p, query });
            // Jellyfin's ApiClient rejects with the response, whose status says why.
            return p in routes ? Promise.resolve(JSON.parse(JSON.stringify(routes[p]))) : Promise.reject(Object.assign(new Error('404 ' + p), { status: 404 }));
        },
        ajax: req => {
            const { path: p, query } = parse(req.url);
            // Data that isn't a string goes out as text, property by property (a File's name, size and type, not its
            // bytes: jellyfin-apiclient 1.11.0, src/apiClient.js:103-110), which DogEar's server refuses wherever it is sent.
            const text = typeof req.data === 'string';
            calls.push({ type: req.type, path: p, query, body: text && req.data ? JSON.parse(req.data) : undefined });
            if (req.data && !text) {
                return Promise.reject({ status: 400 });
            }
            if (/\/Play$/.test(p)) {
                const id = p.split('/')[2];
                const plan = { BookId: id, ItemIds: ((routes['Audiobooks/Books/' + id] || {}).Files || []).map(f => f.ItemId), StartIndex: 0, StartPositionTicks: 0, Sent: query.deliver !== 'false' };
                return Promise.resolve(playHook ? playHook(plan, query) : plan);
            }
            if (/\/Bookmarks$/.test(p)) {
                return Promise.resolve({ Id: 'bm1' });
            }
            return Promise.resolve({});
        }
    };
    if (apiExtra) {
        Object.assign(w.ApiClient, apiExtra(calls));
    }

    // Jellyfin's items: each book's files (the books in the routes) are AudioBook items, anything else a song.
    const fileOf = id => {
        for (const k of Object.keys(routes)) {
            const d = routes[k];
            const file = /^Audiobooks\/Books\/[^/]+$/.test(k) && d && d.Files && d.Files.find(f => f.ItemId === id);
            if (file) {
                return { book: d, file };
            }
        }
        return null;
    };
    const itemFor = id => {
        const f = fileOf(id), base = { Id: id, MediaType: 'Audio', ServerId: 'srv1' };
        if (moreItems[id]) {
            return Object.assign(base, { Name: id, Type: 'AudioBook', RunTimeTicks: 30 * MIN, Container: 'm4b', AudioCodec: 'aac' }, moreItems[id]);
        }
        return f ? Object.assign(base, { Name: f.file.Name, Type: 'AudioBook', RunTimeTicks: f.file.RuntimeTicks, Container: 'm4b', AudioCodec: 'aac' })
            : Object.assign(base, { Name: 'A song', Type: 'Audio', RunTimeTicks: 3 * MIN, Container: 'mp3', AudioCodec: 'mp3' });
    };
    // The queue DogEar asks for: the file's book, one item per file.
    const queueOf = id => { const f = fileOf(id); return f ? f.book.Files.map(x => x.ItemId) : [id]; };

    // The browser: every audio element behaves like one (fake-jellyfin.js). A direct stream's length is its item's, a
    // transcode's unknown (Infinity).
    const media = installFakeMedia(w);
    media.durations = url => {
        const m = /\/Audio\/([0-9a-f]+)\//i.exec(url), id = m ? m[1] : null;
        const d = durationOf ? durationOf(url, id) : undefined;
        if (d !== undefined) {
            return d === null ? undefined : d;
        }
        return /[?&]Static=true/i.test(url) ? itemFor(id).RunTimeTicks / TICKS : Infinity;
    };
    if (!withAudio) {
        delete w.AudioContext;
        delete w.webkitAudioContext;
    }
    const handlers = {};
    Object.defineProperty(w.navigator, 'mediaSession', { value: { setActionHandler: (a, h) => { handlers[a] = h; } }, configurable: true });
    w.Events = eventsOf(w); // jellyfin-web's utils/events.ts, which it hands its plugins too
    w.prompt = () => 'my note';
    w.confirm = () => true;
    if (beforeScript) {
        beforeScript(w.document);
    }
    // The server injects player.js, then audiobooks.js, ahead of jellyfin-web's own scripts.
    if (!noPlayerScript) {
        w.eval(playerScript);
    }
    w.eval(script);
    // Then jellyfin-web loads its plugins: DogEar's player made with its parts, one of playbackManager's players.
    const pmOptions = Object.assign({ errorDelay: 0, skips: true, library: new Proxy({}, { get: (o, id) => (typeof id === 'string' ? itemFor(id) : undefined) }) },
        withOwn ? { players: [] } : null, morePm);
    let pm = null, player = null, deps = null, own = null;
    if (!noPlayer) {
        const Player = await w.DogEarPlayer();
        pm = makePlaybackManager(w, null, pmOptions);
        deps = makeDeps(w, pm, { profile: PROFILE });
        // These tests read DogEar's own copies of Jellyfin's toast and confirm dialog (used when none is handed over).
        delete deps.toast;
        delete deps.confirm;
        Object.assign(deps, moreDeps || {});
        if (made) {
            made(pm, deps);
        }
        if (withOwn) {
            own = ownPlayers(w, deps, media);
            own.all.forEach(p => pm.attach(p));
        }
        player = new Player(deps);
        pm.attach(player);
        // jellyfin-web's media session handlers (mediaSessionSubscriber.ts): the media keys are playbackManager's.
        const ms = w.navigator.mediaSession;
        if (ms && typeof ms.setActionHandler === 'function') {
            ms.setActionHandler('nexttrack', () => pm.nextTrack());
            ms.setActionHandler('previoustrack', () => pm.previousTrack());
        }
    }
    // A test's last action can leave the page watcher's turn (a microtask) still to come: close after it, while the
    // window still has its globals, as a browser would have run it.
    const close = w.close.bind(w);
    w.close = () => { Promise.resolve().then(close); };
    const t = { w, calls, handlers, doc: w.document, routes, media, pm, player, own, deps, hub: w.__dogearPlayer, pmOptions, itemFor, queueOf };
    w.__t = t;
    await wait(300);
    return t;
}

// Jellyfin plays a file on DogEar's player, `seconds` into it: the file's book queued from that file (one item per file,
// as DogEar starts a book), or the item alone. Resolves with the player's element once it plays. opts.method:
// 'Transcode' for a transcoded stream; opts.paused: paused once it plays. A start at a place is a seek, as in browsers.
async function addAudio(w, itemId, seconds, opts = {}) {
    const t = w.__t;
    const queue = t.queueOf(itemId);
    await t.pm.play({ items: queue.map(t.itemFor), startIndex: queue.indexOf(itemId), startPositionTicks: Math.round(seconds * TICKS), method: opts.method });
    await turns();
    const a = t.hub.element();
    if (opts.paused && a) {
        a.pause();
        await turns();
    }
    return a;
}

// The element has played on (or back) to `seconds` in its stream: no seek, the time update a browser sends.
function playTo(w, a, seconds) {
    const media = w.__t.media;
    media.state(a).time = seconds;
    media.advance(a, 0);
}

// The element plays to its end: the end of its file, or, for a stream of unknown length, `at` (its own time), where it
// ends. The player tells jellyfin-web, which goes on to the book's next file or stops at the end of its queue.
async function playToEnd(w, a, at) {
    if (at != null) {
        playTo(w, a, at);
    }
    w.__t.media.finish(a);
    await wait(700);
}

// The pause events the element sent.
function pauses(w, a) {
    return w.__t.media.log.filter(e => e.el === a && e.type === 'pause').length;
}

// The server's plan for a start of book d by the place asked for (a chapter's or a place in the book), at once.
const byPlace = d => (plan, q) => {
    const pos = q.chapterIndex != null ? d.Chapters[Number(q.chapterIndex)].BookStartTicks : Number(q.bookPositionTicks || 0);
    const f = d.Files.filter(x => x.BookStartTicks <= pos).pop();
    return Object.assign(plan, { StartIndex: f.Index, StartPositionTicks: pos - f.BookStartTicks });
};

// A file's PlaybackInfo (and so its play) waits until the returned function is called: the player's device profile for
// it waits.
function gateNext(deps, id) {
    let release;
    const gate = new Promise(r => { release = r; });
    const profile = deps.appHost.getDeviceProfile;
    deps.appHost.getDeviceProfile = function (item) {
        return item && item.Id === id ? gate.then(() => profile.apply(this, arguments)) : profile.apply(this, arguments);
    };
    return () => release();
}

// Calls to jellyfin-web's playbackManager.play, recorded; passed on, unless `drop` (a play that goes nowhere).
function recordPlays(pm, drop) {
    const plays = [], play = pm.play;
    pm.play = function (o) {
        plays.push(o);
        return drop ? Promise.resolve() : play.apply(pm, arguments);
    };
    return plays;
}

// A browser's media session, as Chromium's: metadata is an accessor on the prototype. Each write is logged: the
// metadata in meta, the position state in positions (null for a clear). jellyfin-web's own metadata is set before
// DogEar runs (mediaSessionSubscriber.ts).
const fileMeta = win => new win.MediaMetadata({ title: 'Project Hail Mary (file)', artist: 'Andy Weir', album: 'PHM', artwork: [{ src: 'cover' }] });
function fakeMediaSession(win, meta, positions) {
    win.MediaMetadata = class { constructor(o) { Object.assign(this, { title: '', artist: '', album: '', artwork: [] }, o); } };
    class MediaSession {
        get metadata() { return this.__m || null; }
        set metadata(m) { this.__m = m; meta.push(m); }
        setActionHandler() {}
        setPositionState(st) { positions.push(st === undefined ? null : st); }
    }
    const ms = new MediaSession();
    Object.defineProperty(win.navigator, 'mediaSession', { value: ms, configurable: true });
    ms.metadata = fileMeta(win);
}

// jellyfin-web's playbackManager as the lock screen and the notification reach it (seekMs; the calls that reached
// jellyfin-web's own in seeks), and DogEar's player, the one playing here.
function seekingPm(w) {
    const t = w.__t;
    return { pm: t.pm, seeks: t.pm.msSeeks, here: t.player };
}

function nativeBarOpens(doc) {
    const bar = doc.querySelector('.nowPlayingBar');
    if (!bar.__count) {
        bar.__count = { n: 0 };
        bar.addEventListener('click', e => { if (!e.target.closest('button, input')) { bar.__count.n++; } });
    }
    return bar.__count;
}
function tapBar(doc) { nativeBarOpens(doc); doc.querySelector('.nowPlayingBarText a').click(); }
// Jellyfin's now-playing bar opens its Now Playing route; the plugin's player stands in there while a book plays.
async function openQueue(w) { w.location.hash = '#/queue'; await wait(150); }

// Jellyfin's queue entry at `index` picked, as Now Playing's queue does (setCurrentPlaylistItem); not waited for.
async function pickInQueue(t, index) {
    const entry = (await t.pm.getPlaylist())[index];
    Promise.resolve(t.pm.setCurrentPlaylistItem(entry.PlaylistItemId)).catch(() => {});
}
// The chapter rows' ticks: 'x' for a chapter heard, '-' for one not.
function doneMarks(rows) { return [...rows].map(r => r.classList.contains('abp-done') ? 'x' : '-').join(''); }
// An action sheet item, by its data-id; the menu closes through the history like Jellyfin's.
// From the menu opened last (one closed a moment ago can still be on the page).
async function pick(doc, id) { [...doc.querySelectorAll('.abp-menu')].pop().querySelector('[data-id="' + id + '"]').click(); await wait(80); }
// The open player's sleep timer: '30' (minutes) or 'chapter'.
async function setSleep(doc, id) { doc.querySelector('.abp-player [data-act="sleep"]').click(); await wait(20); await pick(doc, id); }
async function setSpeed(doc, id) { doc.querySelector('.abp-player [data-act="speed"]').click(); await wait(20); await pick(doc, id); }

// Jellyfin's now-playing bar as nowPlayingBar.js and emby-slider drive it: the slider sends valueset for each value set
// by script (emby-input makes every input's value setter send it), its change seeks by percent
// (playbackManager.seekPercent), getBubbleText gives the time shown while dragging, setBufferedRanges paints what is
// buffered, and Previous more than 5 s in goes back to 0 %. drag(v) is a mouse drag (the browser moves the value: no
// valueset); touch(...values) is emby-slider's drag on iOS, which sets the value by script at each move, with touched
// set. update(seconds, runtimeSeconds) is Jellyfin's timer writing the file's position.
function jellyfinBar(w, pm, player) {
    const doc = w.document;
    doc.querySelectorAll('.nowPlayingBar').forEach(e => e.remove());
    const bar = doc.createElement('div');
    bar.className = 'nowPlayingBar';
    bar.innerHTML = '<button type="button" class="previousTrackButton"></button><div class="nowPlayingBarCurrentTime"></div>' +
        '<input type="range" class="nowPlayingBarPositionSlider" min="0" max="100" step=".01" value="0">';
    const slider = bar.querySelector('.nowPlayingBarPositionSlider'), time = bar.querySelector('.nowPlayingBarCurrentTime');
    const raw = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value');
    Object.defineProperty(slider, 'value', { configurable: true, get() { return raw.get.call(this); }, set(v) { raw.set.call(this, v); this.dispatchEvent(new w.CustomEvent('valueset')); } });
    const fmtS = t => { t = Math.floor(t); const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = t % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); };
    let runtime = 0, position = 0;
    slider.getBubbleText = v => 'file ' + fmtS(runtime * v / 100);
    slider.setBufferedRanges = (ranges, rt, pos) => { slider.__buffered = { ranges, runtime: rt, position: pos }; };
    slider.addEventListener('input', () => { slider.dragging = true; });
    slider.addEventListener('change', () => { slider.dragging = false; });
    slider.addEventListener('change', () => pm.seekPercent(parseFloat(slider.value), player));
    const prev = bar.querySelector('.previousTrackButton');
    const press = (type, detail) => prev.dispatchEvent(new w.MouseEvent(type, { bubbles: true, detail }));
    prev.addEventListener('click', e => {
        if (pm.isPlayingAudio ? pm.isPlayingAudio(player) : player.currentSrc()) { // the fake has it with a list of players only
            if (e.detail > 1) { return; }
            if (position >= 5) { pm.seekPercent(0, player); slider.value = 0; return; }
        }
        pm.previousTrack(player);
    });
    prev.addEventListener('dblclick', () => pm.previousTrack(player));
    doc.body.appendChild(bar);
    return {
        bar, slider, time,
        previous: () => press('click', 1),
        // The browser's own events for a double click, a moment apart.
        async doubleClick() {
            for (const [type, detail] of [['click', 1], ['click', 2], ['dblclick', 2]]) {
                press(type, detail);
                await wait(20);
            }
        },
        drag: v => { raw.set.call(slider, v); slider.dispatchEvent(new w.Event('input')); slider.dispatchEvent(new w.Event('change')); },
        touch(...values) {
            slider.touched = true;
            values.forEach(v => { slider.value = v; slider.dispatchEvent(new w.Event('input')); });
            slider.touched = false;
            slider.dispatchEvent(new w.Event('change'));
        },
        update(seconds, runtimeSeconds) {
            position = seconds;
            runtime = runtimeSeconds;
            slider.value = 100 * seconds / runtimeSeconds;
            slider.setBufferedRanges([{ start: 0, end: 15 * MIN }], runtimeSeconds * 1e7, seconds * 1e7);
            time.innerHTML = fmtS(seconds) + ' / ' + fmtS(runtimeSeconds);
        }
    };
}

run(async () => {
    // ---------------- home shelf, FAB, browser
    {
        const { w, calls, doc } = await setup('#/home');
        await wait(900);
        const container = doc.querySelector('.homeSectionsContainer');
        check('shelf where Jellyfin\'s Continue Listening is set (its slot, default 3rd)', container.querySelector('.abp-shelf-cl').nextElementSibling === container.querySelector('.section2'));
        check('shelf has card', !!container.querySelector('.abp-card[data-book="book1"]'));
        check('shelf card tells screen readers what is left', container.querySelector('.abp-card[data-book="book1"] .cardImageContainer').getAttribute('aria-label').includes('18m left'));
        check('cards in Jellyfin\'s card markup', !!container.querySelector('.card.overflowSquareCard .cardBox .cardScalable .cardImageContainer') && !!container.querySelector('.abp-card .cardText-first'));
        check('Jellyfin\'s hover menu: play, played, favourite, more', ['play', 'played', 'favorite', 'menu'].every(a => container.querySelector('.abp-card[data-book="book1"] [data-card-act="' + a + '"]')));
        check('home rows avoid Jellyfin\'s itemsContainer class (its home page calls methods on those)', !container.querySelector('.abp-shelf .itemsContainer'));
        check('native section kept', container.textContent.includes('Native section'));
        check('no floating button', !doc.querySelector('.abp-fab'));
        check('native stop css', !!doc.getElementById('abp-stop-css'));
        check('mobile stop button', !!doc.querySelector('.nowPlayingBarRight .abp-native-stop'));

        // home re-render wipes our shelf -> it comes back
        container.innerHTML = '<div class="verticalSection">Re-rendered</div>';
        await wait(100);
        check('shelf re-placed after re-render', container.firstChild.classList && container.firstChild.classList.contains('abp-shelf'));

        const native0 = nativeBarOpens(doc);
        doc.querySelector('.nowPlayingBarText a').click();
        await wait(50);
        check('bar tap with nothing playing goes to Jellyfin', native0.n === 1 && !doc.querySelector('.abp-player'));
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        const browser = doc.querySelector('.abp-browser');
        check('browser opens', !!browser);
        check('browser groups by author', browser.textContent.includes('Andy Weir') && browser.textContent.includes('Brandon Sanderson'));
        browser.querySelector('.abp-filter').value = 'mistborn';
        browser.querySelector('.abp-filter').dispatchEvent(new w.Event('input'));
        await wait(200); // search redraws once typing pauses
        check('browser filter', browser.querySelectorAll('.abp-card').length === 1);

        // the card's play button plays, and stays on the page as Jellyfin's cards do
        browser.querySelector('.abp-card[data-book="book2"] [data-card-act="play"]').click();
        await wait(150);
        const play = calls.find(c => c.type === 'POST' && c.path === 'Audiobooks/Books/book2/Play');
        check('card play posts', !!play);
        check('card play stays on the page', !doc.querySelector('.abp-player') && !!doc.querySelector('.abp-browser'));
        check('book detail fetched once when playing', calls.filter(c => c.path === 'Audiobooks/Books/book2' && c.type !== 'POST').length === 1, String(calls.filter(c => c.path === 'Audiobooks/Books/book2').length));
        w.close();
    }

    // ---------------- a click on the cover opens the book page (Jellyfin's overlay lets clicks through to the cover)
    {
        const { w, doc } = await setup('#/home');
        await wait(900);
        const cover = doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"] .cardImageContainer');
        check('cover is a link to the item, like cardBuilder\'s', cover.tagName === 'A' && /#\/details\?id=book1&serverId=srv1/.test(cover.getAttribute('href')));
        const ev = new w.MouseEvent('click', { bubbles: true, cancelable: true });
        cover.querySelector('img').dispatchEvent(ev);
        await wait(150);
        check('click on the cover image opens the book page', !!doc.querySelector('.abp-book'));
        check('the link itself is not followed', ev.defaultPrevented && /#\/home/.test(w.location.hash));
        w.close();
    }

    // ---------------- mobile layout: Jellyfin's bottom-right play button instead of the hover menu
    {
        const { w, calls, doc } = await setup('#/home', { __htmlClass: 'layout-mobile' });
        await wait(900);
        const card = doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"]');
        const btn = card.querySelector('.cardOverlayButton.cardOverlayButton-br[data-card-act="play"]');
        check('mobile: play button at the bottom right of the cover', !!btn && !!btn.querySelector('.play_arrow') && btn.previousElementSibling.classList.contains('cardImageContainer'));
        check('mobile: no hover menu', !card.querySelector('.cardOverlayContainer'));
        btn.click();
        await wait(300);
        check('mobile: the play button plays without opening a page', calls.some(c => c.type === 'POST' && c.path === 'Audiobooks/Books/book1/Play') && !doc.querySelector('.abp-book') && !doc.querySelector('.abp-player'));
        card.querySelector('.cardImageContainer img').click();
        await wait(150);
        check('mobile: a tap on the cover opens the book page', !!doc.querySelector('.abp-book'));
        w.close();
    }

    // ---------------- Jellyfin's Favorites tab gets an Audiobooks row after its Books row
    {
        const { w, calls, doc } = await setup('#/home?tab=1');
        await wait(600);
        const section = (name, type) => '<div class="verticalSection"><div class="sectionTitleContainer sectionTitleContainer-cards padded-left"><a href="#/list?serverId=srv1&type=' + type + '&IsFavorite=true" class="more sectionTitleTextButton"><h2 class="sectionTitle">' + name + '</h2></a></div></div>';
        const jfSections = section('Movies', 'Movie') + section('Songs', 'Audio') + section('Books', 'Book') + section('Channels', 'LiveTVChannel');
        const home = doc.createElement('div');
        home.className = 'homePage';
        home.innerHTML = '<div class="tabContent" id="favoritesTab" data-index="1"><div class="sections">' + jfSections + '</div></div>';
        doc.body.appendChild(home);
        await wait(300);
        const favCalls = () => calls.filter(c => c.path === 'Audiobooks/Books' && c.query.filter === 'favorites').length;
        const row = () => doc.querySelector('#favoritesTab .abp-shelf-fav');
        check('favorites: row asks the server for favourite books', favCalls() === 1);
        check('favorites: Audiobooks row with the books', !!row() && row().querySelector('.sectionTitle').textContent === 'Audiobooks' && row().querySelectorAll('.abp-card').length === 2);
        check('favorites: placed right after Jellyfin\'s Books row', !!row() && row().previousElementSibling.querySelector('a[href*="type=Book&"]') && row().nextElementSibling.textContent.includes('Channels'));
        check('favorites: title opens the library filtered to favourites', row().querySelector('[data-act="browse"]').getAttribute('data-arg') === 'favorites');
        // Jellyfin rebuilds its sections: the row comes back
        doc.querySelector('#favoritesTab .sections').innerHTML = jfSections;
        await wait(300);
        check('favorites: row re-placed after Jellyfin redraws the tab', !!row() && row().previousElementSibling.querySelector('a[href*="type=Book&"]'));
        // Showing the tab again refreshes the row, like Jellyfin's rows
        home.remove();
        await wait(1100);
        doc.body.appendChild(home);
        await wait(300);
        check('favorites: refreshed when the tab is shown again', favCalls() === 2, String(favCalls()));
        // Removing a favourite from the card refreshes it
        row().querySelector('.abp-card[data-book="book1"] [data-card-act="favorite"]').click();
        await wait(200);
        check('favorites: changing a favourite from the card updates the row', calls.some(c => c.type === 'FAVORITE' && c.path === 'book1' && c.fav === true) && favCalls() === 3);
        // The title link: the library browser with the Favorites filter
        row().querySelector('[data-act="browse"]').click();
        await wait(200);
        const browser = doc.querySelector('.abp-browser');
        check('favorites: library filter shows only favourites', !!browser && browser.querySelectorAll('.abp-card').length === 0 && !browser.querySelector('.abp-badge').classList.contains('hide'));
        w.close();
    }

    // ---------------- ... two favourites changed one after the other, the row's load for the first still on its way:
    // the row asked for once more after it, which shows both (it kept showing the first change only)
    {
        const { w, doc, routes } = await setup('#/home?tab=1');
        const favorites = routes['Audiobooks/Books'] = [single.Book, multi.Book, Object.assign({}, multi.Book, { Id: 'book9', Title: 'The Well of Ascension' })]
            .map(b => Object.assign({}, b, { IsFavorite: true }));
        // Each change here takes a book out of the favourites (the home rows' copies don't say they are favourites).
        w.ApiClient.updateFavoriteStatus = (uid, id) => {
            favorites.splice(favorites.findIndex(b => b.Id === id), 1);
            return Promise.resolve({ IsFavorite: false });
        };
        await wait(600);
        const home = doc.createElement('div');
        home.className = 'homePage';
        home.innerHTML = '<div class="tabContent" id="favoritesTab" data-index="1"><div class="sections"><div class="verticalSection"><div class="sectionTitleContainer">'
            + '<a href="#/list?serverId=srv1&type=Book&IsFavorite=true" class="more"><h2 class="sectionTitle">Books</h2></a></div></div></div></div>';
        doc.body.appendChild(home);
        await wait(300);
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => { const r = getJSON(url); return /filter=favorites/.test(url) ? r.then(x => wait(400).then(() => x)) : r; };
        const row = () => doc.querySelector('#favoritesTab .abp-shelf-fav');
        const cards = () => [...row().querySelectorAll('.abp-card')].map(c => c.getAttribute('data-book')).join();
        const had = cards();
        row().querySelector('.abp-card[data-book="book1"] [data-card-act="favorite"]').click();
        await wait(100);
        row().querySelector('.abp-card[data-book="book2"] [data-card-act="favorite"]').click();
        await wait(1500);
        check('two favourites removed while the row\'s load for the first was on its way: the row shows both', had === 'book2,book9,book1' && cards() === 'book9', had + ' / ' + cards());
        w.close();
    }

    // ---------------- ... the same on the series page and the library page, the second change's load answering first: the
    // page shows both (the first load's answer, coming last, drew over it)
    for (const [where, open] of [
        ['the series page', async w => { w.location.hash = '#/list?parentId=fedc0000000000000000000000000002&serverId=srv1'; await wait(800); return '.abp-series'; }],
        ['the library page', async w => { w.document.querySelector('.abp-shelf-ra [data-act="browse"]').click(); await wait(300); return '.abp-browser'; }]
    ]) {
        const { w, doc, routes } = await setup('#/home');
        const books = routes['Audiobooks/Books'] = [single.Book, multi.Book].map(b => Object.assign({}, b, { IsFavorite: false }));
        w.ApiClient.updateFavoriteStatus = (uid, id, fav) => { books.find(b => b.Id === id).IsFavorite = fav; return Promise.resolve({ IsFavorite: fav }); };
        await wait(900);
        const page = await open(w);
        // The first change's load answers in 1.5 s, the second's in 100 ms.
        const delays = [1500, 100], getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => { const r = getJSON(url); return /\/Audiobooks\/Books\?/.test(url) ? r.then(x => wait(delays.length ? delays.shift() : 0).then(() => x)) : r; };
        const favs = () => ['book1', 'book2'].map(id => doc.querySelector(page + ' .abp-card[data-book="' + id + '"] [data-card-act="favorite"]').title).join(' / ');
        doc.querySelector(page + ' .abp-card[data-book="book1"] [data-card-act="favorite"]').click();
        await wait(100);
        doc.querySelector(page + ' .abp-card[data-book="book2"] [data-card-act="favorite"]').click();
        await wait(2000);
        check(`two favourites on ${where}, its load for the first answering last: the page shows both`, delays.length === 0 && /remove.*remove/i.test(favs()), favs());
        w.close();
    }

    // ---------------- ... but a load answering while a later one is still on its way shows: a search typed before the
    // library page's first load answered (it asks for the narrators too, a slower load) showed "No audiobooks found"
    // until that slower one came
    {
        const { w, doc } = await setup('#/home');
        await wait(900);
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => {
            const r = getJSON(url), u = new URL(url);
            return u.pathname === '/Audiobooks/Books' ? r.then(x => wait(u.searchParams.get('people') === 'true' ? 4000 : 800).then(() => x)) : r;
        };
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(100);
        const browser = doc.querySelector('.abp-browser');
        browser.querySelector('.abp-filter').value = 'mistborn';
        browser.querySelector('.abp-filter').dispatchEvent(new w.Event('input'));
        await wait(1500);
        const cards = browser.querySelectorAll('.abp-card').length, text = browser.querySelector('.abp-groups').textContent.slice(0, 40);
        await wait(4000);
        check('a library search before its first load answered: the match shows with that answer, not "No audiobooks found" until the narrators come',
            cards === 1 && browser.querySelectorAll('.abp-card').length === 1, { cards, text, later: browser.querySelectorAll('.abp-card').length });
        w.close();
    }

    // ---------------- ... and a load failing while a later one is on its way: the page keeps what it shows, then shows
    // the later one (it showed "Could not load" until then)
    {
        // The book page: Favorite's refresh fails in 1 s; Mark played's, sent 100 ms later, answers in 1.5 s
        const { w, doc, routes } = await setup('#/home');
        const book = routes['Audiobooks/Books/book1'] = JSON.parse(JSON.stringify(single));
        w.ApiClient.updateFavoriteStatus = (uid, id, fav) => { book.Book.IsFavorite = fav; return Promise.resolve({ IsFavorite: fav }); };
        const ajax = w.ApiClient.ajax, getJSON = w.ApiClient.getJSON;
        w.ApiClient.ajax = req => {
            if (/book1\/Finished/.test(req.url)) {
                book.Book.Progress = Object.assign({}, book.Book.Progress, { IsFinished: true });
            }
            return ajax(req);
        };
        await wait(500);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        const answers = ['fail', 'slow'];
        w.ApiClient.getJSON = url => {
            const r = getJSON(url);
            if (!/\/Audiobooks\/Books\/book1$/.test(new URL(url).pathname) || !answers.length) {
                return r;
            }
            return answers.shift() === 'slow' ? r.then(x => wait(1500).then(() => x)) : wait(1000).then(REFUSED);
        };
        const shown = () => doc.querySelector('.abp-book').textContent.replace(/\s+/g, ' ').trim().slice(0, 40);
        doc.querySelector('.abp-book [data-act="favorite"]').click();
        await wait(100);
        doc.querySelector('.abp-book [data-act="played"]').click();
        await wait(1000);
        const mid = shown();
        await wait(1500);
        const played = doc.querySelector('.abp-book [data-act="played"]');
        check('the book page\'s refresh failing while a later one is on its way: the book stays, then shows the later one', !answers.length && /Project Hail Mary/.test(mid)
            && !!played && /unplayed/i.test(played.title), { mid, end: shown(), played: played && played.title });
        w.close();
    }
    {
        // The library page: its first load fails in 300 ms while the narrators' (a search typed at once) is on its way:
        // nothing shown meanwhile (it said "No audiobooks found", the advice for a library with no books, from the search's
        // draw before any answer, until the narrators came)
        const { w, doc } = await setup('#/home');
        await wait(900);
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => {
            const r = getJSON(url), u = new URL(url);
            if (u.pathname !== '/Audiobooks/Books') {
                return r;
            }
            return u.searchParams.get('people') === 'true' ? r.then(x => wait(1500).then(() => x)) : wait(300).then(REFUSED);
        };
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(100);
        const browser = doc.querySelector('.abp-browser');
        browser.querySelector('.abp-filter').value = 'mistborn';
        browser.querySelector('.abp-filter').dispatchEvent(new w.Event('input'));
        await wait(600);
        const mid = browser.querySelector('.abp-groups').textContent.slice(0, 40);
        await wait(1500);
        check('the library page\'s load failing while the narrators\' is on its way: nothing shown, then the match', mid === ''
            && browser.querySelectorAll('.abp-card').length === 1, { mid, cards: browser.querySelectorAll('.abp-card').length });
        w.close();
    }

    // ---------------- a narrator search whose narrators load failed (the plain load answering later): asked for again, the
    // match shows (the page ended at "Nothing matches.", narrators never asked for again)
    {
        const { w, doc } = await setup('#/home', { 'Audiobooks/Books': [single.Book, multi.Book].map((b, i) => Object.assign({}, b, { Narrators: [['Ray Porter'], ['Michael Kramer']][i] })) });
        await wait(900);
        const getJSON = w.ApiClient.getJSON;
        let peopleAsks = 0;
        w.ApiClient.getJSON = url => {
            const r = getJSON(url), u = new URL(url);
            if (u.pathname !== '/Audiobooks/Books') {
                return r;
            }
            if (u.searchParams.get('people') === 'true') {
                return ++peopleAsks === 1 ? wait(100).then(REFUSED) : r;
            }
            return r.then(x => wait(1500).then(() => x.map(b => Object.assign({}, b, { Narrators: [] }))));
        };
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(100);
        const browser = doc.querySelector('.abp-browser');
        browser.querySelector('.abp-filter').value = 'kramer';
        browser.querySelector('.abp-filter').dispatchEvent(new w.Event('input'));
        await wait(3000);
        const cards = [...browser.querySelectorAll('.abp-card')].map(c => c.getAttribute('data-book')).join();
        check('a narrator search whose narrators load failed: asked for again, the match shows', peopleAsks === 2 && cards === 'book2',
            { peopleAsks, cards, text: browser.querySelector('.abp-groups').textContent.slice(0, 40) });
        w.close();
    }

    // ---------------- the library page with Narrator grouping kept: its first load asks for the narrators. A search typed
    // while it is on its way shows nothing until it answers, and asks for them no second time (it said "No audiobooks
    // found" meanwhile, and asked again); a refresh meanwhile asks for them too (it asked for the plain list, whose answer,
    // coming last, put every book under "Unknown narrator" for good)
    const narrated = () => [single.Book, multi.Book].map((b, i) => Object.assign({}, b, { Narrators: [['Ray Porter'], ['Michael Kramer']][i] }));
    // The library's loads: the narrators' in 2 s, the plain list's (no narrators in it) in 2.5 s.
    const slowLibrary = (w, asked) => {
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => {
            const r = getJSON(url), u = new URL(url);
            if (u.pathname !== '/Audiobooks/Books') {
                return r;
            }
            if (u.searchParams.get('people') === 'true') {
                asked.people++;
                return r.then(x => wait(2000).then(() => x));
            }
            asked.plain++;
            return r.then(x => wait(2500).then(() => x.map(b => Object.assign({}, b, { Narrators: undefined }))));
        };
    };
    {
        const { w, doc } = await setup('#/home', { 'Audiobooks/Books': narrated(), __storage: { 'abp.browser.group': 'narrator' } });
        await wait(900);
        const asked = { people: 0, plain: 0 };
        slowLibrary(w, asked);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(100);
        const browser = doc.querySelector('.abp-browser');
        browser.querySelector('.abp-filter').value = 'kramer';
        browser.querySelector('.abp-filter').dispatchEvent(new w.Event('input'));
        await wait(400);
        const mid = browser.querySelector('.abp-groups').textContent;
        await wait(2500);
        const cards = [...browser.querySelectorAll('.abp-card')].map(c => c.getAttribute('data-book')).join();
        check('Narrator grouping, a search typed while the first load is on its way: nothing shown, the narrators asked for once, then the match',
            mid === '' && asked.people === 1 && asked.plain === 0 && cards === 'book2', { mid: mid.slice(0, 40), asked, cards });
        w.close();
    }
    {
        const { w, doc } = await setup('#/home', { 'Audiobooks/Books': narrated(), __storage: { 'abp.browser.group': 'narrator' } });
        await wait(900);
        const asked = { people: 0, plain: 0 };
        slowLibrary(w, asked);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(500);
        doc.querySelector('.abp-shelf .abp-card [data-card-act="favorite"]').click(); // a refresh of the pages showing books
        await wait(4000);
        const browser = doc.querySelector('.abp-browser');
        const groups = [...browser.querySelectorAll('.abp-group-title')].map(g => g.getAttribute('data-group')).join();
        browser.querySelector('.abp-filter').value = 'kramer';
        browser.querySelector('.abp-filter').dispatchEvent(new w.Event('input'));
        await wait(300);
        const cards = [...browser.querySelectorAll('.abp-card')].map(c => c.getAttribute('data-book')).join();
        check('Narrator grouping, a refresh while the first load is on its way: the narrators asked for again, the books under theirs, a narrator search matches',
            asked.people === 2 && asked.plain === 0 && groups === 'Michael Kramer,Ray Porter' && cards === 'book2', { asked, groups, cards });
        w.close();
    }

    // ---------------- the library page's only load failing, then another grouping (or filter, or Expand all): it still
    // says so (it said "No audiobooks found", the advice for a library with no books)
    {
        const { w, doc } = await setup('#/home');
        await wait(900);
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => (new URL(url).pathname === '/Audiobooks/Books' ? wait(300).then(REFUSED) : getJSON(url));
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(600);
        const b = doc.querySelector('.abp-browser');
        b.querySelector('[data-act="group"]').click();
        await wait(30);
        await pick(doc, 'title');
        check('the library page\'s load failing, then another grouping: it still says so', /Could not load audiobooks\./.test(b.querySelector('.abp-groups').textContent)
            && b.querySelector('.abp-view-title').textContent === 'Books', b.querySelector('.abp-groups').textContent);
        w.close();
    }

    // ---------------- the library page closed (Back) with an answer or a search still to come: nothing more asked for it
    // (the answer, or the search's draw, asked for the narrators for the closed page)
    // typed: when the search is typed; back: how long after it Back comes; fails: the first narrators load fails.
    for (const [what, typed, back, fails] of [['the plain load still to answer, after the narrators\' failed', 100, 500, true], ['a search still to draw', 1700, 0, false]]) {
        const { w, doc } = await setup('#/home', { 'Audiobooks/Books': narrated() });
        await wait(900);
        const getJSON = w.ApiClient.getJSON;
        let peopleAsks = 0, closed = false, afterClose = 0;
        w.ApiClient.getJSON = url => {
            const r = getJSON(url), u = new URL(url);
            if (u.pathname !== '/Audiobooks/Books') {
                return r;
            }
            if (u.searchParams.get('people') === 'true') {
                afterClose += closed ? 1 : 0;
                return ++peopleAsks === 1 && fails ? wait(100).then(REFUSED) : r;
            }
            return r.then(x => wait(1500).then(() => x));
        };
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(typed);
        const browser = doc.querySelector('.abp-browser');
        browser.querySelector('.abp-filter').value = 'kramer';
        browser.querySelector('.abp-filter').dispatchEvent(new w.Event('input'));
        await wait(back);
        w.history.back();
        await waitFor(() => !doc.querySelector('.abp-browser'), 100);
        closed = !doc.querySelector('.abp-browser');
        await wait(3000);
        check(`the library page closed with ${what}: nothing more asked for it`, closed && afterClose === 0, { closed, peopleAsks, afterClose });
        w.close();
    }

    // ---------------- 1.7.3: a load on home asks for the rows together with the settings, once
    {
        const { w, calls, doc } = await setup('#/home');
        await wait(700);
        const gets = p => calls.filter(c => c.path === p);
        const home = gets('Audiobooks/Home'), conf = gets('Audiobooks/Client/Config');
        check('start-up: settings asked for once', conf.length === 1, String(conf.length));
        check('start-up: rows asked for once, alongside the settings (server picks the limit)', home.length === 1 && !home[0].query.limit && calls.indexOf(home[0]) < calls.indexOf(conf[0]), JSON.stringify(home.map(h => h.query)));
        check('start-up: rows shown from that answer', doc.querySelectorAll('.abp-shelf-cl .abp-card').length > 0);
        doc.dispatchEvent(new w.Event('viewshow'));
        await wait(200);
        check('start-up: Jellyfin\'s viewshow right after does not ask again', gets('Audiobooks/Home').length === 1);
        w.close();
    }
    for (const late of [10000, 20000]) {
        // the settings answered late (dogear-tests-timer-gaps): the early rows used up to 15 s after they were asked for,
        // asked for again after that
        const { w, doc, calls } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getJSON = url => (/Client\/Config/.test(url) ? new Promise(r => setTimeout(r, late)).then(() => getJSON(url)) : getJSON(url));
        } });
        await wait(late + 1500);
        const home = calls.filter(c => c.path === 'Audiobooks/Home').length, cards = doc.querySelectorAll('.abp-shelf-cl .abp-card').length;
        check(`start-up, the settings ${late / 1000} s late: the early rows ${late < 15000 ? 'used' : 'asked for again'}, and shown`, home === (late < 15000 ? 1 : 2) && cards > 0, { home, cards });
        w.close();
    }
    {
        // the last settings seen on this device had both rows off: no early request
        const { w, calls } = await setup('#/home', { __cfg: { ShowHomeShelf: false, ShowRecentlyAddedShelf: false }, __storage: { 'abp.homeRows': '0' } });
        await wait(700);
        check('start-up: no row request when rows are off', !calls.some(c => c.path === 'Audiobooks/Home'));
        w.close();
    }
    {
        // a load that starts elsewhere doesn't ask for rows
        const { w, calls } = await setup('#/details?id=x');
        await wait(700);
        check('start-up: no early row request away from home', !calls.some(c => c.path === 'Audiobooks/Home' && !c.query.limit));
        w.close();
    }
    {
        // the device's clock set back while the settings were on their way (a TV or phone correcting its time): that
        // answer, its age no longer known, isn't taken for the rows, which are asked for again
        let realNow = null;
        const { w, calls } = await setup('#/home', { __before: d => {
            const win = d.defaultView, api = win.ApiClient, getJSON = api.getJSON;
            api.getJSON = url => (!/Client\/Config/.test(url) ? getJSON(url) : getJSON(url).then(conf => {
                realNow = win.Date.now.bind(win.Date);
                win.Date.now = () => realNow() - 600000;
                return conf;
            }));
        } });
        const home = calls.filter(c => c.path === 'Audiobooks/Home');
        if (realNow) {
            w.Date.now = realNow;
        }
        check('start-up, the clock set back before the settings come: the rows asked for again', home.length === 2 && !!home[1].query.limit, JSON.stringify(home.map(h => h.query)));
        w.close();
    }

    // ---------------- other media (music) keeps Jellyfin's own now-playing behaviour
    {
        const { w, doc, pm } = await setup('#/home');
        await addAudio(w, 'cccc3333cccc3333cccc3333cccc3333', 30); // a song: not DogEar's player's (Jellyfin's own plays it)
        await wait(1300);
        check('music: not played by DogEar\'s player', !w.__dogearPlayer.item() && pm.messages.includes('ErrorPlayerNotFound'), pm.messages.join());
        const nat = nativeBarOpens(doc);
        tapBar(doc);
        await wait(50);
        check('music: bar tap goes to Jellyfin', nat.n === 1 && !doc.querySelector('.abp-player') && !doc.querySelector('.nowPlayingBarInfoContainer').title);
        w.close();
    }

    // ---------------- Previous chapter with the threshold at 0: always the chapter before, never a restart
    {
        const { w, doc } = await setup('#/home', { __cfg: { PreviousChapterThresholdSeconds: 0 } });
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        const prev = () => doc.querySelector('.abp-player [data-act="prev"]').click();
        playTo(w, a, 20 * 60 + 8); // 8 s into chapter 3
        prev();
        check('threshold 0: Previous goes to the chapter before, even 8 s in', a.currentTime === 10 * 60, a.currentTime);
        playTo(w, a, 3); // 3 s into chapter 1
        prev();
        check('threshold 0: Previous in the first chapter restarts it', a.currentTime === 0, a.currentTime);
        w.close();
    }

    // ---------------- single m4b with embedded chapters
    {
        const { w, calls, doc, handlers, pm, hub } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        check('resolved playing book', calls.some(c => c.path === 'Audiobooks/Resolve/aaaa1111aaaa1111aaaa1111aaaa1111'));
        const native = nativeBarOpens(doc);
        doc.querySelector('.nowPlayingBarRight .playPauseButton').click();
        doc.querySelector('.nowPlayingBarPositionSlider').click();
        await wait(50);
        check('bar controls not intercepted', !doc.querySelector('.abp-player'));
        check('bar hints at the player', doc.querySelector('.nowPlayingBarInfoContainer').title === 'Open the audiobook player');
        tapBar(doc);
        await wait(50);
        check('bar tap is Jellyfin\'s (it opens Now Playing)', native.n === 1 && !doc.querySelector('.abp-player'));
        await openQueue(w);
        check('Now Playing shows the audiobook player while a book plays', !!doc.querySelector('.abp-player.nowPlayingPage') && doc.documentElement.classList.contains('abp-cover'));
        const player = doc.querySelector('.abp-player');
        check('player open', !!player);
        check('chapter label', player.querySelector('.abp-chapter-name').textContent.includes('Chapter 2') && player.querySelector('.abp-chapter-name').textContent.includes('2 of 3'));
        check('elapsed in chapter', player.querySelector('.abp-t-el').textContent === '2:00', player.querySelector('.abp-t-el').textContent);
        check('book left', player.querySelector('.abp-book-left').textContent.includes('40%'), player.querySelector('.abp-book-left').textContent);

        player.querySelector('[data-act="next"]').click();
        check('next chapter seeks in file (direct play)', a.currentTime === 20 * 60, a.currentTime);
        await turns(); // the seek lands

        playTo(w, a, 20 * 60 + 2); // 2 s into chapter 3
        player.querySelector('[data-act="prev"]').click();
        check('prev within threshold -> previous chapter', a.currentTime === 10 * 60, a.currentTime);
        await turns();

        playTo(w, a, 10 * 60 + 100); // 100 s into chapter 2
        player.querySelector('[data-act="prev"]').click();
        check('prev after threshold -> restart chapter', a.currentTime === 10 * 60, a.currentTime);

        player.querySelector('[data-act="back"]').click();
        check('skip back 30 s', a.currentTime === 10 * 60 - 30, a.currentTime);
        player.querySelector('[data-act="fwd"]').click();
        check('skip forward 30 s', a.currentTime === 10 * 60, a.currentTime);

        // media keys -> chapters (embedded): jellyfin-web's media session handlers call its playbackManager's nextTrack
        const streams = pm.streamInfos.length;
        check('media session hooked', typeof handlers.nexttrack === 'function');
        handlers.nexttrack({ action: 'nexttrack' });
        check('media key next -> chapter', a.currentTime === 20 * 60 && pm.streamInfos.length === streams, a.currentTime);

        // Android notification -> chapters (the app calls jellyfin-web's playbackManager too)
        w.NavigationHelper = { playbackManager: pm };
        await wait(1100);
        playTo(w, a, 20 * 60 + 1);
        pm.previousTrack();
        check('android prev -> chapter', a.currentTime === 10 * 60 && pm.streamInfos.length === streams && pm.index === 0, a.currentTime + ' ' + (pm.streamInfos.length - streams));

        // speed is applied and remembered
        player.querySelector('[data-act="speed"]').click();
        await wait(20);
        check('speed menu is Jellyfin\'s action sheet', !!doc.querySelector('.dialogContainer .actionSheet.abp-menu .actionSheetMenuItem'));
        const opt = [...doc.querySelectorAll('.abp-menu .actionSheetMenuItem')].find(b => b.textContent === '1.5×');
        opt.click();
        await wait(200);
        check('speed applied', a.playbackRate === 1.5);
        check('menu closed', !doc.querySelector('.abp-menu'));
        const speedSaved = calls.filter(c => c.type === 'POST' && c.path === 'Audiobooks/Books/book1/Settings').pop();
        check('speed remembered on the server, for every device, and as the default', !!speedSaved && speedSaved.body.Speed === 1.5 && speedSaved.body.DefaultSpeed === 1.5 && w.localStorage.getItem('abp.speed.book1') === null, JSON.stringify(speedSaved && speedSaved.body));
        await wait(1100);
        check('remaining scaled by speed', player.querySelector('.abp-book-left').textContent.includes('at 1.5×'), player.querySelector('.abp-book-left').textContent);

        // sleep at end of chapter
        playTo(w, a, 10 * 60 + 5);
        await wait(1100);
        await setSleep(doc, 'chapter');
        playTo(w, a, 20 * 60 - 0.2);
        await wait(1200);
        check('sleep pauses at chapter end', pauses(w, a) >= 1 && a.paused);

        // play/pause
        player.querySelector('[data-act="play"]').click();
        check('play resumes', !a.paused);
        player.querySelector('[data-act="play"]').click();
        check('pause', a.paused);
        // Next is a chapter's while paused too (the player still holds the file).
        playTo(w, a, 10 * 60 + 100);
        pm.nextTrack();
        check('paused: media key next -> chapter', a.currentTime === 20 * 60 && a.paused && pm.streamInfos.length === streams, a.currentTime);

        // bookmark
        player.querySelector('[data-act="bookmark"]').click();
        await wait(50);
        const promptForm = doc.querySelector('.abp-prompt form');
        check('bookmark note asked in Jellyfin\'s prompt dialog', promptForm && promptForm.querySelector('input.emby-input').value.includes('Chapter'));
        promptForm.querySelector('input').value = 'my note';
        promptForm.dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(150);
        const bm = calls.find(c => c.path === 'Audiobooks/Books/book1/Bookmarks');
        check('bookmark posted', bm && bm.body.Note === 'my note' && bm.body.FileIndex === 0);

        // the ⋮ menu has only what the page has no button for
        player.querySelector('[data-act="more"]').click();
        await wait(50);
        const menuIds = [...doc.querySelectorAll('.abp-menu [data-id]')].map(b => b.getAttribute('data-id'));
        check('player menu: no speed, sleep, bookmark or stop (they are on the page)', !['speed', 'sleep', 'bookmark', 'stop'].some(id => menuIds.includes(id)), menuIds.join(','));
        check('player menu: go to book, more by the author, edit for admins', ['book', 'author', 'edit'].every(id => menuIds.includes(id)), menuIds.join(','));
        w.history.back();
        await wait(250);
        check('player menu closes with Back, player stays', !doc.querySelector('.abp-menu') && !!doc.querySelector('.abp-player'));

        // stop: jellyfin-web's Stop, on this device (its playbackManager), which empties the player
        player.querySelector('[data-act="stop"]').click();
        await wait(50);
        const last = pm.stops[pm.stops.length - 1];
        check('stop: Jellyfin\'s Stop on this device, not through the server', pm.stopCalls === 1 && !hub.item() && last && !last.nextItem
            && !calls.some(c => c.path === 'Audiobooks/Control'), pm.stopCalls + ' ' + JSON.stringify(calls.filter(c => c.path === 'Audiobooks/Control')));

        // Stopped. Leaving Now Playing is Jellyfin's job; DogEar's player steps back itself only when one of Jellyfin's
        // own stop handlers failed (as on phones). None did here: no back step of its own.
        await wait(1700);
        check('after the stop: no back step of its own', w.location.hash.startsWith('#/queue'), w.location.hash);
        w.history.back();
        await wait(200);
        const nat = nativeBarOpens(doc), before = nat.n;
        tapBar(doc);
        await wait(50);
        check('after stop the bar is Jellyfin\'s again', nat.n === before + 1 && !doc.querySelector('.nowPlayingBarInfoContainer').title);
        w.close();
    }

    // ---------------- the player's play button pauses and plays through DogEar's player, as Jellyfin's own controls do
    {
        const { w, doc, pm, hub, media } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        const asked = [], played = [];
        ['pause', 'unpause'].forEach(m => { const f = hub.player[m]; hub.player[m] = function () { asked.push(m); return f.apply(this, arguments); }; });
        const unpause = pm.unpause;
        pm.unpause = function () { played.push('pm'); return unpause.apply(this, arguments); };
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        button().click();
        check('play button: pauses through the player', asked.join() === 'pause' && a.paused, asked);
        await wait(50);
        button().click();
        check('play button: plays through the player', asked.join() === 'pause,unpause' && !a.paused, asked);
        await wait(50);
        button().click();
        await wait(50);
        media.playRejects = 'NotAllowedError'; // the browser refuses it (no tap of late)
        button().click();
        await wait(50);
        check('play button: a refused play stays with the player (it logs it), not sent on to Jellyfin again', asked.join() === 'pause,unpause,pause,unpause'
            && played.length === 0 && a.paused, { asked, played });
        w.close();
    }

    // ---------------- Resume on Now Playing with a page of DogEar's over the player (Go to book): the player on top
    // again, the page closed with its history entry, as Back would (the page stayed, and only Back reached the player)
    {
        const { w, doc } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="more"]').click();
        await wait(50);
        await pick(doc, 'book');
        await wait(300);
        const player = doc.querySelector('.abp-player');
        const covered = !!doc.querySelector('.abp-book:not(.hide)') && player.classList.contains('hide');
        doc.querySelector('.abp-book [data-act="resume"]').click();
        await wait(300);
        const chain = ((w.history.state || {}).usr || {}).abp || [];
        check('Resume on the book page over the player: the player on top again, the page closed with its history entry', covered
            && !doc.querySelector('.abp-book') && !player.classList.contains('hide') && w.location.hash.startsWith('#/queue') && chain.length === 0,
        { covered, book: !!doc.querySelector('.abp-book'), hidden: player.classList.contains('hide'), hash: w.location.hash, chain: chain.length });
        w.close();
    }

    // ---------------- multi-file book: crossing files, chapter list, transcoding seek
    {
        const { w, calls, doc, pmOptions } = await setup('#/home');
        const a = await addAudio(w, multiFiles[1].ItemId, 10); // 10 s into part 2
        await wait(1300);
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        check('multi chapter label', player.querySelector('.abp-chapter-name').textContent.includes('Part 2'));
        pmOptions.delay = 400; // jellyfin-web takes its time to switch files (it asks the server how to stream each)
        player.querySelector('[data-act="back"]').click();
        await wait(50);
        const cross = calls.find(c => c.path === 'Audiobooks/Books/book2/Play');
        check('skip back across file -> Play bookPositionTicks', cross && Number(cross.query.bookPositionTicks) === (5 * 60 + 10 - 30) * TICKS, JSON.stringify(cross));

        // Next while that switch is on its way: from the place it goes to (part 1), not the file being left.
        player.querySelector('[data-act="next"]').click();
        await wait(50);
        const nextFile = calls.filter(c => c.path === 'Audiobooks/Books/book2/Play').pop();
        check('next chapter in next file -> Play chapterIndex, from the planned place', nextFile && nextFile.query.chapterIndex === '1', JSON.stringify(nextFile));

        // the chapters, listed like Now Playing's queue
        await wait(1100);
        const list = player.querySelector('.abp-chapter-list.nowPlayingPlaylist');
        check('chapter list lists 3', list && list.querySelectorAll('.listItem[data-chapter]').length === 3);
        check('while the player switches files, the planned place shows, not the file being left', !!list.querySelector('.abp-current[data-chapter="0"]'));
        await wait(1500); // the switch lands (the fake server's plan starts at file 1)
        check('the switch lands: the first file plays', w.__dogearPlayer.item().Id === multiFiles[0].ItemId, w.__dogearPlayer.item().Id);
        playTo(w, a, 3);
        await wait(1300);
        const landed = player.querySelector('.abp-chapter-list');
        check('current chapter marked with Jellyfin\'s equalizer', !!landed.querySelector('.abp-current[data-chapter="0"] .playlistIndexIndicatorImage'));
        w.close();
    }

    // ---------------- a skip while a start in another file is on its way, the server still working out where: from the
    // place it goes to, and a new start (the old stream, still playing, isn't where the book goes)
    {
        const { w, calls, doc, pmOptions, pm } = await setup('#/home', { __play: (plan, q) => new Promise(resolve => setTimeout(() => resolve(q.bookPositionTicks == null ? plan
            : Object.assign(plan, { StartIndex: Math.floor(q.bookPositionTicks / (5 * MIN)), StartPositionTicks: q.bookPositionTicks % (5 * MIN) })), 300)) });
        const a = await addAudio(w, multiFiles[1].ItemId, 10); // 10 s into part 2
        const starts = recordPlays(pm);
        await wait(1300);
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        pmOptions.delay = 400; // jellyfin-web takes its time to switch files
        player.querySelector('[data-act="back"]').click(); // to 4:40 in part 1
        await wait(50);
        player.querySelector('[data-act="back"]').click(); // and 30 s before that
        await wait(50);
        const plays = calls.filter(c => c.path === 'Audiobooks/Books/book2/Play').map(c => Number(c.query.bookPositionTicks) / TICKS);
        check('a skip while a start is on its way: a new start, from where that one goes', plays.join() === '280,250' && a.currentTime === 10, { plays, t: a.currentTime });
        await wait(400); // the server's answers, before the page goes
        check('...: the start it replaced isn\'t played when the server answers it, only the newer one', starts.length === 1
            && starts[0].startIndex === 0 && starts[0].startPositionTicks === 250 * TICKS, starts.map(o => o.startIndex + ':' + o.startPositionTicks / TICKS));
        w.close();
    }

    // ---------------- a start the server refuses or fails (a skip into another file), the place it was going to
    // shown meanwhile (the element's next second, while the server is asked): where the book is shows again at once
    for (const [how, answer] of [['refuses', plan => Object.assign(plan, { Error: 'busy' })], ['fails', REFUSED]]) {
        const { w, doc } = await setup('#/home', { __play: plan => wait(300).then(() => answer(plan)) });
        const a = await addAudio(w, multiFiles[1].ItemId, 10); // 10 s into part 2
        await wait(1300);
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        const chapter = () => player.querySelector('.abp-chapter-name').textContent;
        const before = chapter();
        player.querySelector('[data-act="back"]').click(); // to 4:40 in part 1: the server works out where
        playTo(w, a, 11);
        await wait(50);
        const during = chapter();
        await wait(450); // the server's answer comes at 300 ms
        check(`a start the server ${how}: where the book is shows again at once`, /Part 2/.test(before) && /Part 1/.test(during) && /Part 2/.test(chapter()), [before, during, chapter()].join(' | '));
        w.close();
    }

    // A Stop while a start is on its way: that start doesn't play, whether the server hasn't answered it yet (its plan
    // isn't played) or jellyfin-web is already on its way to the file (it plays what it was asked even after a Stop: the
    // player refuses it), and whether the Stop is DogEar's or Jellyfin's own (its now-playing bar, the Android
    // notification, a remote: playbackManager.stop).
    const startsOf = (pm, id) => pm.reports.filter(r => r.kind === 'start' && r.ItemId === id).length;
    for (const whose of ['DogEar\'s', 'Jellyfin\'s']) {
        const { w, doc } = await setup('#/home', { __play: (plan, q) => new Promise(resolve => setTimeout(() => resolve(Object.assign(plan,
            { StartIndex: Math.floor(q.bookPositionTicks / (5 * MIN)), StartPositionTicks: q.bookPositionTicks % (5 * MIN) })), 300)) });
        const { pm } = w.__t;
        await addAudio(w, multiFiles[1].ItemId, 10); // 10 s into part 2
        const starts = recordPlays(pm);
        await wait(1300);
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        player.querySelector('[data-act="back"]').click(); // to 4:40 in part 1: the server works out where
        await wait(50);
        if (whose === 'DogEar\'s') {
            player.querySelector('[data-act="stop"]').click();
        } else {
            pm.stop();
        }
        await wait(500);
        check(`${whose} Stop before the server answered a start: its plan isn't played`, starts.length === 0 && pm.stopCalls === 1 && !w.__t.hub.item(), starts.length);
        w.close();
    }
    for (const [whose, when] of [['DogEar\'s', 'before Jellyfin stops the file playing'], ['Jellyfin\'s', 'before Jellyfin stops the file playing'],
        ['Jellyfin\'s', 'while the file\'s PlaybackInfo is on its way']]) {
        const { w, doc, pm, pmOptions, hub, calls, deps } = await setup('#/home');
        await addAudio(w, multiFiles[1].ItemId, 10);
        const starts = recordPlays(pm);
        await wait(1300);
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        const bar = () => doc.querySelector('.nowPlayingBarInfoContainer').title;
        const held = when.startsWith('while');
        const release = held ? gateNext(deps, multiFiles[0].ItemId) : null;
        pmOptions.delay = held ? 0 : 400; // jellyfin-web fetching the item and checking the network, or waiting for the server's word on how to stream the file
        player.querySelector('[data-act="back"]').click();
        await waitFor(() => starts.length === 1 && (!held || pm.stops.length === 1));
        const onItsWay = starts.length === 1 && (held ? !hub.item() && pm.stops[0].nextItem.Id === multiFiles[0].ItemId : hub.item().Id === multiFiles[1].ItemId);
        if (whose === 'DogEar\'s') {
            player.querySelector('[data-act="stop"]').click();
        } else {
            pm.stop();
        }
        await wait(50);
        if (release) {
            release();
        }
        await wait(1500); // the file arrives (jellyfin-web's round trips: its play, its checks, then the server's PlaybackInfo)
        check(`${whose} Stop while jellyfin-web is on its way to a start's file (${when}): not played, the book stopped`, onItsWay && pm.stopCalls === 1 && !hub.item()
            && pm.getCurrentPlayer() === null && pm.streamInfos.length === 2 && startsOf(pm, multiFiles[0].ItemId) === 0 && !bar(),
        { onItsWay, stops: pm.stopCalls, item: hub.item() && hub.item().Id, streams: pm.streamInfos.length, bar: bar() });
        if (held) {
            await wait(8000); // past the 8 s DogEar gives a start to reach the player
            check('...: and not sent again, stopped', calls.filter(c => c.path === 'Audiobooks/Books/book2/Play').length === 1 && !hub.item() && starts.length === 1);
        }
        w.close();
    }

    for (const setBack of [false, true]) {
        // The book's end asks no Stop once Jellyfin has stopped at the end of its last file: a start into the book still
        // on its way then (a chapter picked just before) is dropped, and stopped as it lands. Also with the device's clock
        // set back in between (a TV or phone correcting its time): the drop isn't taken as long ago.
        const { w, doc, pm, pmOptions, hub, calls } = await setup('#/home');
        const a = await addAudio(w, multiFiles[2].ItemId, 4 * 60 + 50); // 4:50 into part 3, the last
        await wait(1300);
        await openQueue(w);
        pmOptions.delay = 400; // jellyfin-web on its way to the file
        doc.querySelector('.abp-player .abp-chapter-list [data-chapter="0"]').click();
        await waitFor(() => pm.streamInfos.length === 1 && calls.some(c => c.path === 'Audiobooks/Books/book2/Play'));
        await wait(50);
        const realNow = w.Date.now.bind(w.Date);
        if (setBack) { // as Jellyfin stops, once DogEar has heard it (its listener is ahead of this one)
            w.Events.on(pm, 'playbackstop', () => { w.Date.now = () => realNow() - 600000; });
        }
        w.__t.media.finish(a); // part 3 ends: Jellyfin stops, nothing next, and the book has ended
        await waitFor(() => pm.stopCalls === 1, 3000);
        await wait(300);
        w.Date.now = realNow;
        check(`the book's end while a start into it is on its way${setBack ? ', the clock set back since' : ''}: the start stopped as it lands`,
            pm.stopCalls === 1 && !hub.item() && pm.getCurrentPlayer() === null
            && calls.some(c => c.path === 'Audiobooks/Books/book2/Finished'), { stops: pm.stopCalls, item: hub.item() && hub.item().Id });
        w.close();
    }
    {
        // DogEar's Stop while jellyfin-web is on its way to a start's file, then the device's clock set back: that file
        // played again through Jellyfin (its queue, say) well after the 20 s a dropped start can take isn't stopped
        const { w, doc, pm, pmOptions, hub } = await setup('#/home');
        await addAudio(w, multiFiles[1].ItemId, 10);
        const starts = recordPlays(pm);
        await wait(1300);
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        pmOptions.delay = 400; // jellyfin-web on its way to the file
        player.querySelector('[data-act="back"]').click(); // to 4:40 in part 1
        await waitFor(() => starts.length === 1);
        player.querySelector('[data-act="stop"]').click();
        await wait(1500); // the file arrives, and isn't played
        const realNow = w.Date.now.bind(w.Date), realPerf = w.performance.now.bind(w.performance);
        w.Date.now = () => realNow() - 600000 + 30000; // set back 10 minutes, then 30 s on
        w.performance.now = () => realPerf() + 30000;
        pmOptions.delay = 0;
        await addAudio(w, multiFiles[0].ItemId, 0);
        await wait(300);
        w.Date.now = realNow;
        check('a Stop while a start is on its way, the clock set back, its file played again 30 s on: not stopped',
            starts.length === 2 && pm.stopCalls === 1 && !!hub.item() && hub.item().Id === multiFiles[0].ItemId, { stops: pm.stopCalls, item: hub.item() && hub.item().Id });
        w.close();
    }
    {
        // ... and the phone asleep for an hour since (locked: the page's performance.now stands still while Date.now
        // moves on), that file then played again through Jellyfin: not stopped
        const { w, doc, pm, pmOptions, hub } = await setup('#/home');
        await addAudio(w, multiFiles[1].ItemId, 10);
        const starts = recordPlays(pm);
        await wait(1300);
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        pmOptions.delay = 400; // jellyfin-web on its way to the file
        player.querySelector('[data-act="back"]').click(); // to 4:40 in part 1
        await waitFor(() => starts.length === 1);
        player.querySelector('[data-act="stop"]').click();
        await wait(1500); // the file arrives, and isn't played
        const realNow = w.Date.now.bind(w.Date), realPerf = w.performance.now.bind(w.performance), perfAt = realPerf();
        w.Date.now = () => realNow() + 3600000;
        w.performance.now = () => perfAt + 1000;
        pmOptions.delay = 0;
        await addAudio(w, multiFiles[0].ItemId, 0);
        await wait(300);
        w.Date.now = realNow;
        w.performance.now = realPerf;
        check('a Stop while a start is on its way, the phone asleep for an hour, its file played again: not stopped',
            starts.length === 2 && pm.stopCalls === 1 && !!hub.item() && hub.item().Id === multiFiles[0].ItemId, { stops: pm.stopCalls, item: hub.item() && hub.item().Id });
        w.close();
    }

    {
        // transcoded stream (started at 12:00): where it is comes from the player, a seek is a new stream from there
        const { w, calls, doc, pm } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60, { method: 'Transcode' });
        await wait(1300);
        await openQueue(w); // the open player shows each second of the stream as it plays (timeupdate)
        playTo(w, a, 30); // the stream's clock starts at 0: 30 s into it
        await wait(300);
        const player = doc.querySelector('.abp-player');
        check('transcode: the place in the file', player.querySelector('.abp-t-el').textContent === '2:30', player.querySelector('.abp-t-el').textContent);
        player.querySelector('[data-act="fwd"]').click();
        await wait(50);
        const change = pm.changes[0];
        check('transcoded seek: a new stream from there, through Jellyfin on this device', pm.changes.length === 1 && change.ticks === (12 * 60 + 30 + 30) * TICKS
            && !calls.some(c => c.path === 'Audiobooks/Control'), JSON.stringify(pm.changes.map(c => c.ticks)));
        w.close();
    }

    // ---------------- detail page buttons
    {
        const { w, calls, doc } = await setup('#/details?id=detailitem&serverId=s', { __cfg: { OpenLibrariesInBrowser: false } });
        await wait(600);
        const btn = doc.querySelector('.mainDetailButtons .abp-detail-btn');
        check('detail listen button (Jellyfin\'s round button)', btn && btn.title.includes('Listen') && btn.classList.contains('detailButton'));
        check('detail chapters button', doc.querySelectorAll('.mainDetailButtons .abp-detail-btn').length === 2);
        check('detail buttons need only the book card (no chapter list)', !calls.some(c => c.path === 'Audiobooks/Books/book2'));
        btn.click();
        await wait(100);
        check('detail listen plays book', calls.some(c => c.path === 'Audiobooks/Books/book2/Play'));

        // a non-audiobook page gets nothing
        w.location.hash = '#/details?id=movie1';
        await wait(500);
        check('no buttons for other items', doc.querySelectorAll('.mainDetailButtons .abp-detail-btn').length === 0);
        w.close();
    }
    {
        // an hour's listening while Jellyfin's page stays: the button says Resume (asked again after Jellyfin's word of a
        // change, every 30 s at most), and the buttons stay in place meanwhile
        const subs = [];
        const { w, calls, doc, routes } = await setup('#/details?id=detailitem&serverId=s', { __cfg: { OpenLibrariesInBrowser: false },
            __api: () => ({ subscribe: (types, fn) => { subs.push({ types, fn }); return () => {}; } }) });
        await wait(600);
        const buttons = () => [...doc.querySelectorAll('.mainDetailButtons .abp-detail-btn')], title = () => (buttons()[0] || {}).title;
        const asks = () => calls.filter(c => c.path === 'Audiobooks/Resolve/detailitem').length;
        const changed = () => subs.forEach(s => s.types.includes('UserDataChanged') && s.fn({}, { MessageType: 'UserDataChanged' }));
        const first = buttons()[0], before = title();
        routes['Audiobooks/Resolve/detailitem'] = Object.assign({}, multi.Book, { Progress: { IsStarted: true, IsFinished: false, Percent: 40, BookPositionTicks: 6 * MIN, RemainingTicks: 9 * MIN } });
        for (let i = 0; i < 12; i++) { // Jellyfin's word every 2 s as it plays
            changed();
            await wait(2000);
        }
        const early = asks();
        for (let i = 0; i < 6; i++) {
            changed();
            await wait(2000);
        }
        check('Jellyfin\'s book page left open while the book is heard: Listen becomes Resume, asked once in 30 s', /Listen/.test(before) && /Resume/.test(title())
            && early === 1 && asks() === 2 && buttons().length === 2 && buttons()[0] === first, { before, after: title(), early, asks: asks(), buttons: buttons().length });
        delete routes['Audiobooks/Resolve/detailitem'];
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => (/Resolve/.test(url) ? REFUSED() : getJSON(url));
        changed();
        await wait(32000);
        check('... the server not answering then: the buttons stay', buttons().length === 2 && /Resume/.test(title()), { title: title() });
        w.close();
    }
    {
        // with the plugin's pages on, Jellyfin's page of a book is the plugin's: no lookups for buttons
        const { w, calls, doc } = await setup('#/details?id=detailitem&serverId=s');
        await wait(600);
        check('plugin pages on: no detail buttons, no lookup', !doc.querySelector('.abp-detail-btn') && !calls.some(c => c.path === 'Audiobooks/Resolve/detailitem'));
        w.close();
    }
    {
        // the page Jellyfin keeps hidden under the one showing (viewContainer.js adds 'hide') gets no buttons: they go on
        // the page showing
        const { w, doc } = await setup('#/details?id=detailitem&serverId=s', {
            __cfg: { OpenLibrariesInBrowser: false },
            __before: d => {
                const page = d.querySelector('.itemDetailPage'), kept = page.cloneNode(true);
                kept.classList.add('hide', 'kept');
                page.parentNode.insertBefore(kept, page);
            }
        });
        await wait(600);
        check('detail buttons on the page showing, not on the hidden one', doc.querySelectorAll('.itemDetailPage:not(.hide) .abp-detail-btn').length === 2
            && !doc.querySelector('.kept .abp-detail-btn'), doc.querySelectorAll('.abp-detail-btn').length);
        w.close();
    }
    {
        // Jellyfin's detail page of something that isn't a book: the checks on each DOM change and each second ask the
        // browser for no layout
        const { w, doc } = await setup('#/details?id=movie1&serverId=s', { __cfg: { OpenLibrariesInBrowser: false } });
        await wait(300);
        w.__layoutReads = 0;
        doc.body.appendChild(doc.createElement('div'));
        await wait(1100); // the DOM change's check, and a run of the 1 s timer
        check('not a book\'s detail page: no layout read on DOM changes or the timer', w.__layoutReads === 0, w.__layoutReads);
        w.close();
    }

    // ---------------- a hidden page (a locked phone, a tab in the background), nothing playing: the 1 s timer does nothing
    // (root CLAUDE.md, "Scripts every device loads"), and starts again once the page shows
    {
        const { w, doc } = await setup('#/home');
        await wait(1100);
        setHidden(doc, true);
        // What the timer asks for first (start()'s user check, which the page's showing asks for too), and its
        // watchFavorites, which only the timer, the page's showing and a DOM change ask for (detailButtons' lookup needs
        // a detail page).
        const asked = countCalls(w.ApiClient, 'getCurrentUserId'), favorites = favoritesLookups(doc);
        await wait(1200);
        check('hidden page, nothing playing: the 1 s timer does nothing', asked() === 0 && favorites() === 0, asked() + ' ' + favorites());
        setHidden(doc, false);
        await waitFor(() => favorites() > 0, 1500); // the page's showing
        await wait(100);
        const caughtUp = favorites();
        await wait(1100);
        check('shown again: the timer runs again', favorites() > caughtUp, caughtUp + ' ' + favorites());
        w.close();
    }

    // ---------------- ... a check of the page that throws as it shows (another script's broken DOM): the player still
    // looked at
    {
        const { w, doc } = await setup('#/home');
        await wait(1100);
        setHidden(doc, true);
        await wait(100);
        let looks = 0; // each look asks for the browser's media session first (hookMediaControls)
        Object.defineProperty(w.navigator, 'mediaSession', { get: () => { looks++; return undefined; }, configurable: true });
        const restoreFavorites = failFavorites(doc);
        setHidden(doc, false);
        await wait(100);
        restoreFavorites();
        check('shown again, a check of the page throwing: the player still looked at', looks > 0, looks);
        w.close();
    }

    // ---------------- ... Jellyfin controlling a device DogEar can't (a Chromecast, so each second looks for one it can),
    // that look throwing (another plugin's wrapper of playbackManager): the page's checks after it still run each second
    {
        const { w, doc, pm } = await setup('#/home');
        pm.setActivePlayer({ isLocalPlayer: false, name: 'Chromecast', id: 'chromecast' }, { id: 'cc', name: 'Chromecast', deviceName: 'Chromecast', supportedCommands: [] });
        await wait(1100);
        let fails = 2;
        const getPlayerInfo = pm.getPlayerInfo;
        pm.getPlayerInfo = function () {
            if (fails-- > 0) {
                throw new Error('a wrapper failed');
            }
            return getPlayerInfo.apply(this, arguments);
        };
        const favorites = favoritesLookups(doc);
        await wait(2200);
        check('a look for a device that throws: the page\'s checks still run each second', favorites() >= 2, favorites());
        w.close();
    }

    // ---------------- a check of the page that throws at each DOM change (another script's broken DOM, here the
    // Favorites tab's), an error or a value with no text (no prototype): the checks after it still run (the stop button
    // put back as Jellyfin redraws its bar)
    for (const [kind, thrown] of [['an error', undefined], ['a value with no text', () => Object.create(null)]]) {
        const { w, doc } = await setup('#/home');
        await wait(1100);
        const restoreFavorites = failFavorites(doc, thrown);
        doc.querySelector('.nowPlayingBarRight .abp-native-stop').remove();
        await wait(150); // the DOM change's check (which only that check puts back)
        const back = !!doc.querySelector('.nowPlayingBarRight .abp-native-stop');
        restoreFavorites();
        check(`a check of the page throwing ${kind} at each DOM change: the checks after it still run`, back);
        w.close();
    }

    // ---------------- ... the home rows put back in the DOM change that took them off (Jellyfin rebuilding its home),
    // and that throwing (another script's wrapper of the home's container): the page's checks still run after that
    // change (the stop button, taken off in it too, put back)
    {
        const { w, doc } = await setup('#/home');
        await wait(1100);
        const container = doc.querySelector('.homeSectionsContainer');
        container.insertBefore = function (node) {
            if (node.classList && node.classList.contains('abp-shelf')) {
                throw new Error('a wrapper failed');
            }
            return w.Node.prototype.insertBefore.apply(this, arguments);
        };
        doc.querySelector('.nowPlayingBarRight .abp-native-stop').remove();
        container.innerHTML = HOME_SLOTS;
        await wait(150); // the DOM change's check (which only that check puts back)
        const back = !!doc.querySelector('.nowPlayingBarRight .abp-native-stop');
        delete container.insertBefore;
        check('the home rows put back throwing at a DOM change: the page\'s checks still run after it', back);
        w.close();
    }

    // ---------------- a step of the 1 s timer that throws each second: the steps after it still run each second. The
    // Android app's hooks (another plugin's wrapper of NavigationHelper.goBack), then the Favorites tab's lookup
    // (another script's broken DOM): the Favorites tab still looked at, then the rows' fallback poll still asked for
    {
        const { w, doc, calls } = await setup('#/home');
        await wait(1100);
        w.NavigationHelper = { get goBack() { throw new Error('a wrapper failed'); } };
        const favorites = favoritesLookups(doc); // which only the timer, the page's showing and a DOM change ask for
        await wait(2200);
        check('the 1 s timer, the Android app\'s hooks throwing: the Favorites tab still looked at each second', favorites() >= 2, favorites());
        delete w.NavigationHelper;
        const restoreFavorites = failFavorites(doc);
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() + 301000; // past the poll's 5 minutes (with the connection open)
        const homeAsks = () => calls.filter(c => c.path === 'Audiobooks/Home').length, asked = homeAsks();
        await wait(1200);
        restoreFavorites();
        check('... the Favorites tab throwing: the rows\' fallback poll still asked for', homeAsks() > asked, asked + ' ' + homeAsks());
        w.close();
    }

    // ---------------- the Android app's hooks throwing from the start (another plugin's wrapper of
    // NavigationHelper.goBack): the home rows still come as the settings arrive (their route), and DogEar's player and
    // its menus still open
    {
        const { w, doc } = await setup('#/home', { __before: d => { d.defaultView.NavigationHelper = { get goBack() { throw new Error('a wrapper failed'); } }; } });
        await wait(1100);
        const rows = doc.querySelectorAll('.abp-shelf').length;
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await openQueue(w);
        const sleep = doc.querySelector('.abp-player [data-act="sleep"]');
        if (sleep) {
            sleep.click();
            await wait(20);
        }
        const menu = !!doc.querySelector('.abp-menu');
        check('the Android app\'s hooks throwing from the start: the home rows, DogEar\'s player and its menus still there', rows > 0 && !!sleep && menu,
            { rows, player: !!sleep, menu });
        w.close();
    }

    // ---------------- a step that throws as the settings come: the steps after it still run. <head> refusing the stop
    // button's style (another script's wrapper of appendChild): Jellyfin's own Continue Listening still hidden, live
    // updates and the remote's messages still subscribed, the home rows up at once (their route, before the 1 s timer)
    {
        const subs = [];
        const { w, doc } = await setup('#/home', {
            __api: () => ({ subscribe: (types, fn) => { subs.push({ types, fn }); return () => {}; } }),
            __before: d => {
                const appendChild = d.head.appendChild;
                d.head.appendChild = function (node) {
                    if (node && node.id === 'abp-stop-css') {
                        throw new Error('a wrapper failed');
                    }
                    return appendChild.apply(this, arguments);
                };
            }
        });
        const after = {
            rowsCss: !!doc.getElementById('abp-native-rows-css'),
            live: subs.some(s => s.types.includes('UserDataChanged')),
            remote: subs.some(s => s.types.includes('GeneralCommand')),
            rows: !!doc.querySelector('.abp-shelf-cl .abp-card')
        };
        check('the stop button\'s style throwing as the settings come: the steps after it still run', after.rowsCss && after.live && after.remote && after.rows,
            after);
        w.close();
    }
    {
        // ... jellyfin-web's Events refusing the connection's listener (watchEnvironment's, which logs its opening):
        // the home rows still up at once
        const { w, doc } = await setup('#/home', { __before: refusingListener('websocketopen') });
        const rows = !!doc.querySelector('.abp-shelf-cl .abp-card');
        check('... Events refusing the connection\'s listener as the settings come: the home rows still up at once', rows);
        w.close();
    }
    {
        // ... the page's take-over throwing as the settings come (its first read of them; another script's wrapper of
        // the answer failing): the home rows still up at once (the route, a step of its own)
        let threw = 0;
        const { w, doc } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getJSON = url => (!/Client\/Config/.test(url) ? getJSON(url) : getJSON(url).then(conf => {
                const open = conf.OpenLibrariesInBrowser;
                return Object.defineProperty(conf, 'OpenLibrariesInBrowser', { get: () => {
                    if (!threw++) {
                        throw new Error('a wrapper failed');
                    }
                    return open;
                } });
            }));
        } });
        const rows = !!doc.querySelector('.abp-shelf-cl .abp-card');
        check('... the take-over throwing as the settings come: the home rows still up at once', threw > 0 && rows, { threw, rows });
        w.close();
    }

    // ---------------- a dialog of DogEar's that throws as a page change closes it (another script's broken DOM): the page
    // change's route still runs (the home rows asked for again on the way home)
    {
        const { w, doc, calls } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="sleep"]').click();
        await wait(20);
        const backdrop = [...doc.querySelectorAll('.dialogBackdrop')].pop();
        Object.defineProperty(backdrop, 'classList', { get() { throw new Error('a wrapper failed'); } });
        await wait(3100); // the rows fetched more than 3 s ago: the home's route asks again
        const homeAsks = () => calls.filter(c => c.path === 'Audiobooks/Home').length, asked = homeAsks();
        const container = [...doc.querySelectorAll('.dialogContainer')].pop();
        w.location.hash = '#/home';
        await wait(300);
        check('a dialog throwing as a page change closes it: the page change\'s route still runs (the home rows asked for)', homeAsks() > asked, asked + ' ' + homeAsks());
        check('... and the dialog gone from the page all the same', !backdrop.isConnected && !container.isConnected);
        w.close();
    }

    // ---------------- a dialog of DogEar's that throws as jellyfin-web adds an entry of its own at the same page (the
    // header's Home on the home page): jellyfin-web's pushState comes back, and the dialog goes all the same
    {
        const { w, doc } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="sleep"]').click();
        await wait(20);
        const backdrop = [...doc.querySelectorAll('.dialogBackdrop')].pop(), container = [...doc.querySelectorAll('.dialogContainer')].pop();
        Object.defineProperty(backdrop, 'classList', { get() { throw new Error('a wrapper failed'); } });
        let escaped = null;
        try {
            w.history.pushState({}, '', w.location.href);
        } catch (e) {
            escaped = e;
        }
        await wait(200);
        check('a dialog throwing as jellyfin-web adds an entry at the same page: its pushState comes back, the dialog gone',
            escaped === null && !backdrop.isConnected && !container.isConnected, String(escaped));
        w.close();
    }

    // ---------------- a menu of DogEar's whose closing animation throws, and whose backdrop's removal throws (another
    // script's broken DOM): what was picked still counts (the sleep timer set), and the menu goes
    {
        const { w, doc } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="sleep"]').click();
        await wait(20);
        const backdrop = [...doc.querySelectorAll('.dialogBackdrop')].pop(), container = [...doc.querySelectorAll('.dialogContainer')].pop();
        Object.defineProperty(backdrop, 'classList', { get() { throw new Error('a wrapper failed'); } });
        backdrop.remove = () => { throw new Error('a wrapper failed'); };
        await pick(doc, '30');
        await wait(200);
        const label = doc.querySelector('.abp-player .abp-sleep-label');
        check('a menu whose closing animation throws: what was picked counts (the sleep timer set)', !!label && /^(30:00|29:5\d)$/.test(label.textContent), label && label.textContent);
        check('... and, its backdrop\'s removal throwing too, the menu gone from the page all the same', !container.isConnected);
        w.close();
    }

    // ---------------- the now-playing bar's check throwing (another script's wrapper of the bar's title): a page change's
    // route runs the rest (the home rows asked for again on the way home)
    {
        const { w, doc, calls } = await setup('#/home');
        await wait(3200); // the rows fetched more than 3 s ago: the home's route asks again
        const info = doc.querySelector('.nowPlayingBarInfoContainer');
        Object.defineProperty(info, 'title', { get() { throw new Error('a wrapper failed'); }, set() { throw new Error('a wrapper failed'); }, configurable: true });
        w.location.hash = '#/movies';
        await wait(200);
        const homeAsks = () => calls.filter(c => c.path === 'Audiobooks/Home').length, asked = homeAsks();
        w.location.hash = '#/home';
        await wait(300);
        delete info.title;
        check('the bar\'s check throwing: a page change\'s route runs the rest (the home rows asked for)', homeAsks() > asked, asked + ' ' + homeAsks());
        w.close();
    }

    // ---------------- ... and as the player shows the book's progress: the player still follows it
    {
        const { w, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        const info = doc.querySelector('.nowPlayingBarInfoContainer');
        Object.defineProperty(info, 'title', { get() { throw new Error('a wrapper failed'); }, set() { throw new Error('a wrapper failed'); }, configurable: true });
        playTo(w, a, 15 * 60); // 5 min into chapter 2
        await wait(1100);
        const elapsed = doc.querySelector('.abp-player .abp-t-el').textContent;
        delete info.title;
        check('the bar\'s check throwing as the player shows the book: the player still follows it', elapsed === '5:00', elapsed);
        w.close();
    }

    // ---------------- a page hidden from its start (the Android app opened in the background), its first ask for the
    // settings refused: they are asked for again, and a book played there (Play from another device) is followed
    {
        const config = refusingConfig();
        const { w, doc } = await setup('#/home', { __before: config.before });
        await waitFor(() => config.asks === 2, 2500); // asked again once a second has passed
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        const bar = () => doc.querySelector('.nowPlayingBarInfoContainer').title;
        await waitFor(() => bar() === 'Open the audiobook player');
        check('hidden from its start, settings refused once: asked again, and the book playing is followed', config.asks === 2 && bar() === 'Open the audiobook player', config.asks + ' ' + bar());
        w.close();
    }

    // ---------------- ... and a book already playing there before they were asked for again (Play from another device):
    // followed once they come, though its events came before them
    {
        const config = refusingConfig();
        const { w, doc } = await setup('#/home', { __before: config.before });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        const bar = () => doc.querySelector('.nowPlayingBarInfoContainer').title;
        const before = config.asks;
        await waitFor(() => bar() === 'Open the audiobook player', 4000);
        check('hidden from its start, settings refused once, a book playing before they come: followed once they do', before === 1 && config.asks === 2 && bar() === 'Open the audiobook player', before + ' ' + config.asks + ' ' + bar());
        w.close();
    }
    {
        // The same, with an error from Jellyfin's player as they come (another script's wrapper of getCurrentPlayer
        // failing once, say): the book is still followed.
        let asks = 0, answered = false, threw = false;
        const { w, doc, pm } = await setup('#/home', { __before: d => {
            setHidden(d, true);
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getJSON = url => (!/Client\/Config/.test(url) ? getJSON(url)
                : ++asks === 1 ? REFUSED() : getJSON(url).then(conf => { answered = true; return conf; }));
        } });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        const getCurrentPlayer = pm.getCurrentPlayer;
        pm.getCurrentPlayer = function () {
            if (answered && !threw) {
                threw = true;
                throw new Error('a wrapper failed');
            }
            return getCurrentPlayer.apply(this, arguments);
        };
        const bar = () => doc.querySelector('.nowPlayingBarInfoContainer').title;
        await waitFor(() => bar() === 'Open the audiobook player', 4000);
        check('... an error from Jellyfin\'s player as the settings come: the book is still followed', threw && bar() === 'Open the audiobook player', threw + ' ' + bar());
        w.close();
    }
    {
        // ... or an error on the page as they come (another script's wrapper of getJSON failing for DogEar's rows, asked
        // for as the home page is gone through): the book is still followed, and the error reported.
        let asks = 0, answered = false, threw = false;
        const { w, doc } = await setup('#/home', { __storage: { 'abp.homeRows': '0' }, __before: d => {
            setHidden(d, true);
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getJSON = url => {
                if (/Client\/Config/.test(url)) {
                    return ++asks === 1 ? REFUSED() : getJSON(url).then(conf => { answered = true; return conf; });
                }
                if (answered && !threw && /Audiobooks\/Home/.test(url)) {
                    threw = true;
                    throw new Error('a wrapper failed');
                }
                return getJSON(url);
            };
        } });
        const errors = [];
        w.addEventListener('error', e => errors.push(e.message));
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        const bar = () => doc.querySelector('.nowPlayingBarInfoContainer').title;
        await waitFor(() => bar() === 'Open the audiobook player' && errors.length > 0, 8000);
        check('... an error on the page as the settings come: the book is still followed, and the error reported', threw && bar() === 'Open the audiobook player' && errors.some(m => /a wrapper failed/.test(m)),
            threw + ' ' + bar() + ' ' + JSON.stringify(errors));
        w.close();
    }

    // ---------------- an error in what DogEar does as jellyfin-web makes its player or starts a play stays out of jellyfin-web,
    // which calls its listeners without a catch
    {
        let t = null, refused = null;
        try {
            t = await setup('#/home', { __before: refusingListener('playlistitemadd') });
        } catch (e) {
            refused = e.message;
        }
        const errors = [];
        if (t) {
            t.w.addEventListener('error', e => errors.push(e.message));
            await addAudio(t.w, multiFiles[0].ItemId, 10);
            await waitFor(() => /audiobook player/.test(t.doc.querySelector('.nowPlayingBarInfoContainer').title), 1500);
        }
        const between = t && (t.player._callbacks || {}).unpause;
        check('one of DogEar\'s listeners refused as its player is made: the player is made, the others set', refused === null && !!between && between.length > 0
            && /audiobook player/.test(t.doc.querySelector('.nowPlayingBarInfoContainer').title), { refused, unpause: between && between.length });
        if (t) {
            t.w.close();
        }
    }
    {
        // the start a Stop had dropped, landing all the same (the book's end, above): stopping it fails
        const { w, doc, pm, pmOptions, calls } = await setup('#/home');
        const errors = [];
        w.addEventListener('error', e => errors.push(e.message));
        const a = await addAudio(w, multiFiles[2].ItemId, 4 * 60 + 50);
        await wait(1300);
        await openQueue(w);
        pmOptions.delay = 400;
        doc.querySelector('.abp-player .abp-chapter-list [data-chapter="0"]').click();
        await waitFor(() => pm.streamInfos.length === 1 && calls.some(c => c.path === 'Audiobooks/Books/book2/Play'));
        await wait(50);
        w.__t.media.finish(a);
        await turns();
        let after = 0, threw = 0;
        w.Events.on(pm, 'playbackstart', () => { after++; });
        const now = w.performance.now;
        w.performance.now = function () {
            if (!threw && /stopDropped/.test(new Error().stack)) {
                threw++;
                throw new Error('a wrapper failed');
            }
            return now.apply(w.performance, arguments);
        };
        await waitFor(() => threw && after, 2000);
        await wait(50);
        check('an error as a play starts: jellyfin-web\'s other listeners still hear the start, and it is reported', threw === 1 && after === 1
            && errors.some(m => /a wrapper failed/.test(m)), { threw, after, errors });
        w.close();
    }

    {
        // Pause pressed (the player says so), DogEar's look at it failing
        const { w, hub, player } = await setup('#/home');
        await addAudio(w, multiFiles[0].ItemId, 10);
        await wait(1300);
        const errors = [], element = hub.element;
        w.addEventListener('error', e => errors.push(e.message));
        let after = 0, threw = 0, thrown = null;
        w.Events.on(player, 'pause', () => { after++; });
        hub.element = () => { threw++; hub.element = element; throw new Error('a wrapper failed'); };
        try {
            w.Events.trigger(player, 'pause');
        } catch (e) {
            thrown = e.message;
        }
        await wait(50);
        check('an error as the player says it is paused: the player\'s other listeners still hear it, and it is reported', threw === 1 && thrown === null && after === 1
            && errors.some(m => /a wrapper failed/.test(m)), { threw, thrown, after, errors });
        w.close();
    }

    // ---------------- a request that throws before it goes out (ApiClient's getUrl with no server address yet, another
    // script's wrapper): what waits for its answer isn't left waiting. The settings are asked for again, and the rows come
    {
        let thrown = 0;
        const { w, doc } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getJSON = url => {
                if (/Client\/Config/.test(url) && !thrown++) {
                    throw new Error('serverAddress is yet not set');
                }
                return getJSON(url);
            };
        } });
        await waitFor(() => doc.querySelectorAll('.abp-shelf').length > 0, 3000);
        check('the settings\' request throwing before it goes out: asked for again, and the home rows come', thrown > 1 && doc.querySelectorAll('.abp-shelf').length > 0, thrown);
        w.close();
    }
    {
        // ... the home rows': asked for again on a later way home
        const { w, calls } = await setup('#/home');
        await wait(3200);
        const homeAsks = () => calls.filter(c => c.path === 'Audiobooks/Home').length;
        const api = w.ApiClient, getJSON = api.getJSON;
        let thrown = 0;
        api.getJSON = url => {
            if (/Audiobooks\/Home/.test(url) && !thrown++) {
                throw new Error('serverAddress is yet not set');
            }
            return getJSON(url);
        };
        w.location.hash = '#/movies';
        await wait(200);
        w.location.hash = '#/home';
        await wait(3200); // asked for (it throws), and the 3 s before the rows are asked for again
        const asked = homeAsks();
        w.location.hash = '#/movies';
        await wait(200);
        w.location.hash = '#/home';
        await wait(300);
        check('... the home rows\' request throwing before it goes out: asked for again on a later way home', thrown > 1 && homeAsks() > asked, thrown + ' ' + asked + ' ' + homeAsks());
        w.close();
    }
    // ---------------- the home rows refused (a server restarting): asked for again in 10 s, then 20, 40... up to the poll's
    // 5 minutes, not first at the poll (dogear-rows-failed-wait)
    const refuseHome = state => d => {
        const api = d.defaultView.ApiClient, getJSON = api.getJSON;
        api.getJSON = url => (/Audiobooks\/Home/.test(url) && ++state.asks && state.down ? REFUSED() : getJSON(url));
    };
    {
        const state = { down: true, asks: 0 };
        const { w, doc } = await setup('#/home', { __before: refuseHome(state) });
        await wait(3200);
        const homeAsks = () => state.asks, refused = homeAsks();
        const noRows = doc.querySelectorAll('.abp-shelf').length === 0;
        state.down = false;
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() + 11000;
        await waitFor(() => doc.querySelectorAll('.abp-shelf').length > 0, 1500);
        check('home rows refused on load, then answered: asked again within 10 s, and the rows show', refused >= 1 && noRows && homeAsks() === refused + 1
            && doc.querySelectorAll('.abp-shelf').length > 0, { refused, asks: homeAsks(), noRows });
        w.Date.now = realNow;
        w.close();
    }
    {
        const state = { down: true, asks: 0 };
        const { w } = await setup('#/home', { __before: refuseHome(state) });
        await wait(3200);
        const homeAsks = () => state.asks, first = homeAsks();
        const realNow = w.Date.now.bind(w.Date), counts = [];
        for (const ahead of [11000, 25000, 32000, 60000, 73000]) {
            w.Date.now = () => realNow() + ahead;
            await wait(1200);
            counts.push(homeAsks() - first);
        }
        check('home rows refused each time: asked again after 10 s, then 20 s, then 40 s, not more often', counts.join(',') === '1,1,2,2,3', counts.join(','));
        w.Date.now = realNow;
        w.close();
    }
    {
        // ... the settings' request giving no promise (another script's wrapper of getJSON that doesn't hand its answer
        // on): failed as one that threw, so asked for again, and the home rows come
        let given = 0;
        const { w, doc } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getJSON = url => (/Client\/Config/.test(url) && !given++ ? undefined : getJSON(url));
        } });
        await waitFor(() => doc.querySelectorAll('.abp-shelf').length > 0, 3000);
        check('... the settings\' request giving no promise: asked for again, and the home rows come', given > 1 && doc.querySelectorAll('.abp-shelf').length > 0, given);
        w.close();
    }
    {
        // ... the early home rows' giving a promise of another kind, with no catch (an older library's): taken as one, the
        // settings asked for, and the rows come
        const { w, doc, calls } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getJSON = url => {
                const p = getJSON(url);
                return /Audiobooks\/Home/.test(url) ? { then: (ok, no) => p.then(ok, no) } : p;
            };
        } });
        await waitFor(() => doc.querySelectorAll('.abp-shelf').length > 0, 3000);
        const asked = calls.some(c => c.path === 'Audiobooks/Client/Config');
        check('... the home rows\' request giving a promise with no catch: the settings asked for, and the rows come', asked && doc.querySelectorAll('.abp-shelf').length > 0, asked);
        w.close();
    }

    // ---------------- ... the settings refused every time: asked again after 1, 2, 4 s ..., not each second, and at once
    // when the page shows
    {
        const config = refusingConfig(Infinity);
        const { w, doc } = await setup('#/home', { __before: config.before });
        await wait(4200); // 4.5 s from the first ask: five asks, one a second
        const hiddenAsks = config.asks;
        setHidden(doc, false);
        const shownAsks = config.asks; // read at once: the 1 s timer asks again a turn later
        check('settings refused every time, the page hidden: asked again less and less often (at most 3 asks in 4.5 s)', hiddenAsks <= 3, hiddenAsks);
        check('settings refused every time: asked again at once when the page shows', shownAsks === hiddenAsks + 1, shownAsks - hiddenAsks);
        w.close();
    }
    {
        // On a page that stays shown, where DogEar is seen missing: asked again each second.
        let asks = 0;
        const { w } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getJSON = url => {
                if (/Client\/Config/.test(url)) {
                    asks++;
                    return REFUSED();
                }
                return getJSON(url);
            };
        } });
        await wait(4200);
        check('settings refused every time, the page shown: asked again each second (at least 4 asks in 4 s)', asks >= 4, asks);
        w.close();
    }
    {
        // Refused for 4 s on a shown page, then hidden as the server comes back: asked again after the hidden page's first
        // wait (1 s), not after a backoff the shown page's asks each second built up (16 s and more).
        let asks = 0, refuse = true;
        const { w, doc } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getJSON = url => {
                if (/Client\/Config/.test(url)) {
                    asks++;
                    return refuse ? REFUSED() : getJSON(url);
                }
                return getJSON(url);
            };
        } });
        await wait(4200);
        setHidden(doc, true);
        refuse = false;
        const before = asks;
        await waitFor(() => asks > before, 2500);
        check('settings refused for 4 s on a shown page, then hidden: asked again within 2.5 s', asks > before, asks - before);
        w.close();
    }
    {
        // A hidden page whose clock is set back an hour just after a refusal: no wait outlasts its backoff.
        const config = refusingConfig();
        const { w } = await setup('#/home', { __before: config.before });
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() - 3600000;
        await waitFor(() => config.asks === 2, 2500);
        check('settings refused, the clock set back an hour, the page hidden: asked again', config.asks === 2, config.asks);
        w.close();
    }
    {
        // ... start() throwing at the retry (another script's wrapper of the ApiClient, failing once): the retries go
        // on, the settings asked for again later
        const config = refusingConfig();
        let failed;
        const { w } = await setup('#/home', { __before: d => {
            config.before(d);
            // The next start() once refused: the retry's, a second on (the page hidden: nothing else asks).
            failed = userIdThrowing(d.defaultView.ApiClient, () => config.asks === 1);
        } });
        await waitFor(() => config.asks === 2, 5000); // the retry after it, 2 s on
        check('settings refused, the page hidden, start() throwing at the retry: asked for again later', failed.threw === 1 && config.asks === 2,
            failed.threw + ' ' + config.asks);
        w.close();
    }

    // ---------------- start() throwing at each try (another script's wrapper of the ApiClient, half made): the 50 ms
    // tries still end after 1200 (a minute), as when nobody is signed in, rather than going on, each with an error, for
    // good
    {
        const TRIES = 987654; // the 50 ms timer's id: run by the test, not by the clock
        const tries = { fn: null, cleared: false };
        const { w } = await setup('#/home', { __before: d => {
            const win = d.defaultView, setI = win.setInterval.bind(win), clearI = win.clearInterval.bind(win);
            win.setInterval = (fn, ms, ...args) => {
                if (ms === 50 && !tries.fn) {
                    tries.fn = fn;
                    return TRIES;
                }
                return setI(fn, ms, ...args);
            };
            win.clearInterval = id => {
                if (id === TRIES) {
                    tries.cleared = true;
                    return undefined;
                }
                return clearI(id);
            };
            win.ApiClient.getCurrentUserId = () => { throw new Error('a wrapper failed'); };
            win.addEventListener('error', e => { // a thousand of them, reported a turn later: not printed
                if (/a wrapper failed/.test(e.message)) {
                    e.preventDefault();
                }
            });
        } });
        let threw = 0;
        const run = n => {
            for (let i = 0; i < n; i++) {
                try {
                    tries.fn();
                } catch (e) {
                    threw++;
                }
            }
        };
        run(1200);
        const after1200 = tries.cleared;
        run(1);
        await turns();
        check('start() throwing at each 50 ms try: the tries still end after 1200 (a minute)', !!tries.fn && !after1200 && tries.cleared,
            { after1200, cleared: tries.cleared, threw });
        w.close();
    }
    {
        // ... and on a page hidden from its start: no 50 ms tries there, and start() throwing as jellyfin-web makes the
        // player, then not: the settings' retries take over, and they are asked for
        let throwing = true, tries = 0;
        const { w, calls } = await setup('#/home', { __before: d => {
            setHidden(d, true);
            const win = d.defaultView, setI = win.setInterval.bind(win), getCurrentUserId = win.ApiClient.getCurrentUserId;
            win.setInterval = (fn, ms, ...args) => setI(ms === 50 ? () => { tries++; fn(); } : fn, ms, ...args);
            win.ApiClient.getCurrentUserId = function () {
                if (throwing) {
                    throw new Error('a wrapper failed');
                }
                return getCurrentUserId.apply(this, arguments);
            };
        } });
        throwing = false;
        const asked = () => calls.some(c => c.path === 'Audiobooks/Client/Config');
        const early = asked();
        await waitFor(asked, 2500); // the retry, 1 s on
        check('hidden page, start() throwing, then not: the settings asked for at the retry, with no 50 ms tries', !early && asked() && tries === 0, { early, tries });
        w.close();
    }
    {
        // ... nobody signed in yet on a page hidden from its start: nothing asked; as it shows, the 50 ms tries go on, and
        // the settings are asked for the moment the session is there; hidden again before that, they stop
        let signedIn = false, looks = 0;
        const { w, doc, calls } = await setup('#/home', { __before: d => {
            setHidden(d, true);
            const api = d.defaultView.ApiClient;
            api.accessToken = () => { looks++; return signedIn ? 'token' : null; };
        } });
        const asked = () => calls.some(c => c.path === 'Audiobooks/Client/Config');
        const looksIn = async ms => { const before = looks; await wait(ms); return looks - before; };
        const hidden = await looksIn(2000);
        setHidden(doc, false);
        const shown = await looksIn(900);
        setHidden(doc, true);
        const again = await looksIn(2000);
        setHidden(doc, false);
        await wait(300);
        signedIn = true;
        await wait(80);
        check('hidden from its start, nobody signed in: looked for while the page shows alone, and the settings asked for within 80 ms of the sign-in',
            hidden === 0 && shown >= 15 && again === 0 && asked(), { hidden, shown, again, asked: asked() });
        await wait(300);
        const after = await looksIn(900);
        check('... and no more tries once they are', after <= 5, after);
        w.close();
    }

    // ---------------- ... and at a hash change, in a browser that sends no popstate with it (older TVs): the page
    // change still taken (an audiobook library opens in DogEar's browser)
    {
        let failing = false;
        const { w, doc } = await setup('#/home', { __before: d => {
            const win = d.defaultView, api = win.ApiClient, getCurrentUserId = api.getCurrentUserId;
            win.addEventListener('popstate', e => e.stopImmediatePropagation()); // ahead of DogEar's: it hears none
            api.getCurrentUserId = function () {
                if (failing) {
                    throw new Error('a wrapper failed');
                }
                return getCurrentUserId.apply(this, arguments);
            };
        } });
        await wait(500);
        w.addEventListener('hashchange', () => { failing = false; }); // after DogEar's own listener
        failing = true;
        w.location.hash = '#/list?parentId=abc00000000000000000000000000001&serverId=srv1';
        await waitFor(() => !!doc.querySelector('.abp-browser'), 1500);
        check('start() throwing at a hash change with no popstate: the page change still taken (the library opens)', !!doc.querySelector('.abp-browser'));
        w.close();
    }
    {
        // ... and on a hidden page, at Jellyfin's home after another user signed in (nothing else asks there): the
        // settings' retries take over, and the new user's are asked for
        let user = 'user1', asks = 0, failing = false, failed; // asks: user2's for the settings
        const { w, doc } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            failed = userIdThrowing(api, () => failing, () => user);
            api.getJSON = url => {
                if (/Client\/Config/.test(url) && user === 'user2') {
                    asks++;
                }
                return getJSON(url);
            };
        } });
        setHidden(doc, true);
        user = 'user2';
        failing = true;
        w.location.hash = '#/home?u=2';
        await waitFor(() => asks === 1, 2500);
        check('hidden page, start() throwing at a hash change after another user signed in: their settings asked for a moment later',
            failed.threw === 1 && asks === 1, failed.threw + ' ' + asks);
        w.close();
    }
    for (const at of ['a hash change', 'the same user\'s sign-in']) {
        // ... but with the user's settings already in (a page change, or the same user signing in again): not asked for
        // again
        let asks = 0, failing = false, failed;
        const { w, deps } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            failed = userIdThrowing(api, () => failing);
            api.getJSON = url => {
                if (/Client\/Config/.test(url)) {
                    asks++;
                }
                return getJSON(url);
            };
        } });
        failing = true;
        if (at === 'a hash change') {
            w.location.hash = '#/home?u=1';
        } else {
            deps.events.trigger(deps.ServerConnections, 'localusersignedin', [{ Id: 'user1', ServerId: 'srv1' }]);
        }
        await wait(2500); // the 1 s timer's runs, and the retry's
        check(`settings in, start() throwing at ${at}: not asked for again`, failed.threw === 1 && asks === 1, failed.threw + ' ' + asks);
        w.close();
    }

    // ---------------- another user signs in without a reload (Jellyfin's sign out and in), their settings refused and
    // the page hidden before they were asked for again: asked again
    {
        let user = 'user1', asks = 0; // user2's asks for the settings; the first is refused
        const { w, doc } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getCurrentUserId = () => user;
            api.getJSON = url => (/Client\/Config/.test(url) && user === 'user2' && ++asks === 1 ? REFUSED() : getJSON(url));
        } });
        user = 'user2';
        w.location.hash = '#/home?u=2'; // Jellyfin's home after the sign-in
        await waitFor(() => asks === 1, 1500);
        setHidden(doc, true);
        await waitFor(() => asks === 2, 3500);
        check('another user signs in, their settings refused, the page hidden: asked again', asks === 2, asks);
        w.close();
    }

    // ---------------- ... another user signs in while the first one's settings are on their way, and the page is hidden
    // before they come: the first one's answer isn't taken for the second's, whose settings are asked for at once
    {
        let user = 'user1', delayed = false, asks = 0; // user2's asks for the settings
        const { w, doc } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getCurrentUserId = () => user;
            api.getJSON = url => {
                if (/Client\/Config/.test(url) && user === 'user2') {
                    asks++;
                }
                if (/Client\/Config/.test(url) && delayed) {
                    return new Promise(resolve => setTimeout(resolve, 300)).then(() => getJSON(url));
                }
                return getJSON(url);
            };
            api.accessToken = () => (delayed ? 'token' : null); // signed in only once the test says
        } });
        delayed = true; // user1's settings take 300 ms to come
        await wait(150); // asked for (start() each 50 ms until someone is signed in)
        user = 'user2';
        w.location.hash = '#/home?u=2'; // Jellyfin's home after the sign-in, while user1's are on their way
        await wait(20);
        setHidden(doc, true);
        await wait(500);
        check('another user signs in while the first one\'s settings are on their way, the page hidden: the second one\'s asked for', asks === 1, asks);
        w.close();
    }
    {
        // ... and start() throwing as the first one's answer comes (another script's wrapper of the ApiClient, failing
        // once): the second one's are still asked for, a moment later
        let user = 'user1', delayed = false, asks = 0, failing = false, failed; // asks: user2's for the settings
        const { w, doc } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            failed = userIdThrowing(api, () => failing, () => user);
            api.getJSON = url => {
                if (/Client\/Config/.test(url) && user === 'user2') {
                    asks++;
                }
                if (/Client\/Config/.test(url) && delayed && user === 'user1') {
                    // user1's take 300 ms; as they come, the next start() (the one that asks for user2's) throws
                    return new Promise(resolve => setTimeout(resolve, 300)).then(() => { failing = true; return getJSON(url); });
                }
                return getJSON(url);
            };
            api.accessToken = () => (delayed ? 'token' : null); // signed in only once the test says
        } });
        delayed = true;
        await wait(150); // asked for (start() each 50 ms until someone is signed in)
        user = 'user2';
        w.location.hash = '#/home?u=2'; // Jellyfin's home after the sign-in, while user1's are on their way
        await wait(20);
        setHidden(doc, true);
        await waitFor(() => asks === 1, 2500);
        check('... start() throwing as the first one\'s answer comes: the second one\'s still asked for', failed.threw === 1 && asks === 1, failed.threw + ' ' + asks);
        w.close();
    }

    // ---------------- ... nor is it there at all while the page is hidden: with a DogEar player, with none (jellyfin-web
    // never made it: no playbackManager to hook), or with a book playing here (its player's events and its moments
    // follow it); it comes back once the page shows
    for (const [noPlayer, playing] of [[false, false], [true, false], [false, true]]) {
        const timers = secondTimers(), live = timers.live;
        const { w, doc } = await setup('#/home', { __noPlayer: noPlayer, __before: timers.before });
        if (playing) {
            await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
            await wait(1300);
        }
        const shown = live.size;
        setHidden(doc, true);
        const hidden = live.size;
        setHidden(doc, false);
        check('no 1 s timer while the page is hidden, one again once it shows' + (noPlayer ? ' (no DogEar player)' : playing ? ' (a book playing here)' : ''),
            shown === 1 && hidden === 0 && live.size === 1, { shown, hidden, again: live.size });
        w.close();
    }

    // ---------------- ... back from the browser's cache with no visibilitychange (pageshow alone says the page shows):
    // the timer runs again
    {
        const { w, doc } = await setup('#/home');
        await wait(1100);
        setHidden(doc, true);
        setHidden(doc, false, true); // shown, with no visibilitychange
        const favorites = favoritesLookups(doc); // which only the timer, the page's showing and a DOM change ask for
        w.dispatchEvent(new w.PageTransitionEvent('pageshow', { persisted: true }));
        await waitFor(() => favorites() > 0, 1500); // the page's showing
        await wait(100);
        const caughtUp = favorites();
        await wait(1100);
        check('back from the browser\'s cache, pageshow alone: the 1 s timer runs again', favorites() > caughtUp, caughtUp + ' ' + favorites());
        w.close();
    }

    // ---------------- ... back from the browser's cache with no visibilitychange either way (frozen while shown): the
    // player looked at at once, and one 1 s timer
    {
        const timers = secondTimers(), live = timers.live;
        const { w } = await setup('#/home', { __before: timers.before });
        await wait(1100);
        let looks = 0; // each look asks for the browser's media session first (hookMediaControls)
        Object.defineProperty(w.navigator, 'mediaSession', { get: () => { looks++; return undefined; }, configurable: true });
        w.dispatchEvent(new w.PageTransitionEvent('pageshow', { persisted: true }));
        await wait(100);
        check('back from the browser\'s cache, no visibilitychange either way: the player looked at at once', looks > 0, looks);
        check('... and one 1 s timer, not two', live.size === 1, live.size);
        w.close();
    }

    // ---------------- ... back from the browser's cache after its pagehide, a visibilitychange before pageshow, after
    // it, or none (shown again with none; frozen while shown, never hidden): caught up once, at whichever comes first,
    // with one 1 s timer
    for (const [order, stepsOf] of Object.entries({
        'visibilitychange, pageshow': (w, doc, pageshow) => [() => setHidden(doc, false), pageshow],
        'pageshow, visibilitychange': (w, doc, pageshow) => [() => setHidden(doc, false, true), pageshow, () => doc.dispatchEvent(new w.Event('visibilitychange'))],
        'pageshow alone': (w, doc, pageshow) => [() => setHidden(doc, false, true), pageshow],
        'never hidden': (w, doc, pageshow) => [pageshow]
    })) {
        const timers = secondTimers(), live = timers.live;
        const { w, doc } = await setup('#/home', { __before: timers.before });
        await wait(1100);
        w.dispatchEvent(new w.PageTransitionEvent('pagehide', { persisted: true })); // into the browser's cache
        if (order !== 'never hidden') {
            setHidden(doc, true);
        }
        const steps = stepsOf(w, doc, () => w.dispatchEvent(new w.PageTransitionEvent('pageshow', { persisted: true })));
        // A catch-up looks at the Favorites tab at once (the timer's run, the page's checks): the count after each step
        const favorites = favoritesLookups(doc);
        const counts = steps.map(step => { step(); return favorites(); });
        const first = counts.find(n => n > 0), all = counts[counts.length - 1];
        check(`back from the browser's cache (${order}): caught up once, with one 1 s timer`, first > 0 && all === first && live.size === 1,
            { counts, timers: live.size });
        w.close();
    }

    // ---------------- ... jellyfin-web's own pagehide (a CustomEvent from the page it leaves, at each page change) isn't
    // the browser's: shown again, a page change, then pageshow from the browser's cache: caught up once, as it showed
    {
        const timers = secondTimers(), live = timers.live;
        const { w, doc } = await setup('#/home', { __before: timers.before });
        await wait(1100);
        setHidden(doc, true);
        setHidden(doc, false); // caught up here
        const view = doc.createElement('div');
        doc.body.appendChild(view);
        view.dispatchEvent(new w.CustomEvent('pagehide', { bubbles: true, detail: {} })); // viewManager.js dispatchViewEvent
        const favorites = favoritesLookups(doc);
        w.dispatchEvent(new w.PageTransitionEvent('pageshow', { persisted: true }));
        check('jellyfin-web\'s pagehide at a page change isn\'t the browser\'s: a pageshow after it catches up no more', favorites() === 0 && live.size === 1,
            { looks: favorites(), timers: live.size });
        w.close();
    }

    // ---------------- ... nor do DOM changes on a hidden page (Jellyfin's bar redrawn each 700 ms while a book plays, its
    // home rebuilt): the page's checks wait until it shows, then run at once (the home rows back in place)
    {
        const { w, doc } = await setup('#/home');
        await wait(600);
        setHidden(doc, true);
        const favorites = favoritesLookups(doc); // one of the page's checks
        const container = doc.querySelector('.homeSectionsContainer');
        container.innerHTML = HOME_SLOTS; // Jellyfin rebuilds its home
        await wait(300);
        const hidden = { favorites: favorites(), row: !!container.querySelector('.abp-shelf-cl') };
        setHidden(doc, false);
        await wait(20);
        check('hidden page: DOM changes run none of the page\'s checks, which run as it shows (the home rows back)', hidden.favorites === 0 && !hidden.row && !!container.querySelector('.abp-shelf-cl'),
            { hidden, shown: !!container.querySelector('.abp-shelf-cl') });
        w.close();
    }

    // ---------------- ... the same user signing in again on a hidden page while a refusal's wait runs (a session restored
    // once the server answers, after the settings were refused while it was down): asked for at once, not after the wait
    {
        const config = refusingConfig(2);
        const { w, deps } = await setup('#/home', { __before: config.before });
        await waitFor(() => config.asks === 2, 2500); // refused twice: the next wait is 2 s
        await wait(100);
        const before = config.asks;
        deps.events.trigger(deps.ServerConnections, 'localusersignedin', [{ Id: 'user1', ServerId: 'srv1' }]);
        await wait(100);
        check('hidden page, settings refused, the same user signs in again: asked for at once', config.asks === before + 1, config.asks - before);
        w.close();
    }

    // ---------------- ... a page hidden from its start, the user's own details failing to load at jellyfin-web's sign-in:
    // signed in all the same, with 'connected' and no 'localusersignedin' (connectionManager.js 12.4 616-627)
    {
        let signedIn = false;
        const { w, calls, deps } = await setup('#/home', { __before: d => {
            setHidden(d, true);
            d.defaultView.ApiClient.accessToken = () => (signedIn ? 'token' : null);
        } });
        const asked = () => calls.filter(c => c.path === 'Audiobooks/Client/Config').length;
        await wait(500);
        const early = asked();
        signedIn = true;
        deps.events.trigger(deps.ServerConnections, 'connected', [{ ApiClient: w.ApiClient }]);
        await wait(100);
        check('hidden page, signed in with no word of the user: the settings asked for at once', early === 0 && asked() === 1, { early, asked: asked() });
        w.close();
    }

    // ---------------- ... another user signing in on a hidden page without a reload (Jellyfin's sign-in, a session
    // restored once the server answers): their settings are asked for at once
    {
        let user = 'user1', asks = 0; // user2's asks for the settings
        const { w, doc, deps } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getCurrentUserId = () => user;
            api.getJSON = url => {
                if (/Client\/Config/.test(url) && user === 'user2') {
                    asks++;
                }
                return getJSON(url);
            };
        } });
        setHidden(doc, true);
        user = 'user2';
        deps.events.trigger(deps.ServerConnections, 'localusersignedin', [{ Id: 'user2', ServerId: 'srv1' }]);
        await wait(100);
        check('hidden page, another user signs in: their settings asked for at once', asks === 1, asks);
        w.close();
    }
    {
        // ... and start() throwing at the sign-in (another script's wrapper of the ApiClient, failing once): their
        // settings are still asked for, a moment later
        let user = 'user1', asks = 0, failing = false, failed; // asks: user2's for the settings
        const { w, doc, deps } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            failed = userIdThrowing(api, () => failing, () => user);
            api.getJSON = url => {
                if (/Client\/Config/.test(url) && user === 'user2') {
                    asks++;
                }
                return getJSON(url);
            };
        } });
        setHidden(doc, true);
        user = 'user2';
        failing = true;
        deps.events.trigger(deps.ServerConnections, 'localusersignedin', [{ Id: 'user2', ServerId: 'srv1' }]);
        await waitFor(() => asks === 1, 2500);
        check('hidden page, another user signs in, start() throwing at the sign-in: their settings asked for a moment later', failed.threw === 1 && asks === 1, failed.threw + ' ' + asks);
        w.close();
    }
    {
        // ... the same user's sign-in while their settings are on their way, start() throwing at it (the same failing
        // wrapper; the page shown): those settings, once they come, are taken, not asked for again
        let asks = 0, failing = false, failed;
        const { w, deps } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            failed = userIdThrowing(api, () => failing);
            api.getJSON = url => {
                if (!/Client\/Config/.test(url)) {
                    return getJSON(url);
                }
                return ++asks === 1 ? wait(1000).then(() => getJSON(url)) : getJSON(url); // the first on its way for 1 s
            };
        } });
        failing = true;
        deps.events.trigger(deps.ServerConnections, 'localusersignedin', [{ Id: 'user1', ServerId: 'srv1' }]);
        await wait(2500); // the answer, then the 1 s timer's runs
        check('... the same user signs in while their settings are on their way, start() throwing at it: not asked for again', failed.threw === 1 && asks === 1, failed.threw + ' ' + asks);
        w.close();
    }
    {
        // ... another user's sign-in while the first one's settings are on their way, start() throwing at it (the page
        // hidden): the first one's answer isn't taken, and the second one's settings are asked for
        let user = 'user1', asks = 0, failing = false, failed, taken = false; // asks: user2's for the settings
        const { w, deps } = await setup('#/home', { __before: d => {
            setHidden(d, true);
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            failed = userIdThrowing(api, () => failing, () => user);
            api.getJSON = url => {
                if (!/Client\/Config/.test(url)) {
                    return getJSON(url);
                }
                if (user === 'user2') {
                    asks++;
                    return getJSON(url);
                }
                // user1's on their way for 1 s; taken once their card size is read
                return wait(1000).then(() => getJSON(url)).then(conf => Object.defineProperty(conf, 'CardScale', { get: () => { taken = true; return 2; } }));
            };
        } });
        user = 'user2';
        failing = true;
        deps.events.trigger(deps.ServerConnections, 'localusersignedin', [{ Id: 'user2', ServerId: 'srv1' }]);
        await waitFor(() => asks === 1, 2500);
        await turns();
        check('hidden page, another user signs in while the first one\'s settings are on their way, start() throwing at it: those not taken, '
            + 'the second one\'s asked for', failed.threw === 1 && !taken && asks === 1, { threw: failed.threw, taken, asks });
        w.close();
    }
    {
        // ... the ApiClient gone while the settings are on their way (jellyfin-web between two servers): their answer
        // isn't taken, and no error is reported for it
        let taken = false;
        const { w } = await setup('#/home', { __before: d => {
            setHidden(d, true);
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getJSON = url => (!/Client\/Config/.test(url) ? getJSON(url)
                : wait(1000).then(() => getJSON(url)).then(conf => Object.defineProperty(conf, 'CardScale', { get: () => { taken = true; return 2; } })));
        } });
        const errors = [];
        w.addEventListener('error', e => errors.push(e.message));
        delete w.ApiClient;
        await wait(1000);
        await turns();
        check('hidden page, the ApiClient gone while the settings are on their way: not taken, no error reported', !taken && errors.length === 0,
            { taken, errors });
        w.close();
    }

    // ---------------- ... jellyfin-web's Events refusing DogEar's sign-in listener (a later version, say): DogEar's player
    // is still made (the listener is added as jellyfin-web makes it)
    {
        let made = false;
        try {
            const { w } = await setup('#/home', { __before: refusingListener('localusersignedin') });
            made = true;
            w.close();
        } catch (e) { /* jellyfin-web's making of the player threw */ }
        check('Events refusing the sign-in listener: DogEar\'s player still made', made);
    }

    // ---------------- a shown page, the book stopped: nothing looks at the player until something happens (no check
    // every 10 s)
    {
        const { w, pm } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        pm.stop();
        await wait(500);
        let looks = 0; // each look asks for the browser's media session first (hookMediaControls)
        Object.defineProperty(w.navigator, 'mediaSession', { get: () => { looks++; return undefined; }, configurable: true });
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() + 11000; // 11 s on, by the page's clock: what a check every 10 s would have caught
        await wait(1100); // a run of the 1 s timer
        check('a shown page, the book stopped: no look at the player for 11 s', looks === 0, looks);
        w.close();
    }

    // ---------------- book sheet actions
    {
        const { w, calls, doc } = await setup('#/home');
        await wait(900);
        doc.querySelector('.abp-shelf .abp-card .cardText-first').click();
        await wait(150);
        const sheet = doc.querySelector('.abp-book');
        check('book page in Jellyfin\'s detail layout', sheet && !!sheet.querySelector('.detailPagePrimaryContainer .detailRibbon .mainDetailButtons') && sheet.querySelector('.nameContainer').textContent.includes('Project Hail Mary'));
        check('narrator in Jellyfin\'s detail lines', sheet.querySelector('.itemDetailsGroup').textContent.includes('Ray Porter'));
        check('resume button', sheet.querySelector('[data-act="resume"]').title === 'Resume');
        check('book page replaces the home page, with a history entry', doc.documentElement.classList.contains('abp-cover') && w.history.state && w.history.state.usr && w.history.state.usr.abp.length === 1);
        sheet.querySelector('[data-act="more"]').click();
        await wait(50);
        check('identify for admins in the menu', !!doc.querySelector('.abp-menu [data-id="match"]'));
        w.history.back();
        await wait(250);
        check('back closes the menu only', !doc.querySelector('.abp-menu') && !!doc.querySelector('.abp-book'));
        sheet.querySelector('[data-chapter="2"]').click();
        await wait(100);
        const p = calls.find(c => c.path === 'Audiobooks/Books/book1/Play');
        check('chapter row plays chapter', p && p.query.chapterIndex === '2');
        w.close();
    }

    // ---------------- 1.1: the doubling bug - transcoded stream whose timeline is already absolute
    {
        // The player tells a stream whose clock starts at the file's from one that starts at 0: shown once, not doubled.
        const { w, doc, media, hub } = await setup('#/home');
        media.starts = url => (/StartTimeTicks=7200000000\b/.test(url) ? 12 * 60 : undefined);
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60, { method: 'Transcode' });
        await wait(1300);
        await openQueue(w);
        playTo(w, a, 12 * 60 + 30); // 30 s into the stream, whose clock says 12:30
        await wait(300);
        const player = doc.querySelector('.abp-player');
        check('absolute timeline not doubled', player.querySelector('.abp-t-el').textContent === '2:30', player.querySelector('.abp-t-el').textContent);
        check('absolute timeline percent', player.querySelector('.abp-book-left').textContent.startsWith('42%'), player.querySelector('.abp-book-left').textContent);
        // A seek: a new stream from 20:00 (transcoded too), whose clock starts at 0 this time.
        w.__t.pmOptions.answer = () => 'Transcode';
        w.__t.pm.seek(20 * MIN);
        await wait(300);
        playTo(w, hub.element(), 5);
        await wait(300);
        check('new stream re-detected (relative)', player.querySelector('.abp-chapter-name').textContent.includes('Chapter 3') && player.querySelector('.abp-t-el').textContent === '0:05', player.querySelector('.abp-t-el').textContent);
        // The stream says it is further on than the file is long: the book's place stays within the file.
        playTo(w, hub.element(), 15 * 60);
        await wait(300);
        check('position clamped to file', player.querySelector('.abp-book-left').textContent.startsWith('100%'), player.querySelector('.abp-book-left').textContent);
        w.close();
    }

    // ---------------- 1.4: merged Continue Listening, Recently Added above native Latest, arrows, live refresh
    {
        const subs = [];
        const { w, calls, doc } = await setup('#/home', { __api: () => ({ subscribe: (types, fn) => { subs.push({ types, fn }); return () => {}; } }) });
        const userDataChanged = () => subs.filter(x => x.types.includes('UserDataChanged')).forEach(x => x.fn({ MessageType: 'UserDataChanged', Data: {} }));
        const scrolls = [];
        w.HTMLElement.prototype.scrollBy = function (o) { scrolls.push(o.left); };
        await wait(900);
        const container = doc.querySelector('.homeSectionsContainer');
        const shelves = [...container.querySelectorAll('.abp-shelf')];
        const titles = shelves.map(sh => sh.querySelector('.sectionTitle').textContent);
        check('two shelves, titled as Jellyfin titles its rows', titles.join('|') === 'Continue Listening|Recently Added in Audiobooks', titles.join('|'));
        check('one home request', calls.filter(c => c.path === 'Audiobooks/Home').length === 1 && !calls.some(c => /Audiobooks\/(Series|ContinueListening|RecentlyAdded)$/.test(c.path)));
        const cl = container.querySelector('.abp-shelf-cl'), ra = container.querySelector('.abp-shelf-ra');
        check('continue listening directly above Jellyfin\'s Continue Listening slot', cl.nextElementSibling === container.querySelector('.section2'));
        check('recently added directly above native latest', ra.nextElementSibling && ra.nextElementSibling.classList.contains('nativeLatest'));
        check('up next card in continue listening', cl.querySelector('.abp-card[data-book="book9"]') && cl.textContent.includes('Up next'), cl.textContent);
        check('native continue-listening hidden', (doc.getElementById('abp-native-rows-css') || {}).textContent.includes('audioplayback,markplayed'));
        check('size variables applied', doc.documentElement.style.getPropertyValue('--abp-card-scale') === '1.25');
        check('jellyfin row arrows on each shelf', shelves.every(sh => sh.querySelectorAll('.emby-scrollbuttons .paper-icon-button-light.emby-scrollbuttons-button').length === 2));
        check('arrows pinned like jellyfin\'s (shelf is the positioned container)', shelves.every(sh => sh.classList.contains('emby-scroller-container')));
        check('arrows hidden when the row fits', shelves.every(sh => sh.querySelector('.abp-scrollbuttons').classList.contains('hide')));
        // give the row a width: 3000 px of cards in a 1000 px row
        const raRow = ra.querySelector('.abp-scroller');
        let left = 0;
        Object.defineProperty(raRow, 'scrollWidth', { get: () => 3000 });
        Object.defineProperty(raRow, 'clientWidth', { get: () => 1000 });
        Object.defineProperty(raRow, 'scrollLeft', { get: () => left });
        const prevBtn = ra.querySelector('[data-scroll="-1"]'), nextBtn = ra.querySelector('[data-scroll="1"]');
        const scrolled = async to => { left = to; raRow.dispatchEvent(new w.Event('scroll')); await wait(10); };
        await scrolled(0);
        check('at the start: both shown, previous dimmed', !ra.querySelector('.abp-scrollbuttons').classList.contains('hide') && prevBtn.disabled && !nextBtn.disabled);
        nextBtn.click();
        await scrolled(900);
        check('in the middle: both active', !prevBtn.disabled && !nextBtn.disabled);
        prevBtn.click();
        await scrolled(2000);
        check('at the end: next dimmed, not hidden', !prevBtn.disabled && nextBtn.disabled && !ra.querySelector('.abp-scrollbuttons').classList.contains('hide'));
        check('arrows scroll the row', scrolls.length === 2 && scrolls[0] > 0 && scrolls[1] < 0, JSON.stringify(scrolls));
        check('arrow click opens nothing', !doc.querySelector('.abp-sheet, .abp-browser'));

        // Jellyfin's Recently Added slot gone, then back (a re-render): Recently Added follows
        container.querySelector('.nativeLatest').remove();
        await wait(100);
        check('fallback: after continue listening', ra.previousElementSibling === cl, ra.previousElementSibling && ra.previousElementSibling.className);
        const late = doc.createElement('div');
        late.className = 'section6 lateLatest';
        late.innerHTML = '<div class="verticalSection"><a href="#/tv?topParentId=t1&collectionType=tvshows&tab=1">Recently Added in Shows</a></div>';
        container.appendChild(late);
        await wait(150);
        check('moves above the re-rendered Recently Added slot', ra.nextElementSibling === late);

        const before = calls.filter(c => c.path === 'Audiobooks/Home').length;
        userDataChanged();
        await wait(2800);
        check('live refresh on UserDataChanged', calls.filter(c => c.path === 'Audiobooks/Home').length > before);
        const afterFirst = calls.filter(c => c.path === 'Audiobooks/Home').length;
        userDataChanged();
        userDataChanged();
        await wait(2800);
        check('live refreshes held back while progress streams in (30 s apart)', calls.filter(c => c.path === 'Audiobooks/Home').length === afterFirst);
        await wait(26000);
        const at29 = calls.filter(c => c.path === 'Audiobooks/Home').length - afterFirst;
        await wait(2000);
        const at31 = calls.filter(c => c.path === 'Audiobooks/Home').length - afterFirst;
        check('... and the held one refreshes once 30 s after the last, not before', at29 === 0 && at31 === 1, { at29, at31 });
        w.close();
    }

    // ---------------- a change to a book while the home rows are on their way (a Favorite, then Mark played on another
    // card): the rows asked for once more after them, which show it (they kept showing the first change only)
    {
        const { w, doc, routes } = await setup('#/home');
        const rows = routes['Audiobooks/Home'] = JSON.parse(JSON.stringify(routes['Audiobooks/Home']));
        const ajax = w.ApiClient.ajax;
        w.ApiClient.ajax = req => {
            if (/book1\/Finished/.test(req.url)) {
                rows.ContinueListening = rows.ContinueListening.filter(b => b.Id !== 'book1'); // finished: out of Continue Listening
            }
            return ajax(req);
        };
        await wait(900);
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => { const r = getJSON(url); return /\/Audiobooks\/Home$/.test(new URL(url).pathname) ? r.then(x => wait(400).then(() => x)) : r; };
        const cl = () => doc.querySelector('.abp-shelf-cl');
        const had = !!cl().querySelector('.abp-card[data-book="book1"]');
        cl().querySelector('.abp-card[data-book="book9"] [data-card-act="favorite"]').click();
        await wait(100);
        cl().querySelector('.abp-card[data-book="book1"] [data-card-act="played"]').click();
        await wait(1500);
        check('Mark played while the rows\' load for a Favorite was on its way: the rows show it', had && !cl().querySelector('.abp-card[data-book="book1"]')
            && !!cl().querySelector('.abp-card[data-book="book9"]'), cl().textContent.slice(0, 120));
        w.close();
    }

    // ---------------- away from home the rows aren't fetched: a change there leaves them for the way back
    {
        const { w, calls, doc } = await setup('#/home');
        await wait(900);
        const homeGets = () => calls.filter(c => c.path === 'Audiobooks/Home').length;
        w.location.hash = '#/list?parentId=abc00000000000000000000000000001&serverId=srv1';
        await wait(800);
        const before = homeGets();
        const played = doc.querySelector('.abp-browser .abp-card[data-book="book1"] [data-card-act="played"]');
        played.click();
        await wait(2000);
        check('away from home: marking a book played doesn\'t fetch the home rows', homeGets() === before && calls.some(c => c.type === 'POST' && c.path === 'Audiobooks/Books/book1/Finished' && !c.query.played), homeGets() - before);
        w.location.hash = '#/home';
        await wait(800);
        check('back home: the rows are fetched', homeGets() === before + 1, homeGets() - before);
        w.close();
    }

    // ---------------- a book stopped with the page hidden (from the lock screen): the home rows are asked for as the page
    // shows, once the server has the last position, not on the hidden page
    {
        const { w, calls, doc, pm } = await setup('#/home');
        await wait(900);
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1500);
        const homeGets = () => calls.filter(c => c.path === 'Audiobooks/Home').length, before = homeGets();
        setHidden(doc, true);
        await pm.stop();
        await wait(5000);
        const hidden = homeGets() - before;
        setHidden(doc, false);
        await wait(100);
        const shown = homeGets() - before - hidden;
        check('a book stopped with the page hidden: the home rows asked for as the page shows, not before', hidden === 0 && shown === 1, { hidden, shown });
        // Shown again before the 1.5 s are over: no sooner than that, or the server may not have the position yet.
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1500);
        const again = homeGets();
        setHidden(doc, true);
        await pm.stop();
        await wait(300);
        setHidden(doc, false);
        await wait(300);
        const early = homeGets() - again;
        await waitFor(() => homeGets() > again, 2000);
        check('... shown right after the stop: asked for once the server has the position', early === 0 && homeGets() === again + 1, { early, asked: homeGets() - again });
        w.close();
    }

    // ---------------- the device's clock set back since the rows came (a TV or phone correcting its time): asked for
    // again on the way home all the same, not after as long as the clock went back (the page hidden: no 1 s timer)
    {
        const { w, calls, doc } = await setup('#/home');
        await wait(3200); // the rows fetched more than 3 s ago: the home's route asks again
        setHidden(doc, true);
        w.location.hash = '#/movies';
        await wait(200);
        const homeAsks = () => calls.filter(c => c.path === 'Audiobooks/Home').length, asked = homeAsks();
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() - 600000;
        w.location.hash = '#/home';
        await wait(300);
        const after = homeAsks();
        w.Date.now = realNow;
        check('the clock set back since the rows came: asked for again on the way home', after > asked, asked + ' ' + after);
        w.close();
    }
    {
        // ... and by the 1 s timer's fallback poll, at once
        const { w, calls } = await setup('#/home');
        await wait(1100);
        const homeAsks = () => calls.filter(c => c.path === 'Audiobooks/Home').length, asked = homeAsks();
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() - 600000;
        await waitFor(() => homeAsks() > asked, 1500);
        const after = homeAsks();
        w.Date.now = realNow;
        check('... the 1 s timer\'s fallback poll asks at once', after > asked, asked + ' ' + after);
        w.close();
    }
    {
        // ... and after a live refresh: a change reported later refreshes the rows after the burst's 2.5 s, not after
        // the 30 s between live refreshes and as long as the clock went back
        const subs = [];
        const { w, calls } = await setup('#/home', { __api: () => ({ subscribe: (types, fn) => { subs.push({ types, fn }); return () => {}; } }) });
        const userDataChanged = () => subs.filter(x => x.types.includes('UserDataChanged')).forEach(x => x.fn({ MessageType: 'UserDataChanged', Data: {} }));
        const homeAsks = () => calls.filter(c => c.path === 'Audiobooks/Home').length;
        await wait(900);
        userDataChanged();
        await waitFor(() => homeAsks() === 2, 3500); // the live refresh
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() - 600000;
        await waitFor(() => homeAsks() === 3, 1500); // the 1 s timer's poll, which asks at once too
        const asked = homeAsks(), changedAt = Date.now();
        userDataChanged();
        await waitFor(() => homeAsks() > asked, 3500); // after the burst's 2.5 s
        const after = homeAsks(), took = Date.now() - changedAt;
        w.Date.now = realNow;
        check('... a change reported after a live refresh refreshes the rows after 2.5 s', after > asked && took >= 2000, { asked, after, took });
        w.close();
    }

    // ---------------- empty shelves are hidden
    {
        const { w, doc } = await setup('#/home', { 'Audiobooks/Home': { ContinueListening: [], RecentlyAdded: [multi.Book] } });
        await wait(900);
        const cl = doc.querySelector('.abp-shelf-cl'), ra = doc.querySelector('.abp-shelf-ra');
        check('empty continue listening hidden', cl.style.display === 'none' && ra.style.display === '');
        check('browse link moves to recently added', !!ra.querySelector('[data-act="browse"]'));
        w.close();
    }

    // ---------------- 1.1: watch state + editing from the book sheet
    {
        const { w, calls, doc } = await setup('#/home');
        await wait(900);
        doc.querySelector('.abp-shelf .abp-card .cardText-first').click();
        await wait(150);
        const sheet = doc.querySelector('.abp-book');
        sheet.querySelector('[data-mark="1"]').click();
        await wait(80);
        const pos = calls.find(c => c.path === 'Audiobooks/Books/book1/Position');
        check('mark listened up to chapter', pos && pos.body.BookPositionTicks === 20 * MIN, JSON.stringify(pos));
        check('mark does not start playback', !calls.some(c => c.path === 'Audiobooks/Books/book1/Play'));

        sheet.querySelector('[data-act="more"]').click();
        await wait(50);
        await pick(doc, 'edit');
        await wait(100);
        const form = doc.querySelector('.abp-edit.formDialog form');
        check('edit form filled', form && form.querySelector('[name="Title"]').value === 'Project Hail Mary' && form.querySelector('[name="Narrators"]').value === 'Ray Porter' && form.querySelector('[name="Asin"]').value === 'B08G9PRS1K');
        form.querySelector('[name="Series"]').value = 'Standalones';
        form.querySelector('[name="SeriesIndex"]').value = '2.5';
        form.querySelector('[name="Genres"]').value = 'Sci-Fi, Space';
        form.querySelector('[name="coverUrl"]').value = 'https://example.org/c.jpg';
        form.dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(150);
        const img = calls.find(c => c.path === 'Audiobooks/Books/book1/ImageUrl');
        const edit = calls.find(c => c.path === 'Audiobooks/Books/book1/Edit' && c.type === 'POST');
        check('cover url saved first', img && img.body.Url === 'https://example.org/c.jpg' && calls.indexOf(img) < calls.indexOf(edit));
        await wait(600); // the dialog's closing animation
        const savedToasts = [...doc.querySelectorAll('.toast')].map(t => t.textContent).join('|');
        check('edit: a cover and fields both saved say Saved and close the dialog', /Saved/.test(savedToasts) && !/Could not/.test(savedToasts) && !doc.querySelector('.abp-edit.formDialog'), savedToasts);
        check('edit posted', edit && edit.body.Series === 'Standalones' && edit.body.SeriesIndex === 2.5 && edit.body.Genres.join() === 'Sci-Fi,Space' && edit.body.Narrators[0] === 'Ray Porter', JSON.stringify(edit && edit.body));

        // A cover the server can't save (here its 500: kept in memory, not on disk) doesn't stop the fields' save; the
        // failure shows and the dialog stays open (dogear-edit-cover-stops-save).
        calls.length = 0;
        const ajax = w.ApiClient.ajax;
        w.ApiClient.ajax = req => /\/ImageUrl$/.test(req.url) ? Promise.reject({ status: 500 }) : ajax(req);
        sheet.querySelector('[data-act="more"]').click();
        await wait(50);
        await pick(doc, 'edit');
        await wait(100);
        const again = doc.querySelector('.abp-edit.formDialog form');
        again.querySelector('[name="Title"]').value = 'Hail Mary';
        again.querySelector('[name="coverUrl"]').value = 'https://example.org/d.jpg';
        again.dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(150);
        const edit2 = calls.find(c => c.path === 'Audiobooks/Books/book1/Edit' && c.type === 'POST');
        const toasts = [...doc.querySelectorAll('.toast')].map(t => t.textContent).join('|');
        const detailAsks = calls.filter(c => c.path === 'Audiobooks/Books/book1' || /Audiobooks\/Books\/book1\/Detail/.test(c.path)).length;
        check('edit: a cover that can\'t be saved doesn\'t stop the fields\' save; the page says the cover wasn\'t saved, keeps the dialog open and shows the saved fields',
            edit2 && edit2.body.Title === 'Hail Mary' && /Saved, but not the cover/.test(toasts) && !/Could not save changes/.test(toasts) && doc.querySelector('.abp-edit.formDialog') && !again.querySelector('[type=submit]').disabled && detailAsks > 0,
            JSON.stringify(edit2 && edit2.body) + ' ' + toasts);

        // An uploaded cover goes out as the file itself, through fetch, with the token: ApiClient.ajax would send a
        // File's properties as text (the fake's ajax, above), which the server kept as the cover
        // (dogear-cover-upload-broken). The page names no type: the browser sends the file's own, and the server reads
        // the bytes. The dialog the failed cover above left open still holds that cover's address.
        const fetched = [];
        let answer;
        w.fetch = (url, init) => { fetched.push({ url, init }); return answer ? w.Promise.resolve(answer) : w.Promise.reject(new TypeError('Failed to fetch')); };
        w.ApiClient.ajax = ajax;
        w.URL.createObjectURL = () => 'blob:picked'; // a browser's (jsdom has none): a picked file's preview,
        w.URL.revokeObjectURL = () => {}; // and its release
        const dialog = again.closest('.formDialog'), cover = again.querySelector('[name="cover"]'), address = again.querySelector('[name="coverUrl"]');
        let emptied = 0; // the times the page emptied the file input (jsdom's holds no file to lose)
        Object.defineProperty(cover, 'value', { get: () => '', set: v => { emptied += v === '' ? 1 : 0; }, configurable: true });
        const pickFile = file => {
            Object.defineProperty(cover, 'files', { value: file ? [file] : [], configurable: true });
            cover.dispatchEvent(new w.Event('change'));
        };
        // The picked file's name, whether the preview is the file's, and the address field.
        const chosen = () => [dialog.querySelector('.abp-cover-note').textContent, /^blob:/.test((dialog.querySelector('.abp-edit-image img') || {}).src || ''), address.value].join(' ');
        const save = async () => {
            const before = new Set(doc.querySelectorAll('.toast')); // older ones go while this one is read
            calls.length = 0;
            fetched.length = 0;
            again.dispatchEvent(new w.Event('submit', { cancelable: true }));
            await wait(750); // the save, and the dialog's closing animation
            return [[...doc.querySelectorAll('.toast')].filter(t => !before.has(t)).map(t => t.textContent).join('|'), calls.some(c => c.path === 'Audiobooks/Books/book1/Edit' && c.type === 'POST'),
                !!doc.querySelector('.abp-edit.formDialog') && !again.querySelector('[type=submit]').disabled, fetched.length].join(' ');
        };

        // The file or the address, whichever came last: a picked file empties the address.
        const notes = new w.File(['not an image'], 'notes');
        pickFile(notes);
        check('edit: a picked cover shows its name and its preview, and takes the place of an address typed before it', chosen() === 'notes true ', chosen());

        // One the server refuses (its 400: not an image), or that can't be sent, doesn't stop the fields' save, as with
        // an address, and stays picked: the next Save sends it again (a network failure is worth another try).
        const refused = [];
        for (answer of [{ ok: false, status: 400 }, null]) {
            refused.push(await save() + ' ' + (fetched.length && fetched[0].init.body === notes) + ' ' + chosen());
        }
        check('edit: an uploaded cover the server refuses, or that can\'t be sent, doesn\'t stop the fields\' save; the page says the cover wasn\'t saved, keeps the dialog open, and the next Save sends the file again',
            refused.every(r => r === 'Saved, but not the cover true true 1 true notes true '), refused.join(' | '));

        // An address typed after a file wasn't saved takes the file's place: the next Save sends the address, not the
        // file again. Before the fix every upload was answered 204, so the dialog never met a refused file.
        address.value = 'https://example.org/e.jpg';
        address.dispatchEvent(new w.Event('input'));
        const afterAddress = chosen() + ' ' + emptied;
        let addressSent;
        w.ApiClient.ajax = req => /\/ImageUrl$/.test(req.url) ? (addressSent = JSON.parse(req.data).Url, Promise.reject({ status: 500 })) : ajax(req); // refused: the dialog stays open
        const addressSaved = await save();
        w.ApiClient.ajax = ajax;
        check('edit: a cover address typed after a picked file takes its place (its name and preview go, the input is emptied), and is what the next Save sends',
            afterAddress === ' false https://example.org/e.jpg 1' && addressSaved === 'Saved, but not the cover true true 0' && addressSent === 'https://example.org/e.jpg',
            afterAddress + ' | ' + addressSaved + ' | ' + addressSent);

        // A pick taken back (the picker cancelled) leaves no file: the preview is the book's own cover again.
        const png = new w.File([new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3])], 'cover.png', { type: 'image/png' });
        pickFile(png);
        const picked = chosen();
        address.value = ' '; // a stray key press in the address field, then taken back: no address, so the file stays
        address.dispatchEvent(new w.Event('input'));
        address.value = '';
        address.dispatchEvent(new w.Event('input'));
        check('edit: a key press in the address field that leaves no address doesn\'t drop the picked file', picked === 'cover.png true ' && chosen() === picked, picked + ' | ' + chosen());
        pickFile(null);
        check('edit: a pick taken back shows the book\'s own cover again, with no name', chosen() === ' false ', chosen());

        pickFile(png);
        answer = { ok: true, status: 204 };
        const uploaded = await save();
        const up = fetched[0];
        check('edit: an uploaded cover goes out as the file itself (not through ApiClient.ajax, which sends a File\'s properties as text), with the token and no type named for it',
            fetched.length === 1 && up.url === 'http://srv/Audiobooks/Books/book1/Image' && up.init.method === 'POST' && up.init.body === png
            && JSON.stringify(up.init.headers) === '{"Authorization":"MediaBrowser Token=\\"token\\""}' && !calls.some(c => /\/Image$/.test(c.path)),
            JSON.stringify(fetched.map(f => [f.url, f.init.method, f.init.headers, f.init.body === png])) + ' ajax: ' + calls.filter(c => /\/Image$/.test(c.path)).length);
        check('edit: an uploaded cover and the fields both saved say Saved and close the dialog', uploaded === 'Saved true false 1', uploaded);
        w.close();
    }

    // ---------------- 1.1: opening an audiobook library opens the browser
    {
        const { w, calls, doc } = await setup('#/home');
        await wait(500);
        w.location.hash = '#/list?parentId=abc00000000000000000000000000001&serverId=srv1';
        await wait(800);
        check('library opens audiobook browser', !!doc.querySelector('.abp-browser'));
        check('shown in place of Jellyfin\'s library page, at its URL', w.location.hash.startsWith('#/list?parentId=abc') && doc.documentElement.classList.contains('abp-cover'), w.location.hash);
        check('browser filtered to library', calls.some(c => c.path === 'Audiobooks/Books' && c.query.libraryId === 'abc00000000000000000000000000001'));
        w.location.hash = '#/list?parentId=def00000000000000000000000000002&serverId=srv1';
        await wait(300);
        check('other libraries untouched', !calls.some(c => c.path === 'Audiobooks/Books' && c.query.libraryId === 'def00000000000000000000000000002'));
        w.close();
    }

    // ---------------- 1.3: native book / series pages are replaced, abpNative bypasses
    {
        const { w, doc } = await setup('#/home');
        await wait(500);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        check('book page -> plugin book page at the same URL', !!doc.querySelector('.abp-book') && w.location.hash.startsWith('#/details?id=fedc'), w.location.hash);
        w.location.hash = '#/list?parentId=fedc0000000000000000000000000002&serverId=srv1';
        await wait(800);
        check('series folder -> series page (the book page went with its URL)', !!doc.querySelector('.abp-series') && !doc.querySelector('.abp-book'));
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&abpNative=1&serverId=srv1';
        await wait(800);
        check('abpNative keeps the native page', !doc.querySelector('.abp-book') && !doc.querySelector('.abp-series') && w.location.hash.includes('abpNative=1') && !doc.documentElement.classList.contains('abp-cover'));
        w.close();
    }

    // ---------------- 1.3: Android back gesture closes plugin screens before leaving the app
    {
        const { w, doc } = await setup('#/home');
        let exits = 0;
        w.NavigationHelper = { goBack: () => { exits++; } };
        await wait(1200);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(100);
        doc.querySelector('.abp-browser [data-card-act="info"]').click();
        await wait(150);
        check('two pages open', doc.querySelectorAll('.abp-page').length === 2 && doc.querySelectorAll('.abp-page:not(.hide)').length === 1);
        w.NavigationHelper.goBack();
        await wait(300);
        check('back closes top page only', doc.querySelectorAll('.abp-page').length === 1 && !!doc.querySelector('.abp-browser:not(.hide)') && exits === 0);
        w.history.forward();
        await wait(300);
        check('forward brings the page back', !!doc.querySelector('.abp-book:not(.hide)') && doc.querySelectorAll('.abp-page').length === 2);
        w.history.back();
        await wait(300);
        w.NavigationHelper.goBack();
        await wait(300);
        check('back closes next page', doc.querySelectorAll('.abp-page').length === 0 && exits === 0 && !doc.documentElement.classList.contains('abp-cover'));
        w.NavigationHelper.goBack();
        check('then back reaches the app', exits === 1);
        w.close();
    }

    // ---------------- ... the app's NavigationHelper coming just before one of DogEar's screens opens (no run of the 1 s
    // timer in between): its back still closes the screen first
    {
        const { w, doc } = await setup('#/home');
        await wait(1200);
        let exits = 0;
        w.NavigationHelper = { goBack: () => { exits++; } };
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        const opened = doc.querySelectorAll('.abp-page').length;
        w.NavigationHelper.goBack();
        await wait(300);
        check('Android back on a screen opened right after the app\'s NavigationHelper came: the screen closes, the app stays', opened === 1 && doc.querySelectorAll('.abp-page').length === 0 && exits === 0,
            { opened, open: doc.querySelectorAll('.abp-page').length, exits });
        w.close();
    }

    // ---------------- a menu item tapped twice before the menu's Back has come (a double tap, an OK pressed twice on a slow
    // TV): Back once (twice closed the page under the menu too, and the item's page opened over the one before it)
    {
        const { w, doc } = await setup('#/home');
        await wait(900);
        doc.querySelector('.abp-shelf-ra .abp-card[data-book="book2"] .cardImageContainer').click();
        await wait(300);
        const gos = countCalls(w.history, 'go');
        doc.querySelector('.abp-book [data-act="more"]').click();
        await wait(50);
        const item = [...doc.querySelectorAll('.abp-menu')].pop().querySelector('[data-id="series"]');
        item.click();
        item.click();
        await wait(400);
        check('a menu item tapped twice: Back once, its page over the book page', gos() === 1 && !!doc.querySelector('.abp-series:not(.hide)')
            && !!doc.querySelector('.abp-book.hide'), { gos: gos(), series: !!doc.querySelector('.abp-series'), book: !!doc.querySelector('.abp-book') });
        w.close();
    }

    // ---------------- ... a second answer before that Back has come: the first one stands (Cancel after OK left the
    // confirmed action undone, a menu's second item ran instead of the first, a Save after Back saved)
    {
        const { w, doc, calls } = await setup('#/home');
        await wait(500);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        doc.querySelector('.abp-book [data-act="restart"]').click();
        await wait(50);
        doc.querySelector('.abp-confirm [data-id="ok"]').click();
        doc.querySelector('.abp-confirm [data-id="cancel"]').click();
        await wait(400);
        const starts = calls.filter(c => c.type === 'POST' && c.path === 'Audiobooks/Books/book1/Play' && c.query.fromStart === 'true').length;
        check('a confirm\'s OK, then Cancel before its Back has come: confirmed', starts === 1, starts);
        w.close();
    }
    {
        const { w, doc } = await setup('#/home');
        await wait(900);
        doc.querySelector('.abp-shelf-ra .abp-card[data-book="book2"] .cardImageContainer').click();
        await wait(300);
        doc.querySelector('.abp-book [data-act="more"]').click();
        await wait(50);
        const menu = [...doc.querySelectorAll('.abp-menu')].pop();
        menu.querySelector('[data-id="series"]').click();
        menu.querySelector('[data-id="author"]').click();
        await wait(400);
        check('a menu\'s second item before its Back has come: the first one runs, not the second', !!doc.querySelector('.abp-series:not(.hide)') && !doc.querySelector('.abp-browser'),
            { series: !!doc.querySelector('.abp-series'), browser: !!doc.querySelector('.abp-browser') });
        w.close();
    }
    {
        const { w, doc, calls } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="bookmark"]').click();
        await wait(50);
        const prompt = doc.querySelector('.abp-prompt');
        prompt.querySelector('.btnCancel').click();
        prompt.querySelector('form').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(400);
        const saved = calls.filter(c => c.path === 'Audiobooks/Books/book1/Bookmarks').length;
        check('a prompt\'s Back, then Save before its Back has come: not saved', saved === 0, saved);
        w.close();
    }
    {
        const { w, doc, calls } = await setup('#/home');
        await wait(900);
        doc.querySelector('.abp-shelf .abp-card .cardText-first').click();
        await wait(150);
        doc.querySelector('.abp-book [data-act="more"]').click();
        await wait(50);
        await pick(doc, 'edit');
        await wait(100);
        const dlg = doc.querySelector('.abp-edit.formDialog');
        dlg.querySelector('[name="Title"]').value = 'Oops';
        dlg.querySelector('.btnCancel').click();
        dlg.querySelector('form').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(400);
        const saved = calls.filter(c => c.type === 'POST' && c.path === 'Audiobooks/Books/book1/Edit').length;
        check('Edit metadata\'s Back, then Save before its Back has come: not saved, the dialog closed', saved === 0 && !doc.querySelector('.abp-edit'), { saved, open: !!doc.querySelector('.abp-edit') });
        w.close();
    }
    {
        // ... the browser's Back (a mouse's back button, a TV remote's Back: jellyfin-web's history.back()), then Save
        // while the dialog closes: not saved (the popstate drops the dialog, which took Save during its animation)
        const { w, doc, calls } = await setup('#/home');
        await wait(900);
        doc.querySelector('.abp-shelf .abp-card .cardText-first').click();
        await wait(150);
        doc.querySelector('.abp-book [data-act="more"]').click();
        await wait(50);
        await pick(doc, 'edit');
        await wait(100);
        const dlg = doc.querySelector('.abp-edit.formDialog');
        dlg.querySelector('[name="Title"]').value = 'Oops';
        w.history.back();
        await waitFor(() => /scaledown/.test(dlg.style.animation), 100);
        const closing = /scaledown/.test(dlg.style.animation) && !!dlg.closest('body');
        dlg.querySelector('form').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(400);
        const saved = calls.filter(c => c.type === 'POST' && c.path === 'Audiobooks/Books/book1/Edit').length;
        check('Edit metadata\'s browser Back, then Save as it closes: not saved', closing && saved === 0, { closing, saved });
        w.close();
    }

    // ================================================================ 1.6
    const posted = (calls, path) => calls.filter(c => c.type === 'POST' && c.path === path);

    // ---------------- opening credits are skipped; a picked credits chapter plays
    {
        const { w, doc } = await setup('#/home', CRED_ROUTES);
        const a = await addAudio(w, CRED, 10); // 10 s into the opening credits
        await wait(300);
        check('opening credits skipped to chapter 1, at once', a.currentTime === 60, a.currentTime);
        await openQueue(w);
        const row = doc.querySelector('.abp-player .abp-chapter-list [data-chapter="0"]');
        check('credits tagged in the chapter list', row && row.classList.contains('abp-credits') && /credits/i.test(row.querySelector('.secondary').textContent));
        const endRow = doc.querySelector('.abp-player .abp-chapter-list [data-chapter="3"]');
        check('opening and end credits: listed as skipped', [row, endRow].every(r => /skipped unless picked/.test(r.querySelector('.secondary').textContent)), endRow.querySelector('.secondary').textContent);
        row.click();
        await wait(500);
        check('picked credits chapter is not skipped', a.currentTime === 0, a.currentTime);
        w.close();
    }

    // A seek, as Jellyfin's slider makes one (playbackManager.seek: in direct play the element's own, seeking then
    // seeked): the credits and the book's end are looked at as it lands. until: what the check after it expects, waited
    // for up to a second more, for the clock's switches.
    const seekTo = async (w, a, seconds, until) => { w.__t.pm.seek(Math.round(seconds * TICKS)); await wait(300); if (until) { await waitFor(until, 1000); } };
    // DogEar asked Jellyfin to stop (its Stop on this device, or the server's): not an end of the queue.
    const stopSent = (calls, pm) => pm.stopCalls > 0 || calls.some(c => c.path === 'Audiobooks/Control' && c.body && c.body.Command === 'Stop');
    // The finishes posted; -1 if one isn't marked as played (the player reached the end, not Mark played): a real listen,
    // which Mark unplayed doesn't take back.
    const finished = calls => {
        const f = posted(calls, 'Audiobooks/Books/book5/Finished');
        return f.every(c => c.query.played === 'true') ? f.length : -1;
    };
    const nextStarted = calls => posted(calls, 'Audiobooks/Books/book6/Play').length;
    const upNextShown = doc => doc.querySelector('.abp-upnext:not(.upNextDialog-hidden)');
    // Where Jellyfin's last stop report put the book (its position when the player stopped).
    const stoppedAt = pm => { const r = pm.reports.filter(x => x.kind === 'stopped').pop(); return r ? r.PositionTicks : null; };
    // The credits book playing at <seconds>, once looked at. duration: the file's length as the element knows it (a VBR
    // file can be shorter than Jellyfin measured); method: 'Transcode' for a transcoded stream.
    const credBook = async (seconds, cfg, duration, method, until) => {
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, cfg ? { __cfg: Object.assign({}, CFG16, cfg) } : {},
            duration ? { __durations: (url, id) => (id === CRED && /Static=true/.test(url) ? duration : undefined) } : {}));
        const a = await addAudio(t.w, CRED, seconds, { method });
        await wait(300);
        if (until) {
            await waitFor(() => until(t));
        }
        return Object.assign(t, { a });
    };

    // ---------------- end credits skipped: up next before them, then at their start the book is finished and the next starts
    {
        const { w, calls, doc, a, pm } = await credBook(28 * 60 - 6, null, null, null, t => !!upNextShown(t.doc)); // 6 s before the end credits
        const banner = doc.querySelector('.abp-upnext');
        check('up next in the last seconds before the end credits', !!upNextShown(doc) && banner.textContent.includes('Saga Book Two') && /Up next in 6 s/.test(banner.textContent), banner && banner.textContent);
        await seekTo(w, a, 28 * 60 + 1, () => finished(calls) === 1 && nextStarted(calls) === 1); // the story is over
        check('end credits skipped: book marked finished', finished(calls) === 1);
        check('end credits skipped: next book started', nextStarted(calls) === 1);
        check('end credits skipped: no stop needed (the next book replaces it)', !stopSent(calls, pm));
        check('banner closed', !upNextShown(doc));
        w.close();
    }

    // ---------------- cancelled up next: finished and stopped at the end credits, nothing plays next
    {
        const { w, calls, doc, a, pm } = await credBook(28 * 60 - 6);
        doc.querySelector('.abp-upnext [data-act="cancel"]').click();
        check('cancel hides up next', !upNextShown(doc));
        check('hidden up next is out of reach of focus (not only faded out)', doc.querySelector('.abp-upnext').classList.contains('hide'));
        await seekTo(w, a, 28 * 60 - 0.3); // the end credits' start, the moment the player looks
        check('cancelled: no next book', !nextStarted(calls));
        check('cancelled: finished and stopped at the end credits', finished(calls) === 1 && stopSent(calls, pm) && !w.__dogearPlayer.item());
        const toasts = (doc.querySelector('.abp-toasts') || {}).textContent || '';
        check('cancelled: says it\'s finished', /Finished: Saga Book One/.test(toasts), toasts);
        w.close();
    }

    // ---------------- auto-play off, skip on: the book ends where the end credits start
    {
        const { w, calls, a, pm } = await credBook(28 * 60 - 2, { AutoPlayNextInSeries: false });
        check('skip on, auto-play off: nothing before the end credits', !finished(calls) && !stopSent(calls, pm));
        await seekTo(w, a, 28 * 60 + 1, () => finished(calls) === 1 && stopSent(calls, pm));
        check('skip on, auto-play off: finished and stopped at the end credits, nothing next', finished(calls) === 1 && stopSent(calls, pm) && !nextStarted(calls));
        w.close();
    }

    // ---------------- picked end credits play to the book's end, then the book is finished and the next starts
    {
        const { w, calls, doc, pm, a } = await credBook(20 * 60);
        await openQueue(w);
        doc.querySelector('.abp-player .abp-chapter-list [data-chapter="3"]').click();
        await wait(500);
        check('picked end credits play: not stopped, not finished at their start', a.currentTime === 28 * 60 && !stopSent(calls, pm) && !finished(calls), a.currentTime);
        await seekTo(w, a, 30 * 60 - 6, () => !!upNextShown(doc));
        check('picked end credits: up next counts down to the book\'s end', !!upNextShown(doc) && /Up next in 6 s/.test(upNextShown(doc).textContent), upNextShown(doc) && upNextShown(doc).textContent);
        await playToEnd(w, a);
        check('picked end credits: at the book\'s end, finished and the next book', finished(calls) === 1 && nextStarted(calls) === 1 && !stopSent(calls, pm));
        w.close();
    }

    // ---------------- picked end credits whose stream reads a moment before their start (a transcode from there can begin
    // at the frame before): still picked
    {
        const { w, calls, doc, pm, a } = await credBook(20 * 60);
        await openQueue(w); // the open player looks at each second of the stream (timeupdate)
        doc.querySelector('.abp-player .abp-chapter-list [data-chapter="3"]').click();
        await wait(300);
        playTo(w, a, 28 * 60 - 0.03);
        await wait(300);
        playTo(w, a, 28 * 60 + 1);
        await wait(300);
        check('picked end credits read a moment before their start: still picked (not finished, not stopped)', !finished(calls) && !stopSent(calls, pm) && !a.paused,
            { finished: finished(calls), stop: stopSent(calls, pm) });
        w.close();
    }

    // ---------------- next chapter on the last chapter: the book ends (the end credits are skipped, not picked)
    {
        const { w, calls, doc, pm } = await credBook(20 * 60, { AutoPlayNextInSeries: false });
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(300);
        check('next chapter into skipped end credits: finished and stopped, the credits not played', finished(calls) === 1 && stopSent(calls, pm) && stoppedAt(pm) === 20 * MIN, stoppedAt(pm));
        w.close();
    }
    {
        const { w, calls, doc, pm } = await credBook(20 * 60);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(300);
        check('next chapter into skipped end credits: finished, then the next book', finished(calls) === 1 && nextStarted(calls) === 1 && !stopSent(calls, pm));
        w.close();
    }
    {
        // ... while a start of another book is on its way: that book replaces this one, so the end asks no Stop (which
        // would keep that start from playing, as any Stop overtaking a start does).
        const { w, calls, doc, pm, hub } = await setup('#/home', Object.assign({}, CRED_ROUTES, { __cfg: Object.assign({}, CFG16, { AutoPlayNextInSeries: false }),
            __play: plan => new Promise(resolve => setTimeout(() => resolve(plan), 600)) }));
        await addAudio(w, CRED, 20 * 60);
        await wait(300);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-book="book2"] [data-card-act="play"]').click(); // the server answers in 0.6 s
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(1500);
        const item = hub.item() && hub.item().Id;
        check('next chapter into skipped end credits while another book\'s start is on its way: finished, no Stop, that book plays', finished(calls) === 1
            && !stopSent(calls, pm) && multiFiles.some(f => f.ItemId === item), { finished: finished(calls), stop: stopSent(calls, pm), item });
        w.close();
    }

    // ---------------- next chapter while a seek out of picked end credits is on its way (a transcode's, while Jellyfin
    // gets the new stream), before any look: the pick is over where the seek goes, so the book ends, the credits not
    // picked again
    {
        const { w, calls, doc, pm, pmOptions, hub } = await credBook(20 * 60, { AutoPlayNextInSeries: false }, null, 'Transcode');
        await openQueue(w);
        doc.querySelector('.abp-player .abp-chapter-list [data-chapter="3"]').click();
        await waitFor(() => !hub.seeking(), 2000);
        await wait(300);
        const picked = hub.position() === 28 * MIN && !finished(calls) && !stopSent(calls, pm);
        pmOptions.delay = 1500;
        pm.seek(20 * MIN); // Jellyfin's slider, back into chapter 2, and Next at once, before any look
        doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(300);
        check('next chapter while a seek out of picked end credits is on its way: the book ends, the credits not picked again', picked && finished(calls) === 1 && stopSent(calls, pm),
            { picked, finished: finished(calls), stop: stopSent(calls, pm), at: hub.position() / TICKS });
        w.close();
    }

    // ---------------- skip off: the end credits play; up next in the book's last seconds; the next book starts at its end
    const PLAY_CREDITS = { SkipCredits: false };
    {
        const { w, calls, doc, pm, a } = await credBook(28 * 60 - 6, PLAY_CREDITS); // 6 s before the end credits
        check('skip off: no up next before the end credits', !upNextShown(doc));
        await seekTo(w, a, 28 * 60 + 1); // into the end credits
        check('skip off: end credits play (not stopped)', a.currentTime === 28 * 60 + 1 && !stopSent(calls, pm), a.currentTime);
        check('skip off: the book is not over at the end credits (not finished, no next book)', !finished(calls) && !nextStarted(calls));
        await seekTo(w, a, 30 * 60 - 6, () => !!upNextShown(doc)); // the end credits' last seconds
        const banner = doc.querySelector('.abp-upnext');
        check('skip off: up next shown in the book\'s last seconds', !!upNextShown(doc) && banner.textContent.includes('Saga Book Two'), banner && banner.textContent);
        await playToEnd(w, a);
        check('skip off: played to the end, book marked finished', finished(calls) === 1);
        check('skip off: played to the end, next book started', nextStarted(calls) === 1);
        check('skip off: banner closed', !upNextShown(doc));
        w.close();
    }

    // ---------------- up next counting down on a hidden page (a locked phone): no look each second for its label, one as
    // it shows
    {
        const { w, doc } = await credBook(28 * 60 - 6, null, null, null, t => !!upNextShown(t.doc)); // 6 s before the end credits
        setHidden(doc, true);
        await wait(1200); // a wake set while the page showed (at most a second away) runs
        let looks = 0; // each look asks for the browser's media session first (hookMediaControls)
        Object.defineProperty(w.navigator, 'mediaSession', { get: () => { looks++; return undefined; }, configurable: true });
        await wait(3000);
        const hidden = looks;
        setHidden(doc, false);
        await wait(300);
        check('up next counting down, the page hidden: no look in 3 s, one as it shows', hidden === 0 && looks > 0, hidden + ' ' + looks);
        w.close();
    }
    {
        const { w, calls, doc, pm, a } = await credBook(30 * 60 - 6, PLAY_CREDITS);
        doc.querySelector('.abp-upnext [data-act="cancel"]').click();
        await playToEnd(w, a);
        check('skip off, cancelled: the end credits play out, finished at the end, no stop sent, nothing next', finished(calls) === 1 && !stopSent(calls, pm) && !nextStarted(calls));
        w.close();
    }

    // ---------------- up next at 3x with a 10 s countdown: Jellyfin's queue read once, the countdown from 10 s. A seek
    // back's reset, counted in the book's time, came after the countdown's start (above 1 + 15/countdown), and each look
    // in between read the queue again, at once, with no countdown
    {
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, { 'Audiobooks/Books/book5': Object.assign({}, credits, { Settings: { Speed: 3 } }) }));
        const reads = countCalls(t.pm, 'getPlaylist');
        const a = await addAudio(t.w, CRED, 28 * 60 - 28); // 28 s of the book before the end credits: 9.3 s at 3x
        await waitFor(() => !!upNextShown(t.doc), 2000);
        await wait(500);
        const banner = t.doc.querySelector('.abp-upnext');
        check('up next at 3x with a 10 s countdown: Jellyfin\'s queue read once, the card from 10 s', a.playbackRate === 3 && reads() <= 2 && !!upNextShown(t.doc)
            && /Up next in 10 s/.test(banner.textContent), { rate: a.playbackRate, reads: reads(), card: banner && banner.textContent });
        t.w.close();
    }

    // ---------------- up next counting down, then paused and a seek back before it: the card goes (it stayed, frozen, and
    // its Start now ended the book from wherever it was); paused in the book's last seconds, it counts down once it plays
    {
        const { w, doc, a } = await credBook(28 * 60 - 6, null, null, null, t => !!upNextShown(t.doc));
        a.pause();
        await turns();
        await seekTo(w, a, 20 * 60);
        check('up next counting down, paused, then a seek back: the card goes', !upNextShown(doc));
        await seekTo(w, a, 28 * 60 - 5);
        check('...paused in the book\'s last seconds: no countdown yet', !upNextShown(doc));
        w.__t.player.unpause();
        await waitFor(() => !!upNextShown(doc), 1000);
        check('...which counts down once it plays', !!upNextShown(doc) && /Up next in [45] s/.test(upNextShown(doc).textContent), upNextShown(doc) && upNextShown(doc).textContent);
        w.close();
    }

    // ---------------- a moment a check waits for comes while the player is being looked at: still woken for
    // (a busy machine's timer fires a little early, and the clock has passed the moment by the time the next wake is
    // set): the book of a playing file that couldn't be loaded is asked for again 5 s on, not at some later look.
    {
        const { w, calls } = await setup('#/home');
        const realNow = w.Date.now.bind(w.Date), setT = w.setTimeout.bind(w), clearT = w.clearTimeout.bind(w);
        let skew = 0, early = false, bump = false;
        w.Date.now = () => realNow() + skew;
        w.setTimeout = (fn, ms, ...args) => {
            if (!early && ms > 4500 && ms <= 5000) { // the retry's wake (the last one set): the clock on to 5 ms short of it, then 10 ms on just after
                const due = w.Date.now() + ms - 5;
                return setT(() => { early = true; skew += due - w.Date.now(); bump = true; fn(...args); }, 20);
            }
            return setT(fn, ms, ...args);
        };
        w.clearTimeout = id => {
            if (bump) { bump = false; skew += 10; } // scheduleWake clears the old timer just before it reads the clock
            return clearT(id);
        };
        const get = w.ApiClient.getJSON;
        let fails = 1;
        w.ApiClient.getJSON = url => {
            const answer = get(url);
            if (fails && /Resolve\/aaaa1111/.test(url)) {
                fails--;
                answer.catch(() => {});
                return REFUSED(); // the server busy for a moment
            }
            return answer;
        };
        const resolves = () => calls.filter(c => c.path === 'Audiobooks/Resolve/aaaa1111aaaa1111aaaa1111aaaa1111').length;
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(500);
        check('a moment come while looking: the book asked for again at once', early && resolves() === 2, { early, resolves: resolves() });
        w.close();
    }

    // ---------------- a last file shorter than Jellyfin measured (VBR): its end is the book's end; a stop there isn't
    {
        const { w, calls, doc, a } = await credBook(29 * 60, PLAY_CREDITS, 29 * 60 + 30); // the file ends 30 s before the measured length
        await seekTo(w, a, 29 * 60 + 24, () => !!upNextShown(doc));
        check('last file shorter than measured: Up next counts down to its real end', !!upNextShown(doc) && /Up next in 6 s/.test(upNextShown(doc).textContent), upNextShown(doc) && upNextShown(doc).textContent);
        await playToEnd(w, a);
        check('last file shorter than measured: its end finishes the book and starts the next', finished(calls) === 1 && nextStarted(calls) === 1);
        w.close();
    }
    {
        // A transcode from 14:00 whose stream ends a minute in (the transcode stopped, the server restarting).
        const { w, calls, pm, a } = await credBook(14 * 60, null, null, 'Transcode');
        await playToEnd(w, a, 60);
        check('an end far short of the measured length (the stream cut short): not finished, nothing next', !finished(calls) && !nextStarted(calls));
        check('the stream cut short: jellyfin-web asks for a new one from there', pm.errors.length === 1 && pm.errors[0].retried && pm.errors[0].ticks === 15 * MIN, JSON.stringify(pm.errors));
        w.close();
    }
    {
        const { w, calls, pm, a } = await credBook(29 * 60, PLAY_CREDITS);
        await seekTo(w, a, 29 * 60 + 30);
        pm.stop(); // the listener's Stop there (Jellyfin's bar, the notification): no end from the element
        await wait(400);
        check('skip off: a stop in the end credits, short of the end: not finished, nothing next', !finished(calls) && !nextStarted(calls));
        w.close();
    }

    // ---------------- auto-play off and skip off: credits play, nothing else happens
    {
        const { w, calls } = await setup('#/home', Object.assign({}, CRED_ROUTES, { __cfg: { SkipCredits: false, AutoPlayNextInSeries: false } }));
        const a = await addAudio(w, CRED, 10);
        await wait(300);
        check('skip off: opening credits play', a.currentTime === 10, a.currentTime);
        await seekTo(w, a, 28 * 60 + 2); // into the end credits
        await wait(300);
        check('skip off: end credits play', a.currentTime === 28 * 60 + 2, a.currentTime);
        check('auto-play off: nothing at the credits', !posted(calls, 'Audiobooks/Books/book5/Finished').length && !posted(calls, 'Audiobooks/Books/book6/Play').length);
        w.close();
    }

    // ---------------- smart rewind after a pause, however it was resumed (the player asks DogEar how far)
    {
        const { w } = await setup('#/home', CRED_ROUTES);
        let now = Date.now();
        w.Date.now = () => now;
        const a = await addAudio(w, CRED, 5 * 60);
        await wait(1300);
        a.pause();
        await wait(1200);
        now += 2 * 60 * 1000; // two minutes away
        a.play();               // e.g. from the lock screen
        await wait(1200);
        check('smart rewind: 5 s after two minutes', a.currentTime === 5 * 60 - 5, a.currentTime);
        a.pause();
        await wait(1200);
        now += 3 * 1000; // a moment
        a.play();
        await wait(1200);
        check('smart rewind: nothing after a moment', a.currentTime === 5 * 60 - 5, a.currentTime);
        w.close();
    }

    // ---------------- Play after a long pause: goes on where another device got to (dogear-bug-paused-device-play-old-place)
    {
        // Paused in the multi-file book's second file at 100 s; `away` ms later the page's requests are answered by
        // answer(xhr), 200 ms on (never, when it gives nothing: the request's own timeout). plan: the server's place.
        const paused = async (answer, { away = 60000, method, plan = { StartIndex: 1, StartPositionTicks: 200 * TICKS }, planIn = 0, pmDelay, credits } = {}) => {
            const t = await setup('#/home', Object.assign({}, credits && SPLIT_ROUTES, credits && { 'Audiobooks/Books/book6': book6, __cfg: CFG16 }, pmDelay && { __pm: { delay: pmDelay } }, { __play: (p, q) => wait(planIn).then(() => (q.bookPositionTicks != null || q.chapterIndex != null ? byPlace(multi)(p, q) : Object.assign(p, plan))) }));
            const { w } = t, asked = [];
            let shift = 0;
            const now = w.Date.now.bind(w.Date);
            w.Date.now = () => now() + shift;
            w.XMLHttpRequest = function () {
                const xhr = this;
                xhr.headers = {};
                xhr.open = (m, url) => { xhr.method = m; xhr.url = url; };
                xhr.setRequestHeader = (k, v) => { xhr.headers[k] = v; };
                xhr.send = () => {
                    asked.push(xhr);
                    const a = answer(xhr);
                    setTimeout(() => {
                        Object.assign(xhr, a ? { status: 200, responseText: typeof a === 'string' ? a : JSON.stringify(a) } : { status: 0, responseText: '' });
                        xhr.onloadend();
                    }, a ? 200 : xhr.timeout);
                };
            };
            const file = (credits ? SPLIT_IDS : MULTI_IDS)[1], a = await addAudio(w, file, 100, { method });
            await wait(1300);
            if (credits) {
                await openQueue(w);
            }
            t.pm.pause();
            await wait(1200);
            shift = away;
            const at = () => playingItem(t) === file ? Math.round(t.hub.position() / TICKS) : playingItem(t);
            return Object.assign(t, { a, asked, at, later: ms => { shift += ms; }, was: at(), plays: () => posted(t.calls, `Audiobooks/Books/${credits ? 'book5' : 'book2'}/Play`).length,
                toasts: () => (t.doc.querySelector('.abp-toasts') || {}).textContent || '' });
        };
        const YES = () => ({ Moved: true }), NO = () => ({ Moved: false });

        for (const method of ['DirectPlay', 'Transcode']) {
            const t = await paused(YES, { method });
            t.pm.unpause();
            await wait(100);
            check(`play after a long pause (${method}): asked first, still paused`, t.asked.length === 1 && t.player.paused() && t.at() === t.was, t.at());
            const u = new URL(t.asked[0].url), ms = Number(u.searchParams.get('pausedMs'));
            check(`play after a long pause (${method}): asks about this book and this pause, signed in, for 1.5 s at most`, t.asked[0].method === 'GET'
                && u.pathname === '/Audiobooks/Books/book2/Elsewhere' && ms > 60000 && ms < 63000 && /DeviceId="dev1".*Token="token"/.test(t.asked[0].headers.Authorization)
                && t.asked[0].timeout === 1500, t.asked[0].url);
            await wait(2500);
            check(`play after a long pause (${method}): the book went on elsewhere: plays from there`, !t.player.paused() && t.at() >= 200 && t.at() < 205 && t.plays() === 1, t.at());
            check(`play after a long pause (${method}): ...and says where it was here`, t.toasts().includes('Here it was at 6:41') || t.toasts().includes('Here it was at 6:40'), t.toasts());
            t.w.close();
        }
        {
            const t = await paused(YES, { plan: { StartIndex: 2, StartPositionTicks: 30 * TICKS } });
            t.pm.playPause();
            await wait(2500);
            check('play after a long pause: went on elsewhere into another file', playingItem(t) === MULTI_IDS[2] && !t.player.paused(), t.at());
            t.w.close();
        }
        for (const [name, answer] of [['nothing elsewhere', NO], ['no answer in time', () => null], ['an answer that isn\'t DogEar\'s', () => '<html>']]) {
            const t = await paused(answer);
            t.pm.unpause();
            await wait(1900);
            check(`play after a long pause, ${name}: plays on here`, !t.player.paused() && t.plays() === 0 && t.at() < t.was + 3 && t.at() >= t.was - 6 && !t.toasts(), t.at());
            t.w.close();
        }
        {
            const t = await paused(YES, { away: 5000 });
            t.pm.unpause();
            await turns();
            check('play after a short pause: at once, nothing asked', !t.player.paused() && t.asked.length === 0);
            t.w.close();
        }
        for (const [name, set] of [
            ['with no network', t => Object.defineProperty(t.w.navigator, 'onLine', { value: false, configurable: true })],
            ['in a SyncPlay group', t => { t.pm.syncPlayEnabled = true; }]]) {
            const t = await paused(YES);
            set(t);
            t.player.unpause();
            await turns();
            check(`play after a long pause ${name}: at once, nothing asked`, !t.player.paused() && t.asked.length === 0, t.asked.length);
            t.w.close();
        }
        {
            const t = await paused(YES);
            t.pm.unpause();
            await wait(50);
            t.pm.unpause();
            await wait(2500);
            check('play twice after a long pause: one question, one start', t.asked.length === 1 && t.plays() === 1 && !t.player.paused(), t.asked.length);
            t.w.close();
        }
        for (const answer of [YES, NO]) {
            const t = await paused(answer);
            t.pm.unpause();
            await wait(50);
            t.pm.pause();
            await wait(2500);
            check(`play after a long pause, then Pause before the answer (${answer().Moved}): stays paused here`, t.player.paused() && t.plays() === 0 && t.at() === t.was, t.at());
            t.pm.unpause();
            await wait(2500);
            check('... and the next Play asks again', !t.player.paused() && t.asked.length === 2 && t.plays() === (answer().Moved ? 1 : 0), t.asked.length);
            t.w.close();
        }
        {
            const t = await paused(YES);
            t.pm.unpause();
            await wait(50);
            t.pm.stop();
            await wait(2500);
            check('play after a long pause, then Stop before the answer: stopped', !t.hub.item() && t.plays() === 0);
            t.w.close();
        }
        for (const method of ['DirectPlay', 'Transcode']) {
            const t = await paused(YES, { method });
            t.pm.unpause();
            await wait(50);
            t.pm.seek(50 * TICKS);
            await wait(2500);
            check(`play after a long pause, then a seek before the answer (${method}): plays from the place picked`, !t.player.paused() && t.plays() === 0 && t.at() >= 50 && t.at() < 54, t.at());
            t.w.close();
        }
        {
            const t = await paused(YES);
            t.pm.unpause();
            await wait(50);
            const song = t.itemFor('5555000000000000000000000000aaaa');
            t.pm.play({ items: [song] });
            await wait(2500);
            check('play after a long pause, then another item before the answer: that one plays', playingItem(t) !== MULTI_IDS[1], t.at());
            check('... and the book isn\'t started', t.plays() === 0);
            t.w.close();
        }
        // The answer came, and the start it led to waits for the server's plan: the old file is still loaded.
        for (const [name, press] of [['DogEar\'s button', t => t.doc.querySelector('.abp-player [data-act="play"]').click()], ['Jellyfin\'s Play', t => t.pm.playPause()]]) {
            const t = await paused(YES, { planIn: 1500 });
            if (name[0] === 'D') {
                await openQueue(t.w);
                await wait(300);
            }
            t.pm.unpause();
            await wait(400);
            press(t);
            await wait(300);
            check(`play after a long pause, ${name} again while the newer place loads: the old place doesn't play`, t.plays() === 1 && t.player.paused() && t.at() === t.was, t.at());
            await wait(3000);
            check('... and the newer place does', !t.player.paused() && t.at() >= 200 && t.plays() === 1, t.at());
            t.w.close();
        }
        {
            const t = await paused(YES, { planIn: 1500 });
            t.pm.unpause();
            await wait(400);
            t.pm.pause();
            await wait(3500);
            check('play after a long pause, then Pause while the newer place loads: comes paused there', t.player.paused() && t.at() === 200 && t.plays() === 1, t.at());
            t.pm.unpause();
            await wait(500);
            check('... and Play plays it', !t.player.paused() && t.at() >= 200, t.at());
            t.w.close();
        }
        {
            const t = await paused(YES, { planIn: 1500 });
            t.pm.unpause();
            await wait(400);
            t.pm.pause();
            await wait(100);
            t.pm.unpause();
            await wait(3500);
            check('play after a long pause, Pause and Play again while the newer place loads: plays there', !t.player.paused() && t.at() >= 200 && t.plays() === 1, t.at());
            t.w.close();
        }
        for (const answer of [YES, NO]) {
            const t = await paused(answer);
            t.pm.unpause();
            await wait(50);
            t.pm.nextTrack();
            await wait(3000);
            check(`play after a long pause, then Next into the next file before the answer (${answer().Moved}): it plays`, playingItem(t) === MULTI_IDS[2] && !t.player.paused(), t.at());
            t.w.close();
        }
        {
            const t = await paused(YES);
            await openQueue(t.w);
            await wait(300);
            t.pm.unpause();
            await wait(50);
            const back = t.doc.querySelector('.abp-player [data-act="prev"]');
            back.click();
            await wait(50);
            back.click(); // the chapter's start, then the chapter before: the file before
            await wait(3000);
            check('play after a long pause, then DogEar\'s Previous into another file before the answer: it plays', !t.player.paused() && t.at() !== t.was, t.at());
            t.w.close();
        }
        {
            // A place picked while paused, then left: another device's play since is newer than that pick.
            const t = await paused(YES, { away: 0 });
            t.pm.seek(50 * TICKS);
            await wait(100);
            t.later(60000);
            t.pm.unpause();
            await wait(2500);
            const ms = t.asked.length && Number(new URL(t.asked[0].url).searchParams.get('pausedMs'));
            check('play long after a place picked while paused: asks since the pick, goes to the newer place', t.asked.length === 1 && ms >= 60000 && ms < 61000 && t.at() >= 200, { ms, at: t.at() });
            t.w.close();
        }
        {
            // The same file, played from Jellyfin's page of it, its start still on its way.
            const t = await paused(YES);
            t.pm.unpause();
            await wait(50);
            t.pm.play({ items: [t.itemFor(MULTI_IDS[1])], startPositionTicks: 0 });
            await wait(2500);
            check('play after a long pause, then the same file from its start before the answer: from its start', !t.player.paused() && t.at() < 10 && t.plays() === 0, t.at());
            t.w.close();
        }
        {
            // The same once jellyfin-web has the start and is asking the server how to stream it: a move of its own.
            const t = await paused(YES, { planIn: 300, pmDelay: 600 });
            t.pm.unpause();
            await wait(900);
            const loading = t.plays() === 1 && !!t.hub.moving() && t.at() === t.was;
            t.pm.pause();
            await wait(100);
            t.pm.unpause();
            await wait(3000);
            check('play after a long pause, Pause and Play again as jellyfin-web loads the newer place: plays there', loading && !t.player.paused() && t.at() >= 200, { loading, at: t.at() });
            t.w.close();
        }
        {
            // Next into the skipped end credits ends the book; the server takes its time to mark it finished.
            const t = await paused(YES, { credits: true });
            const ajax = t.w.ApiClient.ajax;
            t.w.ApiClient.ajax = req => (/Finished/.test(req.url) ? wait(1000).then(() => ajax(req)) : ajax(req));
            t.pm.unpause();
            await wait(50);
            t.doc.querySelector('.abp-player [data-act="next"]').click();
            await wait(4000);
            check('play after a long pause, then Next into the skipped end credits before the answer: the next book plays', !t.plays()
                && posted(t.calls, 'Audiobooks/Books/book6/Play').length === 1, { plays: t.plays(), next: posted(t.calls, 'Audiobooks/Books/book6/Play').length });
            t.w.close();
        }
        {
            // A page frozen before the answer, and woken by another Play before the old answer is handled.
            const t = await paused(NO);
            t.pm.unpause();
            await wait(50);
            t.later(60 * 60000);
            t.pm.unpause();
            await wait(1000);
            check('play after a long pause, a Play an hour later before the first one\'s answer: asks again and plays', t.asked.length === 2 && !t.player.paused(), t.asked.length);
            t.w.close();
        }
        {
            // A Pause between two files, after a chapter picked in another file: the next chapter picked comes paused, with
            // the question still unanswered.
            const t = await paused(() => null, { pmDelay: 400 });
            const list = i => t.doc.querySelector(`.abp-player .abp-chapter-list [data-chapter="${i}"]`).click();
            await openQueue(t.w);
            t.pm.unpause();
            await wait(50);
            list(2);
            await waitFor(() => !playingItem(t), 1300);
            const between = !playingItem(t) && t.asked[0].status === undefined;
            t.pm.pause(t.player);
            await wait(50);
            list(0);
            await wait(4000);
            check('play after a long pause, a chapter in another file, Pause between the files, another chapter: stays paused', between && playingItem(t) === MULTI_IDS[0] && t.player.paused(), { between, at: t.at(), paused: t.player.paused() });
            t.w.close();
        }
        // A place picked in the old file meanwhile: the newer place still plays, and isn't lost to a skip from the old one.
        for (const method of ['DirectPlay', 'Transcode']) {
            for (const [name, seek] of [['DogEar\'s skip', t => t.doc.querySelector('.abp-player [data-act="back"]').click()], ['a seek on Jellyfin\'s bar', t => t.pm.seek(70 * TICKS)]]) {
                const t = await paused(YES, { method, planIn: 1500 });
                await openQueue(t.w);
                t.pm.unpause();
                await wait(400);
                seek(t);
                await wait(4000);
                check(`play after a long pause, then ${name} while the newer place loads (${method}): the newer place plays`, !t.player.paused() && t.at() >= 200 && t.at() < 206, t.at());
                t.w.close();
            }
        }
        {
            const t = await paused(YES, { planIn: 1500 });
            t.pm.unpause();
            await wait(400);
            t.pm.seek(70 * TICKS);
            t.pm.pause();
            await wait(4000);
            check('play after a long pause, then a seek and a Pause while the newer place loads: comes paused there', t.player.paused() && t.at() === 200, t.at());
            t.pm.unpause();
            await wait(1500);
            check('... and Play plays it', !t.player.paused() && t.at() >= 200 && t.at() < 204, t.at());
            t.w.close();
        }
        for (const again of [false, true]) {
            // The Play given back was refused; a minute later the book has gone on elsewhere.
            let moved = false;
            const t = await paused(() => ({ Moved: moved }), { planIn: 1500 });
            t.media.playRejects = () => 'NotAllowedError';
            t.pm.unpause();
            await wait(500);
            const refused = t.player.paused();
            t.media.playRejects = null;
            moved = true;
            t.later(60000);
            t.pm.unpause();
            await wait(400);
            t.pm.pause();
            if (again) {
                await wait(100);
                t.pm.unpause();
            }
            await wait(4000);
            check(`a Play refused, then one that finds a newer place, and Pause${again ? ' and Play' : ''} while it loads: ${again ? 'plays' : 'paused'} there`, refused
                && t.player.paused() === !again && t.at() >= 200 && t.at() < 206, { refused, at: t.at(), paused: t.player.paused() });
            t.w.close();
        }
        {
            // No answer in time and the Play that waited refused: the next Play plays here at once, or it never would.
            const t = await paused(() => null);
            t.media.playRejects = () => 'NotAllowedError';
            t.pm.unpause();
            await wait(1900);
            const refused = t.player.paused();
            t.media.playRejects = null;
            t.pm.unpause();
            await wait(100);
            check('play after a long pause, no answer in time and refused by the browser: the next Play plays at once', refused && t.asked.length === 1 && !t.player.paused(), { refused, asked: t.asked.length });
            t.w.close();
        }
        {
            // Jellyfin's Play between the two files: a Play already, DogEar's button says so.
            const t = await paused(YES, { planIn: 300, pmDelay: 600, plan: { StartIndex: 2, StartPositionTicks: 30 * TICKS } });
            await openQueue(t.w);
            const button = () => t.doc.querySelector('.abp-player [data-act="play"]').title;
            t.pm.unpause();
            await waitFor(() => !playingItem(t), 3000);
            const before = button();
            t.player.unpause();
            await wait(50);
            check('play after a long pause, Jellyfin\'s Play between the files: DogEar\'s button shows Pause', !playingItem(t) && before === 'Play' && button() === 'Pause', { before, now: button() });
            await wait(2000);
            check('... and it plays', playingItem(t) === MULTI_IDS[2] && !t.player.paused(), t.at());
            t.w.close();
        }
        {
            // A browser that plays only within a tap refuses the Play that waited: the next one plays at once, with the
            // whole pause's rewind (5 s, past 5 minutes), and one long after asks again.
            const t = await paused(NO);
            t.media.playRejects = () => 'NotAllowedError';
            t.pm.unpause();
            await wait(500);
            const refused = t.player.paused();
            t.later(6 * 60000);
            t.pm.unpause();
            await wait(500);
            const again = t.asked.length;
            t.media.playRejects = null;
            t.pm.unpause();
            await wait(100);
            check('play after a long pause, refused by the browser: asked again minutes later, and the Play just after plays at once', refused && again === 2
                && t.asked.length === 2 && !t.player.paused() && t.at() === t.was - 5, { refused, again, asked: t.asked.length, at: t.at(), was: t.was });
            t.w.close();
        }
        {
            // A page frozen while the answer was on its way.
            const t = await paused(YES);
            t.pm.unpause();
            await wait(50);
            t.later(60 * 60000);
            await wait(2500);
            check('play after a long pause, the answer an hour late: stays paused', t.player.paused() && t.plays() === 0 && t.at() === t.was, t.at());
            t.w.close();
        }
        {
            // Another file picked in Now Playing's queue, the book started by Jellyfin's own Play (no start of DogEar's).
            const t = await paused(YES);
            const release = gateNext(t.deps, MULTI_IDS[2]);
            t.pm.unpause();
            await wait(50);
            t.pm.setCurrentPlaylistItem(t.pm.playlist[2].PlaylistItemId);
            await wait(500);
            check('play after a long pause, then a queue pick still loading at the answer: the book isn\'t started', t.plays() === 0);
            release();
            await wait(500);
            check('... and the pick plays', playingItem(t) === MULTI_IDS[2], t.at());
            t.w.close();
        }
    }

    // ---------------- library browser: collapsible groups, remembered, expand/collapse all, narrator grouping
    {
        const { w, calls, doc } = await setup('#/home', { 'Audiobooks/Books': [Object.assign({}, single.Book, { Narrators: ['Ray Porter'], Genres: ['Sci-Fi'] }), Object.assign({}, multi.Book, { Narrators: ['Michael Kramer'], Genres: ['Fantasy'] })] });
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        let b = doc.querySelector('.abp-browser');
        b.querySelector('[data-act="group"]').click();
        await wait(30);
        await pick(doc, 'author');
        const head = () => doc.querySelector('.abp-browser [data-group="Andy Weir"]');
        head().click();
        check('group collapses', head().closest('.abp-group').classList.contains('abp-collapsed') && !head().closest('.abp-group').querySelector('.abp-card'));
        check('collapsed group remembered', JSON.parse(w.localStorage.getItem('abp.browser.collapsed.author')).indexOf('Andy Weir') >= 0);
        w.history.back();
        await wait(300);
        check('back closes the library page', !doc.querySelector('.abp-browser'));
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        check('still collapsed when reopened', head().getAttribute('aria-expanded') === 'false');
        head().click();
        check('expands again with its cards', head().getAttribute('aria-expanded') === 'true' && !!head().closest('.abp-group').querySelector('.abp-card'));
        b = doc.querySelector('.abp-browser');
        b.querySelector('[data-act="collapse-all"]').click();
        check('collapse all', b.querySelectorAll('.abp-group.abp-collapsed').length === 2 && !b.querySelector('.abp-card'));
        b.querySelector('.abp-filter').value = 'final';
        b.querySelector('.abp-filter').dispatchEvent(new w.Event('input'));
        await wait(200);
        check('search shows matches even in collapsed groups', b.querySelectorAll('.abp-card').length === 1);
        b.querySelector('.abp-filter').value = '';
        b.querySelector('.abp-filter').dispatchEvent(new w.Event('input'));
        await wait(200);
        b.querySelector('[data-act="expand-all"]').click();
        check('expand all', !b.querySelector('.abp-group.abp-collapsed') && b.querySelectorAll('.abp-card').length === 2);
        b.querySelector('[data-act="group"]').click();
        await wait(30);
        await pick(doc, 'narrator');
        await wait(100);
        check('narrator grouping asks for people', calls.some(c => c.path === 'Audiobooks/Books' && c.query.people === 'true'));
        check('grouped by narrator', !!b.querySelector('[data-group="Ray Porter"]') && !!b.querySelector('[data-group="Michael Kramer"]'));
        b.querySelector('[data-act="group"]').click();
        await wait(30);
        await pick(doc, 'genre');
        check('grouped by genre', !!b.querySelector('[data-group="Sci-Fi"]') && !!b.querySelector('[data-group="Fantasy"]'));
        w.close();
    }
    for (const [act, how] of [['collapse-all', 'filter'], ['collapse-all', 'search'], ['expand-all', 'filter'], ['expand-all', 'search']]) {
        // Collapse all or Expand all under a filter or a search (Unplayed, or "sanderson": Andy Weir's group hidden): the
        // groups shown take it, the hidden one keeps its state (Collapse all saved only the groups shown, Expand all none:
        // Andy Weir's opened)
        const collapse = act === 'collapse-all';
        const { w, doc } = await setup('#/home', { __storage: { 'abp.browser.collapsed.author': JSON.stringify(collapse ? ['Andy Weir'] : ['Andy Weir', 'Brandon Sanderson']) } });
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(300);
        const b = doc.querySelector('.abp-browser'), filter = b.querySelector('.abp-filter');
        const groups = () => [...b.querySelectorAll('.abp-group-title')].map(g => g.getAttribute('data-group') + ':' + (g.getAttribute('aria-expanded') === 'true' ? 'open' : 'shut')).join();
        const narrow = async on => {
            if (how === 'filter') {
                b.querySelector('[data-act="filter"]').click();
                await wait(30);
                await pick(doc, on ? 'unplayed' : 'all');
            } else {
                filter.value = on ? 'sanderson' : '';
                filter.dispatchEvent(new w.Event('input'));
                await wait(200);
            }
        };
        await narrow(true);
        const during = groups();
        b.querySelector('[data-act="' + act + '"]').click();
        await wait(30);
        const shown = groups();
        if (how === 'search') { // the first group shown, by hand, then the page drawn again: both kept while it lasts
            b.querySelector('.abp-group-title').click();
            const flipped = groups();
            await narrow(true);
            check(`${collapse ? 'Collapse' : 'Expand'} all under a search, then a group's title: shown at once, and kept as the page is drawn again`,
                shown === 'Brandon Sanderson:' + (collapse ? 'shut' : 'open') && flipped === 'Brandon Sanderson:' + (collapse ? 'open' : 'shut') && groups() === flipped, { shown, flipped, after: groups() });
            b.querySelector('.abp-group-title').click();
        }
        await narrow(false);
        const want = 'Andy Weir:shut,Brandon Sanderson:' + (collapse ? 'shut' : 'open');
        check(`${collapse ? 'Collapse' : 'Expand'} all under a ${how}: the groups shown take it, the one hidden keeps its state`, /^Brandon Sanderson:[a-z]+$/.test(during) && groups() === want,
            { during, after: groups(), stored: w.localStorage.getItem('abp.browser.collapsed.author') });
        w.close();
    }
    {
        // Collapse all before the library page's first answer, nothing shown yet: nothing changes (it saved none, and every
        // group opened)
        const { w, doc } = await setup('#/home', { __storage: { 'abp.browser.collapsed.author': '["Andy Weir"]' } });
        await wait(900);
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => (new URL(url).pathname === '/Audiobooks/Books' ? getJSON(url).then(x => wait(1000).then(() => x)) : getJSON(url));
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(100);
        const b = doc.querySelector('.abp-browser');
        b.querySelector('[data-act="collapse-all"]').click();
        await wait(1500);
        const groups = [...b.querySelectorAll('.abp-group-title')].map(g => g.getAttribute('data-group') + ':' + g.getAttribute('aria-expanded')).join();
        check('Collapse all before the library page\'s first answer: nothing changes', groups === 'Andy Weir:false,Brandon Sanderson:true',
            { groups, stored: w.localStorage.getItem('abp.browser.collapsed.author') });
        w.close();
    }

    // ---------------- the library page's toolbar: opened searching for an author (the series page's link), the view's name
    // and count, the grouping remembered, the filters, the search box, and its load failing
    {
        const books = [
            Object.assign({}, single.Book, { Narrators: ['Ray Porter'], DateAdded: '2024-01-01' }), // started
            Object.assign({}, multi.Book, { Narrators: ['Michael Kramer'], DateAdded: '2025-01-01' }), // not started
            Object.assign({}, multi.Book, { Id: 'book9', Title: 'The Well of Ascension', SeriesIndex: 2, Narrators: ['Michael Kramer'], DateAdded: '2023-01-01',
                Progress: { IsStarted: true, IsFinished: true } })
        ];
        const { w, doc, calls } = await setup('#/home', { 'Audiobooks/Books': books });
        await wait(600);
        w.location.hash = '#/list?parentId=fedc0000000000000000000000000002&serverId=srv1';
        await wait(800);
        doc.querySelector('.abp-series [data-act="author"]').click();
        await wait(300);
        const b = doc.querySelector('.abp-browser');
        const box = b.querySelector('.abp-searchbox'), filter = b.querySelector('.abp-filter');
        const shown = () => [...b.querySelectorAll('.abp-card')].map(c => c.getAttribute('data-book')).join();
        const groups = () => [...b.querySelectorAll('.abp-group-title')].map(g => g.getAttribute('data-group')).join();
        const view = () => [b.querySelector('.abp-view-title').textContent, b.querySelector('.abp-count').textContent, b.querySelector('.abp-count').classList.contains('hide')];
        check('library page opened searching for an author: the search box shows it, the author\'s books, their count, the view\'s name', !box.classList.contains('hide')
            && filter.value === 'Brandon Sanderson' && shown() === 'book2,book9' && view().join() === 'Authors,2,false'
            && calls.some(c => c.path === 'Audiobooks/Books' && c.query.people === 'true'), { box: box.className, value: filter.value, shown: shown(), view: view() });
        b.querySelector('[data-act="search"]').click();
        check('...the search button keeps the box while it holds a search', !box.classList.contains('hide'));
        filter.value = '';
        filter.dispatchEvent(new w.Event('input'));
        await wait(200);
        b.querySelector('[data-act="search"]').click();
        const hid = box.classList.contains('hide');
        b.querySelector('[data-act="search"]').click();
        check('...emptied, the search button hides the box, then shows it again', hid && !box.classList.contains('hide') && doc.activeElement === filter);
        b.querySelector('[data-act="group"]').click();
        await wait(30);
        const marked = [...[...doc.querySelectorAll('.abp-menu')].pop().querySelectorAll('.check:not([style])')].map(i => i.closest('[data-id]').getAttribute('data-id')).join();
        await pick(doc, 'narrator');
        check('...grouped by narrator: every book, the view\'s name, the grouping remembered', shown() === 'book2,book9,book1' && groups() === 'Michael Kramer,Ray Porter'
            && view().join() === 'Narrators,3,false' && w.localStorage.getItem('abp.browser.group') === 'narrator', { shown: shown(), groups: groups(), view: view() });
        check('...the Group by menu marks the grouping shown', marked === 'author', marked);
        const head = () => b.querySelector('[data-group="Ray Porter"]'), chevron = () => head().querySelector('.abp-chev').classList;
        head().click();
        const shut = chevron().contains('chevron_right') && !chevron().contains('expand_more');
        head().click();
        check('...a group\'s chevron follows it shut and open', shut && chevron().contains('expand_more') && !chevron().contains('chevron_right'));
        const filtered = [];
        for (const mode of ['inprogress', 'unplayed', 'finished']) {
            b.querySelector('[data-act="filter"]').click();
            await wait(30);
            await pick(doc, mode);
            filtered.push(mode + ':' + shown() + ':' + b.querySelector('.abp-count').textContent);
        }
        check('...the filters: in progress, unplayed, played', filtered.join(' ') === 'inprogress:book1:1 unplayed:book2:1 finished:book9:1', filtered.join(' '));
        b.querySelector('[data-act="filter"]').click();
        await wait(30);
        await pick(doc, 'recent');
        b.querySelector('[data-act="group"]').click();
        await wait(30);
        await pick(doc, 'title');
        check('...recently added, by title: the newest first, the groups in that order', shown() === 'book2,book9,book1' && groups() === 'T,P', { shown: shown(), groups: groups() });
        filter.value = 'nothing like it';
        filter.dispatchEvent(new w.Event('input'));
        await wait(200);
        check('...a search that matches nothing says so', /Nothing matches\./.test(b.querySelector('.abp-groups').textContent) && view().join() === 'Books,0,false', view());
        w.close();
    }
    {
        // The library page's load failing, with nothing else on its way: it says so
        const { w, doc } = await setup('#/home');
        await wait(900);
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => (new URL(url).pathname === '/Audiobooks/Books' ? wait(300).then(REFUSED) : getJSON(url));
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(600);
        const b = doc.querySelector('.abp-browser');
        check('the library page\'s load failing: it says so, no count', /Could not load audiobooks\./.test(b.querySelector('.abp-groups').textContent)
            && b.querySelector('.abp-count').textContent === '', b.querySelector('.abp-groups').textContent);
        w.close();
    }
    {
        // The library page drawn, then its refresh failing (a favourite changed): its books and their count stay, and it
        // says so (dogear-page-wiped-on-refresh-failure)
        const { w, doc } = await setup('#/home');
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(300);
        const b = doc.querySelector('.abp-browser'), count = b.querySelector('.abp-count');
        const drawn = count.textContent + (count.classList.contains('hide') ? ' hidden' : '');
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => (new URL(url).pathname === '/Audiobooks/Books' ? wait(300).then(REFUSED) : getJSON(url));
        doc.querySelector('.abp-shelf .abp-card [data-card-act="favorite"]').click(); // a refresh of the pages showing books
        await wait(1000);
        check('the library page\'s refresh failing: its books and count stay, and it says so', drawn === '2' && b.querySelectorAll('.abp-card').length === 2
            && !count.classList.contains('hide') && /Could not refresh audiobooks/.test(doc.querySelector('.abp-toasts').textContent), { drawn, text: b.querySelector('.abp-groups').textContent, count: count.className });
        w.close();
    }
    {
        // A library with no books: the advice, no count
        const { w, doc } = await setup('#/home', { 'Audiobooks/Books': [] });
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(300);
        const b = doc.querySelector('.abp-browser');
        check('the library page with no books: the advice, no count', /No audiobooks found\. Books need to be in a library/.test(b.querySelector('.abp-groups').textContent)
            && b.querySelector('.abp-count').classList.contains('hide'), b.querySelector('.abp-groups').textContent);
        w.close();
    }

    // ---------------- series page lists books missing from the library
    {
        const { w, doc } = await setup('#/home', {
            'Audiobooks/Series/Missing': [{ Sequence: '2', Title: 'The Well of Ascension', Year: 2009 }, { Sequence: '8', Title: 'Ghostbloods', Upcoming: true }],
            'Audiobooks/Books': [multi.Book]
        });
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-book="book2"] [data-card-act="info"]').click();
        await wait(150);
        doc.querySelector('.abp-book [data-act="series"]').click();
        await wait(200);
        const rows = [...doc.querySelectorAll('.abp-series .abp-missing-row')].map(r => r.textContent);
        check('missing books listed', rows.length === 2 && rows[0].includes('The Well of Ascension') && /coming/i.test(rows[1]), rows.join(' | '));
        check('no New badge on a book that isn\'t new', !doc.querySelector('.abp-series .abp-new-badge'));
        w.close();
    }

    // ---------------- links from the health report open the book
    {
        const hex = 'dddd4444dddd4444dddd4444dddd4444';
        const { w, doc } = await setup('#/home?abpBook=' + hex, { ['Audiobooks/Books/' + hex]: Object.assign({}, single, { Book: Object.assign({}, single.Book, { Id: hex }) }) });
        await wait(800);
        check('health link opens the book', !!doc.querySelector('.abp-book') && !w.location.hash.includes('abpBook'), w.location.hash);
        w.close();
    }

    // ---------------- voice boost: the player's own sound path, built from a tap, switched per book
    {
        const { w, doc, calls, media, hub } = await setup('#/home', { __audio: true, __cfg: CFG16 });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        check('no sound path until the listener asks', media.audio.contexts.length === 0 && hub.contextState() === 'none');
        await openQueue(w);
        const btn = doc.querySelector('.abp-player [data-act="boost"]');
        check('boost button offered', !!btn);
        btn.click();
        const path = () => media.audio.route(media.audio.sourceNodes[0]).join(' > ');
        check('boost on: the player\'s sound path, built from the tap, with the compressor in', media.audio.contexts.length === 1 && hub.boostOn()
            && path() === 'source > gain > compressor > gain > gain > gain > destination' && btn.classList.contains('buttonActive'), path());
        const boostSaves = () => calls.filter(c => c.type === 'POST' && c.path === 'Audiobooks/Books/book1/Settings').map(c => c.body.Boost);
        check('boost remembered per book, on the server', boostSaves().join() === 'true' && w.localStorage.getItem('abp.boost.book1') === null, boostSaves().join());
        btn.click();
        check('boost off: straight through, remembered', !hub.boostOn() && path() === 'source > gain > gain > gain > destination' && boostSaves().join() === 'true,false', path());
        check('one sound path, kept', media.audio.contexts.length === 1 && media.audio.sources === 1);
        w.close();
    }
    {
        const { w, doc } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        check('no Web Audio: no boost button', !doc.querySelector('.abp-player [data-act="boost"]'));
        w.close();
    }

    // ---------------- voice boost tapped between two files (the player holds none until the next one is ready): not
    // "isn't available in this browser"
    {
        const toasts = [];
        const { w, doc, media, deps, hub } = await setup('#/home', { __audio: true, __cfg: CFG16, __deps: { toast: text => toasts.push(text) } });
        const a = await addAudio(w, multiFiles[0].ItemId, 4 * 60);
        await wait(1300);
        await openQueue(w);
        const release = gateNext(deps, multiFiles[1].ItemId);
        media.finish(a);
        await wait(300);
        const between = !hub.item();
        doc.querySelector('.abp-player [data-act="boost"]').click();
        check('voice boost between two files: the book isn\'t playing yet, not a browser without it', between && toasts.length === 1 && /once the book plays/.test(toasts[0]), toasts.join(' | '));
        release();
        await wait(500);
        w.close();
    }

    // ---------------- voice boost the player refuses for the book's stream (from another server, without CORS): not
    // "isn't available in this browser", which has Web Audio
    {
        const toasts = [];
        const { w, doc, hub } = await setup('#/home', { __audio: true, __cfg: CFG16, __deps: { toast: text => toasts.push(text) } });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        hub.boost = () => false;
        doc.querySelector('.abp-player [data-act="boost"]').click();
        check('voice boost refused for the book\'s stream: couldn\'t be turned on, not a browser without it', toasts.length === 1 && /couldn't be turned on/.test(toasts[0]), toasts.join(' | '));
        w.close();
    }
    {
        // ... and the sound path failing to build (the browser refusing a new AudioContext) for a book of the server's:
        // not blamed on the book
        const toasts = [];
        const { w, doc, hub } = await setup('#/home', { __audio: true, __cfg: CFG16, __deps: { toast: text => toasts.push(text) } });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        w.AudioContext = function () { throw new Error('refused'); };
        doc.querySelector('.abp-player [data-act="boost"]').click();
        check('voice boost, the sound path failing: couldn\'t be turned on, not blamed on the book', toasts.length === 1 && /couldn't be turned on/.test(toasts[0])
            && !/book/.test(toasts[0]) && !hub.boostOn(), toasts.join(' | '));
        w.close();
    }

    // ---------------- combine or convert from the book's ⋮ menu (admins)
    // Opens a book's Combine screen from its page; returns the screen and the menu entry's text.
    const openCombineScreen = async (doc, id) => {
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-book="' + id + '"] [data-card-act="info"]').click();
        await wait(150);
        doc.querySelector('.abp-book [data-act="more"]').click();
        await wait(50);
        const entry = [...doc.querySelectorAll('.abp-menu')].pop().querySelector('[data-id="combine"]');
        const label = entry ? entry.textContent : '';
        await pick(doc, 'combine');
        await wait(150);
        return { box: doc.querySelector('.abp-combine-dialog .abp-combine'), label };
    };
    const checkedOf = (box, attr) => [...box.querySelectorAll('[' + attr + '][aria-checked="true"]')].map(b => b.getAttribute(attr));
    const choose = async (box, attr, value) => { box.querySelector('[' + attr + '="' + value + '"]').click(); await wait(30); };
    const combineButton = box => box.querySelector('[data-act="combine"]');
    {
        const { w, calls, doc } = await setup('#/home', {
            'Audiobooks/Books/book2/Edit': { ItemId: 'book2', Title: 'The Final Empire', FolderTitle: 'The Final Empire', Genres: [], Narrators: [] },
            'Audiobooks/Books/book2/Combine': { State: 'none', FileCount: 3, CannotCombine: null, CannotConvert: null, Codecs: ['mp3'], OriginalFiles: 0, OriginalBytes: 0 },
            'Audiobooks/Books': [multi.Book]
        });
        await wait(900);
        const { box, label } = await openCombineScreen(doc, 'book2');
        check('combine: the menu entry of a multi-file book', /Combine or convert/.test(label), label);
        check('combine offered for multi-file books', box && box.textContent.includes('3 files (MP3)') && !!combineButton(box));
        check('combine: one file in AAC by default for MP3 files', checkedOf(box, 'data-one').join() === 'true' && checkedOf(box, 'data-format').join() === 'aac' &&
            combineButton(box).textContent === 'Combine into one m4b' && !combineButton(box).disabled, combineButton(box).textContent);
        const mp3 = () => box.querySelector('[data-format="mp3"]');
        check('combine: the current format is marked, and can still be combined into', /Current/.test(mp3().textContent) && !mp3().disabled &&
            !/Current/.test(box.querySelector('[data-format="aac"]').textContent));
        check('combine: three formats with what they mean', box.querySelectorAll('[data-format]').length === 3 && /smallest files/.test(box.querySelector('[data-format="opus"]').textContent) &&
            /chapter tags/.test(mp3().textContent));
        check('combine: says which files are joined without re-encoding', /Files that are all in that format, with the same settings, are joined without re-encoding\./.test(box.textContent), box.textContent);
        await choose(box, 'data-one', 'false');
        check('combine: keeping the files drops the default format', checkedOf(box, 'data-format').length === 0 && combineButton(box).disabled && combineButton(box).textContent === 'Pick a format');
        check('combine: files already in a format can\'t be converted to it', mp3().disabled && !box.querySelector('[data-format="opus"]').disabled);
        await choose(box, 'data-one', 'true');
        check('combine: one file again brings the default back', checkedOf(box, 'data-format').join() === 'aac');
        await choose(box, 'data-format', 'opus');
        check('combine: a picked format names the result', checkedOf(box, 'data-format').join() === 'opus' && combineButton(box).textContent === 'Combine into one Opus m4b');
        check('combine: the picked row keeps the focus', doc.activeElement === box.querySelector('[data-format="opus"]'));
        await choose(box, 'data-one', 'false');
        check('combine: a picked format stays when keeping the files', checkedOf(box, 'data-format').join() === 'opus' && combineButton(box).textContent === 'Convert to Opus');
        combineButton(box).click();
        await wait(50);
        const ask = doc.querySelector('.abp-confirm .text').textContent;
        check('combine: asks first, saying it takes time', /Convert the files of "The Final Empire" to Opus\?/.test(ask) && /few minutes/.test(ask), ask);
        doc.querySelector('.abp-confirm [data-id="ok"]').click();
        await wait(150);
        const sent = posted(calls, 'Audiobooks/Books/book2/Combine');
        check('combine started', sent.length === 1);
        check('combine: sends the files and the format', sent.length === 1 && sent[0].body.OneFile === false && sent[0].body.Format === 'opus', JSON.stringify(sent[0] && sent[0].body));
        w.close();
    }
    // a book of Opus files is combined in Opus: copied, so quickly, unless the server says their settings differ
    for (const JoinsInto of ['opus', null]) {
        const { w, doc } = await setup('#/home', {
            'Audiobooks/Books/book2/Edit': { ItemId: 'book2', Title: 'The Final Empire', FolderTitle: 'The Final Empire', Genres: [], Narrators: [] },
            'Audiobooks/Books/book2/Combine': { State: 'none', FileCount: 3, CannotCombine: null, CannotConvert: null, Codecs: ['opus'], JoinsInto, OriginalFiles: 0, OriginalBytes: 0 },
            'Audiobooks/Books': [multi.Book]
        });
        await wait(900);
        const { box } = await openCombineScreen(doc, 'book2');
        check('combine: Opus files are combined in Opus by default', checkedOf(box, 'data-format').join() === 'opus' && combineButton(box).textContent === 'Combine into one Opus m4b');
        combineButton(box).click();
        await wait(50);
        const ask = doc.querySelector('.abp-confirm .text').textContent;
        check(JoinsInto ? 'combine: joining without re-encoding isn\'t said to take long' : 'combine: files of one format with different settings are said to take time',
            (JoinsInto ? /into one Opus m4b\?$/ : /into one Opus m4b\? This can take a few minutes\.$/).test(ask), ask);
        doc.querySelector('.abp-confirm [data-id="cancel"]').click();
        w.close();
    }
    {
        // a one-file book is converted: no format until one is picked, and the server's reason is shown when it says no
        const { w, calls, doc } = await setup('#/home', {
            'Audiobooks/Books/book1/Edit': { ItemId: 'book1', Title: 'Project Hail Mary', FolderTitle: 'Project Hail Mary', Genres: [], Narrators: [] },
            'Audiobooks/Books/book1/Combine': { State: 'none', FileCount: 1, CannotCombine: 'The book is already one file.', CannotConvert: null, Codecs: ['aac'], OriginalFiles: 0, OriginalBytes: 0 },
            'Audiobooks/Books': [single.Book]
        });
        const ajax = w.ApiClient.ajax;
        w.ApiClient.ajax = req => {
            if (req.type === 'POST' && /\/Combine$/.test(req.url)) {
                calls.push({ type: 'POST', path: 'Audiobooks/Books/book1/Combine', body: JSON.parse(req.data), dataType: req.dataType });
                return Promise.reject({ status: 400, text: () => Promise.resolve(JSON.stringify({ State: 'failed', Message: 'The book is playing. Stop it first.' })) }); // a response's body, as text
            }
            return ajax(req);
        };
        await wait(900);
        const { box, label } = await openCombineScreen(doc, 'book1');
        check('convert: the menu entry of a one-file book', /Convert format/.test(label) && !/Combine/.test(label), label);
        check('convert: a one-file book has no choice of files', box && box.textContent.includes('one file (AAC)') && !box.querySelector('[data-one]'));
        check('convert: no format until one is picked', checkedOf(box, 'data-format').length === 0 && combineButton(box).disabled && combineButton(box).textContent === 'Pick a format');
        check('convert: not to the format it is in', box.querySelector('[data-format="aac"]').disabled && /Current/.test(box.querySelector('[data-format="aac"]').textContent));
        await choose(box, 'data-format', 'mp3');
        check('convert: a picked format', !combineButton(box).disabled && combineButton(box).textContent === 'Convert to MP3');
        combineButton(box).click();
        await wait(50);
        const ask = doc.querySelector('.abp-confirm .text').textContent;
        check('convert: asks first', /^Convert "Project Hail Mary" to MP3\?/.test(ask), ask);
        doc.querySelector('.abp-confirm [data-id="ok"]').click();
        await wait(150);
        const sent = posted(calls, 'Audiobooks/Books/book1/Combine');
        check('convert: sends one file kept, the format, and reads the answer as JSON', sent.length === 1 && sent[0].body.OneFile === false && sent[0].body.Format === 'mp3' && sent[0].dataType === 'json',
            JSON.stringify(sent[0]));
        const toasts = (doc.querySelector('.abp-toasts') || {}).textContent || '';
        check('convert: the server\'s reason when it says no', /The book is playing\. Stop it first\./.test(toasts) && !combineButton(box).disabled, toasts);
        w.close();
    }
    {
        // During a job, Delete original files asks for the status while a poll is out, and the poll fails: still one poll.
        const running = { State: 'running', Message: 'Converting', Percent: 10, FileCount: 3, CannotCombine: null, CannotConvert: null, Codecs: ['mp3'], OriginalFiles: 3, OriginalBytes: 1 << 30 };
        const { w, calls, doc } = await setup('#/home', {
            'Audiobooks/Books/book2/Edit': { ItemId: 'book2', Title: 'The Final Empire', FolderTitle: 'The Final Empire', Genres: [], Narrators: [] },
            'Audiobooks/Books/book2/Combine': running,
            'Audiobooks/Books': [multi.Book]
        });
        await wait(900);
        const { box } = await openCombineScreen(doc, 'book2');
        const asks = () => calls.filter(c => c.path === 'Audiobooks/Books/book2/Combine' && c.type === 'GET').length;
        check('combine status: a running job is shown', box && /Converting/.test(box.textContent) && !!box.querySelector('[data-act="delete-originals"]'));
        const getJSON = w.ApiClient.getJSON, held = [];
        w.ApiClient.getJSON = url => (/\/Combine$/.test(url) ? (calls.push({ type: 'GET', path: 'Audiobooks/Books/book2/Combine' }), new Promise((ok, no) => held.push({ ok, no }))) : getJSON(url));
        await wait(2100); // the poll asks, and its answer is held
        box.querySelector('[data-act="delete-originals"]').click();
        await wait(50);
        doc.querySelector('.abp-confirm [data-id="ok"]').click();
        await wait(100); // the delete asks too
        check('combine status: the poll and the delete both asked', held.length === 2, String(held.length));
        held[1].ok(JSON.parse(JSON.stringify(running))); // the delete's answer: still running, the next poll in 2 s
        await wait(20);
        held[0].no(new Error('busy')); // the poll's answer fails
        await wait(20);
        w.ApiClient.getJSON = getJSON;
        const before = asks();
        await wait(4500);
        check('combine status: one poll every 2 s after a failed one', asks() - before === 2, String(asks() - before));
        w.close();
    }
    {
        // The page hidden during a job (a phone locked): its status isn't asked for until the page shows, then at once;
        // a failed poll too.
        const running = { State: 'running', Message: 'Converting', Percent: 10, FileCount: 3, CannotCombine: null, CannotConvert: null, Codecs: ['mp3'], OriginalFiles: 0, OriginalBytes: 0 };
        const { w, calls, doc, routes } = await setup('#/home', {
            'Audiobooks/Books/book2/Edit': { ItemId: 'book2', Title: 'The Final Empire', FolderTitle: 'The Final Empire', Genres: [], Narrators: [] },
            'Audiobooks/Books/book2/Combine': running,
            'Audiobooks/Books': [multi.Book]
        });
        await wait(900);
        const { box } = await openCombineScreen(doc, 'book2');
        const asks = () => calls.filter(c => c.path === 'Audiobooks/Books/book2/Combine' && c.type === 'GET').length;
        // Hidden for 10 s, then shown: the asks while hidden, those at once as it shows, and those of the next 4.5 s.
        const hideAndShow = async () => {
            const before = asks();
            setHidden(doc, true);
            await wait(10000);
            const hidden = asks() - before;
            setHidden(doc, false);
            const atOnce = asks() - before - hidden;
            await wait(4500);
            return [hidden, atOnce, asks() - before - hidden - atOnce].join();
        };
        const first = await hideAndShow();
        check('combine status, the page hidden: not asked for, then at once as it shows, then every 2 s', first === '0,1,2', first);
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => (/book2\/Combine$/.test(url) ? getJSON(url).then(REFUSED) : getJSON(url));
        await wait(2100); // a poll that fails
        const failed = await hideAndShow();
        w.ApiClient.getJSON = getJSON;
        check('... the same after a poll that failed', failed === '0,1,2', failed);
        setHidden(doc, true);
        await wait(3000);
        routes['Audiobooks/Books/book2/Combine'] = Object.assign({}, running, { State: 'done', Message: 'Done', Percent: 100 });
        setHidden(doc, false);
        await wait(50);
        const toasts = (doc.querySelector('.abp-toasts') || {}).textContent || '';
        check('... and a job that ended meanwhile is told as the page shows', /Combined\./.test(toasts) && /Done/.test(box.textContent), toasts);
        const ended = asks();
        setHidden(doc, true);
        setHidden(doc, false);
        await wait(4500);
        check('... and not asked about again', asks() === ended, asks() - ended);
        w.close();
    }
    {
        // A job that ended while the page was hidden, long enough for Jellyfin to have the new file as another item: the
        // book's old id is gone (404). Said, and no longer asked about.
        const { w, doc, routes } = await setup('#/home', {
            'Audiobooks/Books/book2/Edit': { ItemId: 'book2', Title: 'The Final Empire', FolderTitle: 'The Final Empire', Genres: [], Narrators: [] },
            'Audiobooks/Books/book2/Combine': { State: 'running', Message: 'Converting', Percent: 10, FileCount: 3, CannotCombine: null, CannotConvert: null, Codecs: ['mp3'], OriginalFiles: 0, OriginalBytes: 0 },
            'Audiobooks/Books': [multi.Book]
        });
        await wait(900);
        const { box } = await openCombineScreen(doc, 'book2');
        setHidden(doc, true);
        await wait(2500);
        const asks = countCalls(w.ApiClient, 'getJSON', url => /Books\/book2\/Combine$/.test(url));
        delete routes['Audiobooks/Books/book2/Combine']; // setup's 404, as Jellyfin answers
        setHidden(doc, false);
        await wait(50);
        const toasts = (doc.querySelector('.abp-toasts') || {}).textContent || ''; // how the job ended isn't known
        await wait(4500);
        check('combine status, the book another item by the time the page shows: said, asked about once, not told as combined',
            asks() === 1 && /files have changed/.test(box.textContent) && !/Converting/.test(box.textContent) && !toasts, { asks: asks(), text: box.textContent, toasts });
        w.close();
    }
    {
        // The dialog closed while the page is hidden: nothing is asked as it shows.
        const { w, calls, doc } = await setup('#/home', {
            'Audiobooks/Books/book2/Edit': { ItemId: 'book2', Title: 'The Final Empire', FolderTitle: 'The Final Empire', Genres: [], Narrators: [] },
            'Audiobooks/Books/book2/Combine': { State: 'running', Message: 'Converting', Percent: 10, FileCount: 3, CannotCombine: null, CannotConvert: null, Codecs: ['mp3'], OriginalFiles: 0, OriginalBytes: 0 },
            'Audiobooks/Books': [multi.Book]
        });
        await wait(900);
        await openCombineScreen(doc, 'book2');
        const asks = () => calls.filter(c => c.path === 'Audiobooks/Books/book2/Combine' && c.type === 'GET').length;
        setHidden(doc, true);
        await wait(3000);
        doc.querySelector('.abp-combine-dialog .btnCancel').click();
        await wait(300);
        const before = asks();
        setHidden(doc, false);
        await wait(4500);
        check('combine status, the dialog closed while the page is hidden: not asked for as it shows', !doc.querySelector('.abp-combine-dialog') && asks() === before, asks() - before);
        w.close();
    }
    {
        // R4's refusal of Delete originals while a change runs is a 503 with DogEar's own words (ToolsController): the
        // toast says them (dogear-delete-originals-message; found: the page's fixed words). The other answers are the
        // refusal reasons' tests (reasonOf).
        const done = { State: 'done', Message: 'Done', Percent: 100, FileCount: 1, CannotCombine: null, CannotConvert: null, Codecs: ['aac'], OriginalFiles: 3, OriginalBytes: 1 << 30 };
        const { w, doc } = await setup('#/home', {
            'Audiobooks/Books/book2/Edit': { ItemId: 'book2', Title: 'The Final Empire', FolderTitle: 'The Final Empire', Genres: [], Narrators: [] },
            'Audiobooks/Books/book2/Combine': done,
            'Audiobooks/Books': [multi.Book]
        });
        const ajax = w.ApiClient.ajax;
        const running = 'A change is running, or the cleanup after a stopped one is due: try again when it ends.';
        w.ApiClient.ajax = req => (req.type === 'DELETE' && /\/Originals$/.test(req.url)
            ? Promise.reject(refusal(503, JSON.stringify({ State: 'failed', Message: running }))) : ajax(req));
        await wait(900);
        const { box } = await openCombineScreen(doc, 'book2');
        const button = box && box.querySelector('[data-act="delete-originals"]');
        if (button) {
            button.click();
            await wait(50);
            doc.querySelector('.abp-confirm [data-id="ok"]').click();
            await wait(300);
        }
        const toasts = (doc.querySelector('.abp-toasts') || {}).textContent || '';
        check('Delete originals refused while a change runs (503): the toast says DogEar\'s reason', !!button && toasts.includes(running), toasts);
        w.close();
    }
    {
        // Deleted, and the files' new state not to be had: the button goes all the same. And a choice picked keeps the
        // focus without scrolling the dialog.
        const { w, doc } = await setup('#/home', {
            'Audiobooks/Books/book2/Edit': { ItemId: 'book2', Title: 'The Final Empire', FolderTitle: 'The Final Empire', Genres: [], Narrators: [] },
            'Audiobooks/Books/book2/Combine': { State: 'none', FileCount: 3, CannotCombine: null, CannotConvert: null, Codecs: ['mp3'], OriginalFiles: 3, OriginalBytes: 1 << 30 },
            'Audiobooks/Books': [multi.Book]
        });
        await wait(900);
        const { box } = await openCombineScreen(doc, 'book2');
        const focus = w.HTMLElement.prototype.focus, focused = [];
        w.HTMLElement.prototype.focus = function (o) { focused.push([this.getAttribute('data-format'), !!(o && o.preventScroll)].join()); return focus.apply(this, arguments); };
        box.querySelector('.abp-choice[data-format="opus"]').click();
        w.HTMLElement.prototype.focus = focus;
        check('combine: a choice picked keeps the focus, the dialog not scrolled', focused.join(' ') === 'opus,true', focused.join(' '));
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => (/\/Combine$/.test(url) ? REFUSED() : getJSON(url));
        const button = () => box.querySelector('[data-act="delete-originals"]'), had = !!button();
        button().click();
        await wait(50);
        doc.querySelector('.abp-confirm [data-id="ok"]').click();
        await wait(300);
        check('Original files deleted, the dialog\'s refresh failing: no longer offered', had && !button() && !!combineButton(box), box.textContent.slice(0, 200));
        w.close();
    }
    {
        // Back, then Combine before its Back has come (a slow TV): nothing asked, and the dialog closes (its confirm took
        // Back's history step, so the job was asked for and the Combine dialog stayed open for good)
        const { w, calls, doc } = await setup('#/home', {
            'Audiobooks/Books/book2/Edit': { ItemId: 'book2', Title: 'The Final Empire', FolderTitle: 'The Final Empire', Genres: [], Narrators: [] },
            'Audiobooks/Books/book2/Combine': { State: 'none', FileCount: 3, CannotCombine: null, CannotConvert: null, Codecs: ['mp3'], OriginalFiles: 0, OriginalBytes: 0 },
            'Audiobooks/Books': [multi.Book]
        });
        await wait(900);
        const { box } = await openCombineScreen(doc, 'book2');
        doc.querySelector('.abp-combine-dialog .btnCancel').click();
        combineButton(box).click();
        await wait(400);
        const asked = !!doc.querySelector('.abp-confirm'), open = !!doc.querySelector('.abp-combine-dialog');
        check('combine: Back, then Combine before its Back has come: nothing asked, the dialog closed', !asked && !open && !posted(calls, 'Audiobooks/Books/book2/Combine').length, { asked, open });
        w.close();
    }

    // ================================================================ 1.6.1: reaching the player reliably
    // Opens the library and presses a book's play button.
    const playFromLibrary = async (doc, id) => {
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-book="' + id + '"] [data-card-act="play"]').click();
    };

    // ---------------- Android: the app's own player starts the book (jellyfin-web's playbackManager), no server round trip
    {
        const { w, calls, doc, pm, hub } = await setup('#/home');
        w.NavigationHelper = { goBack() {}, playbackManager: pm }; // the app hands the page jellyfin-web's own
        const plays = recordPlays(pm);
        await wait(900);
        await playFromLibrary(doc, 'book2');
        await wait(400);
        const play = calls.find(c => c.path === 'Audiobooks/Books/book2/Play');
        check('android: server only plans', play && play.query.deliver === 'false');
        check('android: started locally', plays.length === 1 && plays[0].ids.length === 3 && plays[0].serverId === 'srv1' && plays[0].startIndex === 0, JSON.stringify(plays));
        check('android: playing on DogEar\'s player', hub.item() && hub.item().Id === multiFiles[0].ItemId);
        await wait(1300);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="stop"]').click();
        check('android: stop is local', pm.stopCalls === 1 && !hub.item() && !calls.some(c => c.path === 'Audiobooks/Control'));
        await wait(8200);
        check('android: no retry once it started', plays.length === 1);
        w.close();
    }

    // ---------------- browsers: DogEar's player hands DogEar jellyfin-web's playbackManager; play, skip and stop stay on
    // the device
    {
        const { w, calls, doc, pm, hub } = await setup('#/home');
        check('the player made by jellyfin-web hands over its parts (no bridge)', hub.player && hub.deps && hub.deps.playbackManager === pm && hub.deps.events === w.Events
            && typeof w.AudiobooksBridge === 'undefined');
        const plays = recordPlays(pm);
        await wait(900);
        await playFromLibrary(doc, 'book2');
        await wait(400);
        const play = calls.find(c => c.path === 'Audiobooks/Books/book2/Play');
        check('browser: server only plans', play && play.query.deliver === 'false');
        check('browser: started on the device', plays.length === 1 && plays[0].serverId === 'srv1');
        await wait(1300);
        await openQueue(w);
        const a = hub.element();
        doc.querySelector('.abp-player [data-act="fwd"]').click();
        await wait(150);
        check('browser: skip seeks on the device', a.currentTime === 30 && !pm.changes.length && !calls.some(c => c.path === 'Audiobooks/Control'), a.currentTime);
        check('browser: quick response logged, not reported', !calls.some(c => c.path === 'Audiobooks/Diagnostics'));
        // The player takes 3.5 s to react to the stop: that gets reported.
        const stopNow = pm.stop;
        pm.stop = function () { setTimeout(() => stopNow.apply(pm, arguments), 3500); return Promise.resolve(); };
        doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(100);
        check('browser: stop on the device', !calls.some(c => c.path === 'Audiobooks/Control'));
        await wait(3600);
        const report = calls.find(c => c.path === 'Audiobooks/Diagnostics');
        check('browser: stopped', pm.stopCalls === 1 && !hub.item());
        check('browser: slow stop reported with its time', report && /^slow stop: 3\.\d s$/.test(report.body.Reason) && report.body.Events.some(e => e.includes('responded')), report && report.body.Reason);
        check('browser: the skip\'s seek was timed too (direct play)', report && report.body.Events.some(e => e.includes('responded {"c":"Seek"')), report && report.body.Events.join('\n'));
        w.close();
    }

    // ---------------- jellyfin-web never made DogEar's player: the server sends the book to Jellyfin's own, and it's reported
    {
        const meta = [], positions = [];
        const { w, calls, doc } = await setup('#/home', { __noPlayer: true, __before: d => fakeMediaSession(d.defaultView, meta, positions) });
        check('no player: nothing handed over', !w.__dogearPlayer.player && !w.__dogearPlayer.deps);
        await wait(900);
        await playFromLibrary(doc, 'book2');
        await wait(600);
        const play = calls.find(c => c.path === 'Audiobooks/Books/book2/Play');
        check('no player: the server delivers the book', play && play.query.deliver === undefined);
        const report = calls.find(c => c.path === 'Audiobooks/Diagnostics');
        check('no player: reported to the server log', report && report.body.Reason === 'player not loaded: jellyfin-web never asked for it' && report.body.Events.some(e => e.includes('DogEar player not loaded')),
            report && JSON.stringify(report.body.Reason));
        await wait(8200);
        check('no player: not sent again (it plays in Jellyfin\'s own player, which DogEar can\'t follow)', calls.filter(c => c.path === 'Audiobooks/Books/book2/Play').length === 1);
        check('no player: the lock screen is jellyfin-web\'s', meta.length === 1 && positions.length === 0, meta.length + ' ' + positions.length);
        // Reported at most once every two minutes (dogear-tests-timer-gaps).
        const reports = () => calls.filter(c => c.path === 'Audiobooks/Diagnostics').length;
        await wait(100000);
        await playFromLibrary(doc, 'book2');
        await wait(600);
        const at110 = reports();
        await wait(14000);
        await playFromLibrary(doc, 'book2');
        await wait(600);
        check('no player: reported again only two minutes after the last report', at110 === 1 && reports() === 2, { at110, after: reports() });
        w.close();
    }

    // ---------------- a step of the page's checks that throws each time (another script's broken DOM, here the Favorites
    // tab's), two errors by turns: each in the diagnostics once, not once a run, so they keep what came before them;
    // again a minute on, and again with the clock set back
    {
        const { w, calls, doc } = await setup('#/home', { __noPlayer: true });
        await wait(900);
        let message = null, n = 0;
        const restoreFavorites = failFavorites(doc, () => new Error(message || (n++ % 2 ? 'B' : 'A')));
        await wait(5200); // four runs of the 1 s timer at least, under the clock's switches too
        const runs = n;
        message = 'A';
        const realNow = w.Date.now;
        w.Date.now = () => realNow() + 61000;
        await wait(2100); // a run of the 1 s timer at least, under the clock's switches too
        w.Date.now = () => realNow() - 600000; // the device's clock corrected
        await wait(2100);
        restoreFavorites();
        w.Date.now = realNow; // the report's own timing by the real clock
        await playFromLibrary(doc, 'book2'); // no DogEar player: reported to the server log, with the diagnostics
        await wait(600);
        const report = calls.find(c => c.path === 'Audiobooks/Diagnostics');
        const logged = which => (report ? report.body.Events.filter(e => new RegExp(' favorites Error: ' + which + '$').test(e)).length : -1);
        check('a page check throwing at each run, two errors by turns: each in the diagnostics once, again a minute on and with the clock set back',
            runs >= 4 && logged('A') === 3 && logged('B') === 1, runs + ' runs\n' + (report && report.body.Events.join('\n')));
        w.close();
    }

    // ---------------- ... an error whose text changes each time (an id or a time in it): three lines a minute, not one a run
    {
        const { w, calls, doc } = await setup('#/home', { __noPlayer: true });
        await wait(900);
        let n = 0;
        const restoreFavorites = failFavorites(doc, () => new Error('E' + n++));
        await wait(5200); // four runs of the 1 s timer at least, under the clock's switches too
        restoreFavorites();
        await playFromLibrary(doc, 'book2');
        await wait(600);
        const report = calls.find(c => c.path === 'Audiobooks/Diagnostics');
        const lines = report ? report.body.Events.filter(e => / favorites Error: E\d+$/.test(e)).length : -1;
        check('a page check throwing an error whose text changes each time: three lines in the diagnostics, not one a run', n >= 4 && lines === 3, n + ' runs, ' + lines + ' lines');
        w.close();
    }

    // ---------------- the player added itself (jellyfin-web's plugin list left it out): why, reported once a page
    {
        const { w, calls, doc, hub } = await setup('#/home');
        hub.added = 'jellyfin-web\'s plugin list didn\'t name it; config.json read again: 200, doesn\'t name it';
        await wait(900);
        await playFromLibrary(doc, 'book2');
        await wait(600);
        const reports = () => calls.filter(c => c.path === 'Audiobooks/Diagnostics');
        const report = reports()[0];
        check('player added: the reason reported to the server log', reports().length === 1
            && report.body.Reason === 'DogEar added its player: ' + hub.added && report.body.Events.some(e => e.includes('DogEar added its player')),
            report && report.body.Reason);
        check('player added: the book plays in DogEar\'s player all the same', !!hub.item() && calls.find(c => c.path === 'Audiobooks/Books/book2/Play').query.deliver === 'false');
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() + 180000; // past the reports' two minutes
        await playFromLibrary(doc, 'book1');
        await wait(600);
        check('player added: reported once a page', reports().filter(c => c.body.Reason.startsWith('DogEar added')).length === 1, reports().map(c => c.body.Reason));
        w.close();
    }

    // ---------------- ... the device's clock set back since the last report (a TV or phone correcting its time): the
    // next one is sent, not held back for as long as the clock went back
    {
        const { w, calls, doc } = await setup('#/home', { __noPlayer: true });
        await wait(900);
        const reports = () => calls.filter(c => c.path === 'Audiobooks/Diagnostics').length;
        await playFromLibrary(doc, 'book2'); // no DogEar player: reported to the server log
        await waitFor(() => reports() === 1, 1500);
        const first = reports();
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() - 600000;
        await playFromLibrary(doc, 'book1');
        await waitFor(() => reports() === 2, 1500);
        const second = reports();
        w.Date.now = realNow;
        check('the clock set back since the last report: the next one sent', first === 1 && second === 2, first + ' ' + second);
        w.close();
    }

    // ---------------- player.js didn't load (its request failed): the rows and pages work, the server delivers books
    {
        const { w, calls, doc } = await setup('#/home', { __noPlayerScript: true });
        await wait(900);
        check('no player.js: the home rows are up', !!doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"]'));
        await playFromLibrary(doc, 'book2');
        await wait(600);
        const play = calls.find(c => c.path === 'Audiobooks/Books/book2/Play');
        check('no player.js: the library opens and the server delivers the book', !!doc.querySelector('.abp-browser') && play && play.query.deliver === undefined);
        const report = calls.find(c => c.path === 'Audiobooks/Diagnostics');
        check('no player.js: reported as such', report && report.body.Reason === 'player not loaded: player.js didn\'t run', report && report.body.Reason);
        w.close();
    }

    // ---------------- a book that doesn't start is retried once, then reported
    {
        const { w, calls, doc, pm } = await setup('#/home');
        const plays = recordPlays(pm, true); // the play goes nowhere
        await wait(900);
        await playFromLibrary(doc, 'book2');
        await wait(8600);
        check('not started: retried once', plays.length === 2);
        await wait(8300);
        const report = calls.find(c => c.path === 'Audiobooks/Diagnostics');
        check('still not started: reported to the server log', report && report.body.Reason === 'book did not start' && report.body.Events.some(e => e.includes('play')) && report.body.Events.some(e => e.includes('not started')));
        check('still not started: told the listener', /didn't start/.test(doc.body.textContent));
        w.close();
    }

    // ---------------- a start that reached the player: timed from Play as the player tells it, and reported when slow
    {
        const { w, calls, doc, pmOptions } = await setup('#/home');
        await wait(900);
        pmOptions.delay = 1600; // jellyfin-web's three round trips to the server: 4.8 s before the book plays
        await playFromLibrary(doc, 'book2');
        await wait(5500);
        const report = calls.find(c => c.path === 'Audiobooks/Diagnostics');
        check('slow start: reported with its time, as the player told it', report && /^slow start: [45]\.\d s$/.test(report.body.Reason)
            && report.body.Events.some(e => e.includes('start started')), report && report.body.Reason);
        w.close();
    }

    // ---------------- a book that reached the player but doesn't start (its stream sends nothing, and no error): reported
    {
        const { w, calls, doc, pm } = await setup('#/home', { __durations: (url, id) => (id === multiFiles[0].ItemId ? null : undefined) });
        const plays = recordPlays(pm);
        await wait(900);
        await playFromLibrary(doc, 'book2');
        await wait(16600);
        const report = calls.find(c => c.path === 'Audiobooks/Diagnostics');
        check('loaded, not started: reported 8 s after it was seen there, and not sent again', plays.length === 1 && report && report.body.Reason === 'book loaded but not started',
            plays.length + ' ' + (report && report.body.Reason));
        w.close();
    }

    // ---------------- a start is watched a minute at most: a later file's start isn't timed from its Play
    {
        const { w, calls, doc, media } = await setup('#/home');
        const realNow = w.Date.now.bind(w.Date);
        let shift = 0;
        w.Date.now = () => realNow() + shift;
        await wait(900);
        media.playRejects = 'NotAllowedError'; // the start waits for a tap
        await playFromLibrary(doc, 'book2');
        await wait(600);
        media.playRejects = null;
        shift = 2 * 3600 * 1000; // two hours on, the book's next file starts
        await addAudio(w, multiFiles[1].ItemId, 0);
        await wait(300);
        const reports = calls.filter(c => c.path === 'Audiobooks/Diagnostics').map(c => c.body.Reason);
        check('watched a minute at most: no slow start of two hours', reports.length === 0, reports);
        w.close();
    }

    // ---------------- a start under way isn't stuck: not sent again while jellyfin-web is still on its way to the book
    {
        const { w, doc, pm, pmOptions, hub } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60); // the page's first play: the player follows playbackManager from it
        await wait(900);
        const plays = recordPlays(pm);
        pmOptions.delay = 3000; // three round trips: 9 s before the book plays
        await playFromLibrary(doc, 'book2');
        await wait(10000);
        check('under way: not sent again past 8 s, and the book plays', plays.length === 1 && hub.item() && hub.item().Id === multiFiles[0].ItemId,
            plays.length + ' ' + (hub.item() && hub.item().Id));
        w.close();
    }

    // ---------------- casting: a book Jellyfin sent to the device this page controls is neither re-sent nor reported
    {
        const { w, calls, doc, pm } = await setup('#/home');
        const plays = recordPlays(pm, true); // the book plays on the other device, never in this page
        pm.getCurrentPlayer = () => ({ isLocalPlayer: false, name: 'Chrome' });
        await wait(900);
        await playFromLibrary(doc, 'book2');
        await wait(400);
        check('casting: sent once through Jellyfin', plays.length === 1 && plays[0].ids.length === 3);
        await wait(8500); // past the re-send at 8 s, which the "didn't start" message and the report come after
        check('casting: not sent again', plays.length === 1);
        check('casting: nothing reported', !calls.some(c => c.path === 'Audiobooks/Diagnostics') && !/didn't start/.test(doc.body.textContent));
        w.close();
    }

    // ---------------- Cast to device: DogEar on both ends talk through Jellyfin's SendKey commands, session to session
    // A message as jellyfin-web 12 hands it out (ApiClient.subscribe), and those sent to a session, decoded. net.fail:
    // the server refuses commands, with that status.
    const castApi = (subs, device, session, net = {}) => calls => ({
        deviceId: () => device,
        getSessions: q => Promise.resolve(q && q.DeviceId === device ? [{ Id: session, UserId: 'user1' }] : []),
        sendCommand: (id, cmd) => {
            calls.push({ type: 'POST', path: 'Sessions/' + id + '/Command', body: cmd, failed: !!net.fail });
            return net.fail ? Promise.reject(Object.assign(new Error('refused'), { status: net.fail })) : Promise.resolve();
        },
        subscribe: (types, fn) => { subs.push({ types, fn }); return () => {}; }
    });
    const castSend = (subs, from, to, op, data, user = 'user1') => subs.filter(s => s.types.includes('GeneralCommand')).forEach(s =>
        s.fn({ MessageType: 'GeneralCommand', Data: { Name: 'SendKey', ControllingUserId: user, Arguments: { Abp: op, From: from, To: to, Json: JSON.stringify(data || {}) } } }));
    const castSent = (calls, to) => posted(calls, 'Sessions/' + to + '/Command').filter(c => c.body.Name === 'SendKey' && !c.failed)
        .map(c => Object.assign({ op: c.body.Arguments.Abp, from: c.body.Arguments.From }, JSON.parse(c.body.Arguments.Json)));
    const hellosTo = (calls, to) => castSent(calls, to).filter(m => m.op === 'hello').length;
    // jellyfin-web's session player (another device this page controls, as its cast menu sets it), with what the server
    // last sent of that device (state()), and that device as its target (with a web session's commands, unless given).
    const sessionPlayer = (state = () => ({})) => ({ isLocalPlayer: false, name: 'Remote Control', id: 'remoteplayer', getPlayerState: state });
    const sessionTarget = (id, commands = ['SendKey']) => ({ id, name: 'Chrome', deviceName: 'Chrome', supportedCommands: commands });
    const A1 = single.Files[0].ItemId, [B1, B2, B3] = multiFiles.map(f => f.ItemId);

    // ---------------- ... on the device that controls: its player and now-playing bar are the other device's
    {
        const subs = [], net = {};
        const { w, calls, doc, pm } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA', net) });
        // Jellyfin's own data on the other device's session, as its session player keeps it: what it last reported, and
        // when (a new report each time, unless given: Jellyfin 12's server moves the position on between reports).
        let session = {}, reportsThere = 0;
        const playing = (item, seconds, checkIn = 'report ' + ++reportsThere) => {
            session = { Id: 'sessB', NowPlayingItem: { Id: item }, LastPlaybackCheckIn: checkIn, PlayState: { PositionTicks: seconds * TICKS, IsPaused: false } };
        };
        const away = sessionPlayer(() => session), cast = { isLocalPlayer: false, name: 'Chromecast', id: 'chromecast' };
        // jellyfin-web's playbackManager controlling another device (its cast menu): its current player is that one, with
        // the device as its target. As it gives them: a session's commands come from the server, Chromecast's are its own.
        pm.setActivePlayer(away, sessionTarget('sessB', ['SendKey', 'SendString', 'DisplayMessage']));
        const plays = recordPlays(pm);
        const realNow = w.Date.now.bind(w.Date);
        let shift = 0;
        w.Date.now = () => realNow() + shift;
        const sent = () => castSent(calls, 'sessB');
        const hellos = () => hellosTo(calls, 'sessB');
        const report = (r, from = 'sessB', user) => castSend(subs, from, 'sessA', 'state', Object.assign({ tab: 't1' }, r), user);
        await wait(1300);
        check('cast: a hello to the device Jellyfin controls, signed with this session', hellos() === 1 && sent()[0].from === 'sessA', JSON.stringify(sent()));
        await openQueue(w);
        check('cast: no answer, no player (Jellyfin\'s remote page stays)', !doc.querySelector('.abp-player'));
        playing(A1, 12 * 60);
        report({ book: 'book1', pos: 12 * MIN, paused: false, rate: 1.5, boost: false, boostOk: true, sleep: null });
        await wait(300);
        const q = sel => doc.querySelector('.abp-player ' + sel);
        const el = () => q('.abp-t-el').textContent;
        const paused = () => /play_circle_filled/.test(q('[data-act="play"] .material-icons').className);
        check('cast: its book in the player', !!q('.abp-chapter-name') && q('.abp-chapter-name').textContent.startsWith('Chapter 2'));
        check('cast: on which device', !!q('.abp-remote') && q('.abp-remote').textContent === 'Chrome' && !!q('.abp-remote .material-icons.cast') && q('.abp-remote').title === 'Playing on Chrome', q('.abp-remote') && q('.abp-remote').textContent);
        check('cast: at its speed', q('.abp-speed-label').textContent === '1.5×' && /at 1\.5×/.test(q('.abp-book-left').textContent), q('.abp-book-left').textContent);
        check('cast: where it is', el() === '2:00', el());
        await wait(2100);
        const moved = parseInt(el().split(':')[1], 10);
        check('cast: and moves on at its speed between reports', moved >= 2 && moved <= 3, el());
        q('[data-act="next"]').click();
        await wait(50);
        let m = sent().pop();
        check('cast: next chapter is sent, for that book on that page there', m.op === 'chapter' && m.n === 2 && m.book === 'book1' && m.tab === 't1', JSON.stringify(m));
        check('cast: and shown at once', q('.abp-chapter-name').textContent.startsWith('Chapter 3') && el() === '0:00', el());
        // Jellyfin's own Previous and Next (its now-playing bar, the media keys) are chapters there too.
        let count = sent().length;
        pm.previousTrack(away);
        await wait(50);
        m = sent().pop();
        check('cast: Jellyfin\'s Previous is a chapter there', sent().length === count + 1 && m.op === 'chapter' && m.n === 1 && q('.abp-chapter-name').textContent.startsWith('Chapter 2'), JSON.stringify(m));
        count = sent().length;
        pm.nextTrack(away);
        await wait(50);
        m = sent().pop();
        check('cast: and its Next', sent().length === count + 1 && m.op === 'chapter' && m.n === 2 && q('.abp-chapter-name').textContent.startsWith('Chapter 3') && el() === '0:00', JSON.stringify(m) + ' ' + el());
        q('[data-act="fwd"]').click();
        await wait(50);
        m = sent().pop();
        check('cast: a skip is sent as one (from where it is there)', m.op === 'skip' && m.n === 30 && el() === '0:30', JSON.stringify(m) + ' ' + el());
        q('[data-act="play"]').click();
        await wait(50);
        m = sent().pop();
        check('cast: pause', m.op === 'playpause' && paused());
        q('[data-act="speed"]').click();
        await wait(30);
        await pick(doc, '2');
        m = sent().pop();
        check('cast: speed', m.op === 'speed' && m.n === 2 && q('.abp-speed-label').textContent === '2×', JSON.stringify(m));
        await setSleep(doc, '30');
        m = sent().pop();
        check('cast: sleep timer, to run there', m.op === 'sleep' && m.option === '30' && /^(30:00|29:5\d)$/.test(q('.abp-sleep-label').textContent), JSON.stringify(m) + ' ' + q('.abp-sleep-label').textContent);
        check('cast: settings are saved there, not from here', !calls.some(c => /\/Settings$/.test(c.path)));
        report({ book: 'book1', pos: 25 * MIN, paused: false, rate: 2, boost: false, boostOk: true, sleep: { mode: 'time', left: 50000, paused: false } });
        await wait(1100);
        check('cast: its timer\'s last minute offers +5', !q('[data-act="sleepmore"]').classList.contains('hide') && /^0:4\d$/.test(q('.abp-sleep-label').textContent), q('.abp-sleep-label').textContent);
        q('[data-act="sleepmore"]').click();
        await wait(50);
        check('cast: +5 is sent', sent().pop().op === 'sleepmore' && /^5:4\d$/.test(q('.abp-sleep-label').textContent), q('.abp-sleep-label').textContent);
        q('[data-act="boost"]').click();
        await wait(50);
        m = sent().pop();
        check('cast: voice boost, switched there', m.op === 'boost' && m.on === true && q('[data-act="boost"]').classList.contains('buttonActive'), JSON.stringify(m));
        // Jellyfin's bar moves only at the device's reports: DogEar writes the chapter's position each second.
        const jf = jellyfinBar(w, pm, away);
        jf.update(25 * 60, 30 * 60);
        await wait(1100);
        const v = parseFloat(jf.slider.value);
        check('cast: the now-playing bar shows its chapter, moving', v > 50 && v < 56 && /^5:\d\d \/ 10:00$/.test(jf.time.textContent), v + ' ' + jf.time.textContent);
        jf.drag(25);
        await wait(50);
        m = sent().pop();
        check('cast: and seeks in it there', m.op === 'seek' && m.n === 22.5 * MIN, JSON.stringify(m));
        // Jellyfin's session data (the device's progress reports): a position more than 3 s off is put right, once
        // settled after the last action; data from right after one can be from before it.
        shift += 4000;
        playing(A1, 24 * 60);
        await wait(1100);
        check('cast: Jellyfin\'s session data puts the position right', /^4:0\d$/.test(el()), el());
        shift += 4000;
        playing(A1, 24 * 60 + 5, session.LastPlaybackCheckIn); // the server's own estimate, at 1× (the book plays at 2×)
        await wait(1100);
        check('cast: but not the server\'s own estimate between the device\'s reports', /^4:1\d$/.test(el()), el());
        q('[data-act="fwd"]').click();
        await wait(50);
        playing(A1, 21 * 60);
        await wait(1100);
        check('cast: nor a report right after an action', /^4:4\d$/.test(el()), el());
        // Messages only on changes: no more hellos, however long it plays.
        shift += 60000;
        await wait(1100);
        check('cast: no hello again while it plays', hellos() === 1, hellos());
        // Another book there: the last one stops showing at once, and isn't acted on while the new one loads.
        const before = sent().length;
        playing(B1, 5 * 60 - 2);
        report({ book: 'book2', pos: 5 * MIN - 2 * TICKS, paused: false, rate: 1, boost: false, boostOk: true, sleep: null });
        check('cast: another book there: the last one stops showing at once', paused() && !q('.abp-remote'));
        q('[data-act="fwd"]').click();
        q('[data-act="play"]').click();
        await wait(20);
        check('cast: and isn\'t acted on while the new one loads', sent().length === before, JSON.stringify(sent().slice(before)));
        await wait(1080);
        check('cast: then the new one is shown', q('.abp-title').textContent === 'The Final Empire' && q('.abp-chapter-name').textContent.startsWith('Part 1') && !paused(), q('.abp-chapter-name').textContent);
        shift += 3000;
        await wait(1100);
        check('cast: moving on into its next file', q('.abp-chapter-name').textContent.startsWith('Part 2'), q('.abp-chapter-name').textContent);
        playing(B3, 60);
        await wait(1100);
        check('cast: and Jellyfin\'s session data follows it to another file', q('.abp-chapter-name').textContent.startsWith('Part 3') && /^1:0\d$/.test(el()), q('.abp-chapter-name').textContent + ' ' + el());
        // Another page open on that session, playing nothing: the one followed still plays.
        report({ tab: 't2', book: null });
        await wait(100);
        check('cast: another page there doesn\'t stop it showing', q('.abp-title').textContent === 'The Final Empire' && !!q('.abp-remote') && !paused());
        // An action that can't be sent is taken back.
        net.fail = 500;
        q('[data-act="play"]').click();
        await wait(100);
        net.fail = 0;
        check('cast: an action that couldn\'t be sent is taken back, with a word', !paused() && /Couldn't reach Chrome/.test(doc.body.textContent));
        // Reports from a device controlled before (a page here that closed): told bye, once, when no other page here has
        // said for a second that it controls it; not when one does. Another user's: ignored.
        report({ book: 'book1', pos: 0, paused: false, rate: 1 }, 'sessOld');
        shift += 2000;
        report({ book: 'book1', pos: 0, paused: false, rate: 1 }, 'sessOld');
        report({ book: 'book1', pos: 0, paused: false, rate: 1 }, 'sessOld');
        w.localStorage.setItem('abp.remote.sessOther', String(w.Date.now()));
        report({ book: 'book1', pos: 0, paused: false, rate: 1 }, 'sessOther');
        report({ book: 'book1', pos: 0, paused: false, rate: 1 }, 'sessB', 'someone-else');
        await wait(200);
        check('cast: other devices\' and users\' reports are ignored', q('.abp-title').textContent === 'The Final Empire');
        check('cast: a device no longer controlled from here is told bye, once', castSent(calls, 'sessOld').map(m => m.op).join() === 'bye', JSON.stringify(castSent(calls, 'sessOld')));
        check('cast: not one another page here controls', castSent(calls, 'sessOther').length === 0);
        // Stopped there.
        session = {};
        report({ book: null });
        await wait(100);
        check('cast: stopped there, so nothing plays', paused() && !q('.abp-remote'));
        net.fail = 500;
        q('[data-act="play"]').click();
        await wait(100);
        net.fail = 0;
        check('cast: Play that can\'t be sent says so', /Could not start playback on Chrome/.test(doc.body.textContent));
        q('[data-act="play"]').click();
        await wait(100);
        m = sent().pop();
        check('cast: Play starts it there, through DogEar there', m.op === 'play' && m.book === 'book2' && m.tab === 't1' && plays.length === 0 && !calls.some(c => /Books\/book2\/Play$/.test(c.path)), JSON.stringify(m));
        // A book playing there that DogEar hasn't reported (its page reloaded and forgot this one): hello again, once.
        playing(B1, 0);
        await wait(1100);
        shift += 9000;
        await wait(1100);
        check('cast: a book there that DogEar hasn\'t reported: hello again', hellos() === 2, hellos());
        shift += 9000;
        await wait(1100);
        check('cast: once', hellos() === 2, hellos());
        // Jellyfin shows nothing playing there for 10 s, and DogEar there didn't say (its page closed): stopped.
        report({ book: 'book2', pos: 0, paused: false, rate: 1, boost: false, boostOk: true, sleep: null });
        await wait(300);
        check('cast: shown again', !paused() && !!q('.abp-remote'));
        session = {};
        await wait(1100);
        shift += 11000;
        await wait(1100);
        check('cast: nothing playing there in Jellyfin\'s data for 10 s: stopped', paused() && !q('.abp-remote'));
        // Back to this device in Jellyfin's cast menu.
        pm.setActivePlayer('localplayer');
        await waitFor(() => sent().length && sent()[sent().length - 1].op === 'bye', 1100);
        check('cast: back to this device, a goodbye there', sent().pop().op === 'bye');
        // A Chromecast can't take SendKey: nothing is sent to it, and Jellyfin's remote page stays.
        pm.setActivePlayer(cast, { id: 'Chromecast', name: 'Chromecast', supportedCommands: ['VolumeUp', 'SetVolume', 'SetRepeatMode'] });
        await wait(1100);
        check('cast: no hello to a device that can\'t take one (Chromecast)', !calls.some(c => c.path === 'Sessions/Chromecast/Command'));
        w.close();
    }

    // ---------------- ... on the playing device: a start that Jellyfin's own Stop overtook before the server answered is
    // over at once, as one DogEar's Stop overtook: a remote's hello is answered right away, not held back as for a switch
    {
        const subs = [];
        const { w, calls, doc, pm } = await setup('#/home', { __api: castApi(subs, 'devB', 'sessB'), __play: (plan, q) => new Promise(resolve => setTimeout(() => resolve(Object.assign(plan,
            { StartIndex: Math.floor(q.bookPositionTicks / (5 * MIN)), StartPositionTicks: q.bookPositionTicks % (5 * MIN) })), 300)) });
        await addAudio(w, B2, 10); // 10 s into part 2
        await wait(1300);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="back"]').click(); // a start (to 4:40 in part 1): the server works out where
        await wait(50);
        pm.stop();
        await wait(500); // the server's answer, overtaken
        const n = castSent(calls, 'sessA').length;
        castSend(subs, 'sessA', 'sessB', 'hello', { book: 'book2' });
        await wait(100);
        const r = castSent(calls, 'sessA').slice(n);
        check('cast there: a start Jellyfin\'s Stop overtook is over, a hello right after answered at once (nothing plays)', r.length === 1 && r[0].op === 'state' && r[0].book === null,
            JSON.stringify(r));
        w.close();
    }

    // ---------------- ... on the playing device: DogEar does what the remote sends, and reports what changes
    {
        const subs = [];
        const { w, calls, pm, pmOptions, media, hub } = await setup('#/home', { __api: castApi(subs, 'devB', 'sessB') });
        const a = await addAudio(w, A1, 12 * 60);
        const plays = recordPlays(pm);
        await wait(300);
        check('live updates through jellyfin-web 12\'s subscribe', subs.some(s => s.types.includes('UserDataChanged')));
        const reports = () => castSent(calls, 'sessA');
        const send = (op, data, user) => castSend(subs, 'sessA', 'sessB', op, Object.assign({ book: 'book1' }, data), user);
        check('cast there: no reports before a remote says hello', reports().length === 0);
        send('hello');
        await wait(50);
        let r = reports().pop();
        const tab = r && r.tab;
        check('cast there: a hello is answered at once, with the id the remote used and this page\'s', r && r.op === 'state' && r.from === 'sessB' && typeof tab === 'string' && tab.length > 4 && r.book === 'book1' && Math.abs(r.pos - 12 * MIN) < TICKS && r.paused === false && r.rate === 1, JSON.stringify(r));
        // Away from the player page nothing looks at the player as it plays on (a time update isn't a moment to): a
        // report reads where it is then.
        playTo(w, a, 14 * 60);
        send('hello');
        await wait(50);
        r = reports().pop();
        check('cast there: and with where the book plays at that moment', Math.abs(r.pos - 14 * MIN) < TICKS, JSON.stringify(r));
        send('seek', { n: 15 * MIN, tab });
        await wait(500);
        r = reports().pop();
        check('cast there: a seek', a.currentTime === 15 * 60 && Math.abs(r.pos - 15 * MIN) < TICKS, a.currentTime + ' ' + JSON.stringify(r));
        let n = reports().length;
        send('seek', { n: 1 * MIN, book: 'book2' });
        await wait(50);
        check('cast there: an action for another book isn\'t done, and a report says what plays', a.currentTime === 15 * 60 && reports().length === n + 1 && reports().pop().book === 'book1', a.currentTime + ' ' + (reports().length - n));
        n = reports().length;
        send('seek', { n: 1 * MIN, tab: 'another' });
        await wait(500);
        check('cast there: nor one for another page on this session', a.currentTime === 15 * 60 && reports().length === n, a.currentTime + ' ' + (reports().length - n));
        send('speed', { n: 1.5 });
        await wait(500);
        check('cast there: speed, set here and saved for the book', a.playbackRate === 1.5 && calls.some(c => /book1\/Settings$/.test(c.path) && c.body.Speed === 1.5) && reports().pop().rate === 1.5);
        send('sleep', { option: '30' });
        await wait(500);
        r = reports().pop();
        check('cast there: the sleep timer runs here', r.sleep && r.sleep.mode === 'time' && Math.abs(r.sleep.left - 30 * 60000) < 2000 && !r.sleep.paused, JSON.stringify(r.sleep));
        send('chapter', { n: 2 });
        await wait(500);
        check('cast there: a chapter', a.currentTime === 20 * 60, a.currentTime);
        send('skip', { n: -30 });
        await wait(500);
        check('cast there: a skip', a.currentTime === 19.5 * 60, a.currentTime);
        send('seek', { n: 1 * MIN }, 'someone-else');
        await wait(300);
        check('cast there: another user\'s message is ignored', a.currentTime === 19.5 * 60, a.currentTime);
        n = reports().length;
        await wait(1200);
        check('cast there: no report while nothing changes', reports().length === n, reports().length - n);
        a.currentTime = 25 * 60; // a seek made here
        await wait(300);
        r = reports().pop();
        check('cast there: a seek made here is reported (the position jumped)', reports().length === n + 1 && Math.abs(r.pos - 25 * MIN) < TICKS, (reports().length - n) + ' ' + JSON.stringify(r));
        send('playpause');
        await wait(500);
        check('cast there: pause', a.paused && reports().pop().paused === true);
        // No heartbeat: nothing changes for a minute, nothing is sent (the player is looked at meanwhile: an element event).
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() + 60000;
        n = reports().length;
        a.dispatchEvent(new w.Event('ratechange'));
        await wait(1500);
        check('cast there: nothing changes for a minute: no report', reports().length === n, reports().length - n);
        send('bye');
        await wait(50);
        n = reports().length;
        a.currentTime = 100;
        await wait(300);
        check('cast there: no reports after a goodbye', reports().length === n);
        send('stop');
        await wait(500);
        check('cast there: stop', pm.stopCalls === 1 && !hub.item());
        n = reports().length;
        pmOptions.delay = 600; // each of Jellyfin's round trips: the new book's file loads about 1.8 s after the play
        send('play', { book: 'book2', opts: { fromStart: true } });
        await wait(600);
        const play = calls.find(c => c.path === 'Audiobooks/Books/book2/Play');
        check('cast there: Play from the remote starts the book here', play && play.query.fromStart === 'true' && plays.length === 1 && plays[0].ids.length === 3, JSON.stringify(play && play.query));
        check('cast there: no report while the book switches (the last file is still loaded)', reports().length === n, JSON.stringify(reports().slice(n)));
        await wait(2400);
        r = reports().pop();
        // Its position: the start (the element took 1.8 s to load it).
        check('cast there: once it has, a report names the new book', hub.item() && hub.item().Id === B1 && reports().length === n + 1 && r.book === 'book2' && r.pos < 2.5 * TICKS, JSON.stringify(reports().slice(n)));
        // A new file of the same book isn't a change: no report.
        pmOptions.delay = 0;
        const b = hub.element();
        b.currentTime = 5 * 60 - 1; // a seek here (reported), near the file's end
        await wait(300);
        n = reports().length;
        media.finish(b);
        await wait(800);
        check('cast there: the next file of the book isn\'t reported', hub.item() && hub.item().Id === B2 && reports().length === n, JSON.stringify(reports().slice(n)));
        w.close();
    }

    // ---------------- ... a remote's play/pause between two files of the book playing here: the next file paused as it
    // starts, not a new start of the book (whose start replaced Jellyfin's: the book played on)
    {
        const subs = [];
        const { w, calls, hub, media, deps } = await setup('#/home', { __api: castApi(subs, 'devB', 'sessB') });
        const a = await addAudio(w, B1, 4 * 60);
        await wait(1300);
        const release = gateNext(deps, B2);
        media.finish(a);
        await wait(300);
        const between = !hub.item();
        castSend(subs, 'sessA', 'sessB', 'playpause', { book: 'book2' });
        await wait(500);
        release();
        await waitFor(() => !!hub.item() && hub.item().Id === B2, 2000);
        await wait(1000);
        check('a remote\'s play/pause between two files: no new start, the next file paused as it starts', between && !posted(calls, 'Audiobooks/Books/book2/Play').length
            && !!hub.item() && hub.item().Id === B2 && hub.element().paused, { between, plays: posted(calls, 'Audiobooks/Books/book2/Play').length, item: hub.item() && hub.item().Id, paused: hub.element().paused });
        w.close();
    }

    // ---------------- ... the sleep timer a remote sets, the player closed here: its moments are woken for at once (its
    // last minute); "+5 min" from the remote in that minute: the new last minute too
    {
        const subs = [];
        const { w } = await setup('#/home', { __api: castApi(subs, 'devB', 'sessB') });
        const realNow = w.Date.now.bind(w.Date);
        let shift = 0;
        w.Date.now = () => realNow() + shift;
        const timers = captureTimers(w);
        await addAudio(w, A1, 12 * 60);
        await wait(300);
        const send = (op, data) => castSend(subs, 'sessA', 'sessB', op, Object.assign({ book: 'book1' }, data));
        send('hello');
        await wait(50);
        send('sleep', { option: '5' }); // its last minute comes before the chapter's end (8 min on): the next moment
        const endAt = w.Date.now() + 5 * 60000;
        await wait(200);
        check('cast there: a sleep timer from the remote, the player closed: its last minute woken for at once', !!timers.dueIn(endAt - 61000, endAt - 59000));
        shift += 4 * 60000 + 30000; // 30 s left
        timers.runDue();
        await wait(50);
        send('sleepmore');
        await wait(200);
        check('cast there: "+5 min" from the remote: the new last minute woken for at once', !!timers.dueIn(endAt + 4 * 60000 - 1000, endAt + 4 * 60000 + 1000));
        w.close();
    }

    // ---------------- ... voice boost switched here while the book is paused: the remote watching hears at once
    {
        const subs = [];
        const { w, calls, doc } = await setup('#/home', { __api: castApi(subs, 'devB', 'sessB'), __audio: true, __cfg: CFG16 });
        await addAudio(w, A1, 12 * 60);
        await wait(1300);
        await openQueue(w);
        const reports = () => castSent(calls, 'sessA');
        castSend(subs, 'sessA', 'sessB', 'hello', { book: 'book1' });
        await wait(50);
        doc.querySelector('.abp-player [data-act="play"]').click(); // paused
        await wait(500);
        const n = reports().length;
        doc.querySelector('.abp-player [data-act="boost"]').click();
        await wait(200);
        const r = reports()[n];
        check('cast there: voice boost switched here while paused: the remote hears at once', !!r && r.boost === true, JSON.stringify(reports().slice(n)));
        w.close();
    }

    // ---------------- ... and a start at another place in the file playing there (as from a bookmark): nothing is done at
    // the old stream's place while Jellyfin gets the new stream, however long that takes (here: the end credits, picked)
    {
        const subs = [];
        const { w, calls, doc, pm, pmOptions } = await setup('#/home', Object.assign({}, CRED_ROUTES, {
            __api: castApi(subs, 'devB', 'sessB'),
            __play: (plan, q) => Object.assign(plan, { StartPositionTicks: Number(q.bookPositionTicks) || 0 })
        }));
        const a = await addAudio(w, CRED, 20 * 60);
        await wait(300);
        await openQueue(w); // the open player looks at each second of the stream (timeupdate)
        doc.querySelector('.abp-player .abp-chapter-list [data-chapter="3"]').click(); // the end credits, picked: they play
        await wait(300);
        playTo(w, a, 29 * 60);
        await wait(300);
        pmOptions.delay = 2000; // each of Jellyfin's round trips: the old stream plays 4 s on, the new one 2 s after that
        castSend(subs, 'sessA', 'sessB', 'play', { book: 'book5', opts: { bookPositionTicks: 10 * MIN } });
        for (let s = 1; s <= 3; s++) {
            await wait(1000);
            playTo(w, a, 29 * 60 + s); // the old stream plays on
        }
        await waitFor(() => Math.abs(a.currentTime - 10 * 60) < 1, 6000);
        await wait(300);
        check('a start at another place in the file playing: nothing done at the old stream\'s place meanwhile', Math.abs(a.currentTime - 10 * 60) < 1
            && !finished(calls) && !nextStarted(calls) && !stopSent(calls, pm), { t: a.currentTime, finished: finished(calls), next: nextStarted(calls), stop: stopSent(calls, pm) });
        w.close();
    }

    // ---------------- ... both ends at once: DogEar on the device that controls (A) and on the playing device (B),
    // each its own page, linked as Jellyfin links their sessions (a command sent to a session reaches the page on it, a
    // moment later). B plays the credits book (its end credits skipped) at <seconds>, its stream moving on in real
    // time, with its player open (it looks at each second of the stream, and reports a jump at once); A follows it, its
    // player open.
    const castPair = async (seconds, cfg, method) => {
        const subsOf = { sessA: [], sessB: [] };
        const linked = (device, session) => calls => {
            const api = castApi(subsOf[session], device, session)(calls), send = api.sendCommand;
            api.sendCommand = (id, cmd) => send(id, cmd).then(() => {
                setTimeout(() => (subsOf[id] || []).filter(s => s.types.includes('GeneralCommand')).forEach(s =>
                    s.fn({ MessageType: 'GeneralCommand', Data: Object.assign({ ControllingUserId: 'user1' }, cmd) })), 0);
            });
            return api;
        };
        const B = await setup('#/home', Object.assign({}, CRED_ROUTES, cfg ? { __cfg: Object.assign({}, CFG16, cfg) } : {}, { __api: linked('devB', 'sessB') }));
        const a = await addAudio(B.w, CRED, seconds, { method });
        const clock = setInterval(() => { if (B.hub.item() && !a.paused && !a.seeking) { B.media.advance(a, 0.1); } }, 100);
        await openQueue(B.w);
        const A = await setup('#/home', Object.assign({}, CRED_ROUTES, { __api: linked('devA', 'sessA') }));
        const away = sessionPlayer();
        A.pm.setActivePlayer(away, sessionTarget('sessB'));
        A.q = sel => A.doc.querySelector('.abp-player ' + sel);
        A.paused = () => /play_circle_filled/.test(A.q('[data-act="play"] .material-icons').className);
        A.sent = () => castSent(A.calls, 'sessB');
        await openQueue(A.w);
        await waitFor(() => !!A.q('.abp-remote'), 4000);
        return { A, B, a, away, close: () => { clearInterval(clock); A.w.close(); B.w.close(); } };
    };

    // ---------------- ... Next on the last chapter from the device that controls, the end credits skipped: the playing
    // device ends the book where the seek to their start lands, before any of them plays (its own Next ends it at
    // once), in direct play and in a transcode; the device that controls shows it stopped, and leaves Jellyfin's bar
    // alone
    {
        for (const method of ['DirectPlay', 'Transcode']) {
            const { A, B, a, away, close } = await castPair(20 * 60, { AutoPlayNextInSeries: false }, method);
            check('cast, both ends (' + method + '): the device that controls follows the book playing there', !!A.q('.abp-remote') && A.q('.abp-chapter-name').textContent.startsWith('Chapter 2') && !A.paused(),
                A.q('.abp-chapter-name') && A.q('.abp-chapter-name').textContent);
            const jf = jellyfinBar(A.w, A.pm, away);
            A.q('[data-act="next"]').click();
            await waitFor(() => finished(B.calls) !== 0 && stopSent(B.calls, B.pm), 3000);
            const m = A.sent().filter(x => x.op !== 'hello').pop();
            check('cast, both ends (' + method + '): Next into the end credits is sent as a seek to their start', m && m.op === 'seek' && m.n === 28 * MIN, JSON.stringify(m));
            check('cast, both ends (' + method + '): the playing device finishes the book and stops at their start, none of them played', finished(B.calls) === 1 && stopSent(B.calls, B.pm)
                && stoppedAt(B.pm) >= 28 * MIN && stoppedAt(B.pm) - 28 * MIN < TICKS / 4 && !nextStarted(B.calls), { finished: finished(B.calls), stop: stopSent(B.calls, B.pm), at: stoppedAt(B.pm) / TICKS - 28 * 60 });
            await waitFor(() => !A.q('.abp-remote'), 2000);
            check('cast, both ends (' + method + '): the device that controls shows it stopped there', A.paused() && !A.q('.abp-remote'));
            jf.update(20 * 60, 30 * 60); // Jellyfin's own last write of the file's place
            await wait(1100);
            check('cast, both ends (' + method + '): and no longer writes a chapter into Jellyfin\'s bar', jf.time.textContent === '20:00 / 30:00', jf.time.textContent);
            close();
        }
    }

    // ---------------- ... the end credits picked from the device that controls play there; Previous in them restarts
    // them, still picked, or goes back a chapter; Next from there skips them again: the pick ended where the position
    // left them, on both ends
    {
        const { A, B, a, close } = await castPair(20 * 60, { AutoPlayNextInSeries: false });
        A.q('.abp-chapter-list [data-chapter="3"]').click();
        await waitFor(() => a.currentTime >= 28 * 60, 2000);
        await wait(1000);
        check('cast, both ends: end credits picked from the device that controls play there', a.currentTime > 28 * 60 + 0.5 && !a.paused && !finished(B.calls) && !stopSent(B.calls, B.pm), a.currentTime);
        playTo(B.w, a, 28 * 60 + 30); // played on into them
        await wait(500);
        A.q('[data-act="prev"]').click();
        await waitFor(() => a.currentTime < 28 * 60 + 2, 2000);
        await wait(300);
        check('cast, both ends: Previous in them restarts them, still picked', a.currentTime >= 28 * 60 && a.currentTime < 28 * 60 + 2 && !a.paused && !finished(B.calls) && !stopSent(B.calls, B.pm), a.currentTime);
        A.q('[data-act="prev"]').click();
        await waitFor(() => a.currentTime < 20 * 60, 2000);
        await wait(300);
        check('cast, both ends: Previous at their start goes back a chapter', a.currentTime >= 14 * 60 && a.currentTime < 14 * 60 + 2 && !a.paused, a.currentTime);
        A.q('[data-act="next"]').click();
        await waitFor(() => finished(B.calls) !== 0 || a.currentTime >= 28 * 60, 2000);
        await wait(300);
        const m = A.sent().filter(x => x.op !== 'hello').pop();
        check('cast, both ends: then Next skips them again: the book ends at their start', m && m.op === 'seek' && finished(B.calls) === 1 && stopSent(B.calls, B.pm)
            && stoppedAt(B.pm) >= 28 * MIN && stoppedAt(B.pm) - 28 * MIN < TICKS / 4, { m, finished: finished(B.calls), stop: stopSent(B.calls, B.pm), at: stoppedAt(B.pm) / TICKS - 28 * 60, t: a.currentTime });
        close();
    }

    // ---------------- ... and paused there: a skip back out of the end credits picked ends the pick on both ends,
    // paused too, even once the position is back in the last second before them (where a stream from a pick's start can
    // begin); Next from the device that controls then skips them, and the book ends as it plays again, at their start
    {
        const { A, B, a, away, close } = await castPair(20 * 60, { AutoPlayNextInSeries: false });
        const jf = jellyfinBar(A.w, A.pm, away);
        A.q('.abp-chapter-list [data-chapter="3"]').click();
        await waitFor(() => a.currentTime >= 28 * 60, 2000);
        await wait(500);
        A.q('[data-act="play"]').click();
        await waitFor(() => a.paused, 2000);
        await wait(300);
        A.q('[data-act="back"]').click(); // 30 s back, into chapter 2
        await waitFor(() => a.currentTime < 28 * 60, 2000);
        await wait(1200);
        jf.drag(99.9); // Jellyfin's bar, on chapter 2: its last second
        await waitFor(() => a.currentTime > 27 * 60 + 59, 2000);
        await wait(300);
        A.q('[data-act="next"]').click();
        await waitFor(() => a.currentTime >= 28 * 60, 2000);
        await wait(300);
        const m = A.sent().filter(x => x.op !== 'hello').pop();
        check('cast, both ends, paused: Next after a skip back out of picked end credits seeks to their start, paused', m && m.op === 'seek' && a.paused && a.currentTime === 28 * 60 && !finished(B.calls),
            { m, t: a.currentTime });
        A.q('[data-act="play"]').click();
        await waitFor(() => finished(B.calls) !== 0, 2000);
        await wait(300);
        check('cast, both ends, paused: then Play ends the book there, the credits no longer picked', finished(B.calls) === 1 && stopSent(B.calls, B.pm)
            && stoppedAt(B.pm) >= 28 * MIN && stoppedAt(B.pm) - 28 * MIN < TICKS / 4, { finished: finished(B.calls), stop: stopSent(B.calls, B.pm), at: stoppedAt(B.pm) / TICKS - 28 * 60, t: a.currentTime });
        close();
    }

    // Another page of this browser asking who controls a device (strayReport): the storage event this page gets, and
    // whether it answered (a time stored since).
    const asksWhoControls = (w, id) => {
        const key = 'abp.remote.' + id, before = w.localStorage.getItem(key);
        w.dispatchEvent(new w.StorageEvent('storage', { key: 'abp.remote.ask', newValue: id }));
        w.dispatchEvent(new w.StorageEvent('storage', { key: 'abp.remote.ask', newValue: null }));
        return w.localStorage.getItem(key) !== before;
    };

    // ---------------- ... the device that controls, its page hidden (a locked phone, a tab in the background): asked by
    // this browser's other pages, it answers that it controls the playing device (so they don't say bye to it)
    {
        const { A, close } = await castPair(20 * 60, { AutoPlayNextInSeries: false });
        setHidden(A.doc, true);
        await wait(4000);
        check('cast, both ends: the device that controls, hidden, still tells its other pages', asksWhoControls(A.w, 'sessB'));
        close();
    }

    // ---------------- ... the device that controls, nothing playing here nor there (no DogEar answers there), its page
    // hidden: it answers for that device, and for no other; not once Jellyfin controls another one or none, nor signed out
    {
        const { w, doc, pm } = await setup('#/home', { __api: castApi([], 'devA', 'sessA') });
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        await waitFor(() => !!w.localStorage.getItem('abp.remote.sessB'), 2500);
        setHidden(doc, true);
        await wait(4000);
        const mine = asksWhoControls(w, 'sessB'), other = asksWhoControls(w, 'sessC');
        check('cast: the device that controls, hidden, nothing playing here nor there: still tells its other pages, of that device alone', mine && !other, { mine, other });
        w.ApiClient.accessToken = () => null; // signed out, in another page
        asksWhoControls(w, 'sessB');
        check('... signed out since: it lets the device go, and doesn\'t say it controls it', w.localStorage.getItem('abp.remote.sessB') === null, w.localStorage.getItem('abp.remote.sessB'));
        w.close();
    }

    // ---------------- ... hidden, it runs no timer: it looks at the device controlled as Jellyfin's session player tells of
    // a change there, and as it shows again
    {
        const { w, doc, pm } = await setup('#/home', { __api: castApi([], 'devA', 'sessA') });
        const away = sessionPlayer();
        pm.setActivePlayer(away, sessionTarget('sessB'));
        await waitFor(() => !!w.localStorage.getItem('abp.remote.sessB'), 2500);
        await wait(1100); // a run of the timer that follows it, on a shown page
        setHidden(doc, true);
        const looks = countCalls(pm, 'getPlayerInfo'); // what watchRemote asks first
        await wait(4100);
        const idle = looks();
        w.Events.trigger(away, 'timeupdate', [{}]);
        const told = looks() - idle;
        setHidden(doc, false);
        const shown = looks() - idle - told;
        w.Events.trigger(away, 'timeupdate', [{}]);
        const none = looks() - idle - told - shown;
        await wait(3100);
        const after = looks() - idle - told - shown - none;
        check('cast: the device that controls, hidden: the device controlled looked at when Jellyfin tells of it, and again as the page shows',
            idle === 0 && told === 1 && shown > 0 && none === 0 && after >= 3, { idle, told, shown, none, after });
        w.close();
    }

    // ---------------- ... a look at the device controlled that throws (another plugin's wrapper of jellyfin-web's
    // playbackManager, say): looked at again a second later, shown or hidden, and the page shown again still catches up
    {
        const { w, doc, pm } = await setup('#/home', { __api: castApi([], 'devA', 'sessA') });
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        await waitFor(() => !!w.localStorage.getItem('abp.remote.sessB'), 2500);
        let looks = 0, fails = 1;
        const getPlayerInfo = pm.getPlayerInfo;
        pm.getPlayerInfo = function () {
            looks++;
            if (fails-- > 0) {
                throw new Error('a wrapper failed');
            }
            return getPlayerInfo.apply(this, arguments);
        };
        await wait(3100);
        check('cast: the device that controls, a look at it that throws: looked at again each second after it', looks >= 3, looks);
        setHidden(doc, true);
        await wait(1100);
        let playerLooks = 0; // each look at the player asks for the browser's media session first (hookMediaControls)
        Object.defineProperty(w.navigator, 'mediaSession', { get: () => { playerLooks++; return undefined; }, configurable: true });
        fails = 1;
        setHidden(doc, false); // its look at the device throws
        await wait(100);
        check('cast: the device that controls, shown again, its look at the device throwing: the player still looked at', playerLooks > 0, playerLooks);
        w.close();
    }

    // ---------------- ... ApiClient's getSessions throwing, or giving no promise, as the hello asks for this session's id
    // (another script's wrapper, failing once): the hello sent 10 s on, as when that id isn't known yet
    for (const how of ['throwing', 'giving no promise']) {
        const { w, calls, pm } = await setup('#/home', { __api: castApi([], 'devA', 'sessA') });
        const getSessions = w.ApiClient.getSessions;
        let asked = 0;
        w.ApiClient.getSessions = function () {
            if (asked++) {
                return getSessions.apply(this, arguments);
            }
            if (how === 'throwing') {
                throw new Error('a wrapper failed');
            }
            return undefined;
        };
        const realNow = w.Date.now.bind(w.Date);
        let shift = 0;
        w.Date.now = () => realNow() + shift;
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        await wait(300);
        const first = hellosTo(calls, 'sessB');
        shift = 11000; // 11 s on, by the page's clock
        await waitFor(() => hellosTo(calls, 'sessB') === 1, 2500);
        w.Date.now = realNow;
        check(`cast: getSessions ${how} as the hello goes out: the hello sent 10 s on`, asked === 2 && first === 0 && hellosTo(calls, 'sessB') === 1,
            { asked, first, hellos: hellosTo(calls, 'sessB') });
        w.close();
    }

    // ---------------- ... the device's clock set back (a TV or phone correcting its time): the book playing there
    // isn't moved back from where it last reported, and a book's details kept from before it are asked for again
    {
        const subs = [];
        const { w, calls, doc, pm } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        await waitFor(() => !!w.localStorage.getItem('abp.remote.sessB'), 2500);
        const report = r => castSend(subs, 'sessB', 'sessA', 'state', Object.assign({ tab: 't1', paused: false, rate: 1, boost: false, boostOk: true, sleep: null }, r));
        const gets = id => calls.filter(c => c.type === 'GET' && c.path === 'Audiobooks/Books/' + id).length;
        // book1's details kept (its page, opened from its cover in Continue Listening)
        doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"] .cardImageContainer img').dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
        await waitFor(() => gets('book1') === 1, 1500);
        report({ book: 'book2', pos: 7 * MIN }); // 2 min into Part 2
        await wait(300);
        await openQueue(w);
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() - 600000;
        await wait(1100);
        const q = sel => doc.querySelector('.abp-player ' + sel);
        const shown = { chapter: q('.abp-chapter-name') && q('.abp-chapter-name').textContent, elapsed: q('.abp-t-el') && q('.abp-t-el').textContent };
        const asked = gets('book1');
        report({ book: 'book1', pos: 0 }); // another book there: its details, kept a second or two ago by the real clock
        await wait(300);
        const after = gets('book1');
        w.Date.now = realNow;
        check('cast: the clock set back: the book playing there held where it last reported, not moved back',
            /^Part 2/.test(shown.chapter) && shown.elapsed === '2:00', shown);
        check('cast: ... and a book\'s details kept from before it asked for again', asked === 1 && after === 2, asked + ' ' + after);
        w.close();
    }
    {
        // ... and as Jellyfin's session data shows nothing playing there (its page closed, or the data between two
        // reports): the book there is taken as stopped 10 s on, not at once nor after as long as the clock went back
        const subs = [];
        let session = { Id: 'sessB', NowPlayingItem: { Id: B2 }, PlayState: { PositionTicks: 2 * MIN, IsPaused: false } };
        const { w, doc, pm } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        pm.setActivePlayer(sessionPlayer(() => session), sessionTarget('sessB'));
        await waitFor(() => !!w.localStorage.getItem('abp.remote.sessB'), 2500);
        castSend(subs, 'sessB', 'sessA', 'state', { tab: 't1', book: 'book2', pos: 7 * MIN, paused: false, rate: 1, boost: false, boostOk: true, sleep: null });
        await wait(300);
        await openQueue(w);
        const realNow = w.Date.now.bind(w.Date);
        let shift = 0;
        w.Date.now = () => realNow() + shift;
        const shown = () => !!doc.querySelector('.abp-player .abp-remote');
        await wait(1100); // a look at the session data, its book seen there
        session = {};
        await wait(1100); // nothing playing there, from this look
        shift = -600000;
        await wait(1100);
        const atOnce = shown();
        shift += 11000; // 11 s on
        await wait(1100);
        const later = shown();
        w.Date.now = realNow;
        check('cast: ... the clock set back as Jellyfin shows nothing playing there: not taken as stopped at once', atOnce);
        check('cast: ... but 10 s after the set back', !later);
        w.close();
    }
    {
        // ... and just after the book there was paused from here: Jellyfin's session data from before the pause (still
        // playing) isn't taken over the pause shown, as it isn't without the set back
        const subs = [];
        let session = { Id: 'sessB', NowPlayingItem: { Id: B2 }, PlayState: { PositionTicks: 2 * MIN, IsPaused: false }, LastPlaybackCheckIn: 'c1' };
        const { w, doc, pm } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        pm.setActivePlayer(sessionPlayer(() => session), sessionTarget('sessB'));
        await waitFor(() => !!w.localStorage.getItem('abp.remote.sessB'), 2500);
        castSend(subs, 'sessB', 'sessA', 'state', { tab: 't1', book: 'book2', pos: 7 * MIN, paused: false, rate: 1, boost: false, boostOk: true, sleep: null });
        await wait(300);
        await openQueue(w);
        await wait(1100); // a look at the session data, as the report has it
        const paused = () => /play_circle_filled/.test(doc.querySelector('.abp-player [data-act="play"] .material-icons').className);
        doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(300);
        const pausedHere = paused();
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() - 600000;
        session = Object.assign({}, session, { PlayState: { PositionTicks: 2 * MIN + 2 * TICKS, IsPaused: false }, LastPlaybackCheckIn: 'c2' });
        await wait(1100);
        const after = paused();
        w.Date.now = realNow;
        check('cast: ... the clock set back just after a pause from here: session data from before it doesn\'t undo the pause shown', pausedHere && after,
            { pausedHere, after });
        w.close();
    }

    // ---------------- ... the user signs out (Jellyfin keeps its choice of device): the device let go, not followed on
    {
        let signedIn = true;
        const { w, pm, calls } = await setup('#/home', { __api: castApi([], 'devA', 'sessA') });
        w.ApiClient.accessToken = () => (signedIn ? 'token' : null);
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        await waitFor(() => !!w.localStorage.getItem('abp.remote.sessB'), 2500);
        signedIn = false;
        await wait(1200);
        const told = w.localStorage.getItem('abp.remote.sessB');
        await wait(2500);
        check('cast: the device that controls, signed out: it lets the device go, and no longer tells its other pages it controls it',
            told === null && w.localStorage.getItem('abp.remote.sessB') === null, told + ' ' + w.localStorage.getItem('abp.remote.sessB'));
        check('... and sends no bye, with no token to send it with', !castSent(calls, 'sessB').some(m => m.op === 'bye'), JSON.stringify(castSent(calls, 'sessB')));
        w.close();
    }

    // ---------------- ... the user signs out and another signs in between two runs of watchRemote, Jellyfin keeping its
    // choice of device (dogear-remote-after-signout): the last user's control ends, their book there no longer shown,
    // with no bye sent under the new user's token; the new user's page follows Jellyfin's choice again, from nothing
    {
        const subs = [];
        let user = 'user1';
        const { w, doc, pm, calls } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        w.ApiClient.getCurrentUserId = () => user;
        // Jellyfin 12's session key holds the user (SessionManager.cs:481-482): another user, another session here. An
        // admin is given every user's session on the device, the last user's first.
        const sessions = [{ Id: 'sessA', UserId: 'user1' }];
        w.ApiClient.getSessions = q => Promise.resolve(q && q.DeviceId === 'devA' ? sessions.slice() : []);
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        await waitFor(() => !!w.localStorage.getItem('abp.remote.sessB'), 2500);
        castSend(subs, 'sessB', 'sessA', 'state', { tab: 't1', book: 'book2', pos: 7 * MIN, paused: false, rate: 1, boost: false, boostOk: true, sleep: null });
        await wait(300);
        await openQueue(w);
        const title = () => { const e = doc.querySelector('.abp-player .abp-title'); return e ? e.textContent : null; };
        const before = title();
        user = 'user2';
        sessions.push({ Id: 'sessA2', UserId: 'user2' });
        const hellosBefore = castSent(calls, 'sessB').filter(m => m.op === 'hello').length;
        await wait(1100);
        const after = title();
        await wait(2200);
        check('cast: the device that controls, another user signed in between two looks: the last user\'s book there no longer shown',
            !!before && /Well|Hero|Ascension|Empire/.test(before) && after !== before && title() !== before, { before, after, later: title() });
        check('... and no bye sent under the new user\'s token', !castSent(calls, 'sessB').some(m => m.op === 'bye'), JSON.stringify(castSent(calls, 'sessB').map(m => m.op)));
        await waitFor(() => castSent(calls, 'sessB').filter(m => m.op === 'hello').length > 1, 3000);
        const hellos = castSent(calls, 'sessB').filter(m => m.op === 'hello').map(m => m.from);
        check('... and the new user\'s hellos are signed with their own session', hellosBefore > 0 && hellos.length > hellosBefore
            && hellos.slice(0, hellosBefore).every(f => f === 'sessA') && hellos.slice(hellosBefore).every(f => f === 'sessA2'), JSON.stringify(hellos));
        w.close();
    }

    // ---------------- ... on the device controlled, the user signs out there while a book plays on (Jellyfin doesn't stop
    // it): no more reports to the device that controls it, with no token to send them with
    {
        let signedIn = true;
        const subs = [];
        const { w, calls } = await setup('#/home', { __api: castApi(subs, 'devB', 'sessB') });
        w.ApiClient.accessToken = () => (signedIn ? 'token' : null);
        const a = await addAudio(w, A1, 12 * 60);
        await wait(300);
        castSend(subs, 'sessA', 'sessB', 'hello', { book: 'book1' });
        await wait(100);
        const n = castSent(calls, 'sessA').length;
        signedIn = false;
        a.pause();
        await wait(300);
        check('cast there: signed out, a book playing on: no report to the device that controls it', n > 0 && castSent(calls, 'sessA').length === n,
            JSON.stringify(castSent(calls, 'sessA').slice(n)));
        w.close();
    }

    // ---------------- ... this session's id asked for the last user, answered once another has signed in: not kept, so
    // the new user's hellos are signed with their own session
    {
        const subs = [];
        let user = 'user1', answer = null;
        const { w, pm, calls } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        w.ApiClient.getCurrentUserId = () => user;
        const sessions = [{ Id: 'sessA', UserId: 'user1' }];
        w.ApiClient.getSessions = q => (answer ? Promise.resolve(q && q.DeviceId === 'devA' ? sessions.slice() : [])
            : new Promise(resolve => { answer = () => resolve(sessions.slice(0, 1)); }));
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        await waitFor(() => !!answer, 2500);
        user = 'user2';
        sessions.push({ Id: 'sessA2', UserId: 'user2' });
        await wait(1100);
        answer();
        await waitFor(() => castSent(calls, 'sessB').some(m => m.op === 'hello'), 12000);
        const hellos = castSent(calls, 'sessB').filter(m => m.op === 'hello').map(m => m.from);
        check('cast: this session\'s id answered for the last user after another signed in: not used', hellos.length > 0
            && hellos.every(f => f === 'sessA2'), JSON.stringify(hellos));
        w.close();
    }

    // ---------------- ... on the device controlled, another user signs in there (no reload) and plays a book: the last
    // user's remotes aren't sent it, under the new user's token
    {
        const subs = [];
        let user = 'user1';
        const { w, calls } = await setup('#/home', { __api: castApi(subs, 'devB', 'sessB') });
        w.ApiClient.getCurrentUserId = () => user;
        const a = await addAudio(w, A1, 12 * 60);
        await wait(300);
        castSend(subs, 'sessA', 'sessB', 'hello', { book: 'book1' });
        await wait(100);
        const n = castSent(calls, 'sessA').length;
        user = 'user2';
        await wait(1100);
        a.pause();
        await wait(300);
        a.play();
        await wait(300);
        check('cast there: another user signed in, a book playing: no report to the last user\'s remote', n > 0 && castSent(calls, 'sessA').length === n,
            JSON.stringify(castSent(calls, 'sessA').slice(n).map(m => m.op)));
        w.close();
    }

    // ---------------- ... on the device controlled, another user signs in there and, before DogEar's next look, pauses, and
    // the last user's remote sends Play (dogear-remote-user-window): no report goes to that remote, the Play isn't done
    {
        const subs = [];
        let user = 'user1';
        const { w, pm, calls } = await setup('#/home', { __api: castApi(subs, 'devB', 'sessB') });
        w.ApiClient.getCurrentUserId = () => user;
        const plays = recordPlays(pm);
        const a = await addAudio(w, A1, 12 * 60);
        await wait(300);
        castSend(subs, 'sessA', 'sessB', 'hello', { book: 'book1' });
        await wait(100);
        const n = castSent(calls, 'sessA').length, p = plays.length;
        user = 'user2';
        a.pause();
        castSend(subs, 'sessA', 'sessB', 'play', { book: 'book2' });
        await wait(150);
        check('cast there: another user signed in, before DogEar\'s next look: no report to the last user\'s remote, its Play not done',
            n > 0 && castSent(calls, 'sessA').length === n && plays.length === p, { reports: castSent(calls, 'sessA').slice(n).map(m => m.op), plays: plays.length - p });
        w.close();
    }

    // ---------------- ... a book's details kept for 15 s (dogear-tests-timer-gaps): the book's page loaded them, then the
    // device controlled reports that book: within 15 s shown from the copy kept, after them asked for again
    for (const after of [11000, 16500]) {
        const subs = [];
        const { w, doc, pm, calls } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        const gets = () => calls.filter(c => c.type === 'GET' && c.path === 'Audiobooks/Books/book1').length;
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        const page = gets();
        await wait(after - 800);
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        await wait(300);
        castSend(subs, 'sessB', 'sessA', 'state', { tab: 't1', book: 'book1', pos: 7 * MIN, paused: false, rate: 1, boost: false, boostOk: true, sleep: null });
        await wait(500);
        await openQueue(w);
        const title = doc.querySelector('.abp-player .abp-title'), shown = !!doc.querySelector('.abp-player .abp-remote') && !!title && title.textContent === single.Book.Title;
        check(`a book's details kept 15 s: the device controlled reporting the book ${after / 1000} s after its page loaded them: ${after < 15000 ? 'not' : 'once'} asked for again, and shown`,
            page === 1 && gets() - page === (after < 15000 ? 0 : 1) && shown, { page, again: gets() - page, shown });
        w.close();
    }

    // ---------------- ... Play sent there, and the device doesn't report the book (dogear-tests-timer-gaps): "didn't
    // start" said 15 s on, not before; the word shown 3.3 s, then going
    {
        const subs = [];
        const { w, doc, pm, calls } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        await wait(1300);
        await openQueue(w);
        castSend(subs, 'sessB', 'sessA', 'state', { tab: 't1', book: 'book1', pos: 7 * MIN, paused: false, rate: 1, boost: false, boostOk: true, sleep: null });
        await wait(300);
        castSend(subs, 'sessB', 'sessA', 'state', { tab: 't1', book: null });
        await wait(300);
        doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(100);
        const sentPlay = castSent(calls, 'sessB').some(m => m.op === 'play');
        const said = () => [...doc.querySelectorAll('.abp-toast')].filter(t => /didn't start on Chrome/.test(t.textContent));
        await wait(14700);
        const at14 = said().length;
        await wait(500);
        const at15 = said().length;
        await wait(2900);
        const shown3 = said().length === 1 && !said()[0].classList.contains('toastHide');
        await wait(300);
        const hiding = said().length === 0 || said()[0].classList.contains('toastHide');
        check('cast: Play sent there, the book not reported: "didn\'t start" 15 s on, not before, shown 3.3 s', sentPlay && at14 === 0 && at15 === 1 && shown3 && hiding,
            { sentPlay, at14, at15, shown3, hiding });
        w.close();
    }

    // ---------------- ... a chapter sent there that starts nothing (gone from the book since the page loaded it: only that
    // device is told): "didn't start", and the book is loaded again here, so the same tap doesn't fail again
    {
        const subs = [];
        const { w, doc, pm, calls } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        await wait(1300);
        castSend(subs, 'sessB', 'sessA', 'state', { tab: 't1', book: null });
        doc.querySelector('.abp-shelf .abp-card .cardText-first').click();
        await wait(300);
        doc.querySelector('.abp-book [data-chapter="2"]').click();
        doc.querySelector('.abp-book [data-chapter="1"]').focus(); // a TV remote or the keyboard, moving on
        await wait(14700);
        const sent = castSent(calls, 'sessB').some(m => m.op === 'play'), gets = () => calls.filter(c => c.path === 'Audiobooks/Books/book1').length, before = gets();
        await wait(600);
        check('cast: a chapter sent there that starts nothing: the book is loaded again here', sent && gets() > before, { sent, before, after: gets() });
        const on = doc.activeElement;
        check('cast: ... and the page drawn again keeps the focus on the chapter it was on', on.getAttribute('data-chapter') === '1' && !!on.closest('.abp-book'), on.outerHTML.slice(0, 100));
        w.close();
    }

    // ---------------- ... the book reported there fails to load here (dogear-tests-timer-gaps): asked for again 5 s after
    // the failure, not sooner
    {
        const subs = [];
        const { w, pm } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        const getJSON = w.ApiClient.getJSON;
        let refuse = true, asks = 0;
        w.ApiClient.getJSON = url => (/Audiobooks\/Books\/book1$/.test(new URL(url).pathname) && ++asks && refuse ? REFUSED() : getJSON(url));
        const gets = () => asks;
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        await wait(1300);
        castSend(subs, 'sessB', 'sessA', 'state', { tab: 't1', book: 'book1', pos: 7 * MIN, paused: false, rate: 1, boost: false, boostOk: true, sleep: null });
        await wait(200);
        const first = gets();
        await wait(4000);
        const at4 = gets() - first;
        refuse = false;
        await wait(2200);
        const at6 = gets() - first;
        check('cast: the book there not loaded here: asked for again 5 s on, not before', first >= 1 && at4 === 0 && at6 === 1, { first, at4, at6 });
        w.close();
    }

    // ---------------- ... the control stored for other pages here as it is taken, and as one of them asks, not on a timer
    {
        const subs = [];
        const { w, pm } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        await wait(1500);
        const taken = w.localStorage.getItem('abp.remote.sessB');
        await wait(12000);
        const later = w.localStorage.getItem('abp.remote.sessB');
        check('cast: the control stored for other pages once, and again when one asks', !!taken && later === taken && asksWhoControls(w, 'sessB'), { taken, later });
        w.close();
    }

    // ---------------- ... a report from a device this page doesn't control (dogear-tests-timer-gaps): no bye while another
    // page here stored its control under 5 s ago, nor while one answers that it controls it; bye when none has a second
    // later, at the next report, and at most once a minute
    {
        const subs = [];
        const { w, calls } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        await wait(500);
        const byes = () => castSent(calls, 'sessX').filter(m => m.op === 'bye').length;
        const report = async () => { castSend(subs, 'sessX', 'sessA', 'state', { tab: 't9', book: 'book1', pos: 0, paused: false, rate: 1 }); await wait(200); return byes(); };
        const asked = countCalls(w.Storage.prototype, 'setItem', (key, value) => key === 'abp.remote.ask' && value === 'sessX');
        const stored = ms => w.localStorage.setItem('abp.remote.sessX', String(w.Date.now() - ms));
        stored(4000);
        await report();
        const at4 = [byes(), asked()];
        stored(6000);
        await report();
        await report(); // at once: the answer may be on its way
        const at6 = [byes(), asked()];
        stored(0); // another page's answer
        await wait(10000);
        await report();
        await report();
        const answered = [byes(), asked()]; // asked again: that page may have closed since
        await wait(1000);
        const none = await report();
        await wait(58000);
        const at58 = await report();
        await wait(2500);
        const at61 = await report();
        check('cast: a report from a device controlled by another page here: no bye while its control is under 5 s old or it answers; none answering in a second: bye, again only a minute on',
            at4.join() === '0,0' && at6.join() === '0,1' && answered.join() === '0,2' && none === 1 && at58 === 1 && at61 === 2, { at4, at6, answered, none, at58, at61 });
        w.close();
    }

    // ---------------- ... the device that controls, hidden, its book on the open player: not redrawn each 2 s (nobody sees
    // it), and redrawn as it shows
    {
        const subs = [];
        const { w, doc, pm } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        const realNow = w.Date.now.bind(w.Date);
        let shift = 0;
        w.Date.now = () => realNow() + shift;
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        await wait(1300);
        await openQueue(w);
        castSend(subs, 'sessB', 'sessA', 'state', { tab: 't1', book: 'book1', pos: 12 * MIN, paused: false, rate: 1, boost: false, boostOk: true, sleep: null });
        await wait(300);
        const el = () => { const e = doc.querySelector('.abp-player .abp-t-el'); return e ? e.textContent : null; };
        setHidden(doc, true);
        await wait(100);
        const before = el();
        shift += 10000; // the book plays on there: 10 s on
        await wait(2300);
        const hidden = el();
        setHidden(doc, false);
        await wait(100);
        check('cast: the device that controls, hidden, its book on the open player: not redrawn, and redrawn as it shows',
            before !== null && hidden === before && el() !== before, [before, hidden, el()].join(' | '));
        w.close();
    }

    // ---------------- ... the device that controls, its book on the open player, the player's redraw throwing each
    // second (another plugin's wrapper on Jellyfin's bar, which it hooks first): the redraws after it still run,
    // Jellyfin's bar showing the chapter there (which only that timer writes while the bar isn't hooked)
    {
        const subs = [];
        const { w, pm } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        const away = sessionPlayer();
        pm.setActivePlayer(away, sessionTarget('sessB'));
        await wait(1300);
        await openQueue(w);
        castSend(subs, 'sessB', 'sessA', 'state', { tab: 't1', book: 'book1', pos: 25 * MIN, paused: false, rate: 1, boost: false, boostOk: true, sleep: null });
        await wait(300);
        const jf = jellyfinBar(w, pm, away);
        Object.defineProperty(jf.slider, '__abpChapters', { get: () => false, set() { throw new Error('a wrapper failed'); } });
        jf.update(25 * 60, 30 * 60); // Jellyfin writes the file's position
        await wait(1100);
        const v = parseFloat(jf.slider.value);
        check('cast: the device that controls, the player\'s redraw throwing each second: Jellyfin\'s bar still shows the chapter',
            v > 50 && v < 56 && /^5:\d\d \/ 10:00$/.test(jf.time.textContent), v + ' ' + jf.time.textContent);
        w.close();
    }

    // ---------------- ... the device that controls, hidden, as Jellyfin's session player reports from the other device
    // (its events, sessionPlayer/plugin.js 12.4 line 165): the page shows the book where it is there as it shows
    // again, stopped at once when that device has reported nothing playing for 10 s
    {
        const subs = [];
        const { w, doc, pm } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        const realNow = w.Date.now.bind(w.Date);
        let shift = 0, session = { Id: 'sessB', NowPlayingItem: { Id: A1 }, LastPlaybackCheckIn: 'c1', PlayState: { PositionTicks: 12 * MIN, IsPaused: false } };
        w.Date.now = () => realNow() + shift;
        const away = sessionPlayer(() => session);
        pm.setActivePlayer(away, sessionTarget('sessB'));
        await wait(1300);
        await openQueue(w);
        castSend(subs, 'sessB', 'sessA', 'state', { tab: 't1', book: 'book1', pos: 12 * MIN, paused: false, rate: 1, boost: false, boostOk: true, sleep: null });
        await wait(300);
        const el = () => { const e = doc.querySelector('.abp-player .abp-t-el'); return e ? e.textContent : null; };
        const there = () => !!doc.querySelector('.abp-player .abp-remote');
        const before = there();
        setHidden(doc, true);
        await wait(100);
        shift += 10000;
        session = { Id: 'sessB', NowPlayingItem: { Id: A1 }, LastPlaybackCheckIn: 'c2', PlayState: { PositionTicks: 25 * MIN, IsPaused: true } }; // jumped, then paused there
        w.Events.trigger(away, 'timeupdate', [session]);
        w.Events.trigger(away, 'pause', [session]);
        await wait(2100);
        setHidden(doc, false);
        await wait(100);
        const place = el();
        check('cast: the device that controls, hidden while the other one jumped and paused: shown where it is there', before && there() && /^5:0\d$/.test(place)
            && /play_circle_filled/.test(doc.querySelector('.abp-player [data-act="play"] .material-icons').className), place);
        setHidden(doc, true);
        await wait(100);
        session = { Id: 'sessB', PlayState: {} }; // stopped there, with no word from DogEar
        w.Events.trigger(away, 'statechange', [session]);
        await wait(2100);
        shift += 15000;
        setHidden(doc, false);
        await wait(100);
        check('... and stopped there meanwhile: shown so at once', !there(), there());
        w.close();
    }

    // ---------------- ... Jellyfin's data on the device controlled, naming that session (as the server sends it): a book
    // playing there that DogEar hasn't reported gets a hello again, 8 s on
    {
        const { w, pm, calls } = await setup('#/home', { __api: castApi([], 'devA', 'sessA') });
        const realNow = w.Date.now.bind(w.Date);
        let shift = 0;
        w.Date.now = () => realNow() + shift;
        const session = { Id: 'sessC', NowPlayingItem: { Id: 'aaaa1111aaaa1111aaaa1111aaaa1111' }, PlayState: { PositionTicks: 60 * TICKS, IsPaused: false } };
        pm.setActivePlayer(sessionPlayer(() => session), sessionTarget('sessC'));
        const hellos = () => hellosTo(calls, 'sessC');
        await waitFor(() => hellos() === 1, 1500);
        shift += 9000;
        await waitFor(() => hellos() === 2, 1500);
        check('cast: Jellyfin\'s data naming the device controlled: a book playing there that DogEar hasn\'t reported, hello again', hellos() === 2, hellos());
        w.close();
    }
    {
        // The same with data that names no session (a player that keeps no session id): taken for the device's own.
        const { w, pm, calls } = await setup('#/home', { __api: castApi([], 'devA', 'sessA') });
        const realNow = w.Date.now.bind(w.Date);
        let shift = 0;
        w.Date.now = () => realNow() + shift;
        const session = { NowPlayingItem: { Id: 'aaaa1111aaaa1111aaaa1111aaaa1111' }, PlayState: { PositionTicks: 60 * TICKS, IsPaused: false } };
        pm.setActivePlayer(sessionPlayer(() => session), sessionTarget('sessC'));
        const hellos = () => hellosTo(calls, 'sessC');
        await waitFor(() => hellos() === 1, 1500);
        shift += 9000;
        await waitFor(() => hellos() === 2, 1500);
        check('cast: Jellyfin\'s data naming no session: a book playing there that DogEar hasn\'t reported, hello again', hellos() === 2, hellos());
        w.close();
    }

    // ---------------- ... a hidden page whose device Jellyfin switches to another one (autocast.js restoring the last
    // one at sign-in, Jellyfin's cast menu): it controls that one at once, a hello there and this browser's other pages
    // told
    {
        const { w, doc, pm, calls } = await setup('#/home', { __api: castApi([], 'devA', 'sessA') });
        setHidden(doc, true);
        pm.trySetActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        const hellos = () => hellosTo(calls, 'sessB');
        await waitFor(() => hellos() > 0 && !!w.localStorage.getItem('abp.remote.sessB'), 1500);
        check('cast, hidden page: a switch to another device sends a hello there, and tells this browser\'s other pages', hellos() === 1 && !!w.localStorage.getItem('abp.remote.sessB'), hellos());
        w.close();
    }

    // ---------------- ... the switch made before the settings came (a page hidden from its start, the first ask
    // refused): the hello goes once they come
    {
        const config = refusingConfig();
        const { w, pm, calls } = await setup('#/home', { __api: castApi([], 'devA', 'sessA'), __before: config.before });
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        const hellos = () => hellosTo(calls, 'sessB');
        await waitFor(() => config.asks === 2, 2500);
        await waitFor(() => hellos() > 0, 1000);
        check('cast, hidden from its start: a device chosen before the settings came gets its hello once they do', config.asks === 2 && hellos() === 1, config.asks + ' ' + hellos());
        w.close();
    }

    // ---------------- ... from one device to another: Jellyfin's session player still holds the first one's data until
    // the server reports the new one (sessionPlayer/plugin.js), which isn't the new device's: the book playing on the first
    // isn't taken for one playing on the second (a hello for it, 8 s on; the second's own data is read: the test above)
    {
        const { w, pm, calls } = await setup('#/home', { __api: castApi([], 'devA', 'sessA') });
        const realNow = w.Date.now.bind(w.Date);
        let shift = 0;
        w.Date.now = () => realNow() + shift;
        const session = { Id: 'sessB', NowPlayingItem: { Id: 'aaaa1111aaaa1111aaaa1111aaaa1111' }, PlayState: { PositionTicks: 60 * TICKS, IsPaused: false } };
        const away = sessionPlayer(() => session);
        pm.setActivePlayer(away, sessionTarget('sessB'));
        await waitFor(() => hellosTo(calls, 'sessB') === 1, 1500);
        pm.setActivePlayer(away, sessionTarget('sessC'));
        const hellos = () => hellosTo(calls, 'sessC');
        await waitFor(() => hellos() === 1, 1500);
        shift += 9000;
        await wait(1300);
        check('cast: another device\'s data, still held after a switch, isn\'t the new device\'s (no hello for its book)', hellos() === 1, hellos());
        w.close();
    }

    // ---------------- an error at Jellyfin's change of player (another script's wrapper of getPlayerInfo failing, say)
    // stays out of jellyfin-web's start of playback (its later handlers still run), and is still reported, a turn later
    {
        const { w, pm } = await setup('#/home', { __api: castApi([], 'devA', 'sessA') });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60); // the page's first play: the player follows playbackManager from it
        await wait(300);
        pm.stop();
        await wait(300);
        const errors = [];
        w.addEventListener('error', e => errors.push(e.message));
        let failing = true, later = false;
        const getPlayerInfo = pm.getPlayerInfo;
        pm.getPlayerInfo = function () {
            if (failing) {
                throw new Error('a wrapper failed');
            }
            return getPlayerInfo.apply(this, arguments);
        };
        w.Events.on(pm, 'playerchange', () => { later = true; });
        pm.setActivePlayer(sessionPlayer(), sessionTarget('sessB'));
        failing = false;
        await wait(50);
        check('an error at Jellyfin\'s change of player: its later handlers still run, and the error is reported', later && errors.some(m => /a wrapper failed/.test(m)), later + ' ' + JSON.stringify(errors));
        w.close();
    }

    // ---------------- ... on the playing device, the end credits in a file of their own: a seek there (the Next of the
    // device that controls) ends the book at once, where it is, without starting their file
    {
        const subs = [];
        const ids = SPLIT_IDS, routes = SPLIT_ROUTES;
        const { w, calls, pm } = await setup('#/home', Object.assign({}, CRED_ROUTES, routes, {
            __cfg: Object.assign({}, CFG16, { AutoPlayNextInSeries: false }), __api: castApi(subs, 'devB', 'sessB'),
            __play: (plan, q) => Object.assign(plan, { StartIndex: Math.floor(Number(q.bookPositionTicks) / (5 * MIN)) || 0, StartPositionTicks: Number(q.bookPositionTicks) % (5 * MIN) || 0 })
        }));
        await addAudio(w, ids[1], 4 * 60); // Part 2, a minute before the end credits
        const plays = recordPlays(pm);
        await wait(300);
        castSend(subs, 'sessA', 'sessB', 'seek', { book: 'book5', n: 10 * MIN });
        await waitFor(() => finished(calls) !== 0 && stopSent(calls, pm), 2000);
        await wait(300);
        check('cast there: a seek to end credits in a file of their own ends the book at once, where it is, their file not started', finished(calls) === 1 && stopSent(calls, pm)
            && stoppedAt(pm) === 4 * MIN && plays.length === 0 && !posted(calls, 'Audiobooks/Books/book5/Play').length,
            { finished: finished(calls), stop: stopSent(calls, pm), at: stoppedAt(pm) / TICKS, plays: plays.length });
        w.close();
    }

    // ---------------- browser: a closed connection is reopened before the server sends Play (the server delivers only
    // where DogEar's player isn't loaded: with it, the book starts on the device)
    {
        const order = [];
        const { w, calls, doc } = await setup('#/home', { __noPlayer: true });
        let open = false;
        w.ApiClient.isWebSocketOpen = () => open;
        w.ApiClient.ensureWebSocket = () => { order.push('reopen'); setTimeout(() => { open = true; }, 300); };
        const ajax = w.ApiClient.ajax;
        w.ApiClient.ajax = req => { if (/\/Play/.test(req.url)) { order.push('play'); } return ajax(req); };
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-book="book2"] [data-card-act="play"]').click();
        await wait(900);
        check('browser: reconnects first, then plays', order.join(',') === 'reopen,play', order.join(','));
        check('browser: server delivers', calls.find(c => c.path === 'Audiobooks/Books/book2/Play').query.deliver === undefined);
        w.close();
    }
    {
        // ... the device's clock set back while it reopens (a TV or phone correcting its time): the connection, open a
        // moment later, is waited for, not given up on at once with Play sent over a closed one
        const order = [];
        const { w, doc } = await setup('#/home', { __noPlayer: true });
        let open = false;
        const realNow = w.Date.now.bind(w.Date);
        w.ApiClient.isWebSocketOpen = () => open;
        w.ApiClient.ensureWebSocket = () => {
            order.push('reopen');
            setTimeout(() => { w.Date.now = () => realNow() - 600000; }, 100);
            setTimeout(() => { open = true; }, 600);
        };
        const ajax = w.ApiClient.ajax;
        w.ApiClient.ajax = req => { if (/\/Play/.test(req.url)) { order.push(open ? 'play' : 'play, closed'); } return ajax(req); };
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-book="book2"] [data-card-act="play"]').click();
        await wait(1200);
        w.Date.now = realNow;
        check('browser: the clock set back while it reconnects: still reconnects first, then plays', order.join(',') === 'reopen,play', order.join(','));
        w.close();
    }

    // ---------------- jellyfin-web 12.4's live connection is the SDK's socket (ServerConnections.js 51-57: apiClient.subscribe
    // is apiClient._sdk's), and it never opens jellyfin-apiclient's own, whose isWebSocketOpen stays false
    // (dogear-connection-open): DogEar asks the SDK's
    const sdkConnection = status => d => {
        const api = d.defaultView.ApiClient, legacy = [];
        api.isWebSocketOpen = () => false;
        api.ensureWebSocket = () => legacy.push('ensureWebSocket');
        api.openWebSocket = () => legacy.push('openWebSocket');
        api._sdk = { webSocket: { socketStatus: status } };
        api.__legacy = legacy;
    };
    {
        const { w, calls } = await setup('#/home', { __before: sdkConnection(1) });
        await wait(3200);
        const homeAsks = () => calls.filter(c => c.path === 'Audiobooks/Home').length, asked = homeAsks();
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() + 61000;
        await wait(1200);
        const after61 = homeAsks();
        w.Date.now = () => realNow() + 301000;
        await wait(1200);
        const after301 = homeAsks();
        check('12.4\'s connection, the SDK\'s socket open: the home rows\' fallback poll waits its 5 minutes, not the 60 s of a connection down',
            after61 === asked && after301 === asked + 1, { asked, after61, after301 });
        w.ApiClient._sdk.webSocket.socketStatus = 'disconnected';
        w.Date.now = () => realNow() + 301000 + 61000;
        await wait(1200);
        check('... and with the SDK\'s socket down, every 60 s', homeAsks() === after301 + 1 && w.ApiClient.__legacy.length === 0, { asks: homeAsks(), legacy: w.ApiClient.__legacy });
        w.Date.now = realNow;
        w.close();
    }
    {
        // ... a command sent through the server (no player here) waits for the SDK's socket to reconnect (it does so on its
        // own), and opens no socket of jellyfin-apiclient's beside it: one the server could send this device's commands to,
        // which jellyfin-web doesn't listen to
        const order = [];
        const { w, doc } = await setup('#/home', { __noPlayer: true, __before: sdkConnection('disconnected') });
        const ajax = w.ApiClient.ajax;
        w.ApiClient.ajax = req => { if (/\/Play/.test(req.url)) { order.push(w.ApiClient._sdk.webSocket.socketStatus === 1 ? 'play' : 'play, closed'); } return ajax(req); };
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-book="book2"] [data-card-act="play"]').click();
        await wait(300);
        order.push('reconnected');
        w.ApiClient._sdk.webSocket.socketStatus = 1;
        await wait(900);
        check('12.4\'s connection, the SDK\'s socket down: Play through the server waits for it, and no socket of jellyfin-apiclient\'s is opened',
            order.join(',') === 'reconnected,play' && w.ApiClient.__legacy.length === 0, { order, legacy: w.ApiClient.__legacy });
        w.close();
    }

    {
        // ... the SDK waiting out its reconnect delay after a long outage, its socket closed (dogear-sdk-reconnect-now): it
        // is asked to try now (Api.update with the same token), and Play goes once it opens, not 4 s on
        const order = [];
        const { w, doc } = await setup('#/home', { __noPlayer: true, __before: sdkConnection('disconnected') });
        const ws = w.ApiClient._sdk.webSocket;
        ws.socket = { readyState: 3 };
        w.ApiClient._sdk.update = o => { order.push('update ' + o.accessToken); setTimeout(() => { ws.socketStatus = 1; }, 300); };
        const ajax = w.ApiClient.ajax;
        w.ApiClient.ajax = req => { if (/\/Play/.test(req.url)) { order.push(ws.socketStatus === 1 ? 'play' : 'play, closed'); } return ajax(req); };
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-book="book2"] [data-card-act="play"]').click();
        await wait(1000);
        check('12.4\'s connection, the SDK waiting out its reconnect delay: asked to try now, and Play goes once it opens',
            order.join(',') === 'update ' + w.ApiClient.accessToken() + ',play' && w.ApiClient.__legacy.length === 0, { order, legacy: w.ApiClient.__legacy });
        w.close();
    }

    // ---------------- 12.4's connection, the SDK's socket still down 4 s after a command through the server
    // (dogear-tests-timer-gaps): sent then anyway (the server says whether it reaches the device), not before. Timer
    // values in audiobooks.js no test pins, on purpose: ensureConnection's 200 ms poll (how soon an open socket is seen,
    // within those 4 s), the popstate's 50 ms before onRoute and the rows' 50 ms since they were placed (a short wait for
    // jellyfin-web's own DOM work: any small value does), and the sleep timer's wake 10 s before its end made earlier (a
    // hidden page only wakes more often; a later one is pinned by 'sleep timer, page hidden').
    {
        const order = [];
        const { w, doc } = await setup('#/home', { __noPlayer: true, __before: sdkConnection('disconnected') });
        w.ApiClient._sdk.webSocket.socket = { readyState: 0 }; // still connecting: not asked to try again
        w.ApiClient._sdk.update = () => order.push('update');
        const ajax = w.ApiClient.ajax;
        w.ApiClient.ajax = req => { if (/\/Play/.test(req.url)) { order.push('play'); } return ajax(req); };
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-book="book2"] [data-card-act="play"]').click();
        await wait(3700);
        const at37 = order.length;
        await wait(800);
        check('12.4\'s connection, the SDK\'s socket down for good: Play through the server sent 4 s on, not before', at37 === 0 && order.length >= 1, { at37, after: order.length });
        check('... and a socket still connecting isn\'t asked to try again', !order.includes('update'), order);
        w.close();
    }

    // ---------------- the home rows after a stop (dogear-tests-timer-gaps): asked for 1.5 s on, once the server has the
    // last position, not at once
    {
        const { w, calls, pm } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(3500);
        const homeAsks = () => calls.filter(c => c.path === 'Audiobooks/Home').length, before = homeAsks();
        pm.stop();
        await wait(1300);
        const at13 = homeAsks() - before;
        await wait(500);
        check('stopped on home: the rows asked for 1.5 s on, not before', at13 === 0 && homeAsks() - before === 1, { at13, after: homeAsks() - before });
        w.close();
    }

    // ---------------- the server says the device isn't connected: reconnect and send again
    {
        let attempts = 0;
        const { w, calls, doc } = await setup('#/home', { __noPlayer: true, __play: plan => (++attempts === 1 ? Object.assign({}, plan, { Sent: false, Error: 'not-connected' }) : plan) });
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-book="book2"] [data-card-act="play"]').click();
        await wait(600);
        check('not connected: sent again', calls.filter(c => c.path === 'Audiobooks/Books/book2/Play').length === 2);
        w.close();
    }

    // ---------------- an audio error is reported
    {
        const { w, calls, media } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        media.fail(a, 3); // the element can't decode the file
        await wait(50);
        const report = calls.find(c => c.path === 'Audiobooks/Diagnostics');
        check('audio error reported', report && report.body.Reason === 'audio error: decode' && report.body.Events.some(e => e.includes('fake media error 3')), report && JSON.stringify(report.body.Reason));
        w.close();
    }

    // ================================================================ 1.6.2
    // ---------------- stopping within the first seconds doesn't bring the book back
    {
        const { w, calls, doc, pm, hub } = await setup('#/home');
        const plays = recordPlays(pm);
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-book="book2"] [data-card-act="play"]').click();
        await wait(1500);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(9000);
        check('stop from the player: not restarted', plays.length === 1 && !hub.item() && !calls.some(c => c.path === 'Audiobooks/Diagnostics'), plays.length);
        w.close();
    }
    {
        const { w, calls, doc, pm, hub } = await setup('#/home');
        const plays = recordPlays(pm);
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-book="book2"] [data-card-act="play"]').click();
        await wait(1500);
        pm.stop(); // stopped from Jellyfin's bar or the notification
        await wait(9000);
        check('stop from elsewhere: not restarted', plays.length === 1 && !hub.item() && !calls.some(c => c.path === 'Audiobooks/Diagnostics'), plays.length);
        w.close();
    }

    // ---------------- a start into a sound path Android keeps asleep: the player wakes it, DogEar tells the listener
    {
        const { w, calls, doc, pm, media } = await setup('#/home', { __audio: true, __cfg: CFG16 });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="boost"]').click(); // the sound path
        doc.querySelector('.abp-player [data-act="play"]').click(); // paused
        await wait(50);
        media.audio.sleep(media.audio.contexts[0]); // a call takes the audio
        media.audio.resumeRefused = true; // and Android keeps it, saying yes to each resume
        const plays = recordPlays(pm);
        const resumes = media.audio.resumes;
        await playFromLibrary(doc, 'book2');
        await wait(4000);
        check('asleep: the player keeps waking it as the book plays', media.audio.resumes >= resumes + 3 && !/stuck/.test(doc.body.textContent), media.audio.resumes - resumes);
        await wait(6000);
        const report = calls.find(c => c.path === 'Audiobooks/Diagnostics');
        check('asleep: not sent again', plays.length === 1, plays.length);
        check('asleep: reported with the context state once the player gave up', report && report.body.Reason === 'book started, sound path asleep'
            && report.body.Events.some(e => e.includes('start asleep') && e.includes('suspended')), report && report.body.Reason);
        check('asleep: listener told', /stuck/.test(doc.body.textContent));
        w.close();
    }
    {
        // Only a stream of the file the watched start begins in, asked for since, counts: while a start into part 1 waits
        // for the server, a stream change of part 2, still playing (a transcode's seek from Jellyfin's slider), and an
        // older stream of part 1 (one that start replaced, interrupted as jellyfin-web stops it) are told too, and aren't
        // that start's.
        const { w, doc, pmOptions, hub } = await setup('#/home');
        await addAudio(w, multiFiles[1].ItemId, 10);
        await wait(1300);
        await openQueue(w);
        pmOptions.delay = 400;
        doc.querySelector('.abp-player [data-act="back"]').click(); // a start in part 1
        await wait(50);
        const older = hub.starts(), own = older + 1;
        hub.started({ itemId: multiFiles[1].ItemId, outcome: 'started', start: older }); // part 2's new stream
        hub.started({ itemId: multiFiles[0].ItemId, outcome: 'interrupted', start: older }); // an older stream of part 1 (a start it replaced)
        hub.started({ itemId: multiFiles[0].ItemId, outcome: 'asleep', start: own }); // then part 1's start, into a sound path kept asleep
        await wait(50);
        check('start watch: another file\'s stream isn\'t the start\'s, the start file\'s outcome is', /stuck/.test(doc.body.textContent));
        await wait(800);
        w.close();
    }

    // A start watched a minute at most (dogear-tests-timer-gaps): its file's outcome told 58 s after Play still counts,
    // 62 s after it doesn't.
    for (const after of [58000, 62000]) {
        const { w, doc, hub } = await setup('#/home');
        await addAudio(w, multiFiles[1].ItemId, 10);
        await wait(1300);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="back"]').click(); // a start in part 1
        await wait(after);
        hub.started({ itemId: multiFiles[0].ItemId, outcome: 'asleep', start: hub.starts() });
        await wait(50);
        const told = /stuck/.test(doc.body.textContent);
        check(`start watch: the start file's outcome ${after / 1000} s after Play ${after < 60000 ? 'counts' : 'no longer counts'}`, told === after < 60000, told);
        w.close();
    }

    // ================================================================ 1.8: the player's sound path is woken (player.js), never Web Client Fixes
    {
        // Play asks DogEar's player to wake its sound path, while the tap counts; Web Client Fixes is never asked. Past
        // that the player wakes it itself (as the book plays), and DogEar doesn't watch the element: nothing more from it.
        const woken = [];
        const { w, doc, calls } = await setup('#/home', { __audio: true });
        w.__webClientFixes = { wakeAudio() { throw new Error('Web Client Fixes asked'); }, contextStates() { throw new Error('Web Client Fixes asked'); } };
        w.__dogearPlayer.wake = r => { woken.push(r); return false; };
        await wait(900);
        await playFromLibrary(doc, 'book2');
        await wait(9000); // past the 8 s DogEar gives a book to reach the player
        check('wake: the player\'s sound path woken on Play, and no more by DogEar', woken.join(',') === 'play pressed', woken.join(','));
        check('wake: a book that reached the player but whose clock doesn\'t move (here) isn\'t DogEar\'s concern', !calls.some(c => c.path === 'Audiobooks/Diagnostics')
            && !/stuck|didn't start/.test(doc.body.textContent));
        w.close();
    }
    {
        // audiobooks.js wraps neither: DogEar's player wraps Events.trigger once, as it is made, and playbackManager.play
        // at its first play.
        const { w, pm } = await setup('#/home');
        const play = pm.play;
        const trigger = w.Events.trigger;
        await wait(1500);
        check('audiobooks.js leaves playbackManager.play and Events.trigger to player.js', pm.play === play && w.Events.trigger === trigger);
        w.close();
    }

    // ================================================================ 1.8.1 review
    // ---------------- the library's filter menu is in Jellyfin's language, whose words arrive after the script loads
    {
        const words = { Unplayed: 'Non lus', Played: 'Lus', Favorites: 'Favoris' };
        const { w, doc, hub } = await setup('#/home', { __deps: { globalize: { translate: k => words[k] || k } } });
        const plugin = hub.player;
        await wait(600);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-act="filter"]').click();
        await wait(80);
        const names = Array.from(doc.querySelectorAll('.abp-menu .actionSheetItemText')).map(e => e.textContent);
        check('filter menu: Jellyfin\'s words, handed over after the script loaded', !!plugin && names.includes('Non lus') && names.includes('Lus') && names.includes('Favoris'), names.join(','));
        w.close();
    }

    // ---------------- someone else signs in without the page reloading: nothing of the last user's shows
    {
        const { w, calls, doc, routes } = await setup('#/home');
        await wait(500);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        w.location.hash = '#/home';
        await wait(3200); // the rows are over 3 s old now, so the next visit home asks for them again
        const locates = () => calls.filter(c => c.path === 'Audiobooks/Locate/fedc0000000000000000000000000001').length;
        check('user switch: the book page looked up once', locates() === 1, locates());
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => { const r = getJSON(url); return url.includes('Audiobooks/Home') ? wait(1000).then(() => r) : r; };
        w.location.hash = '#/home?r=1'; // the first user's rows are on their way (a second)
        await wait(150);
        w.ApiClient.getCurrentUserId = () => 'user2';
        routes['Audiobooks/Home'] = { ContinueListening: [Object.assign({}, multi.Book, { Id: 'book7', Title: 'Second Listener Book', Progress: { IsStarted: true, IsFinished: false, Percent: 10 } })], RecentlyAdded: [] };
        w.location.hash = '#/home?u=2';
        await wait(60);
        const cl = () => doc.querySelector('.abp-shelf-cl');
        check('user switch: the last user\'s rows go at once', !/Project Hail Mary/.test(cl().textContent) && cl().style.display === 'none', cl().textContent.slice(0, 80));
        await wait(1100);
        check('user switch: rows that arrive for the last user are dropped', !/Project Hail Mary/.test(cl().textContent), cl().textContent.slice(0, 80));
        await wait(2500);
        check('user switch: the new user\'s rows', /Second Listener Book/.test(cl().textContent) && cl().style.display !== 'none', cl().textContent.slice(0, 80));
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        check('user switch: where items lead is looked up again', locates() === 2, locates());
        w.close();
    }

    // ---------------- ... nor the last user's own settings: before the new user's come (here refused), no admin entries
    // in a book's menu
    {
        let user = 'user1';
        const { w, doc, deps } = await setup('#/home', { __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getCurrentUserId = () => user;
            api.getJSON = url => (/Client\/Config/.test(url) && user === 'user2' ? REFUSED() : getJSON(url));
        } });
        await wait(500);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        const menuIds = () => [...[...doc.querySelectorAll('.abp-menu')].pop().querySelectorAll('[data-id]')].map(b => b.getAttribute('data-id'));
        doc.querySelector('.abp-book [data-act="more"]').click();
        await wait(50);
        const before = menuIds();
        w.history.back();
        await wait(250);
        user = 'user2';
        deps.events.trigger(deps.ServerConnections, 'localusersignedin', [{ Id: 'user2', ServerId: 'srv1' }]);
        await wait(100);
        doc.querySelector('.abp-book [data-act="more"]').click();
        await wait(50);
        check('another user signed in, their settings not in: a book\'s menu has no admin entries', before.includes('edit') && !menuIds().includes('edit')
            && !menuIds().includes('combine'), before.join() + ' / ' + menuIds().join());
        w.close();
    }

    // ================================================================ 1.8.2: the rows follow Jellyfin's home section order
    {
        // the order set in Settings › Home: Recently Added Media 2nd, Continue Listening 4th
        const order = ['smalllibrarytiles', 'latestmedia', 'nextup', 'resumeaudio', 'resume', 'none', 'none', 'none', 'none', 'none'];
        const { w, doc, routes } = await setup('#/home');
        await wait(600);
        routes['Audiobooks/Home'] = Object.assign({}, routes['Audiobooks/Home'], { Sections: order });
        const container = doc.querySelector('.homeSectionsContainer');
        container.innerHTML = homeSlots(order); // Jellyfin re-renders home with the new order
        w.location.hash = '#/home?o=1';
        await wait(3400);
        w.location.hash = '#/home';
        await wait(400);
        const cl = container.querySelector('.abp-shelf-cl'), ra = container.querySelector('.abp-shelf-ra');
        check('order: continue listening above Jellyfin\'s Continue Listening (4th slot)', cl && cl.nextElementSibling === container.querySelector('.section3'), cl && cl.nextElementSibling && cl.nextElementSibling.className);
        check('order: recently added above Jellyfin\'s Recently Added (2nd slot)', ra && ra.nextElementSibling === container.querySelector('.section1'), ra && ra.nextElementSibling && ra.nextElementSibling.className);
        check('order: Jellyfin\'s sections untouched and in order', [...container.children].filter(c => /\bsection\d/.test(c.className)).map(c => c.className.match(/section(\d)/)[1]).join('') === '0123456789');
        w.close();
    }
    {
        // Continue Listening set to None: the plugin's row goes to the top; Recently Added stays with Jellyfin's
        const order = ['smalllibrarytiles', 'resume', 'none', 'latestmedia', 'none', 'none', 'none', 'none', 'none', 'none'];
        const { w, doc } = await setup('#/home', { 'Audiobooks/Home': Object.assign({}, { ContinueListening: [single.Book], RecentlyAdded: [multi.Book], Sections: order }) });
        const container = doc.querySelector('.homeSectionsContainer');
        container.innerHTML = homeSlots(order);
        await wait(900);
        const cl = container.querySelector('.abp-shelf-cl'), ra = container.querySelector('.abp-shelf-ra');
        check('none: continue listening at the top', container.firstElementChild === cl);
        check('none: recently added above Jellyfin\'s Recently Added', ra.nextElementSibling === container.querySelector('.section3'));
        w.close();
    }
    {
        // Recently Added Media set to None: the plugin's Recently Added goes under its Continue Listening
        const order = ['smalllibrarytiles', 'resume', 'resumeaudio', 'none', 'none', 'none', 'none', 'none', 'none', 'none'];
        const { w, doc } = await setup('#/home', { 'Audiobooks/Home': { ContinueListening: [single.Book], RecentlyAdded: [multi.Book], Sections: order } });
        const container = doc.querySelector('.homeSectionsContainer');
        container.innerHTML = homeSlots(order);
        await wait(900);
        const cl = container.querySelector('.abp-shelf-cl'), ra = container.querySelector('.abp-shelf-ra');
        check('no latest: continue listening above its slot, recently added right under it', cl.nextElementSibling === ra && ra.nextElementSibling === container.querySelector('.section2'));
        w.close();
    }
    // ================================================================ listening history: Listen Again, times finished, stats
    const finishedBook = Object.assign({}, multi.Book, { Id: 'book8', Title: 'The Hero of Ages', Progress: { IsStarted: true, IsFinished: true, Percent: 100 } });
    const AGAIN = { 'Audiobooks/Home': { ContinueListening: [single.Book], RecentlyAdded: [multi.Book], ListenAgain: [finishedBook], Sections: DEFAULT_SECTIONS }, __cfg: { ShowListenAgainShelf: true } };
    {
        const { w, doc } = await setup('#/home', AGAIN);
        await wait(900);
        const container = doc.querySelector('.homeSectionsContainer');
        const ra = container.querySelector('.abp-shelf-ra'), la = container.querySelector('.abp-shelf-la');
        check('listen again: right after Recently Added, both above Jellyfin\'s Recently Added', la && ra.nextElementSibling === la && la.nextElementSibling === container.querySelector('.section6'),
            la && la.nextElementSibling && la.nextElementSibling.className);
        check('listen again: its title and finished books', la && /Listen Again/.test(la.textContent) && !!la.querySelector('.abp-card[data-book="book8"]'));
        container.appendChild(doc.createElement('div')); // a DOM change: the rows are checked again
        await wait(1500);
        check('listen again: the rows stay put', ra.nextElementSibling === la && la.nextElementSibling === container.querySelector('.section6') && container.querySelectorAll('.abp-shelf-la').length === 1);
        la.querySelector('[data-act="browse"]').click();
        await wait(150);
        check('listen again: its title opens the library at finished books', !!doc.querySelector('.abp-browser') && doc.querySelectorAll('.abp-browser .abp-card').length === 0);
        w.close();
    }
    {
        // Recently Added Media set to None: Continue Listening above its slot, then Recently Added, then Listen Again
        const order = ['smalllibrarytiles', 'resume', 'resumeaudio', 'none', 'none', 'none', 'none', 'none', 'none', 'none'];
        const { w, doc } = await setup('#/home', Object.assign({}, AGAIN, { 'Audiobooks/Home': Object.assign({}, AGAIN['Audiobooks/Home'], { Sections: order }) }));
        const container = doc.querySelector('.homeSectionsContainer');
        container.innerHTML = homeSlots(order);
        await wait(900);
        const cl = container.querySelector('.abp-shelf-cl'), ra = container.querySelector('.abp-shelf-ra'), la = container.querySelector('.abp-shelf-la');
        check('no latest + listen again: the three rows together above Continue Listening\'s slot', cl.nextElementSibling === ra && ra.nextElementSibling === la && la.nextElementSibling === container.querySelector('.section2'));
        const moves = [];
        new w.MutationObserver(m => moves.push(m.length)).observe(container, { childList: true });
        await wait(1500);
        check('no latest: the rows settle (no moving back and forth)', moves.length === 0 && cl.nextElementSibling === ra, moves.length);
        w.close();
    }
    {
        const NEWS = [{ Series: 'Mistborn', Author: 'Brandon Sanderson', Sequence: '4', Title: 'The Alloy of Law', Asin: 'B0ALLOY004', Year: 2011, CoverUrl: 'https://m.media-amazon.com/images/I/alloy.jpg', FoundUtc: '2026-12-01T00:00:00Z' }];
        const { w, doc } = await setup('#/home', {
            'Audiobooks/Home': Object.assign({}, AGAIN['Audiobooks/Home'], { NewInSeries: NEWS }),
            'Audiobooks/Series/Missing': [{ Sequence: '2', Title: 'The Well of Ascension', Year: 2009 }, { Sequence: '4', Title: 'The Alloy of Law', Asin: 'B0ALLOY004', Year: 2011, IsNew: true }],
            'Audiobooks/Books': [multi.Book],
            __cfg: { ShowListenAgainShelf: true, ShowNewInSeriesShelf: true }
        });
        await wait(900);
        const container = doc.querySelector('.homeSectionsContainer');
        const ra = container.querySelector('.abp-shelf-ra'), ns = container.querySelector('.abp-shelf-ns'), la = container.querySelector('.abp-shelf-la');
        check('new in series: after Recently Added, before Listen Again', ns && ra.nextElementSibling === ns && ns.nextElementSibling === la && la.nextElementSibling === container.querySelector('.section6'));
        const card = ns && ns.querySelector('.abp-new-card');
        check('new in series: a plain title (no library link), the card with Audible\'s cover and its place in the series',
            ns && /New in Your Series/.test(ns.querySelector('.sectionTitle').textContent) && !ns.querySelector('[data-act="browse"]') && card &&
            card.querySelector('img').getAttribute('src') === NEWS[0].CoverUrl && /The Alloy of Law/.test(card.textContent) && /Mistborn #4/.test(card.textContent));
        card.click();
        await wait(250);
        check('new in series: the card opens the series page', !!doc.querySelector('.abp-series'));
        const badge = [...doc.querySelectorAll('.abp-series .abp-missing-row')].filter(r => r.querySelector('.abp-new-badge')).map(r => r.textContent);
        check('new in series: the book marked New on the series page, only that one', badge.length === 1 && /The Alloy of Law/.test(badge[0]), badge.join(' | '));
        w.close();
    }
    {
        const { w, doc } = await setup('#/home', Object.assign({}, AGAIN, { __cfg: { ShowListenAgainShelf: false } }));
        await wait(900);
        const la = doc.querySelector('.abp-shelf-la');
        check('listen again off: no row', !la || la.style.display === 'none');
        w.close();
    }
    {
        const twice = JSON.parse(JSON.stringify(single));
        twice.Book.TimesFinished = 2;
        const { w, doc } = await setup('#/home', { 'Audiobooks/Books/book1': twice });
        await wait(600);
        doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"] .cardImageContainer').click();
        await wait(200);
        const info = [...doc.querySelectorAll('.abp-book .mediaInfoItem')].map(m => m.textContent);
        check('times finished: "Finished twice" on the book page', info.includes('Finished twice'), info.join('|'));
        w.close();
    }
    {
        const today = new Date();
        const iso = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
        const days = Array.from({ length: 30 }, (_, i) => ({ Date: iso(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29 + i)), Seconds: i === 29 ? 5400 : i === 10 ? 2700 : i === 20 ? 47 : i === 21 ? 60 : 0 }));
        const STATS = { TodaySeconds: 5400, WeekSeconds: 9000, MonthSeconds: 20000, YearSeconds: 360000, TotalSeconds: 400000, CurrentStreakDays: 1, LongestStreakDays: 12, Days: days,
            FinishedPerYear: [{ Year: 2026, Count: 7 }, { Year: 2025, Count: 1 }], TopBooks: [{ Book: single.Book, Seconds: 7200 }, { Book: multi.Book, Seconds: 47 }] };
        const { w, doc, calls } = await setup('#/home', { 'Audiobooks/Stats': STATS });
        await wait(600);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-act="stats"]').click();
        await wait(150);
        const page = doc.querySelector('.abp-stats');
        const asked = calls.find(c => c.path === 'Audiobooks/Stats');
        check('stats: from the library page\'s toolbar, asked in the device\'s time zone', !!page && asked && asked.query.offset === String(-today.getTimezoneOffset()) && !!asked.query.timeZone, JSON.stringify(asked && asked.query));
        const tiles = [...page.querySelectorAll('.abp-stat')].map(t => t.textContent);
        check('stats: the tiles in words', tiles.join('|') === 'Today1h 30m|Last 7 days2h 30m|This month5h 33m|This year100h 0m|Current streak1 day|Longest streak12 days', tiles.join('|'));
        const cols = page.querySelectorAll('.abp-day');
        check('stats: 30 columns, the busiest day full height, a day without listening none', cols.length === 30 && cols[29].querySelector('.abp-day-bar').style.height === '100%' &&
            cols[10].querySelector('.abp-day-bar').style.height === '50%' && !cols[0].querySelector('.abp-day-bar'));
        check('stats: each column says its day and time to screen readers', /: 1h 30m$/.test(cols[29].getAttribute('aria-label')) && /: None$/.test(cols[0].getAttribute('aria-label')), cols[29].getAttribute('aria-label'));
        check('stats: under a minute says so, not rounded up to the minute a streak needs', /: Under 1m$/.test(cols[20].getAttribute('aria-label')) && /: 1m$/.test(cols[21].getAttribute('aria-label')), cols[20].getAttribute('aria-label') + ' / ' + cols[21].getAttribute('aria-label'));
        check('stats: the top line names the busiest day\'s time, the axis ends at today', page.querySelector('.abp-chart-max').textContent === '1h 30m' && /Today$/.test(page.querySelector('.abp-chart-axis').textContent));
        cols[10].focus();
        const tip = page.querySelector('.abp-tip');
        check('stats: focus shows the column\'s time, then its day', !tip.classList.contains('hide') && tip.querySelector('.abp-tip-value').textContent === '45m' && tip.querySelector('.abp-tip-day').textContent === cols[10].getAttribute('data-day'));
        cols[10].blur();
        check('stats: and hides it again', tip.classList.contains('hide'));
        check('stats: books finished per year', /2026\s*7 books/.test(page.querySelector('.abp-finished-years').textContent) && /2025\s*1 book\b/.test(page.querySelector('.abp-finished-years').textContent), page.querySelector('.abp-finished-years').textContent);
        const top = page.querySelectorAll('.abp-top-books [data-open-book]');
        check('stats: this month\'s most listened, with their time', top.length === 2 && /Project Hail Mary/.test(top[0].textContent) && /2h 0m/.test(top[0].textContent) && top[1].querySelector('.mediaInfoItem').textContent === 'Under 1m', top[1].textContent);
        top[0].click();
        await wait(200);
        check('stats: a book opens its page', !!doc.querySelector('.abp-book:not(.hide)'));
        w.close();
    }
    {
        const empty = { TodaySeconds: 0, WeekSeconds: 0, MonthSeconds: 0, YearSeconds: 0, TotalSeconds: 0, CurrentStreakDays: 0, LongestStreakDays: 0, Days: [], FinishedPerYear: [], TopBooks: [] };
        const { w, doc } = await setup('#/home', { 'Audiobooks/Stats': empty });
        await wait(600);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-act="stats"]').click();
        await wait(150);
        const page = doc.querySelector('.abp-stats');
        check('stats: nothing yet says so, in words', /shows here from now on/.test(page.textContent) && /TodayNone/.test(page.textContent) && /None yet/.test(page.querySelector('.abp-finished-years').textContent) && !page.querySelector('.abp-top-books'));
        w.close();
    }
    {
        const { w, doc } = await setup('#/home');
        await wait(600);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        doc.querySelector('.abp-browser [data-act="stats"]').click();
        await wait(150);
        check('stats: a failed request says so', /Could not load your listening stats/.test(doc.querySelector('.abp-stats').textContent));
        w.close();
    }
    {
        // TV layout without a library section: Jellyfin puts library tiles in front, one slot more
        const order = ['resumeaudio', 'latestmedia', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'];
        const { w, doc } = await setup('#/home', { __htmlClass: 'layout-tv', 'Audiobooks/Home': { ContinueListening: [single.Book], RecentlyAdded: [multi.Book], Sections: order } });
        const container = doc.querySelector('.homeSectionsContainer');
        container.innerHTML = homeSlots(['smalllibrarytiles'].concat(order));
        await wait(900);
        const cl = container.querySelector('.abp-shelf-cl'), ra = container.querySelector('.abp-shelf-ra');
        check('tv: rows follow the shifted slots', cl.nextElementSibling === container.querySelector('.section1') && ra.nextElementSibling === container.querySelector('.section2'));
        w.close();
    }
    {
        // order unknown (a server before 1.8.2's answer): Jellyfin's own Continue Listening still marks the spot
        const { w, doc } = await setup('#/home', { 'Audiobooks/Home': { ContinueListening: [single.Book], RecentlyAdded: [multi.Book] } });
        await wait(900);
        const container = doc.querySelector('.homeSectionsContainer');
        const cl = container.querySelector('.abp-shelf-cl'), ra = container.querySelector('.abp-shelf-ra');
        check('unknown order: continue listening at Jellyfin\'s, recently added under it', cl.nextElementSibling === ra && ra.nextElementSibling === container.querySelector('.section2'));
        w.close();
    }
    // ---------------- the rows go up in the same change that brings Jellyfin's sections, not after the page watcher's
    // 50 ms wait (on a phone that wait, behind Jellyfin drawing its page, put them up to a quarter of a second late)
    {
        // Home before Jellyfin has its sections: the container without its name or slots. homesections.js
        // loadSections fills it with the slots and names it in one step, once the libraries are known.
        const bare = doc => { const c = doc.querySelector('.homeSectionsContainer'); c.className = 'sections'; c.innerHTML = ''; };
        const { w, doc, calls } = await setup('#/home', { __before: bare });
        const elem = doc.querySelector('.sections');
        check('home sections not built yet: the rows have their books and wait off the page', calls.some(c => c.path === 'Audiobooks/Home') && !doc.querySelector('.abp-shelf'));
        const build = () => { elem.innerHTML = HOME_SLOTS; elem.classList.add('homeSectionsContainer'); };
        const inPlace = () => {
            const cl = elem.querySelector('.abp-shelf-cl'), ra = elem.querySelector('.abp-shelf-ra');
            return !!cl && cl.nextElementSibling === elem.querySelector('.section2') && !!ra && ra.nextElementSibling === elem.querySelector('.section6') &&
                doc.querySelectorAll('.abp-shelf-cl, .abp-shelf-ra').length === 2;
        };
        // Pages Jellyfin keeps hidden, and a tab that isn't showing, with sections of their own: not where the rows go.
        const hidden = doc.createElement('div');
        hidden.className = 'page hide';
        hidden.innerHTML = '<div class="homeSectionsContainer">' + HOME_SLOTS + '</div>';
        const otherTab = doc.createElement('div');
        otherTab.className = 'page';
        otherTab.innerHTML = '<div class="tabContent pageTabContent"><div class="homeSectionsContainer">' + HOME_SLOTS + '</div></div>';
        doc.body.insertBefore(otherTab, doc.body.firstChild);
        doc.body.insertBefore(hidden, doc.body.firstChild);
        build();
        await Promise.resolve(); // the page watcher's turn comes in the same change (a microtask), before any timer
        check('sections built: the rows go up in the same change, above their slots', inPlace(),
            [...elem.children].map(c => c.className.split(' ').pop()).join(','));
        check('sections built: not into a hidden page or a tab that isn\'t showing', !hidden.querySelector('.abp-shelf') && !otherTab.querySelector('.abp-shelf'));
        hidden.remove();
        otherTab.remove();
        await wait(120);
        elem.innerHTML = HOME_SLOTS; // Jellyfin rebuilds its sections (Settings › Home changed)
        await Promise.resolve();
        check('sections rebuilt: the rows are back in the same change', inPlace());
        await wait(300);
        check('and stay put', inPlace());
        // Something that takes the rows off whenever they go up: they go back at most about every 50 ms, without a loop.
        let removed = 0;
        new w.MutationObserver(() => {
            const rows = elem.querySelectorAll('.abp-shelf');
            if (rows.length) {
                removed++;
                rows.forEach(r => r.remove());
            }
        }).observe(elem, { childList: true });
        elem.appendChild(doc.createElement('div'));
        await wait(500);
        check('rows taken off again and again: put back at most about every 50 ms, no loop', removed > 0 && removed < 40, removed);
        w.close();
    }
    {
        // The rows have their books while another page shows: Jellyfin building home sections there doesn't bring them.
        const bare = doc => { const c = doc.querySelector('.homeSectionsContainer'); c.className = 'sections'; c.innerHTML = ''; };
        const { w, doc } = await setup('#/home', { __before: bare });
        w.location.hash = '#/queue';
        await wait(150);
        const elem = doc.querySelector('.sections');
        elem.innerHTML = HOME_SLOTS;
        elem.classList.add('homeSectionsContainer');
        await wait(150);
        check('not on home: the rows stay off the page', !elem.querySelector('.abp-shelf'));
        w.close();
    }

    // ---------------- sleep timer on a hidden page (dogear-tests-timer-gaps): its wake for the fade comes 10 s before the
    // end, so 8 s before it the volume is already going down (the 1 s timer rests while hidden)
    {
        const { w, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        await setSleep(doc, '5');
        setHidden(doc, true);
        await wait(5 * 60000 - 8000);
        const at8 = a.volume;
        check('sleep timer, page hidden: 8 s before the end the fade has begun', at8 < 0.95 && at8 > 0, String(at8));
        setHidden(doc, false);
        w.close();
    }

    // ---------------- sleep timer: a fade cut short gives the volume back (Jellyfin saves the element's volume as the
    // listener's own); the timer waits while the book is paused, and is over after a long pause
    {
        const { w, doc, deps } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        // The fade goes through the player's gain (a share of the listener's volume), on the element's volume.
        await wait(1300);
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        const realNow = w.Date.now.bind(w.Date);
        let shift = 0;
        w.Date.now = () => realNow() + shift;
        const timers = captureTimers(w);
        const setTimer = minutes => setSleep(doc, String(minutes));
        await setTimer(5);
        shift = 5 * 60000 - 5000; // 5 s left: fading out
        timers.runDue();
        await wait(1100);
        check('sleep timer fades out', a.volume < 0.9 && a.volume > 0, String(a.volume));
        await setTimer(10);
        check('a new timer during the fade gives the volume back', a.volume === 1, String(a.volume));
        shift += 10 * 60000 - 5000;
        timers.runDue();
        await wait(1100);
        check('fading out again', a.volume < 0.9, String(a.volume));
        a.pause(); // the listener pauses during the fade
        const pausedAt = w.Date.now();
        await wait(100);
        shift += 60000;
        await wait(1100);
        const frozen = player.querySelector('.abp-sleep-label').textContent;
        check('paused during the fade: the timer waits with the book, the volume back meanwhile', a.volume === 1 && /^0:0\d$/.test(frozen), String(a.volume) + ' ' + frozen);
        shift += 16 * 60000; // paused past a break: the moment it ends, 15 minutes after the pause, is woken for
        const wake = timers.dueIn(pausedAt + 15 * 60000, pausedAt + 15 * 60000 + 150);
        if (wake) {
            wake.run();
        }
        await wait(50);
        check('paused past a break: the timer is over, woken for 15 minutes after the pause', !!wake && !player.querySelector('.abp-sleep-label').textContent, !!wake + ' ' + player.querySelector('.abp-sleep-label').textContent);
        check('the fades never touched the listener\'s saved volume', deps.appSettings.get('volume') === null, deps.appSettings.get('volume'));
        const paused = pauses(w, a);
        a.play();
        await wait(1100);
        check('the next play isn\'t paused by it', !a.paused && pauses(w, a) === paused);
        await setTimer(10);
        a.pause(); // paused, and the chapter menu (which reads the position) opened before the player was looked at
        player.querySelector('.abp-chapter-list [data-chapter-menu="1"]').click();
        await wait(100);
        w.history.back();
        await wait(250);
        shift += 2 * 60000;
        await wait(1100);
        const held = player.querySelector('.abp-sleep-label').textContent;
        check('a pause the chapter menu read first still holds the timer', /^(10:00|9:5\d)$/.test(held), held);
        w.close();
    }

    // ---------------- a lookup that failed (server restarting) isn't remembered as "not a book"
    {
        const { w, doc } = await setup('#/home');
        const getJSON = w.ApiClient.getJSON;
        let down = true;
        w.ApiClient.getJSON = url => down && url.includes('/Resolve/') ? Promise.reject(new Error('network down')) : getJSON(url);
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        const bar = doc.querySelector('.nowPlayingBarInfoContainer');
        check('lookup failed: not shown as a book yet', bar.title !== 'Open the audiobook player');
        down = false;
        await wait(7000);
        check('the server answers again: the book is picked up while it plays', bar.title === 'Open the audiobook player', bar.title);
        w.close();
    }

    // ---------------- speed and voice boost come from the server, the same on every device
    const withSettings = settings => ({ 'Audiobooks/Books/book1': Object.assign({}, single, { Settings: settings }) });
    const settingsPosts = calls => calls.filter(c => c.type === 'POST' && /\/Settings$/.test(c.path)).map(c => JSON.stringify(c.body));
    {
        // set on another device: this one (nothing stored locally) plays the book at that speed
        const { w, calls } = await setup('#/home', withSettings({ Speed: 1.75, DefaultSpeed: 1.5 }));
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        check('settings: the book\'s speed from the server', a.playbackRate === 1.75 && !settingsPosts(calls).length, a.playbackRate + ' ' + settingsPosts(calls));
        w.close();
    }
    {
        const { w, calls } = await setup('#/home', withSettings({ DefaultSpeed: 1.2 }));
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        check('settings: a book without its own plays at the default speed', a.playbackRate === 1.2 && !settingsPosts(calls).length, String(a.playbackRate));
        w.close();
    }
    {
        // Only the server's: what a browser kept for itself before 0.5.2.0 is neither used nor sent.
        const { w, calls, hub } = await setup('#/home', Object.assign(withSettings({}), { __audio: true, __cfg: CFG16, __storage: { 'abp.speed.book1': '1.25', 'abp.speed.default': '1.5', 'abp.boost.book1': '1' } }));
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        check('settings: a browser\'s own old speed and boost aren\'t used or sent', a.playbackRate === 1 && !hub.boostOn() && !settingsPosts(calls).length, a.playbackRate + ' ' + settingsPosts(calls));
        w.close();
    }
    {
        // Jellyfin's own speed controls (its menu, its speed keys, a remote's command) reach DogEar's player: the speed
        // is the book's from then on, saved on the server as if picked in DogEar's player.
        const { w, calls, doc, pm } = await setup('#/home', withSettings({ Speed: 1.25 }));
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        check('Jellyfin\'s speed menu: the book starts at its own speed', a.playbackRate === 1.25 && !settingsPosts(calls).length, a.playbackRate + ' ' + settingsPosts(calls));
        pm.setPlaybackRate(1.75);
        await wait(300);
        check('Jellyfin\'s speed menu: plays at the speed picked there', a.playbackRate === 1.75, String(a.playbackRate));
        check('Jellyfin\'s speed menu: saved as the book\'s speed, and as the default for books with none, as DogEar\'s own menu does',
            settingsPosts(calls).join() === '{"Speed":1.75,"DefaultSpeed":1.75}', settingsPosts(calls).join());
        await openQueue(w);
        const label = doc.querySelector('.abp-player .abp-speed-label').textContent;
        check('Jellyfin\'s speed menu: DogEar\'s player shows it', /1\.75/.test(label), label);
        pm.setPlaybackRate(1.75);
        await wait(300);
        check('Jellyfin\'s speed menu: the same speed again isn\'t saved again', settingsPosts(calls).length === 1, settingsPosts(calls).join());
        w.close();
    }

    // ---------------- another book on the same element, its first file too: its position isn't the last book's
    {
        const { w, doc } = await setup('#/home');
        await addAudio(w, single.Files[0].ItemId, 12 * 60);
        await wait(1300);
        await openQueue(w);
        // The next book, transcoded from 1 min in (the stream's time starts at 0 there).
        await addAudio(w, multiFiles[0].ItemId, 60, { method: 'Transcode' });
        await wait(800);
        const t = doc.querySelector('.abp-player .abp-t-el').textContent;
        check('another book: not shown at the last book\'s position', doc.querySelector('.abp-player .abp-title').textContent === 'The Final Empire' && t === '1:00', t);
        w.close();
    }

    // ---------------- between two files the player has no source for a moment: not a stop
    {
        const { w, doc, calls, pmOptions, media, hub } = await setup('#/home');
        const a = await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        await setSleep(doc, '30');
        const homes = calls.filter(c => c.path === 'Audiobooks/Home').length;
        // The file's end: the player stops and clears the element, and jellyfin-web takes its time over the next file's
        // playback info (a second for each round trip).
        pmOptions.delay = 1000;
        media.finish(a);
        await wait(2200);
        check('file change: the element has no source for a while', !hub.item() || hub.item().Id === multiFiles[0].ItemId, hub.item() && hub.item().Id);
        await wait(2500);
        check('file change: the next file plays', hub.item() && hub.item().Id === multiFiles[1].ItemId, hub.item() && hub.item().Id);
        check('file change: the sleep timer keeps running', /\d+:\d\d/.test(player.querySelector('.abp-sleep-label').textContent), player.querySelector('.abp-sleep-label').textContent);
        check('file change: no stop (no rows reloaded)', calls.filter(c => c.path === 'Audiobooks/Home').length === homes);
        w.close();
    }

    // ---------------- Pause between two files (Jellyfin getting the next one ready): the next file paused as it starts,
    // not a new start of the book from the server's saved place (whose start replaced Jellyfin's: the book played on)
    {
        const { w, doc, calls, hub, media, deps } = await setup('#/home');
        const a = await addAudio(w, multiFiles[0].ItemId, 4 * 60);
        await wait(1300);
        await openQueue(w);
        await setSleep(doc, '30');
        const release = gateNext(deps, multiFiles[1].ItemId);
        media.finish(a);
        await wait(300);
        const between = !hub.item();
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        const label = () => doc.querySelector('.abp-player .abp-sleep-label').textContent;
        button().click();
        await wait(100);
        const shown = button().title, sleepAt = label();
        await wait(2000);
        release();
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[1].ItemId, 2000);
        await wait(1000);
        const plays = posted(calls, 'Audiobooks/Books/book2/Play').length;
        check('Pause between two files: no new start of the book, the next file paused as it starts', between && plays === 0 && !!hub.item()
            && hub.item().Id === multiFiles[1].ItemId && hub.element().paused, { between, plays, item: hub.item() && hub.item().Id, paused: hub.element().paused });
        check('...shown as paused at once, the sleep timer standing still', shown === 'Play' && button().title === 'Play' && label() === sleepAt, { shown, now: button().title, sleepAt, label: label() });
        button().click();
        await wait(100);
        check('...and Play plays it', !hub.element().paused && button().title === 'Pause');
        w.close();
    }
    {
        // Pause, then Play, both between two files: the next file plays
        const { w, doc, calls, hub, media, deps } = await setup('#/home');
        const a = await addAudio(w, multiFiles[0].ItemId, 4 * 60);
        await wait(1300);
        await openQueue(w);
        const release = gateNext(deps, multiFiles[1].ItemId);
        media.finish(a);
        await wait(300);
        doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(100);
        doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(100);
        release();
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[1].ItemId, 2000);
        await wait(1000);
        check('Pause and Play between two files: the next file plays, no new start', !posted(calls, 'Audiobooks/Books/book2/Play').length && !!hub.item()
            && !hub.element().paused, hub.element().paused);
        w.close();
    }
    {
        // DogEar's Pause, then Play from Jellyfin's own controls (the lock screen's play: playbackManager.unpause), both
        // between two files: the player says paused meanwhile, and the next file plays (the Play was lost: the player
        // knew nothing of the Pause, and DogEar paused the next file)
        const { w, doc, calls, hub, media, deps, pm } = await setup('#/home');
        const a = await addAudio(w, multiFiles[0].ItemId, 4 * 60);
        await wait(1300);
        await openQueue(w);
        const release = gateNext(deps, multiFiles[1].ItemId);
        media.finish(a);
        await wait(300);
        const between = !hub.item();
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        button().click();
        await wait(100);
        const told = hub.player.paused();
        pm.unpause();
        await wait(100);
        release();
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[1].ItemId, 2000);
        await wait(1000);
        check('DogEar\'s Pause, then Jellyfin\'s Play, between two files: the next file plays', between && told && hub.item().Id === multiFiles[1].ItemId && !hub.element().paused
            && button().title === 'Pause' && !posted(calls, 'Audiobooks/Books/book2/Play').length, { between, told, paused: hub.element().paused, title: button().title });
        w.close();
    }

    // ---------------- Pause while a start of DogEar's is on its way, the old file still playing (a chapter or a bookmark in
    // another file, the credits skip, Up next): shown as paused at once, the file it starts paused as it plays, and no
    // second start (the button stayed Pause, and the new file played)
    const slowPlayIn = ms => (plan, query) => new Promise(r => setTimeout(() => r(Object.assign(plan, { StartIndex: query.chapterIndex ? Number(query.chapterIndex) : 0 })), ms));
    const slowPlay = slowPlayIn(1500);
    {
        const { w, doc, calls, hub, pm } = await setup('#/home', { __play: slowPlay });
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const plays = recordPlays(pm);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await wait(200);
        button().click();
        await wait(100);
        const shown = button().title, oldPaused = hub.element().paused;
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[2].ItemId, 3000);
        await wait(1000);
        const item = hub.item() && hub.item().Id, paused = hub.element().paused;
        check('Pause while a start is on its way: shown as paused at once, the old file paused', shown === 'Play' && oldPaused, { shown, oldPaused });
        check('...the file it starts paused as it plays, no second start', item === multiFiles[2].ItemId && paused && button().title === 'Play'
            && posted(calls, 'Audiobooks/Books/book2/Play').length === 1 && plays.length === 1, { item, paused, title: button().title, asked: posted(calls, 'Audiobooks/Books/book2/Play').length, plays: plays.length });
        await wait(17000);
        const reports = calls.filter(c => c.path === 'Audiobooks/Diagnostics').map(c => c.body.Reason);
        check('...and stays so, not reported as a start that never played', !reports.length && hub.element().paused, reports.join(' | '));
        button().click();
        await wait(100);
        check('...and Play plays it', !hub.element().paused && button().title === 'Pause');
        w.close();
    }
    {
        // Pause, then Play, both while the start is on its way: the old file plays on, then the new one
        const { w, doc, hub } = await setup('#/home', { __play: slowPlay });
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await wait(200);
        button().click();
        await wait(100);
        button().click();
        await wait(100);
        const oldPlays = !hub.element().paused;
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[2].ItemId, 3000);
        await wait(1000);
        check('Pause and Play while a start is on its way: the old file plays on, then the new one', oldPlays && hub.item().Id === multiFiles[2].ItemId
            && !hub.element().paused && button().title === 'Pause', { oldPlays, paused: hub.element().paused });
        w.close();
    }
    {
        // Jellyfin's own Pause, then Play (the lock screen, a headset: playbackManager.playPause), both while the start is
        // on its way: the new file plays
        const { w, doc, hub, pm } = await setup('#/home', { __play: slowPlay });
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await wait(200);
        pm.playPause();
        await wait(100);
        pm.playPause();
        await wait(100);
        const oldPlays = !hub.element().paused;
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[2].ItemId, 3000);
        await wait(1000);
        check('Jellyfin\'s Pause and Play while a start is on its way: the old file plays on, then the new one', oldPlays && hub.item().Id === multiFiles[2].ItemId
            && !hub.element().paused && button().title === 'Pause', { oldPlays, paused: hub.element().paused, title: button().title });
        w.close();
    }
    {
        // The old file's stream cut short while the start is on its way (a transcode stopped), nothing paused: the element
        // waits at its end, paused but not by the listener, for jellyfin-web's new stream; then the new file plays
        const { w, doc, hub, pm } = await setup('#/home', { __play: slowPlay });
        const a = await addAudio(w, multiFiles[0].ItemId, 60, { method: 'Transcode' });
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await wait(100);
        await playToEnd(w, a, 30);
        await wait(100);
        const shown = button().title;
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[2].ItemId, 3000);
        await wait(1000);
        check('a stream cut short while a start is on its way: not taken for a Pause, the new file plays', pm.errors.length === 1 && shown === 'Pause'
            && hub.item().Id === multiFiles[2].ItemId && !hub.element().paused && button().title === 'Pause', { errors: pm.errors.length, shown, paused: hub.element().paused, title: button().title });
        w.close();
    }
    {
        // Pause while a start in the file playing is on its way (Restart, its new stream the very URL of the one playing:
        // both from the start of the file): the new stream paused as it plays, one start
        const slow = plan => new Promise(r => setTimeout(() => r(plan), 1500));
        const { w, doc, calls, hub, media } = await setup('#/home', { __play: slow });
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 0);
        playTo(w, a, 120);
        await wait(1300);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        doc.querySelector('.abp-book [data-act="restart"]').click();
        await wait(50);
        doc.querySelector('.abp-confirm [data-id="ok"]').click();
        await wait(300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        const src = a.src, loads = media.loads.length;
        button().click();
        await wait(3000);
        const starts = posted(calls, 'Audiobooks/Books/book1/Play').length;
        check('Pause while a start in the same file is on its way, the same stream URL: the new stream paused as it plays, one start', media.loads.length === loads + 1
            && a.src === src && a.paused && a.currentTime === 0 && button().title === 'Play' && starts === 1,
            { loads: media.loads.length - loads, same: a.src === src, paused: a.paused, t: a.currentTime, title: button().title, starts });
        w.close();
    }
    {
        // DogEar's Pause, then Play from Jellyfin's own controls, both while the start is on its way: shown as playing at
        // once, then the new file plays (the Pause kept for it won: shown paused, the sleep timer held, the file paused)
        const { w, doc, hub, pm } = await setup('#/home', { __play: slowPlay });
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await wait(200);
        button().click();
        await wait(100);
        pm.playPause();
        await wait(100);
        const oldPlays = !hub.element().paused, shown = button().title;
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[2].ItemId, 3000);
        await wait(1000);
        check('DogEar\'s Pause, then Jellyfin\'s Play, while a start is on its way: shown as playing, then the new file plays', oldPlays && shown === 'Pause'
            && hub.item().Id === multiFiles[2].ItemId && !hub.element().paused && button().title === 'Pause', { oldPlays, shown, paused: hub.element().paused, title: button().title });
        w.close();
    }
    {
        // Jellyfin's own Pause while the start is on its way: kept as DogEar's is (it was lost: shown as playing, and the
        // new file played)
        const { w, doc, hub, pm } = await setup('#/home', { __play: slowPlay });
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await wait(200);
        pm.playPause();
        await wait(100);
        const shown = button().title;
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[2].ItemId, 3000);
        await wait(1000);
        check('Jellyfin\'s Pause while a start is on its way: shown as paused, the new file paused as it plays', shown === 'Play'
            && hub.item().Id === multiFiles[2].ItemId && hub.element().paused && button().title === 'Play', { shown, paused: hub.element().paused, title: button().title });
        w.close();
    }
    {
        // Pause between two files of the old book while the start is on its way (a chapter tapped near the end of a file):
        // the book's next file paused as it plays, then the new one (the next file played, shown as paused). The player
        // keeps a Pause between two files itself; Jellyfin's Next, below, brings a file only DogEar's kept Pause holds.
        const { w, doc, hub, deps, media } = await setup('#/home', { __play: slowPlayIn(2500) });
        const a = await addAudio(w, multiFiles[0].ItemId, 290);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        const release = gateNext(deps, multiFiles[1].ItemId);
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await wait(100);
        media.finish(a);
        await wait(300);
        const between = !hub.item();
        button().click();
        await wait(100);
        release();
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[1].ItemId, 1000);
        await wait(300);
        const next = hub.item() && hub.item().Id, nextPaused = hub.element().paused, shown = button().title;
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[2].ItemId, 3000);
        await wait(1000);
        check('Pause between two files while a start is on its way: the next file paused as it plays, then the new one', between && next === multiFiles[1].ItemId && nextPaused
            && shown === 'Play' && hub.item().Id === multiFiles[2].ItemId && hub.element().paused && button().title === 'Play',
            { between, next, nextPaused, shown, paused: hub.element().paused, title: button().title });
        w.close();
    }
    {
        // DogEar's Pause while a start into the last chapter is on its way, then Jellyfin's Next before the server has
        // answered (the lock screen's): dropped, so no file between, and the start's file comes paused (until the
        // review of 15 Dec, jellyfin-web's own: the book's next file, paused as it played, then the start's).
        const { w, doc, hub, pm, pmOptions } = await setup('#/home', { __play: slowPlay });
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await wait(200);
        button().click();
        await wait(100);
        const asked = []; // every file jellyfin-web asks the server how to play (the fake's PlaybackInfo)
        pmOptions.answer = item => { asked.push(item.Id); };
        pm.nextTrack();
        await wait(2500);
        check('Pause while a start into the last chapter is on its way, then Jellyfin\'s Next: no file between, the start\'s file paused',
            !asked.includes(multiFiles[1].ItemId) && hub.item().Id === multiFiles[2].ItemId && hub.element().paused && button().title === 'Play',
            { asked, item: hub.item() && hub.item().Id, paused: hub.element().paused, title: button().title });
        w.close();
    }
    for (const [where, chapter] of [['the file playing', 0], ['another file', 1]]) {
        // DogEar's Pause while the start is on its way, then a newer start before it has played (a chapter): the Pause
        // holds for the newer one too, in the file playing or another (R2's fix 3, its rule: a paused book stays
        // paused across files; it played before)
        const { w, doc, calls, hub } = await setup('#/home', { __play: slowPlay });
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await wait(200);
        button().click();
        await wait(100);
        const shown = button().title;
        doc.querySelector('.abp-player [data-chapter="' + chapter + '"]').click();
        const starts = () => posted(calls, 'Audiobooks/Books/book2/Play').length;
        await waitFor(() => starts() === 2 && !!hub.item() && hub.item().Id === multiFiles[chapter].ItemId && hub.element().currentTime < 1, 4000);
        await wait(1000);
        const item = hub.item() && hub.item().Id;
        check(`Pause while a start is on its way, then a chapter in ${where}: the Pause holds`, shown === 'Play' && starts() === 2 && item === multiFiles[chapter].ItemId
            && hub.element().paused && hub.element().currentTime < 1 && button().title === 'Play',
            { shown, starts: starts(), item, paused: hub.element().paused, t: hub.element().currentTime, title: button().title });
        w.close();
    }
    // The server's answer, 1.5 s on, at the place asked for: a chapter's start, or a place in the book.
    const placedPlay = (plan, q) => new Promise(r => setTimeout(() => {
        const pos = q.chapterIndex ? multiFiles[Number(q.chapterIndex)].BookStartTicks : Number(q.bookPositionTicks || 0), i = Math.min(2, Math.floor(pos / (5 * MIN)));
        r(Object.assign(plan, { StartIndex: i, StartPositionTicks: pos - i * 5 * MIN }));
    }, 1500));
    // A move made once jellyfin-web has the server's answer for the start on its way: it stops the old stream, then asks
    // the server how to stream the start's, and the player holds nothing meanwhile (jellyfin-web playbackmanager.js 2646
    // onPlaybackChanging, 3627 its stop, then 2770 player.play): a second or two here, each round trip taking one.
    const holdingNothing = 'once the player holds nothing (the old stream stopped for the start\'s), ';
    const afterChapter = [
        ['a skip back out of the file it starts in', 'data-act="back"', 1],
        ['a skip forward in the file it starts in', 'data-act="fwd"', 2],
        ['the chapter it starts at again', 'data-chapter="2"', 2]
    ];
    for (const [where, target, file, gap] of [...afterChapter, ...afterChapter.map(m => m.concat(true))]) {
        // DogEar's Pause while a start is on its way (chapter 3, the start of Part 3), then a skip or a chapter: a start
        // of its own, which the Pause holds, in the file it starts in or out of it (R2's fix 3; out of it, the skip's
        // start played before), as a move while paused (the skip's start played; so did the chapter's, made while the
        // player held nothing)
        const { w, doc, calls, hub } = await setup('#/home', Object.assign({ __play: placedPlay }, gap && { __pm: { delay: 1000 } }));
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await wait(200);
        button().click();
        await wait(100);
        const shown = button().title;
        if (gap) {
            await waitFor(() => !hub.item(), 5000);
        }
        const empty = !hub.item();
        doc.querySelector('.abp-player [' + target + ']').click();
        const starts = () => posted(calls, 'Audiobooks/Books/book2/Play').length;
        await waitFor(() => starts() === 2 && !!hub.item() && hub.item().Id === multiFiles[file].ItemId, 4000);
        await wait(1000);
        const item = hub.item() && hub.item().Id;
        check(`Pause while a start is on its way, then ${gap ? holdingNothing : ''}${where}: the Pause holds`, shown === 'Play'
            && empty === !!gap && starts() === 2 && item === multiFiles[file].ItemId && hub.element().paused && button().title === 'Play',
            { shown, empty, starts: starts(), item, paused: hub.element().paused, title: button().title });
        w.close();
    }
    const inFile = [
        ['DogEar\'s skip back', t => t.doc.querySelector('.abp-player [data-act="back"]').click()],
        ['DogEar\'s Previous', t => t.doc.querySelector('.abp-player [data-act="prev"]').click()],
        ['Jellyfin\'s Previous (a headset\'s)', t => t.pm.previousTrack()],
        ['Jellyfin\'s Next (a headset\'s)', t => t.pm.nextTrack()],
        ['the lock screen\'s seek', t => t.pm.seekMs(60 * 1000, t.player)],
        ['a chapter tapped', t => t.doc.querySelector('.abp-player [data-chapter="1"]').click()]
    ];
    for (const [where, move, gap] of [...inFile, ...inFile.map(m => m.concat(true))]) {
        // DogEar's Pause while a start in the file playing is on its way (a bookmark at 15:00 in a book of one file), then
        // a move in that file: a start only because the start's stream isn't playing yet, which the Pause holds, as a
        // move while paused (it played: the Pause was kept for the bookmark's start, which the move's replaced; a chapter's
        // played too, made while the player held nothing)
        const slow = plan => new Promise(r => setTimeout(() => r(plan), 1500));
        const meta = [], positions = [];
        const t = await setup('#/home', Object.assign({ __play: slow, __before: d => fakeMediaSession(d.defaultView, meta, positions) }, gap && { __pm: { delay: 1000 } }));
        const { w, doc, calls, hub, routes } = t;
        routes['Audiobooks/Books/book1'] = Object.assign(JSON.parse(JSON.stringify(single)),
            { Bookmarks: [{ Id: 'bm1', FileIndex: 0, PositionTicks: 15 * MIN, BookPositionTicks: 15 * MIN, Note: 'here' }] });
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 0);
        playTo(w, a, 120);
        await wait(1300);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        doc.querySelector('.abp-book [data-bm="bm1"]').click();
        await wait(50);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        button().click();
        await wait(100);
        const shown = button().title;
        if (gap) {
            await waitFor(() => !hub.item(), 5000);
        }
        const empty = !hub.item();
        move(t);
        const starts = () => posted(calls, 'Audiobooks/Books/book1/Play').length;
        await waitFor(() => starts() === 2, 4000);
        await wait(17000);
        const reports = calls.filter(c => c.path === 'Audiobooks/Diagnostics').map(c => c.body.Reason);
        check(`Pause while a start in the file playing is on its way, then ${gap ? holdingNothing : ''}${where}: the Pause holds, not reported as a start that never played`,
            shown === 'Play' && empty === !!gap && starts() === 2 && hub.element().paused && button().title === 'Play' && !reports.length,
            { shown, empty, starts: starts(), paused: hub.element().paused, title: button().title, reports });
        w.close();
    }

    // ---------------- after a book, an AudioBook file of no book DogEar knows (music never reaches DogEar's player: it
    // plays in Jellyfin's own): plain speed and sound; the book's timer ends
    {
        const NO_BOOK = 'dddd4444dddd4444dddd4444dddd4444';
        const { w, doc, calls, pm, hub, media, itemFor } = await setup('#/home', Object.assign(withSettings({ Speed: 2 }), { __audio: true, __cfg: CFG16, __items: { [NO_BOOK]: { Name: 'Not a book' } } }));
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="boost"]').click();
        const src = media.audio.sourceNodes[0];
        const route = () => media.audio.route(src).join(' > ');
        await setSleep(doc, '30');
        check('book: its speed and boost', a.playbackRate === 2 && hub.boostOn() && route().includes('compressor'), a.playbackRate + ' ' + route());
        await pm.play({ items: [itemFor(NO_BOOK)] });
        await wait(1300);
        check('no book: plain speed', hub.item() && hub.item().Id === NO_BOOK && a.playbackRate === 1 && a.defaultPlaybackRate === 1, a.playbackRate + ' ' + a.defaultPlaybackRate);
        check('no book: the book\'s speed isn\'t saved as the 1 put back for it', !calls.some(c => c.path === 'Audiobooks/Books/book1/Settings' && c.body && c.body.Speed === 1));
        check('no book: no voice boost', !hub.boostOn() && route() === 'source > gain > gain > gain > destination', route());
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() + 31 * 60000; // the book again, long after the old timer would have run out
        const paused = pauses(w, a);
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1500);
        check('the book later: not paused by the timer set before the other file', pauses(w, a) === paused && !a.paused);
        check('the book later: its own speed again', a.playbackRate === 2, String(a.playbackRate));
        w.close();
    }

    // ---------------- a change to the playing book (a favourite) reloads the player's copy, keeping this device's speed
    {
        const { w, doc, calls, media, hub } = await setup('#/home', { 'Audiobooks/Books/book2': Object.assign({}, multi, { Settings: { Speed: 2 } }), __audio: true, __cfg: CFG16 });
        const a = await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="speed"]').click();
        await wait(20);
        [...doc.querySelectorAll('.abp-menu .actionSheetMenuItem')].find(b => b.textContent === '1.5×').click();
        await wait(200);
        const gets = () => calls.filter(c => c.type === 'GET' && c.path === 'Audiobooks/Books/book2').length;
        const before = gets();
        doc.querySelector('.abp-player [data-act="favorite"]').click();
        await wait(300);
        check('favourite while playing: the player\'s copy of the book reloaded', calls.some(c => c.type === 'FAVORITE' && c.path === 'book2') && gets() > before);
        media.finish(a); // the next file: its speed is the book's
        await wait(800);
        check('...with the speed set here, not the older one the server answered with', hub.item() && hub.item().Id === multiFiles[1].ItemId && a.playbackRate === 1.5, String(a.playbackRate));
        w.close();
    }

    // ---------------- ... with the book's page open: one request for its details, for the player and the page (two left
    // at once: a forced load never shared one on its way)
    {
        const { w, doc, calls, routes } = await setup('#/home');
        const book = routes['Audiobooks/Books/book1'] = JSON.parse(JSON.stringify(single));
        w.ApiClient.updateFavoriteStatus = (uid, id, fav) => { book.Book.IsFavorite = fav; return Promise.resolve({ IsFavorite: fav }); };
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        const gets = () => calls.filter(c => c.type === 'GET' && c.path === 'Audiobooks/Books/book1').length;
        const before = gets();
        doc.querySelector('.abp-book [data-act="favorite"]').click();
        await wait(1000);
        const fav = doc.querySelector('.abp-book [data-act="favorite"]').title;
        await openQueue(w);
        const player = !!doc.querySelector('.abp-player .abp-fav-icon.ratingbutton-icon-withrating');
        check('a Favorite on the playing book\'s page: one request for its details, the page and the player both showing it', gets() - before === 1 && /remove/i.test(fav) && player,
            { gets: gets() - before, fav, player });
        w.close();
    }

    // ---------------- Favorite, then Mark played before the first refresh has answered: the page ends showing both (the
    // second refresh shared the first one's request, which left before the finish was stored)
    {
        const { w, doc, routes } = await setup('#/home');
        const book = routes['Audiobooks/Books/book1'] = JSON.parse(JSON.stringify(single));
        w.ApiClient.updateFavoriteStatus = (uid, id, fav) => { book.Book.IsFavorite = fav; return Promise.resolve({ IsFavorite: fav }); };
        const ajax = w.ApiClient.ajax, getJSON = w.ApiClient.getJSON;
        w.ApiClient.ajax = req => {
            if (/book1\/Finished/.test(req.url)) {
                book.Book.Progress = Object.assign({}, book.Book.Progress, { IsFinished: true });
            }
            return ajax(req);
        };
        await wait(500);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        // The book's details answered 400 ms after they were asked for, as the server had them then.
        w.ApiClient.getJSON = url => { const r = getJSON(url); return /\/Audiobooks\/Books\/book1$/.test(new URL(url).pathname) ? r.then(x => wait(400).then(() => x)) : r; };
        const page = doc.querySelector('.abp-book');
        page.querySelector('[data-act="favorite"]').click();
        await wait(100);
        page.querySelector('[data-act="played"]').click();
        await wait(1200);
        const played = page.querySelector('[data-act="played"]').title, fav = page.querySelector('[data-act="favorite"]').title;
        check('Favorite, then Mark played before the refresh answered: the page shows both', /unplayed/i.test(played) && /remove/i.test(fav), played + ' / ' + fav);
        w.close();
    }

    // ---------------- ... and Jellyfin's UserDataChanged between them (it empties the kept copies): the first refresh's
    // answer, coming last, still doesn't draw over the second's
    {
        const subs = [];
        const { w, doc, routes } = await setup('#/home', { __api: () => ({ subscribe: (types, fn) => subs.push({ types, fn }) }) });
        const book = routes['Audiobooks/Books/book1'] = JSON.parse(JSON.stringify(single));
        w.ApiClient.updateFavoriteStatus = (uid, id, fav) => { book.Book.IsFavorite = fav; return Promise.resolve({ IsFavorite: fav }); };
        const ajax = w.ApiClient.ajax, getJSON = w.ApiClient.getJSON;
        w.ApiClient.ajax = req => {
            if (/book1\/Finished/.test(req.url)) {
                book.Book.Progress = Object.assign({}, book.Book.Progress, { IsFinished: true });
            }
            return ajax(req);
        };
        await wait(500);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        // The Favorite's refresh answers in 1.5 s, Mark played's in 100 ms.
        const delays = [1500, 100];
        w.ApiClient.getJSON = url => {
            const r = getJSON(url);
            return /\/Audiobooks\/Books\/book1$/.test(new URL(url).pathname) ? r.then(x => wait(delays.length ? delays.shift() : 0).then(() => x)) : r;
        };
        const titles = () => ['played', 'favorite'].map(act => doc.querySelector('.abp-book [data-act="' + act + '"]').title).join(' / ');
        doc.querySelector('.abp-book [data-act="favorite"]').click();
        await wait(600);
        subs.forEach(sub => sub.types.includes('UserDataChanged') && sub.fn({}, { MessageType: 'UserDataChanged' })); // 500 ms after the change
        await wait(100);
        doc.querySelector('.abp-book [data-act="played"]').click();
        await wait(400);
        const mid = titles();
        await wait(2000);
        check('Favorite, a live update, then Mark played answering first: the page keeps both', /unplayed/i.test(mid) && /remove/i.test(mid) && titles() === mid, mid + ' -> ' + titles());
        w.close();
    }
    {
        // The player's copy of the playing book: Favorite, then another device takes it out of the favourites (its
        // UserDataChanged), then a bookmark added, answering first
        const subs = [];
        const { w, doc, routes } = await setup('#/home', { __api: () => ({ subscribe: (types, fn) => subs.push({ types, fn }) }) });
        const book = routes['Audiobooks/Books/book1'] = JSON.parse(JSON.stringify(single));
        w.ApiClient.updateFavoriteStatus = (uid, id, fav) => { book.Book.IsFavorite = fav; return Promise.resolve({ IsFavorite: fav }); };
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        const delays = [1500, 100], getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => {
            const r = getJSON(url);
            return /\/Audiobooks\/Books\/book1$/.test(new URL(url).pathname) ? r.then(x => wait(delays.length ? delays.shift() : 0).then(() => x)) : r;
        };
        const fav = () => !!doc.querySelector('.abp-player .abp-fav-icon.ratingbutton-icon-withrating');
        doc.querySelector('.abp-player [data-act="favorite"]').click();
        await wait(300);
        book.Book.IsFavorite = false;
        subs.forEach(sub => sub.types.includes('UserDataChanged') && sub.fn({}, { MessageType: 'UserDataChanged' }));
        await wait(100);
        doc.querySelector('.abp-player [data-act="bookmark"]').click();
        await wait(20);
        doc.querySelector('.abp-prompt form').dispatchEvent(new w.Event('submit', { cancelable: true })); // a second change
        await wait(2000);
        check('...the player\'s copy: the first refresh\'s answer, coming last, doesn\'t draw over the second\'s', delays.length === 0 && !fav(), { delays: delays.length, fav: fav() });
        w.close();
    }
    {
        // ...the second refresh failing: the player shows the first one's answer (it kept the copy from before both)
        const { w, doc, routes } = await setup('#/home');
        const book = routes['Audiobooks/Books/book1'] = JSON.parse(JSON.stringify(single));
        w.ApiClient.updateFavoriteStatus = (uid, id, fav) => { book.Book.IsFavorite = fav; return Promise.resolve({ IsFavorite: fav }); };
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        const answers = ['slow', 'fail'], getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => {
            const r = getJSON(url);
            if (!/\/Audiobooks\/Books\/book1$/.test(new URL(url).pathname) || !answers.length) {
                return r;
            }
            return answers.shift() === 'slow' ? r.then(x => wait(1500).then(() => x)) : wait(100).then(() => Promise.reject(Object.assign(new Error('503'), { status: 503 })));
        };
        const fav = () => !!doc.querySelector('.abp-player .abp-fav-icon.ratingbutton-icon-withrating');
        doc.querySelector('.abp-player [data-act="favorite"]').click();
        await wait(300);
        doc.querySelector('.abp-player [data-act="bookmark"]').click();
        await wait(20);
        doc.querySelector('.abp-prompt form').dispatchEvent(new w.Event('submit', { cancelable: true })); // a second change
        await wait(2000);
        check('...the second refresh failing: the player shows the first one\'s answer', !answers.length && fav(), { answers: answers.length, fav: fav() });
        w.close();
    }

    // ---------------- a later request for the playing book's details failing, or never answering (the book page opened as
    // its file starts): the player shows the book from its own request (it had none until 5 s on, or for good)
    for (const how of ['failing', 'never answering']) {
        const { w, doc } = await setup('#/home');
        await wait(500);
        const getJSON = w.ApiClient.getJSON;
        let n = 0;
        w.ApiClient.getJSON = url => {
            const r = getJSON(url);
            if (!/\/Audiobooks\/Books\/book1$/.test(new URL(url).pathname) || ++n > 2) {
                return r;
            }
            // The player's request answers in 1.5 s; the book page's, 100 ms later, fails at once or never answers.
            return n === 1 ? r.then(x => wait(1500).then(() => x))
                : how === 'failing' ? wait(50).then(() => Promise.reject(Object.assign(new Error('503'), { status: 503 }))) : new Promise(() => {});
        };
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(100);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(2000);
        await openQueue(w);
        const title = doc.querySelector('.abp-player .abp-title');
        check(`a later request for the playing book's details ${how}: the player shows the book from its own`, n === 2 && !!title && title.textContent === 'Project Hail Mary'
            && doc.querySelectorAll('.abp-player .abp-chapter-list [data-chapter]').length === 3, { n, title: title && title.textContent });
        w.close();
    }

    // ---------------- the last bookmark deleted on the book page: its section goes too (an empty "Bookmarks" stayed)
    {
        const { w, doc, routes } = await setup('#/home');
        const book = routes['Audiobooks/Books/book1'] = Object.assign(JSON.parse(JSON.stringify(single)),
            { Bookmarks: [{ Id: 'bm1', FileIndex: 0, PositionTicks: 5 * MIN, BookPositionTicks: 5 * MIN, Note: 'here' }] });
        const ajax = w.ApiClient.ajax;
        w.ApiClient.ajax = req => {
            if (req.type === 'DELETE' && /Bookmarks\/bm1$/.test(req.url)) {
                book.Bookmarks = [];
            }
            return ajax(req);
        };
        await wait(500);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        const had = !!doc.querySelector('.abp-book .abp-bookmarks [data-bm="bm1"]');
        doc.querySelector('.abp-book .abp-bm-del').click();
        await wait(300);
        check('the last bookmark deleted: no Bookmarks section left', had && !doc.querySelector('.abp-book .abp-bookmarks'), { had, section: !!doc.querySelector('.abp-book .abp-bookmarks') });
        w.close();
    }

    // ---------------- a favourite whose change can't go out (ApiClient's updateFavoriteStatus throwing: another script's
    // wrapper): said so, as when the server refuses it
    {
        const { w, doc } = await setup('#/home');
        w.ApiClient.updateFavoriteStatus = () => { throw new Error('a wrapper failed'); };
        await wait(600);
        doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"] [data-card-act="favorite"]').click();
        await wait(100);
        const toasts = (doc.querySelector('.abp-toasts') || {}).textContent || '';
        check('updateFavoriteStatus throwing: "Could not update favorites"', /Could not update favorites/.test(toasts), toasts);
        w.close();
    }

    // ---------------- TV layout: a remote reaches the cards and the chapter rows
    {
        const { w, calls, doc } = await setup('#/home', { __htmlClass: 'layout-tv' });
        await wait(900);
        const card = doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"]');
        check('tv: the card is a button, with no other control inside', card && card.tagName === 'BUTTON' && !card.querySelector('button, a'));
        card.click();
        await wait(200);
        check('tv: pressing it opens the book', !!doc.querySelector('.abp-book'));
        const row = doc.querySelector('.abp-book .abp-row[data-chapter="2"]');
        check('tv: chapter rows take focus', row && row.getAttribute('tabindex') === '0' && row.classList.contains('focusable'));
        if (row) row.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await wait(200);
        check('tv: OK on a chapter plays it', calls.some(c => c.path === 'Audiobooks/Books/book1/Play' && c.query.chapterIndex === '2'));
        w.close();
    }

    // ---------------- a focused chapter row is focused again when the list redraws (where a TV remote was)
    {
        const { w, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        const row = doc.querySelector('.abp-player .abp-row[data-chapter="2"]');
        row.focus();
        playTo(w, a, 10 * 60 + 5); // played on into the next chapter: the list redraws
        await wait(1300);
        const now = doc.activeElement;
        check('a focused chapter row keeps focus through a redraw', row.isConnected === false && now && now.getAttribute('data-chapter') === '2', now && now.outerHTML.slice(0, 60));
        w.close();
    }

    // ---------------- "end of chapter" follows the listener to another chapter
    {
        const { w, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        await setSleep(doc, 'chapter');
        player.querySelector('[data-act="next"]').click(); // chapter 3, at 20:00
        await wait(1300);
        check('end of chapter, then Next: not paused at the new chapter\'s start', pauses(w, a) === 0 && !a.paused, String(pauses(w, a)));
        playTo(w, a, 30 * 60 - 0.2);
        await wait(1300);
        check('...it pauses at the end of that chapter', pauses(w, a) >= 1);
        w.close();
    }

    // ---------------- the playing book's page keeps its chapters heading
    {
        const { w, doc } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        const cover = doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"] .cardImageContainer');
        cover.querySelector('img').dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
        await wait(1500);
        const section = doc.querySelector('.abp-book .abp-chapters');
        check('playing book\'s page: the chapters heading and list stay', section && !!section.querySelector('h2') && !!section.querySelector('.itemsContainer .abp-row'), section && section.innerHTML.slice(0, 80));
        w.close();
    }

    // ---------------- Jellyfin's detail pages: an item that isn't a book is asked about once
    {
        const { w, calls } = await setup('#/details?id=movie1&serverId=s', { __cfg: { OpenLibrariesInBrowser: false } });
        await wait(600);
        w.location.hash = '#/home';
        await wait(300);
        w.location.hash = '#/details?id=movie1&serverId=s';
        await wait(600);
        const asked = calls.filter(c => c.path === 'Audiobooks/Resolve/movie1').length;
        check('detail pages: a non-book is looked up once', asked === 1, String(asked));
        w.close();
    }

    // A book whose opening credits are a file of their own.
    const credA = 'eeee0001eeee0001eeee0001eeee0001', credB = 'eeee0002eeee0002eeee0002eeee0002';
    const credMulti = {
        Book: { Id: 'bookC', Title: 'Credits First', Author: 'X', DurationTicks: 11 * MIN, FileCount: 2, Progress: { IsStarted: false } },
        Overview: null, Genres: [], People: [], HasEmbeddedChapters: false, ProviderIds: {}, Bookmarks: [],
        Files: [{ Index: 0, ItemId: credA, Name: 'Opening Credits', RuntimeTicks: 1 * MIN, BookStartTicks: 0 }, { Index: 1, ItemId: credB, Name: 'Chapter 1', RuntimeTicks: 10 * MIN, BookStartTicks: 1 * MIN }],
        Chapters: [
            { Index: 0, Title: 'Opening Credits', FileIndex: 0, ItemId: credA, StartTicks: 0, BookStartTicks: 0, DurationTicks: 1 * MIN, IsCredits: true },
            { Index: 1, Title: 'Chapter 1', FileIndex: 1, ItemId: credB, StartTicks: 0, BookStartTicks: 1 * MIN, DurationTicks: 10 * MIN }
        ]
    };
    // ---------------- skipping opening credits into the next file: asked for once while the player switches
    {
        const { w, calls } = await setup('#/home', { 'Audiobooks/Books/bookC': credMulti, ['Audiobooks/Resolve/' + credA]: credMulti.Book, __cfg: CFG16, __play: (plan, query) => Object.assign(plan, { StartIndex: query.chapterIndex === '1' ? 1 : 0 }) });
        const { pm, pmOptions } = w.__t;
        const plays = [], play = pm.play;
        pm.play = function (o) {
            plays.push(o);
            if (plays.length > 1) {
                pmOptions.delay = 3000; // the switch to the next file takes its time (each of Jellyfin's round trips)
            }
            return play.apply(pm, arguments);
        };
        await addAudio(w, credA, 5);
        await wait(6000);
        const asked = posted(calls, 'Audiobooks/Books/bookC/Play').length;
        check('credits skip into another file: one Play while the player switches', asked === 1 && plays.length === 2 && plays[1].startIndex === 1, asked + ' ' + JSON.stringify(plays.slice(1)));
        w.close();
    }

    // ---------------- ... and that start failing (offline, the server restarting): tried again 10 s on, not at the look
    // its failure brings at once (a Play request and a toast at each look, until the credits ended)
    {
        let offline = true;
        const toasts = [];
        const { w, calls, hub } = await setup('#/home', { 'Audiobooks/Books/bookC': credMulti, ['Audiobooks/Resolve/' + credA]: credMulti.Book, __cfg: CFG16,
            __deps: { toast: text => toasts.push(text) },
            __play: (plan, query) => (offline ? Promise.reject(new TypeError('Failed to fetch')) : Object.assign(plan, { StartIndex: query.chapterIndex === '1' ? 1 : 0 })) });
        const asked = () => posted(calls, 'Audiobooks/Books/bookC/Play').length;
        const failed = () => toasts.filter(t => /Could not start playback/.test(t)).length;
        await addAudio(w, credA, 5);
        await wait(3000);
        check('a credits skip whose start fails: one Play and one toast in 3 s, not one at each look', asked() === 1 && failed() === 1, { asked: asked(), toasts: failed() });
        await wait(5500);
        const before = asked();
        offline = false;
        await waitFor(() => !!hub.item() && hub.item().Id === credB, 4000);
        check('...tried again 10 s after it failed, and on to chapter 1 once Play answers', before === 1 && asked() === 2 && failed() === 1 && !!hub.item() && hub.item().Id === credB,
            { before, asked: asked(), toasts: failed(), item: hub.item() && hub.item().Id });
        w.close();
    }

    // ---------------- a start whose request fails once the listener has gone on to another: no word of it (the newer one
    // plays), where one nothing replaced says so
    for (const replaced of [true, false]) {
        const toasts = [];
        let refuse;
        const { w, doc, calls, hub, pm } = await setup('#/list?parentId=abc00000000000000000000000000001', {
            __deps: { toast: text => toasts.push(text) },
            __play: plan => (plan.BookId === 'book1' ? new Promise((r, reject) => { refuse = reject; }) : plan)
        });
        const playCard = id => doc.querySelector(`.abp-browser .abp-card[data-book="${id}"] [data-card-act="play"]`).click();
        await waitFor(() => !!doc.querySelector('.abp-browser .abp-card'));
        playCard('book1');
        await waitFor(() => !!refuse);
        if (replaced) {
            playCard('book2');
            await waitFor(() => !!hub.item());
        }
        refuse(new TypeError('Failed to fetch'));
        await wait(300);
        const said = toasts.filter(x => /Could not start playback/.test(x)).length;
        check(replaced ? 'a start replaced by a newer one, its request then failing: no word of it' : '... with nothing newer: told',
            posted(calls, 'Audiobooks/Books/book1/Play').length === 1 && said === (replaced ? 0 : 1) && pm.streamInfos.length === (replaced ? 1 : 0), { said, plays: pm.streamInfos.length });
        w.close();
    }

    // ---------------- ... a Stop while that start was on its way, or a newer start of DogEar's: not a skip that failed. The
    // book's next start in its credits skips them at once (it waited 10 s, held back as after a failure)
    const credPlay = slowFirst => {
        let n = 0;
        return (plan, query) => {
            const p = Object.assign(plan, { StartIndex: query.chapterIndex === '1' ? 1 : 0, StartPositionTicks: Number(query.bookPositionTicks || 0) });
            return n++ < slowFirst ? new Promise(r => setTimeout(() => r(p), 2000)) : p;
        };
    };
    {
        const { w, calls, hub, pm } = await setup('#/home', { 'Audiobooks/Books/bookC': credMulti, ['Audiobooks/Resolve/' + credA]: credMulti.Book, __cfg: CFG16, __play: credPlay(1) });
        const asked = () => posted(calls, 'Audiobooks/Books/bookC/Play').length;
        await addAudio(w, credA, 5);
        await wait(300);
        const during = asked();
        pm.stop();
        await wait(60000);
        await addAudio(w, credA, 5);
        await waitFor(() => asked() > 1, 1000);
        const again = asked();
        await waitFor(() => !!hub.item() && hub.item().Id === credB, 2000);
        check('a Stop while the credits skip\'s start was on its way: the next start in the credits skips them at once', during === 1 && again === 2 && !!hub.item() && hub.item().Id === credB,
            { during, again, item: hub.item() && hub.item().Id });
        w.close();
    }
    {
        const { w, doc, calls, hub } = await setup('#/home', { 'Audiobooks/Books/bookC': credMulti, ['Audiobooks/Resolve/' + credA]: credMulti.Book, __cfg: CFG16, __play: credPlay(1) });
        const asked = () => posted(calls, 'Audiobooks/Books/bookC/Play').length;
        await addAudio(w, credA, 40);
        await wait(100);
        await openQueue(w);
        const during = asked();
        doc.querySelector('.abp-player [data-act="back"]').click(); // back from chapter 1, where the skip goes: into the credits
        await waitFor(() => asked() > 2, 1500);
        const again = asked();
        await waitFor(() => !!hub.item() && hub.item().Id === credB, 2000);
        check('a newer start in the credits while the skip\'s was on its way: skipped at once', during === 1 && again === 3 && !!hub.item() && hub.item().Id === credB,
            { during, again, item: hub.item() && hub.item().Id });
        w.close();
    }

    // ---------------- "end of chapter", then Jellyfin's own slider past that end: the new chapter's end, not a pause
    {
        const { w, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(300);
        await openQueue(w);
        await setSleep(doc, 'chapter');
        await seekTo(w, a, 25 * 60); // Jellyfin's slider, to chapter 3
        check('jump past the end of chapter: not paused there', pauses(w, a) === 0 && !a.paused, String(pauses(w, a)));
        playTo(w, a, 30 * 60 - 0.2);
        await wait(300);
        check('...it pauses at the end of the chapter landed in', pauses(w, a) >= 1);
        w.close();
    }

    // ---------------- ... the same in a transcode, where the slider's seek is a new stream from there: the old stream plays
    // on until Jellyfin has the server's answer (the element seeks nothing), and the seek counts once it lands
    {
        const { w, doc, pm, pmOptions } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60, { method: 'Transcode' });
        await wait(300);
        await openQueue(w); // the open player looks at each second of the stream (timeupdate)
        await setSleep(doc, 'chapter');
        pmOptions.delay = 300; // each of Jellyfin's round trips for the new stream
        pm.seek(25 * MIN);
        const old = a.currentTime;
        for (let s = 1; s <= 3; s++) {
            playTo(w, a, old + s); // the old stream (from 12:00) plays on meanwhile
            await wait(120);
        }
        check('transcode: while the jump past the end of chapter is on its way, no pause', pm.streamInfos.length === 1 && pauses(w, a) === 0 && !a.paused, { streams: pm.streamInfos.length, pauses: pauses(w, a) });
        await waitFor(() => pm.streamInfos.length === 2 && !w.__dogearPlayer.seeking());
        await wait(300);
        check('transcode: jump past the end of chapter: not paused there', pm.streamInfos.length === 2 && pauses(w, a) === 0 && !a.paused, String(pauses(w, a)));
        playTo(w, a, a.currentTime + 5 * 60 - 0.2); // the new stream (from 25:00) to the chapter's end
        await wait(300);
        check('transcode: ...it pauses at the end of the chapter landed in', pauses(w, a) >= 1);
        w.close();
    }

    // ---------------- ... and a skip past that end into the next file (a start there): the end of the chapter landed in
    {
        const { w, doc } = await setup('#/home', { __play: (plan, q) => (q.bookPositionTicks == null ? plan
            : Object.assign(plan, { StartIndex: Math.floor(q.bookPositionTicks / (5 * MIN)), StartPositionTicks: q.bookPositionTicks % (5 * MIN) })) });
        const a = await addAudio(w, multiFiles[0].ItemId, 4 * 60 + 50); // 10 s before the end of part 1 (its chapter)
        await wait(300);
        await openQueue(w);
        await setSleep(doc, 'chapter');
        doc.querySelector('.abp-player [data-act="fwd"]').click(); // 30 s on: 20 s into part 2
        await waitFor(() => w.__dogearPlayer.item().Id === multiFiles[1].ItemId && a.currentTime === 20);
        await wait(300);
        check('skip past the end of chapter into the next file: not paused there', a.currentTime === 20 && pauses(w, a) === 0 && !a.paused, { t: a.currentTime, pauses: pauses(w, a) });
        playTo(w, a, 5 * 60 - 0.2);
        await wait(300);
        check('...it pauses at the end of the chapter landed in', pauses(w, a) >= 1);
        w.close();
    }

    // ---------------- ... and Jellyfin's slider past that end while a start in the file playing is on its way (as from a
    // bookmark: its new stream can be sought before it starts): the end of the chapter landed in, once the start plays
    {
        const subs = [];
        let hold = false; // the new stream's length not known yet: it starts once it is (media.metadata, then media.data)
        const { w, doc, media, pm } = await setup('#/home', {
            __api: castApi(subs, 'devB', 'sessB'),
            __play: (plan, q) => Object.assign(plan, { StartPositionTicks: Number(q.bookPositionTicks) || 0 }),
            __durations: () => (hold ? null : undefined)
        });
        const a = await addAudio(w, A1, 12 * 60);
        await wait(300);
        await openQueue(w);
        await setSleep(doc, 'chapter'); // the end of chapter 2, at 20:00
        hold = true;
        const loads = media.loads.length;
        castSend(subs, 'sessA', 'sessB', 'play', { book: 'book1', opts: { bookPositionTicks: 15 * MIN } });
        await waitFor(() => media.loads.length > loads);
        media.metadata(a, 30 * 60, true);
        await wait(100);
        pm.seek(25 * MIN); // to chapter 3, in the new stream, before it plays
        await wait(100);
        hold = false;
        media.data(a);
        await waitFor(() => !a.paused && !w.__dogearPlayer.changing());
        await wait(300);
        check('seek landed while a start was on its way, past the end of chapter: not paused there', a.currentTime === 25 * 60 && pauses(w, a) === 0 && !a.paused, { t: a.currentTime, pauses: pauses(w, a) });
        playTo(w, a, 30 * 60 - 0.2);
        await wait(300);
        check('...it pauses at the end of the chapter landed in', pauses(w, a) >= 1);
        w.close();
    }

    // ---------------- "end of chapter", then a jump to just before that end, and listened past it: pauses at that end
    {
        const { w, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(300);
        await openQueue(w);
        await setSleep(doc, 'chapter');
        await seekTo(w, a, 20 * 60 - 1.5); // Jellyfin's slider, 1.5 s before the chapter's end
        check('jump to just before the end of chapter: not paused yet', pauses(w, a) === 0 && !a.paused, String(pauses(w, a)));
        playTo(w, a, 20 * 60 + 0.5); // listened on past the end
        await wait(300);
        check('jump to just before the end of chapter: then pauses at that end', pauses(w, a) >= 1 && a.paused, String(pauses(w, a)));
        w.close();
    }

    // ---------------- a tick that comes late (a page in the background is woken once a minute) still pauses
    {
        const { w, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        const timers = captureTimers(w);
        await setSleep(doc, '5');
        const realNow = w.Date.now.bind(w.Date);
        w.Date.now = () => realNow() + 7 * 60000;
        timers.runDue(); // the page's timers, all held back until now
        await wait(1300);
        check('a timer found 2 minutes overdue while playing: pauses', pauses(w, a) >= 1 && a.paused, String(pauses(w, a)));
        w.close();
    }

    // ---------------- the chapter editor (admins): rename, move a start, delete, add a chapter where the book plays
    {
        const { w, calls, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        const saved = () => calls.filter(c => c.type === 'POST' && c.path === 'Audiobooks/Books/book1/Chapters').map(c => c.body.Chapters);
        const ids = () => [...[...doc.querySelectorAll('.abp-menu')].pop().querySelectorAll('[data-id]')].map(b => b.getAttribute('data-id'));
        const submit = async text => {
            const form = doc.querySelector('.abp-prompt form');
            form.querySelector('input').value = text;
            form.dispatchEvent(new w.Event('submit', { cancelable: true }));
            await wait(150);
        };
        const menuOf = async index => { player.querySelector('.abp-chapter-list [data-chapter-menu="' + index + '"]').click(); await wait(50); };
        await menuOf(1);
        check('chapter editor: chapter 2 playing at 12:00: rename, move its start here, delete', ['rename', 'move', 'delete'].every(id => ids().includes(id)), ids().join(','));
        await pick(doc, 'rename');
        check('chapter editor: rename asks with the title filled in', doc.querySelector('.abp-prompt input').value === 'Chapter 2');
        await submit('  The Petrova Line ');
        const renamed = saved()[0];
        check('chapter editor: rename sends the whole list, that title changed', renamed && renamed.length === 3 && renamed[1].Title === 'The Petrova Line'
            && renamed[0].Title === 'Chapter 1' && renamed[2].StartTicks === 20 * MIN && renamed.every(c => c.FileIndex === 0), JSON.stringify(renamed));
        const from = calls.filter(c => c.type === 'POST' && c.path === 'Audiobooks/Books/book1/Chapters').map(c => c.body.From)[0];
        check('chapter editor: it sends the list it was edited from too (another device may have changed it since)', !!from && from.map(c => c.Title + ' ' + c.StartTicks / MIN).join() === 'Chapter 1 0,Chapter 2 10,Chapter 3 20', from);
        check('chapter editor: the book is loaded again', calls.filter(c => c.type === 'GET' && c.path === 'Audiobooks/Books/book1').length >= 2);
        await menuOf(1);
        playTo(w, a, 13 * 60); // played on while the menu was open
        await wait(50);
        await pick(doc, 'move');
        const moved = saved()[1];
        check('chapter editor: move sends the position the menu was opened at as the start', moved && moved[1].StartTicks === 12 * MIN, JSON.stringify(moved && moved[1]));
        playTo(w, a, 12 * 60);
        await wait(1100);
        await menuOf(0);
        check('chapter editor: the first chapter\'s start can\'t move', !ids().includes('move') && ids().includes('delete'), ids().join(','));
        await pick(doc, 'delete');
        const firstText = doc.querySelector('.abp-confirm').textContent;
        doc.querySelector('.abp-confirm [data-id="cancel"]').click();
        await wait(150);
        check('chapter editor: deleting a file\'s first chapter: its time joins the one after', /joins the chapter after it/.test(firstText) && saved().length === 2, firstText);
        playTo(w, a, 5 * 60);
        await wait(1100);
        await menuOf(2);
        check('chapter editor: not to a place outside the chapters around it', !ids().includes('move'), ids().join(','));
        await pick(doc, 'delete');
        const lastText = doc.querySelector('.abp-confirm').textContent;
        doc.querySelector('.abp-confirm [data-id="ok"]').click();
        await wait(150);
        check('chapter editor: deleting a later chapter: its time joins the one before', /joins the chapter before it/.test(lastText), lastText);
        const deleted = saved()[2];
        check('chapter editor: delete sends the list without it', deleted && deleted.length === 2 && deleted.every(c => c.Title !== 'Chapter 3'), JSON.stringify(deleted));
        playTo(w, a, 25 * 60);
        await wait(1100);
        player.querySelector('[data-act="more"]').click();
        await wait(50);
        await pick(doc, 'chapter');
        check('chapter editor: add chapter here says where', /Starts at 25:00/.test(doc.querySelector('.abp-prompt').textContent), doc.querySelector('.abp-prompt').textContent);
        playTo(w, a, 26 * 60); // played on while the title was typed
        await submit('Epilogue');
        const added = saved()[3];
        check('chapter editor: added where it was asked for', added && added.length === 4 && added[3].StartTicks === 25 * MIN && added[3].Title === 'Epilogue', JSON.stringify(added && added[3]));
        playTo(w, a, 20 * 60); // where chapter 3 starts
        await wait(1100);
        player.querySelector('[data-act="more"]').click();
        await wait(50);
        await pick(doc, 'chapter');
        const toasts = (doc.querySelector('.abp-toasts') || {}).textContent || '';
        check('chapter editor: no second chapter where one starts', !doc.querySelector('.abp-prompt') && /A chapter already starts here/.test(toasts) && saved().length === 4, toasts);
        playTo(w, a, 20 * 60 + 1); // a second into chapter 3
        await wait(1100);
        player.querySelector('[data-act="more"]').click();
        await wait(50);
        await pick(doc, 'chapter');
        const nearToasts = (doc.querySelector('.abp-toasts') || {}).textContent || '';
        check('chapter editor: no chapter under 2 seconds long: says which one it is too close to', !doc.querySelector('.abp-prompt')
            && /Too close to "Chapter 3": a chapter is at least 2 seconds long/.test(nearToasts) && saved().length === 4, nearToasts);
        playTo(w, a, 19 * 60 + 59); // a second before chapter 3
        await wait(1100);
        await menuOf(1);
        await pick(doc, 'move');
        const moveToasts = (doc.querySelector('.abp-toasts') || {}).textContent || '';
        check('chapter editor: no moving a start to under 2 seconds from the next', (moveToasts.match(/Too close to "Chapter 3"/g) || []).length === 2 && saved().length === 4, moveToasts);
        w.close();
    }
    {
        // Jellyfin's Now Playing page (#/queue, where the player stands in) takes the space bar on the whole document for
        // play/pause unless a button has the focus (jellyfin-web's playback/queue controller, as below). A space pressed
        // in one of the plugin's fields there types; on the player itself, or its slider, it is still play/pause.
        const { w, doc } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        let taken = 0;
        doc.addEventListener('keydown', e => {
            if (e.keyCode === 32 && e.target.tagName !== 'BUTTON') {
                taken++;
                e.preventDefault();
                e.stopPropagation();
            }
        });
        const space = target => {
            const e = new w.KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
            Object.defineProperty(e, 'keyCode', { get: () => 32 });
            target.dispatchEvent(e);
            return e;
        };
        doc.querySelector('.abp-player [data-act="more"]').click();
        await wait(50);
        await pick(doc, 'chapter');
        const typed = space(doc.querySelector('.abp-prompt input'));
        check('Now Playing: a space in Add chapter here\'s title is typed, not taken for play/pause', taken === 0 && !typed.defaultPrevented,
            { taken, prevented: typed.defaultPrevented });
        doc.querySelector('.abp-prompt .btnCancel').click();
        await wait(150);
        space(doc.querySelector('.abp-player'));
        const slider = doc.querySelector('.abp-player input[type="range"]');
        space(slider);
        check('...on the player, and on its slider, the space bar is still play/pause', taken === 2, taken);
        w.close();
    }

    // ---------------- the chapter editor: a book whose chapters are its files can only rename them; not for others
    {
        const { w, doc } = await setup('#/home');
        doc.querySelector('.abp-shelf .abp-card[data-book="book2"] .cardText-first').click();
        await wait(150);
        doc.querySelector('.abp-book [data-chapter-menu="1"]').click();
        await wait(50);
        const ids = [...doc.querySelectorAll('.abp-menu [data-id]')].map(b => b.getAttribute('data-id'));
        check('chapter editor: files as chapters: rename only', ids.includes('rename') && !ids.includes('move') && !ids.includes('delete'), ids.join(','));
        w.close();
        const other = await setup('#/home', { __cfg: { IsAdmin: false } });
        other.doc.querySelector('.abp-shelf .abp-card .cardText-first').click();
        await wait(150);
        other.doc.querySelector('.abp-book [data-chapter-menu="1"]').click();
        await wait(50);
        const userIds = [...other.doc.querySelectorAll('.abp-menu [data-id]')].map(b => b.getAttribute('data-id'));
        check('chapter editor: not for users who aren\'t admins', !userIds.includes('rename') && userIds.includes('bookmark'), userIds.join(','));
        other.w.close();
    }

    // ---------------- events, not a 1 s tick: Jellyfin's own Stop ends the book at once; between two files it doesn't
    {
        const { w, doc, pm, pmOptions, media, hub } = await setup('#/home');
        const a = await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        const bar = () => doc.querySelector('.nowPlayingBarInfoContainer').title;
        check('events: the book plays', bar() === 'Open the audiobook player', bar());
        pmOptions.delay = 3000; // jellyfin-web takes its time over the next file (three round trips: 9 s)
        media.finish(a); // between two files: Jellyfin's stop names the next one
        await wait(5600);
        check('events: a stop that names a next item waits for it, past the 5 s gap', bar() === 'Open the audiobook player' && pm.stops.length === 1 && !!pm.stops[0].nextItem, bar());
        await wait(4000);
        check('events: the next file plays', hub.item() && hub.item().Id === multiFiles[1].ItemId, hub.item() && hub.item().Id);
        pmOptions.delay = 0;
        pm.stop(); // Jellyfin's Stop: nothing next
        await wait(300);
        check('events: a stop with nothing next is a stop at once', !bar(), bar());
        w.close();
    }

    // ---------------- the stop is decided in Jellyfin's stop itself: the book's end (its last file played to its end) is
    // handled there, with the player's word on that end, not at a later look; nothing is stopped twice
    {
        const { w, doc, calls, pm, media } = await setup('#/home');
        const a = await addAudio(w, multiFiles[2].ItemId, 60); // the book's last file (no next book in the series)
        await wait(1300);
        const bar = () => doc.querySelector('.nowPlayingBarInfoContainer').title;
        let seen = null;
        w.Events.on(pm, 'playbackstop', () => { seen = { bar: bar(), finished: posted(calls, 'Audiobooks/Books/book2/Finished').length }; });
        media.finish(a);
        check('stop decided in Jellyfin\'s stop: the book\'s end handled there (finished, no longer shown)', !!seen && !seen.bar && seen.finished === 1, seen);
        await wait(300);
        const toasts = (doc.querySelector('.abp-toasts') || {}).textContent || '';
        check('...and the player, already stopped, isn\'t told to stop again (no "Finished" stop)', pm.stopCalls === 0 && !/Finished:/.test(toasts)
            && posted(calls, 'Audiobooks/Books/book2/Finished').length === 1, pm.stopCalls + ' ' + toasts);
        w.close();
    }

    // ---------------- Jellyfin's queue goes on after a book to an item added by hand (Add to queue, Play next; DogEar's
    // own Play queues only the book's files): the book's end marks it finished, and that item plays, not the next book of
    // the series. The credits book (book5: book6 is next in its series, auto-play on) plays its last minute, credits played.
    // next: Jellyfin's item, or the id of one (a song unless it is a book's file).
    const SONG = 'ffff0000ffff0000ffff0000ffff0000';
    const queuedAfterBook = async (next, opts = {}) => {
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, { __cfg: Object.assign({}, CFG16, PLAY_CREDITS),
            __own: true, __before: opts.before, __pm: { nextEpisodeAutoPlay: !opts.noAutoPlay } }));
        t.next = typeof next === 'string' ? t.itemFor(next) : next;
        await t.pm.play({ items: [t.itemFor(CRED), t.next], startIndex: 0, startPositionTicks: 29 * MIN });
        await turns();
        t.a = t.hub.element();
        await wait(300);
        t.named = null; // what Jellyfin's stop at the end of the book named next
        t.w.Events.on(t.pm, 'playbackstop', (e, info) => { t.named = t.named || info.nextItem; });
        await playToEnd(t.w, t.a);
        return t;
    };
    const allFinished = calls => calls.filter(c => c.type === 'POST' && /\/Finished$/.test(c.path)).length;
    const finishedOnly = t => !!t.named && t.named.Id === t.next.Id && finished(t.calls) === 1 && allFinished(t.calls) === 1 && !nextStarted(t.calls)
        && !stopSent(t.calls, t.pm) && !upNextShown(t.doc);
    const outcome = t => ({ named: t.named && t.named.Id, finished: finished(t.calls), all: allFinished(t.calls), next: nextStarted(t.calls), stop: stopSent(t.calls, t.pm) });
    // jellyfin-web's second stop, as another player takes the next item: it names the queue's entry, not the item.
    const entryStops = t => t.pm.stops.filter(s => s.nextItem && s.nextItem.item).length;
    // Book 2's first file playing on DogEar's player, and DogEar following it (that book's details).
    const followsBook2 = t => !!t.hub.item() && t.hub.item().Id === multiFiles[0].ItemId && t.doc.querySelector('.nowPlayingBarInfoContainer').title === 'Open the audiobook player'
        && t.calls.some(c => c.type === 'GET' && c.path === 'Audiobooks/Books/book2');
    const FILM = { Id: 'eeee0000eeee0000eeee0000eeee0000', Name: 'A film', Type: 'Movie', MediaType: 'Video', ServerId: 'srv1', RunTimeTicks: 90 * MIN };
    {
        // A video: DogEar's player is done. In a browser Jellyfin's video player plays it.
        const t = await queuedAfterBook(FILM);
        await waitFor(() => t.own.plays.length > 0);
        check('a video queued after the book: its end marks it finished (once), the next book isn\'t started over the video', finishedOnly(t) && entryStops(t) === 1, outcome(t));
        check('...and the video plays, the book no longer shown as playing', t.own.plays.join() === t.next.Id && t.pm.getCurrentPlayer() === t.own.video
            && !t.doc.querySelector('.nowPlayingBarInfoContainer').title, t.own.plays);
        t.w.close();
    }
    {
        // In the Android app Jellyfin gives the video up (its own video player is given no items for one the queue goes on
        // to: `playbackmanager.js` 12.4 lines 2714 and 2493): the book is finished all the same, and nothing plays.
        const t = await queuedAfterBook(FILM, { before: d => { d.defaultView.NativeInterface = {}; } });
        await waitFor(() => t.pm.failedPlays.length > 0);
        await wait(500);
        check('a video queued after the book in the Android app, which Jellyfin gives up: the book finished (once), the next book not started', finishedOnly(t) && entryStops(t) === 1, outcome(t));
        check('...and nothing plays, the book no longer shown as playing', t.pm.failedPlays.map(f => f.itemId).join() === t.next.Id && !t.own.plays.length
            && !t.pm.getCurrentPlayer() && !t.hub.item() && !t.doc.querySelector('.nowPlayingBarInfoContainer').title,
        { failed: t.pm.failedPlays, plays: t.own.plays });
        t.w.close();
    }
    {
        // The same with Jellyfin's "Play next episode automatically" off: Jellyfin doesn't go on to the video, and DogEar
        // doesn't start the next book of the series either (what comes after the book was the listener's choice).
        const t = await queuedAfterBook(FILM, { noAutoPlay: true });
        await wait(500);
        check('a video queued after the book, Jellyfin\'s next episode auto-play off: the book finished (once), nothing started', finishedOnly(t) && !t.own.plays.length && !t.pm.failedPlays.length, outcome(t));
        t.w.close();
    }
    {
        // A song: Jellyfin's own audio player plays it (DogEar's plays only audiobook files).
        const t = await queuedAfterBook(SONG);
        check('a song queued after the book: its end marks it finished (once), the next book isn\'t started over it, whatever jellyfin-web\'s second stop says', finishedOnly(t) && t.next.Type === 'Audio' && entryStops(t) === 1, outcome(t));
        t.w.close();
    }
    {
        // Another book's file: DogEar's player plays it, and DogEar follows it (that book's details).
        const t = await queuedAfterBook(multiFiles[0].ItemId);
        const followed = () => followsBook2(t);
        await waitFor(followed);
        check('another book queued after the book: its end marks it finished (once), the next book of the series isn\'t started', finishedOnly(t), outcome(t));
        check('...and the queued book plays on DogEar\'s player, followed', followed(), t.hub.item() && t.hub.item().Id);
        t.w.close();
    }

    // ---------------- ... known before the book's end: with its end credits skipped (the default) the book ends where
    // they start, inside DogEar, before Jellyfin's queue goes on. An item queued after the book plays from there instead
    // of the next book of the series (the book marked finished, no Stop), on whichever player Jellyfin picks for it,
    // past the book's files still to come; and Up next doesn't count down to the next book while it is queued. The
    // credits book plays 20 s before its end credits (at), and an item is added to Jellyfin's queue as it plays (add:
    // ids, how: 'queue' for Add to queue or 'queueNext' for Play next; a song, by default, which Jellyfin's own player
    // plays).
    const queuedDuring = async (opts = {}) => {
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, opts.routes || {}, { __own: true },
            opts.cfg ? { __cfg: Object.assign({}, CFG16, opts.cfg) } : {}));
        t.a = await addAudio(t.w, opts.file || CRED, opts.at != null ? opts.at : 28 * 60 - 20);
        await wait(300);
        await t.pm[opts.how || 'queue']({ items: (opts.add || [SONG]).map(t.itemFor) });
        return t;
    };
    const songPlays = t => playsSong(t, SONG) && t.own.plays.join() === SONG; // and nothing else has
    const atEnd = t => Object.assign(outcome(t), { song: t.own && t.own.plays, item: t.hub.item() && t.hub.item().Id, at: stoppedAt(t.pm) / TICKS, upNext: !!upNextShown(t.doc) });
    {
        const t = await queuedDuring();
        await seekTo(t.w, t.a, 28 * 60 - 6); // Up next's window
        check('a song queued after the book (Add to queue), end credits skipped: Up next doesn\'t count down to the next book', !upNextShown(t.doc), atEnd(t));
        await seekTo(t.w, t.a, 28 * 60 - 0.3, () => songPlays(t)); // their start, the moment the player looks
        check('...at their start the book is finished (once), and Jellyfin\'s queue goes on to the song in Jellyfin\'s own player: no next book, no Stop',
            songPlays(t) && finished(t.calls) === 1 && !nextStarted(t.calls) && !stopSent(t.calls, t.pm), atEnd(t));
        check('...the credits not played, the book no longer shown as playing', !t.hub.item() && stoppedAt(t.pm) < 28 * MIN && !t.doc.querySelector('.nowPlayingBarInfoContainer').title, atEnd(t));
        t.w.close();
    }
    {
        // Another book's file (Play next): DogEar's player plays it, and DogEar follows it.
        const t = await queuedDuring({ add: [multiFiles[0].ItemId], how: 'queueNext' });
        const followed = () => followsBook2(t);
        await seekTo(t.w, t.a, 28 * 60 - 0.3, followed);
        await waitFor(followed);
        check('another book queued after the book (Play next), end credits skipped: at their start the book is finished (once), that book plays on DogEar\'s player, followed; no next book, no Stop',
            followed() && finished(t.calls) === 1 && allFinished(t.calls) === 1 && !nextStarted(t.calls) && !stopSent(t.calls, t.pm), atEnd(t));
        t.w.close();
    }
    {
        // End credits in a file of their own: the book ends in the file before it, where Jellyfin's queue has the
        // credits' file next. The queue goes on to the song after it, the credits' file not played.
        const ids = SPLIT_IDS, routes = SPLIT_ROUTES;
        const t = await queuedDuring({ routes, file: ids[1], at: 4 * 60 });
        const queued = t.pm.playlist.map(i => i.Id).join() === [...ids, SONG].join();
        await seekTo(t.w, t.a, 5 * 60 - 0.3, () => songPlays(t)); // Part 2's end, where the end credits start
        check('end credits in a file of their own, a song queued after the book: the book ends at Part 2\'s end (finished once, no next book, no Stop), and Jellyfin\'s queue goes on to the song',
            queued && songPlays(t) && finished(t.calls) === 1 && !nextStarted(t.calls) && !stopSent(t.calls, t.pm), Object.assign({ queued }, atEnd(t)));
        check('...past the credits\' file, which isn\'t played', !t.pm.streamInfos.some(si => si.item.Id === ids[2]), t.pm.streamInfos.map(si => si.item.Id));
        t.w.close();
    }
    {
        // The same with the song added by Play next, which puts it ahead of the credits' file: the credits' file leaves the
        // queue (it would play after the song), and the credits aren't heard while Jellyfin goes on to the song.
        const ids = SPLIT_IDS;
        const t = await queuedDuring({ routes: SPLIT_ROUTES, file: ids[1], at: 4 * 60, how: 'queueNext' });
        const before = t.pm.playlist.map(i => i.Id).join() === [ids[0], ids[1], SONG, ids[2]].join();
        let pausedAtSwitch = null;
        t.pm.setCurrentPlaylistItem = (set => function () {
            pausedAtSwitch = t.a.paused;
            return set.apply(this, arguments);
        })(t.pm.setCurrentPlaylistItem);
        await seekTo(t.w, t.a, 5 * 60 - 0.3, () => songPlays(t));
        const after = t.pm.playlist.map(i => i.Id);
        check('end credits in a file of their own, a song added by Play next (ahead of their file): the book ends at Part 2\'s end, the song plays, and the credits\' file leaves the queue',
            before && songPlays(t) && finished(t.calls) === 1 && !nextStarted(t.calls) && !stopSent(t.calls, t.pm) && after.join() === [ids[0], ids[1], SONG].join(),
            Object.assign({ before, after }, atEnd(t)));
        check('...the credits not heard meanwhile: the book\'s file paused before Jellyfin goes on to the song', pausedAtSwitch === true, pausedAtSwitch);
        t.w.close();
    }
    {
        // A play that replaces Jellyfin's queue tells the player nothing of the change: Up next reads the queue again at
        // the start (here the book played again from the same place, its file alone in the queue: the song is gone).
        const t = await queuedDuring();
        await seekTo(t.w, t.a, 28 * 60 - 8);
        const hidden = !upNextShown(t.doc);
        await t.pm.play({ items: [t.itemFor(CRED)], startPositionTicks: (28 * 60 - 8) * TICKS });
        await waitFor(() => !!upNextShown(t.doc), 2000);
        check('a song queued after the book, no Up next; the book played again from there, with nothing after it: Up next counts down', hidden
            && t.pm.playlist.length === 1 && !!upNextShown(t.doc), Object.assign({ hidden }, atEnd(t)));
        t.w.close();
    }

    // ---------------- ... kept through a start of DogEar's within the book (a chapter or a seek in another file, a
    // bookmark, start over, a resume): a new play of the book's files, which jellyfin-web makes its whole queue. What was
    // queued beside the book's files goes back where it was among them, in its order, so an item queued after the book
    // still follows it. The server's plan starts at the chapter asked for (atChapter).
    const atChapter = d => (plan, q) => (d.Chapters[q.chapterIndex]
        ? Object.assign(plan, { StartIndex: d.Chapters[q.chapterIndex].FileIndex, StartPositionTicks: d.Chapters[q.chapterIndex].StartTicks }) : plan);
    const queueIds = t => t.pm.playlist.map(i => i.Id).join();
    const queueNow = t => Object.assign({ queue: queueIds(t), index: t.pm.index }, atEnd(t));
    {
        // A song added by Add to queue, then Next into the book's next file (end credits in a file of their own, played).
        const ids = SPLIT_IDS;
        const t = await queuedDuring({ routes: Object.assign({ __play: atChapter(SPLIT) }, SPLIT_ROUTES), file: ids[0], at: 60, cfg: PLAY_CREDITS });
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await waitFor(() => playingItem(t) === ids[1] && t.pm.playlist.length === 4);
        check('a song queued after the book (Add to queue), then Next into the book\'s next file: it plays there, and the song is still queued after the book\'s files',
            playingItem(t) === ids[1] && queueIds(t) === [...ids, SONG].join() && t.pm.index === 1, queueNow(t));
        await playToEnd(t.w, t.hub.element());
        await waitFor(() => playingItem(t) === ids[2]);
        await playToEnd(t.w, t.hub.element());
        await waitFor(() => songPlays(t));
        check('...and at the book\'s end Jellyfin\'s queue goes on to the song: the book finished (once), no next book, no Stop',
            songPlays(t) && finished(t.calls) === 1 && !nextStarted(t.calls) && !stopSent(t.calls, t.pm), queueNow(t));
        t.w.close();
    }
    {
        // A song added by Play next (after Part 1), two more by Add to queue (after the book), then a chapter picked in
        // Part 3 and one in Part 1: each start puts them back (the same entries), the first between Part 1 and Part 2,
        // the others after the book in their order. From Part 1 the song plays next, as Jellyfin's queue had it.
        const SONG2 = 'ffff0000ffff0000ffff0000ffff0002', SONG3 = 'ffff0000ffff0000ffff0000ffff0003';
        const ids = MULTI_IDS;
        const t = await setup('#/home', { __own: true, __play: atChapter(multi) });
        await addAudio(t.w, ids[0], 60);
        await wait(300);
        await t.pm.queueNext({ items: [t.itemFor(SONG)] });
        await t.pm.queue({ items: [SONG2, SONG3].map(t.itemFor) });
        const wanted = [ids[0], SONG, ids[1], ids[2], SONG2, SONG3].join();
        const entries = () => t.pm.playlist.filter(i => !ids.includes(i.Id)).map(i => i.PlaylistItemId).join();
        const before = queueIds(t) === wanted, added = entries();
        await openQueue(t.w);
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="2"]').click();
        await waitFor(() => playingItem(t) === ids[2] && t.pm.playlist.length === 6);
        check('a song added by Play next and two by Add to queue, then a chapter picked in the book\'s last file: it plays there, the first song still after Part 1, the others still after the book, in their order',
            before && playingItem(t) === ids[2] && queueIds(t) === wanted && t.pm.index === 3 && entries() === added, Object.assign({ before }, queueNow(t)));
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="0"]').click();
        await waitFor(() => playingItem(t) === ids[0] && t.pm.playlist.length === 6);
        check('...then a chapter picked in Part 1: the same queue, Part 1 playing', playingItem(t) === ids[0] && queueIds(t) === wanted && t.pm.index === 0
            && entries() === added, queueNow(t));
        await playToEnd(t.w, t.hub.element());
        await waitFor(() => t.own.plays.length > 0);
        check('...where the song plays next, after Part 1, as Jellyfin\'s queue had it', songPlays(t), t.own.plays);
        t.w.close();
    }
    {
        // The book's first file played on its own in Jellyfin (its queue holds none of the others), a song queued after
        // it, then Next into Part 2: the queue now holds the whole book, and the song comes after it, not after Part 1.
        const ids = MULTI_IDS;
        const t = await setup('#/home', { __own: true, __play: atChapter(multi) });
        await t.pm.play({ items: [t.itemFor(ids[0])], startPositionTicks: 60 * TICKS });
        await turns();
        await wait(300);
        await t.pm.queue({ items: [t.itemFor(SONG)] });
        const before = queueIds(t) === [ids[0], SONG].join();
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await waitFor(() => playingItem(t) === ids[1] && t.pm.playlist.length === 4);
        check('a book\'s file played on its own, a song queued after it, then Next into the book\'s next file: the song after the book\'s files, not after the first',
            before && playingItem(t) === ids[1] && queueIds(t) === [...ids, SONG].join() && t.pm.index === 1, Object.assign({ before }, queueNow(t)));
        t.w.close();
    }
    {
        // A photo added by Play next (jellyfin-web queues its folder's: it and another), the other taken out by hand, a
        // song added by Add to queue, then a chapter picked in Part 3: the song is queued first (a photo first would
        // bring its folder in place of both), and each goes back where it was.
        const PH1 = 'dddd0000dddd0000dddd0000dddd0001', PH2 = 'dddd0000dddd0000dddd0000dddd0002';
        const ids = MULTI_IDS, photo = { Name: 'A photo', Type: 'Photo', MediaType: 'Photo', ParentId: 'album1' };
        const t = await setup('#/home', { __own: true, __pm: { folders: { album1: [PH1, PH2] } }, __items: { [PH1]: photo, [PH2]: photo },
            __play: atChapter(multi) });
        await addAudio(t.w, ids[0], 60);
        await wait(300);
        await t.pm.queueNext({ items: [t.itemFor(PH1)] });
        const folder = queueIds(t) === [ids[0], PH1, PH2, ids[1], ids[2]].join();
        await t.pm.removeFromPlaylist([t.pm.playlist[2].PlaylistItemId]);
        await t.pm.queue({ items: [t.itemFor(SONG)] });
        const wanted = [ids[0], PH1, ids[1], ids[2], SONG].join();
        const entries = () => t.pm.playlist.filter(i => !ids.includes(i.Id)).map(i => i.PlaylistItemId).join();
        const before = queueIds(t) === wanted, added = entries();
        await openQueue(t.w);
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="2"]').click();
        await waitFor(() => playingItem(t) === ids[2] && t.pm.playlist.length === 5);
        await wait(100);
        check('a photo added by Play next and a song by Add to queue, then a chapter picked in the book\'s last file: neither lost, the photo\'s folder not queued, each back where it was',
            folder && before && playingItem(t) === ids[2] && queueIds(t) === wanted && entries() === added, Object.assign({ folder, before }, queueNow(t)));
        t.w.close();
    }
    {
        // An episode added by Play next (jellyfin-web queues the series' episodes from it on: it and the next), the next
        // taken out by hand, then a chapter picked in Part 3: queued again, the lone episode would bring the series'
        // episodes back, so it isn't put back.
        const EP1 = 'eeee0000eeee0000eeee0000eeee0001', EP2 = 'eeee0000eeee0000eeee0000eeee0002';
        const ids = MULTI_IDS, ep = { Name: 'An episode', Type: 'Episode', MediaType: 'Video', SeriesId: 'series1' };
        const t = await setup('#/home', { __pm: { episodes: { series1: [EP1, EP2] } }, __items: { [EP1]: ep, [EP2]: ep },
            __play: atChapter(multi) });
        await addAudio(t.w, ids[0], 60);
        await wait(300);
        await t.pm.queueNext({ items: [t.itemFor(EP1)] });
        const series = queueIds(t) === [ids[0], EP1, EP2, ids[1], ids[2]].join();
        await t.pm.removeFromPlaylist([t.pm.playlist[2].PlaylistItemId]);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="2"]').click();
        await waitFor(() => playingItem(t) === ids[2]);
        await wait(300);
        check('a lone episode left queued after Part 1, then a chapter picked in the book\'s last file: the series\' episodes not queued, the book\'s files alone in the queue',
            series && playingItem(t) === ids[2] && queueIds(t) === ids.join(), Object.assign({ series }, queueNow(t)));
        t.w.close();
    }
    {
        // A song added by Add to queue, a chapter picked in Part 2, then Next into the skipped end credits while that
        // start is still on its way (Part 2's stream held): the book ends once the start has put the song back, and
        // Jellyfin's queue goes on to it.
        const ids = SPLIT_IDS;
        const t = await queuedDuring({ routes: Object.assign({ __play: atChapter(SPLIT) }, SPLIT_ROUTES), file: ids[0], at: 60 });
        const release = gateNext(t.deps, ids[1]);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="1"]').click();
        await wait(300);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(300);
        release();
        await waitFor(() => songPlays(t) || nextStarted(t.calls) > 0);
        await wait(300);
        check('a song queued after the book, a chapter picked in another file, then Next into the skipped end credits while that start is on its way: Jellyfin\'s queue goes on to the song, the book finished (once), no next book, no Stop',
            songPlays(t) && finished(t.calls) === 1 && !nextStarted(t.calls) && !stopSent(t.calls, t.pm), queueNow(t));
        t.w.close();
    }
    {
        // ...the book's details answered after that start's plan (they are loaded afresh with it), during the wait: it is
        // the same book, so it still ends once the start has put the song back, and Jellyfin's queue goes on to it.
        const ids = SPLIT_IDS;
        const t = await queuedDuring({ routes: Object.assign({ __play: atChapter(SPLIT) }, SPLIT_ROUTES), file: ids[0], at: 60 });
        const release = gateNext(t.deps, ids[1]);
        let held = null, detailHeld;
        const getJSON = t.w.ApiClient.getJSON;
        t.w.ApiClient.getJSON = function (url) {
            const r = getJSON.apply(this, arguments);
            return held && /Audiobooks\/Books\/book5(\?|$)/.test(url) ? held.then(() => r) : r;
        };
        await openQueue(t.w);
        held = new Promise(r => { detailHeld = r; });
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="1"]').click();
        await wait(300);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(300);
        held = null;
        detailHeld();
        await wait(300);
        release();
        await waitFor(() => songPlays(t) || nextStarted(t.calls) > 0);
        await wait(300);
        check('...then the book\'s details answered after that start\'s plan, during the wait: Jellyfin\'s queue goes on to the song, the book finished (once), no next book',
            songPlays(t) && finished(t.calls) === 1 && !nextStarted(t.calls), queueNow(t));
        t.w.close();
    }
    for (const back of [0, 3600000]) {
        // ...a Stop before that start lands (the play it overtook is never answered): the wait is over at once (not after
        // 8 s, when another start meanwhile would leave the book unfinished), the book is finished, as Next into its end
        // credits asked, and nothing else starts.
        const ids = SPLIT_IDS;
        const t = await queuedDuring({ routes: Object.assign({ __play: atChapter(SPLIT) }, SPLIT_ROUTES), file: ids[0], at: 60 });
        const release = gateNext(t.deps, ids[1]);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="1"]').click();
        await wait(300);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(300);
        setClockBack(t.w, back);
        t.pm.stop();
        await wait(100);
        release();
        await waitFor(() => finished(t.calls) !== 0 || nextStarted(t.calls) > 0, 2000);
        await wait(300);
        check('...then a Stop before that start lands' + (back ? ', the clock set back an hour meanwhile' : '') + ': the book finished (once) at once, no next book, no song, nothing playing',
            finished(t.calls) === 1 && !nextStarted(t.calls) && !t.own.plays.length && !t.hub.item(), queueNow(t));
        t.w.close();
    }
    for (const back of [0, 3600000]) {
        // ...that start held past the wait (8 s), with no Stop: the book ends only then, with nothing put back: it is
        // finished, and the next book of the series starts. The same with the device's clock set back an hour meanwhile.
        const ids = SPLIT_IDS;
        const t = await queuedDuring({ routes: Object.assign({ __play: atChapter(SPLIT) }, SPLIT_ROUTES), file: ids[0], at: 60 });
        const release = gateNext(t.deps, ids[1]);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="1"]').click();
        await wait(300);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(4000);
        setClockBack(t.w, back);
        const early = finished(t.calls) === 0 && !nextStarted(t.calls);
        await waitFor(() => finished(t.calls) !== 0 || nextStarted(t.calls) > 0, 6000);
        await wait(300);
        check('...then that start held past the wait (8 s), no Stop' + (back ? ', the clock set back an hour meanwhile' : '') + ': only then the book finished (once), and the next book of the series starts',
            early && finished(t.calls) === 1 && nextStarted(t.calls) === 1 && !t.own.plays.length, Object.assign({ early }, queueNow(t)));
        release();
        await wait(300);
        t.w.close();
    }
    {
        // ...another chapter picked (in Part 1) while the server hasn't yet answered for it, and the first start lands
        // meanwhile: the newer start goes on, the book doesn't end, and the song doesn't take over.
        const ids = SPLIT_IDS;
        let held = null, answerHeld; // the server's answer to the start of chapter 0, held until answerHeld()
        const answer = atChapter(SPLIT);
        const t = await queuedDuring({ routes: Object.assign({ __play: (plan, q) => (q.chapterIndex === '0' && held ? held.then(() => answer(plan, q)) : answer(plan, q)) }, SPLIT_ROUTES), file: ids[0], at: 60 });
        const release = gateNext(t.deps, ids[1]);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="1"]').click();
        await wait(300);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(300);
        held = new Promise(r => { answerHeld = r; });
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="0"]').click();
        await wait(300);
        release();
        await waitFor(() => finished(t.calls) !== 0 || songPlays(t), 3000);
        answerHeld();
        await waitFor(() => playingItem(t) === ids[0] || finished(t.calls) !== 0 || songPlays(t));
        await wait(300);
        check('...then another chapter picked before that start lands: chapter 0 plays, the book not finished, no song, no next book, the song still queued after the book',
            playingItem(t) === ids[0] && finished(t.calls) === 0 && !t.own.plays.length && !nextStarted(t.calls) && queueIds(t) === [...ids, SONG].join(), queueNow(t));
        t.w.close();
    }
    {
        // Kept: with nothing queued beside the book, a start within it plays as before: its files alone in the queue,
        // nothing queued or moved.
        const ids = MULTI_IDS;
        const t = await setup('#/home', { __play: atChapter(multi) });
        await addAudio(t.w, ids[0], 60);
        await wait(300);
        let changes = 0;
        ['queue', 'queueNext', 'movePlaylistItem'].forEach(name => {
            const fn = t.pm[name];
            t.pm[name] = function () { changes++; return fn.apply(this, arguments); };
        });
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await waitFor(() => playingItem(t) === ids[1]);
        await wait(100);
        check('nothing queued beside the book, Next into its next file: the book\'s files alone in the queue as before, nothing queued or moved',
            playingItem(t) === ids[1] && queueIds(t) === ids.join() && t.pm.index === 1 && changes === 0, Object.assign({ changes }, queueNow(t)));
        t.w.close();
    }
    {
        // A queue this page can't read (its getPlaylist throws, as another plugin's wrapper might): a start within the book
        // plays all the same.
        const ids = MULTI_IDS;
        const t = await setup('#/home', { __play: atChapter(multi) });
        await addAudio(t.w, ids[0], 60);
        await wait(300);
        t.pm.getPlaylist = () => { throw new Error('no queue here'); };
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await waitFor(() => playingItem(t) === ids[1]);
        check('a queue whose getPlaylist throws, then Next into the book\'s next file: it plays there', playingItem(t) === ids[1], queueNow(t));
        t.w.close();
    }
    {
        // Kept: a start of another book replaces the queue as before, an item queued after the book playing included.
        const t = await setup('#/home', { __own: true });
        await addAudio(t.w, multiFiles[0].ItemId, 60);
        await wait(300);
        await t.pm.queue({ items: [t.itemFor(SONG)] });
        t.doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        t.doc.querySelector('.abp-browser [data-book="book1"] [data-card-act="play"]').click();
        await waitFor(() => playingItem(t) === single.Files[0].ItemId);
        await wait(100);
        check('a song queued after a book, another book started: that book\'s file alone in the queue, as before',
            playingItem(t) === single.Files[0].ItemId && queueIds(t) === single.Files[0].ItemId && t.pm.index === 0, queueNow(t));
        t.w.close();
    }
    {
        // DogEar's own start of a book, its file still loading with no player current, and a song picked: the song
        // alone plays (player.js ends the file's load as the song starts, "a start elsewhere as a file loads"), DogEar
        // shows no book and sends nothing for it, and the book started again from its card plays
        // (dogear-loading-book-plays-with-song: the two played together).
        const F = single.Files[0].ItemId;
        let hold = true;
        const t = await setup('#/home', { __own: true, __durations: (url, id) => (hold && id === F ? null : undefined) });
        await t.pm.play({ items: [t.itemFor(multiFiles[0].ItemId)] }); // playbackManager is watched from the first play
        await wait(300);
        await t.pm.stop();
        await wait(300);
        t.doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        const card = () => t.doc.querySelector('.abp-browser [data-book="book1"] [data-card-act="play"]');
        card().click();
        await waitFor(() => playingItem(t) === F);
        const loading = t.hub.element().readyState === 0 && !t.pm.getCurrentPlayer(), calls = t.calls.length;
        await t.pm.play({ items: [t.itemFor(SONG)] });
        await wait(20000);
        const jf = t.own.audio, a = t.hub.element();
        const alone = { item: playingItem(t), player: !!t.doc.querySelector('.abp-player'), elPaused: a.paused, changing: !!t.hub.changing(),
            song: t.pm.getCurrentPlayer() === jf && !jf.paused(), sent: t.calls.slice(calls).filter(c => /Audiobooks\/(Progress|Stop|Finish)/i.test(c.path)).length };
        hold = false;
        card().click();
        await waitFor(() => playingItem(t) === F && !a.paused);
        await wait(300);
        check('DogEar\'s start of a book, its file loading with no player current, and a song picked: the song alone plays, and the book started again plays',
            loading && alone.item === null && !alone.player && alone.elPaused && !alone.changing && alone.song && alone.sent === 0
            && t.pm.getCurrentPlayer() === t.player && !t.pm.currentItem(jf), Object.assign({ loading, cur: t.pm.getCurrentPlayer() && t.pm.getCurrentPlayer().id }, alone));
        t.w.close();
    }
    {
        // The same with the song started before the book's play() arrives (a song picked as DogEar's start goes to
        // jellyfin-web): the play() isn't played, DogEar is told its start was interrupted, and it doesn't send the
        // start again when its watch runs out (review round 2: untold, it played the book again 8 s later, which
        // stopped the song).
        const F = single.Files[0].ItemId;
        const t = await setup('#/home', { __own: true });
        await t.pm.play({ items: [t.itemFor(multiFiles[0].ItemId)] });
        await wait(300);
        await t.pm.stop();
        await wait(300);
        t.doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        const play = t.pm.play, plays = [];
        t.pm.play = function (o) {
            const r = play.apply(this, arguments);
            plays.push(o);
            if (plays.length === 1) {
                play.call(t.pm, { items: [t.itemFor(SONG)] }); // the song, picked at once
            }
            return r;
        };
        const release = gateNext(t.deps, F); // the book's device profile, held until the song has started
        t.doc.querySelector('.abp-browser [data-book="book1"] [data-card-act="play"]').click();
        await waitFor(() => plays.length === 1);
        await waitFor(() => t.pm.getCurrentPlayer() === t.own.audio);
        release();
        await wait(20000);
        const jf = t.own.audio;
        check('DogEar\'s start of a book and a song picked at once, the song starting first: the song alone plays, and the start isn\'t sent again',
            plays.length === 1 && playingItem(t) === null && t.pm.getCurrentPlayer() === jf && !jf.paused() && !!t.pm.currentItem(jf) && !t.hub.changing()
            && t.pm.reports.filter(r => r.kind === 'start' && r.ItemId === F).length === 0,
            { plays: plays.length, item: playingItem(t), cur: t.pm.getCurrentPlayer() && t.pm.getCurrentPlayer().id, changing: !!t.hub.changing() });
        t.w.close();
    }
    {
        // A start within the book whose play never replaces the queue (jellyfin-web gave up on it): nothing is queued
        // again, the song once in the queue.
        const ids = MULTI_IDS;
        const t = await setup('#/home', { __own: true, __play: atChapter(multi) });
        await addAudio(t.w, ids[0], 60);
        await wait(300);
        await t.pm.queue({ items: [t.itemFor(SONG)] });
        const plays = recordPlays(t.pm, true);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await waitFor(() => plays.length > 0);
        await wait(300);
        check('a song queued after the book, a start within it whose play goes nowhere: the queue as it was, the song in it once',
            plays.length === 1 && queueIds(t) === [...ids, SONG].join() && t.pm.index === 0, Object.assign({ plays: plays.length }, queueNow(t)));
        t.w.close();
    }
    {
        // Kept: end credits that play (credits skipping off) play with an item queued; the book's end is Jellyfin's stop
        // at the end of its last file, which goes on to the song itself. Up next shows nothing in the book's last seconds.
        const t = await queuedDuring({ cfg: PLAY_CREDITS });
        await seekTo(t.w, t.a, 28 * 60 + 1);
        check('a song queued after the book, end credits played: they play (not finished, no Stop, no song yet)', t.a.currentTime === 28 * 60 + 1 && !finished(t.calls)
            && !stopSent(t.calls, t.pm) && !t.own.plays.length, atEnd(t));
        await seekTo(t.w, t.a, 30 * 60 - 6);
        check('...Up next doesn\'t count down to the next book in the book\'s last seconds', !upNextShown(t.doc), atEnd(t));
        await playToEnd(t.w, t.a);
        await waitFor(() => songPlays(t));
        check('...and at the book\'s end Jellyfin\'s queue goes on to the song: the book finished (once), no next book, no Stop', songPlays(t) && finished(t.calls) === 1
            && !nextStarted(t.calls) && !stopSent(t.calls, t.pm), atEnd(t));
        t.w.close();
    }
    // ---------------- the release review before 0.10.0.0 (round 1, audiobooks.js playback part)
    {
        // 1: the book's end at its skipped end credits starts the series' next book once its Finished is answered: not
        // after a Stop meanwhile (Jellyfin's bar), which the next book's start would undo.
        const t = await credBook(20 * 60);
        let release;
        const held = new Promise(r => { release = r; });
        const ajax = t.w.ApiClient.ajax;
        t.w.ApiClient.ajax = function (req) {
            const r = ajax.apply(this, arguments);
            return /\/Finished(\?|$)/.test(req.url) ? held.then(() => r) : r;
        };
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await waitFor(() => finished(t.calls) === 1, 2000);
        await wait(200);
        t.pm.stop();
        await wait(300);
        release();
        await wait(1500);
        check('review 0.10 (1): Next into skipped end credits, then a Stop while the book\'s Finished is on its way: finished (once), the next book doesn\'t start after the Stop',
            finished(t.calls) === 1 && !nextStarted(t.calls) && !t.hub.item(), { finished: finished(t.calls), next: nextStarted(t.calls), item: t.hub.item() && t.hub.item().Id });
        t.w.close();
    }
    {
        // 2: a start within the book whose play never comes (its items held for good), then the book's end,
        // where Jellyfin's queue goes on to the song queued after it: the start the end dropped isn't sent again over
        // the song once the wait for it is over (startTimedOut's retry).
        const ids = SPLIT_IDS;
        const t = await queuedDuring({ routes: Object.assign({ __play: atChapter(SPLIT) }, SPLIT_ROUTES), file: ids[2], at: 5 * 60 - 3, cfg: PLAY_CREDITS });
        t.pm.hold('items'); // the start's play (pm.play's items): held for good, nothing stops meanwhile
        await openQueue(t.w);
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="0"]').click();
        await waitFor(() => t.pm.held('items') === 1, 2000);
        t.pm.unhold('items'); // a later play goes on
        await playToEnd(t.w, t.a);
        await waitFor(() => songPlays(t), 3000);
        const song = songPlays(t), stops = t.pm.stopCalls, plays = recordPlays(t.pm);
        await wait(26000);
        check('review 0.10 (2): a start within the book that never comes, then the book\'s end goes on to the song queued after it: the start isn\'t sent again over the song (no play, no Stop)',
            song && songPlays(t) && finished(t.calls) === 1 && !plays.length && t.pm.stopCalls === stops, Object.assign({ song, plays: plays.length, stops: t.pm.stopCalls - stops }, queueNow(t)));
        t.w.close();
    }
    {
        // 3: the end credits picked on the player as the book's details fail to load (asked for alongside the start): the
        // start went, so the pick of the credits counts (they play, not skipped to the book's end).
        const ids = SPLIT_IDS;
        const t = await setup('#/home', Object.assign({ __play: atChapter(SPLIT) }, SPLIT_ROUTES));
        t.a = await addAudio(t.w, ids[0], 60);
        await wait(300);
        await openQueue(t.w);
        const real = t.w.ApiClient.getJSON, asked = Date.now();
        t.w.ApiClient.getJSON = function (url) {
            return /Audiobooks\/Books\/book5(\?|$)/.test(url) && Date.now() - asked < 3000 ? Promise.reject(new Error('offline')) : real.apply(this, arguments);
        };
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="2"]').click();
        await waitFor(() => playingItem(t) === ids[2], 4000);
        await wait(2000);
        check('review 0.10 (3): the end credits picked as the book\'s details fail to load: they play, the book not finished',
            playingItem(t) === ids[2] && !!t.hub.element() && !t.hub.element().paused && !finished(t.calls), queueNow(t));
        t.w.close();
    }
    {
        // Jellyfin's queue on repeat all goes round after the book's last file, to a song before the book.
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, { __own: true }));
        await t.pm.play({ items: [t.itemFor(SONG), t.itemFor(CRED)], startIndex: 1, startPositionTicks: (28 * 60 - 20) * TICKS });
        await turns();
        t.a = t.hub.element();
        await wait(300);
        t.pm.setRepeatMode('RepeatAll');
        await seekTo(t.w, t.a, 28 * 60 - 0.3, () => songPlays(t));
        check('repeat all, a song before the book in Jellyfin\'s queue: at the skipped end credits the queue goes round to it (finished once, no next book, no Stop)', songPlays(t)
            && finished(t.calls) === 1 && !nextStarted(t.calls) && !stopSent(t.calls, t.pm), atEnd(t));
        t.w.close();
    }
    {
        // The queue changes while Up next counts down: jellyfin-web tells DogEar's player, and Up next reads the queue
        // again at once. A song added takes the banner away, and removed again brings it back.
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, { __own: true }));
        t.a = await addAudio(t.w, CRED, 28 * 60 - 20);
        await wait(300);
        await seekTo(t.w, t.a, 28 * 60 - 8, () => !!upNextShown(t.doc));
        const counted = !!upNextShown(t.doc);
        await t.pm.queue({ items: [t.itemFor(SONG)] });
        await waitFor(() => !upNextShown(t.doc), 1000);
        check('Up next counting down, a song added to Jellyfin\'s queue after the book: the banner goes at once', counted && !upNextShown(t.doc),
            Object.assign({ counted }, atEnd(t)));
        const entry = t.pm.playlist.find(item => item.Id === SONG);
        await t.pm.removeFromPlaylist([entry.PlaylistItemId]);
        await waitFor(() => !!upNextShown(t.doc), 1000);
        check('...and it comes back once the song is removed from the queue', !!upNextShown(t.doc), atEnd(t));
        t.w.close();
    }
    {
        // A song queued after the book, so no Up next; then Jellyfin's queue is set to repeat one (the book's file plays
        // again, not the song): as with nothing queued after the book, Up next counts down at once, and the next book of
        // the series starts.
        const t = await queuedDuring();
        await seekTo(t.w, t.a, 28 * 60 - 8);
        const hidden = !upNextShown(t.doc);
        t.pm.setRepeatMode('RepeatOne');
        await waitFor(() => !!upNextShown(t.doc), 1000);
        check('a song queued after the book, no Up next; the queue set to repeat one: Up next counts down at once', hidden && !!upNextShown(t.doc),
            Object.assign({ hidden }, atEnd(t)));
        await seekTo(t.w, t.a, 28 * 60 - 0.3, () => nextStarted(t.calls) === 1);
        check('...and at the skipped end credits the next book starts (finished once, no song)', finished(t.calls) === 1 && nextStarted(t.calls) === 1
            && !t.own.plays.length, atEnd(t));
        t.w.close();
    }
    {
        // Kept: Next into skipped end credits while a start of another book is on its way (its play replaces Jellyfin's
        // queue with that book's files): as with nothing queued, finished with no Stop, and that book plays, not the song.
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, { __own: true, __cfg: Object.assign({}, CFG16, { AutoPlayNextInSeries: false }),
            __play: plan => new Promise(resolve => setTimeout(() => resolve(plan), 600)) }));
        await addAudio(t.w, CRED, 20 * 60);
        await wait(300);
        await t.pm.queue({ items: [t.itemFor(SONG)] });
        t.doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        t.doc.querySelector('.abp-browser [data-book="book2"] [data-card-act="play"]').click(); // the server answers in 0.6 s
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(1500);
        const item = t.hub.item() && t.hub.item().Id;
        check('next chapter into skipped end credits while another book\'s start is on its way, a song queued after the book: finished, no Stop, that book plays, not the song',
            finished(t.calls) === 1 && !stopSent(t.calls, t.pm) && multiFiles.some(f => f.ItemId === item) && !t.own.plays.length, atEnd(t));
        t.w.close();
    }
    {
        // Kept: on a device that controls another, Jellyfin's queue is that device's (its remote player hands it over):
        // Next into the skipped end credits ends the book there as before, and this device doesn't move the queue.
        const { A, B, close } = await castPair(20 * 60, { AutoPlayNextInSeries: false });
        A.pm.playlist = [A.itemFor(CRED), A.itemFor(SONG)].map((item, i) => Object.assign(item, { PlaylistItemId: 'there' + i }));
        A.pm.index = 0;
        let moved = 0;
        const move = A.pm.setCurrentPlaylistItem;
        A.pm.setCurrentPlaylistItem = function () { moved++; return move.apply(this, arguments); };
        A.q('[data-act="next"]').click();
        await waitFor(() => finished(B.calls) !== 0 && stopSent(B.calls, B.pm), 3000);
        check('a device that controls another, a song after the book in the queue it sees: Next into skipped end credits ends the book there as before (finished, stopped), the queue not moved',
            finished(B.calls) === 1 && stopSent(B.calls, B.pm) && moved === 0, { finished: finished(B.calls), stop: stopSent(B.calls, B.pm), moved });
        close();
    }

    // ---------------- a book of several files with chapters inside them (two parts, two chapters each): between its files
    // Jellyfin's queue goes on to the next file (its own nextTrack, onPlaybackStopped), which DogEar follows at the book's
    // speed, without starting the book again. Next pressed while DogEar's own start of another file is on its way (the
    // player holds nothing until it plays) is still a chapter's, not Jellyfin's next file.
    {
        const parts = ['dddd0001', 'dddd0002'].map((p, i) => ({ Index: i, ItemId: p + '000000000000000000000000', Name: 'Part ' + (i + 1), RuntimeTicks: 10 * MIN, BookStartTicks: i * 10 * MIN }));
        const chapters = [0, 1, 2, 3].map(i => ({ Index: i, Title: 'Chapter ' + (i + 1), FileIndex: i >> 1, ItemId: parts[i >> 1].ItemId, StartTicks: (i % 2) * 5 * MIN, BookStartTicks: i * 5 * MIN, DurationTicks: 5 * MIN }));
        const book = {
            Book: { Id: 'book7', Title: 'Two Parts', Author: 'A. Writer', DurationTicks: 20 * MIN, FileCount: 2, Progress: { IsStarted: false } },
            Overview: null, Genres: [], People: [], Files: parts, Chapters: chapters, Bookmarks: [], HasEmbeddedChapters: true, ProviderIds: {}, Settings: { Speed: 1.5 }
        };
        // The server's plan for a chapter: its file, from its place.
        const routes = { 'Audiobooks/Books/book7': book, __play: atChapter(book) };
        parts.forEach(f => { routes['Audiobooks/Resolve/' + f.ItemId] = book.Book; });
        const t = await setup('#/home', routes);
        const plays = () => posted(t.calls, 'Audiobooks/Books/book7/Play');
        const label = () => t.doc.querySelector('.abp-player .abp-chapter-name').textContent;
        const a = await addAudio(t.w, parts[0].ItemId, 10 * 60 - 5);
        await wait(1300);
        await openQueue(t.w);
        await playToEnd(t.w, a);
        await waitFor(() => t.hub.item() && t.hub.item().Id === parts[1].ItemId && label().includes('Chapter 3'));
        check('chapters in several files: between them Jellyfin plays the next file, DogEar doesn\'t start the book again', plays().length === 0 && t.pm.index === 1, plays().length + ' ' + t.pm.index);
        check('...followed, at the book\'s speed', label().includes('Chapter 3') && t.hub.element().playbackRate === 1.5, label() + ' ' + t.hub.element().playbackRate);
        t.pm.nextTrack();
        check('...where Next is still a chapter\'s', t.hub.element().currentTime === 5 * 60 && plays().length === 0, t.hub.element().currentTime);
        // A chapter in the other file: DogEar starts the book there. Its server round trips made slow, Next while the
        // player holds nothing goes a chapter further.
        t.pmOptions.delay = 400;
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="0"]').click();
        await waitFor(() => plays().length === 1 && !t.hub.item());
        t.pm.nextTrack();
        await waitFor(() => plays().length === 2);
        check('...and Next during DogEar\'s own start of the other file: the next chapter, from the one on its way', plays().map(c => c.query.chapterIndex).join() === '0,1', plays().map(c => c.query));
        await waitFor(() => t.hub.item() && t.hub.item().Id === parts[0].ItemId && t.hub.element().currentTime === 5 * 60 && label().includes('Chapter 2'), 6000);
        check('...which plays', label().includes('Chapter 2') && t.hub.element().currentTime === 5 * 60, label() + ' ' + t.hub.element().currentTime);
        t.w.close();
    }

    // ---------------- a switch that fails is a stop as soon as Jellyfin gives up (playbackcancelled), not 20 s later
    {
        const { w, doc, pm, pmOptions, media } = await setup('#/home');
        const a = await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        const bar = () => doc.querySelector('.nowPlayingBarInfoContainer').title;
        let cancelled = 0;
        w.Events.on(pm, 'playbackcancelled', () => { cancelled++; });
        pmOptions.answer = item => { if (item.Id === multiFiles[1].ItemId) { throw new Error('PlaybackInfo failed'); } };
        media.finish(a); // Jellyfin goes on to the next file, whose stream it can't get
        await wait(300);
        check('a failed switch to the next file: a stop at once', cancelled === 1 && !bar(), cancelled + ' ' + bar());
        w.close();
    }
    {
        // DogEar's own switch: Play on another book while one plays, the new book's stream can't be had.
        const { w, doc, pm, pmOptions } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        const bar = () => doc.querySelector('.nowPlayingBarInfoContainer').title;
        let cancelled = 0;
        w.Events.on(pm, 'playbackcancelled', () => { cancelled++; });
        pmOptions.answer = item => { if (multiFiles.some(f => f.ItemId === item.Id)) { throw new Error('PlaybackInfo failed'); } };
        await playFromLibrary(doc, 'book2');
        await waitFor(() => cancelled > 0);
        await wait(300);
        check('a failed switch to another book: a stop at once', cancelled === 1 && !bar() && pm.stops.length === 1 && !!pm.stops[0].nextItem, cancelled + ' ' + bar());
        w.close();
    }

    // ---------------- a change of item that never ends (Jellyfin names the next file, then neither starts it nor gives up):
    // over when player.js gives it up (15 s), looked at then, not at a later check
    {
        const { w, doc, pm, hub, media } = await setup('#/home');
        const a = await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        const bar = () => doc.querySelector('.nowPlayingBarInfoContainer').title;
        pm.nextTrack = () => Promise.resolve();
        const realNow = w.Date.now.bind(w.Date);
        let skew = 0;
        w.Date.now = () => realNow() + skew;
        media.finish(a);
        await wait(300);
        check('a change that never ends: waited for', bar() === 'Open the audiobook player' && !!pm.stops[0].nextItem, bar());
        skew = 14000;
        hub.element().dispatchEvent(new w.Event('emptied')); // a look, 14 s on
        await wait(1500);
        check('a change that never ends: a stop once player.js gives it up', !bar(), bar());
        w.close();
    }

    // ---------------- a stop Jellyfin never announces (its playbackstop lost) is still found: the player is empty, and no
    // change of item is under way
    {
        const { w, doc, pm } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        const bar = () => doc.querySelector('.nowPlayingBarInfoContainer').title;
        const trigger = w.Events.trigger;
        w.Events.trigger = function (obj, type) {
            return obj === pm && type === 'playbackstop' ? undefined : trigger.apply(this, arguments);
        };
        pm.stop();
        await wait(300);
        check('an unannounced stop: found by the next look (the player emptied)', !bar() && pm.stops.length === 1, bar());
        w.close();
    }

    // ---------------- a Stop between two files: Jellyfin has named the next file and not yet played it (jellyfin-web's
    // onPlaybackStopped asks for the user first, then nextTrack, PlaybackInfo, play). The book stops there as for any
    // Stop, keeping its place (where the file ended), and the next file doesn't play.
    const reportedFor = (pm, id) => pm.reports.filter(r => r.ItemId === id).length;
    {
        const { w, doc, pm, hub, media } = await setup('#/home');
        const a = await addAudio(w, multiFiles[0].ItemId, 4 * 60);
        await wait(1300);
        const bar = () => doc.querySelector('.nowPlayingBarInfoContainer').title;
        media.finish(a);
        const between = bar() === 'Open the audiobook player' && !hub.item() && pm.stops.length === 1 && !!pm.stops[0].nextItem;
        pm.stop(); // Jellyfin's Stop (its now-playing bar, the Android notification, a remote), before its nextTrack has run
        await wait(500);
        check('a Stop between two files: the book stops (the bar cleared)', between && !bar() && pm.stops.length === 2 && !pm.stops[1].nextItem, { between, bar: bar() });
        check('...where the file ended, and the next file isn\'t played', !hub.item() && pm.streamInfos.length === 1 && reportedFor(pm, multiFiles[1].ItemId) === 0
            && stoppedAt(pm) === 5 * MIN, { streams: pm.streamInfos.length, at: stoppedAt(pm) });
        w.close();
    }
    {
        const { w, doc, pm, hub, media, deps } = await setup('#/home');
        const a = await addAudio(w, multiFiles[0].ItemId, 4 * 60);
        await wait(1300);
        const release = gateNext(deps, multiFiles[1].ItemId);
        await openQueue(w);
        const bar = () => doc.querySelector('.nowPlayingBarInfoContainer').title;
        media.finish(a);
        await waitFor(() => pm.stops.length === 2); // nextTrack under way: Jellyfin named the file again as it went on
        const stopButton = doc.querySelector('.abp-player [data-act="stop"]');
        stopButton.click(); // DogEar's Stop
        await wait(300);
        release();
        await wait(500);
        check('a Stop while the next file is on its way (DogEar\'s Stop): the book stops, the file arriving isn\'t played', !bar() && !hub.item()
            && pm.streamInfos.length === 2 && pm.stops.length === 3 && !pm.stops[2].nextItem && reportedFor(pm, multiFiles[1].ItemId) === 0 && stoppedAt(pm) === 5 * MIN,
        { bar: bar(), streams: pm.streamInfos.length, stops: pm.stops.length, at: stoppedAt(pm) });
        w.close();
    }
    {
        // The book's last file ended with another book's file queued after it (which DogEar's player would play): the
        // book is finished at its stop, and a Stop before the queued file plays leaves it at that.
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, { __cfg: Object.assign({}, CFG16, PLAY_CREDITS) }));
        await t.pm.play({ items: [t.itemFor(CRED), t.itemFor(multiFiles[0].ItemId)], startIndex: 0, startPositionTicks: 29 * MIN });
        await turns();
        await wait(2900); // a start at a place is a seek: the book's end is looked at once it has settled
        t.media.finish(t.hub.element());
        t.pm.stop();
        await wait(700);
        check('a Stop between a book\'s end and a book queued after it: the book finished (once), nothing else plays or starts', finished(t.calls) === 1
            && allFinished(t.calls) === 1 && !nextStarted(t.calls) && !t.hub.item() && t.pm.streamInfos.length === 1
            && !t.doc.querySelector('.nowPlayingBarInfoContainer').title, { finished: finished(t.calls), next: nextStarted(t.calls), streams: t.pm.streamInfos.length });
        t.w.close();
    }

    // ---------------- Jellyfin's Pause while a start of DogEar's loads from idle (player.js takes it: "a pause as a file
    // comes"): the book stays paused once its file comes, with no retry of the start and nothing reported
    for (const how of ['pause()', 'playPause()']) {
        let hold = true;
        const { w, calls, doc, pm, hub, media } = await setup('#/home', { __durations: (url, id) => (hold && id === multiFiles[0].ItemId ? null : undefined) });
        const plays = recordPlays(pm);
        await wait(900);
        await playFromLibrary(doc, 'book2');
        await waitFor(() => !!hub.item(), 3000);
        const loading = !!hub.item() && hub.element().readyState === 0 && !pm.getCurrentPlayer();
        how === 'pause()' ? pm.pause() : pm.playPause();
        await wait(300);
        const afterPause = { current: pm.getCurrentPlayer() === w.__t.player, paused: hub.element().paused };
        hold = false;
        if (hub.element().getAttribute('src') !== null && hub.element().readyState === 0) {
            media.metadata(hub.element(), 1200);
        }
        await wait(17000);
        const report = calls.filter(c => c.path === 'Audiobooks/Diagnostics').map(c => c.body.Reason);
        const button = doc.querySelector('.abp-player [data-act="play"]');
        check(`Jellyfin's ${how} while a start of DogEar's loads from idle: paused, one play asked, nothing reported, no toast`, loading && plays.length === 1 && report.length === 0
            && hub.element().paused && !/didn't start/.test(doc.body.textContent), { loading, afterPause, plays: plays.length, report, paused: hub.element().paused, button: button && button.title });
        w.close();
    }

    // ---------------- chapter ticks follow the listening while the book plays, and stay after it stops
    {
        const { w, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60); // in chapter 2, as the progress was loaded
        await wait(1300);
        const ticks = root => doneMarks(root.querySelectorAll('[data-chapter]'));
        await openQueue(w);
        const list = () => doc.querySelector('.abp-player .abp-chapter-list');
        check('chapter ticks: chapter 1 heard as the player opens', ticks(list()) === 'x--', ticks(list()));
        playTo(w, a, 20 * 60 + 5); // played on into chapter 3
        await wait(300);
        check('chapter ticks: chapter 2 ticked once chapter 3 plays, without reloading the book', ticks(list()) === 'xx-', ticks(list()));
        w.location.hash = '#/home';
        await wait(300);
        doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"] .cardImageContainer').click();
        await wait(300);
        const page = () => doc.querySelector('.abp-book:not(.hide) .abp-chapters');
        check('chapter ticks: the book\'s page opened while it plays follows the player', !!page() && ticks(page()) === 'xx-', page() && ticks(page()));
        await playToEnd(w, a); // played to the element's end
        check('chapter ticks: played to the end, the open page ticks every chapter and stays so after the stop', ticks(page()) === 'xxx' && !page().querySelector('.abp-current'), ticks(page()));
        w.close();
    }
    {
        const done = JSON.parse(JSON.stringify(single));
        done.Book.Progress = { IsStarted: true, IsFinished: true, FileIndex: 0, PositionTicks: 0, BookPositionTicks: 0, Percent: 100 };
        const { w, doc } = await setup('#/home', { 'Audiobooks/Books/book1': done });
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60); // listening again from the start
        await wait(1300);
        await openQueue(w);
        const rows = doneMarks(doc.querySelectorAll('.abp-player .abp-chapter-list [data-chapter]'));
        check('chapter ticks: listening to a finished book again ticks from where it plays', rows === '---', rows);
        playTo(w, a, 10 * 60 + 1);
        await wait(300);
        const rows2 = doneMarks(doc.querySelectorAll('.abp-player .abp-chapter-list [data-chapter]'));
        check('chapter ticks: and on as it plays', rows2 === 'x--', rows2);
        w.close();
    }
    {
        // The next file starts. Its speed is set again as its position is read, and that redraws the player: the listener
        // is at the new file's beginning by then, not as far into it as they were into the last one (which ticked the
        // chapter they had only just started).
        const { w, doc, media } = await setup('#/home', { 'Audiobooks/Books/book2': Object.assign({}, multi, { Settings: { Speed: 1.5 } }) });
        const a = await addAudio(w, multiFiles[0].ItemId, 5 * 60 - 3);
        await wait(1300);
        await openQueue(w);
        const rows = () => doneMarks(doc.querySelectorAll('.abp-player .abp-chapter-list [data-chapter]'));
        check('chapter ticks: none three seconds before the end of the first chapter', rows() === '---', rows());
        playTo(w, a, 5 * 60 - 0.5);
        await wait(300);
        check('chapter ticks: its last second ticks it, though it is still the chapter playing', rows() === 'x--', rows());
        const drawn = []; // every redraw of the list, not only the last
        new w.MutationObserver(records => records.forEach(r => {
            if (r.target.classList && r.target.classList.contains('abp-chapter-list') && r.addedNodes.length) {
                drawn.push(doneMarks([...r.addedNodes].filter(n => n.nodeType === 1 && n.hasAttribute('data-chapter'))));
            }
        })).observe(doc.querySelector('.abp-player'), { childList: true, subtree: true });
        // The file's end: the player clears the element, and jellyfin-web plays the next file (from 0; its metadata comes
        // a moment after its source).
        media.finish(a);
        await wait(300);
        const label = doc.querySelector('.abp-player .abp-chapter-name').textContent;
        check('chapter ticks: the next file just started, only the first is ticked', rows() === 'x--' && label.includes('Part 2'), rows() + ' ' + label);
        check('chapter ticks: and never more on the way there', drawn.length > 0 && drawn.every(t => t === 'x--'), drawn.join(' '));
        playTo(w, a, 2);
        await wait(300);
        check('chapter ticks: and still once it plays on', rows() === 'x--', rows());
        w.close();
    }

    // ---------------- Jellyfin's now-playing bar follows the chapter
    {
        const { w, doc, pm, player: here } = await setup('#/home');
        const seeks = pm.percentSeeks; // the seeks that reached jellyfin-web's own seekPercent
        const away = { isLocalPlayer: false };
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60); // 2 min into chapter 2 (10:00-20:00) of 30 min
        const jf = jellyfinBar(w, pm, here);
        await wait(1300);
        jf.update(12 * 60, 30 * 60);
        await wait(30);
        check('now-playing bar: the slider is the chapter\'s', Math.abs(parseFloat(jf.slider.value) - 20) < 0.05, jf.slider.value);
        check('now-playing bar: so is its time', jf.time.textContent === '2:00 / 10:00', jf.time.textContent);
        check('now-playing bar: and the time while dragging', jf.slider.getBubbleText(50) === '5:00', jf.slider.getBubbleText(50));
        const buf = jf.slider.__buffered || {};
        check('now-playing bar: what is buffered, in the chapter', buf.runtime === 10 * MIN && buf.position === 2 * MIN && JSON.stringify(buf.ranges) === JSON.stringify([{ start: 0, end: 5 * MIN }]), JSON.stringify(buf));
        jf.drag(75);
        await wait(50);
        check('now-playing bar: a drag seeks in the chapter', a.currentTime === 17.5 * 60 && seeks.length === 0, a.currentTime + ' ' + JSON.stringify(seeks));
        jf.update(17.5 * 60, 30 * 60);
        jf.touch(74, 73, 72);
        await wait(50);
        check('now-playing bar: so does a touch drag on iOS', a.currentTime === 17.2 * 60 && seeks.length === 0, a.currentTime + ' ' + JSON.stringify(seeks));
        let pageClicks = 0;
        w.document.addEventListener('click', () => { pageClicks++; }); // jellyfin-web's input (inputManager.notify)
        jf.previous();
        await wait(50);
        check('now-playing bar: Previous restarts the chapter (not the file)', a.currentTime === 10 * 60 && seeks.length === 0, a.currentTime + ' ' + JSON.stringify(seeks));
        check('now-playing bar: and the click still reaches the page', pageClicks === 1, pageClicks);
        playTo(w, a, 10 * 60 + 1);
        await wait(50);
        jf.previous();
        await wait(50);
        check('now-playing bar: and near its start goes to the one before', a.currentTime === 0 && seeks.length === 0, a.currentTime + ' ' + JSON.stringify(seeks));
        // Another device controlled from here: Jellyfin's bar is that device's.
        pm.getCurrentPlayer = () => away;
        jf.update(12 * 60, 30 * 60);
        await wait(30);
        check('now-playing bar: left to Jellyfin while another device is controlled', jf.slider.value === '40' && jf.time.textContent === '12:00 / 30:00' && jf.slider.getBubbleText(50) === 'file 15:00', jf.slider.value + ' ' + jf.time.textContent);
        jf.drag(75);
        check('now-playing bar: and so is its seeking', seeks.length === 1 && seeks[0] === 75, JSON.stringify(seeks));
        w.close();
    }
    {
        // The switch off: the bar is the file's, as in Jellyfin; Previous still goes by chapter.
        const { w, pm, player: here } = await setup('#/home', { __cfg: { NowPlayingBarChapters: false } });
        const seeks = pm.percentSeeks;
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        const jf = jellyfinBar(w, pm, here);
        await wait(1300);
        jf.update(12 * 60, 30 * 60);
        await wait(30);
        check('now-playing bar off: the file\'s position, as Jellyfin shows it', jf.slider.value === '40' && jf.time.textContent === '12:00 / 30:00', jf.slider.value + ' ' + jf.time.textContent);
        jf.drag(75);
        check('now-playing bar off: Jellyfin seeks the file', seeks.length === 1 && seeks[0] === 75 && a.currentTime === 22.5 * 60, JSON.stringify(seeks) + ' ' + a.currentTime);
        await wait(1300);
        jf.previous();
        await wait(50);
        // Jellyfin's seek took the book to 22:30, in chapter 3 (20:00-30:00): Previous restarts that one.
        check('now-playing bar off: Previous still restarts the chapter', a.currentTime === 20 * 60 && seeks.length === 1, a.currentTime + ' ' + JSON.stringify(seeks));
        w.close();
    }

    // ---------------- the lock screen (a browser's media session) follows the chapter too
    {
        const meta = [], positions = [];
        const { w } = await setup('#/home', { __before: d => fakeMediaSession(d.defaultView, meta, positions) });
        const { pm, seeks, here } = seekingPm(w);
        const ms = w.navigator.mediaSession;
        const last = () => positions[positions.length - 1], written = () => meta[meta.length - 1];
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60); // 2 min into chapter 2 (10:00-20:00) of 30 min
        await wait(1300);
        check('lock screen: the chapter\'s title, the book as album, the author and cover kept', written().title === 'Chapter 2' && written().album === 'Project Hail Mary'
            && written().artist === 'Andy Weir' && written().artwork[0].src === 'cover', JSON.stringify(written()));
        check('lock screen: jellyfin-web reads its own back (so it doesn\'t write again at each pause)', ms.metadata.title === 'Project Hail Mary (file)', ms.metadata.title);
        check('lock screen: the chapter\'s length and position, at the book\'s speed', last() && last().duration === 600 && Math.abs(last().position - 120) < 1.5 && last().playbackRate === 1, JSON.stringify(last()));
        ms.metadata = fileMeta(w); // jellyfin-web again, for a new item's text
        check('lock screen: jellyfin-web\'s next write still shows the chapter', written().title === 'Chapter 2' && written().album === 'Project Hail Mary', written().title);
        pm.seekMs(5 * 60 * 1000, here); // its seek bar at 5:00, through jellyfin-web's seekto handler
        await wait(50);
        check('lock screen: a seek there is within the chapter', a.currentTime === 15 * 60 && seeks.length === 0, a.currentTime + ' ' + JSON.stringify(seeks));
        await wait(100);
        check('lock screen: the position after it', Math.abs(last().position - 300) < 1.5, JSON.stringify(last()));
        const writes = positions.length;
        await wait(1000);
        w.__t.media.advance(a, 1); // played on a second, as the browser moves the lock screen on itself
        a.dispatchEvent(new w.Event('playing'));
        await wait(100);
        check('lock screen: nothing written while it plays on as the browser moves it', positions.length === writes, JSON.stringify(positions.slice(writes)));
        pm.setPlaybackRate(1.5); // jellyfin-web's speed menu
        await wait(100);
        check('lock screen: a new speed', last().playbackRate === 1.5, JSON.stringify(last()));
        a.currentTime = 20 * 60 + 1;
        await wait(100);
        check('lock screen: the next chapter', written().title === 'Chapter 3' && Math.abs(last().position - 1) < 1.5, written().title + ' ' + JSON.stringify(last()));
        // Stopped: jellyfin-web clears its metadata as it hears of the stop (mediaSessionSubscriber.ts); the position is
        // the element's again.
        w.Events.on(pm, 'playbackstop', () => { ms.metadata = null; });
        pm.stop();
        await wait(300);
        check('lock screen: stopped: the position handed back, no title put back', last() === null && written() === null, JSON.stringify(last()));
        pm.seekMs(1000, here);
        check('lock screen: and a seek is Jellyfin\'s again', seeks.length === 1 && seeks[0] === 1000, JSON.stringify(seeks));
        w.close();
    }
    {
        // The switch off: jellyfin-web's title, the element's position, Jellyfin's seeks.
        const meta = [], positions = [];
        const { w } = await setup('#/home', { __cfg: { NowPlayingBarChapters: false }, __before: d => fakeMediaSession(d.defaultView, meta, positions) });
        const { pm, seeks, here } = seekingPm(w);
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        check('lock screen off: jellyfin-web\'s title and the element\'s position', meta.length === 1 && meta[0].title === 'Project Hail Mary (file)' && positions.length === 0, meta.length + ' ' + positions.length);
        pm.seekMs(5 * 60 * 1000, here);
        check('lock screen off: Jellyfin seeks the file', seeks.length === 1 && seeks[0] === 300000, JSON.stringify(seeks));
        w.close();
    }

    {
        // The Plasma Browser Integration's shim: metadata is the session's own accessor, made without configurable. That
        // session keeps jellyfin-web's title and the element's position, Jellyfin's seeks, and nothing throws.
        const meta = [], positions = [], errors = [];
        const { w } = await setup('#/home', { __before: d => {
            const win = d.defaultView;
            win.addEventListener('error', e => errors.push(e.message));
            fakeMediaSession(win, meta, positions);
            let shown = win.navigator.mediaSession.metadata;
            Object.defineProperty(win.navigator.mediaSession, 'metadata', { get: () => shown, set: m => { shown = m; meta.push(m); } });
        } });
        const { pm, seeks, here } = seekingPm(w);
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        check('lock screen, Plasma\'s shim: no error, jellyfin-web\'s title, the element\'s position', errors.length === 0 && meta.length === 1 && positions.length === 0,
            errors.join(' | ') + ' ' + meta.length + ' ' + positions.length);
        pm.seekMs(5 * 60 * 1000, here);
        check('lock screen, Plasma\'s shim: Jellyfin seeks the file', seeks.length === 1 && seeks[0] === 300000, JSON.stringify(seeks));
        w.close();
    }
    {
        // A shim whose own accessor can be redefined: the chapter goes through its setter.
        const meta = [], positions = [], shim = [];
        const { w } = await setup('#/home', { __before: d => {
            const win = d.defaultView;
            fakeMediaSession(win, meta, positions);
            const ms = win.navigator.mediaSession;
            let shown = ms.metadata;
            Object.defineProperty(ms, 'metadata', { configurable: true, get: () => shown, set: m => { shown = m; shim.push(m); } });
        } });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        check('lock screen, a shim\'s own accessor: the chapter through it', shim.length > 0 && shim[shim.length - 1].title === 'Chapter 2', JSON.stringify(shim));
        w.close();
    }
    {
        // No setPositionState (Safari before 15): the browser shows the element's position and seek bar, so the title is
        // the file's too.
        const meta = [], positions = [];
        const { w } = await setup('#/home', { __before: d => {
            fakeMediaSession(d.defaultView, meta, positions);
            delete Object.getPrototypeOf(d.defaultView.navigator.mediaSession).setPositionState;
        } });
        const { pm, seeks, here } = seekingPm(w);
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        check('lock screen without setPositionState: jellyfin-web\'s title', meta.length === 1 && meta[0].title === 'Project Hail Mary (file)', meta.length + ' ' + JSON.stringify(meta[meta.length - 1]));
        pm.seekMs(5 * 60 * 1000, here);
        check('lock screen without setPositionState: Jellyfin seeks the file', seeks.length === 1 && seeks[0] === 300000, JSON.stringify(seeks));
        w.close();
    }

    // ---------------- the Android app's notification follows the chapter, in listening time at the book's speed
    {
        const sent = [];
        const { w } = await setup('#/home', { __before: d => { d.defaultView.NativeShell = { updateMediaSession: info => sent.push(info), hideMediaSession: () => sent.push('hide') }; } });
        const { pm, seeks } = seekingPm(w);
        const last = () => sent[sent.length - 1];
        const jellyfin = over => w.NativeShell.updateMediaSession(Object.assign({ action: 'playbackstart', isLocalPlayer: true, itemId: 'aaaa1111aaaa1111aaaa1111aaaa1111', title: 'Project Hail Mary (file)',
            artist: 'Andy Weir', album: 'PHM', duration: 1800000, position: 720000, imageUrl: 'cover', canSeek: true, isPaused: false }, over));
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        check('notification: nothing sent before jellyfin-web sends its own', sent.length === 0, JSON.stringify(sent));
        jellyfin();
        check('notification: the chapter\'s title, the book as album, its length and position', sent.length === 1 && last().title === 'Chapter 2' && last().album === 'Project Hail Mary'
            && last().artist === 'Andy Weir' && last().imageUrl === 'cover' && last().duration === 600000 && Math.abs(last().position - 120000) < 1500 && last().isPaused === false
            && last().canSeek === true, JSON.stringify(last()));
        check('notification: under an id of the file, chapter and speed (the app takes a new title and length only with a new id)', last().itemId === 'aaaa1111aaaa1111aaaa1111aaaa1111#1@1', last().itemId);
        pm.seekMs(5 * 60 * 1000); // its seek bar at 5:00
        await wait(50);
        check('notification: a seek there is within the chapter', a.currentTime === 15 * 60 && seeks.length === 0, a.currentTime + ' ' + JSON.stringify(seeks));
        await wait(100);
        check('notification: the position after it', Math.abs(last().position - 300000) < 1500, JSON.stringify(last()));
        pm.setPlaybackRate(1.5); // jellyfin-web's speed menu
        await wait(100);
        check('notification: at 1.5x, the chapter in listening time (the app moves it on at 1x)', last().duration === 400000 && Math.abs(last().position - 200000) < 1500
            && last().itemId === 'aaaa1111aaaa1111aaaa1111aaaa1111#1@1.5', JSON.stringify(last()));
        pm.seekMs(100 * 1000);
        await wait(50);
        check('notification: and a seek there at that speed', a.currentTime === 10 * 60 + 150, a.currentTime);
        a.currentTime = 20 * 60 + 1;
        await wait(100);
        check('notification: the next chapter', last().title === 'Chapter 3' && last().itemId === 'aaaa1111aaaa1111aaaa1111aaaa1111#2@1.5', JSON.stringify(last()));
        jellyfin({ action: 'pause', isPaused: true, position: 1201000 });
        check('notification: jellyfin-web\'s next write (a pause) still shows the chapter, paused', last().title === 'Chapter 3' && last().isPaused === true && Math.abs(last().position - 667) < 1500, JSON.stringify(last()));
        const before = sent.length;
        w.Events.on(pm, 'playbackstop', () => w.NativeShell.hideMediaSession()); // jellyfin-web, at the stop
        pm.stop();
        await wait(300);
        check('notification: stopped: hidden, and not shown again', sent.length === before + 1 && sent[before] === 'hide', JSON.stringify(sent.slice(before)));
        w.close();
    }

    // ---------------- a look that fails part way (here the Android app refuses DogEar's write to its notification): the
    // next moment that matters is still woken for (the next chapter)
    {
        const refusing = { updateMediaSession: info => { if (/#/.test(info.itemId)) { throw new Error('refused'); } }, hideMediaSession: () => {} };
        const { w } = await setup('#/home', { __before: d => { d.defaultView.NativeShell = refusing; } });
        const timers = captureTimers(w);
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        try {
            w.NativeShell.updateMediaSession({ action: 'playbackstart', isLocalPlayer: true, itemId: 'aaaa1111aaaa1111aaaa1111aaaa1111', title: 'Project Hail Mary (file)',
                artist: 'Andy Weir', album: 'PHM', duration: 1800000, position: 720000, canSeek: true, isPaused: false });
        } catch (e) { /* DogEar's write of the chapter, refused */ }
        a.currentTime = 15 * 60; // a seek: the next look writes the notification again
        const at = w.Date.now();
        await wait(200);
        const next = timers.dueIn(at + 5 * 60000 - 1000, at + 5 * 60000 + 1000); // chapter 3, at 20:00
        check('a look that fails part way: the next chapter is still woken for', !!next);
        w.close();
    }
    // ---------------- ... and with another device controlling this one: the pause it comes with still reaches that device
    {
        const subs = [];
        const refusing = { updateMediaSession: info => { if (/#/.test(info.itemId)) { throw new Error('refused'); } }, hideMediaSession: () => {} };
        const { w, calls } = await setup('#/home', { __api: castApi(subs, 'devB', 'sessB'), __before: d => { d.defaultView.NativeShell = refusing; } });
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        try {
            w.NativeShell.updateMediaSession({ action: 'playbackstart', isLocalPlayer: true, itemId: 'aaaa1111aaaa1111aaaa1111aaaa1111', title: 'Project Hail Mary (file)',
                artist: 'Andy Weir', album: 'PHM', duration: 1800000, position: 720000, canSeek: true, isPaused: false });
        } catch (e) { /* DogEar's write of the chapter, refused */ }
        castSend(subs, 'sessA', 'sessB', 'hello', { book: 'book1' });
        await wait(100);
        const n = castSent(calls, 'sessA').length;
        a.pause(); // the notification written again (paused): refused
        await wait(300);
        const r = castSent(calls, 'sessA').slice(n);
        check('a look that fails part way, another device controlling this one: the pause still reported to it', r.length > 0 && r[r.length - 1].paused === true, JSON.stringify(r));
        w.close();
    }

    // ---------------- a chapter renamed while the book plays (the chapter editor): the Android app's notification shows
    // the new title at once
    {
        const sent = [];
        let saved = null; // the chapters the server holds once they are saved
        const { w, doc } = await setup('#/home', { __before: d => {
            const win = d.defaultView, api = win.ApiClient, getJSON = api.getJSON, ajax = api.ajax;
            win.NativeShell = { updateMediaSession: info => sent.push(info), hideMediaSession: () => {} };
            api.ajax = req => {
                if (/Books\/book1\/Chapters/.test(req.url)) {
                    saved = JSON.parse(req.data).Chapters;
                }
                return ajax(req);
            };
            api.getJSON = url => getJSON(url).then(r => {
                if (saved && /Audiobooks\/Books\/book1(\?|$)/.test(url)) {
                    r.Chapters.forEach((c, i) => { c.Title = saved[i].Title; });
                }
                return r;
            });
        } });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        w.NativeShell.updateMediaSession({ action: 'playbackstart', isLocalPlayer: true, itemId: 'aaaa1111aaaa1111aaaa1111aaaa1111', title: 'Project Hail Mary (file)',
            artist: 'Andy Weir', album: 'PHM', duration: 1800000, position: 720000, canSeek: true, isPaused: false });
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        player.querySelector('.abp-chapter-list [data-chapter-menu="1"]').click();
        await wait(50);
        await pick(doc, 'rename');
        const form = doc.querySelector('.abp-prompt form');
        form.querySelector('input').value = 'The Petrova Line';
        form.dispatchEvent(new w.Event('submit', { cancelable: true }));
        await waitFor(() => sent.length && sent[sent.length - 1].title === 'The Petrova Line', 600);
        check('a chapter renamed while the book plays: the notification shows the new title at once', sent[sent.length - 1].title === 'The Petrova Line', JSON.stringify(sent[sent.length - 1]));
        w.close();
    }
    {
        // The switch off: the notification shows the file. At a speed other than 1x, in listening time under
        // '<id>@<speed>' (the app moves its bar on at 1x); a seek from its bar multiplied back; and the position sent
        // again after a seek or a change of speed here, which jellyfin-web doesn't do.
        const sent = [];
        const ID = 'aaaa1111aaaa1111aaaa1111aaaa1111';
        const { w } = await setup('#/home', { __cfg: { NowPlayingBarChapters: false }, __before: d => { d.defaultView.NativeShell = { updateMediaSession: info => sent.push(info), hideMediaSession: () => sent.push('hide') }; } });
        const { pm, seeks } = seekingPm(w);
        const last = () => sent[sent.length - 1];
        const jellyfin = over => w.NativeShell.updateMediaSession(Object.assign({ action: 'playbackstart', isLocalPlayer: true, itemId: ID, title: 'Project Hail Mary (file)',
            artist: 'Andy Weir', album: 'PHM', duration: 1800000, position: 720000, imageUrl: 'cover', canSeek: true, isPaused: false }, over));
        const a = await addAudio(w, ID, 12 * 60);
        await wait(1300);
        jellyfin();
        check('notification (file): at 1x as jellyfin-web sent it', last().itemId === ID && last().title === 'Project Hail Mary (file)' && last().position === 720000 && last().duration === 1800000, JSON.stringify(last()));
        let n = sent.length;
        a.currentTime = 15 * 60;
        await wait(100);
        check('notification (file): the position again after a seek here', sent.length > n && last().itemId === ID && Math.abs(last().position - 900000) < 1500, JSON.stringify(sent.slice(n)));
        pm.setPlaybackRate(1.5);
        await wait(100);
        check('notification (file): at 1.5x, in listening time under the id with the speed', last().itemId === ID + '@1.5' && last().duration === 1200000
            && Math.abs(last().position - 600000) < 1500 && !('playbackRate' in last()), JSON.stringify(last()));
        pm.seekMs(100 * 1000);
        await wait(50);
        check('notification (file): a seek from its bar is multiplied back', seeks[seeks.length - 1] === 150000 && a.currentTime === 150, a.currentTime + ' ' + JSON.stringify(seeks));
        jellyfin({ action: 'pause', isPaused: true, position: 150000 });
        check('notification (file): jellyfin-web\'s next write at that speed too', last().itemId === ID + '@1.5' && Math.abs(last().position - 100000) < 1500 && last().isPaused === true, JSON.stringify(last()));
        pm.setPlaybackRate(1);
        await wait(100);
        check('notification (file): back at 1x, the file\'s own id again', last().itemId === ID && last().duration === 1800000 && Math.abs(last().position - 150000) < 1500, JSON.stringify(last()));
        const before = seeks.length;
        pm.seekMs(100 * 1000);
        await wait(50);
        check('notification (file): a seek at 1x goes as it is', seeks.length === before + 1 && seeks[before] === 100000 && a.currentTime === 100, a.currentTime + ' ' + JSON.stringify(seeks));
        n = sent.length;
        w.NativeShell.updateMediaSession({ action: 'playbackstart', isLocalPlayer: true, itemId: 'cccc2222cccc2222cccc2222cccc2222', title: 'A song', duration: 200000, position: 0 });
        check('notification (file): something else as jellyfin-web sent it', sent.length === n + 1 && last().itemId === 'cccc2222cccc2222cccc2222cccc2222' && last().duration === 200000, JSON.stringify(last()));
        w.close();
    }

    {
        // Something else starts in the app: jellyfin-web's own for it, not the book's file put back first.
        const sent = [];
        const { w } = await setup('#/home', { __before: d => { d.defaultView.NativeShell = { updateMediaSession: info => sent.push(info), hideMediaSession: () => sent.push('hide') }; } });
        const { pm } = seekingPm(w);
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        const start = (itemId, title) => w.NativeShell.updateMediaSession({ action: 'playbackstart', isLocalPlayer: true, itemId, title, artist: 'Andy Weir', album: 'PHM',
            duration: 1800000, position: 0, imageUrl: 'cover', canSeek: true, isPaused: false });
        start('aaaa1111aaaa1111aaaa1111aaaa1111', 'Project Hail Mary (file)');
        check('notification, then something else: the chapter', sent.length === 1 && sent[0].title === 'Chapter 2', JSON.stringify(sent));
        pm.play({ items: [w.__t.itemFor('cccc2222cccc2222cccc2222cccc2222')] }); // a song: Jellyfin's own player plays it
        await wait(300);
        check('notification, then something else: the book\'s file not put back', sent.length === 1, JSON.stringify(sent.slice(1)));
        start('cccc2222cccc2222cccc2222cccc2222', 'A song');
        check('notification, then something else: jellyfin-web\'s own for it', sent.length === 2 && sent[1].title === 'A song' && sent[1].itemId === 'cccc2222cccc2222cccc2222cccc2222', JSON.stringify(sent[1]));
        w.close();
    }

    // ---------------- the whole book's progress under the chapter's slider
    {
        const { w, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        const bar = doc.querySelector('.abp-player .abp-book-bar');
        const fill = () => bar.querySelector('.itemProgressBarForeground').style.width;
        check('book bar: shown under the chapter slider, at the book\'s progress', !!bar && !bar.classList.contains('hide') && fill() === '40%'
            && bar.getAttribute('role') === 'progressbar' && bar.getAttribute('aria-valuenow') === '40' && /^40% · 18m left$/.test(bar.getAttribute('aria-valuetext')),
            bar && [bar.className, fill(), bar.getAttribute('aria-valuenow'), bar.getAttribute('aria-valuetext')].join(' | '));
        check('book bar: not seekable (no slider, nothing to focus)', !bar.querySelector('input') && !bar.hasAttribute('tabindex'));
        playTo(w, a, 20 * 60 + 5);
        await wait(300);
        check('book bar: follows the listening, to a tenth of a percent', fill() === '66.9%' && bar.getAttribute('aria-valuenow') === '67', fill() + ' ' + bar.getAttribute('aria-valuenow'));
        w.close();
    }
    {
        const one = JSON.parse(JSON.stringify(single));
        one.Chapters = [Object.assign({}, one.Chapters[0], { Title: 'Project Hail Mary', DurationTicks: 30 * MIN })];
        one.HasEmbeddedChapters = false;
        const { w, doc } = await setup('#/home', { 'Audiobooks/Books/book1': one });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        const bar = doc.querySelector('.abp-player .abp-book-bar');
        check('book bar: none for a book of one chapter (its slider is the whole book)', !!bar && bar.classList.contains('hide'), bar && bar.className);
        w.close();
    }

    // ---------------- events: a file switch lands at once; the book's speed is the element's playbackRate only
    {
        const { w, calls, doc, media } = await setup('#/home', { 'Audiobooks/Books/book2': Object.assign({}, multi, { Settings: { Speed: 1.5 } }) });
        const a = await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        check('speed: the book\'s, on its file', a.playbackRate === 1.5, String(a.playbackRate));
        await openQueue(w);
        media.finish(a); // jellyfin-web plays the next file
        await wait(150);
        const player = doc.querySelector('.abp-player');
        check('events: the next file shows at once (loadedmetadata)', player.querySelector('.abp-chapter-name').textContent.includes('Part 2'), player.querySelector('.abp-chapter-name').textContent);
        check('speed: set again on the next file', a.playbackRate === 1.5, String(a.playbackRate));
        check('events: no settings saved by it', !calls.some(c => c.path === 'Audiobooks/Books/book2/Settings'));
        w.close();
    }

    // ---------------- a hidden page with DogEar's player open, a book playing and its sleep timer running: nothing looks
    // each second (the time shown, the sleep timer's label), and the page catches up as it shows
    {
        const { w, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        await setSleep(doc, '30');
        await wait(200);
        setHidden(doc, true);
        await wait(1100); // a wake set while the page showed (at most a second away) runs
        let looks = 0; // each look asks for the browser's media session first (hookMediaControls)
        Object.defineProperty(w.navigator, 'mediaSession', { get: () => { looks++; return undefined; }, configurable: true });
        for (let s = 0; s < 3; s++) {
            w.__t.media.advance(a, 1); // the stream's next second (timeupdate)
            await wait(400);
        }
        const hidden = looks;
        setHidden(doc, false);
        await wait(100);
        check('hidden page, DogEar\'s player open, a book playing, a sleep timer: no look each second, one as it shows', hidden === 0 && looks > 0, { hidden, shown: looks });
        w.close();
    }

    // ---------------- sleep timer: the last choice offered first and kept on the server; +5 min; a shake; bedtime
    {
        const { w, calls, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        const label = () => player.querySelector('.abp-sleep-label').textContent;
        await setSleep(doc, '45');
        const saved = calls.filter(c => c.path === 'Audiobooks/Books/book1/Settings').map(c => c.body);
        check('sleep timer: the choice kept on the server', saved.some(b => b.SleepTimer === '45'), JSON.stringify(saved));
        player.querySelector('[data-act="sleep"]').click();
        await wait(50);
        const items = [...[...doc.querySelectorAll('.abp-menu')].pop().querySelectorAll('[data-id]')];
        check('sleep timer: the last choice first (after Off)', items[0].getAttribute('data-id') === 'off' && items[1].getAttribute('data-id') === '45'
            && /Last used/.test(items[1].textContent) && items.filter(b => b.getAttribute('data-id') === '45').length === 1, items.map(b => b.getAttribute('data-id')).join(','));
        await pick(doc, '5');
        const realNow = w.Date.now.bind(w.Date);
        let shift = 0;
        w.Date.now = () => realNow() + shift;
        const more = player.querySelector('[data-act="sleepmore"]');
        check('sleep timer: no +5 before the last minute', more.classList.contains('hide'));
        shift = 4 * 60000 + 30000;
        playTo(w, a, 12 * 60 + 1);
        await wait(1100);
        check('sleep timer: +5 in the last minute', !more.classList.contains('hide'), label());
        more.click();
        await wait(50);
        check('sleep timer: +5 adds five minutes', /^5:[23]\d$/.test(label()), label());
        shift += 5 * 60000;
        playTo(w, a, 12 * 60 + 2);
        await wait(1100);
        w.ondevicemotion = null; // a browser that passes on the phone's motion
        playTo(w, a, 12 * 60 + 3);
        await wait(1100);
        for (let i = 0; i < 3; i++) {
            w.dispatchEvent(Object.assign(new w.Event('devicemotion'), { acceleration: { x: 18, y: 2, z: 1 } }));
            await wait(200);
        }
        check('sleep timer: a shake in the last minute adds five minutes too', /^5:\d\d$/.test(label()), label());
        w.Date.now = realNow;
        player.querySelector('[data-act="sleep"]').click();
        await wait(50);
        await pick(doc, 'bedtime');
        await pick(doc, '22');
        check('sleep timer: the bedtime hour kept on the server', calls.some(c => c.path === 'Audiobooks/Books/book1/Settings' && c.body.BedtimeHour === 22));
        w.close();

        const hour = new Date().getHours(); // bedtime from now on
        const bed = await setup('#/home', { 'Audiobooks/Books/book1': Object.assign({}, single, { Settings: { SleepTimer: '30', BedtimeHour: hour } }) });
        await addAudio(bed.w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(bed.w);
        const bedLabel = bed.doc.querySelector('.abp-player .abp-sleep-label').textContent;
        check('bedtime: starting a book starts the last timer', /^(30:00|29:5\d)$/.test(bedLabel), bedLabel);
        bed.w.close();
    }

    // ================================================================ pages and rows redraw only what changed

    // ---------------- a page underneath is fetched again when Back shows it, not while it's hidden
    {
        const { w, doc, calls } = await setup('#/home');
        await wait(1200);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        const card = doc.querySelector('.abp-browser [data-book]'), id = card.getAttribute('data-book');
        const libraryLoads = () => calls.filter(c => c.path === 'Audiobooks/Books' && !c.query.series && c.query.filter !== 'favorites').length;
        const bookLoads = () => calls.filter(c => c.path === 'Audiobooks/Books/' + id).length;
        card.querySelector('[data-card-act="info"]').click();
        await wait(300);
        const library = libraryLoads(), book = bookLoads();
        doc.querySelector('.abp-book:not(.hide) [data-act="played"]').click();
        await wait(300);
        check('a change on a book page: the page is fetched again, the library under it not yet', bookLoads() > book && libraryLoads() === library,
            (bookLoads() - book) + ' ' + (libraryLoads() - library));
        w.history.back();
        await wait(300);
        check('...the library is fetched again when Back shows it', !!doc.querySelector('.abp-browser:not(.hide)') && libraryLoads() === library + 1, String(libraryLoads() - library));
        w.close();
    }

    // ---------------- a home row whose books didn't change keeps its cards (their focus and scroll stay)
    {
        const { w, doc, calls, routes } = await setup('#/home');
        await wait(1200);
        const card = () => doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"]');
        const homes = () => calls.filter(c => c.path === 'Audiobooks/Home').length;
        const first = card(), before = homes();
        first.querySelector('[data-card-act="played"]').click();
        await wait(300);
        check('home rows asked for again after a change', homes() > before, String(homes() - before));
        check('a row with the same books keeps its cards', card() === first);
        routes['Audiobooks/Home'].ContinueListening[0] = Object.assign({}, single.Book, { Title: 'Project Hail Mary (abridged)' });
        card().querySelector('[data-card-act="played"]').click();
        await wait(300);
        check('a row whose books changed is drawn again', !!card() && card() !== first && /abridged/.test(card().textContent));
        w.close();
    }

    // ---------------- Favorite, then Mark played, on a book of a series: "More from" the series shows the newer answer,
    // whichever comes last
    {
        const PAGE = 'fedc0000000000000000000000000003', other = Object.assign({}, multi.Book, { Id: 'book9', Title: 'The Well of Ascension', SeriesIndex: 2 });
        const { w, doc, calls } = await setup('#/home', { ['Audiobooks/Locate/' + PAGE]: { LibraryId: 'abc00000000000000000000000000001', BookId: 'book2', Author: 'Brandon Sanderson' } });
        const getJSON = w.ApiClient.getJSON;
        let asked = 0;
        w.ApiClient.getJSON = url => {
            const u = new URL(url);
            if (u.pathname !== '/Audiobooks/Books' || !u.searchParams.get('series')) {
                return getJSON(url);
            }
            const n = ++asked; // the page's own, Favorite's (its answer 1.5 s on), Mark played's
            return wait(n === 2 ? 1500 : 50).then(() => [multi.Book, Object.assign({}, other, { Title: other.Title + ' ' + n })]);
        };
        await wait(500);
        w.location.hash = '#/details?id=' + PAGE + '&serverId=srv1';
        const row = () => (doc.querySelector('.abp-book .abp-series-row') || {}).textContent || '';
        await waitFor(() => /Ascension 1/.test(row()));
        doc.querySelector('.abp-book [data-act="favorite"]').click();
        await waitFor(() => asked === 2);
        doc.querySelector('.abp-book [data-act="played"]').click();
        await waitFor(() => /Ascension 3/.test(row()));
        const newer = row();
        await wait(2000);
        check('the series row on a book\'s page: an older answer coming last isn\'t drawn over the newer one', asked === 3 && /Ascension 3/.test(newer) && /Ascension 3/.test(row()),
            { asked, newer, last: row(), favorite: calls.some(c => c.type === 'FAVORITE') });
        const scrolls = countCalls(doc.querySelector('.abp-book .abp-series-row .abp-scroller'), 'scrollBy');
        doc.querySelector('.abp-book .abp-series-row [data-scroll="1"]').click();
        check('...: drawn twice (what it last showed, then the answer), its arrow scrolls it once', scrolls() === 1, scrolls());
        w.close();
    }

    // ---------------- the player page follows a change of Jellyfin's layout, and its favourite buttons say what they do
    {
        const { w, doc, routes } = await setup('#/home');
        const book = routes['Audiobooks/Books/book1'] = JSON.parse(JSON.stringify(single));
        w.ApiClient.updateFavoriteStatus = (uid, id, fav) => { book.Book.IsFavorite = fav; return Promise.resolve({ IsFavorite: fav }); };
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        const favs = () => [...doc.querySelectorAll('.abp-player [data-act="favorite"]')].map(x => x.title).join();
        const before = favs();
        doc.querySelector('.abp-player [data-act="favorite"]').click();
        await wait(1300);
        check('the player\'s favourite buttons: Remove from favorites once it is one', before === 'Add to favorites,Add to favorites' && favs() === 'Remove from favorites,Remove from favorites', before + ' / ' + favs());
        const mobile = () => !!doc.querySelector('.abp-player .btnTogglePlaylist');
        const desk = mobile(), height = () => doc.querySelector('.abp-player').style.height;
        w.document.documentElement.className = 'layout-mobile';
        playTo(w, a, 62);
        await wait(1300);
        const phone = mobile();
        w.document.documentElement.className = 'layout-desktop';
        playTo(w, a, 64);
        await wait(1300);
        check('the player page: drawn for the layout picked, as it plays on', !desk && phone && !mobile() && favs() === 'Remove from favorites,Remove from favorites' && !height(), { desk, phone, back: mobile(), favs: favs(), height: height() });
        w.close();
    }

    // ---------------- the player's menu open as the next book starts: Add chapter here isn't that book's
    {
        const toasts = [];
        const { w, doc, calls } = await setup('#/home', { __cfg: { IsAdmin: true }, __deps: { toast: text => toasts.push(text) } });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        const errors = [];
        w.addEventListener('error', e => errors.push(e.message));
        doc.querySelector('.abp-player [data-act="more"]').click();
        await wait(50);
        await addAudio(w, multiFiles[0].ItemId, 30);
        await waitFor(() => /The Final Empire/.test(doc.querySelector('.abp-player .abp-title').textContent));
        await pick(doc, 'chapter');
        check('Add chapter here picked once another book plays: none added to that one, and told', !doc.querySelector('.abp-prompt, .abp-form, .formDialog') && toasts.includes('This book is no longer playing')
            && !posted(calls, 'Audiobooks/Books/book2/Chapters').length && !errors.length, { toasts, errors });
        w.close();
    }

    // ---------------- a book's page as the book stops, and plays again in the same chapter: the equalizer goes and comes
    {
        const { w, doc, pm } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        const eq = () => !!doc.querySelector('.abp-book .abp-chapters .abp-eq');
        await waitFor(eq);
        const playing = eq();
        const ajax = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => (/Books\/book1$/.test(new URL(url).pathname) ? new Promise(() => {}) : ajax(url)); // no fresh details meanwhile
        await pm.stop();
        await wait(300);
        const stopped = eq();
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        check('a book\'s page: no equalizer once the book stops, and one again as it plays on in the same chapter', playing && !stopped && eq(), { playing, stopped, again: eq() });
        w.close();
    }

    // ---------------- a pause changes only the playing chapter's indicator
    {
        const { w, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        await wait(1300);
        await openQueue(w);
        const list = doc.querySelector('.abp-player .abp-chapter-list');
        const row = list && list.querySelector('[data-chapter]'), eq = () => list.querySelector('.abp-eq');
        const pausedLook = () => eq().classList.contains('playlistIndexIndicatorPausedImage');
        check('playing: the chapter shows the playing indicator', !!row && !!eq() && !pausedLook());
        a.pause();
        await wait(1300);
        check('paused: the indicator shows the pause, the rows stay', list.querySelector('[data-chapter]') === row && pausedLook());
        a.play();
        await wait(1300);
        check('playing again: the same rows, the indicator plays', list.querySelector('[data-chapter]') === row && !pausedLook());
        w.close();
    }

    // ================================================================ a start's state, its answer, a new book's first look
    // A start of DogEar's keeps three things of its own until it plays: a Pause kept for it (keepPause), its watch
    // (watchStart) and a seek that landed on its way (onSeeked). The first checks pin what a newer start, or a Stop, does
    // to each. The rest pin what playBook does with the server's answer, and what look does as a new book's file plays,
    // where no other check did (each found by taking a branch out).

    // ---------------- a Pause kept for a start, then a bookmark tapped before it plays: the bookmark's start plays (it
    // doesn't take that Pause over, as a move does), wherever it is: in the file playing, in another file, in the file the
    // first start goes to; asked before the server's answer for the first start, or once the player holds nothing for it
    const BOOK2_PAGE = 'fedc0000000000000000000000000003', BOOK2_LOCATE = { ['Audiobooks/Locate/' + BOOK2_PAGE]: { LibraryId: 'abc00000000000000000000000000001', BookId: 'book2', Author: 'Brandon Sanderson' } };
    for (const [where, ticks, file] of [['the file playing', 3 * MIN, 0], ['another file', 6 * MIN, 1], ['the file that start goes to', 12 * MIN, 2]]) {
        for (const gap of [false, true]) {
            const { w, doc, calls, hub, routes } = await setup('#/home', Object.assign({ __play: placedPlay,
                ...BOOK2_LOCATE },
            gap && { __pm: { delay: 1000 } }));
            routes['Audiobooks/Books/book2'] = Object.assign(JSON.parse(JSON.stringify(multi)),
                { Bookmarks: [{ Id: 'bm1', FileIndex: file, PositionTicks: ticks - file * 5 * MIN, BookPositionTicks: ticks, Note: 'here' }] });
            await addAudio(w, multiFiles[0].ItemId, 60);
            await wait(1300);
            await openQueue(w);
            const button = () => doc.querySelector('.abp-player [data-act="play"]');
            doc.querySelector('.abp-player [data-chapter="2"]').click(); // a start of Part 3
            await wait(200);
            button().click();
            await wait(100);
            const shown = button().title;
            w.location.hash = '#/details?id=' + BOOK2_PAGE + '&serverId=srv1';
            await wait(800);
            if (gap) {
                await waitFor(() => !hub.item(), 5000);
            }
            const empty = !hub.item();
            doc.querySelector('.abp-book [data-bm="bm1"]').click();
            const starts = () => posted(calls, 'Audiobooks/Books/book2/Play').length;
            const at = (ticks - file * 5 * MIN) / TICKS;
            await waitFor(() => starts() === 2 && !!hub.item() && hub.item().Id === multiFiles[file].ItemId && hub.element().currentTime === at && !hub.element().paused, 8000);
            await wait(1500);
            const item = hub.item() && hub.item().Id, t = hub.element() && hub.element().currentTime;
            check(`a Pause kept for a start, then ${gap ? holdingNothing : ''}a bookmark in ${where}: the bookmark plays`, shown === 'Play' && empty === gap
                && starts() === 2 && item === multiFiles[file].ItemId && t >= at && t < at + 3 && !hub.element().paused, { shown, empty, starts: starts(), item, t, paused: hub.element() && hub.element().paused });
            w.close();
        }
    }

    // ---------------- a start whose book never reaches the player, then a newer start (answered before that start's 8 s
    // are up, or after): the first is neither sent again nor reported, the newer one plays
    for (const late of [false, true]) {
        const { w, doc, calls, pm, hub } = await setup('#/home', { __play: plan => (plan.BookId === 'book1' ? new Promise(r => setTimeout(() => r(plan), late ? 9000 : 500)) : plan) });
        const plays = [], play = pm.play;
        pm.play = function (o) {
            plays.push(o);
            return plays.length === 1 ? Promise.resolve() : play.apply(pm, arguments); // the first goes nowhere
        };
        await wait(900);
        await playFromLibrary(doc, 'book2');
        await wait(2000);
        w.location.hash = '#/home';
        await wait(300);
        await playFromLibrary(doc, 'book1');
        await wait(25000);
        const reports = calls.filter(c => c.path === 'Audiobooks/Diagnostics').map(c => c.body.Reason);
        const item = hub.item() && hub.item().Id;
        check(`a start that never arrives, then a newer one answered ${late ? 'after' : 'before'} its 8 s: the first neither sent again nor reported, the newer plays`,
            plays.length === 2 && !reports.some(r => /not start/.test(r)) && !/didn't start/.test(doc.body.textContent) && item === A1 && !hub.element().paused,
            { plays: plays.length, reports, item });
        w.close();
    }

    // ---------------- "end of chapter", then Jellyfin's slider past that end while a start in the file playing is on its
    // way (its new stream sought before it plays), then a newer start that fails or the server refuses: the first start's
    // stream plays, and the seek counts there (the end of the chapter landed in), as with no newer start
    for (const [how, answer] of [['fails', () => REFUSED()], ['is refused', plan => Object.assign(plan, { Error: 'busy' })]]) {
        const subs = [];
        let hold = false, n = 0;
        const { w, doc, media, pm, calls } = await setup('#/home', {
            __api: castApi(subs, 'devB', 'sessB'),
            __play: (plan, q) => (++n === 2 ? answer(plan) : Object.assign(plan, { StartPositionTicks: Number(q.bookPositionTicks) || 0 })),
            __durations: () => (hold ? null : undefined)
        });
        const a = await addAudio(w, A1, 12 * 60);
        await wait(300);
        await openQueue(w);
        await setSleep(doc, 'chapter'); // the end of chapter 2, at 20:00
        hold = true;
        const loads = media.loads.length;
        castSend(subs, 'sessA', 'sessB', 'play', { book: 'book1', opts: { bookPositionTicks: 15 * MIN } });
        await waitFor(() => media.loads.length > loads);
        media.metadata(a, 30 * 60, true);
        await wait(100);
        pm.seek(25 * MIN); // to chapter 3, in the new stream, before it plays
        await wait(100);
        castSend(subs, 'sessA', 'sessB', 'play', { book: 'book1', opts: { bookPositionTicks: 16 * MIN } });
        await wait(100);
        hold = false;
        media.data(a);
        await waitFor(() => !a.paused && !w.__dogearPlayer.changing());
        await wait(2000);
        check(`seek landed while a start was on its way, then a newer start that ${how}: not paused past the end of chapter`,
            posted(calls, 'Audiobooks/Books/book1/Play').length === 2 && a.currentTime === 25 * 60 && pauses(w, a) === 0 && !a.paused, { t: a.currentTime, pauses: pauses(w, a) });
        playTo(w, a, 30 * 60 - 0.2);
        await wait(300);
        check('...it pauses at the end of the chapter landed in', pauses(w, a) >= 1);
        w.close();
    }

    // ---------------- ... and that seek, then Jellyfin's Stop: it isn't counted at a later play. "End of chapter" set on
    // the stopped book (chapter 1, where the seek left it), then the book played from 25:00 by Jellyfin: paused there at
    // once, the timer over, as with no seek before the Stop
    {
        const subs = [];
        let hold = false;
        const { w, doc, media, pm, hub } = await setup('#/home', {
            __api: castApi(subs, 'devB', 'sessB'),
            __play: (plan, q) => Object.assign(plan, { StartPositionTicks: Number(q.bookPositionTicks) || 0 }),
            __durations: () => (hold ? null : undefined)
        });
        const a = await addAudio(w, A1, 2 * 60);
        await wait(300);
        await openQueue(w);
        hold = true;
        const loads = media.loads.length;
        castSend(subs, 'sessA', 'sessB', 'play', { book: 'book1', opts: { bookPositionTicks: 5 * MIN } });
        await waitFor(() => media.loads.length > loads);
        media.metadata(a, 30 * 60, true);
        await wait(100);
        pm.seek(8 * MIN); // in the new stream, before it plays
        await wait(100);
        pm.stop();
        await wait(1500);
        hold = false;
        const stopped = !hub.item();
        await setSleep(doc, 'chapter'); // the end of chapter 1, at 10:00
        const b = await addAudio(w, A1, 25 * 60);
        await wait(4000);
        const sleepShown = doc.querySelector('.abp-player [data-act="sleep"]').textContent.trim();
        check('seek landed while a start was on its way, then Jellyfin\'s Stop: not counted at a later play (paused at once past the end of chapter)',
            stopped && b.currentTime === 25 * 60 && b.paused && pauses(w, b) === 1 && sleepShown === '', { stopped, t: b.currentTime, paused: b.paused, pauses: pauses(w, b), sleepShown });
        w.close();
    }

    // ---------------- a book's file after another book's (Jellyfin's own play): that book's voice boost, off unless it was
    // saved on, though the sound path the last book's tap built is there
    for (const saved of [false, true]) {
        const { w, doc, hub } = await setup('#/home', Object.assign({ __audio: true, __cfg: CFG16 },
            saved && { 'Audiobooks/Books/book2': Object.assign({}, multi, { Settings: { Boost: true } }) }));
        await addAudio(w, A1, 60);
        await wait(1300);
        await openQueue(w);
        doc.querySelector('.abp-player [data-act="boost"]').click();
        await wait(300);
        const first = hub.boostOn();
        await addAudio(w, B1, 60);
        await wait(1300);
        check(`another book after a boosted one: its own boost, ${saved ? 'on' : 'off'}`, first && hub.boostOn() === saved, { first, now: hub.boostOn() });
        w.close();
    }

    // ---------------- after a book, an AudioBook file of no book DogEar knows: Now Playing opened again is Jellyfin's
    {
        const NO_BOOK = 'dddd4444dddd4444dddd4444dddd4444';
        const { w, doc, pm, itemFor } = await setup('#/home', { __items: { [NO_BOOK]: { Name: 'Not a book' } } });
        await addAudio(w, A1, 60);
        await wait(1300);
        await pm.play({ items: [itemFor(NO_BOOK)] });
        await wait(1300);
        await openQueue(w);
        const bar = doc.querySelector('.nowPlayingBarInfoContainer').title;
        check('no book after a book: Now Playing isn\'t DogEar\'s', !doc.querySelector('.abp-player') && bar !== 'Open the audiobook player', bar);
        w.close();
    }

    // ---------------- after a book, an AudioBook file of no book DogEar knows, with the book's player open on Now Playing
    {
        const NO_BOOK = 'dddd4444dddd4444dddd4444dddd4444';
        const { w, doc, pm, itemFor } = await setup('#/home', { __items: { [NO_BOOK]: { Name: 'Not a book' } } });
        await addAudio(w, A1, 60);
        await wait(1300);
        await openQueue(w);
        const before = (doc.querySelector('.abp-player .abp-title') || {}).textContent;
        await pm.play({ items: [itemFor(NO_BOOK)] });
        await wait(6000);
        const bar = doc.querySelector('.nowPlayingBarInfoContainer').title;
        check('no book after a book, its player open on Now Playing: the player and the bar let go of the book (dogear-player-stays-for-unknown-file)',
            before === 'Project Hail Mary' && !doc.querySelector('.abp-player') && bar !== 'Open the audiobook player', { before, player: !!doc.querySelector('.abp-player'), bar });
        w.close();
    }

    // ---------------- another book's file whose details fail to load (the server restarting): not shown as the last book,
    // and picked up while it plays once the server answers again
    {
        const { w, doc } = await setup('#/home');
        await addAudio(w, A1, 60);
        await wait(1300);
        const getJSON = w.ApiClient.getJSON;
        let down = true;
        w.ApiClient.getJSON = url => (down && /Audiobooks\/Books\/book2$/.test(new URL(url).pathname) ? REFUSED() : getJSON(url));
        await addAudio(w, B1, 60);
        await wait(1300);
        await openQueue(w);
        const shown = () => (doc.querySelector('.abp-player') || { textContent: '' }).textContent;
        const bar = doc.querySelector('.nowPlayingBarInfoContainer');
        check('details failed for another book: not shown as the last book', !/Project Hail Mary/.test(shown()) && bar.title !== 'Open the audiobook player', shown().slice(0, 60));
        down = false;
        await wait(7000);
        w.location.hash = '#/home';
        await wait(300);
        await openQueue(w);
        check('...the server answers again: that book is picked up while it plays', /The Final Empire/.test(shown()) && bar.title === 'Open the audiobook player', shown().slice(0, 60));
        w.close();
    }

    // ---------------- an error in what DogEar does as a book stops stays out of jellyfin-web's stop, and is in DogEar's own
    // diagnostics (here, the report of a start refused next)
    {
        const { w, doc, hub, pm, calls } = await setup('#/home', { __play: plan => Object.assign(plan, { Error: 'busy' }) });
        await addAudio(w, multiFiles[1].ItemId, 10);
        await wait(1300);
        const setGain = hub.setGain, heard = [];
        let threw = 0;
        w.Events.on(pm, 'playbackstop', () => { heard.push('stop'); });
        hub.setGain = () => { threw++; hub.setGain = setGain; throw new Error('a wrapper failed'); };
        await pm.stop();
        await wait(200);
        await playFromLibrary(doc, 'book2');
        await waitFor(() => calls.some(c => c.path === 'Audiobooks/Diagnostics'));
        const report = calls.find(c => c.path === 'Audiobooks/Diagnostics');
        check('an error as a book stops: jellyfin-web goes on with the stop, and the error is in the diagnostics', threw === 1 && heard.length === 1 && pm.getCurrentPlayer() === null
            && !!report && /playbackstop.*a wrapper failed/.test(JSON.stringify(report.body.Events)), { threw, heard, report: report && report.body.Events.slice(-6) });
        w.close();
    }

    // ---------------- a start the server refuses: the listener told why, and the server log has it
    {
        const { w, doc, calls } = await setup('#/home', { __play: plan => Object.assign(plan, { Error: 'busy' }) });
        await wait(900);
        await playFromLibrary(doc, 'book2');
        await wait(1500);
        const toasts = [...doc.querySelectorAll('.abp-toast')].map(t => t.textContent);
        const report = calls.find(c => c.path === 'Audiobooks/Diagnostics');
        check('a start refused: told, and reported with its error', toasts.includes('Could not start playback: busy') && report && report.body.Reason === 'play error: busy'
            && report.body.Events.some(e => e.includes('play error busy')), { toasts, report: report && report.body });
        w.close();
    }

    // The server's answer to a chapter the book no longer has.
    const chapterGone = (plan, q) => (q.chapterIndex ? Object.assign(plan, { ItemIds: [], Error: 'chapters-changed' }) : plan);
    // ---------------- a chapter the book no longer has (edited on another device since the page opened): told, and the page
    // shows the book's chapters as they are now
    {
        const { w, doc, calls } = await setup('#/home', { __play: chapterGone });
        await wait(900);
        doc.querySelector('.abp-shelf .abp-card .cardText-first').click();
        await wait(150);
        const asks = () => calls.filter(c => c.path === 'Audiobooks/Books/book1' && c.method !== 'POST').length;
        const before = asks();
        doc.querySelector('.abp-book [data-chapter="2"]').click();
        await wait(300);
        const toasts = [...doc.querySelectorAll('.abp-toast')].map(t => t.textContent);
        check('a chapter the book no longer has: told why', toasts.includes('The book\'s chapters have changed. Please pick one again.'), toasts);
        check('a chapter the book no longer has: the page loads the book again', asks() - before >= 2, asks() - before);
        w.close();
    }

    // ---------------- the opening credits tapped on the page of a book not loaded: they play (a pick of credits isn't
    // skipped), from the book's start
    {
        const { w, doc, hub } = await setup('#/home', Object.assign({}, CRED_ROUTES, {
            'Audiobooks/Locate/fedc0000000000000000000000000005': { LibraryId: 'abc00000000000000000000000000001', BookId: 'book5', Author: 'J. Doe' },
            __play: (plan, q) => Object.assign(plan, { StartPositionTicks: q.chapterIndex != null ? credits.Chapters[Number(q.chapterIndex)].StartTicks : 0 })
        }));
        await wait(900);
        w.location.hash = '#/details?id=fedc0000000000000000000000000005&serverId=srv1';
        await wait(800);
        doc.querySelector('.abp-book [data-chapter="0"]').click();
        await wait(4000);
        const t = hub.element() && hub.element().currentTime;
        check('opening credits tapped on a book not loaded: they play', hub.item() && hub.item().Id === CRED && t < 5 && !hub.element().paused, String(t));
        w.close();
    }

    // ---------------- "end of chapter", then a chapter before it picked on another device controlling this one: the end of
    // the chapter picked
    {
        const subs = [];
        const { w, doc, hub } = await setup('#/home', { __api: castApi(subs, 'devB', 'sessB'), __play: (plan, q) => Object.assign(plan, { StartIndex: q.chapterIndex ? Number(q.chapterIndex) : 0 }) });
        await addAudio(w, B2, 60);
        await wait(1300);
        await openQueue(w);
        await setSleep(doc, 'chapter'); // the end of Part 2
        castSend(subs, 'sessA', 'sessB', 'play', { book: 'book2', opts: { chapterIndex: 0 } });
        await waitFor(() => hub.item() && hub.item().Id === B1 && !hub.element().paused, 5000);
        await wait(500);
        const a = hub.element();
        playTo(w, a, 5 * 60 - 0.2);
        await wait(500);
        check('end of chapter, then an earlier chapter picked from another device: pauses at the end of that chapter', hub.item().Id === B1 && a.paused && pauses(w, a) === 1, { paused: a.paused, pauses: pauses(w, a) });
        w.close();
    }

    // ---------------- "end of chapter", then a start from the server's place (another device's Play) past that end: the
    // end of the chapter it starts in, as for a jump, not a pause
    {
        const subs = [];
        const { w, doc } = await setup('#/home', { __api: castApi(subs, 'devB', 'sessB'), __play: plan => Object.assign(plan, { StartPositionTicks: 25 * MIN }) });
        const a = await addAudio(w, A1, 12 * 60);
        await wait(300);
        await openQueue(w);
        await setSleep(doc, 'chapter'); // the end of chapter 2, at 20:00
        castSend(subs, 'sessA', 'sessB', 'play', { book: 'book1', opts: {} });
        await waitFor(() => !w.__dogearPlayer.changing() && a.currentTime === 25 * 60, 5000);
        await wait(1000);
        check('end of chapter, then a start from the server\'s place past it: not paused there', a.currentTime === 25 * 60 && !a.paused && pauses(w, a) === 0, { t: a.currentTime, pauses: pauses(w, a) });
        playTo(w, a, 30 * 60 - 0.2);
        await wait(300);
        check('...it pauses at the end of the chapter it started in', pauses(w, a) >= 1);
        w.close();
    }

    // ================================================================ Wave 2: the UI part's fixes

    // A book's page from its card on home, then an item of its "more" menu; the prompt on top, submitted with a text.
    const bookMenu = async (doc, id) => {
        doc.querySelector('.abp-shelf .abp-card .cardText-first').click();
        await wait(150);
        doc.querySelector('.abp-book [data-act="more"]').click();
        await wait(50);
        await pick(doc, id);
        await wait(150);
    };
    const submitPrompt = async (doc, text, settle = 300) => {
        const form = [...doc.querySelectorAll('.abp-prompt form')].pop();
        form.querySelector('input').value = text;
        form.dispatchEvent(new doc.defaultView.Event('submit', { cancelable: true }));
        await wait(settle);
    };

    // ---------------- a row drawn again keeps its arrows (dogear-row-arrows-lost-after-redraw): the Favorites tab's row,
    // which nothing measured after its draw, and a home row drawn again while the Home tab doesn't show, measured once
    // it shows (a tab switch changes only classes).
    {
        // 3000 px of cards in a 1000 px row, where the row is laid out; and Jellyfin's tabs: Home's holds the sections,
        // Favorites' its rows, and the one showing is-active.
        const before = d => {
            // Not laid out: on a page Jellyfin hides, in a tab that isn't showing, and under a page of DogEar's (its
            // abp-cover hides Jellyfin's pages: audiobooks.css).
            const proto = d.defaultView.HTMLElement.prototype;
            const laidOut = e => !e.closest('.hide, .pageTabContent:not(.is-active)') && !(d.documentElement.classList.contains('abp-cover') && e.closest('.homePage'));
            Object.defineProperty(proto, 'scrollWidth', { get() { return laidOut(this) ? 3000 : 0; }, configurable: true });
            Object.defineProperty(proto, 'clientWidth', { get() { return laidOut(this) ? 1000 : 0; }, configurable: true });
            const page = d.querySelector('.page');
            page.classList.add('homePage');
            page.innerHTML = '<div class="pageTabContent is-active" id="homeTab">' + page.innerHTML + '</div><div class="pageTabContent" id="favoritesTab">' +
                '<div class="sections"><div class="verticalSection"><a href="#/list?serverId=srv1&type=Book&IsFavorite=true">Books</a></div></div></div>';
        };
        const { w, doc, routes } = await setup('#/home', { __before: before });
        await wait(900);
        const arrows = sel => { const box = doc.querySelector(sel + ' .abp-scrollbuttons'); return !!box && !box.classList.contains('hide'); };
        const showTab = async id => {
            doc.querySelectorAll('.pageTabContent').forEach(tab => tab.classList.toggle('is-active', tab.id === id));
            await wait(1300);
        };
        const artemis = Object.assign({}, single.Book, { Id: 'book7', Title: 'Artemis' });
        check('row arrows: a home row that overflows shows them', arrows('.abp-shelf-cl'));
        await showTab('favoritesTab');
        check('row arrows: the Favorites tab\'s Audiobooks row shows them once drawn', !!doc.querySelector('#favoritesTab .abp-shelf-fav .abp-card') && arrows('.abp-shelf-fav'));
        // A favourite changed there: the Favorites row is drawn again, and so are the home rows behind the tab, where
        // they measure as empty; those are measured again once the Home tab shows.
        routes['Audiobooks/Books'] = [multi.Book, single.Book, artemis];
        routes['Audiobooks/Home'].ContinueListening = [artemis, single.Book];
        doc.querySelector('.abp-shelf-fav .abp-card[data-book="book1"] [data-card-act="favorite"]').click();
        await wait(400);
        check('row arrows: ... and after it is drawn again', doc.querySelectorAll('.abp-shelf-fav .abp-card').length === 3 && arrows('.abp-shelf-fav'));
        check('row arrows: a home row drawn again behind the Favorites tab', !!doc.querySelector('.abp-shelf-cl .abp-card[data-book="book7"]'));
        await showTab('homeTab');
        check('row arrows: ... shows them once the Home tab shows', arrows('.abp-shelf-cl'));
        // The window resized while the Favorites tab shows (a video gone full screen, say): the home rows, measured
        // then by the resize, aren't laid out; they keep their arrows, or get them back once the Home tab shows.
        await showTab('favoritesTab');
        w.dispatchEvent(new w.Event('resize'));
        await showTab('homeTab');
        check('row arrows: a resize while the Home tab doesn\'t show leaves its rows their arrows', arrows('.abp-shelf-cl') && arrows('.abp-shelf-ra'));
        // A row that shows by its classes and has no width all the same (hidden by a theme's CSS, say) is measured
        // once, not at each second from then on.
        const cl = doc.querySelector('.abp-shelf-cl');
        let reads = 0;
        Object.defineProperty(cl.querySelector('.abp-scroller'), 'clientWidth', { get() { reads++; return 0; }, configurable: true });
        w.dispatchEvent(new w.Event('resize'));
        const atResize = reads;
        await wait(5000);
        check('row arrows: a row with no width where it should show is measured once more, not each second', atResize === 1 && reads === 2, { atResize, reads });
        delete cl.querySelector('.abp-scroller').clientWidth;
        w.dispatchEvent(new w.Event('resize'));
        // The same under a page of DogEar's over home (a book's page, the book marked played there): the row is drawn
        // again where it measures as empty, and is measured once the page closes.
        doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"] .cardText-first').click();
        await wait(150);
        routes['Audiobooks/Home'].ContinueListening = [single.Book, artemis];
        doc.querySelector('.abp-book [data-act="played"]').click();
        await wait(400);
        check('row arrows: a home row drawn again under a book\'s page', doc.documentElement.classList.contains('abp-cover') && doc.querySelector('.abp-shelf-cl .abp-card').getAttribute('data-book') === 'book1');
        w.history.back();
        await wait(1300);
        check('row arrows: ... shows them once that page is closed', !doc.querySelector('.abp-book') && arrows('.abp-shelf-cl'));
        w.close();
    }

    // ---------------- a row drawn again stays where it was scrolled, and what had the focus in it has it again
    // (dogear-row-redraw-resets-scroll): while anything plays Continue Listening is drawn again about every 30 s, as
    // its cards carry the progress. TV layout (the card is the button a remote moves to), then a mouse layout.
    for (const tv of [true, false]) {
        const subs = [];
        const { w, doc, routes } = await setup('#/home', { __htmlClass: tv ? 'layout-tv' : '', __api: () => ({ subscribe: (types, fn) => { subs.push(fn); return () => {}; } }) });
        await wait(900);
        const name = 'row redraw (' + (tv ? 'TV' : 'mouse') + '): ';
        const cl = doc.querySelector('.abp-shelf-cl');
        const heard = percent => { routes['Audiobooks/Home'].ContinueListening[0].Progress.Percent = percent; };
        const redraw = async () => { subs.forEach(fn => fn({ MessageType: 'UserDataChanged', Data: {} })); await wait(31000); };
        const focused = () => doc.activeElement;
        const firstRow = cl.querySelector('.abp-scroller');
        firstRow.scrollLeft = 640;
        const pressed = tv ? '.abp-card[data-book="book9"]' : '.abp-card[data-book="book9"] [data-card-act="favorite"]';
        cl.querySelector(pressed).focus();
        heard(41.25);
        await redraw();
        const row = cl.querySelector('.abp-scroller');
        check(name + 'the row was drawn again', row !== firstRow && /41\.25%/.test(cl.innerHTML));
        check(name + 'it is scrolled as far as before', row.scrollLeft === 640, row.scrollLeft);
        check(name + 'the same book\'s card (or its button) has the focus again', focused() === cl.querySelector(pressed) && focused().isConnected, focused().outerHTML.slice(0, 120));
        // The focused card's book gone from the row (finished on another device): the card now in its place.
        routes['Audiobooks/Home'].ContinueListening.pop();
        await redraw();
        check(name + 'its book gone from the row: the card now in its place has the focus', !cl.querySelector('[data-book="book9"]') && focused().closest('.abp-card') === cl.querySelector('.abp-card[data-book="book1"]'), focused().outerHTML.slice(0, 120));
        // A card's menu open (a long press) while the row is drawn again: closed, the focus is on that book's new card.
        if (tv) {
            const card = () => cl.querySelector('.abp-card[data-book="book1"]');
            const old = card();
            old.focus();
            old.dispatchEvent(new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
            await wait(50);
            heard(41.5);
            await redraw();
            const open = !!doc.querySelector('.abp-menu') && card() !== old;
            w.history.back();
            await wait(250);
            check(name + 'a card\'s menu closed after the row was drawn again under it: the book\'s new card has the focus', open && !doc.querySelector('.abp-menu') && focused() === card(), focused().outerHTML.slice(0, 120));
        }
        // The row's title, and focus outside the row: the first has it again, the second is left alone.
        cl.querySelector('[data-act="browse"]').focus();
        heard(42.5);
        await redraw();
        check(name + 'the row\'s title has the focus again', /42\.5%/.test(cl.innerHTML) && focused() === cl.querySelector('[data-act="browse"]'));
        const other = doc.querySelector('.abp-shelf-ra ' + (tv ? '.abp-card' : '[data-card-act="play"]'));
        other.focus();
        heard(43.75);
        await redraw();
        check(name + 'focus in another row stays there', /43\.75%/.test(cl.innerHTML) && focused() === other);
        w.close();
    }

    // ---------------- TV layout: a menu or dialog of DogEar's takes the remote's focus as it opens and gives it back to
    // the button that opened it as it closes, as Jellyfin's do (dogear-tv-dialog-focus). In the other layouts the focus
    // is left alone.
    for (const tv of [true, false]) {
        const { w, doc } = await setup('#/home', { __htmlClass: tv ? 'layout-tv' : '' });
        await wait(900);
        const name = 'dialog focus (' + (tv ? 'TV' : 'mouse') + '): ';
        doc.querySelector('.abp-shelf .abp-card .cardText-first').click();
        await wait(150);
        const more = doc.querySelector('.abp-book [data-act="more"]');
        more.focus();
        more.click();
        await wait(50);
        const menu = doc.querySelector('.abp-menu');
        check(name + (tv ? 'an open menu\'s first item has the focus' : 'an open menu leaves the focus where it was'),
            tv ? doc.activeElement === menu.querySelector('.actionSheetMenuItem') : doc.activeElement === more, doc.activeElement.outerHTML.slice(0, 100));
        w.history.back();
        await wait(250);
        check(name + 'closed with Back: the button that opened it has the focus', !doc.querySelector('.abp-menu') && doc.activeElement === more, doc.activeElement.outerHTML.slice(0, 100));
        // A pick that opens a dialog (Edit metadata): the dialog takes the focus in turn, past its header's Back, and
        // gives it back to the menu's button.
        more.click();
        await wait(50);
        await pick(doc, 'edit');
        await wait(400);
        const form = doc.querySelector('.abp-dialog.formDialog');
        check(name + 'a pick opens a form', !!form && !doc.querySelector('.abp-menu'));
        if (tv) {
            check(name + 'the form has the focus, on its first control after Back', form.contains(doc.activeElement) && !doc.activeElement.classList.contains('btnCancel'), doc.activeElement.outerHTML.slice(0, 100));
        }
        form.querySelector('.btnCancel').click();
        await wait(250);
        check(name + 'the form closed: the menu\'s button has the focus again', !doc.querySelector('.abp-dialog.formDialog') && doc.activeElement === more, doc.activeElement.outerHTML.slice(0, 100));
        w.close();
    }

    // jellyfin-web's inputManager (inputManager.js 12.4, 24-28 and 54-118): a TV remote's Back, whichever its key, and a
    // remote control's come to handleCommand('back'), which tells the listeners and, unless one takes it, goes back or,
    // on home, leaves the app (exits, here).
    const inputManager = () => {
        const im = { listeners: 0, exits: 0,
            on(scope, fn) { im.listeners++; scope.addEventListener('command', fn); },
            back(w) {
                const at = w.document.activeElement;
                if (!im.listeners || at.dispatchEvent(new w.CustomEvent('command', { detail: { command: 'back' }, bubbles: true, cancelable: true }))) im.exits++;
            } };
        return im;
    };

    // ---------------- a TV remote's Back (dogear-tv-remote-gaps) closes DogEar's top page or dialog, as Escape does:
    // jellyfin-web, told nothing, left the app, home being under the page
    {
        const im = inputManager(), { w, doc } = await setup('#/home', { __htmlClass: 'layout-tv', __deps: { inputManager: im } });
        const back = async () => { im.back(w); await wait(250); };
        const now = () => ({ pages: doc.querySelectorAll('.abp-page').length, menu: !!doc.querySelector('.abp-menu'), exits: im.exits });
        await wait(900);
        doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"]').click();
        await wait(300);
        doc.querySelector('.abp-book [data-act="more"]').click();
        await wait(50);
        await back();
        check('TV Back: closes the menu alone', now().pages === 1 && !now().menu && now().exits === 0, now());
        await back();
        check('TV Back: closes the page, Jellyfin stays', now().pages === 0 && now().exits === 0, now());
        await back();
        check('TV Back: with nothing of DogEar\'s open it is jellyfin-web\'s', now().exits === 1, now());
        check('TV Back: listened for once', im.listeners === 1, im.listeners);
        w.close();
    }

    // ---------------- ... Back in a field typed in leaves the field, as Escape does, for the dialog's own Back button: a
    // remote with the focus on nothing goes to the page's header
    for (const tv of [true, false]) {
        const im = inputManager(), { w, doc } = await setup('#/home', { __htmlClass: tv ? 'layout-tv' : '', __deps: { inputManager: im } });
        const name = 'Back in a field typed in (' + (tv ? 'TV' : 'mouse') + '): ';
        await wait(900);
        doc.querySelector('.abp-shelf .abp-card .cardText-first').click();
        await wait(300);
        doc.querySelector('.abp-book [data-act="more"]').click();
        await wait(50);
        await pick(doc, 'edit');
        await wait(400);
        const form = doc.querySelector('.abp-dialog.formDialog'), field = form.querySelector('input[type="text"], input:not([type])');
        field.focus();
        field.value += ' x';
        im.back(w);
        await wait(250);
        check(name + 'the form stays, the focus out of the field', form.isConnected && doc.activeElement === (tv ? form.querySelector('.btnCancel') : doc.body), doc.activeElement.outerHTML.slice(0, 100));
        w.close();
    }

    // ---------------- TV layout: a page of DogEar's takes the remote's focus once it has drawn, and gives it back to what
    // opened it as it closes (dogear-tv-remote-gaps). In the other layouts the focus is left alone.
    for (const tv of [true, false]) {
        const { w, doc, routes } = await setup('#/home', { __htmlClass: tv ? 'layout-tv' : '', 'Audiobooks/Stats': { Days: [{ Date: '2026-12-23', Seconds: 60 }] },
            'Audiobooks/Home': { ContinueListening: [], RecentlyAdded: [multi.Book, Object.assign({}, single.Book)], Sections: DEFAULT_SECTIONS } });
        await wait(900);
        const name = 'page focus (' + (tv ? 'TV' : 'mouse') + '): ';
        const on = () => doc.activeElement.outerHTML.slice(0, 120);
        const back = async () => { w.history.back(); await wait(250); };
        const press = async n => { n.focus(); n.click(); await wait(300); };
        const card = doc.querySelector('.abp-shelf-ra .abp-card' + (tv ? '' : ' [data-card-act="play"]'));
        if (!tv) {
            card.focus();
            card.closest('.abp-card').querySelector('.cardText-first').click();
            await wait(300);
            check(name + 'a page opened doesn\'t take the focus', !!doc.querySelector('.abp-book .btnPlay') && doc.activeElement === card, on());
            w.close();
            continue;
        }
        await press(card);
        const page = doc.querySelector('.abp-book');
        check(name + 'a book page opened: its Play button has it', doc.activeElement === page.querySelector('.btnPlay'), on());
        // A page over it, then Back.
        const series = page.querySelector('[data-act="series"]');
        await press(series);
        check(name + 'the series page over it: its Play button has it', doc.activeElement === doc.querySelector('.abp-series .btnPlay'), on());
        await back();
        check(name + 'closed: what opened it has it, in the page before', doc.activeElement.getAttribute('data-act') === 'series' && page.contains(doc.activeElement), on());
        await back();
        check(name + 'the book page closed: its card on home has it', doc.activeElement === card, on());
        // Focus moved on by the listener before the page has drawn: left there.
        const header = doc.body.appendChild(doc.createElement('button'));
        card.focus();
        card.click();
        header.focus();
        await wait(300);
        check(name + 'the header\'s button focused before the page has drawn keeps it', !!doc.querySelector('.abp-book') && doc.activeElement === header, on());
        header.remove();
        await back();
        // The card gone from its row meanwhile (the book finished from its page): the row's first control.
        await press(card);
        routes['Audiobooks/Home'].RecentlyAdded.shift();
        await press(doc.querySelector('.abp-book [data-act="favorite"]'));
        await wait(500);
        await back();
        const ra = doc.querySelector('.abp-shelf-ra');
        check(name + 'the card gone from its row meanwhile: the row has it', !ra.querySelector('[data-book="book2"]') && ra.contains(doc.activeElement), on());
        // The library page: its first card. The listening stats: a day of the chart.
        await press(ra.querySelector('[data-act="browse"]'));
        const browser = doc.querySelector('.abp-browser');
        check(name + 'the library page opened: its first card has it', doc.activeElement === browser.querySelector('.abp-card'), on());
        await press(browser.querySelector('[data-act="stats"]'));
        check(name + 'the stats page opened: its first control has it', !!doc.activeElement.closest('.abp-stats'), on());
        await back();
        check(name + 'the stats page closed: the button that opened it has it', doc.activeElement === browser.querySelector('[data-act="stats"]'), on());
        w.close();
    }

    // ---------------- ... the player on Now Playing: its Play button
    {
        const { w, doc } = await setup('#/home', { __htmlClass: 'layout-tv' });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        check('page focus (TV): the player opened: its Play button has it', doc.activeElement === doc.querySelector('.abp-player .btnPlayPause'), doc.activeElement.outerHTML.slice(0, 100));
        w.close();
    }

    // ---------------- a page drawn again keeps the focus where it was (dogear-tv-remote-gaps): the library page (the same
    // book in two groups: the same one of them, and a group's title) and the series page
    {
        const { w, doc } = await setup('#/home', { __htmlClass: 'layout-tv' });
        await wait(900);
        const on = () => doc.activeElement.outerHTML.slice(0, 120);
        const press = async n => { n.focus(); n.click(); await wait(300); };
        // Focused, the page drawn again by a change to a book (its menu's Favorite), and the same thing is asked for.
        const redrawn = async (what, find) => {
            const was = find();
            was.focus();
            await changeABook();
            check('page drawn again: ' + what + ' keeps the focus', !was.isConnected && doc.activeElement === find(), { redrawn: !was.isConnected, on: on() });
        };
        const changeABook = async () => {
            const at = doc.activeElement;
            const card = doc.querySelector('.abp-page:not(.hide) .abp-card');
            card.dispatchEvent(new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
            at.focus();
            await wait(50);
            await pick(doc, 'favorite');
            await wait(600);
        };
        await press(doc.querySelector('.abp-shelf-ra [data-act="browse"]'));
        const browser = doc.querySelector('.abp-browser');
        await redrawn('a card of the library page', () => [...browser.querySelectorAll('.abp-card')].pop());
        await redrawn('a group\'s title of the library page', () => [...browser.querySelectorAll('.abp-group-title')].pop());
        // Nothing left to show, from the focused card's own redraw (its search typed before): the toolbar has it.
        browser.querySelector('.abp-filter').value = 'no such book';
        browser.querySelector('.abp-filter').dispatchEvent(new w.Event('input', { bubbles: true }));
        browser.querySelector('.abp-card').focus();
        await wait(400);
        check('page drawn again: the library page with nothing to show: its toolbar has the focus', !browser.querySelector('.abp-card') && !!doc.activeElement.closest('.abp-toolbar'), on());
        browser.querySelector('.abp-filter').value = '';
        browser.querySelector('.abp-filter').dispatchEvent(new w.Event('input', { bubbles: true }));
        await wait(400);
        await press(browser.querySelector('.abp-card[data-book="book2"]'));
        await press(doc.querySelector('.abp-book [data-act="series"]'));
        await redrawn('a card of the series page', () => [...doc.querySelectorAll('.abp-series .abp-card')].pop());
        await redrawn('the series page\'s Play button', () => doc.querySelector('.abp-series .btnPlay'));
        w.close();
    }

    // ---------------- ... where the remote is when what it was on is gone, or the page was opened again by Back (the
    // review of dogear-tv-remote-gaps): never on nothing, and where the listener was, as jellyfin-web's TV layout scrolls
    // to what takes the focus (scrollManager.js 12.4, 581-588)
    {
        const shelf = [Object.assign({}, single.Book)];
        const { w, doc, routes } = await setup('#/home', { __htmlClass: 'layout-tv',
            'Audiobooks/Home': { ContinueListening: shelf, RecentlyAdded: [multi.Book], Sections: DEFAULT_SECTIONS } });
        const on = () => doc.activeElement.outerHTML.slice(0, 120);
        const back = async () => { w.history.back(); await wait(300); };
        const press = async n => { n.focus(); n.click(); await wait(300); };
        const top = () => doc.querySelector('.abp-page:not(.hide)');
        await wait(900);
        // Home, the library, a book, then a page of Jellyfin's; Back opens both again.
        const title = doc.querySelector('.abp-shelf-ra [data-act="browse"]');
        await press(title);
        await press(top().querySelector('.abp-card[data-book="book2"]'));
        top().querySelector('[data-chapter="1"]').focus();
        w.location.hash = '#/details?id=person1&serverId=s';
        await wait(300);
        check('page focus (TV, opened again): away on Jellyfin\'s page', !top());
        await back();
        check('page focus (TV, opened again): the book page has it where the listener was, not on Play', top().matches('.abp-book') && doc.activeElement === top().querySelector('[data-chapter="1"]'), on());
        await back();
        check('page focus (TV, opened again): closed: the card in the library under it', top().matches('.abp-browser') && doc.activeElement === top().querySelector('.abp-card[data-book="book2"]'), on());
        await back();
        check('page focus (TV, opened again): closed: what opened the library on home', !top() && doc.activeElement === doc.querySelector('.abp-shelf-ra [data-act="browse"]'), on());
        // The only book of a row finished from its page.
        await press(doc.querySelector('.abp-shelf-cl .abp-card'));
        shelf.pop();
        await press(top().querySelector('[data-act="favorite"]'));
        await wait(600);
        await back();
        check('page focus (TV): its row empty now: another row of DogEar\'s has it', !doc.querySelector('.abp-shelf-cl .abp-card') && !!doc.activeElement.closest('.abp-shelf-ra'), on());
        w.close();
    }
    {
        const books = [1, 2, 3, 4].map(i => Object.assign({}, single.Book, { Id: 'fav' + i, Title: 'Book ' + i, Author: 'A\nB', IsFavorite: true }));
        const { w, doc } = await setup('#/home', { __htmlClass: 'layout-tv', 'Audiobooks/Books': books });
        const on = () => doc.activeElement.outerHTML.slice(0, 120);
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(300);
        const browser = doc.querySelector('.abp-browser'), cards = () => [...browser.querySelectorAll('.abp-card')].map(c => c.getAttribute('data-book')).join(' ');
        // The third of four leaves the filter (its favorite taken off): the card now in its place, not the first.
        browser.querySelector('.abp-card[data-book="fav3"]').focus();
        books.splice(2, 1);
        const change = async () => {
            const at = doc.activeElement;
            browser.querySelector('.abp-card').dispatchEvent(new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
            at.focus();
            await wait(50);
            await pick(doc, 'favorite');
            await wait(600);
        };
        await change();
        check('page drawn again: the focused card gone: the card now in its place has the focus', cards() === 'fav1 fav2 fav4' && doc.activeElement === browser.querySelector('[data-book="fav4"]'), cards() + ' ' + on());
        // A group whose name has a line break (a tag's): a key with one, unescaped, threw and nothing was drawn again.
        browser.querySelector('.abp-group-title').focus();
        books.pop();
        await change();
        check('page drawn again: a focused group with a line break in its name', cards() === 'fav1 fav2' && doc.activeElement === browser.querySelector('.abp-group-title'), cards() + ' ' + on());
        w.close();
    }
    {
        const detail = JSON.parse(JSON.stringify(single));
        detail.Bookmarks = [1, 2, 3].map(i => ({ Id: 'bm' + i, Name: 'Mark ' + i, BookPositionTicks: i * MIN, PositionTicks: i * MIN, FileIndex: 0 }));
        const { w, doc } = await setup('#/home', { __htmlClass: 'layout-tv', 'Audiobooks/Books/book1': detail });
        await wait(900);
        doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"]').click();
        await wait(300);
        const del = id => doc.querySelector('.abp-book [data-bm="' + id + '"] .abp-bm-del'), was = del('bm2');
        was.focus();
        detail.Bookmarks.splice(1, 1);
        was.click();
        await wait(600);
        check('page drawn again: a bookmark deleted: the focus stays among the bookmarks', !del('bm2') && !!doc.activeElement.closest('[data-bm="bm3"]'), doc.activeElement.outerHTML.slice(0, 120));
        w.close();
    }
    {
        const { w, doc } = await setup('#/home', { __htmlClass: 'layout-tv' });
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        const header = doc.body.appendChild(doc.createElement('button')); // Jellyfin's, over the player too
        header.focus();
        await openQueue(w);
        header.focus();
        // The player built again, as for another book or device.
        const play = doc.querySelector('.abp-player .btnPlayPause');
        doc.documentElement.classList.add('layout-mobile');
        playTo(w, a, 10 * 60 + 5);
        await wait(1300);
        check('page focus (TV): the player built again leaves the focus on Jellyfin\'s header', !play.isConnected && doc.activeElement === header, doc.activeElement.outerHTML.slice(0, 120));
        w.close();
    }

    // ---------------- ... and the rarer ways there (the review's second round)
    {
        const row = ['a', 'b', 'c'].map(i => Object.assign({}, single.Book, { Id: 'row' + i, Title: 'Row ' + i }));
        const { w, doc } = await setup('#/home', { __htmlClass: 'layout-tv', 'Audiobooks/Books/rowb': single, 'Audiobooks/Books/book2': Object.assign({}, multi, { Overview: 'Long.' }), 'Audiobooks/Home': { ContinueListening: row, RecentlyAdded: [multi.Book], Sections: DEFAULT_SECTIONS } });
        const on = () => doc.activeElement.outerHTML.slice(0, 120);
        const back = async (ms) => { w.history.back(); await wait(ms || 300); };
        const press = async n => { n.focus(); n.click(); await wait(300); };
        const away = async () => { w.location.hash = '#/details?id=person1&serverId=s'; await wait(300); };
        const top = () => doc.querySelector('.abp-page:not(.hide)'), book2 = () => top().querySelector('.abp-card[data-book="book2"]');
        const header = doc.body.appendChild(doc.createElement('button')); // Jellyfin's header, over DogEar's pages too
        await wait(900);
        await press(doc.querySelector('.abp-shelf-ra [data-act="browse"]'));
        await press(book2());
        header.focus();
        await back();
        check('page focus (TV): closed with the header\'s Back: what opened it has the focus', doc.activeElement === book2(), on());
        await press(book2());
        header.focus();
        await away();
        header.blur();
        await back();
        check('page focus (TV): opened again, left from the header: the focus is in the page', top().contains(doc.activeElement), on());
        // Show more is drawn hidden: nothing to go back to at once.
        const more = top().querySelector('[data-act="overview"]');
        if (more) {
            more.classList.remove('hide');
            more.focus();
        }
        await away();
        await back();
        check('page focus (TV): opened again, left from what isn\'t shown yet: the focus on what shows', !!more && top().contains(doc.activeElement) && !doc.activeElement.closest('.hide'), on());
        // Back twice, the second before the library's books have come again.
        const get = w.ApiClient.getJSON;
        await away();
        w.ApiClient.getJSON = url => (/\/Audiobooks\/Books(\?|$)/.test(url) ? new Promise(resolve => setTimeout(resolve, 600)).then(() => get(url)) : get(url));
        await back(100);
        await back(1500);
        check('page focus (TV): Back twice before the library has drawn: the card there has the focus', top().matches('.abp-browser') && doc.activeElement === book2(), on());
        w.ApiClient.getJSON = get;
        await back();
        // A row that fits, its arrows disabled: they aren't controls a remote can be on, before or after it is drawn again.
        const cl = doc.querySelector('.abp-shelf-cl');
        cl.querySelectorAll('[data-scroll]').forEach(b => { b.disabled = true; });
        await press(cl.querySelector('[data-book="rowb"]'));
        row.splice(1, 1);
        await press(top().querySelector('[data-act="favorite"]'));
        await wait(600);
        await back();
        check('page focus (TV): its card gone from a row whose arrows were disabled: the card now in its place', !cl.querySelector('[data-book="rowb"]') && doc.activeElement === cl.querySelector('[data-book="rowc"]'), on());
        w.close();
    }

    // ---------------- ... a page opened from Jellyfin's own page of a book, opened again and closed: that page has it
    {
        const { w, doc } = await setup('#/details?id=detailitem&serverId=s', { __htmlClass: 'layout-tv', __cfg: { OpenLibrariesInBrowser: false } });
        await wait(900);
        doc.querySelector('.page:not(.itemDetailPage)').classList.add('hide'); // as Jellyfin has the page left
        const button = [...doc.querySelectorAll('.itemDetailPage .abp-detail-btn')].pop();
        button.focus();
        button.click();
        await wait(300);
        const opened = !!doc.querySelector('.abp-book');
        w.location.hash = '#/details?id=person1&serverId=s';
        await wait(300);
        w.history.back();
        await wait(300);
        const again = !!doc.querySelector('.abp-book');
        w.history.back();
        await wait(300);
        check('page focus (TV): over Jellyfin\'s own page of the book, opened again and closed: that page has the focus', opened && again && !doc.querySelector('.abp-book') && !!doc.activeElement.closest('.itemDetailPage'),
            { opened, again, on: doc.activeElement.outerHTML.slice(0, 120) });
        w.close();
    }

    // ---------------- ... the player closed and opened again by itself under an open menu (its book's details lost, then
    // found): the menu keeps the focus, and closed gives it to the same button of the new player
    {
        const { w, doc } = await setup('#/home', { __htmlClass: 'layout-tv', __items: { lost1: { Id: 'lost1', Type: 'AudioBook', MediaType: 'Audio', Name: 'Lost' } } });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        const first = doc.querySelector('.abp-player'), sleepButton = () => doc.querySelector('.abp-player [data-act="sleep"]');
        sleepButton().focus();
        sleepButton().click();
        await wait(100);
        const menu = doc.querySelector('.abp-menu');
        await w.__t.pm.play({ items: [w.__t.itemFor('lost1')], startIndex: 0 });
        await wait(1500);
        const dropped = !first.isConnected;
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1500);
        const anew = sleepButton() && !first.isConnected;
        check('page focus (TV): the player opened anew under a menu: the menu keeps the focus', dropped && !!anew && menu.isConnected && menu.contains(doc.activeElement), { dropped, anew: !!anew, menu: menu.isConnected, on: doc.activeElement.outerHTML.slice(0, 120) });
        w.history.back();
        await wait(300);
        check('page focus (TV): ... closed, the same button of the new player has it', doc.activeElement === sleepButton(), doc.activeElement.outerHTML.slice(0, 120));
        w.close();
    }

    // ---------------- ... back to the player from a page opened over it, and a dialog whose opener has nothing to go back to
    {
        const row = ['a', 'b'].map(i => Object.assign({}, single.Book, { Id: 'row' + i, Title: 'Row ' + i }));
        const { w, doc } = await setup('#/home', { __htmlClass: 'layout-tv', 'Audiobooks/Home': { ContinueListening: row, RecentlyAdded: [], Sections: DEFAULT_SECTIONS } });
        const on = () => doc.activeElement.outerHTML.slice(0, 120);
        const back = async () => { w.history.back(); await wait(300); };
        await wait(900);
        // Home: the card its menu opened from goes, with its row, while the menu is open.
        const card = doc.querySelector('.abp-shelf-cl [data-book="rowb"]');
        card.focus();
        card.dispatchEvent(new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        await wait(100);
        const menu = !!doc.querySelector('.abp-menu');
        doc.querySelector('.abp-shelf-cl').remove();
        await back();
        check('page focus (TV): a menu on home whose row is gone: the page has the focus', menu && !doc.querySelector('.abp-menu.opened') && !!doc.activeElement.closest('.page') && !doc.activeElement.closest('.abp-dialog'), on());
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        const title = () => doc.querySelector('.abp-player [data-act="info"]');
        title().focus();
        title().click();
        await wait(300);
        const over = !!doc.querySelector('.abp-book:not(.hide)');
        await back();
        check('page focus (TV): back to the player: what opened the page over it has the focus', over && !!title() && doc.activeElement === title(), { over, on: on() });
        // A menu opened with nothing in focus.
        doc.activeElement.blur();
        doc.querySelector('.abp-player [data-act="sleep"]').click();
        await wait(100);
        await back();
        check('page focus (TV): a menu opened with nothing in focus, closed: the page has it', !!doc.activeElement.closest('.abp-player'), on());
        w.close();
    }

    // ---------------- ... and the review's third round: a long description, a library that didn't load, the player under
    // a page opened again
    {
        const people = ['p1', 'p2', 'p3'].map(i => ({ Id: i, Name: 'Person ' + i, Role: 'Narrator' }));
        const { w, doc } = await setup('#/home', { __htmlClass: 'layout-tv', __items: { lost1: { Id: 'lost1', Type: 'AudioBook', MediaType: 'Audio', Name: 'Lost' } }, 'Audiobooks/Books/book2': Object.assign({}, multi, { Overview: 'Long.', People: people }),
            'Audiobooks/Home': { ContinueListening: [], RecentlyAdded: [multi.Book], Sections: DEFAULT_SECTIONS } });
        Object.defineProperty(w.HTMLElement.prototype, 'scrollHeight', { configurable: true, get() { return this.classList.contains('overview') ? 500 : 0; } });
        let y = 0;
        Object.defineProperty(w, 'scrollY', { configurable: true, get: () => y });
        w.scrollTo = (x, to) => { y = to; };
        const on = () => doc.activeElement.outerHTML.slice(0, 160);
        const back = async () => { w.history.back(); await wait(300); };
        const press = async n => { n.focus(); n.click(); await wait(300); };
        const away = async () => { w.location.hash = '#/details?id=person1&serverId=s'; await wait(300); };
        const top = () => doc.querySelector('.abp-page:not(.hide)');
        await wait(900);
        await press(doc.querySelector('.abp-shelf-ra .abp-card'));
        const person = () => [...top().querySelectorAll('a')].filter(a => /Person p2/.test(a.textContent) && !a.closest('.hide'))[0];
        const more = !top().querySelector('.overview-expand').classList.contains('hide');
        person().focus();
        await away();
        await back();
        check('page focus (TV): a long description, its Show more hidden as drawn: the same person has the focus', more && doc.activeElement === person(), { more, on: on() });
        await back();
        const get = w.ApiClient.getJSON;
        const failing = url => (/\/Audiobooks\/Books(\?|$)/.test(url) ? Promise.reject(Object.assign(new Error('500'), { status: 500 })) : get(url));
        w.ApiClient.getJSON = failing;
        await press(doc.querySelector('.abp-shelf-ra [data-act="browse"]'));
        check('page focus (TV): a library that didn\'t load: a control of its has the focus', !!top().querySelector('.abp-empty') && top().contains(doc.activeElement), on());
        const stats = () => top().querySelector('[data-act="stats"]');
        await press(stats());
        await back();
        check('page focus (TV): ... back to it: what opened the page over it has the focus', !!stats() && doc.activeElement === stats(), on());
        w.ApiClient.getJSON = get;
        await back();
        // Opened again while the server doesn't answer: the card the focus was on is kept for the next time.
        await press(doc.querySelector('.abp-shelf-ra [data-act="browse"]'));
        const card = () => top().querySelector('.abp-card[data-book="book2"]');
        card().focus();
        await away();
        w.ApiClient.getJSON = failing;
        await back();
        const first = !!top().querySelector('.abp-empty') && top().contains(doc.activeElement);
        w.ApiClient.getJSON = get;
        await away();
        await back();
        check('page focus (TV): a library opened again that didn\'t load, then did: the card has the focus again', first && !!card() && doc.activeElement === card(), { first, on: on() });
        // The same from a toolbar button, there without the books too: it has the focus at once.
        stats().focus();
        await away();
        w.ApiClient.getJSON = failing;
        await back();
        check('page focus (TV): a library opened again that didn\'t load: the toolbar button that had the focus has it', !!top().querySelector('.abp-empty') && doc.activeElement === stats(), on());
        await back();
        // A new library whose answer fails under a page opened from it: what had the focus last is noted, not that opener.
        w.ApiClient.getJSON = url => (/\/Audiobooks\/Books(\?|$)/.test(url) ? new Promise(resolve => setTimeout(resolve, 600)).then(() => failing(url)) : get(url));
        await press(doc.querySelector('.abp-shelf-ra [data-act="browse"]'));
        await press(stats());
        await wait(900);
        await back();
        const other = () => [...top().querySelectorAll('.abp-tool')].filter(b => b.dataset.act && b !== stats())[0];
        other().focus();
        w.ApiClient.getJSON = get;
        await away();
        await back();
        check('page focus (TV): a new library that didn\'t load under another page: the control focused last has the focus', !!card() && doc.activeElement === other(), on());
        await back();
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        await press(doc.querySelector('.abp-player [data-act="info"]'));
        const player1 = doc.querySelector('.abp-player');
        await w.__t.pm.play({ items: [w.__t.itemFor('lost1')], startIndex: 0 }); // the player closes, then opens anew under the page
        await wait(1500);
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1500);
        const again = !!top() && top().matches('.abp-book') && !!doc.querySelector('.abp-player.hide') && !player1.isConnected;
        y = 500;
        w.HTMLElement.prototype.getBoundingClientRect = function () { return { top: (this.matches('.btnPlayPause') ? 100 : 900) - y, left: 0, width: 0, height: 0 }; };
        await back();
        check('page focus (TV): back to a player built under a page scrolled down: Play has the focus', again && doc.activeElement === doc.querySelector('.abp-player .btnPlayPause'), { again, on: on() });
        w.close();
    }

    // ---------------- TV layout: Jellyfin's favorites sections have a plain title, no link (favorites.js 12.4, 291-292):
    // the Audiobooks row still goes after Books (dogear-tv-remote-gaps)
    {
        const { w, doc } = await setup('#/home?tab=1', { __htmlClass: 'layout-tv' });
        await wait(600);
        const home = doc.createElement('div');
        home.className = 'homePage';
        home.innerHTML = '<div class="tabContent" id="favoritesTab" data-index="1"><div class="sections">' + ['Movies', 'Songs', 'Books', 'Channels'].map(n =>
            '<div class="verticalSection hide"><div class="sectionTitleContainer sectionTitleContainer-cards padded-left"><h2 class="sectionTitle sectionTitle-cards">' + n + '</h2></div></div>').join('') + '</div></div>';
        doc.body.appendChild(home);
        await wait(300);
        const row = doc.querySelector('#favoritesTab .abp-shelf-fav');
        check('favorites (TV): placed right after Jellyfin\'s Books row', !!row && row.previousElementSibling.textContent === 'Books' && row.nextElementSibling.textContent === 'Channels', row && row.previousElementSibling.textContent);
        w.close();
    }

    // ---------------- the player's slider (dogear-slider-drag-stuck): a drag let go where it began sends no 'change', and
    // the slider then stood still; and a drag let go after the book has played on into the next chapter seeks in the
    // chapter the drag began in, the one the slider shows
    {
        const { w, doc, pm } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 5 * 60); // chapter 1 of three, 10:00 each
        await wait(1300);
        await openQueue(w);
        const slider = doc.querySelector('.abp-player input[type="range"]'), elapsed = () => doc.querySelector('.abp-player .abp-t-el').textContent;
        const fire = type => slider.dispatchEvent(new w.Event(type, { bubbles: true }));
        check('slider: follows the book, half way into chapter 1', slider.value === '500' && elapsed() === '5:00', slider.value + ' ' + elapsed());
        // Dragged to 8:00 and back to 5:00, then let go: 'input' at each move, no 'change'.
        slider.value = '800';
        fire('input');
        playTo(w, a, 6 * 60);
        await wait(1100);
        check('slider: stays where it is dragged while held', slider.value === '800' && elapsed() === '8:00', slider.value + ' ' + elapsed());
        slider.value = '500';
        fire('input');
        fire('pointerup');
        playTo(w, a, 7 * 60);
        await wait(1100);
        check('slider: let go where the drag began (no change event), it follows the book again', slider.value === '700' && elapsed() === '7:00' && pm.msSeeks.length === 0, slider.value + ' ' + elapsed());
        // A touch the browser takes over as a scroll, and focus lost while held: the same.
        for (const end of ['pointercancel', 'blur']) {
            playTo(w, a, 7 * 60);
            slider.value = '100';
            fire('input');
            fire(end);
            playTo(w, a, 7 * 60 + 6);
            await wait(1100);
            check('slider: a drag ended by ' + end + ' is let go too', slider.value === '710', slider.value);
        }
        // Let go off the slider (the pointer moved away while held): the release goes to what is under it.
        playTo(w, a, 7 * 60 + 6);
        slider.value = '100';
        fire('input');
        doc.body.dispatchEvent(new w.Event('pointerup', { bubbles: true }));
        playTo(w, a, 7 * 60 + 12);
        await wait(1100);
        check('slider: a drag let go off the slider is let go too', slider.value === '720', slider.value);
        // Held at 9:00 of chapter 1 while the book plays on into chapter 2 (at 10:00), then let go there.
        slider.value = '900';
        fire('input');
        playTo(w, a, 10 * 60 + 30);
        await wait(1100);
        check('slider: held, the time shown stays the dragged chapter\'s', slider.value === '900' && elapsed() === '9:00', slider.value + ' ' + elapsed());
        slider.value = '950';
        fire('input');
        fire('pointerup');
        fire('change');
        await wait(600);
        check('slider: let go after the book reached the next chapter: the seek is in the chapter the drag began in (9:30, not 19:30)',
            Math.abs(a.currentTime - 9.5 * 60) < 2, a.currentTime);
        w.close();
    }

    // ---------------- a refusal shows the server's reason (dogear-page-server-reasons, dogear-edit-reasons-dropped): a
    // chapter save, a cover, the edit dialog's fields, Identify's apply and Delete original files said only the page's
    // own words; and a refused chapter save loads the book again (the list edited may be an old one)
    {
        const { w, calls, doc, routes } = await setup('#/home');
        const answers = {}; // a path's end -> the refusal for its next request
        const ajax = w.ApiClient.ajax;
        w.ApiClient.ajax = req => {
            const key = Object.keys(answers).find(k => new RegExp(k + '$').test(req.url.split('?')[0]));
            if (!key) {
                return ajax(req);
            }
            const r = answers[key];
            delete answers[key];
            calls.push({ type: req.type, path: 'refused:' + key });
            return Promise.reject(r);
        };
        const toasts = () => [...doc.querySelectorAll('.toast')].map(t => t.textContent);
        const lastToast = () => toasts().pop();
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60, { paused: true });
        await wait(1300);
        await openQueue(w);
        const rename = async title => {
            doc.querySelector('.abp-player .abp-chapter-list [data-chapter-menu="2"]').click();
            await wait(50);
            await pick(doc, 'rename');
            await submitPrompt(doc, title);
        };
        const loads = () => calls.filter(c => c.type === 'GET' && c.path === 'Audiobooks/Books/book1').length;
        const stale = 'The chapters changed while these were edited: reload the book and edit them again';
        let before = loads();
        answers['/Chapters'] = refusal(400, stale);
        await rename('One');
        check('reasons: a refused chapter save shows the server\'s reason', lastToast() === stale, lastToast());
        check('reasons: ... and loads the book again', loads() > before, loads() - before);
        // Loaded while Jellyfin couldn't read the files' chapters: the list shown isn't the book's, and isn't saved over it.
        routes['Audiobooks/Books/book1'] = Object.assign({}, single, { ChaptersUnread: true });
        answers['/Chapters'] = refusal(400, stale);
        await rename('One');
        await wait(500);
        const saves = () => calls.filter(c => c.type === 'POST' && /\/Chapters$/.test(c.path)).length;
        const saved = saves();
        routes['Audiobooks/Books/book1'] = single;
        before = loads();
        await rename('Unread');
        check('chapters that couldn\'t be read: an edit isn\'t saved over the book\'s own, and the book is loaded again', saves() === saved && loads() > before
            && lastToast() === 'The chapters couldn\'t be read. Please try again.', { saves: saves() - saved, loads: loads() - before, toast: lastToast() });
        await wait(500);
        // The same as a JSON string (a server that formats text so), and answers that aren't a sentence for the
        // listener: a validation error's JSON, a proxy's page, Jellyfin's text for any failed request, no body.
        answers['/Chapters'] = refusal(400, JSON.stringify('Each file keeps at least one chapter.'));
        await rename('Two');
        check('reasons: a reason sent as a JSON string is shown as its text', lastToast() === 'Each file keeps at least one chapter.', lastToast());
        // DogEar's own JSON answer (a refused Combine's shape): its Message, whatever its length (a path in it).
        const long = 'Could not read the book\'s files: ' + '/media/audiobooks/a long folder name'.repeat(10);
        answers['/Chapters'] = refusal(400, JSON.stringify({ State: 'failed', Message: long }));
        await rename('Long');
        check('reasons: the Message of a JSON answer is shown whole, also past 300 characters', long.length > 300 && lastToast() === long, lastToast());
        // R4's 503 while DogEar holds its work or a change runs (DogEarControllerBase Unavailable, ToolsController):
        // always its { Message }, shown (dogear-delete-originals-message; found: the page's own words).
        const held = 'DogEar can\'t read its saved data just now; try again in a minute.';
        answers['/Chapters'] = refusal(503, JSON.stringify({ Message: held }));
        await rename('Held');
        check('reasons: a 503 with DogEar\'s Message is shown', lastToast() === held, lastToast());
        const own = [];
        for (const [status, body] of [[400, '{"type":"https://tools.ietf.org/html/rfc9110#section-15.5.1","title":"One or more validation errors occurred."}'], [502, '<html><body>Bad gateway</body></html>'],
            [500, 'Error processing request.'], [400, ''], [500, 'x'.repeat(400)]]) {
            answers['/Chapters'] = refusal(status, body);
            await rename('T' + own.length);
            own.push(lastToast());
        }
        check('reasons: an answer that isn\'t a sentence for the listener leaves the page\'s own words',
            own.join('|') === 'These chapters can\'t be saved|Could not save the chapters|Could not save the chapters|These chapters can\'t be saved|Could not save the chapters', own.join('|'));
        // Not DogEar's answer: a proxy's status with a short text, and JSON that is no sentence.
        const notOurs = [];
        for (const [status, body] of [[502, 'error code: 502'], [503, 'Service Unavailable'], [503, '<html><body>Service Unavailable</body></html>'], [400, 'true'], [400, '123'], [400, '["a"]']]) {
            answers['/Chapters'] = refusal(status, body);
            await rename('N' + notOurs.length);
            notOurs.push(lastToast());
        }
        check('reasons: a proxy\'s short text, a 503 that isn\'t DogEar\'s Message, and bare JSON leave the page\'s own words',
            notOurs.join('|') === 'Could not save the chapters|Could not save the chapters|Could not save the chapters|These chapters can\'t be saved|These chapters can\'t be saved|These chapters can\'t be saved', notOurs.join('|'));
        // A failure with no response at all (another script's wrapper, or the ApiClient rejecting with nothing): the
        // page's own words.
        answers['/Chapters'] = undefined;
        await rename('None');
        check('reasons: a failure with nothing in it leaves the page\'s own words', lastToast() === 'Could not save the chapters', lastToast());
        before = loads();
        answers['/Chapters'] = { status: 500 };
        await rename('Three');
        check('reasons: a failure that isn\'t a refusal (no 400) doesn\'t load the book again', lastToast() === 'Could not save the chapters' && loads() === before, lastToast() + ' ' + (loads() - before));

        // The edit dialog: the cover's reason after "Saved, but not the cover", the fields' in place of "Could not save changes".
        const openEditor = async () => {
            doc.querySelector('.abp-player [data-act="more"]').click();
            await wait(50);
            await pick(doc, 'edit');
            await wait(150);
            return [...doc.querySelectorAll('.abp-edit.formDialog form')].pop();
        };
        const form = await openEditor();
        const save = async () => { form.dispatchEvent(new w.Event('submit', { cancelable: true })); await wait(300); };
        form.querySelector('[name="coverUrl"]').value = 'ftp://example.org/c.jpg';
        answers['/ImageUrl'] = refusal(400, 'Enter an http(s) image address');
        await save();
        check('reasons: a refused cover shows the server\'s reason after the page\'s words', lastToast() === 'Saved, but not the cover: Enter an http(s) image address', lastToast());
        form.querySelector('[name="coverUrl"]').value = '';
        const disk = 'DogEar couldn\'t save the book\'s edits to disk (see the server log); they apply until the server restarts';
        answers['/Edit'] = refusal(500, disk);
        await save();
        check('reasons: the edit dialog\'s fields refused: the server\'s reason, the dialog still open with Save enabled',
            lastToast() === disk && !!form.isConnected && !form.querySelector('[type=submit]').disabled, lastToast());
        form.closest('.formDialog').querySelector('.btnCancel').click();
        await wait(300);
        w.close();
    }

    // ---------------- the edit dialog, a cover that saved and fields that didn't (dogear-edit-fields-fail-after-cover):
    // it said only "Could not save changes", the pages kept the old cover, and the next Save sent the cover again
    for (const kind of ['file', 'address']) {
        const { w, calls, doc } = await setup('#/home');
        await wait(900);
        await bookMenu(doc, 'edit');
        const form = doc.querySelector('.abp-edit.formDialog form'), cover = form.querySelector('[name="cover"]'), address = form.querySelector('[name="coverUrl"]');
        const uploads = [];
        w.fetch = (url, init) => { uploads.push(init.body); return w.Promise.resolve({ ok: true, status: 204 }); };
        w.URL.createObjectURL = () => 'blob:picked';
        w.URL.revokeObjectURL = () => {};
        const png = new w.File([new Uint8Array([0x89, 0x50, 0x4E, 0x47])], 'cover.png', { type: 'image/png' });
        if (kind === 'file') {
            Object.defineProperty(cover, 'files', { value: [png], configurable: true });
            cover.dispatchEvent(new w.Event('change'));
        } else {
            address.value = 'https://example.org/c.jpg';
        }
        const ajax = w.ApiClient.ajax;
        let refuse = true;
        w.ApiClient.ajax = req => (refuse && /\/Edit$/.test(req.url) ? Promise.reject({ status: 500 }) : ajax(req));
        const covers = () => uploads.length + calls.filter(c => c.path === 'Audiobooks/Books/book1/ImageUrl').length;
        const loads = () => calls.filter(c => c.type === 'GET' && c.path === 'Audiobooks/Home').length;
        const save = async () => {
            const before = new Set(doc.querySelectorAll('.toast'));
            form.dispatchEvent(new w.Event('submit', { cancelable: true }));
            await wait(400);
            return [...doc.querySelectorAll('.toast')].filter(t => !before.has(t)).map(t => t.textContent).join('|');
        };
        const name = 'edit, a cover ' + (kind === 'file' ? 'uploaded' : 'by address') + ' saved and the fields refused: ';
        const rows = loads();
        const said = await save();
        check(name + 'the dialog says so and stays open', said === 'Cover saved, but not the other changes' && covers() === 1 && form.isConnected && !form.querySelector('[type=submit]').disabled, said + ' ' + covers());
        check(name + 'the pages are drawn again, with the new cover', loads() > rows, loads() - rows);
        refuse = false;
        const saidAgain = await save();
        await wait(400);
        check(name + 'the next Save sends the fields alone, not the cover again', saidAgain === 'Saved' && covers() === 1 && !doc.querySelector('.abp-edit.formDialog'), saidAgain + ' ' + covers());
        w.close();
    }

    // ---------------- the edit dialog while a Save is on its way (dogear-cover-choice-during-save): the cover's file input
    // and address take nothing more (a cover picked then was shown, never sent, and the dialog closed saying Saved);
    // both take a choice again after a Save that leaves the dialog open
    {
        const { w, doc } = await setup('#/home');
        await wait(900);
        await bookMenu(doc, 'edit');
        const form = doc.querySelector('.abp-edit.formDialog form'), cover = form.querySelector('[name="cover"]'), address = form.querySelector('[name="coverUrl"]');
        const ajax = w.ApiClient.ajax;
        let answer;
        w.ApiClient.ajax = req => (/\/ImageUrl$/.test(req.url) ? new Promise((resolve, reject) => { answer = { resolve, reject }; }) : ajax(req));
        const state = () => [cover.disabled, address.disabled, form.querySelector('[type=submit]').disabled].join();
        // A browser takes the focus off a control as it is disabled (jsdom leaves it there): the address field's
        // setter does so here.
        const disabled = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'disabled');
        Object.defineProperty(address, 'disabled', { get() { return disabled.get.call(this); }, set(on) { if (on && doc.activeElement === this) { this.blur(); } disabled.set.call(this, on); }, configurable: true });
        address.value = 'https://example.org/c.jpg';
        address.focus(); // Enter in the address field submits the form
        form.dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(100);
        check('edit, a Save on its way: the cover\'s file input, its address and Save are disabled', state() === 'true,true,true' && doc.activeElement !== address, state());
        answer.reject({ status: 500 });
        await wait(300);
        check('edit, ... the cover not saved: all three enabled again', form.isConnected && state() === 'false,false,false', state());
        check('edit, ... and the address field, which had the focus, has it again', doc.activeElement === address, doc.activeElement.outerHTML.slice(0, 80));
        w.close();
    }

    // ---------------- the release review before 0.10.0.0 (round 1, audiobooks.js UI part and audiobooks.css)
    {
        // UI 1: the phone layout's full-height player is Jellyfin's mobile layout's alone: in the desktop or TV layout, a
        // narrow portrait window kept the inline chapter list out of reach (100dvh, overflow hidden).
        const css = fs.readFileSync(path.join(WEB, 'audiobooks.css'), 'utf8');
        const portrait = /@media all and \(orientation: portrait\) and \(max-width: 43em\) \{([\s\S]*?)\n\}/.exec(css);
        const sels = portrait ? [...portrait[1].matchAll(/([^{}]+)\{/g)].map(m => m[1].trim()) : [];
        check('review 0.10 (UI 1): the portrait rules for the player are the mobile layout\'s alone', sels.length >= 2
            && sels.every(s => s.split(',').every(x => x.trim().startsWith('.layout-mobile '))), sels);
        // UI 2: a value old TV engines can't read (color-mix, dvh; jellyfin-web 12.4 supports Chrome 27 on) follows a
        // fallback of the same property, or, for a custom property (which takes any value), is set only in @supports.
        const lines = css.split('\n'), bare = [];
        lines.forEach((l, i) => {
            if (!/color-mix\(|\ddvh/.test(l) || l.trim().startsWith('@supports')) {
                return;
            }
            const prop = l.trim().split(':')[0], before = lines.slice(0, i).join('\n'), sup = before.lastIndexOf('@supports');
            const open = sup >= 0 && (before.slice(sup).match(/\{/g) || []).length > (before.slice(sup).match(/\}/g) || []).length;
            if (!open && (prop.startsWith('--') || !lines[i - 1].trim().startsWith(prop + ':'))) {
                bare.push(l.trim());
            }
        });
        check('review 0.10 (UI 2): each color-mix and dvh in audiobooks.css has a fallback for old engines', bare.length === 0, bare);
    }
    {
        // UI 2: the phone player's height, set by the script, in an engine with no dvh: the vh one stays.
        const { w, doc } = await setup('#/home', { __htmlClass: 'layout-mobile' });
        const height = Object.getOwnPropertyDescriptor(w.CSSStyleDeclaration.prototype, 'height');
        Object.defineProperty(w.CSSStyleDeclaration.prototype, 'height', { configurable: true, get: height.get,
            set(v) { if (!/dvh/.test(v)) { height.set.call(this, v); } } });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        const shown = (doc.querySelector('.abp-player') || {}).style;
        check('review 0.10 (UI 2): the phone player in an engine with no dvh: its height is set in vh', !!shown && /^calc\(100vh - \d+px\)$/.test(shown.height), shown && shown.height);
        w.close();
    }
    {
        // UI 2: Jellyfin's own Continue Listening row hidden in an engine with no :has() (here: no CSS.supports).
        const { w, doc } = await setup('#/home');
        await wait(900);
        const sec = doc.createElement('div');
        sec.className = 'verticalSection section9';
        sec.innerHTML = '<div class="itemsContainer" data-monitor="audioplayback,markplayed"></div>';
        doc.querySelector('.homeSectionsContainer').appendChild(sec);
        await wait(300);
        check('review 0.10 (UI 2): with no :has(), Jellyfin\'s own Continue Listening section is hidden by the script', sec.style.display === 'none', sec.outerHTML.slice(0, 120));
        w.close();
    }
    {
        // UI 3: Identify's results and Upload cover take focus (a TV remote reaches only those: focusManager.js:47-54 at 12.4).
        const { w, doc } = await setup('#/home', { 'Audiobooks/Books/book1/Metadata/Search': [{ Source: 'Audible', Id: 'a', Title: 'Artemis', Authors: ['A'], Narrators: [], Score: 0.9 }] });
        await wait(900);
        await bookMenu(doc, 'match');
        const row = doc.querySelector('.abp-match [data-result="0"]');
        check('review 0.10 (UI 3): an Identify result is a button', !!row && row.tagName === 'BUTTON' && row.type === 'button', row && row.outerHTML.slice(0, 80));
        doc.querySelector('.abp-match [data-act="close"], .abp-match .btnCancel').click();
        await wait(600);
        await bookMenu(doc, 'edit');
        const upload = doc.querySelector('.abp-edit .abp-upload'), input = upload && upload.querySelector('input[type=file]');
        let opened = 0;
        if (input) {
            input.addEventListener('click', e => { opened++; e.preventDefault(); });
        }
        upload.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await wait(50);
        check('review 0.10 (UI 3): Upload cover takes focus, and a remote\'s OK on it opens the file picker', upload.tabIndex === 0 && upload.classList.contains('focusable') && opened === 1, { tab: upload.tabIndex, opened });
        w.close();
    }
    for (const [typed, expect] of [['2,5', 2.5], ['Book 3', 'refused'], ['', null]]) {
        // UI 4: the book number as typed: "2,5" is 2.5; a word in it is refused (it saved 2, or cleared it, saying Saved).
        const { w, calls, doc } = await setup('#/home');
        await wait(900);
        await bookMenu(doc, 'edit');
        const form = doc.querySelector('.abp-edit.formDialog form');
        form.querySelector('[name="SeriesIndex"]').value = typed;
        form.dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(300);
        const edit = calls.find(c => c.path === 'Audiobooks/Books/book1/Edit' && c.type === 'POST');
        check(`review 0.10 (UI 4): book number "${typed}": ` + (expect === 'refused' ? 'refused, nothing saved, the field focused' : 'saved as ' + expect),
            expect === 'refused' ? !edit && doc.activeElement === form.querySelector('[name="SeriesIndex"]') : !!edit && edit.body.SeriesIndex === expect,
            edit ? edit.body.SeriesIndex : doc.activeElement && doc.activeElement.name);
        w.close();
    }
    {
        // UI 5: the chapter row clicked (so focused) is focused again at each redraw without scrolling the list to it.
        const { w, doc } = await setup('#/home');
        const a = await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 60);
        await wait(1300);
        await openQueue(w);
        const opts = [];
        const focus = w.HTMLElement.prototype.focus;
        w.HTMLElement.prototype.focus = function (o) { opts.push(o); return focus.apply(this, arguments); };
        doc.querySelector('.abp-player .abp-row[data-chapter="2"]').focus();
        opts.length = 0;
        playTo(w, a, 10 * 60 + 5); // into the next chapter: the list redraws
        await wait(1300);
        check('review 0.10 (UI 5): the focused chapter row, focused again at a redraw, doesn\'t scroll the list', opts.length > 0 && opts.every(o => o && o.preventScroll === true), opts);
        w.close();
    }
    {
        // UI 6: Escape in a field typed in leaves the field: the dialog and what was typed stay; a second Escape closes.
        const { w, doc } = await setup('#/home');
        await wait(900);
        await bookMenu(doc, 'edit');
        const title = doc.querySelector('.abp-edit.formDialog [name="Title"]');
        title.focus();
        title.value = 'Typed';
        title.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await wait(600);
        const kept = !!doc.querySelector('.abp-edit.formDialog') && title.value === 'Typed' && doc.activeElement !== title;
        doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await wait(600);
        check('review 0.10 (UI 6): Escape in a field typed in keeps the dialog and the typing; a second Escape closes it', kept && !doc.querySelector('.abp-edit.formDialog'), { kept });
        w.close();
    }
    {
        // UI 7: a book page drawn while another page covers it (its details came late): its overview's Show more is
        // measured once it shows again.
        const { w, doc } = await setup('#/home');
        await wait(900);
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = function (url) {
            const r = getJSON.apply(this, arguments);
            return /Audiobooks\/Books\/book1(\?|$)/.test(url) ? new Promise(res => setTimeout(() => res(r), 500)) : r;
        };
        const hidden = el => !!el.closest('.hide');
        Object.defineProperty(w.HTMLElement.prototype, 'scrollHeight', { configurable: true, get() { return hidden(this) ? 0 : this.classList.contains('overview') ? 200 : 0; } });
        Object.defineProperty(w.HTMLElement.prototype, 'offsetHeight', { configurable: true, get() { return hidden(this) ? 0 : 100; } });
        doc.querySelector('.abp-shelf .abp-card .cardText-first').click();
        await wait(50);
        doc.querySelector('.abp-shelf [data-act="browse"]').click();
        await wait(1200);
        const covered = !!doc.querySelector('.abp-browser') && !!doc.querySelector('.abp-book.hide .overview');
        doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await wait(600);
        const more = doc.querySelector('.abp-book .overview-expand');
        check('review 0.10 (UI 7): a book page drawn while covered, shown again: its overview\'s Show more is measured', covered && !!more && !more.classList.contains('hide'), { covered, more: more && more.className });
        w.close();
    }
    // ---------------- Next and Previous while the last one's file comes (dogear-bug-next-twice-skips-one)
    {
        // A book of three files with no chapters inside, each file's PlaybackInfo held back until all is pressed.
        const next = t => t.pm.nextTrack(), previous = t => t.pm.previousTrack(), stopIt = t => t.pm.stop(), pauseIt = t => t.pm.pause();
        const chapter = n => t => t.doc.querySelector(`.abp-player [data-chapter="${n}"]`).click();
        const doubleClick = t => t.bar.doubleClick();
        const ends = t => playToEnd(t.w, t.hub.element());
        const slowAnswer = (plan, q) => wait(3500).then(() => placedPlay(plan, q));
        for (const [what, from, presses, to, { paused = false, ours = false, after, answer = atChapter(multi), never, passed, late, loading = [], then = [], gate = 'playbackInfo' } = {}] of [
            ['Next twice: two files on', 0, [next, next], 2],
            ['Next twice in a book started by DogEar: two files on', 0, [next, next], 2, { ours: true }],
            ['Previous twice: two files back', 2, [previous, previous], 0],
            ['a double click on Jellyfin\'s Previous: one file back', 2, [doubleClick], 1],
            ['Next, then a double click on Jellyfin\'s Previous well into the file: back at the first', 0, [next, t => { t.bar.update(100, 300); return doubleClick(t); }], 0, { gate: 'precheck' }],
            ['Next twice, the file over 30 s in coming: two files on', 0, [next, next, () => wait(33000)], 2],
            ['Next twice just before the file ends: the next file (a known limit: the second is lost)', 0, [next, next, t => playToEnd(t.w, t.hub.element())], 1, { gate: 'precheck' }],
            ['a file picked, then Next twice: the pick\'s start isn\'t the Next\'s', 0, [t => pickInQueue(t, 2), next, next], 2],
            ['Next, then Previous: back at the first', 0, [next, previous], 0],
            ['Next twice from the last file but one: the last, once', 1, [next, next], 2],
            ['Next twice, then a file picked in the queue: that one', 0, [next, next, t => pickInQueue(t, 1)], 1],
            ['Next twice, then a chapter picked, its answer still out as the file comes: no third file before it', 0, [next, next, chapter(0)], 0, { answer: slowAnswer, never: 2 }],
            ['a file\'s end, then Next twice as the next one comes: on from there by one', 0, [t => playToEnd(t.w, t.hub.element()), next, next], 2],
            ['Next twice, then Pause: the next file, paused', 0, [next, next, pauseIt], 1, { paused: true }],
            ['Next twice, then Stop: nothing', 0, [next, next, stopIt], null],
            ['Next at the last file goes nowhere: Previous still goes back', 2, [next, previous], 1],
            ['Next twice into the next book queued: its first file', 2, [next, next], single.Files[0].ItemId, { after: [single.Files[0].ItemId, SONG] }],
            ['Next twice into the next book, its details in before its sound: its first file', 2, [next, next], single.Files[0].ItemId,
                { after: [single.Files[0].ItemId, SONG], late: single.Files[0].ItemId }],
            ['Next three times from the last file but one, another book queued: that book\'s start', 1, [next, next, next], single.Files[0].ItemId,
                { after: [single.Files[0].ItemId, SONG], late: single.Files[0].ItemId }],
            ['Next, paused as its file loads, then played: the next Next works at once', 0, [next], 2, { late: multiFiles[1].ItemId, loading: [pauseIt], then: [t => t.pm.unpause(), next] }],
            ['Next twice, paused as the file loads, then played, the queue going round by itself: no file skipped', 0, [next, next], 1, { late: multiFiles[1].ItemId, loading: [pauseIt],
                then: [t => t.pm.setRepeatMode('RepeatAll'), t => t.pm.unpause(), ends, ends, ends, t => t.w.__t.media.metadata(t.hub.element(), 1800)] }],
            ['Next, nothing coming for 20 s: a second Next asks again', 0, [next, () => wait(20000), next], 1, { passed: 2 }],
            ['Next into the next book, nothing coming for 20 s, then Next twice: its start', 2, [next, () => wait(20000), next, next], single.Files[0].ItemId,
                { after: [single.Files[0].ItemId, SONG], late: single.Files[0].ItemId }],
            ['Next into the next book by mistake, then Previous: back, though it has chapters', 2, [next, previous], 2, { after: [single.Files[0].ItemId], late: single.Files[0].ItemId }],
            ['Next twice, then into a SyncPlay group: the group isn\'t moved', 0, [next, next, t => { t.pm.syncPlayEnabled = true; }], 1],
            ['a file picked, then Next, which comes to nothing: a Previous works at once', 0, [t => pickInQueue(t, 2), next], 1, { then: [previous] }],
            ['Next to a song queued, then Previous: Jellyfin gets both', 2, [next, previous], null, { after: [SONG], gate: 'precheck', passed: 2 }]
        ]) {
            const counts = []; // of the moves that reach jellyfin-web
            const count = jf => counts.push(countCalls(jf, 'nextTrack'), countCalls(jf, 'previousTrack'));
            const { w, hub, pm } = await setup('#/home', { __play: answer, __own: !!after, __made: count,
                __durations: late && ((url, id) => (id === late ? null : 300)) });
            if (after) {
                await pm.play({ items: multiFiles.map(f => f.ItemId).concat(after).map(w.__t.itemFor), startIndex: from });
            } else {
                await addAudio(w, multiFiles[ours ? 2 : from].ItemId, 2);
            }
            await wait(1300);
            await openQueue(w);
            if (ours) {
                chapter(from)(w.__t);
                await wait(1500);
            }
            w.__t.bar = jellyfinBar(w, pm, hub.player);
            pm.hold(gate);
            for (const press of presses) {
                await press(w.__t);
                await wait(200);
            }
            pm.unhold(gate);
            while (pm.held(gate)) {
                pm.release(gate);
            }
            await wait(answer === slowAnswer ? 6000 : 3000);
            for (const press of loading) {
                await press(w.__t);
                await wait(200);
            }
            if (late) {
                w.__t.media.metadata(hub.element(), 1800);
                await wait(1000);
            }
            for (const press of then) {
                await press(w.__t);
                await wait(1500);
            }
            const moves = counts.reduce((n, c) => n + c(), 0);
            const item = hub.item() && hub.item().Id, el = hub.element(), want = typeof to === 'number' ? multiFiles[to].ItemId : to;
            check(`a slow connection, ${what}`, item === want && (to === null || !!el && el.paused === paused && el.currentTime < 60)
                && (!passed || moves === passed) && !(never && startsOf(pm, multiFiles[never].ItemId)),
                { item: multiFiles.findIndex(f => f.ItemId === item), id: item, moves, paused: el && el.paused, at: el && el.currentTime });
            w.close();
        }
    }
    // ---------------- the release review before 0.10.0.0 (final round, audiobooks.js)
    {
        // 5: a chapter picked in another file of the book playing, whose play never comes (pm.play's items held for
        // good): the file still playing is the book's, but not the start's, so the start is sent again once (as for a
        // start that never came), not taken as loaded and reported as "loaded, not started".
        const { w, doc, hub, pm } = await setup('#/home', { __play: placedPlay });
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        pm.hold('items');
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await waitFor(() => pm.held('items') === 1, 2000);
        pm.unhold('items'); // the start sent again goes on
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[2].ItemId, 30000);
        check('review 0.10 (final 5): a chapter in another file whose play never comes, the book\'s old file still playing: the start is sent again, and plays',
            !!hub.item() && hub.item().Id === multiFiles[2].ItemId, hub.item() && hub.item().Id);
        w.close();
    }
    {
        // Round 7: as above, but the old file ends before the server answers and jellyfin-web's queue goes on to the
        // book's next file: that isn't the start's either, so it is still sent again. (Once the start's play is sent, that
        // end plays nothing: Wave 3's nextTrack checks.)
        const { w, doc, hub, pm } = await setup('#/home', { __play: (plan, q) => wait(1500).then(() => placedPlay(plan, q)) });
        const a = await addAudio(w, multiFiles[1].ItemId, 290);
        await wait(1300);
        await openQueue(w);
        pm.hold('items');
        doc.querySelector('.abp-player [data-chapter="0"]').click();
        await playToEnd(w, a);
        await waitFor(() => pm.held('items') === 1, 3000);
        await wait(1000);
        const moved = !!hub.item() && hub.item().Id === multiFiles[2].ItemId;
        pm.unhold('items'); // the start sent again goes on
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[0].ItemId, 30000);
        check('review 0.10 (round 7): a chapter whose play never comes, the old file played on into the book\'s next: the start is sent again, and plays',
            moved && !!hub.item() && hub.item().Id === multiFiles[0].ItemId, { moved, item: hub.item() && hub.item().Id });
        w.close();
    }
    {
        // Round 8: a chapter's play never comes, and the listener picks another of the book's files in Jellyfin's queue:
        // that file plays on, the chapter isn't sent again over it.
        const { w, doc, hub, pm } = await setup('#/home', { __play: placedPlay });
        await addAudio(w, multiFiles[1].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const plays = recordPlays(pm);
        pm.hold('items');
        doc.querySelector('.abp-player [data-chapter="0"]').click();
        await waitFor(() => pm.held('items') === 1, 2000);
        pm.unhold('items');
        await wait(500);
        await pickInQueue(w.__t, 2);
        await wait(1000);
        const picked = !!hub.item() && hub.item().Id === multiFiles[2].ItemId;
        await wait(20000);
        check('review 0.10 (round 8): a file picked in Jellyfin\'s queue over a start whose play never came: it plays on, the start isn\'t sent again',
            picked && plays.length === 1 && !!hub.item() && hub.item().Id === multiFiles[2].ItemId, { picked, plays: plays.length, item: hub.item() && hub.item().Id });
        w.close();
    }
    {
        // Round 9: a Next that goes nowhere (the queue's last file) after such a chapter: the chapter is still sent again.
        const { w, doc, hub, pm } = await setup('#/home', { __play: placedPlay });
        await addAudio(w, multiFiles[2].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        pm.hold('items');
        doc.querySelector('.abp-player [data-chapter="0"]').click();
        await waitFor(() => pm.held('items') === 1, 2000);
        pm.unhold('items');
        await wait(500);
        pm.nextTrack();
        await wait(1000);
        const stayed = !!hub.item() && hub.item().Id === multiFiles[2].ItemId;
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[0].ItemId, 40000);
        check('review 0.10 (round 9): a chapter whose play never comes, then a Next with nothing to go to: the start is sent again, and plays',
            stayed && !!hub.item() && hub.item().Id === multiFiles[0].ItemId, { stayed, item: hub.item() && hub.item().Id });
        w.close();
    }
    {
        // Round 9: songs play in Jellyfin's player, a book's play never comes, and the listener presses Next: the next song
        // plays on, the book isn't sent again over it.
        const t = await setup('#/home', { __own: true });
        await t.pm.play({ items: [t.itemFor(multiFiles[0].ItemId)] }); // playbackManager is watched from the first play
        await wait(300);
        await t.pm.stop();
        await wait(300);
        const songs = [SONG, SONG.replace(/.$/, 'e')];
        await t.pm.play({ items: songs.map(t.itemFor) });
        await wait(1000);
        t.doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        const plays = recordPlays(t.pm);
        t.pm.hold('items');
        t.doc.querySelector('.abp-browser [data-book="book1"] [data-card-act="play"]').click();
        await waitFor(() => t.pm.held('items') === 1, 2000);
        t.pm.unhold('items');
        await wait(1000); // longer than a song's fade: a song DogEar stopped is gone by now
        t.pm.nextTrack();
        await wait(1000);
        const jf = t.own.audio, song = () => (t.pm.currentItem(jf) || {}).Id, second = song() === songs[1];
        await wait(40000);
        check('review 0.10 (round 9): a book whose play never comes, then Next in the songs playing: the next song plays on, the book isn\'t sent again',
            second && plays.length === 1 && song() === songs[1] && playingItem(t) === null, { second, plays: plays.length, song: song(), item: playingItem(t) });
        t.w.close();
    }
    {
        // dogear-lost-start-resend-after-song: jellyfin-web stops the song for the book, and the server never says how to
        // stream it. Jellyfin's player was left current with nothing loaded, where every later play throws. With the
        // answer to the start sent again it plays; with none to it either, another song still plays.
        for (const answered of [true, false]) {
            const t = await setup('#/home', { __own: true });
            await t.pm.play({ items: [t.itemFor(SONG)] });
            await wait(1000);
            t.pm.hold('playbackInfo');
            await playFromLibrary(t.doc, 'book1');
            await waitFor(() => t.pm.held('playbackInfo') === 1, 3000);
            await waitFor(() => leftEmpty(t)); // the song faded out
            const left = leftEmpty(t);
            if (answered) {
                t.pm.unhold('playbackInfo');
            }
            await wait(50000);
            if (answered) {
                check('a book started over a song whose stream the server never answers for: sent again, it plays', left && !!playingItem(t), { left, item: playingItem(t) });
            } else {
                t.pm.unhold('playbackInfo');
                const song = SONG.replace(/.$/, 'e');
                await t.pm.play({ items: [t.itemFor(song)] }).catch(() => {});
                await wait(1000);
                check('...: never answered the second time either, a song picked then plays', left && (t.pm.currentItem(t.own.audio) || {}).Id === song,
                    { left, player: (t.pm.getCurrentPlayer() || {}).id });
            }
            t.w.close();
        }
    }
    {
        // dogear-back-past-screen-page-place: a page of DogEar's and Jellyfin's page under it come back where they were.
        // jsdom keeps no scroll: scrollTo sets it here, and pushed notes where it was as each entry was left (where the
        // browser itself goes on Back).
        const pushed = [];
        const { w, doc } = await setup('#/home', { __before: d => {
            const v = d.defaultView, push = v.history.pushState;
            v.history.pushState = function () { pushed.push(v.scrollY); return push.apply(this, arguments); };
        } });
        let y = 0;
        Object.defineProperty(w, 'scrollY', { configurable: true, get: () => y });
        w.scrollTo = (x, to) => { y = to; };
        const back = async () => { w.history.back(); await wait(800); };
        const shown = () => { const p = [...doc.querySelectorAll('.abp-page:not(.hide)')].pop(); return p ? /abp-(book|series|browser)/.exec(p.className)[1] : ''; };
        await wait(900);
        y = 260;
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(300);
        check('opening a page: the browser\'s note of where the page left was is made before it goes to the top', pushed[pushed.length - 1] === 260 && y === 0, { pushed, y });
        y = 120;
        doc.querySelector('.abp-browser [data-book="book1"] .cardImageContainer').click();
        await wait(300);
        const book = shown();
        y = 200;
        w.history.pushState({ usr: null, key: 'elsewhere' }, '', '#/movies');
        await wait(300);
        const closed = shown() === '';
        y = 35;
        await back();
        check('Back to a page of DogEar\'s from elsewhere: opened again where it was', book === 'book' && closed && shown() === 'book' && y === 200, { book, closed, shown: shown(), y });
        await back();
        check('...: Back again, the page under it where it was', shown() === 'browser' && y === 120, { shown: shown(), y });
        await back();
        check('...: and Back past them, Jellyfin\'s page where it was', shown() === '' && y === 260, { shown: shown(), y });
        w.history.forward();
        await wait(800);
        check('...: Forward, the page opens where it was', shown() === 'browser' && y === 120, { shown: shown(), y });
        w.history.forward();
        await wait(800);
        const over = shown();
        await back();
        check('...: Forward again to the page over it, then Back: still where it was', over === 'book' && shown() === 'browser' && y === 120, { over, shown: shown(), y });
        await back();
        y = 900;
        w.history.forward();
        await wait(800);
        await back();
        check('...: Jellyfin\'s page scrolled on, then Forward and Back: where it was last', shown() === '' && y === 900, { shown: shown(), y });
        w.close();
    }
    const openBook2 = async doc => { // its page, from the library page
        await wait(900);
        doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(300);
        doc.querySelector('.abp-browser [data-book="book2"] .cardImageContainer').click();
    };
    {
        // The same, near the bottom of a book's page whose later parts (the books missing from its series) come in an
        // answer of their own: reopened, it is drawn with what they last showed, as long as it was.
        const missing = [{ Sequence: '2', Title: 'The Well of Ascension', Year: 2009 }];
        const { w, doc } = await setup('#/home', { 'Audiobooks/Series/Missing': missing });
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => (/Series\/Missing/.test(url) ? wait(1500) : Promise.resolve()).then(() => getJSON(url));
        const rows = () => doc.querySelectorAll('.abp-book .abp-missing-row').length;
        let y = 0;
        Object.defineProperty(w, 'scrollY', { configurable: true, get: () => y });
        w.scrollTo = (x, to) => { y = Math.min(to, rows() ? 900 : 300); };
        await openBook2(doc);
        await waitFor(() => rows() === 1, 5000);
        y = 700;
        w.history.pushState({ usr: null, key: 'elsewhere' }, '', '#/movies');
        await wait(300);
        missing.push({ Sequence: '8', Title: 'Ghostbloods', Upcoming: true });
        w.history.back();
        await wait(800);
        const first = { y, rows: rows() };
        y = 100; // the listener scrolls
        await waitFor(() => rows() === 2, 5000);
        check('Back to a book\'s page near its bottom, its later parts still to come: there at its first draw', first.y === 700 && first.rows === 1, first);
        check('...: then a new answer is drawn, and the page stays where the listener scrolled it', rows() === 2 && y === 100, { rows: rows(), y });
        missing.length = 0;
        doc.querySelector('.abp-book [data-act="favorite"]').click();
        await wait(500);
        const kept = rows();
        await wait(2500);
        check('...: drawn again after a change, it shows them until the new answer, here an empty one', kept === 2 && rows() === 0, { kept, rows: rows() });
        w.close();
    }
    {
        // ... nothing of the last user's: another signs in without a reload, then goes Back to the page.
        let user = 'user1', hold = false;
        const { w, doc } = await setup('#/home', { 'Audiobooks/Series/Missing': [{ Sequence: '2', Title: 'The Well of Ascension', Year: 2009 }], __before: d => {
            const api = d.defaultView.ApiClient, getJSON = api.getJSON;
            api.getCurrentUserId = () => user;
            api.getJSON = url => (hold && /Series\/Missing/.test(url) ? new Promise(() => {}) : getJSON(url));
        } });
        const rows = () => doc.querySelectorAll('.abp-book .abp-missing-row').length;
        await openBook2(doc);
        await waitFor(() => rows() === 1, 3000);
        const had = rows();
        w.history.pushState({ usr: null, key: 'login' }, '', '#/login');
        await wait(300);
        user = 'user2';
        hold = true;
        w.history.pushState({ usr: null, key: 'home2' }, '', '#/home?u=2');
        await wait(1500);
        w.history.go(-2);
        await wait(1000);
        check('Back to a book\'s page after another user signed in: none of its parts as the last user saw them', had === 1 && !!doc.querySelector('.abp-book h1, .abp-book .itemName') && rows() === 0,
            { had, rows: rows(), page: !!doc.querySelector('.abp-book') });
        w.close();
    }
    {
        // ... nor an answer for a series the book was taken out of meanwhile.
        let out = false, answered = 0;
        const { w, doc } = await setup('#/home', { 'Audiobooks/Series/Missing': [{ Sequence: '2', Title: 'The Well of Ascension', Year: 2009 }] });
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => {
            if (/Series\/Missing/.test(url)) {
                return wait(3000).then(() => getJSON(url)).then(a => { answered++; return a; });
            }
            return getJSON(url).then(a => (out && /Audiobooks\/Books\/book2(\?|$)/.test(url) ? Object.assign({}, a, { Book: Object.assign({}, a.Book, { Series: null }) }) : a));
        };
        await openBook2(doc);
        await wait(500);
        out = true;
        doc.querySelector('.abp-book [data-act="favorite"]').click(); // drawn again
        await waitFor(() => answered > 0, 5000);
        await wait(100);
        check('a book taken out of its series while the books missing from it are asked for: not listed on its page', answered === 1 && !doc.querySelector('.abp-book .abp-missing-row'), { answered });
        w.close();
    }
    {
        // ... an answer asked for before the page was drawn again is drawn all the same: the newer request may fail.
        const { w, doc } = await setup('#/home', { 'Audiobooks/Series/Missing': [{ Sequence: '2', Title: 'The Well of Ascension', Year: 2009 }] });
        const getJSON = w.ApiClient.getJSON;
        let asked = 0;
        w.ApiClient.getJSON = url => (/Series\/Missing/.test(url) ? (++asked === 1 ? wait(2000).then(() => getJSON(url)) : wait(3000).then(REFUSED)) : getJSON(url));
        await openBook2(doc);
        await wait(500);
        doc.querySelector('.abp-book [data-act="favorite"]').click();
        await wait(5000);
        check('a book\'s page drawn again while its missing books are asked for, the newer request failing: the first one\'s are listed',
            asked === 2 && doc.querySelectorAll('.abp-book .abp-missing-row').length === 1, { asked });
        w.close();
    }
    {
        // ... but not one the last user asked for, on a page still open as another signs in.
        let user = 'user1', answered = 0;
        const { w, doc } = await setup('#/home', { 'Audiobooks/Series/Missing': [{ Sequence: '2', Title: 'The Well of Ascension', Year: 2009 }] });
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getCurrentUserId = () => user;
        w.ApiClient.getJSON = url => (/Series\/Missing/.test(url) ? wait(4000).then(() => { answered++; return getJSON(url); }) : getJSON(url));
        await openBook2(doc);
        await wait(300);
        user = 'user2';
        await waitFor(() => answered > 0, 6000);
        await wait(100);
        check('a book\'s page open as another user signs in: the last user\'s answer isn\'t drawn on it', answered === 1 && !!doc.querySelector('.abp-book') && !doc.querySelector('.abp-book .abp-missing-row'),
            { answered, page: !!doc.querySelector('.abp-book') });
        w.close();
    }
    // The start watch rebuilt (dogear-start-lost-same-file's four gaps): what counts is a stream of the start's file asked
    // for since, and whether anything else was asked of playbackManager since.
    {
        // Gap 1: a start in the file already playing (the book page's Play from beginning) whose play never comes: the old
        // stream isn't it arriving, so it is sent again, and plays.
        const { w, doc, hub, pm } = await setup('#/home');
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 200);
        await wait(1300);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        const plays = recordPlays(pm);
        pm.hold('items');
        doc.querySelector('.abp-book [data-act="restart"]').click();
        await wait(50);
        doc.querySelector('.abp-confirm [data-id="ok"]').click();
        await waitFor(() => pm.held('items') === 1, 3000);
        const same = plays.length === 1 && hub.item().Id === plays[0].ids[0];
        const streams = pm.streamInfos.length;
        pm.unhold('items');
        await waitFor(() => pm.streamInfos.length > streams, 30000);
        await wait(1000);
        check('start watch: a start in the file already playing whose play never comes: sent again, and plays',
            same && plays.length === 2 && pm.streamInfos.length === streams + 1 && !!hub.item() && hub.item().Id === 'aaaa1111aaaa1111aaaa1111aaaa1111',
            { same, plays: plays.length, streams: pm.streamInfos.length - streams });
        w.close();
    }
    {
        // Gap 2: a song played from Jellyfin's pages over a book whose play never comes: the book isn't sent over it.
        const t = await setup('#/home', { __own: true });
        await wait(900);
        const plays = recordPlays(t.pm);
        t.pm.hold('items');
        await playFromLibrary(t.doc, 'book1');
        await waitFor(() => t.pm.held('items') === 1, 3000);
        t.pm.unhold('items');
        await wait(500);
        await t.pm.play({ items: [t.itemFor(SONG)] });
        await wait(40000);
        const song = (t.pm.currentItem(t.own.audio) || {}).Id;
        check('start watch: a song picked from Jellyfin\'s pages over a book whose play never came: it plays on, the book isn\'t sent again',
            plays.length === 2 && song === SONG && playingItem(t) === null, { plays: plays.length, song, item: playingItem(t) });
        t.w.close();
    }
    // Gap 3: while the server still answers a chapter picked in DogEar (1.5 s), a file picked in Jellyfin's queue, or
    // another item played from Jellyfin's pages: that plays on, the chapter isn't played over it.
    for (const [what, go] of [
        ['a file picked in Jellyfin\'s queue', t => pickInQueue(t, 2)],
        ['a file played from Jellyfin\'s pages', t => { t.pm.play({ items: [t.itemFor(multiFiles[2].ItemId)] }); }]
    ]) {
        const t = await setup('#/home', { __play: placedPlay });
        await addAudio(t.w, multiFiles[1].ItemId, 60);
        await wait(1300);
        await openQueue(t.w);
        const plays = recordPlays(t.pm);
        t.doc.querySelector('.abp-player [data-chapter="0"]').click();
        await wait(500);
        const early = plays.length === 0;
        await go(t);
        await wait(4000);
        const shown = t.doc.querySelector('.abp-player .abp-chapter-name').textContent;
        check(`start watch: ${what} while the server answers DogEar's start: DogEar's player shows it, not the start's place`,
            shown.startsWith('Part 3'), shown);
        await wait(16000);
        check(`start watch: ${what} while the server answers DogEar's start: it plays on, the start isn't played over it`,
            early && !plays.some(p => p.ids) && playingItem(t) === multiFiles[2].ItemId, { early, plays: plays.length, item: playingItem(t) });
        t.w.close();
    }
    {
        // A theme song Jellyfin starts for a page shown meanwhile (themeMediaPlayer.js 12.4 lines 41-46) isn't the listener's
        // pick: the book pressed plays all the same.
        const t = await setup('#/home', { __play: placedPlay, __own: true });
        await wait(900);
        await playFromLibrary(t.doc, 'book2');
        await wait(300);
        t.pm.play({ items: [t.itemFor(SONG)], aspectRatio: 'cover', fullscreen: false, enableRemotePlayers: false });
        await wait(6000);
        check('start watch: a theme song started while the server answers DogEar\'s start: the book plays',
            playingItem(t) === multiFiles[0].ItemId, playingItem(t));
        t.w.close();
    }
    {
        // Gap 4: a chapter's play stops the old file, then never comes (the server never says how to stream it), and a
        // Next with nothing to go to was pressed before that stop: the Next isn't what the stop is for, so the chapter
        // is sent again, and plays.
        const { w, doc, hub, pm } = await setup('#/home', { __play: placedPlay });
        await addAudio(w, multiFiles[2].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const plays = recordPlays(pm);
        pm.hold('items');
        pm.hold('playbackInfo');
        doc.querySelector('.abp-player [data-chapter="0"]').click();
        await waitFor(() => pm.held('items') === 1, 3000);
        pm.unhold('items');
        await wait(500);
        pm.nextTrack();
        await wait(200);
        pm.release('items');
        await waitFor(() => pm.held('playbackInfo') === 1, 3000);
        const gone = !hub.item();
        pm.unhold('playbackInfo');
        await waitFor(() => !!hub.item(), 60000);
        check('start watch: a Next with nothing to go to, then the start\'s own stop of the old file, its play never coming: sent again, and plays',
            gone && plays.length === 2 && !!hub.item() && hub.item().Id === multiFiles[0].ItemId, { gone, plays: plays.length, item: hub.item() && hub.item().Id });
        w.close();
    }
    // Review round 1 (high) of the rebuilt watch.
    {
        // 1: in a SyncPlay group a play reaches jellyfin-web's own (the one counted) once the group's queue comes back, so
        // a chapter's may be counted after a newer chapter was picked: it isn't something picked over the newer one.
        const { w, doc, hub, pm } = await setup('#/home', { __play: placedPlay });
        await addAudio(w, multiFiles[1].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const asked = [];
        hub.watch(); // hooked before the group is joined: the group keeps player.js's wrapper as jellyfin-web's own
        const own = pm.play;
        pm.play = o => { asked.push(o); return wait(1000).then(() => own.call(pm, o)); };
        pm.syncPlayEnabled = true;
        doc.querySelector('.abp-player [data-chapter="0"]').click();
        await waitFor(() => asked.length === 1, 4000);
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await wait(15000);
        check('start watch, a SyncPlay group: a chapter tapped as an earlier tap\'s play comes back: it is sent, and plays',
            asked.length === 2 && !!hub.item() && hub.item().Id === multiFiles[2].ItemId, { asked: asked.length, item: hub.item() && hub.item().Id });
        w.close();
    }
    {
        // 2: the clock set back between the start being sent and its play(): the book playing isn't sent again.
        const { w, doc, hub, pm, pmOptions, calls } = await setup('#/home', { __play: placedPlay });
        await addAudio(w, multiFiles[1].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const plays = recordPlays(pm);
        pmOptions.delay = 400;
        doc.querySelector('.abp-player [data-chapter="0"]').click();
        await waitFor(() => plays.length === 1, 4000);
        const now = w.Date.now;
        w.Date.now = () => now.call(w.Date) - 60000;
        await wait(100000);
        w.Date.now = now;
        const told = posted(calls, 'Audiobooks/Diagnostics').map(c => c.body.Reason).filter(x => /not started|did not start/.test(x));
        check('start watch: the device\'s clock set back as a start is on its way: it plays, isn\'t sent again, nor reported as not started',
            plays.length === 1 && !!hub.item() && hub.item().Id === multiFiles[0].ItemId && told.length === 0, { plays: plays.length, item: hub.item() && hub.item().Id, told });
        w.close();
    }
    {
        // Round 2: the same, a start that plays on into the book's next file within its 8 s: it isn't sent again.
        const { w, doc, hub, pm, pmOptions } = await setup('#/home', { __play: placedPlay });
        await addAudio(w, multiFiles[1].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const plays = recordPlays(pm);
        pmOptions.delay = 400;
        doc.querySelector('.abp-player [data-chapter="0"]').click();
        await waitFor(() => plays.length === 1, 4000);
        const now = w.Date.now;
        w.Date.now = () => now.call(w.Date) - 60000;
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[0].ItemId, 4000);
        await wait(1000);
        await playToEnd(w, hub.element());
        await wait(100000);
        w.Date.now = now;
        check('start watch: the clock set back, then the start played on into the next file within 8 s: it isn\'t sent again',
            plays.length === 1 && !!hub.item() && hub.item().Id === multiFiles[1].ItemId, { plays: plays.length, item: hub.item() && hub.item().Id });
        w.close();
    }
    {
        // Round 2: a file that ends with the queue unreadable: jellyfin-web's own move on to the next isn't a pick, so the
        // chapter whose play never came is still sent again.
        const { w, doc, hub, pm } = await setup('#/home', { __play: placedPlay });
        const a = await addAudio(w, multiFiles[1].ItemId, 290);
        await wait(1300);
        await openQueue(w);
        const plays = recordPlays(pm);
        pm.hold('items');
        doc.querySelector('.abp-player [data-chapter="0"]').click();
        await waitFor(() => pm.held('items') === 1, 4000);
        pm.unhold('items');
        pm.getPlaylist = () => { throw new Error('a wrapper failed'); };
        await wait(500);
        await playToEnd(w, a);
        await waitFor(() => plays.length === 2, 60000);
        await wait(3000);
        check('start watch: jellyfin-web\'s own move to the next file, its queue unreadable, over a start whose play never came: it is sent again, and plays',
            plays.length === 2 && !!hub.item() && hub.item().Id === multiFiles[0].ItemId, { plays: plays.length, item: hub.item() && hub.item().Id });
        w.close();
    }
    {
        // Round 2: in a SyncPlay group, a Stop while the server answers ends the start, the clock set back or not.
        const { w, doc, hub, pm } = await setup('#/home', { __play: placedPlay });
        await addAudio(w, multiFiles[1].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const plays = recordPlays(pm);
        pm.syncPlayEnabled = true;
        doc.querySelector('.abp-player [data-chapter="0"]').click();
        await wait(300);
        const now = w.Date.now;
        w.Date.now = () => now.call(w.Date) - 60000;
        pm.stop();
        await wait(20000);
        w.Date.now = now;
        check('start watch, a SyncPlay group: the clock set back, then a Stop while the server answers: nothing plays',
            plays.length === 0 && !hub.item(), { plays: plays.length, item: hub.item() && hub.item().Id });
        w.close();
    }
    {
        // Round 2: a song picked over a book whose play never came, then a SyncPlay group joined: the book isn't sent to it.
        const t = await setup('#/home', { __own: true });
        await wait(900);
        const plays = recordPlays(t.pm);
        t.pm.hold('items');
        await playFromLibrary(t.doc, 'book1');
        await waitFor(() => t.pm.held('items') === 1, 3000);
        t.pm.unhold('items');
        await wait(500);
        await t.pm.play({ items: [t.itemFor(SONG)] });
        t.pm.syncPlayEnabled = true;
        await wait(40000);
        check('start watch: a song picked over a lost start, then a SyncPlay group joined: the book isn\'t sent to the group',
            plays.length === 2, { plays: plays.length });
        t.w.close();
    }
    {
        // 3: the queue can't be read (another plugin's getPlaylist throws): a move is taken to go somewhere.
        const { w, doc, hub, pm } = await setup('#/home', { __play: placedPlay });
        await addAudio(w, multiFiles[1].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const plays = recordPlays(pm);
        pm.hold('items');
        doc.querySelector('.abp-player [data-chapter="0"]').click();
        await waitFor(() => pm.held('items') === 1, 4000);
        pm.unhold('items');
        await wait(500);
        const entry = (await pm.getPlaylist())[2];
        pm.getPlaylist = () => { throw new Error('a wrapper failed'); };
        pm.setCurrentPlaylistItem(entry.PlaylistItemId);
        await wait(40000);
        check('start watch: a file picked in a queue DogEar can\'t read, over a start whose play never came: it plays on, the start isn\'t sent again',
            plays.length === 1 && !!hub.item() && hub.item().Id === multiFiles[2].ItemId, { plays: plays.length, item: hub.item() && hub.item().Id });
        w.close();
    }
    {
        // 4: between two files, the listener picks in the queue the very file jellyfin-web is moving on to: a pick still.
        const { w, doc, hub, pm } = await setup('#/home', { __play: placedPlay });
        const a = await addAudio(w, multiFiles[1].ItemId, 290);
        await wait(1300);
        await openQueue(w);
        const plays = recordPlays(pm);
        pm.hold('items');
        doc.querySelector('.abp-player [data-chapter="0"]').click();
        await waitFor(() => pm.held('items') === 1, 4000);
        pm.unhold('items');
        pm.hold('user'); // jellyfin-web's own way on to Part 3 waits
        await wait(500);
        await playToEnd(w, a);
        await waitFor(() => pm.held('user') === 1, 3000);
        const between = pm.held('user') === 1;
        await pickInQueue(w.__t, 2);
        await wait(40000);
        check('start watch: the file jellyfin-web is moving on to, picked in its queue between two files: it plays on, the start isn\'t sent again',
            between && plays.length === 1 && !!hub.item() && hub.item().Id === multiFiles[2].ItemId, { between, plays: plays.length, item: hub.item() && hub.item().Id });
        w.close();
    }
    {
        // Round 3: a book started in a SyncPlay group whose play never comes back, the group left, then a song picked: the
        // book isn't sent again over it.
        const t = await setup('#/home', { __own: true });
        await wait(900);
        const plays = recordPlays(t.pm);
        t.pm.syncPlayEnabled = true;
        t.pm.hold('items');
        await playFromLibrary(t.doc, 'book1');
        await waitFor(() => t.pm.held('items') === 1, 3000);
        t.pm.unhold('items');
        await wait(500);
        t.pm.syncPlayEnabled = false;
        await t.pm.play({ items: [t.itemFor(SONG)] });
        await wait(40000);
        const song = (t.pm.currentItem(t.own.audio) || {}).Id;
        check('start watch: a book started in a SyncPlay group and lost, the group left, a song picked: it plays on, the book isn\'t sent again',
            plays.length === 2 && song === SONG, { plays: plays.length, song });
        t.w.close();
    }
    {
        // A start back into the end of the file before, played out into the file it came from within the 8 s: the
        // player told how it went as it began to play, so it isn't sent again.
        const { w, doc, hub, pm } = await setup('#/home');
        await addAudio(w, multiFiles[1].ItemId, 3);
        await wait(1300);
        await openQueue(w);
        const plays = recordPlays(pm);
        doc.querySelector('.abp-player [data-act="back"]').click();
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[0].ItemId, 4000);
        const back = hub.item().Id === multiFiles[0].ItemId;
        await wait(1000);
        await playToEnd(w, hub.element());
        await wait(1000);
        const on = !!hub.item() && hub.item().Id === multiFiles[1].ItemId;
        await wait(20000);
        check('review 0.10 (round 7): a start played on into the next file before the 8 s are up isn\'t sent again, nor reported',
            back && on && plays.length === 1 && hub.item().Id === multiFiles[1].ItemId && !/didn.t start/.test(doc.body.textContent), { back, on, plays: plays.length });
        w.close();
    }
    {
        // 6: Jellyfin's Search from an audiobook library (its button carries the library as parentId: SearchButton.tsx
        // 14-27 at 12.4) shows Jellyfin's search, not DogEar's library page again (Open libraries in DogEar on).
        const { w, doc } = await setup('#/home');
        await wait(900);
        w.location.hash = '#/search?parentId=abc00000000000000000000000000001&collectionType=books';
        await wait(800);
        check('review 0.10 (final 6): Jellyfin\'s Search from an audiobook library isn\'t taken over by DogEar\'s library page',
            !doc.querySelector('.abp-browser') && !doc.documentElement.classList.contains('abp-cover'), doc.documentElement.className);
        w.close();
    }
    // ---------------- the edit dialog's cover preview releases a picked file (dogear-cover-preview-blob-leak): its blob
    // address held the file in memory until the page unloaded
    {
        const { w, doc } = await setup('#/home');
        await wait(900);
        await bookMenu(doc, 'edit');
        const form = doc.querySelector('.abp-edit.formDialog form'), cover = form.querySelector('[name="cover"]');
        let made = 0;
        const released = [];
        w.URL.createObjectURL = () => 'blob:' + (++made);
        w.URL.revokeObjectURL = url => released.push(url);
        const pickFile = file => {
            Object.defineProperty(cover, 'files', { value: file ? [file] : [], configurable: true });
            cover.dispatchEvent(new w.Event('change'));
        };
        const preview = () => (form.querySelector('.abp-edit-image img') || {}).src;
        pickFile(new w.File(['a'], 'a.png'));
        check('cover preview: a picked file shows through a blob address, nothing released yet', preview() === 'blob:1' && released.length === 0, preview() + ' ' + released);
        pickFile(new w.File(['b'], 'b.png'));
        check('cover preview: another pick releases the first', preview() === 'blob:2' && released.join() === 'blob:1', preview() + ' ' + released);
        pickFile(null);
        check('cover preview: a pick taken back releases it', released.join() === 'blob:1,blob:2', String(released));
        pickFile(new w.File(['c'], 'c.png'));
        form.closest('.formDialog').querySelector('.btnCancel').click();
        await wait(400);
        check('cover preview: the dialog closed releases the last, each once', !doc.querySelector('.abp-edit.formDialog') && released.join() === 'blob:1,blob:2,blob:3', String(released));
        w.close();
    }

    // ---------------- from a device controlling another at 1.1x, the place sent with Add bookmark, Add chapter here and
    // Move start here is in whole ticks (dogear-remote-fractional-ticks): worked out from the other device's last report
    // and its speed, it often had a fraction, which the server refuses (its ticks are long)
    {
        const subs = [];
        const { w, calls, doc, pm } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
        const session = { Id: 'sessB', NowPlayingItem: { Id: A1 }, LastPlaybackCheckIn: 'report 1', PlayState: { PositionTicks: 12 * MIN, IsPaused: false } };
        pm.setActivePlayer(sessionPlayer(() => session), sessionTarget('sessB', ['SendKey', 'SendString', 'DisplayMessage']));
        await wait(1300);
        await openQueue(w);
        castSend(subs, 'sessB', 'sessA', 'state', { tab: 't1', book: 'book1', pos: 12 * MIN, paused: false, rate: 1.1, boost: false, boostOk: true, sleep: null });
        await wait(300);
        const whole = n => typeof n === 'number' && Number.isInteger(n) && n > 12 * MIN;
        // The place has a fraction at most moments, not at all: several, a few ms apart (0.1 ms of page time at 1.1x is
        // 1100 ticks; 1 ms is 11000: whole. The reports' own times make the fractions).
        const places = [];
        w.Date.now = (now => () => now() + 0.37)(w.Date.now.bind(w.Date)); // a clock between whole milliseconds, as performance-based ones are
        const submit = text => submitPrompt(doc, text, 300);
        for (let i = 0; i < 4; i++) {
            await wait(137);
            doc.querySelector('.abp-player [data-act="bookmark"]').click();
            await wait(50);
            await submit('note');
        }
        posted(calls, 'Audiobooks/Books/book1/Bookmarks').forEach(c => places.push(c.body.PositionTicks));
        check('remote at 1.1x: Add bookmark sends whole ticks', places.length === 4 && places.every(whole), JSON.stringify(places));
        doc.querySelector('.abp-player [data-act="more"]').click();
        await wait(50);
        await pick(doc, 'chapter');
        await submit('New');
        const added = posted(calls, 'Audiobooks/Books/book1/Chapters').map(c => c.body.Chapters.find(x => x.Title === 'New'))[0];
        check('remote at 1.1x: Add chapter here sends whole ticks', !!added && whole(added.StartTicks), JSON.stringify(added));
        doc.querySelector('.abp-player .abp-chapter-list [data-chapter-menu="1"]').click();
        await wait(50);
        await pick(doc, 'move');
        await wait(200);
        const moved = posted(calls, 'Audiobooks/Books/book1/Chapters').map(c => c.body.Chapters).pop();
        check('remote at 1.1x: Move start here sends whole ticks', !!moved && moved.length === 3 && whole(moved[1].StartTicks), JSON.stringify(moved && moved[1]));
        w.close();
    }

    // ---------------- Identify shows the newest search's results (dogear-identify-stale-search): the search of the book's
    // own title, made as the dialog opens, answering after the admin's own search took its place
    {
        const { w, doc } = await setup('#/home');
        await wait(900);
        const held = []; // each search's query, and its answer to give
        const getJSON = w.ApiClient.getJSON;
        w.ApiClient.getJSON = url => (/Metadata\/Search/.test(url)
            ? new Promise((resolve, reject) => held.push({ title: new URL(url).searchParams.get('title'), resolve, reject })) : getJSON(url));
        const result = title => [{ Source: 'Audible', Id: title, Title: title, Authors: ['A'], Narrators: [], Score: 0.9 }];
        await bookMenu(doc, 'match');
        const dialog = doc.querySelector('.abp-match'), shown = () => dialog.querySelector('.abp-results').textContent;
        const typed = async title => {
            dialog.querySelector('[name=t]').value = title;
            dialog.querySelector('form').dispatchEvent(new w.Event('submit', { cancelable: true }));
            await wait(50);
        };
        await typed('Artemis');
        check('identify: the dialog\'s own search, then the admin\'s, both on their way', held.map(h => h.title).join() === 'Project Hail Mary,Artemis' && /Searching/.test(shown()), held.map(h => h.title).join());
        held[1].resolve(result('Artemis'));
        await wait(50);
        held[0].resolve(result('Project Hail Mary'));
        await wait(50);
        check('identify: the older search answering last doesn\'t take the newer one\'s place', /Artemis/.test(shown()) && !/Project Hail Mary/.test(shown()), shown());
        // The pick is from the list shown.
        dialog.querySelector('[data-result="0"]').click();
        await wait(100);
        check('identify: the row picked is the one shown', /Use "Artemis"/.test(doc.querySelector('.abp-confirm').textContent), doc.querySelector('.abp-confirm').textContent);
        doc.querySelector('.abp-confirm [data-id="cancel"]').click();
        await wait(200);
        // An older search failing, or answering, while a newer one is on its way: "Searching…" stays.
        await typed('Dune');
        await typed('Dune Messiah');
        held[2].reject({ status: 500 });
        await wait(50);
        check('identify: an older search failing leaves the newer one searching', /Searching/.test(shown()) && !/failed/.test(shown()), shown());
        held[3].reject({ status: 500 });
        await wait(50);
        check('identify: the newest search failing says so', /Search failed/.test(shown()), shown());
        w.close();
    }

    // ---------------- a confirm prompt shows a title as text (dogear-confirm-title-html): Jellyfin's own confirm takes its
    // text as HTML, so markup in a book's title was rendered and an image in it fetched. Jellyfin's confirm here puts
    // the text in as jellyfin-web's dialog does (innerHTML).
    {
        const shown = [];
        const titled = JSON.parse(JSON.stringify(single));
        titled.Book.Title = 'Dune <img src="/web/probe-image.png"> <u>under</u> <Prologue> & more';
        const { w, doc } = await setup('#/home', { 'Audiobooks/Books/book1': titled, 'Audiobooks/Home': { ContinueListening: [titled.Book], RecentlyAdded: [] },
            __deps: { confirm: o => { const box = doc.createElement('div'); box.innerHTML = o.text; shown.push(box); return Promise.reject(); } } });
        await wait(900);
        await bookMenu(doc, 'restart');
        const box = shown[0];
        check('confirm: asked through Jellyfin\'s own confirm', shown.length === 1, shown.length);
        check('confirm: a title with markup is shown as its text, no element made of it', !!box && box.children.length === 0 && box.textContent.includes(titled.Book.Title), box && box.innerHTML);
        w.close();
    }

    // ---------------- three low findings of the review before 0.9.7.0 (dogear-audiobooks-review-low 4, 6 and 7)
    // 4: a page opened again by Forward is closed the way Back would: its history entry isn't left behind
    {
        const { w, doc } = await setup('#/home');
        await wait(900);
        const chain = () => ((w.history.state || {}).usr || {}).abp || [];
        doc.querySelector('.abp-shelf .abp-card .cardText-first').click();
        await wait(150);
        w.history.back();
        await wait(250);
        w.history.forward();
        await wait(250);
        check('forward: the book page is open again, at its history entry', !!doc.querySelector('.abp-book') && chain().length === 1, chain().length);
        doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await wait(250);
        check('forward: closed with Escape, the history is back at the entry before it', !doc.querySelector('.abp-book') && chain().length === 0, chain().length);
        w.close();
    }
    // 6: the library page with a group named like something every object has
    {
        const books = ['constructor', '__proto__', 'toString'].map((name, i) => Object.assign({}, single.Book, { Id: 'named' + i, Title: 'Book ' + i, Author: name }));
        const { w, doc } = await setup('#/home', { 'Audiobooks/Books': books });
        await wait(900);
        doc.querySelector('.abp-shelf [data-act="browse"]').click();
        await wait(400);
        const names = [...doc.querySelectorAll('.abp-browser .abp-group-title')].map(g => g.getAttribute('data-group')).sort().join();
        check('library page: authors named "constructor", "__proto__" and "toString" are groups like any other', names === '__proto__,constructor,toString', names || doc.querySelector('.abp-browser').textContent.slice(0, 80));
        w.close();
    }
    // 7: Identify shows book 0 of a series with its number
    {
        const results = [{ Source: 'Audible', Id: 'a', Title: 'Prequel', Authors: ['A'], Narrators: [], Score: 0.9, Series: 'Saga', SeriesIndex: 0 },
            { Source: 'Audible', Id: 'b', Title: 'Alone', Authors: ['A'], Narrators: [], Score: 0.8, Series: 'Saga', SeriesIndex: null }];
        const { w, doc } = await setup('#/home', { 'Audiobooks/Books/book1/Metadata/Search': results });
        await wait(900);
        await bookMenu(doc, 'match');
        const rows = [...doc.querySelectorAll('.abp-match .abp-result')].map(r => r.textContent);
        check('identify: book 0 of a series shows its number; a book with none shows the series alone', rows.length === 2 && /Saga #0 /.test(rows[0]) && /Saga · match/.test(rows[1]), rows.join(' | '));
        w.close();
    }

    // ---------------- the player follows an edit made while the book is paused (dogear-player-chapters-stale): its chapter
    // list kept the old rows after a rename, a delete or an add away from the chapter playing (nothing its redraw looks
    // at had changed), and its title, author line and cover stayed until another book played. The fake server gives
    // back what was saved.
    {
        const book = JSON.parse(JSON.stringify(single));
        book.Book.ImageTag = 'tag1';
        const { w, doc, routes } = await setup('#/home', { 'Audiobooks/Books/book1': book });
        const ajax = w.ApiClient.ajax;
        w.ApiClient.ajax = req => {
            if (/\/Chapters$/.test(req.url)) {
                const d = routes['Audiobooks/Books/book1'], list = JSON.parse(req.data).Chapters.slice().sort((x, y) => x.StartTicks - y.StartTicks);
                d.Chapters = list.map((c, i) => ({ Index: i, Title: c.Title, FileIndex: 0, ItemId: d.Files[0].ItemId, StartTicks: c.StartTicks, BookStartTicks: c.StartTicks,
                    DurationTicks: (i + 1 < list.length ? list[i + 1].StartTicks : 30 * MIN) - c.StartTicks }));
            }
            return ajax(req);
        };
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60, { paused: true });
        await wait(1300);
        await openQueue(w);
        const player = doc.querySelector('.abp-player');
        const rows = () => [...player.querySelectorAll('.abp-chapter-list [data-chapter]')].map(r => r.querySelector('.listItemBodyText').textContent).join('|');
        const menuOf = async index => { player.querySelector('.abp-chapter-list [data-chapter-menu="' + index + '"]').click(); await wait(50); };
        const submit = text => submitPrompt(doc, text, 400);
        check('player, paused in chapter 2: its three chapters', rows() === 'Chapter 1|Chapter 2|Chapter 3', rows());
        await menuOf(1);
        await pick(doc, 'rename');
        await submit('The Petrova Line');
        check('player, paused: the chapter playing renamed shows', rows() === 'Chapter 1|The Petrova Line|Chapter 3', rows());
        await menuOf(2);
        await pick(doc, 'rename');
        await submit('Astrophage');
        check('player, paused: another chapter renamed shows', rows() === 'Chapter 1|The Petrova Line|Astrophage', rows());
        await menuOf(2);
        await pick(doc, 'delete');
        doc.querySelector('.abp-confirm [data-id="ok"]').click();
        await wait(400);
        check('player, paused: a chapter deleted goes from the list', rows() === 'Chapter 1|The Petrova Line', rows());
        // Edit metadata from the player's menu: the title, the author line and the cover.
        const head = () => [player.querySelector('.abp-title').textContent, player.querySelector('.nowPlayingArtist [data-act="info"]').textContent,
            /tag=(\w+)/.exec(player.querySelector('.abp-player-cover').src)[1]].join(' | ');
        const cover = player.querySelector('.abp-player-cover'), favourite = player.querySelector('[data-act="favorite"]');
        check('player: the book\'s title, author and cover', head() === 'Project Hail Mary | Andy Weir | tag1', head());
        const edited = routes['Audiobooks/Books/book1'];
        Object.assign(edited.Book, { Title: 'Hail Mary', Author: 'A. Weir', Series: 'Standalones', SeriesIndex: 2, ImageTag: 'tag2' });
        player.querySelector('[data-act="more"]').click();
        await wait(50);
        await pick(doc, 'edit');
        await wait(150);
        doc.querySelector('.abp-edit.formDialog form').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(700);
        check('player, paused: an edit of the book shows in its title, author line and cover', head() === 'Hail Mary | A. Weir \u00b7 Standalones #2 | tag2', head());
        check('player: ... drawn in place, the page not built again', player.querySelector('.abp-player-cover') === cover && player.querySelector('[data-act="favorite"]') === favourite);
        w.close();
    }

    // ================================================================ R2's fixes: a start's controls
    // The R2 plan's fixes in audiobooks.js's starts, one sub-section each, as their commits come.

    // ---------------- fix 3: a paused book stays paused across files (rule of 14 Dec; dogear-device-pause-during-
    // start-failed). Book 2 (one file per chapter) simply paused, no start on its way, then a move into another file:
    // DogEar's own, or Jellyfin's Next and Previous (a headset's, the lock screen's), which are DogEar's chapter moves
    // while the book is paused. It stays paused at the new place, and Play plays from there. The player takes a second
    // to change files (as jellyfin-web asks the server how to stream each).
    const pausedMoves = [
        ['Jellyfin\'s Next', 0, 60, t => t.pm.nextTrack(), 1],
        ['Jellyfin\'s Previous', 1, 2, t => t.pm.previousTrack(), 0],
        ['DogEar\'s Next', 0, 60, t => t.doc.querySelector('.abp-player [data-act="next"]').click(), 1],
        ['DogEar\'s skip back', 1, 5, t => t.doc.querySelector('.abp-player [data-act="back"]').click(), 0],
        ['a chapter picked', 0, 60, t => t.doc.querySelector('.abp-player [data-chapter="2"]').click(), 2]
    ];
    for (const [how, from, at, move, to] of pausedMoves) {
        const t = await setup('#/home', { __play: placedPlay, __pm: { delay: 1000 } });
        const { w, doc, calls, hub } = t;
        await addAudio(w, multiFiles[from].ItemId, at);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        button().click();
        await wait(500);
        const paused = hub.element().paused;
        move(t);
        const starts = () => posted(calls, 'Audiobooks/Books/book2/Play').length;
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[to].ItemId, 8000);
        await wait(2500);
        const item = hub.item() && hub.item().Id, stayed = hub.element().paused, title = button().title;
        check(`paused, then ${how} into another file: it stays paused there`, paused && starts() === 1 && item === multiFiles[to].ItemId && stayed && title === 'Play',
            { paused, starts: starts(), item, stayed, title });
        const placed = hub.element().currentTime;
        button().click();
        await wait(1500);
        check(`...and Play plays it from there`, hub.item().Id === multiFiles[to].ItemId && !hub.element().paused && hub.element().currentTime >= placed && starts() === 1,
            { item: hub.item().Id, paused: hub.element().paused, placed, t: hub.element().currentTime, starts: starts() });
        w.close();
    }
    {
        // The same while the player holds nothing between the two files: DogEar's Play takes the kept Pause back
        // (pauseBetween), and the file plays as it comes.
        const { w, doc, hub } = await setup('#/home', { __play: placedPlay, __pm: { delay: 1000 } });
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        button().click();
        await wait(500);
        doc.querySelector('.abp-player [data-act="next"]').click();
        await waitFor(() => !hub.item(), 5000);
        const empty = !hub.item();
        button().click();
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[1].ItemId, 6000);
        await wait(1500);
        check('paused, DogEar\'s Next, then its Play while the player holds nothing: the next file plays', empty && hub.item().Id === multiFiles[1].ItemId
            && !hub.element().paused && button().title === 'Pause', { empty, item: hub.item() && hub.item().Id, paused: hub.element().paused, title: button().title });
        w.close();
    }
    for (const [how, press] of [
        ['the bar\'s button (playPause)', t => t.pm.playPause()],
        ['the lock screen\'s or a headset\'s Play (unpause)', t => t.pm.unpause()],
        ['the bar\'s button naming DogEar\'s player', t => t.pm.playPause(t.hub.player)],
        ['the media session\'s Play, naming DogEar\'s player', t => t.pm.unpause(t.hub.player)]
    ]) {
        // And Jellyfin's own Play there (dogear-play-between-files-after-paused-move): DogEar's player, holding nothing,
        // is paused as the file the move stopped was (player.js "a pause between two files"), so the press is a Play
        // and fires its 'unpause', which takes the kept Pause back (watchPauseBetween): the file plays as it comes.
        const t = await setup('#/home', { __play: placedPlay, __pm: { delay: 1000 } });
        const { w, doc, hub, pm } = t;
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        button().click();
        await wait(500);
        doc.querySelector('.abp-player [data-act="next"]').click();
        await waitFor(() => !hub.item(), 5000);
        const empty = !hub.item() && pm.getCurrentPlayer() === hub.player, shown = pm.paused() === true;
        press(t);
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[1].ItemId, 6000);
        await wait(1500);
        check(`paused, DogEar's Next, then ${how} while the player holds nothing: the next file plays`, empty && shown && hub.item().Id === multiFiles[1].ItemId
            && !hub.element().paused && button().title === 'Pause', { empty, shown, item: hub.item() && hub.item().Id, paused: hub.element().paused, title: button().title });
        w.close();
    }
    {
        // A Pause kept for a start on its way (chapter 3 picked), then Jellyfin's Previous: DogEar's chapter move from
        // where that start goes, which keeps the Pause too.
        const { w, doc, calls, hub, pm } = await setup('#/home', { __play: slowPlay });
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await wait(200);
        button().click();
        await wait(100);
        pm.previousTrack();
        const starts = () => posted(calls, 'Audiobooks/Books/book2/Play').length;
        await waitFor(() => starts() === 2 && !!hub.item() && hub.item().Id === multiFiles[1].ItemId, 6000);
        await wait(1500);
        check('a Pause kept for a start on its way, then Jellyfin\'s Previous: it stays paused at the chapter before the one that start goes to',
            starts() === 2 && hub.item().Id === multiFiles[1].ItemId && hub.element().paused && button().title === 'Play',
            { starts: starts(), item: hub.item() && hub.item().Id, paused: hub.element().paused, title: button().title });
        w.close();
    }
    {
        // While the book plays, Jellyfin's Next stays jellyfin-web's own: it goes on through Jellyfin's queue to the
        // book's next file, with no start of DogEar's.
        const { w, calls, hub, pm } = await setup('#/home');
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        const index = pm.index;
        pm.nextTrack();
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[1].ItemId, 3000);
        await wait(500);
        check('the book playing, Jellyfin\'s Next: jellyfin-web\'s own (its queue\'s next file, no start of DogEar\'s)', pm.index === index + 1 && hub.item().Id === multiFiles[1].ItemId
            && !hub.element().paused && !posted(calls, 'Audiobooks/Books/book2/Play').length, { index: pm.index, item: hub.item() && hub.item().Id, starts: posted(calls, 'Audiobooks/Books/book2/Play').length });
        w.close();
    }
    for (const [how, prepare, expect] of [
        ['a song queued after the book', t => t.pm.queue({ items: [t.itemFor(SONG)] }), songPlays],
        ['repeat all', t => t.pm.setRepeatMode('RepeatAll'), t => !!t.hub.item() && t.hub.item().Id === multiFiles[0].ItemId]
    ]) {
        // Paused at the book's last chapter, Jellyfin's Next is jellyfin-web's own, as today: what Jellyfin's queue
        // holds next plays (the song after the book, or with repeat all the book's first file), as after the book's end.
        const t = await setup('#/home', { __own: true, __pm: { delay: 200 } });
        await addAudio(t.w, multiFiles[2].ItemId, 60);
        await wait(1300);
        await prepare(t);
        await wait(300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.pm.nextTrack();
        await waitFor(() => expect(t), 4000);
        check(`paused at the book's last chapter, ${how}, Jellyfin's Next: jellyfin-web's own, as after the book's end`, expect(t)
            && !posted(t.calls, 'Audiobooks/Books/book2/Play').length, { song: t.own.plays, item: t.hub.item() && t.hub.item().Id, index: t.pm.index });
        t.w.close();
    }
    {
        // Paused, DogEar's Next into skipped end credits: the book stays paused at their start, and ends at Play, where
        // the song queued after it plays (creditsEnd), as when it plays (dogear-paused-move-into-credits-plays-next;
        // before, it ended at the press, and the song played after a Pause).
        const t = await queuedDuring({ at: 20 * 60 });
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        const paused = t.a.paused;
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(3000);
        const waits = t.a.paused && !finished(t.calls) && !t.own.plays.length;
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await waitFor(() => songPlays(t), 4000);
        check('paused, DogEar\'s Next into skipped end credits: still paused, nothing finished; at Play the book finished (once), and the song queued after it plays',
            paused && waits && songPlays(t) && finished(t.calls) === 1 && !nextStarted(t.calls) && !stopSent(t.calls, t.pm), Object.assign({ waits }, atEnd(t)));
        t.w.close();
    }
    {
        // A stopped book is not playing here: a chapter tapped on its open player plays (a start of the book).
        const { w, doc, calls, hub, pm } = await setup('#/home', { __play: placedPlay, __pm: { delay: 200 } });
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        await pm.stop();
        await waitFor(() => !hub.item(), 3000);
        await wait(500);
        const open = !!doc.querySelector('.abp-player [data-chapter="1"]');
        if (open) {
            doc.querySelector('.abp-player [data-chapter="1"]').click();
        }
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[1].ItemId, 4000);
        await wait(1500);
        check('a stopped book, a chapter tapped on its player: it plays', open && hub.item().Id === multiFiles[1].ItemId && !hub.element().paused
            && posted(calls, 'Audiobooks/Books/book2/Play').length === 1, { open, item: hub.item() && hub.item().Id, paused: hub.element() && hub.element().paused });
        w.close();
    }

    // ---------------- fix 1: Next into skipped end credits before the server has answered a start within the book
    // (dogear-credits-before-answer). A song queued after the book, a chapter picked in Part 2 with the server's answer
    // held (answer: 'late' 1.5 s, 'fails' at 1.5 s, 'never'), then DogEar's Next into the skipped end credits 300 ms
    // on: the book ends once the start's answer has come and it has put the song back (or, with no answer, as with no
    // start), and Jellyfin's queue goes on to the song, not the next book of the series.
    const answered = how => (plan, q) => how === 'never' ? new Promise(() => {})
        : wait(how === 'after 21 s' ? 21000 : 1500).then(() => how === 'fails' ? Promise.reject(new Error('offline')) : atChapter(SPLIT)(plan, q));
    const creditsBeforeAnswer = async (how, opts = {}) => {
        const t = await queuedDuring({ routes: Object.assign({ __play: answered(how) }, SPLIT_ROUTES), file: SPLIT_IDS[0], at: 60 });
        await openQueue(t.w);
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="1"]').click();
        await wait(300);
        if (opts.before) {
            opts.before(t);
        }
        t.asked = Date.now();
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        return t;
    };
    const songOnly = t => songPlays(t) && finished(t.calls) === 1 && !nextStarted(t.calls) && !stopSent(t.calls, t.pm);
    for (const how of ['late', 'fails']) {
        const t = await creditsBeforeAnswer(how);
        await waitFor(() => songPlays(t) || nextStarted(t.calls) > 0, 5000);
        await wait(300);
        check(`a song queued after the book, a chapter picked in another file, then Next into the skipped end credits before the server has answered (${how === 'late' ? 'in 1.5 s' : 'failing at 1.5 s'}): Jellyfin's queue goes on to the song, the book finished (once), no next book, no Stop`,
            songOnly(t), queueNow(t));
        t.w.close();
    }
    {
        // ...the book's details failing meanwhile (asked for alongside the start): the start's answer is what is waited for.
        const t = await creditsBeforeAnswer('late', { before: t => {
            const real = t.w.ApiClient.getJSON;
            t.w.ApiClient.getJSON = function (url) {
                return /Audiobooks\/Books\/book5(\?|$)/.test(url) && Date.now() - t.asked < 3000 ? Promise.reject(new Error('offline')) : real.apply(this, arguments);
            };
        } });
        await waitFor(() => songPlays(t) || nextStarted(t.calls) > 0, 5000);
        await wait(300);
        check('...the book\'s details failing meanwhile: still the song, the book finished (once), no next book', songOnly(t), queueNow(t));
        t.w.close();
    }
    {
        // ...a Stop during the wait for the answer: the wait is over at once, the book only finished, nothing starts.
        const t = await creditsBeforeAnswer('late');
        await wait(300);
        t.pm.stop();
        await waitFor(() => finished(t.calls) !== 0 || nextStarted(t.calls) > 0, 1000);
        const soon = finished(t.calls) === 1;
        await wait(3000);
        check('...a Stop during the wait for the answer: the book finished (once) at once, no next book, no song, nothing playing',
            soon && finished(t.calls) === 1 && !nextStarted(t.calls) && !t.own.plays.length && !t.hub.item(), queueNow(t));
        t.w.close();
    }
    {
        // ...the answer never coming: 20 s from the start's request (planPending's bound), the book ends as with no start
        // on its way, the song kept in Jellyfin's queue (no play replaced it).
        const t = await creditsBeforeAnswer('never');
        await wait(15000);
        const early = finished(t.calls) === 0 && !nextStarted(t.calls) && !t.own.plays.length;
        await waitFor(() => songPlays(t) || nextStarted(t.calls) > 0, 8000);
        await wait(300);
        check('...the answer never coming: nothing for 15 s, then the book finished (once) and the song, no next book', early && songOnly(t), Object.assign({ early }, queueNow(t)));
        t.w.close();
    }
    {
        // ...and the device's clock set back meanwhile (a phone correcting its time): the book ends after the same 20 s.
        for (const [by, ms] of [['half a second', 500], ['an hour', 3600000]]) {
            const t = await creditsBeforeAnswer('never');
            await wait(5000);
            setClockBack(t.w, ms);
            await waitFor(() => songPlays(t) || nextStarted(t.calls) > 0, 16000);
            await wait(300);
            check(`...the clock set back ${by} meanwhile: the book finished (once) and the song all the same`, songOnly(t), queueNow(t));
            t.w.close();
        }
    }

    // ---------------- fix 2: a credits chapter picked while a start is on its way, then a skip within it
    // (dogear-credits-pick-then-skip). The credits book at 15:00, the server's answers 1.5 s on: a bookmark at 20:00
    // tapped on its page, Opening Credits picked on its player 50 ms later, then DogEar's skip forward (30 s) 100 ms
    // after that: the skip's start no longer clears the pick, so the credits play from 0:30. Then the same pick and
    // three skips, out of the credits: it plays from where they reached.
    for (const [how, skips] of [['within them', 1], ['out of them', 3]]) {
        const atPlace = (plan, q) => wait(1500).then(() => Object.assign(plan, { StartPositionTicks: q.chapterIndex != null
            ? credits.Chapters[Number(q.chapterIndex)].StartTicks : Number(q.bookPositionTicks || 0) }));
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, {
            'Audiobooks/Locate/fedc0000000000000000000000000005': { LibraryId: 'abc00000000000000000000000000001', BookId: 'book5', Author: 'J. Doe' },
            __play: atPlace
        }));
        const { w, doc, hub, routes } = t;
        routes['Audiobooks/Books/book5'] = Object.assign(JSON.parse(JSON.stringify(credits)),
            { Bookmarks: [{ Id: 'bm5', FileIndex: 0, PositionTicks: 20 * MIN, BookPositionTicks: 20 * MIN, Note: 'here' }] });
        await addAudio(w, CRED, 15 * 60);
        await wait(1300);
        w.location.hash = '#/details?id=fedc0000000000000000000000000005&serverId=srv1';
        await wait(800);
        doc.querySelector('.abp-book [data-bm="bm5"]').click();
        await wait(50);
        await openQueue(w);
        doc.querySelector('.abp-player .abp-chapter-list [data-chapter="0"]').click();
        for (let i = 0; i < skips; i++) {
            await wait(100);
            doc.querySelector('.abp-player [data-act="fwd"]').click();
        }
        await wait(6000);
        const at = hub.element() && hub.element().currentTime, playing = !!hub.element() && !hub.element().paused;
        check(skips === 1 ? 'opening credits picked while a start is on its way, then a skip forward within them: the credits play from there'
            : '...then skips forward out of them: it plays from where the skips reached, in Chapter 1',
        playing && (skips === 1 ? at >= 30 && at < 40 : at >= 90 && at < 100), { at, playing });
        w.close();
    }

    // ---------------- fix 4: the player page of a stopped book (dogear-stopped-book-controls). Book 1 at 12:00 with its
    // player open, then Stop (DogEar's): the page stays. Its skips and the slider pick where Play starts the book; they
    // and Stop send nothing to Jellyfin (it may play something else), and Play's request carries the place picked.
    // The seeks sent to Jellyfin's player since this call, every way it takes one.
    const seeksSent = t => {
        const calls = countCalls(t.pm, 'seek');
        return () => calls() + t.pm.nativeSeeks.length + t.pm.msSeeks.length;
    };
    const stoppedBook = async (extra = {}, file = A1, at = 12 * 60) => {
        const t = await setup('#/home', extra);
        t.a = await addAudio(t.w, file, at);
        await wait(1300);
        await openQueue(t.w);
        t.player = () => t.doc.querySelector('.abp-player');
        t.player().querySelector('[data-act="stop"]').click();
        await waitFor(() => !t.hub.item(), 3000);
        await wait(500);
        const seeks = seeksSent(t);
        t.sent = () => ({ seeks: seeks(), stops: t.pm.stopCalls, control: t.calls.filter(c => c.path === 'Audiobooks/Control').length });
        t.before = t.sent();
        t.plays = id => posted(t.calls, 'Audiobooks/Books/' + id + '/Play').map(c => c.query || {});
        return t;
    };
    const ticksOf = q => q && q.bookPositionTicks != null ? Number(q.bookPositionTicks) / TICKS : null;
    const near = (a, b, slack) => typeof a === 'number' && Math.abs(a - b) <= slack;
    {
        const t = await stoppedBook();
        const open = !!t.player();
        t.player().querySelector('[data-act="fwd"]').click();
        await wait(300);
        t.player().querySelector('[data-act="fwd"]').click();
        await wait(300);
        const slider = t.player().querySelector('input[type="range"]');
        const shown = slider && Number(slider.value);
        t.player().querySelector('[data-act="stop"]').click();
        await wait(300);
        const sent = t.sent();
        check('a stopped book\'s player: two skips forward and Stop send nothing to Jellyfin (no seek, no Stop, no Control request)', open
            && sent.seeks === t.before.seeks && sent.stops === t.before.stops && sent.control === t.before.control, { open, before: t.before, sent });
        t.player().querySelector('[data-act="play"]').click();
        await wait(1500);
        const q = t.plays('book1')[0];
        check('...then Play: the book starts 60 s on from where it stopped (the two skips added up)', near(ticksOf(q), 13 * 60, 2) && !q.fromStart, { q, shown });
        t.w.close();
    }
    {
        // A chapter the book no longer has tapped there: the player is back at the book's place, where a skip counts from.
        const t = await stoppedBook({ __play: chapterGone });
        const rows = t.player().querySelectorAll('[data-chapter]');
        rows[rows.length - 1].click();
        rows[rows.length - 1].click(); // twice, before the answer
        await wait(1500);
        t.player().querySelector('[data-act="fwd"]').click();
        await wait(300);
        t.player().querySelector('[data-act="play"]').click();
        await wait(1500);
        const plays = t.plays('book1');
        check('a stopped book\'s player: a chapter the book no longer has, then a skip and Play: 30 s on from where it stopped', rows.length > 1 && plays.length === 3
            && plays[0].chapterIndex === String(rows.length - 1) && near(ticksOf(plays[2]), 12 * 60 + 30, 2), plays);
        t.w.close();
    }
    {
        // The player's slider, after a render: the place shown and Play's place are where it was dragged.
        const t = await stoppedBook();
        const slider = t.player().querySelector('input[type="range"]');
        slider.value = String(Number(slider.max || 1000) / 2);
        slider.dispatchEvent(new t.w.Event('change'));
        await wait(1200);
        t.player().querySelector('[data-act="play"]').click();
        await wait(1500);
        const q = t.plays('book1')[0], sent = t.sent();
        check('a stopped book\'s player: the slider dragged, then Play: nothing sent meanwhile, and the book starts where it was dragged',
            ticksOf(q) !== null && Math.abs(ticksOf(q) - 12 * 60) > 30 && sent.seeks === t.before.seeks && sent.control === t.before.control, { q, sent });
        t.w.close();
    }
    {
        // Into another file of book 2 (three files of 5:00): a skip back from 0:10 into Part 1, then the book page's Play.
        const t = await stoppedBook({ __play: placedPlay, ...BOOK2_LOCATE },
            multiFiles[1].ItemId, 10);
        t.player().querySelector('[data-act="back"]').click();
        await wait(300);
        const sent = t.sent(), early = t.plays('book2').length;
        t.w.location.hash = '#/details?id=' + BOOK2_PAGE + '&serverId=srv1';
        await wait(800);
        const play = t.doc.querySelector('.abp-book [data-act="resume"]');
        if (play) {
            play.click();
        }
        await waitFor(() => !!t.hub.item(), 4000);
        await wait(500);
        const q = t.plays('book2')[0];
        check('a stopped book\'s player: a skip back into another file, then the book page\'s Play: nothing sent, and the book starts at the place picked, in Part 1',
            !!play && !early && sent.seeks === t.before.seeks && sent.control === t.before.control && near(ticksOf(q), 5 * 60 + 10 - 30, 2)
            && t.hub.item().Id === multiFiles[0].ItemId, { play: !!play, early, sent, q, item: t.hub.item() && t.hub.item().Id });
        t.w.close();
    }
    {
        // Play from beginning (the book page's) after a skip: the book's start, not the place picked.
        const t = await stoppedBook({ __play: plan => wait(1500).then(() => plan) });
        t.player().querySelector('[data-act="fwd"]').click();
        await wait(300);
        t.w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        t.doc.querySelector('.abp-book [data-act="restart"]').click();
        await wait(50);
        t.doc.querySelector('.abp-confirm [data-id="ok"]').click();
        await waitFor(() => !!t.hub.item(), 4000);
        await wait(500);
        const q = t.plays('book1')[0];
        check('a stopped book, a skip, then Play from beginning: from the book\'s start, not the place picked', q && q.fromStart === 'true' && q.bookPositionTicks == null
            && t.hub.element().currentTime < 2, { q, t: t.hub.element() && t.hub.element().currentTime });
        t.w.close();
    }
    for (const [how, at, press] of [['skip forward into the skipped end credits, then Play', 27 * 60 + 50, ['fwd', 'play']], ['Next into the skipped end credits', 15 * 60, ['next']]]) {
        // The credits book: a place in its skipped end credits is kept like any other, and Play starts it there, where
        // it ends at once (the listener picked a place past its end); Next into them ends the book, as before the fix.
        const t = await stoppedBook(Object.assign({}, CRED_ROUTES, { __play: (plan, q) => Object.assign(plan, { StartPositionTicks: Number(q.bookPositionTicks || 0) }) }), CRED, at);
        const finishedBefore = finished(t.calls);
        for (const act of press) {
            t.player().querySelector('[data-act="' + act + '"]').click();
            await wait(act === 'play' ? 3000 : 300);
        }
        await wait(1500);
        const q = t.plays('book5')[0];
        check(`a stopped credits book, ${how}: the book finished (once)${press.length > 1 ? ', started at the place picked' : ''}`, finishedBefore === 0 && finished(t.calls) === 1
            && (press.length === 1 || near(ticksOf(q), 28 * 60 + 20, 2)), { finished: finished(t.calls), q, next: nextStarted(t.calls) });
        t.w.close();
    }
    {
        // A song playing in Jellyfin's own player after the book stopped: the skips don't seek it, Stop doesn't stop it.
        const t = await stoppedBook({ __own: true });
        await t.pm.play({ items: [t.itemFor(SONG)] });
        await waitFor(() => songPlays(t), 3000);
        await wait(300);
        t.before = t.sent();
        t.player().querySelector('[data-act="back"]').click();
        await wait(300);
        t.player().querySelector('[data-act="stop"]').click();
        await wait(300);
        const sent = t.sent();
        check('a stopped book\'s player while a song plays in Jellyfin\'s player: its skip back and Stop leave the song alone',
            songPlays(t) && sent.seeks === t.before.seeks && sent.stops === t.before.stops && sent.control === t.before.control, { sent, before: t.before });
        t.w.close();
    }

    // ---------------- fix 5: a start of another book whose play fails before it reaches the player
    // (dogear-failed-start-shows-new-book). Book 1 playing at 12:00; book 2 started from its page; Jellyfin's play of
    // book 2's files (the server's answer 1.5 s on) rejects, its item lookup failing in an outage, once, so the start
    // watch's retry plays it, or twice, so book 1 plays on: DogEar shows book 1 again as that play fails, and a skip
    // moves book 1 from its own place (it showed book 2 at 0:00 and sought book 1 to 0:30).
    const failingStart = async (rejects, beforeClick) => {
        const t = await setup('#/home', { ...BOOK2_LOCATE,
            __play: placedPlay });
        t.a = await addAudio(t.w, A1, 12 * 60);
        await wait(1300);
        const play = t.pm.play;
        t.rejected = 0;
        t.pm.play = function (o) {
            if (o && o.ids && o.ids.some(id => MULTI_IDS.includes(id)) && t.rejected < rejects) {
                t.rejected++;
                return Promise.reject(new Error('item lookup failed'));
            }
            return play.apply(this, arguments);
        };
        t.w.location.hash = '#/details?id=' + BOOK2_PAGE + '&serverId=srv1';
        await wait(800);
        if (beforeClick) {
            beforeClick(t);
        }
        t.doc.querySelector('.abp-book [data-act="resume"]').click();
        return t;
    };
    const playerTitle = t => (t.doc.querySelector('.abp-player .abp-title') || {}).textContent;
    const sliderAt = t => Number(t.doc.querySelector('.abp-player input[type="range"]').value);
    {
        const t = await failingStart(2);
        await wait(300);
        await openQueue(t.w);
        await wait(300);
        const during = playerTitle(t);
        await wait(2000);
        const failed = playerTitle(t);
        await wait(18000);
        const shown = playerTitle(t), at = t.a.currentTime;
        t.doc.querySelector('.abp-player [data-act="fwd"]').click();
        await wait(1500);
        check('a start of another book whose play fails twice: the book playing shown as that play fails, and after (it stays shown while the server answers)',
            t.rejected === 2 && during === 'Project Hail Mary' && failed === 'Project Hail Mary' && shown === 'Project Hail Mary'
            && t.hub.item().Id === A1, { rejected: t.rejected, during, failed, shown, item: t.hub.item() && t.hub.item().Id });
        check('...and a skip forward moves it on from its own place', t.hub.item().Id === A1 && near(t.hub.element().currentTime, at + 30, 3) && !t.hub.element().paused,
            { at, t: t.hub.element().currentTime });
        t.w.close();
    }
    {
        const t = await failingStart(1);
        await waitFor(() => !!t.hub.item() && MULTI_IDS.includes(t.hub.item().Id), 15000);
        await openQueue(t.w);
        await wait(1500);
        check('a start of another book whose play fails once: the start watch\'s retry plays it, and it is shown', t.rejected === 1 && playerTitle(t) === 'The Final Empire'
            && t.hub.item().Id === multiFiles[0].ItemId, { rejected: t.rejected, shown: playerTitle(t), item: t.hub.item() && t.hub.item().Id });
        t.w.close();
    }
    {
        // A skip while the server's answer for that start is awaited moves the book shown, the one playing; then the
        // start fails, and that book plays on from there, shown.
        const t = await failingStart(2);
        await wait(300);
        await openQueue(t.w);
        await wait(200);
        t.doc.querySelector('.abp-player [data-act="fwd"]').click();
        await wait(20000);
        check('a start of another book awaiting the server, a skip forward, then its play fails twice: the book playing moved 30 s on, shown, no start of its own',
            playerTitle(t) === 'Project Hail Mary' && t.hub.item().Id === A1 && near(t.hub.element().currentTime, 12 * 60 + 30, 2)
            && posted(t.calls, 'Audiobooks/Books/book2/Play').length === 1 && !posted(t.calls, 'Audiobooks/Books/book1/Play').length,
            { shown: playerTitle(t), item: t.hub.item() && t.hub.item().Id, t: t.hub.element().currentTime });
        t.w.close();
    }

    // ---------------- fix 6: look's request for the playing book's details failing while a newer one is on its way
    // (dogear-detail-fail-no-book). The player's request fails at 300 ms; the book page's, opened 100 ms on, answers at
    // 1.5 s: the player shows the book as that answer comes, from it (no further request), not 5 s after the failure.
    // failFirstDetail: book 1's details failing at the first request (the player's), second(answer) at the second (the
    // page's), the rest answered; the count of requests, as a function.
    const failFirstDetail = (w, second) => {
        const getJSON = w.ApiClient.getJSON;
        let n = 0;
        w.ApiClient.getJSON = url => {
            const r = getJSON(url);
            if (!/\/Audiobooks\/Books\/book1$/.test(new URL(url).pathname)) {
                return r;
            }
            return ++n === 1 ? wait(300).then(REFUSED) : n === 2 ? second(r) : r;
        };
        return () => n;
    };
    {
        const { w, doc } = await setup('#/home');
        await wait(500);
        const n = failFirstDetail(w, r => r.then(x => wait(1500).then(() => x)));
        await addAudio(w, A1, 60);
        await wait(100);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(1700);
        await openQueue(w);
        const title = doc.querySelector('.abp-player .abp-title'), shown = title && title.textContent;
        await wait(6000);
        check('the player\'s request for the playing book\'s details failing while the page\'s is on its way: the book shown as that one answers, with no further request',
            shown === 'Project Hail Mary' && n() === 2 && doc.querySelectorAll('.abp-player .abp-chapter-list [data-chapter]').length === 3, { shown, n: n() });
        w.close();
    }

    {
        // ...the page's request never answering: look asks again 5 s after the failure, as before (it never waits on a
        // newer request: the hang 5bc4d28 removed).
        const { w, doc } = await setup('#/home');
        await wait(500);
        const n = failFirstDetail(w, () => new Promise(() => {}));
        await addAudio(w, A1, 60);
        await wait(100);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(7000);
        await openQueue(w);
        const title = doc.querySelector('.abp-player .abp-title');
        check('...the page\'s request never answering: the player asks again 5 s on and shows the book', !!title && title.textContent === 'Project Hail Mary' && n() === 3,
            { n: n(), title: title && title.textContent });
        w.close();
    }

    {
        // ...and Jellyfin's UserDataChanged while the page's request is on its way (as a favourite or a progress report
        // brings it), which empties the cache of details: the book still shown as that answer comes, with no further
        // request (found live: the answer went to the emptied copy, and look waited the 5 s).
        const subs = [];
        const { w, doc } = await setup('#/home', { __api: () => ({ subscribe: (types, fn) => { subs.push({ types, fn }); return () => {}; } }) });
        await wait(500);
        const n = failFirstDetail(w, r => r.then(x => wait(1500).then(() => x)));
        await addAudio(w, A1, 60);
        await wait(100);
        w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(500);
        subs.filter(x => x.types.includes('UserDataChanged')).forEach(x => x.fn({ MessageType: 'UserDataChanged', Data: {} }));
        await wait(1200);
        await openQueue(w);
        const title = doc.querySelector('.abp-player .abp-title'), shown = title && title.textContent;
        await wait(6000);
        check('...a UserDataChanged message while the page\'s request is on its way: still shown as it answers, with no further request',
            subs.length > 0 && shown === 'Project Hail Mary' && n() === 2, { subs: subs.length, shown, n: n() });
        w.close();
    }

    // ---------------- fix 7: the repeat mode kept through a start within the book (dogear-repeat-mode-kept). A start's
    // play makes the book's files Jellyfin's new queue, and jellyfin-web's new queue is at Repeat off (playqueuemanager.js
    // 42); the mode read as the start plays is put back once its play has settled, while the queue holds the book.
    const repeatStart = async (opts = {}) => {
        const t = await setup('#/home', { __own: true, __play: opts.play || atChapter(multi) });
        await addAudio(t.w, MULTI_IDS[0], 60);
        await wait(300);
        if (opts.song) {
            await t.pm.queue({ items: [t.itemFor(SONG)] });
        }
        if (opts.mode) {
            t.pm.setRepeatMode(opts.mode);
        }
        await openQueue(t.w);
        return t;
    };
    const pickChapter = (t, i) => t.doc.querySelector(`.abp-player .abp-chapter-list [data-chapter="${i}"]`).click();
    const repeatNow = t => Object.assign({ mode: t.pm.getRepeatMode() }, queueNow(t));
    {
        const t = await repeatStart({ mode: 'RepeatAll' });
        pickChapter(t, 2);
        await waitFor(() => playingItem(t) === MULTI_IDS[2]);
        await wait(500);
        check('repeat all, then a chapter picked in another file, nothing else queued: it plays there, still at repeat all', playingItem(t) === MULTI_IDS[2]
            && t.pm.getRepeatMode() === 'RepeatAll', repeatNow(t));
        t.w.close();
    }
    {
        const t = await repeatStart({ mode: 'RepeatAll', song: true });
        pickChapter(t, 2);
        await waitFor(() => playingItem(t) === MULTI_IDS[2] && t.pm.playlist.length === 4);
        await wait(500);
        check('...the same with a song queued after the book: still at repeat all, and the song still after the book', playingItem(t) === MULTI_IDS[2]
            && t.pm.getRepeatMode() === 'RepeatAll' && queueIds(t) === [...MULTI_IDS, SONG].join(), repeatNow(t));
        t.w.close();
    }
    {
        // Repeat one set while the server's answer for the start is awaited, before the start reads the mode: it stands.
        const t = await repeatStart({ play: (plan, q) => wait(1000).then(() => atChapter(multi)(plan, q)) });
        pickChapter(t, 2);
        await wait(300);
        t.pm.setRepeatMode('RepeatOne');
        await waitFor(() => playingItem(t) === MULTI_IDS[2], 4000);
        await wait(500);
        check('...repeat one set while the server\'s answer is awaited: it plays there at repeat one', playingItem(t) === MULTI_IDS[2]
            && t.pm.getRepeatMode() === 'RepeatOne', repeatNow(t));
        t.w.close();
    }
    {
        const t = await repeatStart({ mode: 'RepeatAll' });
        pickChapter(t, 1);
        pickChapter(t, 2);
        await waitFor(() => playingItem(t) === MULTI_IDS[2], 4000);
        await wait(1000);
        check('...repeat all, two chapters in other files picked at once: the second plays, still at repeat all', playingItem(t) === MULTI_IDS[2]
            && t.pm.getRepeatMode() === 'RepeatAll', repeatNow(t));
        t.w.close();
    }
    {
        // A song played through Jellyfin before the start's play has settled (its promise held 1.5 s once the book plays):
        // that queue isn't the book's, and stays at Repeat off.
        const t = await repeatStart({ mode: 'RepeatAll' });
        const play = t.pm.play;
        t.pm.play = function (o) {
            const r = play.apply(this, arguments);
            return o && o.ids && o.ids.includes(MULTI_IDS[0]) ? r.then(v => wait(1500).then(() => v)) : r;
        };
        pickChapter(t, 2);
        await waitFor(() => playingItem(t) === MULTI_IDS[2], 4000);
        const book = t.pm.getRepeatMode();
        await play.call(t.pm, { items: [t.itemFor(SONG)] });
        await waitFor(() => songPlays(t), 4000);
        await wait(2000);
        check('...repeat all, a chapter in another file, then a song played through Jellyfin before that play settles: the song plays at repeat off',
            book === 'RepeatNone' && songPlays(t) && queueIds(t) === SONG && t.pm.getRepeatMode() === 'RepeatNone', Object.assign({ book }, repeatNow(t)));
        t.w.close();
    }

    // A mode the listener sets while the start's stream loads (the file's PlaybackInfo held 1.5 s), after the start read
    // the mode: it stands, Repeat off too, rather than the mode read (dogear-repeat-set-during-start-lost).
    for (const [from, set] of [['RepeatAll', 'RepeatOne'], ['RepeatAll', 'RepeatNone'], [null, 'RepeatOne']]) {
        const t = await repeatStart({ mode: from });
        const release = gateNext(t.deps, MULTI_IDS[2]);
        pickChapter(t, 2);
        await wait(700);
        const before = t.pm.getRepeatMode(), asked = t.calls.some(c => /\/Play$/.test(c.path));
        t.pm.setRepeatMode(set);
        await wait(800);
        release();
        await waitFor(() => playingItem(t) === MULTI_IDS[2], 4000);
        await wait(1000);
        check(`${from || 'RepeatNone'}, a chapter in another file, then ${set} set while its stream loads: it plays there at ${set}`, asked && playingItem(t) === MULTI_IDS[2]
            && t.pm.getRepeatMode() === set, Object.assign({ before, asked }, repeatNow(t)));
        t.w.close();
    }

    {
        // Repeat off chosen as the start's put-back reads the queue, that read slow (another plugin's getPlaylist): it
        // stands (final review round of dogear-repeat-set-during-start-lost; found: Repeat all put back over it).
        const t = await repeatStart({ mode: 'RepeatAll' });
        // Once the file plays, a read of the queue (the put-back's) is slow, and Repeat off is set during it.
        const getPlaylist = t.pm.getPlaylist;
        let during = 0;
        t.pm.getPlaylist = function () {
            if (playingItem(t) !== MULTI_IDS[2] || during) {
                return getPlaylist.apply(this, arguments);
            }
            during = 1;
            setTimeout(() => { t.pm.setRepeatMode('RepeatNone'); during = 2; }, 300);
            return wait(1500).then(() => getPlaylist.apply(this, arguments));
        };
        pickChapter(t, 2);
        await waitFor(() => during === 2, 6000);
        await wait(2500);
        check('repeat all, a chapter in another file, Repeat off set as the put-back reads the queue slowly: it stands', during === 2 && t.pm.getRepeatMode() === 'RepeatNone',
            Object.assign({ during }, repeatNow(t)));
        t.w.close();
    }
    // A paused book, then another of its files picked in Now Playing's queue (jellyfin-web's setCurrentPlaylistItem):
    // it goes there and stays paused, as Jellyfin's Next does while it is paused (dogear-paused-queue-pick-plays; found:
    // the picked file played).
    for (const pick of [2, 0]) {
        const t = await repeatStart({ play: placedPlay }); // the server's plan by the place asked for
        await addAudio(t.w, MULTI_IDS[1], 60);
        await wait(1000);
        t.pm.pause();
        await wait(500);
        await pickInQueue(t, pick);
        await waitFor(() => playingItem(t) === MULTI_IDS[pick], 4000);
        await wait(1500);
        const a = t.hub.element();
        check(`a paused book, its file ${pick + 1} picked in Jellyfin's queue: it goes there, still paused`, playingItem(t) === MULTI_IDS[pick] && !!a && a.paused,
            { item: playingItem(t), paused: a && a.paused, t: a && a.currentTime });
        t.w.close();
    }

    {
        // The slider dragged to the end of a chapter that ends its file, the book paused: the next file, still paused
        const t = await repeatStart({ play: placedPlay });
        await addAudio(t.w, MULTI_IDS[0], 60);
        await wait(1000);
        await openQueue(t.w);
        t.pm.pause();
        await wait(500);
        const range = t.doc.querySelector('.abp-player .abp-range');
        range.value = 1000;
        range.dispatchEvent(new t.w.Event('change', { bubbles: true }));
        await waitFor(() => playingItem(t) === MULTI_IDS[1], 4000);
        await wait(1500);
        const a = t.hub.element();
        check('a paused book, the slider dragged to the end of its file\'s last chapter: at the next file\'s start, still paused', playingItem(t) === MULTI_IDS[1] && !!a && a.paused,
            { item: playingItem(t), paused: a && a.paused, t: a && a.currentTime });
        t.w.close();
    }

    // ---------------- fix 8: Jellyfin's own Pause between two files (dogear-pause-between-button): the lock screen's, a
    // headset's or Jellyfin's bar's (playbackManager.pause) while the book changes files reaches only the player, which
    // keeps it for the next file: DogEar shows it at once (the button, the sleep timer standing still), not when the
    // next file comes; Jellyfin's Play after it, still between the files, the same.
    {
        const { w, doc, calls, hub, media, deps, pm } = await setup('#/home');
        const a = await addAudio(w, multiFiles[0].ItemId, 4 * 60);
        await wait(1300);
        await openQueue(w);
        await setSleep(doc, '30');
        const release = gateNext(deps, multiFiles[1].ItemId);
        media.finish(a);
        await wait(300);
        const between = !hub.item();
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        const label = () => doc.querySelector('.abp-player .abp-sleep-label').textContent;
        pm.pause();
        await wait(100);
        const shown = button().title, sleepAt = label();
        await wait(10000); // the next file 10 s in coming (inside the 15 s player.js gives a change)
        check('Jellyfin\'s Pause between two files: DogEar shows Play at once', between && shown === 'Play' && button().title === 'Play', { between, shown, now: button().title });
        release();
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[1].ItemId, 2000);
        await wait(1000);
        check('...the next file paused as it starts, no new start, and the sleep timer stood still from the Pause on', hub.item().Id === multiFiles[1].ItemId && hub.element().paused
            && button().title === 'Play' && label() === sleepAt && !posted(calls, 'Audiobooks/Books/book2/Play').length,
            { item: hub.item() && hub.item().Id, paused: hub.element().paused, title: button().title, sleepAt, label: label() });
        w.close();
    }
    {
        const { w, doc, calls, hub, media, deps, pm } = await setup('#/home');
        const a = await addAudio(w, multiFiles[0].ItemId, 4 * 60);
        await wait(1300);
        await openQueue(w);
        const release = gateNext(deps, multiFiles[1].ItemId);
        media.finish(a);
        await wait(300);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        pm.pause();
        await wait(100);
        const paused = button().title;
        pm.unpause();
        await wait(100);
        const shown = button().title;
        release();
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[1].ItemId, 2000);
        await wait(1000);
        check('...Jellyfin\'s Pause then its Play, both between two files: DogEar shows Pause again at once, and the next file plays', paused === 'Play' && shown === 'Pause'
            && hub.item().Id === multiFiles[1].ItemId && !hub.element().paused && button().title === 'Pause' && !posted(calls, 'Audiobooks/Books/book2/Play').length,
            { paused, shown, item: hub.item() && hub.item().Id, elementPaused: hub.element().paused, title: button().title });
        w.close();
    }
    {
        // ...while a start of DogEar's is on its way (a chapter in another file picked, the player holding nothing once
        // the old stream stopped for it): kept for that start, whose file is paused as it plays.
        const { w, doc, calls, hub, pm } = await setup('#/home', { __play: placedPlay, __pm: { delay: 1000 } });
        await addAudio(w, multiFiles[0].ItemId, 60);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await waitFor(() => !hub.item(), 5000);
        const between = !hub.item();
        pm.pause();
        await wait(100);
        const shown = button().title;
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[2].ItemId, 6000);
        await wait(12000); // past the start watch's 8 s: paused on purpose, not a start that failed to play
        check('...Jellyfin\'s Pause while a start of DogEar\'s is on its way, the player holding nothing: Play shown at once, and the start\'s file paused as it plays',
            between && shown === 'Play' && hub.item().Id === multiFiles[2].ItemId && hub.element().paused && button().title === 'Play'
            && posted(calls, 'Audiobooks/Books/book2/Play').length === 1, { between, shown, item: hub.item() && hub.item().Id, paused: hub.element().paused, title: button().title });
        w.close();
    }

    {
        // ...between two files of the old book while a start is on its way (a chapter tapped near the end of a file): the
        // Pause kept for the start too, so its file, whose play the player's own kept Pause doesn't reach, is paused
        // as it plays.
        const { w, doc, hub, deps, media, pm } = await setup('#/home', { __play: slowPlayIn(2500) });
        const a = await addAudio(w, multiFiles[0].ItemId, 290);
        await wait(1300);
        await openQueue(w);
        const button = () => doc.querySelector('.abp-player [data-act="play"]');
        const release = gateNext(deps, multiFiles[1].ItemId);
        doc.querySelector('.abp-player [data-chapter="2"]').click();
        await wait(100);
        media.finish(a);
        await wait(300);
        const between = !hub.item();
        pm.pause();
        await wait(100);
        const shown = button().title;
        release();
        await waitFor(() => !!hub.item() && hub.item().Id === multiFiles[2].ItemId, 4000);
        await wait(1000);
        check('...Jellyfin\'s Pause between two files of the old book while a start is on its way: Play shown at once, and the start\'s file paused as it plays',
            between && shown === 'Play' && hub.item().Id === multiFiles[2].ItemId && hub.element().paused && button().title === 'Play',
            { between, shown, item: hub.item() && hub.item().Id, paused: hub.element().paused, title: button().title });
        w.close();
    }

    // ---------------- review round 1 (xhigh) of R2's batch: what its findings showed
    {
        // Book 2 playing from a start of DogEar's (a chapter picked in Part 3); its details since list no Part 3 (its
        // files changed on the server while that file plays), installed by a favourite: look resolves the file once,
        // not again at every look (found: a forced request for the book each time).
        const t = await setup('#/home', { __play: atChapter(multi) });
        await addAudio(t.w, MULTI_IDS[0], 60);
        await wait(1300);
        await openQueue(t.w);
        pickChapter(t, 2);
        await waitFor(() => playingItem(t) === MULTI_IDS[2], 4000);
        await wait(1000);
        t.routes['Audiobooks/Books/book2'] = Object.assign({}, multi, { Files: multiFiles.slice(0, 2), Chapters: multi.Chapters.slice(0, 2) });
        const gets = () => t.calls.filter(c => c.path === 'Audiobooks/Books/book2' && c.type !== 'POST').length, from = gets();
        t.doc.querySelector('.abp-player [data-act="favorite"]').click();
        await wait(10000);
        check('a start\'s book whose details since list no longer the file playing: no request for them at every look', gets() - from <= 2 && playingItem(t) === MULTI_IDS[2],
            { requests: gets() - from });
        t.w.close();
    }
    {
        // Book 1 ends into book 2's first file, queued after it, and DogEar's player looks up that file's book (its
        // details held): Stop on the player page still stops it (found: Stop sent nothing, book 1 shown as stopped).
        const t = await setup('#/home');
        const a = await addAudio(t.w, A1, 30 * 60 - 20);
        await wait(1300);
        await t.pm.queue({ items: [t.itemFor(MULTI_IDS[0])] });
        await openQueue(t.w);
        const getJSON = t.w.ApiClient.getJSON;
        t.w.ApiClient.getJSON = url => /\/Audiobooks\/Books\/book2$/.test(new URL(url).pathname) ? new Promise(() => {}) : getJSON(url);
        await playToEnd(t.w, a);
        await waitFor(() => playingItem(t) === MULTI_IDS[0], 4000);
        await wait(500);
        const stops = t.pm.stopCalls;
        t.doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(1500);
        check('a book ending into another book\'s file whose details are being looked up: Stop stops it', t.pm.stopCalls > stops && !t.hub.item(),
            { stops: t.pm.stopCalls - stops, item: playingItem(t) });
        t.w.close();
    }
    {
        // Book 1 paused, then book 2 started from its page; its details shown before its file plays, a skip forward
        // there: book 2 plays (found: book 1's Pause carried over into book 2's start).
        const t = await setup('#/home', Object.assign({ __play: placedPlay, __pm: { delay: 2500 } }, BOOK2_LOCATE));
        const a = await addAudio(t.w, A1, 12 * 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        const paused = a.paused;
        t.w.location.hash = '#/details?id=' + BOOK2_PAGE + '&serverId=srv1';
        await wait(800);
        t.doc.querySelector('.abp-book [data-act="resume"]').click();
        await wait(1700);
        await openQueue(t.w);
        const shown = playerTitle(t), before = playingItem(t);
        t.doc.querySelector('.abp-player [data-act="fwd"]').click();
        await waitFor(() => MULTI_IDS.includes(playingItem(t)), 10000);
        await wait(1500);
        check('a book paused, another started, then a skip in it before its file plays: that book plays', paused && shown === 'The Final Empire' && before === A1
            && MULTI_IDS.includes(playingItem(t)) && !t.hub.element().paused, { paused, shown, before, item: playingItem(t), elementPaused: t.hub.element().paused });
        t.w.close();
    }
    {
        // A file of book 2 alone in Jellyfin's queue with a song after it, paused: Jellyfin's Next goes on to the song, as
        // while it plays (found: DogEar's start of Part 2, the song moved after the whole book).
        const t = await setup('#/home', { __own: true, __play: atChapter(multi) });
        await t.pm.play({ items: [t.itemFor(MULTI_IDS[0]), t.itemFor(SONG)], startPositionTicks: 60 * TICKS });
        await turns();
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.pm.nextTrack();
        await waitFor(() => songPlays(t), 4000);
        await wait(500);
        check('a book\'s file paused in a queue with a song after it: Jellyfin\'s Next plays the song, no start of DogEar\'s', songPlays(t)
            && !posted(t.calls, 'Audiobooks/Books/book2/Play').length, { song: t.own.plays, starts: posted(t.calls, 'Audiobooks/Books/book2/Play').length });
        t.w.close();
    }
    {
        // A stopped book's Play while a song plays in Jellyfin's player, then a skip forward before the server answers:
        // the song isn't sought, and the book starts 30 s on from its place (found: the song sought, the skip lost).
        const t = await stoppedBook({ __own: true, __play: plan => wait(1500).then(() => plan) });
        await t.pm.play({ items: [t.itemFor(SONG)] });
        await waitFor(() => songPlays(t), 3000);
        await wait(300);
        t.before = t.sent();
        t.player().querySelector('[data-act="play"]').click();
        await wait(300);
        t.player().querySelector('[data-act="fwd"]').click();
        await wait(300);
        const sent = t.sent();
        await waitFor(() => playingItem(t) === A1, 6000);
        await wait(1000);
        const q = t.plays('book1').pop();
        check('a stopped book\'s Play while a song plays in Jellyfin\'s player, then a skip before the server answers: the song not sought, the book from 30 s on',
            sent.seeks === t.before.seeks && playingItem(t) === A1 && near(ticksOf(q), 12 * 60 + 30, 2), { sent, before: t.before, q });
        t.w.close();
    }

    {
        // The rule (14 Dec): a place picked on a stopped book lapses as the page is hidden (the phone locked, the tab
        // left): Play then resumes at the place the server keeps, and the player shows where the book stopped again.
        const t = await stoppedBook();
        const stopped = sliderAt(t);
        t.player().querySelector('[data-act="fwd"]').click();
        await wait(300);
        const picked = sliderAt(t);
        setHidden(t.doc, true);
        await wait(1000);
        setHidden(t.doc, false);
        await wait(1200);
        const shown = sliderAt(t);
        t.player().querySelector('[data-act="play"]').click();
        await wait(1500);
        const q = t.plays('book1')[0];
        check('a stopped book, a skip forward, then the page hidden and shown again: the place it stopped at shown again, and Play resumes at the server\'s place',
            picked > stopped && shown === stopped && !!q && ticksOf(q) === null && !q.fromStart, { stopped, picked, shown, q });
        t.w.close();
    }

    {
        // Book 1 playing; book 2 started from its page, its details shown, then book 5's Play from its page refused by
        // the server before book 2's play fails (twice): book 1 shown again (found: book 2 stayed shown, the newest
        // start being book 5's).
        const t = await setup('#/home', Object.assign({
            'Audiobooks/Locate/fedc0000000000000000000000000005': { LibraryId: 'abc00000000000000000000000000001', BookId: 'book5', Author: 'J. Doe' },
            __play: (plan, q) => plan.BookId === 'book5' ? REFUSED() : placedPlay(plan, q)
        }, BOOK2_LOCATE, CRED_ROUTES));
        await addAudio(t.w, A1, 12 * 60);
        await wait(1300);
        const play = t.pm.play;
        let rejected = 0;
        t.pm.play = function (o) {
            if (o && o.ids && o.ids.some(id => MULTI_IDS.includes(id))) {
                rejected++;
                return wait(2000).then(() => Promise.reject(new Error('item lookup failed')));
            }
            return play.apply(this, arguments);
        };
        t.w.location.hash = '#/details?id=' + BOOK2_PAGE + '&serverId=srv1';
        await wait(800);
        t.doc.querySelector('.abp-book [data-act="resume"]').click();
        await wait(1700); // book 2's details shown, its play on its way
        t.w.location.hash = '#/details?id=fedc0000000000000000000000000005&serverId=srv1';
        await wait(300);
        t.doc.querySelector('.abp-book [data-act="resume"]').click();
        await wait(20000);
        await openQueue(t.w);
        await wait(500);
        check('book 2\'s start shown, book 5\'s refused, then book 2\'s play failing: book 1, still playing, shown again', rejected >= 1 && playerTitle(t) === 'Project Hail Mary'
            && playingItem(t) === A1, { rejected, shown: playerTitle(t), item: playingItem(t) });
        t.w.close();
    }

    // ---------------- review round 2 (high) of R2's batch: what its findings showed
    {
        // A stopped book's skip (a pick), then the same book played by Jellyfin at 20:00 and stopped there, then a skip
        // again and the page hidden: the place it stopped at the second time is shown (found: the first pick's place).
        const t = await stoppedBook();
        t.player().querySelector('[data-act="fwd"]').click();
        await wait(300);
        await addAudio(t.w, A1, 20 * 60);
        await wait(1300);
        t.player().querySelector('[data-act="stop"]').click();
        await waitFor(() => !t.hub.item(), 3000);
        await wait(500);
        const stopped = sliderAt(t);
        t.player().querySelector('[data-act="fwd"]').click();
        await wait(300);
        const picked = sliderAt(t);
        setHidden(t.doc, true);
        await wait(1000);
        setHidden(t.doc, false);
        await wait(1200);
        const shown = sliderAt(t);
        check('a stopped book picked, played again by Jellyfin, stopped, picked again, then the page hidden: the place it last stopped at shown',
            picked > stopped && shown === stopped, { stopped, picked, shown });
        t.w.close();
    }
    {
        // Book 1 playing; book 2 started from its page; Jellyfin's play of book 2's files rejects at once, and book 2's
        // details answer 4 s later: book 1 stays shown (found: book 2 shown once its details came).
        const t = await failingStart(Infinity, t => {
            const getJSON = t.w.ApiClient.getJSON;
            t.w.ApiClient.getJSON = url => /\/Audiobooks\/Books\/book2$/.test(new URL(url).pathname) ? wait(4000).then(() => getJSON(url)) : getJSON(url);
        });
        await wait(300);
        await openQueue(t.w);
        const shown = new Set();
        for (let i = 0; i < 60; i++) {
            await wait(100);
            shown.add(playerTitle(t));
        }
        check('another book\'s start whose play fails at once, its details answering 4 s later: the book still playing stays shown', t.rejected >= 1
            && !shown.has('The Final Empire') && playingItem(t) === A1, { rejected: t.rejected, shown: [...shown], item: playingItem(t) });
        t.w.close();
    }
    {
        // Book 1 ends into a song queued after it, each of the server's answers for it taking 3 s; a skip back on book 1's
        // player meanwhile picks where Play starts it, and seeks nothing (found: the song loading was sought).
        const t = await setup('#/home', { __own: true });
        await t.pm.play({ items: [t.itemFor(A1), t.itemFor(SONG)], startPositionTicks: (30 * 60 - 20) * TICKS });
        await turns();
        const a = t.hub.element();
        await wait(1300);
        await openQueue(t.w);
        const sent = seeksSent(t), before = sent();
        t.pmOptions.delay = 3000;
        await playToEnd(t.w, a);
        await wait(800);
        const at = sliderAt(t);
        t.doc.querySelector('.abp-player [data-act="back"]').click();
        await wait(300);
        const picked = sliderAt(t);
        await waitFor(() => songPlays(t), 10000);
        await wait(300);
        check('a book ending into a song that takes 3 s to load, a skip on the book\'s player meanwhile: the place picked, nothing sought, the song plays',
            picked < at && sent() === before && songPlays(t), { at, picked, seeks: sent() - before, song: songPlays(t) });
        t.w.close();
    }
    {
        // Next into skipped end credits while the answer of a start in the book is waited for; Jellyfin's play of it throws
        // at once while Jellyfin's change looks under way: the book ends (found: the wait for the answer began again,
        // forever, and nothing else ran).
        const t = await creditsBeforeAnswer('late', { before: t => {
            const play = t.pm.play;
            t.pm.play = function (o) {
                if (o && o.ids) {
                    throw new Error('no player');
                }
                return play.apply(this, arguments);
            };
            t.hub.changing = () => Date.now() + 60000;
        } });
        await waitFor(() => finished(t.calls) > 0, 5000);
        await wait(3000);
        check('Next into skipped end credits awaiting a start\'s answer whose play throws, a change looking under way: the book finished (once)',
            finished(t.calls) === 1, queueNow(t));
        t.w.close();
    }

    // ---------------- review round 3 (medium) of R2's batch: what its findings showed
    {
        // A song queued before book 2 (one file per chapter), paused 30 s into its first chapter: Jellyfin's Previous goes
        // back to the song, as while it plays (found: DogEar restarted the chapter).
        const t = await setup('#/home', { __play: placedPlay, __own: true, __pm: { delay: 1000 } });
        await t.pm.play({ items: [t.itemFor(SONG)].concat(MULTI_IDS.map(t.itemFor)), startIndex: 1, startPositionTicks: 30 * TICKS });
        await turns();
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.pm.previousTrack();
        await waitFor(() => songPlays(t), 4000);
        await wait(500);
        check('a song queued before a book, paused in its first chapter: Jellyfin\'s Previous plays the song, no start of DogEar\'s', songPlays(t)
            && !posted(t.calls, 'Audiobooks/Books/book2/Play').length, { song: t.own.plays, item: playingItem(t) });
        t.w.close();
    }
    {
        // ...and with nothing queued before it, nothing, as while it plays (`playbackmanager.js:3241` at 12.4: no entry
        // before), as chosen on 15 Dec (the whole-plugin review after R2, round 3, found it started the chapter
        // again: the place lost to a press on a locked phone). Paused and playing alike.
        for (const paused of [true, false]) {
            const t = await setup('#/home', { __play: placedPlay, __pm: { delay: 1000 } });
            await addAudio(t.w, MULTI_IDS[0], 30);
            await wait(1300);
            await openQueue(t.w);
            if (paused) {
                t.doc.querySelector('.abp-player [data-act="play"]').click();
                await wait(500);
            }
            const a = t.hub.element();
            t.pm.previousTrack();
            await wait(3000);
            check('a book alone in the queue, ' + (paused ? 'paused' : 'playing') + ' 30 s into its first chapter: Jellyfin\'s Previous does nothing',
                playingItem(t) === MULTI_IDS[0] && a.currentTime >= 29 && a.paused === paused && !posted(t.calls, 'Audiobooks/Books/book2/Play').length,
                { item: playingItem(t), t: a.currentTime, paused: a.paused });
            t.w.close();
        }
    }
    {
        // Next into skipped end credits while a start's answer is on its way; it comes 21 s on, after the book has ended
        // (20 s at most) and the song queued after it plays: the start isn't played (found: it replaced the song).
        const t = await creditsBeforeAnswer('after 21 s');
        await waitFor(() => songPlays(t), 21000);
        await wait(4000);
        check('Next into skipped end credits, the start\'s answer coming after the book ended into the song: the song plays on, the start not played',
            songOnly(t) && !SPLIT_IDS.includes(playingItem(t)), Object.assign({ item: playingItem(t) }, queueNow(t)));
        t.w.close();
    }

    // ---------------- review round 4 (high) of R2's batch: what its findings showed
    {
        // A stopped book, two skips forward (13:00 picked), then Play refused by the server: Play again starts at 13:00,
        // the place shown (found: the pick was dropped as the first Play was asked, so the second resumed at 12:00).
        let asks = 0;
        const t = await stoppedBook({ __play: plan => asks++ === 0 ? REFUSED() : plan });
        t.player().querySelector('[data-act="fwd"]').click();
        await wait(300);
        t.player().querySelector('[data-act="fwd"]').click();
        await wait(300);
        t.player().querySelector('[data-act="play"]').click();
        await wait(1500);
        const shown = sliderAt(t);
        t.player().querySelector('[data-act="play"]').click();
        await wait(1500);
        const q = t.plays('book1');
        check('a stopped book picked at 13:00, its Play refused, then Play again: that Play starts at 13:00', asks === 2 && q.length === 2
            && near(ticksOf(q[1]), 13 * 60, 2), { asks, q, shown });
        t.w.close();
    }
    {
        // Book 2 (one file per chapter) playing; book 5 started from its page, then Pause and Jellyfin's Next before its
        // details have come: book 5 still starts, paused (found: Next moved book 2 to its next chapter, which replaced
        // book 5's start).
        const t = await setup('#/home', Object.assign({ __play: slowPlay,
            'Audiobooks/Locate/fedc0000000000000000000000000005': { LibraryId: 'abc00000000000000000000000000001', BookId: 'book5', Author: 'J. Doe' } }, CRED_ROUTES));
        await addAudio(t.w, MULTI_IDS[0], 60);
        await wait(1300);
        t.w.location.hash = '#/details?id=fedc0000000000000000000000000005&serverId=srv1';
        await wait(800);
        const getJSON = t.w.ApiClient.getJSON;
        t.w.ApiClient.getJSON = url => /\/Audiobooks\/Books\/book5$/.test(new URL(url).pathname) ? wait(3000).then(() => getJSON(url)) : getJSON(url);
        t.doc.querySelector('.abp-book [data-act="resume"]').click();
        await wait(200);
        t.pm.playPause();
        await wait(100);
        t.pm.nextTrack();
        await waitFor(() => playingItem(t) === CRED, 5000);
        await wait(3500);
        check('another book\'s start on its way, Pause, then Jellyfin\'s Next before its details came: that book starts, paused, the old book not moved',
            playingItem(t) === CRED && t.hub.element().paused && !posted(t.calls, 'Audiobooks/Books/book2/Play').length,
            { item: playingItem(t), paused: t.hub.element().paused, book2: posted(t.calls, 'Audiobooks/Books/book2/Play').length });
        t.w.close();
    }

    // ---------------- whole-plugin review after R2, round 1 (xhigh): what its findings showed
    {
        // Next into skipped end credits while a start's answer is waited for, the page hidden (a locked phone), then a
        // Stop: the book is finished at once (found: the wait went on while hidden, so nothing until the page showed).
        const t = await creditsBeforeAnswer('never');
        setHidden(t.doc, true, true);
        await wait(300);
        t.pm.stop();
        await wait(1000);
        const soon = finished(t.calls);
        setHidden(t.doc, false, true);
        check('Next into skipped end credits awaiting an answer, the page hidden, then a Stop: the book finished (once) at once, nothing next',
            soon === 1 && !nextStarted(t.calls) && !t.hub.item(), Object.assign({ soon }, queueNow(t)));
        t.w.close();
    }

    // ---------------- whole-plugin review after R2, round 3 (medium): what its findings showed
    {
        // A stopped book's pick, then Play, the page hidden while the server's answer is on its way, and the server
        // refusing it: once the page shows again, Play resumes at the server's place (found: at the pick, which the
        // hide should have let go, by that rule; the start on its way had kept it).
        let asks = 0;
        const t = await stoppedBook({ __play: plan => (++asks === 1 ? wait(2000).then(REFUSED) : plan) });
        const stopped = sliderAt(t);
        t.player().querySelector('[data-act="fwd"]').click();
        await wait(300);
        t.player().querySelector('[data-act="play"]').click();
        await wait(100);
        setHidden(t.doc, true);
        await wait(3000);
        setHidden(t.doc, false);
        await wait(1200);
        const shown = sliderAt(t);
        t.player().querySelector('[data-act="play"]').click();
        await wait(1500);
        const q = t.plays('book1')[1];
        check('a stopped book picked, Play, the page hidden, the server refusing: shown again at the place it stopped, and Play there resumes at the server\'s place',
            asks === 2 && shown === stopped && !!q && ticksOf(q) === null && !q.fromStart, { asks, stopped, shown, q });
        t.w.close();
    }

    // ---------------- a paused book's Previous at its first chapter, as while it plays (chosen 15 Dec): its review
    {
        // On the device that controls another (Cast): book 2 (one file per chapter) 2 min into Part 1 there, paused or
        // playing; Jellyfin's Previous sends no chapter there (found: paused, chapter 0 was sent, the place lost).
        for (const paused of [true, false]) {
            const subs = [];
            const { w, calls, pm } = await setup('#/home', { __api: castApi(subs, 'devA', 'sessA') });
            const session = { Id: 'sessB', NowPlayingItem: { Id: B1 }, LastPlaybackCheckIn: 'report 1', PlayState: { PositionTicks: 120 * TICKS, IsPaused: paused } };
            const away = sessionPlayer(() => session);
            pm.setActivePlayer(away, sessionTarget('sessB', ['SendKey', 'SendString', 'DisplayMessage']));
            await wait(1300);
            await openQueue(w);
            castSend(subs, 'sessB', 'sessA', 'state', { tab: 't1', book: 'book2', pos: 2 * MIN, paused, rate: 1, boost: false, boostOk: true, sleep: null });
            await wait(300);
            const count = castSent(calls, 'sessB').length;
            pm.previousTrack(away);
            await wait(50);
            const after = castSent(calls, 'sessB').slice(count);
            check('cast: book 2 ' + (paused ? 'paused' : 'playing') + ' in its first chapter there: Jellyfin\'s Previous sends no chapter',
                !after.some(m => m.op === 'chapter'), JSON.stringify(after));
            w.close();
        }
    }
    {
        // Book 2 paused 5 s into Part 2; DogEar's skip back starts it in Part 1 at 4:35, the Pause kept; Jellyfin's
        // Previous while that start is on its way: nothing, as while it plays, so the start goes on to 4:35, paused
        // (found: paused, a second start to Part 1's beginning replaced it).
        for (const paused of [true, false]) {
            const t = await setup('#/home', { __play: placedPlay, __pm: { delay: 1000 } });
            await addAudio(t.w, MULTI_IDS[1], 5);
            await wait(1300);
            await openQueue(t.w);
            if (paused) {
                t.doc.querySelector('.abp-player [data-act="play"]').click();
                await wait(500);
            }
            t.doc.querySelector('.abp-player [data-act="back"]').click();
            await wait(300);
            t.pm.previousTrack();
            await wait(5000);
            const a = t.hub.element(), starts = posted(t.calls, 'Audiobooks/Books/book2/Play').length;
            check('book 2 ' + (paused ? 'paused' : 'playing') + ' in Part 2, a skip back into Part 1 on its way, then Jellyfin\'s Previous: one start, at 4:35'
                + (paused ? ', paused' : ''), starts === 1 && playingItem(t) === MULTI_IDS[0] && near(a.currentTime, 275, 3) && a.paused === paused,
                { starts, item: playingItem(t), t: a.currentTime, paused: a.paused });
            t.w.close();
        }
    }

    {
        // Book 2 (one file per chapter, all three queued) 3 min into Part 2, paused or playing: Jellyfin's Previous
        // goes to Part 1's start, as jellyfin-web's own does while it plays, the Pause kept (chosen 15 Dec;
        // found: paused, Part 2 started again, DogEar's Previous).
        for (const paused of [true, false]) {
            const t = await setup('#/home', { __play: placedPlay, __pm: { delay: 1000 } });
            await t.pm.play({ items: MULTI_IDS.map(t.itemFor), startIndex: 1, startPositionTicks: 180 * TICKS });
            await turns();
            await wait(1300);
            await openQueue(t.w);
            if (paused) {
                t.doc.querySelector('.abp-player [data-act="play"]').click();
                await wait(500);
            }
            t.pm.previousTrack();
            await wait(5000);
            const a = t.hub.element();
            check('book 2 ' + (paused ? 'paused' : 'playing') + ' 3 min into Part 2: Jellyfin\'s Previous goes to Part 1\'s start' + (paused ? ', paused' : ''),
                playingItem(t) === MULTI_IDS[0] && a.currentTime < 2 && a.paused === paused, { item: playingItem(t), t: a.currentTime, paused: a.paused });
            t.w.close();
        }
    }

    {
        // Review round 2: a book whose opening credits are a file of their own (skipped), paused 3 min into Chapter 1,
        // both files queued: Jellyfin's Previous starts Chapter 1 again, paused, as the same press while it plays ends
        // there once the credits are skipped (found: it went into the credits, which then played).
        const t = await setup('#/home', { 'Audiobooks/Books/bookC': credMulti, ['Audiobooks/Resolve/' + credA]: credMulti.Book, ['Audiobooks/Resolve/' + credB]: credMulti.Book,
            __cfg: CFG16, __play: (plan, q) => Object.assign(plan, { StartIndex: q.chapterIndex === '1' ? 1 : 0 }) });
        await addAudio(t.w, credB, 180);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.pm.previousTrack();
        await wait(1000);
        const a = t.hub.element();
        check('opening credits of their own, skipped; paused 3 min into Chapter 1: Jellyfin\'s Previous starts Chapter 1 again, paused',
            playingItem(t) === credB && a.currentTime < 2 && a.paused, { item: playingItem(t), t: a.currentTime, paused: a.paused });
        t.w.close();
    }
    {
        // Review round 2: book 2 paused 4:50 into Part 2; DogEar's skip forward starts it in Part 3 (its last) at 0:20,
        // the Pause kept; Jellyfin's Next while that start is on its way is dropped: one start, Part 3 at 0:20, paused
        // (found: jellyfin-web's own let the start's Pause go, and the book played).
        const t = await setup('#/home', { __play: placedPlay, __pm: { delay: 1000 } });
        await addAudio(t.w, MULTI_IDS[1], 290);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.doc.querySelector('.abp-player [data-act="fwd"]').click();
        await wait(300);
        t.pm.nextTrack();
        await wait(5000);
        const a = t.hub.element(), starts = posted(t.calls, 'Audiobooks/Books/book2/Play').length;
        check('book 2 paused in Part 2, a skip forward into Part 3 (its last) on its way, then Jellyfin\'s Next: one start, at 0:20, paused',
            starts === 1 && playingItem(t) === MULTI_IDS[2] && near(a.currentTime, 20, 3) && a.paused, { starts, item: playingItem(t), t: a.currentTime, paused: a.paused });
        t.w.close();
    }

    {
        // Review round 3: a book of two opening-credits files (skipped) and Chapter 1, all queued; the second credits
        // chapter picked from the list, then paused: Jellyfin's Previous goes to Chapter 1's start, paused, where the
        // same press ends while it plays (found: the queue was checked for Chapter 1's file before the credits, so
        // jellyfin-web's own played the first credits file, and the book played on into Chapter 1).
        const credA2 = 'eeee0003eeee0003eeee0003eeee0003';
        const cred3 = JSON.parse(JSON.stringify(credMulti));
        cred3.Book.Id = 'bookC3';
        cred3.Book.FileCount = 3;
        cred3.Book.DurationTicks = 12 * MIN;
        cred3.Files = [cred3.Files[0], { Index: 1, ItemId: credA2, Name: 'More Credits', RuntimeTicks: 1 * MIN, BookStartTicks: 1 * MIN },
            Object.assign(cred3.Files[1], { Index: 2, BookStartTicks: 2 * MIN })];
        cred3.Chapters = [cred3.Chapters[0], { Index: 1, Title: 'More Credits', FileIndex: 1, ItemId: credA2, StartTicks: 0, BookStartTicks: 1 * MIN, DurationTicks: 1 * MIN, IsCredits: true },
            Object.assign(cred3.Chapters[1], { Index: 2, FileIndex: 2, BookStartTicks: 2 * MIN })];
        const routes = { 'Audiobooks/Books/bookC3': cred3, __cfg: CFG16, __play: (plan, q) => Object.assign(plan, { StartIndex: Number(q.chapterIndex || 0) }) };
        [credA, credA2, credB].forEach(id => { routes['Audiobooks/Resolve/' + id] = cred3.Book; });
        const t = await setup('#/home', routes);
        await addAudio(t.w, credB, 180);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-chapter="1"]').click();
        await wait(3000);
        const picked = playingItem(t);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.pm.previousTrack();
        await wait(3000);
        const a = t.hub.element();
        check('two opening-credits files, the second picked, then paused: Jellyfin\'s Previous goes to Chapter 1\'s start, paused',
            picked === credA2 && playingItem(t) === credB && a.currentTime < 2 && a.paused, { picked, item: playingItem(t), t: a.currentTime, paused: a.paused });
        t.w.close();
    }

    // ---------------- another book's start on its way: the book it replaces isn't started again meanwhile
    // (dogear-next-during-other-start-replaces-it). Book T (two parts, two chapters each, chapters inside its files)
    // plays; book 2 is started from its page, the server's answer 1.5 s on. A press that would start book T again in its
    // other file meanwhile (Jellyfin's Next or Previous, a skip across its files) doesn't: book 2 plays.
    const partsT = ['ffff0001', 'ffff0002'].map((p, i) => ({ Index: i, ItemId: p + '000000000000000000000000', Name: 'Part ' + (i + 1), RuntimeTicks: 10 * MIN, BookStartTicks: i * 10 * MIN }));
    const bookT = {
        Book: { Id: 'bookT', Title: 'Two Parts', Author: 'A. Writer', DurationTicks: 20 * MIN, FileCount: 2, Progress: { IsStarted: false } },
        Overview: null, Genres: [], People: [], Files: partsT, Bookmarks: [], HasEmbeddedChapters: true, ProviderIds: {},
        Chapters: [0, 1, 2, 3].map(i => ({ Index: i, Title: 'Chapter ' + (i + 1), FileIndex: i >> 1, ItemId: partsT[i >> 1].ItemId, StartTicks: (i % 2) * 5 * MIN, BookStartTicks: i * 5 * MIN, DurationTicks: 5 * MIN }))
    };
    // Book `routes` plays its file `file` at `seconds`; then book 2's Play on its page.
    const duringBook2Start = async (routes, file, seconds) => {
        const t = await setup('#/home', { ...BOOK2_LOCATE, ...routes,
            __play: (plan, q) => (plan.BookId === 'book2' ? placedPlay(plan, q) : atChapter(bookT)(plan, q)) });
        t.a = await addAudio(t.w, file, seconds);
        await wait(1300);
        t.w.location.hash = '#/details?id=' + BOOK2_PAGE + '&serverId=srv1';
        await wait(800);
        t.doc.querySelector('.abp-book [data-act="resume"]').click();
        await wait(300);
        return t;
    };
    const ROUTES_T = Object.assign({ 'Audiobooks/Books/bookT': bookT }, ...partsT.map(f => ({ ['Audiobooks/Resolve/' + f.ItemId]: bookT.Book })));
    const book2Plays = async (t, what, book = 'bookT') => {
        await wait(8000);
        const again = posted(t.calls, 'Audiobooks/Books/' + book + '/Play').length;
        check('another book\'s start on its way, ' + what + ': the book playing isn\'t started again, and the other book plays',
            !again && playingItem(t) === MULTI_IDS[0] && !t.hub.element().paused, { again, item: playingItem(t) });
        t.w.close();
    };
    for (const [what, file, seconds, press] of [
        ['Jellyfin\'s Next into the playing book\'s other file', 0, 6 * 60, t => t.pm.nextTrack()],
        ['Jellyfin\'s Previous into the playing book\'s other file', 1, 2, t => t.pm.previousTrack()],
        ['DogEar\'s Next into the playing book\'s other file', 0, 6 * 60, async t => { await openQueue(t.w); t.doc.querySelector('.abp-player [data-act="next"]').click(); }],
        ['a chapter in the playing book\'s other file tapped in its list', 0, 60, async t => { await openQueue(t.w); t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="3"]').click(); }]
    ]) {
        const t = await duringBook2Start(ROUTES_T, partsT[file].ItemId, seconds);
        await press(t);
        await book2Plays(t, what);
    }
    {
        const t = await duringBook2Start(ROUTES_T, partsT[0].ItemId, 9 * 60 + 50);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="fwd"]').click();
        await book2Plays(t, 'DogEar\'s skip across the playing book\'s files');
    }

    {
        // Next within the file playing is a seek in it, as ever: nothing is started, and the other book plays.
        const t = await duringBook2Start(ROUTES_T, partsT[0].ItemId, 60);
        t.pm.nextTrack();
        check('another book\'s start on its way, Jellyfin\'s Next within the playing book\'s file: a seek to its next chapter', t.a.currentTime === 5 * 60, t.a.currentTime);
        await book2Plays(t, 'Jellyfin\'s Next within the playing book\'s file');
    }
    {
        // A book whose chapters are its files (the credits book in three files): Jellyfin's Next is jellyfin-web's own
        // already, to its next file, and the other book's start replaces that.
        const t = await duringBook2Start({ ...SPLIT_ROUTES, 'Audiobooks/Books/book5': { ...SPLIT, HasEmbeddedChapters: false } }, SPLIT_IDS[0], 60);
        t.pm.nextTrack();
        await book2Plays(t, 'Jellyfin\'s Next in a book whose chapters are its files', 'book5');
    }

    // ---------------- ... and the book playing reaching its end meanwhile (dogear-book-end-during-other-start): it is
    // marked finished, and the other book plays, not the next book of its series (found: that one started, in place of
    // the start on its way).
    {
        const t = await duringBook2Start({ ...CRED_ROUTES, __cfg: { ...CFG16, SkipCredits: false } }, CRED, 30 * 60 - 3);
        await playToEnd(t.w, t.a);
        await wait(8000);
        check('another book\'s start on its way, the book playing reaches its end: finished once, its series\' next book not started, the other book plays',
            finished(t.calls) === 1 && !nextStarted(t.calls) && playingItem(t) === MULTI_IDS[0], { finished: finished(t.calls), next: nextStarted(t.calls), item: playingItem(t) });
        t.w.close();
    }

    // ---------------- a paused book moved into its skipped end credits stays paused, and ends at Play
    // (dogear-paused-move-into-credits-plays-next; the rule of 14 Dec: a paused book stays paused). The credits book,
    // its end credits a file of their own (Part 1, Part 2, End Credits) or inside its one file, paused in its last
    // chapter before them; Next (DogEar's or Jellyfin's) or a skip into the credits (found: the book was marked finished
    // at once and the next book of the series started, playing).
    for (const [what, split, seconds, press] of [
        ['DogEar\'s Next, the end credits in another file', true, 4 * 60, t => t.doc.querySelector('.abp-player [data-act="next"]').click()],
        ['Jellyfin\'s Next, the end credits in another file', true, 4 * 60, t => t.pm.nextTrack()],
        ['a skip forward into the end credits in another file', true, 5 * 60 - 10, t => t.doc.querySelector('.abp-player [data-act="fwd"]').click()],
        ['DogEar\'s Next, the end credits in the file playing', false, 20 * 60, t => t.doc.querySelector('.abp-player [data-act="next"]').click()],
        ['Jellyfin\'s Next, the end credits in the file playing', false, 20 * 60, t => t.pm.nextTrack()],
        // A pick of the end credits' file in Jellyfin's queue (review round 1 of dogear-paused-queue-pick-plays; found:
        // the pick went to their chapter as asked for, so Play played them and the book never ended there).
        ['the end credits\' file picked in Jellyfin\'s queue', true, 4 * 60, t => pickInQueue(t, 2)]
    ]) {
        const t = await setup('#/home', { ...CRED_ROUTES, ...(split ? { ...SPLIT_ROUTES, __play: placedPlay } : {}) });
        await addAudio(t.w, split ? SPLIT_IDS[1] : CRED, seconds);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        press(t);
        await wait(5000);
        const a = t.hub.element(), early = finished(t.calls), started = nextStarted(t.calls), paused = !!a && a.paused;
        check('the credits book paused, ' + what + ': not finished, the next book not started, still paused',
            !early && !started && paused, { finished: early, next: started, paused, item: playingItem(t), t: a && a.currentTime });
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(3000);
        check('...' + what + ', then Play: the book ends there, finished once, the next book started', finished(t.calls) === 1 && nextStarted(t.calls) === 1,
            { finished: finished(t.calls), next: nextStarted(t.calls), item: playingItem(t), t: t.hub.element() && t.hub.element().currentTime, paused: t.hub.element() && t.hub.element().paused });
        t.w.close();
    }

    // ---------------- review round 1 (xhigh) of dogear-paused-queue-pick-plays: a pick in Jellyfin's queue while a book
    // is paused here goes to the start of the file picked, by its place in the book; and only a pick of DogEar's own
    // that jellyfin-web would play on this device's player, from a file of the book, is DogEar's.
    {
        // Opening credits in a file of their own, the book paused in the file after it: a pick of the credits' file
        // stays paused at the book's start, and Play skips the credits as they come, as the file's own start would
        // (found: the credits picked as a chapter, allowed, and played).
        const t = await setup('#/home', { 'Audiobooks/Books/bookC': credMulti, ['Audiobooks/Resolve/' + credA]: credMulti.Book, ['Audiobooks/Resolve/' + credB]: credMulti.Book,
            __cfg: CFG16, __play: byPlace(credMulti) });
        await addAudio(t.w, credB, 3 * 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        await pickInQueue(t, 0);
        await waitFor(() => playingItem(t) === credA, 4000);
        await wait(1000);
        const a = t.hub.element(), there = playingItem(t), paused = !!a && a.paused;
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await waitFor(() => playingItem(t) === credB, 4000);
        await wait(1000);
        const b = t.hub.element();
        check('opening credits in a file of their own, the book paused after them, their file picked in Jellyfin\'s queue: paused there; at Play the credits are skipped',
            there === credA && paused && playingItem(t) === credB && !!b && !b.paused,
            { there, paused, item: playingItem(t), t: b && b.currentTime, playing: !!b && !b.paused });
        t.w.close();
    }
    {
        // A second pick while the first pick's paused start is on its way: it goes there too, still paused, as Next
        // there would (final review round; found: jellyfin-web's own, which played the file).
        const t = await repeatStart({ play: placedPlay });
        t.pm.pause();
        await wait(500);
        await pickInQueue(t, 2);
        await wait(300);
        await pickInQueue(t, 1);
        await waitFor(() => playingItem(t) === MULTI_IDS[1], 5000);
        await wait(2500);
        const a = t.hub.element();
        check('a paused book, a file picked in Jellyfin\'s queue, another picked while the first loads: it goes there, still paused',
            playingItem(t) === MULTI_IDS[1] && !!a && a.paused, { item: playingItem(t), paused: a && a.paused, t: a && a.currentTime });
        t.w.close();
    }
    {
        // The same, the second pick once Jellyfin has stopped the old file for the first's (its file's stream held),
        // DogEar's player holding nothing (one more review round on the fixes; found: jellyfin-web's own, which played).
        const t = await repeatStart({ play: placedPlay });
        const release = gateNext(t.deps, MULTI_IDS[2]);
        t.pm.pause();
        await wait(500);
        await pickInQueue(t, 2);
        await waitFor(() => !t.hub.item(), 5000);
        const between = !t.hub.item();
        await pickInQueue(t, 1);
        await wait(500);
        release();
        await waitFor(() => playingItem(t) === MULTI_IDS[1], 5000);
        await wait(2500);
        const a = t.hub.element();
        check('a paused book, a file picked in Jellyfin\'s queue, another picked once the old file has stopped for it: it goes there, still paused',
            between && playingItem(t) === MULTI_IDS[1] && !!a && a.paused, { between, item: playingItem(t), paused: a && a.paused, t: a && a.currentTime });
        t.w.close();
    }
    {
        // A pick of the file playing while the first pick's start waits for the server's answer (its place not known):
        // the book goes there, not to the first pick's place (one more review round; found: a seek on the old stream,
        // then the first pick's start).
        const t = await repeatStart({ play: (plan, q) => wait(2000).then(() => placedPlay(plan, q)) });
        t.pm.pause();
        await wait(500);
        await pickInQueue(t, 2);
        await wait(300);
        await pickInQueue(t, 0);
        await wait(6000);
        const a = t.hub.element();
        check('a paused book, a file picked in Jellyfin\'s queue, the file playing picked before the server answers: at its start, still paused',
            playingItem(t) === MULTI_IDS[0] && !!a && a.paused && a.currentTime < 1, { item: playingItem(t), paused: a && a.paused, t: a && a.currentTime });
        t.w.close();
    }
    {
        // The book page's Play while the book plays (a start whose place the server's answer brings), Pause, then the
        // file playing picked in Jellyfin's queue before the answer: the book goes to the file's start, still paused
        // (one more review round; found: a seek on the old stream, then the start at the server's place).
        const t = await setup('#/home', { __play: (plan, q) => wait(2000).then(() => placedPlay(plan, q)), ...BOOK2_LOCATE });
        await addAudio(t.w, MULTI_IDS[1], 60);
        await wait(1300);
        t.w.location.hash = '#/details?id=' + BOOK2_PAGE + '&serverId=srv1';
        await wait(800);
        const play = t.doc.querySelector('.abp-book [data-act="resume"]');
        if (play) {
            play.click();
        }
        await wait(300);
        t.pm.pause();
        await wait(300);
        await pickInQueue(t, 1);
        await wait(7000);
        const a = t.hub.element();
        check('a book playing, the book page\'s Play, Pause, then the file playing picked before the server answers: at its start, still paused',
            !!play && playingItem(t) === MULTI_IDS[1] && !!a && a.paused && a.currentTime < 1, { play: !!play, item: playingItem(t), paused: a && a.paused, t: a && a.currentTime });
        t.w.close();
    }
    for (const at of [300, 2500]) {
        // A pick while the first pick's start is on its way, then Stop before its play: nothing plays (one more review
        // round: player.js notes a move for the pick DogEar takes, as for a Next DogEar takes).
        const t = await repeatStart({ play: placedPlay });
        t.pm.pause();
        await wait(500);
        await pickInQueue(t, 2);
        await wait(at);
        await pickInQueue(t, 1);
        await wait(200);
        t.pm.stop();
        await wait(5000);
        const a = t.hub.element();
        check(`a paused book, a pick in Jellyfin's queue, another ${at} ms on, then Stop: nothing plays`, !a || a.paused,
            { item: playingItem(t), paused: a && a.paused, t: a && a.currentTime });
        t.w.close();
    }
    for (const [what, act, ok] of [
        ['Jellyfin\'s Play', t => t.pm.unpause(), t => !t.hub.element().paused],
        ['Jellyfin\'s Play, then Pause', async t => { t.pm.unpause(); await wait(1000); t.pm.pause(); }, t => t.hub.element().paused],
        ['Jellyfin\'s Stop, then Play on DogEar\'s player', async t => { t.pm.stop(); await wait(1500); t.doc.querySelector('.abp-player [data-act="play"]').click(); },
            t => !!t.hub.element() && !t.hub.element().paused && playingItem(t) === MULTI_IDS[0]]
    ]) {
        // The file playing picked again (DogEar's seek to its start, no change of item), then within 15 s: as with no
        // pick (final review round: player.js notes a move under way for a pick it passes on).
        const t = await repeatStart({ play: placedPlay });
        await openQueue(t.w);
        t.pm.pause();
        await wait(500);
        await pickInQueue(t, 0);
        await wait(800);
        const back = t.hub.element() && t.hub.element().currentTime;
        await act(t);
        await wait(3000);
        check('a paused book, the file playing picked in Jellyfin\'s queue, then ' + what + ': as with no pick', back < 1 && ok(t),
            { back, item: playingItem(t), paused: t.hub.element() && t.hub.element().paused, t: t.hub.element() && t.hub.element().currentTime });
        t.w.close();
    }
    {
        // A chapter that runs on into the next file: the pick of that file goes to the file's start, not to the first
        // chapter that starts in it (found: 2 min into it).
        const spanning = Object.assign({}, multi, {
            Chapters: [
                { Index: 0, Title: 'One', FileIndex: 0, ItemId: MULTI_IDS[0], StartTicks: 0, BookStartTicks: 0, DurationTicks: 7 * MIN },
                { Index: 1, Title: 'Two', FileIndex: 1, ItemId: MULTI_IDS[1], StartTicks: 2 * MIN, BookStartTicks: 7 * MIN, DurationTicks: 8 * MIN }
            ]
        });
        const t = await setup('#/home', { 'Audiobooks/Books/book2': spanning, __play: byPlace(spanning) });
        await addAudio(t.w, MULTI_IDS[0], 60);
        await wait(1300);
        t.pm.pause();
        await wait(500);
        await pickInQueue(t, 1);
        await waitFor(() => playingItem(t) === MULTI_IDS[1], 4000);
        await wait(1000);
        const a = t.hub.element();
        check('a chapter running on into the next file, the book paused, that file picked in Jellyfin\'s queue: paused at the file\'s start',
            playingItem(t) === MULTI_IDS[1] && !!a && a.paused && a.currentTime < 1, { item: playingItem(t), paused: a && a.paused, t: a && a.currentTime });
        t.w.close();
    }
    {
        // The entry playing removed from Now Playing's queue: jellyfin-web plays the queue's first entry
        // (`playbackmanager.js` removeFromPlaylist, 12.4 line 3133, by setCurrentPlaylistItem), as with no plugin:
        // not DogEar's start of the book (found: one, putting the removed file back in the queue).
        const t = await repeatStart({ song: true });
        t.pm.pause();
        await wait(500);
        const cur = t.pm.playlist[t.pm.index].PlaylistItemId;
        await t.pm.removeFromPlaylist([cur]);
        Promise.resolve(t.pm.setCurrentPlaylistItem(t.pm.playlist[0].PlaylistItemId)).catch(() => {}); // as 3133 does
        await waitFor(() => playingItem(t) === MULTI_IDS[1], 4000);
        await wait(1000);
        check('a paused book, the entry playing removed from Jellyfin\'s queue: jellyfin-web\'s own move to the first entry, no start of DogEar\'s',
            !posted(t.calls, 'Audiobooks/Books/book2/Play').length && playingItem(t) === MULTI_IDS[1] && queueIds(t) === [MULTI_IDS[1], MULTI_IDS[2], SONG].join(), queueNow(t));
        t.w.close();
    }
    for (const [what, how] of [
        ['for another device\'s player (Now Playing controlling it)', (t, id) => {
            const asked = [], cast = { isLocalPlayer: false, name: 'Chromecast', id: 'chromecast', setCurrentPlaylistItem: entry => asked.push(entry) };
            t.pm.attach(cast);
            t.pm.setCurrentPlaylistItem(id, cast);
            return () => asked.join() === id && playingItem(t) === MULTI_IDS[0]; // that player's, and nothing changes here
        }],
        ['in a SyncPlay group', (t, id) => {
            t.pm.syncPlayEnabled = true;
            t.pm.setCurrentPlaylistItem(id);
            return () => playingItem(t) === MULTI_IDS[2]; // jellyfin-web's own move, as here SyncPlay has no player of its own
        }]
    ]) {
        // Not this device's move, or SyncPlay's (its NoActivePlayer keeps playbackManager's wrapped function as its local
        // one, `syncPlay/ui/players/NoActivePlayer.js` 47): passed on to jellyfin-web (found: DogEar's start here).
        const t = await repeatStart();
        t.pm.pause();
        await wait(500);
        const passedOn = how(t, t.pm.playlist[2].PlaylistItemId);
        await wait(1500);
        check('a paused book, a pick in Jellyfin\'s queue ' + what + ': passed on, no start of DogEar\'s',
            !posted(t.calls, 'Audiobooks/Books/book2/Play').length && passedOn(), queueNow(t));
        t.w.close();
    }

    // ---------------- a file's look-up answering late, another book started by then (dogear-late-resolve-clears-book):
    // an AudioBook file of no book DogEar knows plays, its look-up slow (4 s); Stop, then book 1 started from its page;
    // the look-up answers "not a book", or fails: book 1's details, which its start brought, stay (found: they were
    // dropped, and the file playing looked up and its book asked for again).
    for (const how of ['not a book', 'failing']) {
        const NO_BOOK = 'dddd4444dddd4444dddd4444dddd4444';
        const t = await setup('#/home', { __items: { [NO_BOOK]: { Name: 'Not a book' } } });
        const getJSON = t.w.ApiClient.getJSON;
        t.w.ApiClient.getJSON = url => (url.includes('Resolve/' + NO_BOOK)
            ? wait(4000).then(() => (how === 'failing' ? REFUSED() : getJSON(url))) : getJSON(url));
        await t.pm.play({ items: [t.itemFor(NO_BOOK)] });
        await wait(1000);
        t.pm.stop();
        await wait(500);
        t.w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(500);
        t.doc.querySelector('.abp-book [data-act="resume"]').click();
        await wait(1000);
        const asks = () => t.calls.filter(c => c.type === 'GET' && (c.path === 'Audiobooks/Resolve/' + A1 || c.path === 'Audiobooks/Books/book1')).length;
        const before = asks();
        await wait(4000); // the look-up has answered
        await openQueue(t.w);
        check('a look-up of an earlier file ' + how + ' after book 1\'s start: its details stay (nothing asked again), and it is shown',
            asks() === before && playerTitle(t) === 'Project Hail Mary' && playingItem(t) === A1, { before, after: asks(), title: playerTitle(t) });
        t.w.close();
    }

    // ---------------- a speed picked on a stopped book's player page (dogear-speed-without-file-dropped): kept for the
    // book and shown, and Play starts it at that speed (found: dropped without a word, the menu still at 1×).
    {
        const t = await stoppedBook();
        await setSpeed(t.doc, '2');
        await wait(300);
        const saved = settingsPosts(t.calls).pop();
        Object.assign(t.routes, withSettings({ Speed: 2 })); // as the server has it now
        const label = t.player().querySelector('[data-act="speed"]').textContent.trim();
        t.player().querySelector('[data-act="play"]').click();
        await waitFor(() => !!t.hub.element() && !t.hub.element().paused, 5000);
        await wait(1500);
        check('a stopped book, 2× picked on its player page: saved for the book and shown, and Play starts it at 2×',
            /"Speed":2\b/.test(saved || '') && /2/.test(label) && t.hub.element().playbackRate === 2, { saved, label, rate: t.hub.element().playbackRate });
        t.w.close();
    }

    // ---------------- review round 1 (xhigh) of the Wave 2 playback batch: what its findings showed
    {
        // The book's end starts the next book of the series by itself (its answer 1.5 s on); a skip back meanwhile, on
        // the player of the book that ended, starts that book again at the place asked, as before the batch (found:
        // dropped, as a move during another book's start, though the listener never asked for that start).
        const t = await setup('#/home', { ...CRED_ROUTES, __cfg: { ...CFG16, SkipCredits: false }, __play: plan => wait(1500).then(() => plan) });
        const a = await addAudio(t.w, CRED, 30 * 60 - 3);
        await wait(1300);
        await openQueue(t.w);
        await playToEnd(t.w, a);
        await waitFor(() => nextStarted(t.calls) === 1, 3000);
        t.doc.querySelector('.abp-player [data-act="back"]').click();
        await wait(4000);
        const again = posted(t.calls, 'Audiobooks/Books/book5/Play').map(c => ticksOf(c.query));
        check('the book ended, the series\' next book starting by itself, then a skip back: the book that ended starts again 30 s before its end',
            again.length === 1 && near(again[0], 30 * 60 - 30, 2) && playingItem(t) === CRED, { again, item: playingItem(t) });
        t.w.close();
    }
    {
        // A stopped book's Play (its answer 1.5 s on), then 2× picked before it plays: it plays at 2×, and the label
        // stays (found: saved and shown, then the start's details, asked before the pick, put 1× back).
        const t = await stoppedBook({ __play: plan => wait(1500).then(() => plan) });
        t.player().querySelector('[data-act="play"]').click();
        await wait(300);
        await setSpeed(t.doc, '2');
        await waitFor(() => !!t.hub.element() && !t.hub.element().paused, 6000);
        await wait(1500);
        const label = t.player().querySelector('[data-act="speed"]').textContent.trim();
        check('a stopped book\'s Play, then 2× picked before it plays: it plays at 2×, shown', t.hub.element().playbackRate === 2 && /2/.test(label),
            { rate: t.hub.element().playbackRate, label, saved: settingsPosts(t.calls) });
        t.w.close();
    }
    {
        // Paused, Next into skipped end credits (the book waits at their start), then Next again: the book ends there,
        // and the next book starts (found: the second press did nothing).
        const t = await credBook(20 * 60);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.pm.nextTrack();
        await wait(1500);
        const waits = t.a.paused && !finished(t.calls);
        t.pm.nextTrack();
        await wait(3000);
        const el = t.hub.element();
        check('paused, Jellyfin\'s Next into skipped end credits, then Next again: the book ends there, finished once, the next book plays',
            waits && finished(t.calls) === 1 && nextStarted(t.calls) === 1 && !!el && !el.paused, { waits, finished: finished(t.calls), next: nextStarted(t.calls), paused: el && el.paused });
        t.w.close();
    }

    // ---------------- review round 2 (high) of the Wave 2 playback batch: what its findings showed
    {
        // A book whose chapters are its files, its end credits a file of their own (skipped), paused in Part 2:
        // Jellyfin's Next starts it paused at the credits; Next again ends it there (found: jellyfin-web's own, which
        // did nothing, the book never finished).
        const t = await setup('#/home', { ...CRED_ROUTES, ...SPLIT_ROUTES, 'Audiobooks/Books/book5': { ...SPLIT, HasEmbeddedChapters: false }, __play: placedPlay });
        await addAudio(t.w, SPLIT_IDS[1], 4 * 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.pm.nextTrack();
        await wait(5000);
        const waits = playingItem(t) === SPLIT_IDS[2] && t.hub.element().paused && !finished(t.calls);
        t.pm.nextTrack();
        await wait(3000);
        const el = t.hub.element();
        check('chapters as files, paused, Jellyfin\'s Next into skipped end credits, then Next again: the book ends there, finished once, the next book plays',
            waits && finished(t.calls) === 1 && nextStarted(t.calls) === 1 && !!el && !el.paused, { waits, paused: el && el.paused, finished: finished(t.calls), next: nextStarted(t.calls), item: playingItem(t) });
        t.w.close();
    }
    {
        // A stopped book's Play (its answer 1.5 s on), 2× picked, then a favourite (the book's details asked for again,
        // answered before the start's): it plays at 2× (found: the refresh dropped the mark of the pick, and the
        // start's details put 1× back).
        const t = await stoppedBook({ __play: plan => wait(1500).then(() => plan) });
        t.player().querySelector('[data-act="play"]').click();
        await wait(300);
        await setSpeed(t.doc, '2');
        t.player().querySelector('[data-act="favorite"]').click();
        await waitFor(() => !!t.hub.element() && !t.hub.element().paused, 6000);
        await wait(1500);
        const label = t.player().querySelector('[data-act="speed"]').textContent.trim();
        check('a stopped book\'s Play, 2× picked, then a favourite before it plays: it plays at 2×, shown', t.hub.element().playbackRate === 2 && /2/.test(label),
            { rate: t.hub.element().playbackRate, label, fav: t.calls.filter(c => c.type === 'FAVORITE').length });
        t.w.close();
    }
    {
        // Book 2's Part 1 plays; a bookmark in it is tapped on the book's page (a start in the file playing: the player
        // holds nothing while its stream comes, 1 s here), and 2× is picked meanwhile: the file plays at 2× (found:
        // saved and shown, the file then playing at 1×, as nothing applies a speed to the same file again).
        const t = await setup('#/home', { __play: placedPlay, ...BOOK2_LOCATE, __pm: { delay: 1000 } });
        t.routes['Audiobooks/Books/book2'] = Object.assign(JSON.parse(JSON.stringify(multi)),
            { Bookmarks: [{ Id: 'bm1', FileIndex: 0, PositionTicks: 3 * MIN, BookPositionTicks: 3 * MIN, Note: 'here' }] });
        await addAudio(t.w, B1, 60);
        await wait(1300);
        t.w.location.hash = '#/details?id=' + BOOK2_PAGE + '&serverId=srv1';
        await wait(800);
        t.doc.querySelector('.abp-book [data-bm="bm1"]').click();
        await waitFor(() => !t.hub.item(), 5000);
        const empty = !t.hub.item();
        await openQueue(t.w);
        await setSpeed(t.doc, '2');
        await waitFor(() => !!t.hub.item() && !t.hub.element().paused, 6000);
        await wait(1500);
        const label = t.doc.querySelector('.abp-player [data-act="speed"]').textContent.trim();
        check('a start in the file playing, 2× picked while the player holds nothing: the file plays at 2×, shown',
            empty && playingItem(t) === B1 && t.hub.element().playbackRate === 2 && /2/.test(label), { empty, rate: t.hub.element().playbackRate, label });
        t.w.close();
    }
    {
        // Part 2 of that book in Jellyfin's queue with a song after it, paused half a second before its skipped end
        // credits (the next file's): Jellyfin's Next ends the book there, as DogEar's does, and the song plays (found by
        // /simplify of round 2's fixes: jellyfin-web's own Next, the song playing and the book never finished).
        const t = await setup('#/home', { ...CRED_ROUTES, ...SPLIT_ROUTES, 'Audiobooks/Books/book5': { ...SPLIT, HasEmbeddedChapters: false }, __play: placedPlay, __own: true });
        await t.pm.play({ items: [t.itemFor(SPLIT_IDS[1]), t.itemFor(SONG)], startPositionTicks: 280 * TICKS });
        await turns();
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        playTo(t.w, t.hub.element(), 299.5);
        await wait(300);
        const paused = t.hub.element().paused && !finished(t.calls);
        t.pm.nextTrack();
        await wait(4000);
        check('chapters as files, paused within a second of skipped end credits, a song queued after the file: Jellyfin\'s Next ends the book there (finished once), the song playing',
            paused && finished(t.calls) === 1 && songPlays(t), { paused, finished: finished(t.calls), item: playingItem(t), song: t.own.plays });
        t.w.close();
    }

    // ---------------- review round 3 (medium) of the Wave 2 playback batch: what its findings showed
    {
        // On a device that controls another, the book there paused: Next into its skipped end credits leaves it paused
        // at their start; Next again ends it there (found: a seek to where it already was, the book never finished).
        const { A, B, close } = await castPair(20 * 60, { AutoPlayNextInSeries: false });
        A.q('[data-act="play"]').click();
        await waitFor(() => B.hub.element().paused, 3000);
        await wait(1000);
        A.q('[data-act="next"]').click();
        await wait(3000);
        const waits = B.hub.element() && B.hub.element().paused && !finished(B.calls);
        A.q('[data-act="next"]').click();
        await wait(3000);
        check('a device that controls another, the book paused: Next into skipped end credits waits there, Next again ends the book there (finished once)',
            waits && finished(B.calls) === 1, { waits, finished: finished(B.calls), t: B.hub.element() && B.hub.element().currentTime });
        close();
    }
    {
        // A stopped book's player page, then Jellyfin set to play on a device DogEar can't control (a Chromecast): a
        // speed picked there is not saved for the book (found: saved and shown, nothing playing at it).
        const t = await stoppedBook();
        t.pm.setActivePlayer({ isLocalPlayer: false, name: 'Chromecast', id: 'chromecast' }, { id: 'cc', name: 'Chromecast', deviceName: 'Chromecast', supportedCommands: [] });
        await wait(1200);
        const shown = !!t.player();
        if (shown) {
            await setSpeed(t.doc, '2');
            await wait(1000);
        }
        check('a stopped book\'s player page, Jellyfin playing on a Chromecast: a speed picked is not saved for the book', !settingsPosts(t.calls).length,
            { shown, posts: settingsPosts(t.calls).length });
        t.w.close();
    }

    // ---------------- review round 4 (high) of the Wave 2 playback batch: what its findings showed
    {
        // As round 3's first check, the playing device then reporting a place a hair before the credits' start (a
        // position read back through seconds can come a tick short): Next again still ends the book there (found:
        // the same seek sent again, the book never finished).
        const { A, B, a, close } = await castPair(20 * 60, { AutoPlayNextInSeries: false });
        A.q('[data-act="play"]').click();
        await waitFor(() => a.paused, 3000);
        await wait(1000);
        A.q('[data-act="next"]').click();
        await wait(3000);
        const waits = a.paused && !finished(B.calls);
        playTo(B.w, a, 28 * 60 - 0.0001);
        await setSpeed(A.doc, '1.25'); // an action: the playing device reports its place again
        await wait(3000);
        A.q('[data-act="next"]').click();
        await wait(3000);
        check('a device that controls another, the paused book reported a hair before its skipped end credits: Next still ends it there (finished once)',
            waits && finished(B.calls) === 1, { waits, finished: finished(B.calls), t: a.currentTime });
        close();
    }
    {
        // A stopped book's player page, 2× picked and Play pressed at once, the save of the pick answered only 2 s on
        // (a slow link) and the book's details, asked for by the start, answered before it with the old speed: it
        // plays at 2× (found: the pick, made before the press, was put back to 1×).
        const t = await stoppedBook();
        const ajax = t.w.ApiClient.ajax;
        t.w.ApiClient.ajax = req => /\/Settings$/.test(req.url.split('?')[0]) ? wait(2000).then(() => ajax(req)) : ajax(req);
        await wait(16000); // the details kept for 15 s are gone: the start asks for them again
        await setSpeed(t.doc, '2');
        t.player().querySelector('[data-act="play"]').click();
        await waitFor(() => !!t.hub.element() && !t.hub.element().paused, 6000);
        await wait(2500);
        const label = t.player().querySelector('[data-act="speed"]').textContent.trim();
        check('a stopped book, 2× picked and Play at once, the save answered after the start\'s details: it plays at 2×, shown',
            t.hub.element().playbackRate === 2 && /2/.test(label), { rate: t.hub.element().playbackRate, label });
        t.w.close();
    }
    {
        // A stopped book with a speed of 1.5× saved, Jellyfin then playing on a Chromecast: the player page doesn't
        // show the saved speed as the one playing (found: 1.5× shown, and no pick could change it).
        const t = await stoppedBook(withSettings({ Speed: 1.5 }));
        const here = t.player().querySelector('[data-act="speed"]').textContent.trim();
        t.pm.setActivePlayer({ isLocalPlayer: false, name: 'Chromecast', id: 'chromecast' }, { id: 'cc', name: 'Chromecast', deviceName: 'Chromecast', supportedCommands: [] });
        await wait(2200);
        await setSleep(t.doc, '30'); // the page drawn again
        const label = t.player() && t.player().querySelector('[data-act="speed"]').textContent.trim();
        check('a stopped book with 1.5× saved: shown on this device, not while Jellyfin plays on a Chromecast', /1\.5/.test(here) && !/1\.5/.test(label || ''), { here, label });
        t.w.close();
    }

    // ---------------- a paused book waiting at its skipped end credits, then a Stop: the book is finished
    // (dogear-stop-at-skipped-credits-unfinished; chosen 19 Dec: "Yes, Stop there finishes it"). Nothing of
    // it is left to hear, and Play or Next from there finish it too; no next book starts at a Stop (found: the stop
    // reported at the credits' start, the book left unfinished in Continue Listening at about 100%).
    for (const [what, split, seconds, stop] of [
        ['DogEar\'s Stop, the end credits in the file playing', false, 20 * 60, t => t.doc.querySelector('.abp-player [data-act="stop"]').click()],
        ['Jellyfin\'s Stop, the end credits in the file playing', false, 20 * 60, t => t.pm.stop()],
        ['DogEar\'s Stop, the end credits in another file', true, 4 * 60, t => t.doc.querySelector('.abp-player [data-act="stop"]').click()]
    ]) {
        const t = await setup('#/home', { ...CRED_ROUTES, ...(split ? { ...SPLIT_ROUTES, __play: placedPlay } : {}) });
        await addAudio(t.w, split ? SPLIT_IDS[1] : CRED, seconds);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(5000);
        const a = t.hub.element(), waits = !!a && a.paused && !finished(t.calls);
        stop(t);
        await wait(3000);
        check('the credits book paused, Next into its skipped end credits, then ' + what + ': finished once, no next book started, nothing playing',
            waits && finished(t.calls) === 1 && !nextStarted(t.calls) && !t.hub.item(), { waits, finished: finished(t.calls), next: nextStarted(t.calls), item: playingItem(t) });
        t.w.close();
    }
    {
        // Kept: a paused book stopped anywhere before its skipped end credits is not finished.
        const t = await setup('#/home', CRED_ROUTES);
        await addAudio(t.w, CRED, 20 * 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(3000);
        check('the credits book paused before its skipped end credits, then Stop: not finished', !finished(t.calls) && !t.hub.item(), { finished: finished(t.calls) });
        t.w.close();
    }

    // ---------------- review round 1 (xhigh) of that fix: only a book come to rest at its skipped end credits is over
    {
        // Paused in Part 2, Next into the end credits' file, whose stream can't be had (Jellyfin gives up with no
        // stop): nobody pressed Stop, and the book is not finished (found: marked finished as the empty player was seen).
        const t = await setup('#/home', { ...CRED_ROUTES, ...SPLIT_ROUTES, __play: placedPlay });
        await addAudio(t.w, SPLIT_IDS[1], 4 * 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.pmOptions.answer = item => { if (item.Id === SPLIT_IDS[2]) { throw new Error('PlaybackInfo failed'); } };
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(6000);
        check('the credits book paused, Next into its end credits\' file, which can\'t be played: not finished', !finished(t.calls), { finished: finished(t.calls), item: playingItem(t) });
        t.w.close();
    }
    for (const [what, first, then] of [
        ['waiting at its skipped end credits, Previous, then Stop before the chapter before plays', true, '[data-act="prev"]'],
        ['paused before them, Next, then Stop before the credits\' file comes', false, '[data-act="next"]']
    ]) {
        // A Stop while a paused move is still on its way: the book hasn't come to rest at its end credits (found: the
        // move out of them finished the book, judged by the file still loaded).
        const t = await setup('#/home', { ...CRED_ROUTES, ...SPLIT_ROUTES, __play: placedPlay });
        await addAudio(t.w, SPLIT_IDS[1], 4 * 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        if (first) {
            t.doc.querySelector('.abp-player [data-act="next"]').click();
            await wait(5000);
        }
        const item = playingItem(t);
        t.doc.querySelector('.abp-player ' + then).click();
        await wait(300);
        t.doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(4000);
        check('the credits book paused, ' + what + ': not finished, nothing playing', item === SPLIT_IDS[first ? 2 : 1] && !finished(t.calls) && !t.hub.item(),
            { item, finished: finished(t.calls), now: playingItem(t) });
        t.w.close();
    }
    {
        // The Stop's Finished refused by the server (it restarts): Next on the stopped player still finishes the book,
        // as it does for any stopped book (found: the book counted as ended on this page, and nothing could end it).
        const t = await setup('#/home', CRED_ROUTES);
        const ajax = t.w.ApiClient.ajax;
        let refuse = true;
        t.w.ApiClient.ajax = req => (refuse && /\/Finished$/.test(req.url.split('?')[0]) ? (ajax(req), REFUSED()) : ajax(req));
        await addAudio(t.w, CRED, 20 * 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(5000);
        t.doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(3000);
        const refused = finished(t.calls);
        refuse = false;
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(3000);
        check('the Stop at skipped end credits, its Finished refused, then Next on the stopped player: the book is finished (sent again)',
            refused === 1 && finished(t.calls) === 2, { refused, finished: finished(t.calls), t: t.hub.element() && t.hub.element().currentTime });
        t.w.close();
    }

    // ---------------- review round 2 (high) of that fix: at rest there as look saw it, and a new start may end it again
    {
        // The credits book waiting paused at its skipped end credits; a bookmark early in the book is tapped on its
        // page (a start with no Pause kept, its answer 1.5 s on), then Jellyfin's Stop before it plays: the listener
        // had left the credits, and the book is not finished (found: finished, by the file still loaded).
        const PAGE5 = 'fedc0000000000000000000000000005';
        const t = await setup('#/home', { ...CRED_ROUTES, ['Audiobooks/Locate/' + PAGE5]: { LibraryId: 'abc00000000000000000000000000001', BookId: 'book5', Author: 'A' },
            __play: plan => wait(1500).then(() => plan) });
        t.routes['Audiobooks/Books/book5'] = Object.assign(JSON.parse(JSON.stringify(credits)),
            { Bookmarks: [{ Id: 'bm1', FileIndex: 0, PositionTicks: MIN, BookPositionTicks: MIN, Note: 'early' }] });
        await addAudio(t.w, CRED, 20 * 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(5000);
        const a = t.hub.element(), waits = !!a && a.paused && !finished(t.calls);
        t.w.location.hash = '#/details?id=' + PAGE5 + '&serverId=srv1';
        await wait(800);
        t.doc.querySelector('.abp-book [data-bm="bm1"]').click();
        await wait(300);
        t.pm.stop();
        await wait(4000);
        check('the credits book waiting at its skipped end credits, a bookmark early in it tapped, then Stop before it plays: not finished',
            waits && !finished(t.calls), { waits, finished: finished(t.calls), item: playingItem(t) });
        t.w.close();
    }
    {
        // After the Stop there marked the book finished, Play starts it 10 s before its end credits (the server's
        // place): it ends at them again, and the next book of the series starts (found: its end still counted as
        // handled on this page, the skipped end credits played and no next book came).
        let late = false;
        const t = await setup('#/home', { ...CRED_ROUTES, __play: plan => (late ? Object.assign(plan, { StartPositionTicks: (28 * 60 - 10) * TICKS }) : plan) });
        await addAudio(t.w, CRED, 20 * 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(5000);
        t.doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(3000);
        const stopped = finished(t.calls);
        late = true;
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await waitFor(() => !!t.hub.element() && !t.hub.element().paused, 6000);
        await wait(1500);
        const from = t.hub.element().currentTime;
        playTo(t.w, t.hub.element(), 28 * 60 + 0.5); // it plays on into its end credits
        await wait(3000);
        check('the Stop at skipped end credits, then Play from 10 s before them: the book ends there again, the next book started',
            stopped === 1 && finished(t.calls) === 2 && nextStarted(t.calls) === 1, { stopped, from, finished: finished(t.calls), next: nextStarted(t.calls) });
        t.w.close();
    }

    // ---------------- review round 3 (medium) of that fix: a Stop asked for, at the place the book is at
    const restingAtCredits = async (extra = {}) => {
        // The credits book (one file), paused, moved by Next to its skipped end credits, at rest there.
        const t = await setup('#/home', { ...CRED_ROUTES, ...extra });
        await addAudio(t.w, CRED, 20 * 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(5000);
        t.rests = !!t.hub.element() && t.hub.element().paused && !finished(t.calls);
        return t;
    };
    {
        // Previous from there (a seek within the file), then Stop at once: the listener moved back a chapter, and the
        // book is not finished (found: finished, the rest still marked until the next look).
        const t = await restingAtCredits();
        t.doc.querySelector('.abp-player [data-act="prev"]').click();
        t.doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(3000);
        check('the credits book at rest at its skipped end credits, Previous, then Stop at once: not finished', t.rests && !finished(t.calls) && !t.hub.item(),
            { rests: t.rests, finished: finished(t.calls) });
        t.w.close();
    }
    {
        // A song started in Jellyfin's own player while the book rests there: no Stop was asked for, and the book is
        // not finished (found: finished as Jellyfin stopped DogEar's player for the song).
        const t = await restingAtCredits({ __own: true });
        await t.pm.play({ items: [t.itemFor(SONG)] });
        await wait(3000);
        check('the credits book at rest at its skipped end credits, a song started in Jellyfin\'s player: not finished', t.rests && !finished(t.calls) && songPlays(t),
            { rests: t.rests, finished: finished(t.calls), song: t.own.plays });
        t.w.close();
    }
    {
        // After the Stop there, the book's file started by Jellyfin itself 10 s before the end credits (no start of
        // DogEar's): it ends at them again and the next book starts (found: its end still counted as handled).
        const t = await restingAtCredits();
        t.doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(3000);
        const stopped = finished(t.calls);
        const a = await addAudio(t.w, CRED, 28 * 60 - 10);
        await wait(1500);
        playTo(t.w, a, 28 * 60 + 0.5);
        await wait(3000);
        check('the Stop at skipped end credits, then Jellyfin\'s own play of the file 10 s before them: the book ends there again, the next book started',
            t.rests && stopped === 1 && finished(t.calls) === 2 && nextStarted(t.calls) === 1, { rests: t.rests, stopped, finished: finished(t.calls), next: nextStarted(t.calls) });
        t.w.close();
    }

    // ---------------- review round 4 (high) of that fix: Jellyfin's own move away from the credits, and the book back
    // after another one
    for (const [delay, after, still, where] of [[1500, 300, true, 'before Jellyfin has stopped the book'], [400, 600, false, 'once Jellyfin has stopped the book for it']]) {
        // Jellyfin's own play of the book's file from its first minute while the book rests there (its item page, a
        // queue entry, another client), then Stop before it plays: the listener had left the credits, and the book is
        // not finished (found: finished; only DogEar's own starts and seeks ended the rest).
        const t = await restingAtCredits();
        t.pmOptions.delay = delay;
        t.pm.play({ items: [t.itemFor(CRED)], startPositionTicks: MIN }).catch(() => {});
        await wait(after);
        const loaded = !!t.hub.item();
        t.pm.stop();
        await wait(4000);
        check(`the credits book at rest at its skipped end credits, Jellyfin's own play of its file, then Stop ${where}: not finished`,
            t.rests && loaded === still && !finished(t.calls), { rests: t.rests, loaded, finished: finished(t.calls), item: playingItem(t) });
        t.w.close();
    }
    for (const [delay, after, still, where] of [[1500, 300, true, 'before Jellyfin has stopped the book'], [400, 600, false, 'once Jellyfin has stopped the book for it']]) {
        // The same by a pick in Jellyfin's queue (the book's file again, from its start). The book is paused there, so
        // the pick is DogEar's move to that file's start, which keeps the Pause (dogear-paused-queue-pick-plays): the
        // Stop then ends that start, and the book isn't finished, whenever it comes.
        const t = await restingAtCredits();
        t.pmOptions.delay = delay;
        await pickInQueue(t, 0);
        await wait(after);
        const loaded = !!t.hub.item();
        t.pm.stop();
        await wait(4000);
        check(`the credits book at rest at its skipped end credits, its entry picked in Jellyfin's queue, then Stop ${where}: not finished`,
            t.rests && !finished(t.calls), { rests: t.rests, loaded, still, finished: finished(t.calls), item: playingItem(t) });
        t.w.close();
    }
    {
        // The end credits in a file of their own, the book at rest at their start (paused, by Next), that file picked
        // again in Jellyfin's queue (where the book already waits), then Stop: finished, as at the rest without the
        // pick (review round 1 of dogear-paused-queue-pick-plays; found: not, the pick DogEar took counted as
        // Jellyfin's move under way for 15 s).
        const t = await setup('#/home', { ...CRED_ROUTES, ...SPLIT_ROUTES, __play: placedPlay });
        await addAudio(t.w, SPLIT_IDS[1], 4 * 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(5000);
        const rests = playingItem(t) === SPLIT_IDS[2] && !!t.hub.element() && t.hub.element().paused && !finished(t.calls);
        await pickInQueue(t, 2);
        await wait(1500);
        t.doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(3000);
        check('end credits in a file of their own, the book at rest at their start, their file picked in Jellyfin\'s queue, then Stop: finished once, the next book not started',
            rests && finished(t.calls) === 1 && !nextStarted(t.calls), { rests, finished: finished(t.calls), next: nextStarted(t.calls), item: playingItem(t) });
        t.w.close();
    }
    for (const own of [true, false]) {
        // After the Stop there marked the book finished, another book plays; then the book comes back 10 s before its
        // end credits with no stop between, by DogEar's Play on its page or by Jellyfin's own play of its file: it ends
        // at them again and the next book starts (found: its end still counted as handled, as nothing had stopped).
        const PAGE5 = 'fedc0000000000000000000000000005';
        let late = false;
        const t = await restingAtCredits({ ['Audiobooks/Locate/' + PAGE5]: { LibraryId: 'abc00000000000000000000000000001', BookId: 'book5', Author: 'A' },
            __play: plan => (late && plan.BookId === 'book5' ? Object.assign(plan, { StartPositionTicks: (28 * 60 - 10) * TICKS }) : plan) });
        t.doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(3000);
        const stopped = finished(t.calls);
        await addAudio(t.w, B1, 60); // another book plays
        await wait(1500);
        const other = playingItem(t) === B1;
        late = true;
        if (own) {
            t.w.location.hash = '#/details?id=' + PAGE5 + '&serverId=srv1';
            await wait(800);
            t.doc.querySelector('.abp-book [data-act="resume"]').click();
            await waitFor(() => playingItem(t) === CRED && !t.hub.element().paused, 6000);
        } else {
            await addAudio(t.w, CRED, 28 * 60 - 10);
        }
        await wait(1500);
        playTo(t.w, t.hub.element(), 28 * 60 + 0.5);
        await wait(3000);
        check(`the Stop at skipped end credits, another book, then the book again by ${own ? 'DogEar\'s Play' : 'Jellyfin\'s own play'} 10 s before them: it ends there again, the next book started`,
            t.rests && other && stopped === 1 && finished(t.calls) === 2 && nextStarted(t.calls) === 1, { rests: t.rests, other, stopped, finished: finished(t.calls), next: nextStarted(t.calls) });
        t.w.close();
    }

    // ---------------- the last review round (high) of that fix, after /simplify
    {
        // The book's end at its skipped end credits, the next book's play failing once in jellyfin-web (before its
        // stop): the book ended once and the next book was asked for once (found: its end released as look resolved
        // again the file that never left the player, so it ended over and over, a Finished and a Play each time).
        const t = await setup('#/home', CRED_ROUTES);
        const a = await addAudio(t.w, CRED, 28 * 60 - 6);
        await wait(300);
        const next = t.routes['Audiobooks/Books/book6'].Files.map(f => f.ItemId), play = t.pm.play;
        let rejected = 0;
        t.pm.play = function (o) {
            if (o && o.ids && o.ids.some(id => next.includes(id)) && !rejected) {
                rejected++;
                return Promise.reject(new Error('item lookup failed'));
            }
            return play.apply(this, arguments);
        };
        await seekTo(t.w, a, 28 * 60 + 1, () => finished(t.calls) === 1 && nextStarted(t.calls) === 1);
        await wait(10000);
        check('the book\'s end at skipped end credits, the next book\'s play failing once: ended once, the next book asked for once',
            rejected === 1 && finished(t.calls) === 1 && nextStarted(t.calls) === 1, { rejected, finished: finished(t.calls), next: nextStarted(t.calls) });
        t.w.close();
    }
    {
        // A play that goes nowhere while the book rests at its skipped end credits (it fails before its stop), then
        // DogEar's Stop 20 s on: the book never left, and it is finished (found: left unfinished, the count of plays and
        // moves changed for good).
        const t = await restingAtCredits();
        const failed = await t.pm.play({ items: [] }).then(() => false, () => true);
        await wait(20000);
        t.doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(3000);
        check('the credits book at rest at its skipped end credits, a play that failed, then Stop 20 s on: finished', t.rests && failed && finished(t.calls) === 1 && !t.hub.item(),
            { rests: t.rests, failed, finished: finished(t.calls) });
        t.w.close();
    }

    // ---------------- one more review round (high) over the playback lane's work
    {
        // Paused, moved to the skipped end credits by Jellyfin's own Next (the lock screen, a headset, the now-playing
        // bar: playbackManager.nextTrack, which DogEar takes as a chapter move), then Stop 5 s on: finished (found: left
        // unfinished, the Next counted as a move still under way for 15 s).
        const t = await setup('#/home', CRED_ROUTES);
        await addAudio(t.w, CRED, 20 * 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(500);
        t.pm.nextTrack();
        await wait(5000);
        const rests = !!t.hub.element() && t.hub.element().paused && !finished(t.calls);
        t.pm.stop();
        await wait(3000);
        check('paused, Jellyfin\'s own Next into the skipped end credits, then Stop 5 s on: finished', rests && finished(t.calls) === 1 && !t.hub.item(),
            { rests, finished: finished(t.calls) });
        t.w.close();
    }

    // ---------------- DogEar's Stop of a start on its way, then the listener's own play of that start's file
    // (dogear-play-after-stopped-start-stopped): book 2's Part 1 plays, Part 3 is tapped in the chapter list, the server
    // has answered, DogEar's Stop; 2 s on Jellyfin plays Part 3 (the item page's Play): it plays (found: stopped as the
    // dropped start's late play, for 20 s after the Stop). Another play asked of playbackManager since DogEar's own
    // (hub.picksSince) is what tells them apart.
    {
        const t = await setup('#/home', { __play: atChapter(multi), __pm: { delay: 400 } });
        await addAudio(t.w, B1, 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="2"]').click();
        await waitFor(() => posted(t.calls, 'Audiobooks/Books/book2/Play').length === 1);
        await turns();
        t.doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(2000);
        const stopped = !t.hub.item();
        await t.pm.play({ items: [t.itemFor(B3)] });
        await wait(3000);
        check('DogEar\'s Stop of a start on its way, then Jellyfin\'s own play of that start\'s file 2 s on: it plays',
            stopped && playingItem(t) === B3 && !t.hub.element().paused, { stopped, item: playingItem(t) });
        t.w.close();
    }

    // ---------------- review round 1 (xhigh) of that fix: in a SyncPlay group playbackManager.play is the group's
    // request, and jellyfin-web's own play (the one player.js counts) runs only once the group's queue comes back
    // (syncPlay/ui/players/NoActivePlayer.js lines 46 and 64, core/QueueCore.js line 233, at 12.4). The book's end while a
    // start into it is on its way, as above (the pinned case): still stopped as it lands (found: its number, read as
    // play returned, was one short, so the start counted as another play and the finished book played on). The group's
    // request is modelled as jellyfin-web's play run a turn later: with a longer wait the start is over before the book's
    // end, in the reviewed code too, and nothing is dropped.
    {
        const { w, doc, pm, pmOptions, hub, calls } = await setup('#/home');
        const a = await addAudio(w, multiFiles[2].ItemId, 4 * 60 + 50);
        await wait(1300);
        await openQueue(w);
        const local = pm.play;
        pm.play = options => Promise.resolve().then(() => local.call(pm, options)); // the group's request, run a moment later
        pmOptions.delay = 400;
        doc.querySelector('.abp-player .abp-chapter-list [data-chapter="0"]').click();
        await waitFor(() => pm.streamInfos.length === 1 && calls.some(c => c.path === 'Audiobooks/Books/book2/Play'));
        await wait(50);
        w.__t.media.finish(a);
        await waitFor(() => pm.stopCalls === 1, 3000);
        await wait(300);
        check('the book\'s end while a start into it is on its way, its play sent on later (a SyncPlay group): the start stopped as it lands',
            pm.stopCalls === 1 && !hub.item() && calls.some(c => c.path === 'Audiobooks/Books/book2/Finished'), { stops: pm.stopCalls, item: hub.item() && hub.item().Id });
        w.close();
    }

    // ---------------- review round 3 (medium) of that fix: the page's first start, and a play of something else
    {
        // The page's first start of a book (DogEar's player has played nothing yet): its play is counted like any
        // other, so a play of its file asked later is told from it (found: playbackManager wasn't watched before the
        // player's first play(), the start went uncounted and the listener's play looked like it). Jellyfin's Stop
        // before it plays overtakes it, and Jellyfin's own play of the file 2 s on plays.
        const t = await setup('#/home', { __pm: { delay: 400 } });
        await wait(900);
        await playFromLibrary(t.doc, 'book2');
        await waitFor(() => posted(t.calls, 'Audiobooks/Books/book2/Play').length === 1);
        await turns();
        const counted = t.hub.picks();
        t.pm.stop();
        await wait(2000);
        const stopped = !t.hub.item();
        await t.pm.play({ items: [t.itemFor(B1)] });
        await wait(3000);
        check('the page\'s first start: counted, stopped on its way by Jellyfin\'s Stop, then Jellyfin\'s own play of its file 2 s on plays',
            counted === 1 && stopped && t.hub.picks() === 3 && playingItem(t) === B1 && !t.hub.element().paused, { counted, stopped, item: playingItem(t) });
        t.w.close();
    }
    {
        // The book's end while a start into it is on its way (the pinned case), then a song played from Jellyfin's
        // pages before that start lands: the start is still stopped as it lands, the finished book doesn't play again
        // (found: any other play asked since let the dropped start play).
        const { w, doc, pm, pmOptions, hub, calls } = await setup('#/home');
        const a = await addAudio(w, multiFiles[2].ItemId, 4 * 60 + 50);
        await wait(1300);
        await openQueue(w);
        pmOptions.delay = 400;
        doc.querySelector('.abp-player .abp-chapter-list [data-chapter="0"]').click();
        await waitFor(() => pm.streamInfos.length === 1 && calls.some(c => c.path === 'Audiobooks/Books/book2/Play'));
        await wait(50);
        w.__t.media.finish(a);
        pm.play({ items: [w.__t.itemFor(SONG)] }).catch(() => {});
        await wait(3000);
        const book = hub.item() && hub.item().Id;
        check('the book\'s end while a start into it is on its way, then a song played: the start stopped as it lands',
            pm.stopCalls === 1 && book !== multiFiles[0].ItemId && calls.some(c => c.path === 'Audiobooks/Books/book2/Finished'), { stops: pm.stopCalls, book });
        w.close();
    }

    // ================================================================ the review before 0.9.7.0: its low findings 1, 2, 3
    // and 5 (dogear-audiobooks-review-low)

    // ---------------- 1. the bedtime hour and the last timer set on another device reach a page left open: taken from
    // each book's details as they arrive (found: only from the first details of the page's life). Not from details asked
    // for before a save from here was answered.
    {
        const subs = [];
        const t = await setup('#/home', Object.assign({ __api: () => ({ subscribe: (types, fn) => subs.push({ types, fn }) }) }, withSettings({ SleepTimer: '30', BedtimeHour: -1 })));
        await addAudio(t.w, A1, 12 * 60);
        await wait(1300);
        await openQueue(t.w);
        const bedtime = async () => {
            t.doc.querySelector('.abp-player [data-act="sleep"]').click();
            await wait(50);
            const menu = [...t.doc.querySelectorAll('.abp-menu')].pop(), text = menu.querySelector('[data-id="bedtime"]').textContent;
            const first = menu.querySelector('[data-id]').getAttribute('data-id');
            t.w.history.back();
            await wait(200);
            return first + ' ' + text.replace(/\s+/g, ' ').trim();
        };
        const before = await bedtime();
        t.routes['Audiobooks/Books/book1'] = Object.assign({}, single, { Settings: { SleepTimer: '45', BedtimeHour: 22 } }); // on another device
        await wait(16000); // the copy kept is over 15 s old
        t.w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        await openQueue(t.w);
        const after = await bedtime();
        check('sleep settings changed on another device: the next details of a book bring them to a page left open',
            /^30 .*Off/.test(before) && /^45 .*From 22:00/.test(after), before + ' | ' + after);
        const getJSON = t.w.ApiClient.getJSON;
        t.w.ApiClient.getJSON = url => { const r = getJSON(url); return /\/Audiobooks\/Books\/book1$/.test(new URL(url).pathname) ? r.then(x => wait(1000).then(() => x)) : r; };
        // Review round 2 (high): also when Jellyfin's live update empties the kept copies while the details are on their
        // way, answering in 1 s (found: taken only while the cache was the one asked from, which each update replaces).
        t.routes['Audiobooks/Books/book1'] = Object.assign({}, single, { Settings: { SleepTimer: '60', BedtimeHour: 23 } });
        await wait(16000);
        t.w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1&live=1';
        await wait(300);
        subs.forEach(sub => sub.types.includes('UserDataChanged') && sub.fn({}, { MessageType: 'UserDataChanged' }));
        await wait(1500);
        await openQueue(t.w);
        const live = await bedtime();
        check('... also from details that arrive after a live update emptied the kept copies', /^60 .*From 23:00/.test(live), live);
        // Details asked for (answering in 1 s), then the bedtime turned off here: the old answer doesn't put it back.
        await wait(16000);
        t.w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1&again=1';
        await wait(300);
        await openQueue(t.w);
        await setSleep(t.doc, 'bedtime');
        await pick(t.doc, 'off');
        await wait(1500);
        const kept = await bedtime();
        check('... not from details asked for before a change saved here was answered', /Off/.test(kept) && settingsPosts(t.calls).some(b => /"BedtimeHour":-1/.test(b)), kept);
        t.w.close();
    }

    // ---------------- 2. the book's end, the next book's start refused: no "Now playing" (found: told on every path)
    {
        // The credits book played into its skipped end credits, its Play requests answered by play: what was told.
        const ended = async play => {
            const toasts = [];
            const t = await setup('#/home', Object.assign({}, CRED_ROUTES, { __deps: { toast: text => toasts.push(text) } }, play && { __play: play }));
            const a = await addAudio(t.w, CRED, 28 * 60 - 6);
            await wait(300);
            await seekTo(t.w, a, 28 * 60 + 1, () => finished(t.calls) === 1 && nextStarted(t.calls) === 1);
            await wait(1500);
            t.w.close();
            return { ok: finished(t.calls) === 1 && nextStarted(t.calls) === 1, toasts };
        };
        const refused = await ended(plan => (plan.BookId === 'book6' ? { Error: 'no-session' } : plan));
        check('the book\'s end, the next book\'s start refused: its error told, not "Now playing"',
            refused.ok && refused.toasts.some(x => /Could not start playback/.test(x)) && !refused.toasts.some(x => /Now playing/.test(x)), refused.toasts.join(' | '));
        const started = await ended();
        check('the book\'s end, the next book started: "Now playing" told', started.ok && started.toasts.some(x => /Now playing: Saga Book Two/.test(x)), started.toasts.join(' | '));
    }

    // ---------------- 3. a Stop with nothing loaded (while a play is on its way), then a pause seconds later: no "slow
    // stop" told (found: the Stop waited for an answer for ever); nor after a Stop that nothing answered within 30 s
    {
        const slow = t => t.calls.filter(c => c.path === 'Audiobooks/Diagnostics').map(c => c.body.Reason);
        const t = await stoppedBook({ __pm: { delay: 3000 } });
        t.pm.play({ items: [t.itemFor(A1)] }).catch(() => {}); // on its way: the player holds nothing yet
        await wait(200);
        const empty = !t.hub.item();
        t.player().querySelector('[data-act="stop"]').click();
        await wait(8000);
        const a = await addAudio(t.w, A1, 60);
        await wait(1300);
        t.w.__t.pm.pause();
        await wait(500);
        check('a Stop with nothing loaded, a pause 10 s on: no slow stop told', empty && a.paused && !slow(t).length, slow(t).join(' | '));
        t.w.close();

        const u = await setup('#/home');
        const b = await addAudio(u.w, A1, 60);
        await wait(1300);
        await openQueue(u.w);
        u.pm.stop = () => Promise.resolve(); // a Stop nothing answers
        u.doc.querySelector('.abp-player [data-act="stop"]').click();
        await wait(40000);
        u.w.__t.pm.pause();
        await wait(500);
        check('a Stop nothing answered, a pause 40 s on: not told as a slow stop', b.paused && !slow(u).length, slow(u).join(' | '));
        u.w.close();
    }

    // ---------------- 5. someone else signs in without a reload, then plays a file of the last user's book from
    // Jellyfin's page: their own settings apply (found: the last user's speed, kept with the book's details)
    {
        const t = await stoppedBook(withSettings({ Speed: 1.75 }));
        t.w.ApiClient.getCurrentUserId = () => 'user2';
        t.routes['Audiobooks/Books/book1'] = Object.assign({}, single, { Settings: { Speed: 1.25 } });
        t.w.location.hash = '#/home?u=2';
        await wait(1000);
        const a = await addAudio(t.w, A1, 60);
        await wait(1300);
        check('user switch: a file of the last user\'s book plays at the new user\'s speed', a.playbackRate === 1.25, a.playbackRate);
        t.w.close();
    }

    // ================================================================ a slow look-up of one file, then another file plays
    // (dogear-slow-lookup-holds-next-look)
    // The look-up (Resolve) of one file answers 10 s late: then the server's answer, or `answer`'s.
    const slowResolve = (t, id, answer) => {
        const getJSON = t.w.ApiClient.getJSON;
        t.w.ApiClient.getJSON = url => (new URL(url).pathname.endsWith('/Audiobooks/Resolve/' + id) ? wait(10000).then(() => (answer || getJSON)(url))
            : getJSON(url));
    };
    for (const after of ['book', 'no book', 'failed']) {
        // Book 2's file starts, its look-up (Resolve) slow (10 s); a second later the listener plays book 1's file from
        // Jellyfin's pages: book 1 is looked up at once and shown, at its speed; book 2's late answer changes nothing
        // (found: book 1 waited for book 2's answer, ~9 s with nothing of it shown). Also when that late answer says
        // the file is no book's, or fails.
        const t = await setup('#/home', withSettings({ Speed: 1.5 }));
        await wait(500);
        if (after === 'no book') {
            delete t.routes['Audiobooks/Resolve/' + B1]; // setup's 404, as Jellyfin answers
        }
        slowResolve(t, B1, after === 'failed' && REFUSED);
        await addAudio(t.w, B1, 60);
        await wait(1000);
        const a = await addAudio(t.w, A1, 60);
        await wait(1500);
        const asked = t.calls.some(c => c.path === 'Audiobooks/Resolve/' + A1 || c.path === 'Audiobooks/Books/book1');
        await openQueue(t.w);
        const early = playerTitle(t) || '', rate = a.playbackRate;
        await wait(10000); // book 2's answer comes
        const late = playerTitle(t) || '';
        check(`a slow look-up of one file (its answer: ${after}), then another book's file plays: looked up at once, shown, at its speed; the late answer changes nothing`,
            asked && /Project Hail Mary/.test(early) && rate === 1.5 && /Project Hail Mary/.test(late) && a.playbackRate === 1.5, { asked, early, rate, late, after: a.playbackRate });
        t.w.close();
    }

    // Book 1 plays with its voice boost on, then a file of no book, its look-up slow, and the listener stops it before
    // the answer: once the answer says no book, the boost is off (plainSound), as when the answer comes before the Stop
    // (found by review: the Stop made the answer look like another file's, and book 1's sound stayed on).
    for (const slow of [false, true]) {
        const NO_BOOK = 'dddd4444dddd4444dddd4444dddd4444';
        const t = await setup('#/home', { __audio: true, __cfg: CFG16, __items: { [NO_BOOK]: { Name: 'Not a book' } } });
        await wait(500);
        if (slow) {
            slowResolve(t, NO_BOOK);
        }
        await addAudio(t.w, A1, 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="boost"]').click();
        await wait(300);
        const on = t.hub.boostOn();
        await addAudio(t.w, NO_BOOK, 0);
        await wait(2000);
        t.pm.stop();
        await wait(slow ? 10000 : 500); // the answer: no book
        check(`book 1's boost on, then a file of no book${slow ? ', its look-up slow,' : ''} stopped before the answer: the boost goes once the answer comes`,
            on && !t.hub.boostOn(), { on, after: t.hub.boostOn() });
        t.w.close();
    }
    // A book's file (B2) follows the slow file (A1), then the slow file plays again before its answer: it is followed again
    // at once (found by review: look skipped it until the old answer came, the book still taken as playing).
    {
        const t = await setup('#/home', withSettings({ Speed: 1.5 }));
        await wait(500);
        slowResolve(t, A1);
        await addAudio(t.w, B1, 60);
        await wait(1000);
        await addAudio(t.w, A1, 60);
        await wait(1000);
        await addAudio(t.w, B2, 60);
        await wait(1000);
        const a = await addAudio(t.w, A1, 60);
        await wait(1500);
        await openQueue(t.w);
        const early = playerTitle(t) || '';
        await wait(10000); // the answer
        const late = playerTitle(t) || '';
        check('a slow look-up of a file, a file of the book shown, then the slow file again: book 2 not taken as playing meanwhile; book 1 once its answer comes, at its speed',
            !/The Final Empire/.test(early) && /Project Hail Mary/.test(late) && a.playbackRate === 1.5, { early, late, rate: a.playbackRate });
        t.w.close();
    }

    // ================================================================ Wave 3: the player's and the pages' known bugs
    // Requests whose address matches re go through answer(go), go sending them on.
    const intercept = (t, re, answer) => {
        const ajax = t.w.ApiClient.ajax;
        t.w.ApiClient.ajax = req => (re.test(req.url) ? answer(() => ajax(req)) : ajax(req));
    };
    // The same for what is read, by its path; gives what ends it.
    const interceptGet = (t, re, answer) => {
        const getJSON = t.w.ApiClient.getJSON;
        t.w.ApiClient.getJSON = url => (re.test(new URL(url).pathname) ? answer(() => getJSON(url)) : getJSON(url));
        return () => { t.w.ApiClient.getJSON = getJSON; };
    };
    const sleepLabelOf = t => (t.doc.querySelector('.abp-player .abp-sleep-label') || {}).textContent || '';
    const slowly = go => wait(1500).then(go);
    const toastsOf = t => (t.doc.querySelector('.abp-toasts') || {}).textContent || '';

    // ---------------- "Mark listened up to here" on the book playing here moves the player there, whose place Jellyfin
    // reports every 10 s, paused or not (dogear-mark-listened-playing-undone): the place posted was undone by the next
    // report, and the ticks never moved
    for (const paused of [false, true]) {
        const t = await setup('#/home');
        const a = await addAudio(t.w, A1, 2 * 60, { paused });
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-mark="1"]').click(); // chapter 2, from chapter 1
        await wait(500);
        const how = paused ? 'paused' : 'playing', marks = doneMarks(t.doc.querySelectorAll('.abp-player [data-chapter]'));
        check(`listened up to here, the book ${how}: the player goes to the next chapter's start and stays ${how}`,
            Math.round(a.currentTime) === 20 * 60 && a.paused === paused, { at: a.currentTime, paused: a.paused });
        const told = posted(t.calls, 'Audiobooks/Books/book1/Position').map(c => c.body.BookPositionTicks / TICKS).join();
        check('...the chapters up to there are ticked, it says so, and the server is told (it takes back a Mark played by mistake)', marks === 'xx-'
            && /Listened up to Chapter 2/.test(toastsOf(t)) && told === '1200', { marks, told, toasts: toastsOf(t) });
        t.w.close();
    }
    {
        // From the book's own page, in a book of several files: the next file, from its start.
        const t = await setup('#/home');
        await addAudio(t.w, B1, 60);
        await wait(1300);
        t.doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        t.doc.querySelector('.abp-browser [data-book="book2"] .cardText-first').click();
        await wait(300);
        const plays = posted(t.calls, 'Audiobooks/Books/book2/Play').length;
        t.doc.querySelector('.abp-book [data-mark="1"]').click(); // Part 2
        await wait(800);
        const sent = posted(t.calls, 'Audiobooks/Books/book2/Play').slice(plays);
        check('listened up to here on the playing book\'s page, into another file: the book starts there', sent.length === 1
            && +sent[0].query.bookPositionTicks === 10 * MIN, sent);
        t.w.close();
    }
    for (const paused of [false, true]) {
        // Up to the book's end (its credits skipped): finished by hand, and it stops; the listener asked for no next book.
        const t = await credBook(60);
        if (paused) {
            t.pm.pause();
            await wait(300);
        }
        await openQueue(t.w);
        const last = [...t.doc.querySelectorAll('.abp-player [data-mark]')].slice(-2)[0]; // the one before the credits
        last.click();
        await wait(1500);
        const f = posted(t.calls, 'Audiobooks/Books/book5/Finished');
        check(`listened up to the last chapter's end, the book ${paused ? 'paused' : 'playing'}: finished and stopped, no next book`, f.length === 1 && !f[0].query.played
            && !t.hub.item() && !nextStarted(t.calls), { f: f.map(c => c.query), item: playingItem(t), next: nextStarted(t.calls), chapter: last.getAttribute('data-mark') });
        t.w.close();
    }
    {
        // A file before the last chapter with no length yet doesn't matter to where the book ends.
        const t = await setup('#/home', { 'Audiobooks/Books/book2': unmeasured() });
        await addAudio(t.w, B1, 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-mark="2"]').click(); // Part 3
        await wait(1000);
        check('listened up to the last chapter, an earlier file with no length yet: the whole book, stopped', posted(t.calls, 'Audiobooks/Books/book2/Finished').length === 1
            && !t.hub.item(), { item: playingItem(t) });
        t.w.close();
    }
    {
        const t = await setup('#/home');
        await addAudio(t.w, A1, 2 * 60);
        await wait(1300);
        await openQueue(t.w);
        intercept(t, /\/Position/, REFUSED);
        t.doc.querySelector('.abp-player [data-mark="1"]').click();
        await wait(500);
        check('listened up to here refused by the server: it says so', /Could not update progress/.test(toastsOf(t)) && !/Listened up to/.test(toastsOf(t)), toastsOf(t));
        t.w.close();
    }
    {
        // Not while another book's start is on its way (it would be dropped, or replace it), nor for a book that doesn't
        // play here: the place is posted, as ever.
        const t = await setup('#/home', { __play: plan => wait(600).then(() => plan) });
        await addAudio(t.w, A1, 2 * 60);
        await wait(1300);
        await openQueue(t.w);
        const mark = t.doc.querySelector('.abp-player [data-mark="1"]');
        t.doc.querySelector('.abp-shelf [data-book="book2"] [data-card-act="play"]').click();
        await wait(100);
        mark.click();
        await wait(1500);
        check('listened up to here while another book\'s start is on its way: posted, and that book plays', posted(t.calls, 'Audiobooks/Books/book1/Position').length === 1
            && playingItem(t) === B1, playingItem(t));
        t.w.close();
    }

    {
        // ... another book started while the server marks this one finished plays
        const t = await credBook(60);
        intercept(t, /book5\/Finished/, slowly);
        intercept(t, /book2\/Play/, go => slowly(() => slowly(go)));
        await openQueue(t.w);
        const card = t.doc.querySelector('.abp-shelf [data-book="book2"] [data-card-act="play"]');
        [...t.doc.querySelectorAll('.abp-player [data-mark]')].slice(-2)[0].click();
        await wait(100);
        card.click();
        await wait(5000);
        const el = t.hub.element();
        check('...another book started right after that: it plays', playingItem(t) === B1 && !!el && !el.paused, { item: playingItem(t), paused: el && el.paused });
        t.w.close();
    }
    {
        // A file Jellyfin hasn't measured counts for nothing in the book's length: the chapter before it isn't the book's end.
        const t = await setup('#/home', { 'Audiobooks/Books/book2': Object.assign({}, multi, { Book: Object.assign({}, multi.Book, { DurationTicks: 10 * MIN }),
            Files: multi.Files.map((f, i) => (i === 2 ? Object.assign({}, f, { RuntimeTicks: 0 }) : f)),
            Chapters: multi.Chapters.map((c, i) => (i === 2 ? Object.assign({}, c, { DurationTicks: 0 }) : c)) }) });
        await addAudio(t.w, B1, 60);
        await wait(1300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-mark="1"]').click(); // Part 2
        await wait(1000);
        check('listened up to the chapter before a file with no length yet: not the whole book', !posted(t.calls, 'Audiobooks/Books/book2/Finished').length
            && posted(t.calls, 'Audiobooks/Books/book2/Position').length === 1 && !!t.hub.item(), { item: playingItem(t) });
        t.w.close();
    }

    // ---------------- Next in a file's last second, in a book with chapters inside several files
    // (dogear-next-at-file-end-skips-chapter): the file ends while the start is on its way, and jellyfin-web's own
    // nextTrack, going on through its queue, was taken as a second Next
    const twoFiles = Object.assign({}, multi, { HasEmbeddedChapters: true, Chapters: [0, 1, 2].flatMap(f => [0, 1].map(c => ({ Index: f * 2 + c, Title: `Chapter ${f * 2 + c + 1}`,
        FileIndex: f, ItemId: MULTI_IDS[f], StartTicks: c * 2 * MIN, BookStartTicks: f * 5 * MIN + c * 2 * MIN, DurationTicks: c ? 3 * MIN : 2 * MIN }))) });
    const nextAtEnd = async delay => {
        const t = await setup('#/home', { 'Audiobooks/Books/book2': twoFiles, __play: (plan, q) => wait(delay).then(() => atChapter(twoFiles)(plan, q)) });
        t.a = await addAudio(t.w, B1, 5 * 60 - 1);
        await wait(1300);
        t.pm.nextTrack();
        await wait(100);
        return t;
    };
    const askedFor = t => posted(t.calls, 'Audiobooks/Books/book2/Play').map(c => c.query.chapterIndex).join();
    {
        const t = await nextAtEnd(1500);
        await playToEnd(t.w, t.a, 5 * 60);
        await wait(2500);
        check('Next in a file\'s last second, the file ending before the server answers: the chapter asked for plays, none skipped',
            askedFor(t) === '2' && playingItem(t) === B2 && t.hub.position() < 30 * TICKS, { asked: askedFor(t), item: playingItem(t), at: t.hub.position() / TICKS });
        t.w.close();
    }
    {
        // The listener's own second Next, after the file's end, still moves on.
        const t = await nextAtEnd(1500);
        await playToEnd(t.w, t.a, 5 * 60);
        t.pm.nextTrack();
        await wait(2500);
        check('...a second Next by the listener after that end still goes on a chapter', askedFor(t) === '2,3', askedFor(t));
        t.w.close();
    }

    for (const [embedded, ms] of [[true, 100], [true, 400], [false, 400]]) {
        // A start elsewhere in the book (a bookmark, in part 3) whose play is on its way as the file ends: it plays there
        // (jellyfin-web's next file, asked after it, replaced it).
        const book = embedded ? twoFiles : multi;
        const t = await setup('#/home', { 'Audiobooks/Books/book2': Object.assign({}, book, { Bookmarks: [{ Id: 'b1', FileIndex: 2, PositionTicks: MIN, BookPositionTicks: 11 * MIN, Note: 'here' }] }),
            __pm: { delay: 300 }, __play: byPlace(book) });
        const a = await addAudio(t.w, B1, 5 * 60 - 1);
        await wait(3000);
        t.doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(150);
        t.doc.querySelector('.abp-browser [data-book="book2"] .cardText-first').click();
        await wait(300);
        t.doc.querySelector('.abp-book [data-bm]').click();
        await wait(ms);
        await playToEnd(t.w, a, 5 * 60);
        await wait(5000);
        check(`a bookmark in part 3 picked ${ms} ms before part 1 ends (${embedded ? 'chapters inside the files' : 'a chapter a file'}): it plays from there`,
            playingItem(t) === B3 && Math.round(t.hub.position() / TICKS) === 60, { item: playingItem(t), at: t.hub.position() / TICKS, plays: posted(t.calls, 'Audiobooks/Books/book2/Play').length });
        t.w.close();
    }

    // ---------------- the book's end (dogear-book-end-after-stop)
    {
        // 1. a Stop in the last 3 s: finished (nothing left to hear), but the listener stopped: no next book
        const t = await credBook(30 * 60 - 2, { SkipCredits: false });
        t.pm.stop();
        await wait(1000);
        check('a Stop in the book\'s last seconds: finished, and the next book doesn\'t start', finished(t.calls) === 1 && !nextStarted(t.calls), atEnd(t));
        t.w.close();
    }
    {
        // 2. a song picked in Jellyfin while the server marks the book finished: not replaced by the next book
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, { __own: true, __cfg: Object.assign({}, CFG16, { SkipCredits: false }) }));
        const a = await addAudio(t.w, CRED, 30 * 60 - 5);
        await wait(300);
        intercept(t, /\/Finished/, slowly);
        await playToEnd(t.w, a, 30 * 60);
        t.pm.play({ items: [t.itemFor(SONG)] });
        await wait(3000);
        check('a song picked while the book is being marked finished: the song plays on, no next book', songPlays(t) && !nextStarted(t.calls), atEnd(t));
        t.w.close();
    }
    {
        // ... nor one picked while the book's end at its credits waits for a start's answer (Next, during a chapter's start)
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, SPLIT_ROUTES, { __own: true,
            __play: (plan, q) => wait(3000).then(() => atChapter(SPLIT)(plan, q)) }));
        await addAudio(t.w, SPLIT_IDS[0], 60);
        await wait(300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-act="next"]').click(); // Part 2
        await wait(200);
        t.doc.querySelector('.abp-player [data-act="next"]').click(); // the end credits, skipped
        await wait(200);
        t.pm.play({ items: [t.itemFor(SONG)] });
        await wait(8000);
        check('a song picked while the book\'s end waits for a start\'s answer: the song plays on, no next book',
            songPlays(t) && finished(t.calls) === 1 && !nextStarted(t.calls), atEnd(t));
        t.w.close();
    }
    {
        // 3. at skipped end credits nothing of them is heard while the server is asked (Finished, then Play); the next
        // book then plays
        const t = await credBook(28 * 60 - 5);
        intercept(t, /\/(Finished|Play)\b/, slowly);
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        const quiet = t.a.volume === 0 && !t.a.paused;
        await wait(5000);
        const el = t.hub.element();
        check('skipped end credits with a next book: they play unheard while the server is asked', quiet, { volume: t.a.volume, paused: t.a.paused });
        check('...and the next book then plays, heard', playingItem(t) === A1 && !!el && !el.paused && el.volume === 1, Object.assign({ paused: el && el.paused }, atEnd(t)));
        t.w.close();
    }
    {
        // ... and when the server's answer comes at once
        const t = await credBook(28 * 60 - 5);
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        await wait(1500);
        const el = t.hub.element();
        check('...the next book also plays when the server answers at once', playingItem(t) === A1 && !!el && !el.paused && el.volume === 1, Object.assign({ paused: el && el.paused, volume: el && el.volume }, atEnd(t)));
        t.w.close();
    }
    {
        // 4. "End of chapter" on the last chapter before skipped end credits: the timer pauses the book there
        const t = await credBook(28 * 60 - 20);
        await openQueue(t.w);
        await setSleep(t.doc, 'chapter');
        playTo(t.w, t.a, 28 * 60 - 0.4); // by listening
        await wait(1500);
        check('"End of chapter" at skipped end credits: paused there, not finished, no next book', t.a.paused && !finished(t.calls) && !nextStarted(t.calls), atEnd(t));
        t.pm.unpause();
        await wait(1500);
        check('...and Play ends the book there, the next one starting', finished(t.calls) === 1 && nextStarted(t.calls) === 1, atEnd(t));
        t.w.close();
    }
    {
        // ... and at the end of a last file shorter than Jellyfin measured, which the chapter's end is past
        const t = await credBook(28 * 60, { SkipCredits: false }, 29 * 60);
        await openQueue(t.w);
        await setSleep(t.doc, 'chapter');
        await playToEnd(t.w, t.a, 29 * 60);
        await wait(1000);
        check('"End of chapter" and a last file shorter than measured: finished at its end, no next book', finished(t.calls) === 1 && !nextStarted(t.calls), atEnd(t));
        t.w.close();
    }
    for (const refused of [null, /book6\/Play/, /book6\/Play|\/Finished/]) {
        // 5. an N-minutes timer goes on into the next book started by itself, as it does from skipped end credits; it goes
        // when that book doesn't start
        const t = await credBook(30 * 60 - 20, { SkipCredits: false });
        await openQueue(t.w);
        await setSleep(t.doc, '30');
        if (refused) {
            intercept(t, refused, REFUSED);
        }
        await playToEnd(t.w, t.a, 30 * 60);
        await wait(1500);
        await openQueue(t.w);
        const label = sleepLabelOf(t);
        check(refused ? `...it goes when the next book doesn't start (refused: ${refused.source})` : 'a 30-minute timer goes on into the next book', refused ? label === ''
            : playingItem(t) === A1 && /^29:/.test(label), { label, item: playingItem(t) });
        t.w.close();
    }
    {
        // 6. a timer ending just after Next, in a book whose chapters are its files (jellyfin-web's own move): the file
        // that comes stays paused too
        const t = await setup('#/home');
        const a = await addAudio(t.w, B1, 60);
        await wait(1300);
        await openQueue(t.w);
        await setSleep(t.doc, '5');
        await wait(5 * 60000 - 1000);
        playTo(t.w, a, 100);
        t.pm.hold('precheck');
        t.pm.nextTrack();
        await wait(2500); // the timer ends, the old file still playing
        t.pm.unhold('precheck');
        t.pm.release('precheck');
        await wait(1500);
        const el = t.hub.element();
        check('a sleep timer ending just after Next: the next file stays paused', !!el && el.paused, { item: playingItem(t), paused: el && el.paused });
        t.w.close();
    }
    {
        // ... a chapter picked while the server is asked for the next book plays, heard, and keeps the sleep timer
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, SPLIT_ROUTES, { __play: atChapter(SPLIT) }));
        const a = await addAudio(t.w, SPLIT_IDS[1], 5 * 60 - 5);
        await wait(300);
        await openQueue(t.w);
        await setSleep(t.doc, '30');
        intercept(t, /\/Finished/, go => wait(3000).then(go));
        await seekTo(t.w, a, 5 * 60 - 0.4);
        t.doc.querySelector('.abp-player [data-chapter="0"]').click();
        await wait(5000);
        const el = t.hub.element();
        check('a chapter picked while the server is asked for the next book: it plays, heard, its sleep timer kept, and no next book', playingItem(t) === SPLIT_IDS[0]
            && !!el && !el.paused && el.volume === 1 && !nextStarted(t.calls) && /^29:/.test(sleepLabelOf(t)), Object.assign({ label: sleepLabelOf(t), volume: el && el.volume, paused: el && el.paused }, atEnd(t)));
        t.w.close();
    }
    for (const asked of ['Finished', 'Play']) {
        // ... a chapter in the same file: heard, and not replaced by the next book, before the server answers or after
        const t = await credBook(28 * 60 - 5);
        await openQueue(t.w);
        intercept(t, asked === 'Play' ? /book6\/Play/ : /\/Finished/, go => wait(3000).then(go));
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        await wait(300);
        t.doc.querySelector('.abp-player [data-chapter="0"]').click();
        await wait(500);
        const heard = t.a.volume;
        await wait(5000);
        check(`a chapter in the same file picked while the server is asked for the next book (${asked}): it plays, heard, and no next book`,
            heard === 1 && playingItem(t) === CRED && !t.a.paused, Object.assign({ heard }, atEnd(t)));
        t.w.close();
    }
    {
        // ... a skip back of a few seconds too
        const t = await credBook(28 * 60 - 5);
        intercept(t, /\/Finished/, go => wait(3000).then(go));
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        await seekTo(t.w, t.a, 28 * 60 - 10);
        const heard = t.a.volume;
        await wait(5000);
        check('a skip back of 10 s then: heard, and no next book over it', heard === 1 && playingItem(t) === CRED && !nextStarted(t.calls), Object.assign({ heard }, atEnd(t)));
        t.w.close();
    }
    {
        // ... or once the next book's play is on its way in Jellyfin: the book plays on from there
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, { __play: (plan, q) => (q.bookPositionTicks != null ? byPlace(credits)(Object.assign(plan, { ItemIds: [CRED] }), q) : plan) }));
        t.a = await addAudio(t.w, CRED, 28 * 60 - 5);
        await wait(300);
        interceptGet(t, /\/book6$/, go => wait(6000).then(go));
        await openQueue(t.w);
        t.pm.hold('precheck');
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        await wait(700);
        const asked = nextStarted(t.calls);
        t.doc.querySelector('.abp-player [data-chapter="0"]').click();
        await wait(500);
        t.pm.unhold('precheck');
        while (t.pm.held('precheck')) {
            t.pm.release('precheck'); // the next book's play, then the chapter's
        }
        await wait(6000);
        const el = t.hub.element();
        check('a chapter picked once the next book\'s play is sent: it plays, and stays', asked === 1 && playingItem(t) === CRED && !!el && !el.paused, Object.assign({ asked }, atEnd(t)));
        t.w.close();
    }
    {
        // ... not a seek asked before the Next that ended the book, landing after it
        const t = await credBook(20 * 60);
        await openQueue(t.w);
        intercept(t, /\/Finished/, slowly);
        t.pm.seek(21 * 60 * TICKS);
        t.doc.querySelector('.abp-player [data-act="next"]').click();
        await wait(4000);
        check('a seek, then Next into the skipped end credits before it lands: the next book plays', playingItem(t) === A1, atEnd(t));
        t.w.close();
    }
    for (const how of ['Pause', 'sleep timer']) {
        // ... a Pause holds for the next book: it waits, paused
        const t = await credBook(28 * 60 - 5);
        await openQueue(t.w);
        intercept(t, /\/Finished/, go => wait(3000).then(go));
        if (how !== 'Pause') {
            await setSleep(t.doc, '5');
            await wait(5 * 60000 - 1500);
        }
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        await wait(how === 'Pause' ? 200 : 1500);
        if (how === 'Pause') {
            t.pm.pause();
        }
        await wait(5000);
        const el = t.hub.element();
        check(`a ${how} while the server is asked for the next book: that book waits, paused`, playingItem(t) === A1 && !!el && el.paused, Object.assign({ paused: el && el.paused }, atEnd(t)));
        t.w.close();
    }
    {
        // ... not one made before the book ended (found: Start now, in Up next, loaded the next book paused)
        const t = await credBook(28 * 60 - 6);
        await openQueue(t.w);
        await wait(500);
        t.pm.pause();
        await wait(500);
        t.doc.querySelector('.abp-upnext [data-act="now"]').click();
        await wait(3000);
        const el = t.hub.element();
        check('paused during Up next, then Start now: the next book plays', playingItem(t) === A1 && !!el && !el.paused, Object.assign({ paused: el && el.paused }, atEnd(t)));
        t.w.close();
    }
    for (const asked of [false, true]) {
        // ... a Pause then, and a Play after it, the lock screen's or a headset's: the next book plays (found, once its
        // start was asked for: the Pause was made again)
        const t = await credBook(28 * 60 - 5);
        await openQueue(t.w);
        intercept(t, /\/Finished/, slowly);
        intercept(t, /book6\/Play/, slowly);
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        t.pm.pause();
        await wait(asked ? 1800 : 500);
        t.pm.unpause();
        await wait(6000);
        const el = t.hub.element();
        check(`a Pause, then Play ${asked ? 'once' : 'before'} the next book's start is asked for: that book plays`, playingItem(t) === A1 && !!el && !el.paused, Object.assign({ paused: el && el.paused }, atEnd(t)));
        t.w.close();
    }
    {
        // The same for a chapter in another file, picked on a paused book
        const t = await setup('#/home', Object.assign({}, SPLIT_ROUTES, { __play: atChapter(SPLIT) }));
        await addAudio(t.w, SPLIT_IDS[0], 60);
        await wait(1300);
        await openQueue(t.w);
        t.pm.pause();
        await wait(500);
        intercept(t, /book5\/Play/, slowly);
        pickChapter(t, 1);
        await wait(300);
        t.pm.unpause();
        await wait(5000);
        const el = t.hub.element();
        check('a paused book, a chapter in another file picked, then Play before its start is answered: it plays', playingItem(t) === SPLIT_IDS[1] && !!el && !el.paused, { item: playingItem(t), paused: el && el.paused });
        t.w.close();
    }
    {
        // ... a longer Pause then: the player goes back a little on Play (smart rewind), which is no move back into the book
        const t = await credBook(28 * 60 - 5);
        await openQueue(t.w);
        intercept(t, /\/Finished/, go => wait(15000).then(go));
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        t.pm.pause();
        await wait(12000);
        t.pm.unpause();
        await wait(500);
        const heard = t.a.volume;
        await wait(5000);
        check('12 s of Pause then, and Play: the credits stay unheard, and the next book plays', heard === 0 && playingItem(t) === A1, Object.assign({ heard }, atEnd(t)));
        t.w.close();
    }
    {
        // ... nor is a skip forward after Start now, short of the book's end
        const t = await credBook(30 * 60 - 8, PLAY_CREDITS);
        await openQueue(t.w);
        await wait(500);
        intercept(t, /\/Finished/, slowly);
        t.doc.querySelector('.abp-upnext [data-act="now"]').click();
        await wait(200);
        t.doc.querySelector('.abp-player [data-act="fwd"]').click();
        await wait(400);
        const heard = t.a.volume;
        await wait(3000);
        check('Start now, then a skip forward: the book stays unheard, and the next book plays', heard === 0 && playingItem(t) === A1, Object.assign({ heard }, atEnd(t)));
        t.w.close();
    }
    {
        // ... the credits playing out meanwhile: the sleep timer goes on into the next book
        const t = await credBook(28 * 60 - 5);
        await openQueue(t.w);
        await setSleep(t.doc, '30');
        intercept(t, /\/Finished/, go => wait(3000).then(go));
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        await playToEnd(t.w, t.a, 30 * 60);
        await wait(5000);
        await openQueue(t.w);
        check('the credits end before the server has answered: the next book plays, with the sleep timer', playingItem(t) === A1 && /^29:/.test(sleepLabelOf(t)), { item: playingItem(t), label: sleepLabelOf(t) });
        t.w.close();
    }
    {
        // ... the next book refused once: asked for again at the end of the credits, the sleep timer kept
        const t = await credBook(28 * 60 - 5);
        let asks = 0;
        await openQueue(t.w);
        await setSleep(t.doc, '30');
        intercept(t, /book6\/Play/, go => (asks++ ? go() : REFUSED()));
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        await wait(3000);
        const once = asks;
        await playToEnd(t.w, t.a, 30 * 60);
        await wait(1500);
        await openQueue(t.w);
        check('the next book refused once: the credits play, and it is asked for again at their end', once === 1 && playingItem(t) === A1 && /^29:/.test(sleepLabelOf(t)), { once, asks, item: playingItem(t), label: sleepLabelOf(t) });
        t.w.close();
    }
    {
        // ... Previous then, in a book Jellyfin's own page started (a file a chapter): that file plays, heard
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, SPLIT_ROUTES, { 'Audiobooks/Books/book5': Object.assign({}, SPLIT, { HasEmbeddedChapters: false }) }));
        await t.pm.play({ items: SPLIT_IDS.map(t.itemFor), startIndex: 1, startPositionTicks: (5 * 60 - 5) * TICKS });
        await wait(300);
        intercept(t, /\/Finished/, slowly);
        await seekTo(t.w, t.hub.element(), 5 * 60 - 0.4);
        t.pm.previousTrack();
        await wait(3500);
        const el = t.hub.element();
        check('Previous while the server is asked for the next book: that file plays, heard, and no next book', playingItem(t) === SPLIT_IDS[0] && !!el && el.volume === 1, Object.assign({ volume: el && el.volume }, atEnd(t)));
        t.w.close();
    }
    {
        // ... Next then (the lock screen, a headset) does nothing: the credits' own file doesn't play, the next book does
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, SPLIT_ROUTES, { 'Audiobooks/Books/book5': Object.assign({}, SPLIT, { HasEmbeddedChapters: false }) }));
        await t.pm.play({ items: SPLIT_IDS.map(t.itemFor), startIndex: 1, startPositionTicks: (5 * 60 - 5) * TICKS });
        await wait(300);
        const a = t.hub.element();
        intercept(t, /\/Finished/, slowly);
        await seekTo(t.w, a, 5 * 60 - 0.4);
        t.pm.nextTrack();
        await wait(300);
        const during = playingItem(t);
        await wait(3500);
        check('Next while the server is asked for the next book: no credits, and the next book plays', during === SPLIT_IDS[1] && playingItem(t) === A1, Object.assign({ during }, atEnd(t)));
        t.w.close();
    }
    {
        // ... that file's own end meanwhile, in a book DogEar started: jellyfin-web goes on to the credits' file, unheard, and
        // the next book still comes
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, SPLIT_ROUTES, { 'Audiobooks/Books/book5': Object.assign({}, SPLIT, { HasEmbeddedChapters: false }), __play: atChapter(SPLIT) }));
        await addAudio(t.w, SPLIT_IDS[0], 60);
        await wait(300);
        await openQueue(t.w);
        t.doc.querySelector('.abp-player [data-chapter="1"]').click();
        await wait(1000);
        const a = t.hub.element();
        intercept(t, /\/Finished/, go => wait(3000).then(go));
        await seekTo(t.w, a, 5 * 60 - 0.4);
        const from = playingItem(t);
        await playToEnd(t.w, a, 5 * 60);
        const el = t.hub.element(), during = { item: playingItem(t), volume: el && el.volume };
        await wait(5000);
        check('the last file before the credits ends meanwhile: the credits\' file isn\'t heard, and the next book plays', from === SPLIT_IDS[1] && !during.volume
            && playingItem(t) === A1 && t.hub.element().volume === 1, Object.assign({ from, during }, atEnd(t)));
        t.w.close();
    }
    {
        // ... the next book's play failing once in Jellyfin: sent again (watchStart), the book that ended kept until then
        const t = await credBook(28 * 60 - 5), play = t.pm.play;
        let failed = 0;
        t.pm.play = function (o) {
            return o && o.ids && !failed++ ? Promise.reject(new Error('item lookup failed')) : play.apply(this, arguments);
        };
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        await wait(12000);
        check('the next book\'s play failing once: sent again, it plays', failed > 0 && playingItem(t) === A1, Object.assign({ failed }, atEnd(t)));
        t.w.close();
    }
    {
        // ... a book that ended before and is heard again: its timer goes on into the next book then too
        const t = await credBook(30 * 60 - 5, { SkipCredits: false });
        await playToEnd(t.w, t.a, 30 * 60);
        await wait(1500);
        const first = playingItem(t);
        const a = await addAudio(t.w, CRED, 30 * 60 - 20); // Jellyfin's own Play of it
        await wait(1300);
        await openQueue(t.w);
        await setSleep(t.doc, '30');
        intercept(t, /\/Finished/, slowly);
        await playToEnd(t.w, a, 30 * 60);
        await wait(300);
        t.w.Events.trigger(t.pm, 'playbackcancelled', []); // anything that brings a look
        await wait(3500);
        await openQueue(t.w);
        check('a timer set on a book heard again, whose next book had started before: it goes on into that one', first === A1 && playingItem(t) === A1 && /^29:/.test(sleepLabelOf(t)),
            { first, item: playingItem(t), label: sleepLabelOf(t) });
        t.w.close();
    }
    {
        // ... a Stop then, and another book started with a timer of its own before the server has answered: that timer stays
        const t = await credBook(28 * 60 - 5);
        intercept(t, /\/Finished/, go => wait(8000).then(go));
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        t.pm.stop();
        await wait(300);
        await addAudio(t.w, B1, 60);
        await wait(1300);
        await openQueue(t.w);
        await setSleep(t.doc, '30');
        await wait(8000);
        check('a Stop at the book\'s end, then another book with a timer: the server\'s late answer leaves the timer', playingItem(t) === B1 && /^29:/.test(sleepLabelOf(t)),
            { item: playingItem(t), label: sleepLabelOf(t) });
        t.w.close();
    }
    {
        // ... the listener's Pause while the next book's start is on its way holds for a chapter picked
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, SPLIT_ROUTES, { __play: atChapter(SPLIT) }));
        const a = await addAudio(t.w, SPLIT_IDS[1], 5 * 60 - 5);
        await wait(300);
        await openQueue(t.w);
        intercept(t, /book6\/Play/, slowly);
        await seekTo(t.w, a, 5 * 60 - 0.4);
        await wait(300);
        t.doc.querySelector('.abp-player [data-act="play"]').click();
        await wait(100);
        t.doc.querySelector('.abp-player [data-chapter="0"]').click();
        await wait(3000);
        const el = t.hub.element();
        check('a Pause while the next book starts, then a chapter picked: it stays paused', playingItem(t) === SPLIT_IDS[0] && !!el && el.paused, { item: playingItem(t), paused: el && el.paused });
        t.w.close();
    }
    for (const refused of [/book6\/Play/, /book6\/Play|\/Finished/]) {
        // the next book refused: the credits are heard, as if they weren't skipped, and the book ends with them
        const t = await credBook(28 * 60 - 5);
        intercept(t, refused, REFUSED);
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        await wait(2000);
        const on = playingItem(t) === CRED && !t.a.paused && t.a.volume === 1;
        await playToEnd(t.w, t.a, 30 * 60);
        await wait(1000);
        check(`the next book refused at skipped end credits (${refused.source}): they are heard, and the book stops at its end`, on && !t.hub.item(), Object.assign({ on }, atEnd(t)));
        t.w.close();
    }
    {
        // ... a Stop then, and the book played again: heard
        const t = await credBook(28 * 60 - 5);
        intercept(t, /\/Finished/, go => wait(8000).then(go));
        await seekTo(t.w, t.a, 28 * 60 - 0.3);
        t.pm.stop();
        await wait(300);
        const a = await addAudio(t.w, CRED, 60);
        await wait(500);
        check('a Stop while the credits play unheard, then the book again: heard', playingItem(t) === CRED && a.volume === 1, { item: playingItem(t), volume: a.volume });
        t.w.close();
    }
    {
        // ... a timer kept for the next book doesn't pass to another one started instead
        const t = await credBook(30 * 60 - 20, { SkipCredits: false });
        await openQueue(t.w);
        await setSleep(t.doc, '30');
        intercept(t, /\/Finished/, go => wait(5000).then(go));
        await playToEnd(t.w, t.a, 30 * 60);
        await addAudio(t.w, B1, 60);
        await wait(1300);
        await openQueue(t.w);
        check('a timer kept for the next book, and another book started instead: no timer', playingItem(t) === B1 && sleepLabelOf(t) === '', { item: playingItem(t), label: sleepLabelOf(t) });
        t.w.close();
    }
    {
        // ... a timer kept for the next book goes when a Stop comes before that book plays
        const t = await credBook(30 * 60 - 20, { SkipCredits: false });
        await openQueue(t.w);
        await setSleep(t.doc, '30');
        t.pm.hold('precheck');
        await playToEnd(t.w, t.a, 30 * 60);
        await wait(1000);
        const asked = nextStarted(t.calls);
        t.pm.stop();
        t.pm.unhold('precheck');
        t.pm.release('precheck');
        await wait(1500);
        await addAudio(t.w, A1, 60);
        await wait(1300);
        await openQueue(t.w);
        const label = sleepLabelOf(t);
        check('...and when a Stop comes before the next book plays: no timer in the book played after it', asked === 1 && label === '', { asked, label, item: playingItem(t) });
        t.w.close();
    }
    for (const mode of ['RepeatOne', 'RepeatAll']) {
        // 7. at the end of its last file jellyfin-web plays the book again (playqueuemanager.js 12.4 lines 236-270): no
        // countdown to a next book that doesn't come
        const t = await credBook(30 * 60 - 30, { SkipCredits: false });
        t.pm.setRepeatMode(mode);
        await seekTo(t.w, t.a, 30 * 60 - 5);
        await wait(500);
        const shown = !!upNextShown(t.doc);
        t.pm.setRepeatMode('RepeatNone');
        await waitFor(() => !!upNextShown(t.doc), 1000);
        check(`${mode}, the book's last seconds: no Up next; repeat off, it counts down`, !shown && !!upNextShown(t.doc), { shown, after: !!upNextShown(t.doc) });
        t.w.close();
    }

    // ---------------- a page already drawn stays when its refresh fails (dogear-page-wiped-on-refresh-failure)
    {
        const t = await setup('#/home');
        await wait(500);
        t.w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        const page = () => t.doc.querySelector('.abp-book').textContent;
        const restore = interceptGet(t, /\/Audiobooks\/Books\/book1$/, REFUSED);
        t.doc.querySelector('.abp-book [data-act="played"]').click();
        await wait(500);
        check('a book page\'s refresh failing: the page stays, and it says so', /Chapter 2/.test(page()) && /Could not refresh this book/.test(toastsOf(t)), { page: page().slice(0, 60), toasts: toastsOf(t) });
        restore();
        delete t.routes['Audiobooks/Books/book1']; // setup's 404, as Jellyfin answers
        t.doc.querySelector('.abp-book [data-act="played"]').click();
        await wait(500);
        check('...the book gone from the server: its page goes', /Could not load this book/.test(page()), page().slice(0, 60));
        t.w.close();
    }
    {
        // the page kept still lists the chapters from before a change: another edit from them would undo that change
        const t = await setup('#/home');
        await wait(500);
        t.w.location.hash = '#/details?id=fedc0000000000000000000000000001&serverId=srv1';
        await wait(800);
        const saved = () => posted(t.calls, 'Audiobooks/Books/book1/Chapters').length;
        const restore = interceptGet(t, /\/Audiobooks\/Books\/book1$/, REFUSED);
        const remove = async () => {
            t.doc.querySelector('.abp-book [data-chapter-menu="2"]').click();
            await wait(50);
            await pick(t.doc, 'delete');
            t.doc.querySelector('.abp-confirm [data-id="ok"]').click();
            await wait(500);
        };
        await remove();
        const first = saved();
        await remove();
        check('a chapter edit from a page whose refresh failed after the last one: not saved, and it says why', first === 1 && saved() === 1
            && /The chapters have changed/.test(toastsOf(t)), { first, saved: saved(), toasts: toastsOf(t) });
        restore();
        await remove();
        await wait(300);
        await remove();
        check('...loaded again, the next edit is saved', saved() === 2, saved());
        t.w.close();
    }
    for (const how of ['search', 'group']) {
        // the narrators asked for and refused: not the books without them as the answer
        const t = await setup('#/home');
        await wait(500);
        t.doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(300);
        const browser = t.doc.querySelector('.abp-browser');
        interceptGet(t, /^\/Audiobooks\/Books$/, REFUSED);
        if (how === 'search') {
            browser.querySelector('.abp-filter').value = 'some narrator';
            browser.querySelector('.abp-filter').dispatchEvent(new t.w.Event('input'));
        } else {
            browser.querySelector('[data-act="group"]').click();
            await wait(50);
            await pick(t.doc, 'narrator');
        }
        await wait(500);
        const shown = browser.querySelector('.abp-groups').textContent;
        check(`the narrators not loading (${how}): it says so, no wrong answer`, /Could not load the narrators/.test(shown), shown.slice(0, 80));
        t.w.close();
    }
    {
        // ... also when the page's first books, without them, come after they were asked for
        const t = await setup('#/home');
        await wait(500);
        const getJSON = t.w.ApiClient.getJSON;
        t.w.ApiClient.getJSON = url => (new URL(url).pathname !== '/Audiobooks/Books' ? getJSON(url)
            : /people=true/.test(url) ? wait(1500).then(REFUSED) : wait(800).then(() => getJSON(url)));
        t.doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(300);
        const browser = t.doc.querySelector('.abp-browser');
        browser.querySelector('.abp-filter').value = 'some narrator';
        browser.querySelector('.abp-filter').dispatchEvent(new t.w.Event('input'));
        await wait(2500);
        const shown = browser.querySelector('.abp-groups').textContent;
        check('the narrators asked for before the first books came, then refused: it says so', /Could not load the narrators/.test(shown), shown.slice(0, 80));
        t.w.close();
    }
    {
        // ... a refresh of a page that has them keeps it
        const t = await setup('#/home');
        await wait(500);
        t.doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(300);
        const browser = t.doc.querySelector('.abp-browser'), shown = () => browser.querySelector('.abp-groups').textContent;
        browser.querySelector('[data-act="group"]').click();
        await wait(50);
        await pick(t.doc, 'narrator');
        await wait(500);
        const before = shown();
        interceptGet(t, /^\/Audiobooks\/Books$/, REFUSED);
        browser.querySelector('.abp-card[data-book="book1"] [data-card-act="favorite"]').click();
        await waitFor(() => /Could not refresh/.test(toastsOf(t)), 8000);
        check('grouped by narrator, a refresh failing: the page stays', /Could not refresh/.test(toastsOf(t)) && !!before && shown() === before, { toasts: toastsOf(t), shown: shown().slice(0, 80) });
        t.w.close();
    }
    {
        const t = await setup('#/home');
        await wait(500);
        t.doc.querySelector('.abp-shelf-ra [data-act="browse"]').click();
        await wait(300);
        const browser = t.doc.querySelector('.abp-browser'), cards = () => browser.querySelectorAll('.abp-card').length;
        const before = cards();
        interceptGet(t, /^\/Audiobooks\/Books$/, REFUSED);
        browser.querySelector('.abp-filter').value = 'mistborn'; // a search asks for the narrators
        browser.querySelector('.abp-filter').dispatchEvent(new t.w.Event('input'));
        await wait(500);
        check('the library page\'s refresh failing: the match shows among its books, with the count, and it says so', before === 2 && cards() === 1
            && !browser.querySelector('.abp-count').classList.contains('hide') && /Could not refresh audiobooks/.test(toastsOf(t)), { before, after: cards(), toasts: toastsOf(t) });
        t.w.close();
    }

    // ================================================================ the review before 0.10.1.0
    for (const [act, name] of [['stop', 'Stop'], ['back', 'a skip back']]) {
        // The book has played to its end and stopped, the Finished request on its way: DogEar's own controls still count.
        const t = await credBook(30 * 60 - 5, { SkipCredits: false });
        await openQueue(t.w);
        intercept(t, /\/Finished/, go => wait(3000).then(go));
        await playToEnd(t.w, t.a, 30 * 60);
        t.doc.querySelector('.abp-player [data-act="' + act + '"]').click();
        await wait(6000);
        check(`${name} in DogEar's player while the book is being marked finished: no next book`, finished(t.calls) === 1 && !nextStarted(t.calls), atEnd(t));
        t.w.close();
    }
    for (const rewinds of [false, true]) {
        // Bedtime with "End of chapter" as the last timer: Play, once it has paused the book, plays on to the next
        // chapter's end, also when smart rewind steps back into the chapter that ended.
        const t = await setup('#/home', Object.assign(withSettings({ SleepTimer: 'chapter', BedtimeHour: new Date().getHours() }),
            { __cfg: Object.assign({}, CFG16, { SmartRewindSteps: [[5, 10]] }) }));
        const a = await addAudio(t.w, A1, 12 * 60);
        await wait(1300);
        await openQueue(t.w);
        playTo(t.w, a, 20 * 60 - 0.4);
        await wait(1300);
        const slept = a.paused;
        await wait(rewinds ? 8000 : 1500);
        t.doc.querySelector('.abp-player .btnPlayPause').click();
        await wait(1300);
        const back = a.currentTime < 20 * 60 - 5;
        playTo(t.w, a, 20 * 60 + 5);
        await wait(1300);
        check(`bedtime, "End of chapter" paused the book: Play plays on${rewinds ? ', stepped back a little' : ''}`, slept && back === rewinds && !a.paused && sleepLabelOf(t) === 'End of ch.',
            { slept, back, paused: a.paused, at: a.currentTime, label: sleepLabelOf(t) });
        playTo(t.w, a, 30 * 60 - 0.4);
        await wait(1300);
        check('...and pauses at the end of the next chapter', a.paused, a.currentTime);
        t.w.close();
    }
    for (const [how, end] of [['the chapter before removed', 20 * MIN], ['the next one moved half a second later', 20 * MIN + TICKS / 2]]) {
        // ... also with its chapters edited while the book is paused there
        const routes = Object.assign(withSettings({ SleepTimer: 'chapter', BedtimeHour: new Date().getHours() }), { __cfg: Object.assign({}, CFG16, { SmartRewindSteps: [[5, 10]] }) });
        const edited = routes['Audiobooks/Books/book1'];
        const t = await setup('#/home', routes);
        const a = await addAudio(t.w, A1, 12 * 60);
        await wait(1300);
        await openQueue(t.w);
        playTo(t.w, a, 20 * 60 - 0.4);
        await wait(1300);
        const slept = a.paused;
        edited.Chapters = [0].concat(end === 20 * MIN ? [] : [10 * MIN], [end]).map((s, i, at) => Object.assign({}, single.Chapters[0],
            { Index: i, Title: 'C' + i, StartTicks: s, BookStartTicks: s, DurationTicks: (at[i + 1] || 30 * MIN) - s }));
        t.doc.querySelector('.abp-player [data-act="bookmark"]').click(); // its details are loaded again
        await wait(50);
        await submitPrompt(t.doc, 'note', 300);
        await wait(8000);
        const shown = t.doc.querySelectorAll('.abp-player .abp-chapter-list [data-chapter-menu]').length;
        t.doc.querySelector('.abp-player .btnPlayPause').click();
        await wait(1300);
        const back = a.currentTime < 20 * 60 - 5;
        playTo(t.w, a, 20 * 60 + 5);
        await wait(1300);
        check('bedtime, "End of chapter" paused the book, ' + how + ' meanwhile: Play plays on', slept && shown === edited.Chapters.length && back && !a.paused,
            { slept, shown, back, paused: a.paused, at: a.currentTime });
        t.w.close();
    }
    {
        // ... but gone back to the start of that chapter first (asleep before its end), it pauses at its end again
        const t = await setup('#/home', withSettings({ SleepTimer: 'chapter', BedtimeHour: new Date().getHours() }));
        const a = await addAudio(t.w, A1, 12 * 60);
        await wait(1300);
        await openQueue(t.w);
        playTo(t.w, a, 20 * 60 - 0.4);
        await wait(1300);
        const slept = a.paused;
        t.pm.seek(10.5 * MIN);
        await wait(1300);
        t.doc.querySelector('.abp-player .btnPlayPause').click();
        await wait(1300);
        const plays = !a.paused && a.currentTime < 11 * 60;
        playTo(t.w, a, 20 * 60 - 0.4);
        await wait(1300);
        check('bedtime, "End of chapter" paused the book, gone back to the start of that chapter: it pauses at its end again', slept && plays && a.paused, { slept, plays, paused: a.paused, at: a.currentTime });
        t.w.close();
    }
    {
        // ... and in the book's last chapter, stepped back a little by smart rewind: Play plays the book to its end
        const t = await setup('#/home', Object.assign(withSettings({ SleepTimer: 'chapter', BedtimeHour: new Date().getHours() }),
            { __cfg: Object.assign({}, CFG16, { SmartRewindSteps: [[5, 10]] }) }));
        const a = await addAudio(t.w, A1, 25 * 60);
        await wait(1300);
        await openQueue(t.w);
        playTo(t.w, a, 30 * 60 - 0.4);
        await wait(700);
        const slept = a.paused;
        await wait(8000);
        t.doc.querySelector('.abp-player .btnPlayPause').click();
        await wait(1300);
        const back = a.currentTime < 30 * 60 - 5, plays = !a.paused;
        playTo(t.w, a, 30 * 60 - 0.4);
        await wait(300);
        check('bedtime, "End of chapter" paused the book at the end of its last chapter: Play plays it to its end', slept && back && plays && !a.paused,
            { slept, back, plays, paused: a.paused, at: a.currentTime });
        t.w.close();
    }
    for (const [how, at] of [['added where the book plays', [0, 10 * MIN, 11 * MIN, 12 * MIN, 20 * MIN]], ['removed before it', [0, 20 * MIN]],
        ['moved to start earlier after it', [0, 10 * MIN, 19 * MIN]]]) {
        // "End of chapter", then an admin's edit of the book's chapters: it still ends where it did
        const edited = JSON.parse(JSON.stringify(single));
        const t = await setup('#/home', { 'Audiobooks/Books/book1': edited });
        const a = await addAudio(t.w, A1, 12 * 60);
        await wait(1300);
        await openQueue(t.w);
        await setSleep(t.doc, 'chapter');
        await wait(300);
        edited.Chapters = at.map((s, i) => Object.assign({}, single.Chapters[0], { Index: i, Title: 'C' + i, StartTicks: s, BookStartTicks: s, DurationTicks: (at[i + 1] || 30 * MIN) - s }));
        t.doc.querySelector('.abp-player [data-act="more"]').click();
        await wait(50);
        await pick(t.doc, 'chapter');
        await submitPrompt(t.doc, 'New', 300);
        await wait(2500);
        const plays = !a.paused, shown = t.doc.querySelectorAll('.abp-player .abp-chapter-list [data-chapter-menu]').length;
        const end = at[at.length - 1] / MIN * 60; // where the last chapter starts
        playTo(t.w, a, end - 0.4);
        await wait(1300);
        check(`"End of chapter", then a chapter ${how}: the book pauses at its end`, plays && shown === at.length && a.paused && a.currentTime < end + 5, { plays, shown, paused: a.paused, at: a.currentTime });
        t.w.close();
    }
    {
        // "End of chapter" in a file Jellyfin hasn't measured, with chapters inside it: paused at its own chapter's end
        const part = unmeasured();
        part.Chapters[0].DurationTicks = 2 * MIN;
        part.Chapters.splice(1, 0, Object.assign({}, part.Chapters[0], { Title: 'Inside', StartTicks: 2 * MIN, BookStartTicks: 2 * MIN, DurationTicks: 0 }));
        part.Chapters.forEach((c, i) => { c.Index = i; });
        const t = await setup('#/home', { 'Audiobooks/Books/book2': part, __durations: () => 5 * 60 }); // as the browser reads it
        const a = await addAudio(t.w, B1, 60);
        await wait(1300);
        await openQueue(t.w);
        await setSleep(t.doc, 'chapter');
        await wait(1300);
        const plays = !a.paused;
        playTo(t.w, a, 2 * 60 - 0.4);
        await wait(1300);
        check('"End of chapter" in a file of no known length with chapters inside: paused at that chapter\'s end', plays && a.paused && playingItem(t) === B1, { plays, item: playingItem(t), paused: a.paused });
        t.w.close();
    }
    {
        // "End of chapter" in a file Jellyfin hasn't measured, a chapter of its own: paused as the next file starts
        const t = await setup('#/home', { 'Audiobooks/Books/book2': unmeasured() });
        const a = await addAudio(t.w, B1, 60);
        await wait(1300);
        await openQueue(t.w);
        await setSleep(t.doc, 'chapter');
        await wait(1300);
        const plays = !a.paused;
        await playToEnd(t.w, a, 5 * 60);
        await wait(2500);
        check('"End of chapter" in a file of no known length: paused as the next one starts', plays && t.hub.element().paused && playingItem(t) === B2, { plays, item: playingItem(t), paused: t.hub.element().paused });
        t.w.close();
    }
    {
        // ... and in the last chapter before skipped end credits, Play ends the book there, with no next book (a timer is set)
        const t = await setup('#/home', Object.assign({}, CRED_ROUTES, { 'Audiobooks/Books/book5': Object.assign({}, credits, { Settings: { SleepTimer: 'chapter', BedtimeHour: new Date().getHours() } }) }));
        const a = await addAudio(t.w, CRED, 20 * 60);
        await wait(1300);
        await openQueue(t.w);
        playTo(t.w, a, 28 * 60 - 0.4);
        await wait(1500);
        const slept = a.paused && !finished(t.calls);
        t.pm.unpause();
        await wait(1500);
        check('bedtime, "End of chapter" paused the book at its skipped end credits: Play ends it', slept && finished(t.calls) === 1, Object.assign({ slept }, atEnd(t)));
        t.w.close();
    }
    {
        // "End of chapter", then a file added to the book since plays, its look-up refused once: the book's details that
        // come after it have other chapters, and the book plays to the end of the one playing.
        const t = await setup('#/home', { 'Audiobooks/Books/book2': Object.assign({}, multi, { Files: [1, 2].map(i => Object.assign({}, multi.Files[i], { Index: i - 1, BookStartTicks: (i - 1) * 5 * MIN })),
            Chapters: [1, 2].map(i => Object.assign({}, multi.Chapters[i], { Index: i - 1, FileIndex: i - 1, BookStartTicks: (i - 1) * 5 * MIN })) }) });
        await addAudio(t.w, B2, 60);
        await wait(1300);
        await openQueue(t.w);
        await setSleep(t.doc, 'chapter');
        const part = (i, start, end) => Object.assign({}, multi.Chapters[0], { Index: i, StartTicks: start * MIN, BookStartTicks: start * MIN, DurationTicks: (end - start) * MIN });
        t.routes['Audiobooks/Books/book2'] = Object.assign({}, multi, { Chapters: [part(0, 0, 1), part(1, 1, 2), part(2, 2, 5), ...[1, 2].map(i => Object.assign({}, multi.Chapters[i], { Index: i + 2 }))] });
        let refused = 0;
        interceptGet(t, /\/Resolve/, go => (refused++ ? go() : REFUSED()));
        const a = await addAudio(t.w, B1, 3 * 60);
        await wait(8000);
        const plays = !a.paused && sleepLabelOf(t) === 'End of ch.';
        playTo(t.w, a, 5 * 60 - 0.4);
        await wait(1300);
        check('"End of chapter", a file added since played and looked up again: paused at the end of its chapter', refused > 1 && plays && a.paused && playingItem(t) === B1,
            { refused, plays, paused: a.paused, item: playingItem(t), label: sleepLabelOf(t) });
        t.w.close();
    }
    {
        // Jellyfin's queue goes on to another book, whose look-up is refused once: the sleep timer goes on with it.
        const t = await setup('#/home');
        const a = await addAudio(t.w, A1, 29 * 60);
        await wait(1300);
        await openQueue(t.w);
        await setSleep(t.doc, '30');
        let refused = 0;
        interceptGet(t, /\/Resolve/, go => (refused++ ? go() : REFUSED()));
        t.pm.queue({ items: [t.itemFor(B1)] });
        await turns();
        await playToEnd(t.w, a, 30 * 60);
        await wait(8000);
        check('another book from Jellyfin\'s queue, its look-up refused once: the sleep timer goes on', refused > 1 && playingItem(t) === B1 && /^29:/.test(sleepLabelOf(t)),
            { refused, item: playingItem(t), label: sleepLabelOf(t) });
        t.w.close();
    }
    for (const how of ['Next', 'a pick in the queue', 'Previous']) {
        // "End of chapter" in a book of a file a chapter, moved by Jellyfin's own controls (a headset, the lock screen).
        const t = await setup('#/home');
        const back = how === 'Previous';
        await addAudio(t.w, back ? B2 : B1, 60);
        await wait(1300);
        await openQueue(t.w);
        await setSleep(t.doc, 'chapter');
        if (how === 'Next') {
            t.pm.nextTrack();
        } else if (back) {
            t.pm.previousTrack();
        } else {
            await pickInQueue(t, 1);
        }
        await wait(2500);
        const a = t.hub.element(), there = playingItem(t) === (back ? B1 : B2), plays = !a.paused;
        playTo(t.w, a, 5 * 60 - 0.4);
        await wait(1300);
        check(`"End of chapter", then ${how}: the chapter gone to plays, and the book pauses at its end`, there && plays && a.paused && playingItem(t) === (back ? B1 : B2),
            { there, plays, paused: a.paused, item: playingItem(t) });
        t.w.close();
    }
    {
        // ... and a file shorter than measured, played to its end: the timer isn't moved on by the queue's next file
        const t = await setup('#/home', { __durations: (url, id) => (id === B1 ? 290 : undefined) });
        const a = await addAudio(t.w, B1, 60);
        await wait(1300);
        await openQueue(t.w);
        await setSleep(t.doc, 'chapter');
        await playToEnd(t.w, a, 290);
        await wait(2500);
        check('"End of chapter" and a file shorter than measured: paused as the next one starts', t.hub.element().paused && playingItem(t) === B2, { item: playingItem(t), paused: t.hub.element().paused });
        t.w.close();
    }
    for (const [how, steps, at, end] of [['the page loaded again since, stepped back by the server', [[5, 30]], 20 * 60 - 20, 30 * 60],
        ['a chapter shorter than the step back after it', [[5, 60]], 10 * 60 - 20, 20 * 60]]) {
        // Bedtime's "End of chapter" paused the book at a chapter's end, and Play is pressed: with only the place to go by
        const book = JSON.parse(JSON.stringify(single));
        if (end === 20 * 60) {
            book.Chapters.splice(1, 1, ...[[10 * MIN, MIN / 2], [10.5 * MIN, 9.5 * MIN]].map(([start, length]) => Object.assign({}, book.Chapters[1], { StartTicks: start, BookStartTicks: start, DurationTicks: length })));
            book.Chapters.forEach((c, i) => { c.Index = i; });
        }
        const t = await setup('#/home', { 'Audiobooks/Books/book1': Object.assign(book, { Settings: { SleepTimer: 'chapter', BedtimeHour: new Date().getHours() } }),
            __cfg: Object.assign({}, CFG16, { SmartRewindSteps: steps }) });
        const a = await addAudio(t.w, A1, at);
        await wait(1300);
        await openQueue(t.w);
        const stops = [];
        for (const to of [at + 20.5, at + 50.5, end - 0.4]) {
            playTo(t.w, a, to);
            await wait(1300);
            stops.push(a.paused);
        }
        check(`bedtime, "End of chapter", Play near the end of the last one heard (${how}): it plays on to the next one's end`, stops.join() === 'false,false,true', { stops, at: a.currentTime });
        t.w.close();
    }
    {
        // Bedtime with "End of chapter", and another book started as one plays: it gets its timer too
        const settings = { Settings: { SleepTimer: 'chapter', BedtimeHour: new Date().getHours() } };
        const t = await setup('#/home', { 'Audiobooks/Books/book1': Object.assign({}, single, settings), 'Audiobooks/Books/book2': Object.assign({}, multi, settings) });
        await addAudio(t.w, A1, 12 * 60);
        await wait(1300);
        await openQueue(t.w);
        const first = sleepLabelOf(t);
        const a = await addAudio(t.w, B1, 60);
        await wait(2500);
        const second = sleepLabelOf(t), plays = !a.paused;
        playTo(t.w, a, 5 * 60 - 0.4);
        await wait(1300);
        check('bedtime, "End of chapter": another book started as one plays pauses at its chapter\'s end too', first === 'End of ch.' && second === first && plays && a.paused && playingItem(t) === B1,
            { first, second, plays, paused: a.paused, item: playingItem(t) });
        t.w.close();
    }
    {
        // "End of chapter" set as the last chapter ends (there is none after it), and the book moved back
        const t = await setup('#/home');
        const a = await addAudio(t.w, A1, 30 * 60 - 0.6, { paused: true });
        await wait(1300);
        await openQueue(t.w);
        await setSleep(t.doc, 'chapter');
        await wait(300);
        t.pm.seek(12 * MIN);
        await wait(1300);
        t.pm.unpause();
        await wait(1300);
        const plays = !a.paused;
        playTo(t.w, a, 20 * 60 - 0.4);
        await wait(1300);
        check('"End of chapter" set as the last chapter ends, then the book moved back: it pauses at that chapter\'s end', plays && a.paused && a.currentTime < 20 * 60 + 5, { plays, paused: a.paused, at: a.currentTime });
        t.w.close();
    }
    {
        // "End of chapter", then a later file played from Jellyfin's own page of the book
        const t = await setup('#/home');
        await addAudio(t.w, B1, 60);
        await wait(1300);
        await openQueue(t.w);
        await setSleep(t.doc, 'chapter');
        const a = await addAudio(t.w, B3, 0);
        await wait(2500);
        const plays = !a.paused;
        playTo(t.w, a, 5 * 60 - 0.4);
        await wait(1300);
        check('"End of chapter", then a later file played from Jellyfin\'s own page: it plays, and pauses at its end', plays && a.paused && playingItem(t) === B3, { plays, paused: a.paused, item: playingItem(t) });
        t.w.close();
    }
    {
        // "End of chapter", then an earlier file of the book deleted: the chapter playing starts 5 minutes sooner in the book
        const halves = JSON.parse(JSON.stringify(multi));
        halves.Chapters = halves.Files.flatMap((f, i) => [0, 1].map(j => Object.assign({}, halves.Chapters[i], { Index: 2 * i + j, Title: `Part ${i + 1}, ${j + 1}`,
            StartTicks: j * 2.5 * MIN, BookStartTicks: (5 * i + 2.5 * j) * MIN, DurationTicks: 2.5 * MIN })));
        const t = await setup('#/home', { 'Audiobooks/Books/book2': halves });
        const a = await addAudio(t.w, B2, 60);
        await wait(1300);
        await openQueue(t.w);
        await setSleep(t.doc, 'chapter');
        await wait(300);
        t.routes['Audiobooks/Books/book2'] = Object.assign({}, halves, { Book: Object.assign({}, halves.Book, { DurationTicks: 10 * MIN, FileCount: 2 }),
            Files: halves.Files.slice(1).map((f, i) => Object.assign({}, f, { Index: i, BookStartTicks: i * 5 * MIN })),
            Chapters: halves.Chapters.slice(2).map((c, i) => Object.assign({}, c, { Index: i, FileIndex: c.FileIndex - 1, BookStartTicks: c.BookStartTicks - 5 * MIN })) });
        t.doc.querySelector('.abp-player [data-act="bookmark"]').click(); // its details are loaded again
        await wait(50);
        await submitPrompt(t.doc, 'note', 300);
        await wait(2500);
        const shown = t.doc.querySelectorAll('.abp-player .abp-chapter-list [data-chapter-menu]').length, plays = !a.paused;
        playTo(t.w, a, 2.5 * 60 - 0.4);
        await wait(1300);
        check('"End of chapter", then an earlier file of the book deleted: it pauses at the end of the same chapter', shown === 4 && plays && a.paused, { shown, plays, paused: a.paused, at: a.currentTime });
        t.w.close();
    }
    {
        // The network drops as the book plays, its retry still on its way: a chapter tapped in another file plays
        const t = await setup('#/home', { __play: atChapter(multi) });
        const a = await addAudio(t.w, B1, 60, { method: 'Transcode' });
        await wait(1300);
        await openQueue(t.w);
        const release = gateNext(t.deps, B1);
        t.media.finish(a, 90); // its stream ends 90 s in: the element says paused of itself
        await wait(2500);
        t.doc.querySelector('.abp-player .abp-chapter-list [data-chapter="2"]').click();
        await wait(2500);
        release();
        await wait(1300);
        check('a chapter in another file tapped as the stream has run out: it plays', playingItem(t) === B3 && !t.hub.element().paused, { item: playingItem(t), paused: t.hub.element().paused });
        t.w.close();
    }
    {
        // A one-file book Jellyfin hasn't measured: its length counts as none, but its places are places all the same
        const book = JSON.parse(JSON.stringify(single));
        book.Book.DurationTicks = book.Files[0].RuntimeTicks = 0;
        book.Chapters = [Object.assign({}, book.Chapters[0], { DurationTicks: 0 })];
        const t = await setup('#/home', { 'Audiobooks/Books/book1': book, __durations: () => 30 * 60 }); // as the browser reads it
        const a = await addAudio(t.w, A1, 12 * 60);
        await wait(1300);
        await openQueue(t.w);
        const plays = posted(t.calls, 'Audiobooks/Books/book1/Play').length;
        t.doc.querySelector('.abp-player [data-act="fwd"]').click();
        await wait(1300);
        const moved = a.currentTime;
        t.doc.querySelector('.abp-player [data-mark="0"]').click();
        await wait(1300);
        check('a book Jellyfin hasn\'t measured: a skip moves in it, not to its start', moved > 12 * 60 + 5 && moved < 13 * 60 + 5 && posted(t.calls, 'Audiobooks/Books/book1/Play').length === plays,
            { moved, plays: posted(t.calls, 'Audiobooks/Books/book1/Play').length - plays });
        check('...nor does a tick on its chapter, whose end isn\'t known', t.hub.element().currentTime >= moved, t.hub.element().currentTime);
        t.w.close();
    }
    for (const [where, id, item, to, starts] of [['in the same file, the only one', 'book1', A1, 20, ''], ['into the next file', 'book2', B1, 5, '5']]) {
        // Controlled from another device, a book playing a file Jellyfin hasn't measured
        const subs = [], book = JSON.parse(JSON.stringify(single));
        book.Book.DurationTicks = book.Files[0].RuntimeTicks = book.Chapters[0].DurationTicks = 0;
        const t = await setup('#/home', { 'Audiobooks/Books/book1': book, 'Audiobooks/Books/book2': unmeasured(), __durations: () => 30 * 60, __api: castApi(subs, 'devB', 'sessB') });
        const a = await addAudio(t.w, item, 2 * 60);
        await wait(1300);
        castSend(subs, 'sessA', 'sessB', 'seek', { book: id, n: to * MIN });
        await wait(1300);
        const sent = posted(t.calls, `Audiobooks/Books/${id}/Play`).map(c => c.query.bookPositionTicks / MIN);
        check(`a file of no known length, a remote's seek ${where}: it goes there`, sent.join() === starts && (!!starts || a.currentTime === to * 60), { at: a.currentTime, sent });
        t.w.close();
    }
    // A place picked on the stopped player: the server doesn't have it, so a chapter before it isn't listened to yet, and one
    // heard long before it still is.
    for (const [name, from, skips, saved] of [
        ['the tick of a chapter before a place only picked on the stopped player: listened up to there, saved', 5, 30, '10'],
        ['the tick of a chapter heard before, a place picked further on the stopped player: the place stays', 22, 1, '']
    ]) {
        const t = await setup('#/home');
        await addAudio(t.w, A1, from * 60);
        await wait(1300);
        await openQueue(t.w);
        t.pm.stop();
        await wait(1500);
        for (let i = 0; i < skips; i++) {
            t.doc.querySelector('.abp-player [data-act="fwd"]').click();
        }
        await wait(300);
        t.doc.querySelector('.abp-player [data-mark="0"]').click();
        await wait(500);
        const posts = posted(t.calls, 'Audiobooks/Books/book1/Position').map(c => c.body.BookPositionTicks / MIN);
        check(name, posts.join() === saved && /Already listened/.test(toastsOf(t)) === !saved, { posts, toasts: toastsOf(t) });
        t.w.close();
    }
    for (const how of ['a pick in the queue', 'the tick of a chapter in the next file']) {
        // A book playing a file Jellyfin hasn't measured, moved to a later file: not a place in the one playing
        const t = await setup('#/home', { 'Audiobooks/Books/book2': unmeasured() });
        const a = await addAudio(t.w, B1, 2 * 60);
        await wait(1300);
        await openQueue(t.w);
        t.pm.pause();
        await wait(1300);
        if (how === 'a pick in the queue') {
            await pickInQueue(t, 1);
        } else {
            t.doc.querySelector('.abp-player [data-mark="1"]').click(); // Part 2: up to Part 3's start
        }
        await wait(1300);
        const sent = posted(t.calls, 'Audiobooks/Books/book2/Play').map(c => c.query.bookPositionTicks / MIN);
        check(`a file of no known length, then ${how}: the book starts there`, sent.join() === (how === 'a pick in the queue' ? '0' : '5'), { sent, at: a.currentTime, item: playingItem(t) });
        t.w.close();
    }
    {
        // Edit metadata with names that hold a comma: each stays whole unless it is typed over
        const names = { Genres: ['Mystery, Thriller & Suspense', 'Crime'], Narrators: ['Sammy Davis, Jr.'] };
        const t = await setup('#/home', { 'Audiobooks/Books/book1/Edit': Object.assign({ ItemId: 'book1', Title: 'Project Hail Mary', FolderTitle: 'Project Hail Mary' }, names) });
        const sent = [];
        for (const typed of [null, 'Ray Porter; Julia Whelan']) {
            await wait(900);
            t.doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"] [data-card-act="menu"]').click();
            await wait(50);
            await pick(t.doc, 'edit');
            await wait(150);
            const form = t.doc.querySelector('.abp-edit.formDialog form');
            form.querySelector('[name="Title"]').value = 'Hail Mary';
            if (typed) {
                form.querySelector('[name="Narrators"]').value = typed;
            }
            form.dispatchEvent(new t.w.Event('submit', { cancelable: true }));
            await wait(900);
            sent.push(posted(t.calls, 'Audiobooks/Books/book1/Edit').pop().body);
        }
        check('edit: a genre\'s and a narrator\'s name with a comma are saved whole', sent[0].Genres.join('|') === names.Genres.join('|') && sent[0].Narrators.join('|') === 'Sammy Davis, Jr.', sent[0]);
        check('...and narrators typed are split', sent[1].Narrators.join('|') === 'Ray Porter|Julia Whelan' && sent[1].Genres.length === 2, sent[1]);
        t.w.close();
    }
    {
        // A chapter picked while the server can't read the book's chapters
        const t = await setup('#/home', { __play: (plan, q) => (q.chapterIndex ? Object.assign(plan, { ItemIds: [], Error: 'chapters-unread' }) : plan) });
        await wait(900);
        t.doc.querySelector('.abp-shelf .abp-card .cardText-first').click();
        await wait(150);
        t.doc.querySelector('.abp-book [data-chapter="2"]').click();
        await wait(300);
        check('a chapter picked while the chapters can\'t be read: told why', /The chapters couldn't be read\. Please try again\./.test(toastsOf(t)), toastsOf(t));
        t.w.close();
    }
    for (const plays of [true, false]) {
        // The tick of a chapter heard already says "Listened": pressing it takes no place back.
        const t = await setup('#/home');
        const a = plays ? await addAudio(t.w, A1, 25 * 60) : null;
        await wait(1300);
        if (plays) {
            await openQueue(t.w);
        } else {
            t.doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"] .cardText-first').click();
            await wait(300);
        }
        t.doc.querySelector((plays ? '.abp-player' : '.abp-book') + ' [data-mark="0"]').click();
        await wait(500);
        check(`the tick of a chapter already heard, the book ${plays ? 'playing' : 'stopped'}: the place stays`, posted(t.calls, 'Audiobooks/Books/book1/Position').length === 0
            && (!a || Math.round(a.currentTime) === 25 * 60) && /Already listened/.test(toastsOf(t)), { at: a && a.currentTime, toasts: toastsOf(t) });
        t.w.close();
    }
    {
        // On a TV, the page closed by Back while a bookmark's Delete has the focus, and opened again by Forward: the
        // Delete has it again, not the bookmark's row, which would play.
        const detail = JSON.parse(JSON.stringify(single));
        detail.Bookmarks = [1, 2].map(i => ({ Id: 'bm' + i, Name: 'Mark ' + i, BookPositionTicks: i * MIN, PositionTicks: i * MIN, FileIndex: 0 }));
        const t = await setup('#/home', { __htmlClass: 'layout-tv', 'Audiobooks/Books/book1': detail });
        await wait(900);
        t.doc.querySelector('.abp-shelf-cl .abp-card[data-book="book1"]').click();
        await wait(300);
        const del = () => t.doc.querySelector('.abp-book [data-bm="bm2"] .abp-bm-del'), first = del();
        first.focus();
        t.w.history.back();
        await wait(500);
        const closed = !t.doc.querySelector('.abp-book');
        t.w.history.forward();
        await wait(1000);
        check('TV: a book page opened again: a bookmark\'s Delete that had the focus has it again', closed && !!del() && del() !== first && t.doc.activeElement === del(), { closed, focus: t.doc.activeElement.outerHTML.slice(0, 120) });
        t.w.close();
    }
    {
        // A book Jellyfin hasn't measured: only the time played, and a slider that moves nothing.
        const none = JSON.parse(JSON.stringify(single));
        none.Book.DurationTicks = none.Files[0].RuntimeTicks = 0;
        none.Chapters = [Object.assign({}, none.Chapters[0], { DurationTicks: 0 })];
        const t = await setup('#/home', { 'Audiobooks/Books/book1': none });
        t.media.durations = () => 3600; // the browser knows it once the file is loaded
        const a = await addAudio(t.w, A1, 5 * 60);
        await wait(1300);
        await openQueue(t.w);
        const q = sel => t.doc.querySelector('.abp-player ' + sel), range = q('.abp-range');
        check('a book of no known length: no percentage or time left', q('.abp-book-left').textContent === '' && q('.abp-t-rem').textContent === '' && /^5:0\d$/.test(q('.abp-t-el').textContent),
            [q('.abp-book-left').textContent, q('.abp-t-rem').textContent, q('.abp-t-el').textContent]);
        range.value = 500;
        range.dispatchEvent(new t.w.Event('input', { bubbles: true }));
        range.dispatchEvent(new t.w.Event('change', { bubbles: true }));
        await wait(500);
        check('a book of no known length: its slider takes no drag, and moves nothing', range.disabled && a.currentTime >= 5 * 60, { disabled: range.disabled, at: a.currentTime });
        await setSleep(t.doc, 'chapter');
        await wait(2500);
        check('a book of no known length: "End of chapter" doesn\'t pause it at once', !a.paused && sleepLabelOf(t) === 'End of ch.', { paused: a.paused, label: sleepLabelOf(t) });
        t.w.close();
    }

    // ================================================================ budgets: what every device loads
    // Root CLAUDE.md, "Scripts every device loads": every device that opens Jellyfin downloads both scripts once a
    // version and runs them on every page load, whether or not it ever plays a book. Their size as DogEar sends them
    // (the build strips their comments; ClientController compresses them itself, with Brotli at its smallest) is held
    // by the server tests (tests/Harness), which print it on every build. Here: player.js's length, and the shared
    // functions the scripts wrap. Raise a budget, or add a wrap to the list, only on purpose, and say why in the commit.
    // [name, text]. player.js first: a function is the first script's whose text holds its source.
    const SCRIPTS = [['player.js', playerScript], ['audiobooks.js', script]];

    // ---------------- player.js under 2,500 lines, so with no start-up budget of its own
    {
        // Past 2,500 lines player.js also needs a start-up budget, checked live (audiobooks.js has one: DogEar's
        // CLAUDE.md): give it one there, then take this check out. The root CLAUDE.md draws that line at 2,000;
        // DogEar's owner moved it to 2,500 for player.js.
        const playerLines = playerScript.replace(/\n$/, '').split('\n').length;
        check('player.js at most 2,500 lines, so with no start-up budget of its own', playerLines <= 2500, playerLines + ' lines');
    }

    // ---------------- the shared functions each script wraps: each once, the list as recorded
    // Watched from before the scripts start: jellyfin-web's Events and playbackManager, its router (one of the parts it
    // hands its plugins), the page's history, a browser's media session, the Android app's NativeShell and
    // NavigationHelper, and the now-playing bar's slider. Each function a script puts in one of their properties goes
    // on top of that property's wraps, and comes off when the property is set back to what the script found there
    // (player.js's appRouter.back, during a stop's listeners); Object.defineProperty is watched for them too. A
    // function is a script's when it comes from the page (the scripts run in it; jsdom's functions and these tests'
    // come from Node) and its source is in that script's text. Then the page, every prototype and those objects are
    // searched for any other function of DogEar's.
    // Through a book's play and the bar, Now Playing and home, the page hidden and back from the browser's cache, a
    // stop, and another book's play.
    {
        const scriptOf = fn => {
            const found = typeof fn === 'function' && !(fn instanceof Function) && SCRIPTS.find(([, text]) => text.includes(Function.prototype.toString.call(fn)));
            return found ? found[0] : null;
        };
        const heldBy = d => d && [d.value, d.get, d.set].find(scriptOf); // a property's function of DogEar's, if it has one
        const watched = new Map(), layers = new Map(), most = new Map(); // most: 'script: object.name' → its wraps there at once
        const put = (where, found, fn) => {
            const on = layers.get(where) || [];
            layers.set(where, on);
            const by = scriptOf(fn);
            if (by) {
                on.push({ by, found });
                const key = by + ': ' + where;
                most.set(key, Math.max(most.get(key) || 0, on.filter(l => l.by === by).length));
            } else if (on.length && on[on.length - 1].found === fn) {
                on.pop();
            }
        };
        const watch = (obj, label, names) => {
            watched.set(obj, label);
            (names || Object.keys(obj)).forEach(name => {
                const d = Object.getOwnPropertyDescriptor(obj, name) || { value: obj[name] };
                let value = d.value;
                if (typeof value === 'function') {
                    Object.defineProperty(obj, name, { configurable: true, enumerable: true, get: () => value, set(fn) { put(label + '.' + name, value, fn); value = fn; } });
                }
            });
        };
        const watchDefines = win => {
            const define = win.Object.defineProperty;
            win.Object.defineProperty = function (obj, name, d) {
                const fn = watched.has(obj) && heldBy(d);
                if (fn) {
                    put(watched.get(obj) + '.' + String(name), undefined, fn);
                }
                return define.apply(this, arguments);
            };
        };
        const { w, pm, player: here } = await setup('#/home', {
            __before: d => {
                const win = d.defaultView;
                fakeMediaSession(win, [], []);
                win.NativeShell = { updateMediaSession() {}, hideMediaSession() {} };
                win.NavigationHelper = { goBack() {} };
                win.fetch = () => win.Promise.resolve({ ok: true }); // a browser's (jsdom has none): a wrap of it is seen
                watchDefines(win);
                watch(win.Events, 'Events');
                watch(win.history, 'history', ['pushState', 'replaceState']);
                watched.set(win.navigator.mediaSession, 'navigator.mediaSession'); // its metadata accessor, defined
                watch(win.NativeShell, 'NativeShell');
                watch(win.NavigationHelper, 'NavigationHelper');
            },
            __made: (made, deps) => {
                watch(made, 'playbackManager');
                watch(deps.appRouter, 'appRouter');
            }
        });
        await addAudio(w, 'aaaa1111aaaa1111aaaa1111aaaa1111', 12 * 60);
        const jf = jellyfinBar(w, pm, here);
        watch(jf.slider, 'the now-playing bar\'s slider', ['getBubbleText', 'setBufferedRanges']);
        await wait(1300);
        jf.update(12 * 60, 30 * 60);
        await openQueue(w);
        w.location.hash = '#/home';
        await wait(300);
        setHidden(w.document, true);
        await wait(1100);
        setHidden(w.document, false);
        w.dispatchEvent(new w.PageTransitionEvent('pageshow', { persisted: true }));
        await wait(1100);
        pm.stop();
        await wait(300);
        await addAudio(w, multiFiles[1].ItemId, 10);
        await wait(1300);
        // Anything else of DogEar's on the page, a prototype or those objects (a wrap of fetch, say), but player.js's
        // plugin, which jellyfin-web asks for by its name on window.
        const prototypes = Object.getOwnPropertyNames(w).map(name => [Object.getOwnPropertyDescriptor(w, name).value, name])
            .filter(([fn]) => typeof fn === 'function' && !scriptOf(fn) && fn.prototype && typeof fn.prototype === 'object')
            .map(([fn, name]) => [fn.prototype, name + '.prototype']);
        const others = [];
        [[w, 'window'], ...prototypes, [w.document, 'document'], [w.navigator, 'navigator'], ...watched].forEach(([obj, label]) => {
            Object.getOwnPropertyNames(obj).forEach(name => {
                const key = scriptOf(heldBy(Object.getOwnPropertyDescriptor(obj, name))) + ': ' + label + '.' + name;
                if (!key.startsWith('null:') && !most.has(key) && key !== 'player.js: window.DogEarPlayer') {
                    others.push(key);
                }
            });
        });
        const WRAPS = [
            // player.js, at its first play: its own moves, stops and pauses noted, then jellyfin-web's run
            'player.js: playbackManager.play', 'player.js: playbackManager.stop', 'player.js: playbackManager.seek',
            'player.js: playbackManager.nextTrack', 'player.js: playbackManager.previousTrack',
            'player.js: playbackManager.setCurrentPlaylistItem', 'player.js: playbackManager.pause',
            'player.js: playbackManager.unpause', 'player.js: playbackManager.playPause',
            // and a skip as a book's file comes
            'player.js: playbackManager.fastForward', 'player.js: playbackManager.rewind',
            // one wrapper for its 'playbackstop' listeners called one by one and, until jellyfin-web asks for the
            // player, the plugin list watched; and whether one of a stop's listeners went back
            'player.js: Events.trigger', 'player.js: appRouter.back',
            // audiobooks.js: the chapter on Jellyfin's own controls (the now-playing bar, the lock screen, the
            // notification)
            'audiobooks.js: playbackManager.seekPercent', 'audiobooks.js: playbackManager.seekMs',
            'audiobooks.js: playbackManager.nextTrack', 'audiobooks.js: playbackManager.previousTrack',
            // and a file of the paused book picked in Now Playing's queue, a move that keeps the Pause
            'audiobooks.js: playbackManager.setCurrentPlaylistItem',
            'audiobooks.js: the now-playing bar\'s slider.getBubbleText', 'audiobooks.js: the now-playing bar\'s slider.setBufferedRanges',
            'audiobooks.js: navigator.mediaSession.metadata',
            'audiobooks.js: NativeShell.updateMediaSession', 'audiobooks.js: NativeShell.hideMediaSession',
            // the Android app's back closes DogEar's screens first; Jellyfin's router changes pages
            'audiobooks.js: NavigationHelper.goBack', 'audiobooks.js: history.pushState', 'audiobooks.js: history.replaceState'
        ];
        const listed = [...most.keys()].sort();
        check('wraps: each script wraps the shared functions recorded, and no others', listed.join() === [...WRAPS].sort().join(), listed.join(', '));
        const twice = [...most].filter(([, n]) => n > 1);
        check('wraps: each wrapped once by each script, however often its hook runs', twice.length === 0, JSON.stringify(twice));
        check('wraps: no other function of DogEar\'s on the page, a prototype or the objects watched', others.length === 0, others.join(', '));
        w.close();
    }
});
