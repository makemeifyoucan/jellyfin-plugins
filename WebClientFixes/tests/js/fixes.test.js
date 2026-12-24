'use strict';
// Web Client Fixes: device script tests in jsdom.
//   npm ci (once, at the repository root), then: node tests/js/fixes.test.js
// (or point NODE_PATH at any node_modules folder with the root package.json's packages; WCF_SCRIPT=<file> tests
// another copy of the script, such as the one the server sends)
//
// Each test(group, fn) block has a window of its own and shares nothing with the others, so they all run at once, on the
// shared virtual clock (tools/virtual-clock.js), shared out among up to four processes (parts.js).
// A block's checks print their failures under its name: its group (the fix) and its number in that group. The windows a
// block opens (setup) are closed when it ends.
// Sections: the shared helpers (the runner; what a page did, and cases; the page (setup), events, media, requests; the
// query cache and React; clocks, timers, players and playbackManager), the fixtures two sections use (the Chromecast
// world, the library page, jellyfin-web's playback: the shared fake Jellyfin, in place of a
// playbackManager written for one section), then set-up, the reports, and a section per fix in the catalogue's order
// (Fixes.cs, which fixes.js follows: its header maps the sections), playing-favorite's included; a set-up check holds
// this file to that order.

// ================================================================ shared: the runner (the script, waits, test, check)
// Up to four processes (one a core), each running its share of the blocks, unless WCF_PARTS says otherwise (parts.js
// says how): this one only starts them and adds up their counts, so it loads nothing else.
const parts = require('./parts');
// WCF_TRACE=<file>: every check's block, name and result, a JSON line each, to compare two runs (sorted: the blocks run
// at once, so their checks interleave differently from run to run). Emptied once per run, here: the parts it starts add
// to it.
const TRACE = process.env.WCF_TRACE;
if (TRACE && !parts.started) { require('fs').writeFileSync(TRACE, ''); }
if (parts.parent) {
    parts.run(__filename);
    return; // node runs this file as a function (CommonJS), so it can end here
}
// First, before jsdom: every timer, Date.now and performance.now of the run, the windows' included, run on the shared
// virtual clock (tools/virtual-clock.js says how; VCLOCK_OFF=1 runs on real time), so a wait for fixes.js's own seconds
// takes none.
const virtualClock = require('../../../tools/virtual-clock');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { JSDOM } = require('jsdom');
const { installFakeMedia, makeDeps, eventsOf, makePlaybackManager, makePluginManager } = require('../../../tools/fake-jellyfin');
const { makeHtmlAudioPlayer, makeHtmlVideoPlayer } = require('../../../tools/fake-jellyfin-players');
const { makeHls } = require('../../../tools/fake-hls');
const opened = new AsyncLocalStorage(); // the running block's windows

const SCRIPT = fs.readFileSync(process.env.WCF_SCRIPT || path.join(__dirname, '../../Jellyfin.Plugin.WebClientFixes/Web/fixes.js'), 'utf8');
const SCRIPT_FIXES = require('../../tools/live-start-init.js').fixIds(SCRIPT); // every fix with a section, in order
// A wait of ms, after the timers already set with no delay (the script's, or jsdom's for a hashchange) and before
// moving on, after every timer due by its end. Node runs a list of due timers whole before the next list, so while the
// blocks run at once a bare 20 ms wait could end before a 0 ms timer set ahead of it.
const sleep = ms => new Promise(r => setTimeout(r, ms));
const wait = ms => sleep(0).then(() => sleep(ms)).then(() => sleep(0));
// After a chain of 0 ms timers, each setting the next (a cast reconnect: send, initialize, playbackstop): a wait can come
// back ahead of its last steps while the blocks run at once, another block's timer of the same delay running its sleep
// early; 0 ms timers keep their order with the chain's.
const settle = async () => { for (let i = 0; i < 8; i++) { await sleep(0); } };
// What needs no timer (a chain of promises): no time passes, and no other block's timer runs.
const turns = async () => { for (let i = 0; i < 50; i++) { await null; } };
// A media element of the shared fake from its length known to playing, or to its play refused: its events come a timer's
// turn apart (four of them), then what hangs on its play's promise.
const elementTurns = async () => { for (let i = 0; i < 4; i++) { await sleep(0); } await turns(); };
// What follows a step with no wait of the test's: promises and timers of no delay (a fix's own, a fake element's
// events), in two rounds; between() runs in each (a gate the step's flow is to pass).
const followed = async (between = () => {}) => {
    for (let i = 0; i < 2; i++) { await turns(); between(); await settle(); }
    between();
    await turns();
};
// Until cond() holds, looked at every 5 ms, for at most ms: after a fixed wait for the end of a chain of timers, which a
// busy machine (the blocks running at once, other work) can stretch past it. The check after it still decides.
const until = async (cond, ms = 3000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) { await sleep(5); } };
let pass = 0, fail = 0;
const tests = [], inGroup = {};
function test(group, fn) {
    inGroup[group] = (inGroup[group] || 0) + 1;
    tests.push({ name: group + ' ' + inGroup[group], fn });
}
function checker(block) {
    return (name, ok, detail) => {
        if (TRACE) { fs.appendFileSync(TRACE, JSON.stringify({ block, name, ok: !!ok }) + '\n'); }
        if (ok) { pass++; virtualClock.progress(); } else { fail++; console.log('FAIL [' + block + '] ' + name + (detail !== undefined ? ' ' + detail : '')); }
    };
}

// ================================================================ shared: what a page did, and cases
// Whether a page's Events.trigger is nowplaying-stop's guard: changed from jellyfin-web's own (jellyfinTrigger), and a
// failing playbackstop listener contained.
const stopGuarded = (events, jellyfinTrigger) => {
    const player = {};
    events.on(player, 'playbackstop', () => { throw new Error('a listener failed'); });
    try { events.trigger(player, 'playbackstop', [{ NextMediaType: 'Audio' }]); } catch (e) { return false; }
    return events.trigger !== jellyfinTrigger;
};
// The check results a page sent, as "<fix>:<result>".
const checks = posts => posts.filter(p => p.url === 'http://srv/WebClientFixes/Checked').map(p => p.body.Fix + ':' + p.body.Result);
// The fix reports a page sent, every request's in order: { Fix, Detail, Count } (one request a minute holds every fix's).
const reported = posts => posts.filter(p => /WebClientFixes\/AppliedAll$/.test(p.url)).flatMap(p => p.body);
// The same, joined, for a page or harness r (its posts): what most checks compare.
const checksOf = r => checks(r.posts).join();
// The mode a page runs a fix in: 'fix', 'watch', or undefined (off).
const modeOf = (w, fix) => w.__webClientFixes.modes[fix];
// What the page's nth log entry (any fix) said; undefined when there is none, so no check passes on a missing entry.
const logDetail = (w, n) => (w.__webClientFixes.log[n] || {}).detail;
// Whether fn throws.
const throws = fn => { try { fn(); return false; } catch (e) { return true; } };
// One scenario on several set-ups at once: rows of [check name, make's arguments, ok(run)]. play(run) acts on each run,
// then its row is checked, a failure showing detail(run) (the run's check results unless given). A row that throws
// fails as itself, and the others still run to the end before the block does.
const cases = (check, make, play, rows, detail = checksOf) => Promise.all(rows.map(async ([name, args, ok]) => {
    try {
        const r = await make(...args);
        await play(r);
        check(name, ok(r), detail(r));
    } catch (e) {
        check(name, false, 'threw: ' + ((e && e.stack) || e));
    }
}));
// How many times a fix stepped in on a page, and the style rules the script added to it.
const appliedCount = (w, fix) => w.__webClientFixes.applied[fix] || 0;
// What a fix said each time it stepped in on a page, oldest first.
const appliedDetails = (w, fix) => w.__webClientFixes.log.filter(l => l.fix === fix).map(l => l.detail);
const fixStyles = doc => [...doc.querySelectorAll('style[data-web-client-fixes]')].map(el => el.textContent);

// ================================================================ shared: the page (setup), events, media, requests
const UA = {
    chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
    edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 Edg/157.0.0.0',
    firefox: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:150.0) Gecko/20100101 Firefox/150.0',
    safari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15',
    android: 'Mozilla/5.0 (Linux; Android 16; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36',
    webview: 'Mozilla/5.0 (Linux; Android 16; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.0.0 Mobile Safari/537.36',
    webos: 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Safari/537.36'
};

// jellyfin-web's Events (src/utils/events.ts): listeners in obj._callbacks[type], called in a plain loop.
function jellyfinEvents() {
    const getCb = (obj, type) => { obj._callbacks = obj._callbacks || {}; return (obj._callbacks[type] = obj._callbacks[type] || []); };
    return {
        on(obj, type, fn) { getCb(obj, type).push(fn); },
        off(obj, type, fn) { const c = getCb(obj, type); const i = c.indexOf(fn); if (i >= 0) { c.splice(i, 1); } },
        trigger(obj, type, args = []) { const a = [{ type }, ...args]; getCb(obj, type).slice(0).forEach(fn => fn.apply(obj, a)); }
    };
}

// jellyfin-web's viewManager (dispatchViewEvent): a view event from a view, bubbling (viewbeforehide cancelable).
const viewEvent = (view, name) => view.dispatchEvent(new view.ownerDocument.defaultView.CustomEvent(name, { detail: { type: view.getAttribute('data-type'), properties: [] }, bubbles: true, cancelable: name === 'viewbeforehide' }));

// A minimal Web Audio context: the prototype method is what jellyfin-web (and another plugin routing an element) calls.
function webAudio(w) {
    class Ctx {
        constructor() { this.state = 'running'; this.resumes = 0; this.resumedAt = []; this.listeners = []; }
        createMediaElementSource(el) { return { el, connect() {} }; }
        resume() { this.resumes++; this.resumedAt.push(Date.now()); this.state = 'running'; return Promise.resolve(); }
        addEventListener(type, fn) { if (type === 'statechange') { this.listeners.push(fn); } }
        // The system suspends it (Android, when something else takes the audio): a real context fires statechange.
        sleep() { this.state = 'suspended'; this.listeners.forEach(fn => fn({ type: 'statechange' })); }
    }
    w.AudioContext = Ctx;
}

async function setup(fixes, opts = {}) {
    const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'http://srv/web/index.html' + (opts.hash || '#/home'), runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
    const posts = [];
    const own = opened.getStore();
    if (own) { own.push(w); }
    w.console.info = () => {};
    w.console.error = () => {};
    if (opts.audio !== false) { webAudio(w); }
    if (opts.apiClient !== false) {
        w.ApiClient = {
            accessToken: () => 'token', getCurrentUserId: () => 'user', getUrl: p => 'http://srv/' + p,
            ajax(req) { posts.push({ url: req.url, body: JSON.parse(req.data) }); return Promise.resolve(); }
        };
    }
    // opts.events: jellyfin-web's Events (jellyfinEvents()) on the page; opts.app: the Android app's shell, with this
    // playbackManager; opts.ua: the browser's user agent; opts.react: React's root. opts.before(window): anything else,
    // before the script runs; opts.after(window): right after it, while the page is still loading (a script later in it).
    if (opts.events) { w.Events = opts.events; }
    if (opts.app) { w.NativeInterface = {}; w.NavigationHelper = { playbackManager: opts.app }; }
    if (opts.ua) { Object.defineProperty(w.navigator, 'userAgent', { get: () => opts.ua, configurable: true }); }
    if (opts.react) { w.document.body.innerHTML = '<div id="reactRoot"></div>'; } // where jellyfin-web's React renders (renderReact)
    if (opts.before) { opts.before(w); }
    // The injected tag, as the plugin writes it (outside-only: not run by jsdom; the code is evaluated below).
    const tag = w.document.createElement('script');
    // fixes: the ids to repair (f=), or the query after the version, as in 'f=&c=stale-player&w=wake-audio' (the URL
    // form pages before 0.14 used); opts.data: data attributes as the plugin writes them now, e.g. { f: 'wake-audio' }
    if (opts.data) {
        tag.setAttribute('src', '../WebClientFixes/fixes.js?v=0.14.0.0');
        Object.keys(opts.data).forEach(k => tag.setAttribute('data-' + k, opts.data[k]));
    } else {
        tag.setAttribute('src', '../WebClientFixes/fixes.js?v=1.0.0.0&' + (typeof fixes === 'string' ? fixes : 'f=' + fixes.join(',')));
    }
    w.document.head.appendChild(tag);
    w.eval(SCRIPT);
    if (opts.after) { opts.after(w); }
    return { w, doc: w.document, posts };
}

function addMedia(w, kind, opts = {}) {
    const el = w.document.createElement(kind);
    el.setAttribute('src', 'http://srv/Audio/x/universal');
    Object.defineProperty(el, 'paused', { get: () => !!el.__paused, configurable: true });
    el.__paused = opts.paused || false;
    w.document.body.appendChild(el);
    return el;
}

// playbackManager with the #8900 leftover: the audio player current with nothing loaded; play then fails silently.
function buggyPm() {
    const audioPlayer = htmlAudioPlayer();
    return currentPm(audioPlayer, {
        plays: [], swallowed: 0, _loaded: false,
        currentItem(p) { return p === audioPlayer && this._loaded ? { Id: 'x' } : null; },
        play(o) {
            if (this._currentPlayer && !this.currentItem(this._currentPlayer)) { this.swallowed++; return Promise.resolve(); }
            this.plays.push(o);
            this._currentPlayer = audioPlayer;
            this._loaded = true;
            return Promise.resolve();
        }
    });
}

// Requests as jellyfin-web sends them: fetch (12.4's API client) and XMLHttpRequest (the SDK; its load listeners hear the
// answer a moment after send, then loadend, where axios settles). answer(method, url, body) gives the response ({ ok,
// status, headers }, headers by lower-case name). The stubs are returned, to tell whether they were wrapped.
function fakeRequests(win, answer) {
    const header = (r, name) => (r.headers && r.headers[String(name).toLowerCase()]) || null;
    win.fetch = (url, init = {}) => {
        const r = answer(String(init.method || 'GET').toUpperCase(), String(url), init.body);
        return Promise.resolve(Object.assign({}, r, { headers: { get: name => header(r, name) } }));
    };
    class FakeXhr {
        constructor() { this.listeners = {}; this.status = 0; }
        open(method, url) { this.method = String(method).toUpperCase(); this.url = url; }
        addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
        getResponseHeader(name) { return this.r ? header(this.r, name) : null; }
        send(body) {
            const r = answer(this.method, this.url, body);
            setTimeout(() => {
                this.status = r.status;
                this.r = r;
                ['load', 'loadend'].forEach(type => (this.listeners[type] || []).forEach(fn => fn.call(this, { type, target: this })));
            }, 0);
        }
    }
    win.XMLHttpRequest = FakeXhr;
    return { fetchStub: win.fetch, openStub: FakeXhr.prototype.open };
}

// jellyfin-web's fetch polyfill for browsers without fetch (whatwg-fetch): an XMLHttpRequest, opened inside fetch.
function xhrFetch(win) {
    return (url, init = {}) => new Promise(resolve => {
        const x = new win.XMLHttpRequest();
        x.open(init.method || 'GET', url);
        x.addEventListener('load', () => resolve({ status: x.status, ok: x.status >= 200 && x.status < 300, headers: { get: n => x.getResponseHeader(n) } }));
        x.send(init.body);
    });
}

// ================================================================ shared: the query cache and React
// TanStack Query's query-core as jellyfin-web has it: 5.91.2 (jellyfin-web 12.4), or with master 5.104.5 (jellyfin-web
// master, whose QueryClient has query). One copy for each page w: in the browser it shares the page's clock, timers and
// window with this script, so its modules run with w's Date, timers and window (a browser's: gcTime counts, focus is
// watched); the objects it makes are this file's, as the keys and answers the tests hand it are. renamed: a TanStack
// whose methods the script doesn't know (defaultQueryOptions, and the observer's getOptimisticResult and getCurrentQuery,
// under other names: RENAMED).
const QUERY_CORE = {}, pageCores = new WeakMap(), coreDirs = ['@tanstack/query-core', 'query-core-master'].map(name => {
    try { return path.dirname(require.resolve(name)); } catch (e) { throw new Error(name + ' is missing: run npm ci at the repository root (node_modules predates package.json)'); }
});
const RENAMED = { defaultQueryOptions: 'optionsOf', getOptimisticResult: 'optimisticResult', getCurrentQuery: 'currentQuery' };
const RENAMED_NAMES = new RegExp('\\b(' + Object.keys(RENAMED).join('|') + ')\\b', 'g');
function queryCore(w, master, renamed) {
    const dir = coreDirs[master ? 1 : 0], copy = dir + (renamed ? ' renamed' : '');
    const cores = pageCores.get(w) || pageCores.set(w, {}).get(w);
    if (cores[copy]) { return cores[copy]; }
    const compiled = QUERY_CORE[copy] || (QUERY_CORE[copy] = {}), loaded = {};
    const source = file => { const text = fs.readFileSync(path.join(dir, file), 'utf8'); return renamed ? text.replace(RENAMED_NAMES, name => RENAMED[name]) : text; };
    const page = [w, w, w.Date, (fn, ms) => w.setTimeout(fn, ms), id => w.clearTimeout(id), (fn, ms) => w.setInterval(fn, ms), id => w.clearInterval(id)];
    const load = file => {
        if (!loaded[file]) {
            loaded[file] = { exports: {} };
            compiled[file] = compiled[file] || new Function('exports', 'require', 'module', 'window', 'globalThis', 'Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source(file));
            compiled[file](loaded[file].exports, name => load(path.basename(name)), loaded[file], ...page);
        }
        return loaded[file].exports;
    };
    return (cores[copy] = load('index.cjs'));
}
// jellyfin-web's QueryClient (utils/query/queryClient.ts) on page w, mounted as its provider mounts it: queries kept a
// day (gcTime) and fresh a minute (staleTime), queries and mutations run with or without a connection, queries retried
// twice unless refused with a 401, which its QueryCache's onError answers with cancelQueries and setQueryData(key, null)
// (a throw there only warned of). fetched: the keys of the fetches answered (its QueryCache's onSuccess, which
// jellyfin-web's has none of); invalidations: what invalidateQueries was called with (by Jellyfin, or by a fix through
// the client's own). opts.master: master's query-core; opts.renamed: queryCore's renamed copy; opts.queries: more
// default query options; opts.unauthorized(client, key): what a Jellyfin with another onError does at a 401.
const coreOf = new WeakMap(); // a client's query-core
function jellyfinQueries(w, opts = {}) {
    const core = queryCore(w, opts.master, opts.renamed), { QueryCache, QueryClient } = core;
    const status = e => e && ((e.response && e.response.status) || e.status || e.statusCode), fetched = [];
    const queryCache = new QueryCache({
        onSuccess(data, { queryKey }) { fetched.push(queryKey); },
        onError(error, { queryKey }) {
            if (status(error) !== 401) { return; }
            if (opts.unauthorized) { opts.unauthorized(client, queryKey); return; }
            try {
                void client.cancelQueries({ queryKey });
                client.setQueryData(queryKey, null);
            } catch (e) {
                w.console.warn('[QueryCache] failed to remove unauthorized data', e);
            }
        }
    });
    const client = new QueryClient({
        queryCache,
        defaultOptions: {
            mutations: { networkMode: 'always' },
            queries: Object.assign({ gcTime: 86400000, networkMode: 'always', staleTime: 60000, retry: (n, e) => status(e) !== 401 && n < 2 }, opts.queries)
        }
    });
    client.mount();
    coreOf.set(client, core);
    const invalidations = [], invalidate = client.invalidateQueries;
    return Object.assign(client, { fetched, invalidations, invalidateQueries(filters) { invalidations.push(filters || {}); return invalidate.apply(this, arguments); } });
}
// A useQuery with these options mounting on client (useBaseQuery): its observer subscribed, which watches the query and
// fetches it if it has no answer or a stale one. Returns the unmount.
const mountQuery = (client, options) => new (coreOf.get(client).QueryObserver)(client, options).subscribe(() => {});
// The persister restoring saved queries ({ queryKey, state }) into client (PersistQueryClientProvider: hydrate). Each
// goes in as the persister saved it: with its key's hash, which hydrate looks the cache up by (without it a query
// already in the cache keeps its own state and the saved one is dropped), and with a whole state, the counts a test
// leaves out filled as dehydrate writes them for one answer (left out, they come back NaN after the next fetch).
const SAVED_STATE = { dataUpdateCount: 1, error: null, errorUpdateCount: 0, errorUpdatedAt: 0, fetchFailureCount: 0, fetchFailureReason: null, fetchMeta: null, fetchStatus: 'idle', isInvalidated: false };
// The client's cache refusing the lookups a fix's own invalidate makes (a predicate or an exact key; the fixes' other
// lookups take a key alone), so that invalidate throws.
function refuseInvalidate(client) {
    const cache = client.getQueryCache(), findAll = cache.findAll;
    cache.findAll = function (filters) {
        if (filters && (filters.predicate || filters.exact)) { throw new Error('no invalidate'); }
        return findAll.apply(this, arguments);
    };
}
function restoreQueries(client, saved) {
    const { hashKey, hydrate } = coreOf.get(client);
    hydrate(client, { queries: saved.map(d => Object.assign({ queryHash: hashKey(d.queryKey) }, d, { state: Object.assign({}, SAVED_STATE, d.state) })) });
}
// A component's useQuery on client (useBaseQuery), each render(options) a render of it: the first makes its observer
// (useState), each asks it for the result to show (getOptimisticResult, which builds that render's query); the effects
// after it subscribe (once: useSyncExternalStore) and move the observer onto that query (setOptions: observerRemoved
// from the one before, observerAdded, its fetch if stale and enabled); and the component renders again (rerender)
// when the observer's result is no longer the one it showed, which the observer tells only when a part of the result
// the component read changed (trackResult). The methods under whichever names the client's copy has.
function queryHook(client, rerender) {
    const core = coreOf.get(client);
    let observer = null, shown = null;
    const changed = () => { if (observer.getCurrentResult() !== shown) { rerender(); } };
    return {
        observer: () => observer,
        render(options) {
            const o = (client.defaultQueryOptions || client.optionsOf).call(client, options), first = !observer;
            o._optimisticResults = 'optimistic';
            observer = observer || new core.QueryObserver(client, o);
            const result = (observer.getOptimisticResult || observer.optimisticResult).call(observer, o);
            shown = observer.getCurrentResult();
            if (first) { observer.subscribe(core.notifyManager.batchCalls(changed)); observer.updateResult(); }
            observer.setOptions(o);
            return observer.trackResult(result);
        }
    };
}

// React 18's createRoot: the container gets __reactContainer$<random> pointing at the root fiber it was made with. A
// render builds the tree on that fiber's alternate and swaps it in as its FiberRoot's current (stateNode.current), so
// after the first render the container's own fiber is empty. The provider at the top of jellyfin-web's tree has the
// query client as its `client` prop. Rendering also changes the DOM.
function renderReact(w, client) {
    const root = w.document.getElementById('reactRoot');
    const fiberRoot = {};
    const made = { memoizedProps: null, child: null, stateNode: fiberRoot };
    fiberRoot.current = { memoizedProps: null, stateNode: fiberRoot, child: { memoizedProps: { children: {} }, child: { memoizedProps: { client, persistOptions: {} }, child: null } } };
    root['__reactContainer$' + 'k3x9'] = made;
    root.appendChild(w.document.createElement('div'));
}

// ================================================================ shared: clocks, timers, players and playbackManager
// A page clock ahead of the real one by by() ms.
const shiftClock = (win, by) => { const clock = win.Date.now.bind(win.Date); win.Date.now = () => clock() + by(); };
// A page's timers whose delay pick(ms) picks, noted in list ({ ms, at, ran, cleared }) as they are set, and run as
// usual, on the clock: the fix's waits, for a test to check. pending(list): those still to run; runNext(list) lets the
// clock run until the first of them has, runAll(list) until all have, those they set included.
function noteTimers(win, list, pick) {
    const later = win.setTimeout.bind(win), unset = win.clearTimeout.bind(win);
    win.setTimeout = (fn, ms, ...a) => {
        if (!pick(ms)) { return later(fn, ms, ...a); }
        const t = { ms, at: Date.now() + ms };
        list.push(t);
        return (t.id = later((...args) => { t.ran = true; fn(...args); }, ms, ...a));
    };
    win.clearTimeout = id => { const t = list.find(x => x.id === id); if (t) { t.cleared = true; } unset(id); };
}
const pending = list => list.filter(t => !t.ran && !t.cleared);
// Until it has run, not only fallen due: VCLOCK_LATE and VCLOCK_JITTER run a timer late.
const runNext = async list => { const [t] = pending(list); while (t && !t.ran && !t.cleared) { await wait(Math.max(1, t.at - Date.now())); } };
const runAll = async list => { while (pending(list).length) { await runNext(list); } };

// jellyfin-web's own local players as playbackManager lists them, and another plugin's.
const playsType = type => mediaType => mediaType === type;
const htmlAudioPlayer = () => ({ name: 'Html Audio Player', id: 'htmlaudioplayer', isLocalPlayer: true, canPlayMediaType: playsType('Audio') });
const htmlVideoPlayer = () => ({ name: 'Html Video Player', id: 'htmlvideoplayer', isLocalPlayer: true, canPlayMediaType: playsType('Video') });
const otherPlayer = () => ({ name: 'Other Player', id: 'otherplayer', isLocalPlayer: true, canPlayMediaType: playsType('Audio') });

// A playbackManager for the hooks that need one (browsers hand it out only through Events.on(playbackManager, ...)).
function fakePm(extra = {}) {
    return Object.assign({ plays: [], play(o) { this.plays.push(o); return Promise.resolve(); }, getCurrentPlayer() { return null; }, getPlayerState() { return {}; } }, extra);
}
// One whose current player the test sets (_currentPlayer).
const currentPm = (player, extra) => Object.assign({ _currentPlayer: player, getCurrentPlayer() { return this._currentPlayer; }, getPlayerState() { return {}; } }, extra);

// ================================================================ fixture: the Chromecast world
// jellyfin-web 12.z's Chromecast player (plugins/chromecastPlayer/plugin.js), cut down to what the two cast fixes
// touch: CastPlayer holds the session (initializeCastPlayer, sessionListener, onSessionConnected,
// sessionUpdateListener, launchApp, sendMessage), ChromecastPlayer is the player playbackManager knows (tryPair, seek,
// currentTime, getPlayerStateInternal), and initializeChromecast announces it with 'chromecastloaded' before adding
// its own handlers. chrome.cast is the Android app's bridge (assets/native/chrome.cast.js and ChromecastConnection;
// the default), whose initialize hands the session it is connected to to the session listener again, as a new
// Session object, and whose messages reach only the newest one; or, with opts.app false, Chrome's cast library, which
// hands nothing back. The receiver (jellyfin-chromecast) reports playbackstart as it starts playing (after a pause
// too) and answers Identify with playbackstop while it has something (IdentifyHandler). playbackManager is the shared
// fake's (jellyfinPlayback), with the Chromecast player in its list beside Jellyfin's own: trySetActivePlayer pairs,
// Disconnect is setDefaultPlayerActive (the Chromecast doesn't list EndSession). The playing bar (nowPlayingBar.js) shows what the active player plays from its
// statechange and playbackstart, and goes on its playbackstop, as Remote Control closes. opts.jellyfin: a Jellyfin
// without the bug (rejoin: a reconnect taken as the same connection; noReinit: no setting up again on playbackstart;
// pair 'rejoins' or 'asks': tryPair taking the session back, or asking for a Chromecast, while one is connected).
// world.noChoice: the device list (requestSession) closes without a Chromecast picked. opts.before(window): as
// setup's.
const CAST_NS = 'urn:x-cast:com.connectsdk';
const EPISODE = { Id: 'ep1', Name: 'Episode 1', Type: 'Episode', MediaType: 'Video' };
const castWorld = async (fixes, opts = {}) => {
    const app = opts.app !== false, jf = opts.jellyfin || {};
    // the page's Events, the shared fake's
    const events = { on: (...args) => win.Events.on(...args), trigger: (...args) => win.Events.trigger(...args) };
    let win = null, pm = null, sessionCount = 0, currentResolve = null, currentReject = null;
    const c = { noChoice: false, sent: [], sessions: [], newest: null, requests: 0, initializes: 0, activations: 0, pairErrors: 0, bar: null, closed: 0, timeupdates: 0 };
    const receiver = {
        item: null, position: 0,
        // To the sender: the bridge hands it to its newest Session (Chrome's library has one a session).
        send(type, data) { const s = c.newest; setTimeout(() => s.listeners.forEach(fn => fn(CAST_NS, JSON.stringify({ type, data }))), 0); },
        state() { return { ItemId: this.item.Id, NowPlayingItem: this.item, PlayState: { PositionTicks: this.position * 1e7, VolumeLevel: 50 } }; },
        hear(m) {
            if (m.command === 'Identify' && this.item) { this.send('playbackstop', this.state()); }
            if (m.command === 'Seek') { this.position = m.options.position || 0; } // an unknown position arrives as null: 0:00
        },
        play(item) { this.item = item; this.send('playbackstart', this.state()); },
        progress(seconds) { this.position = seconds; this.send('playbackprogress', this.state()); }
    };
    class Session {
        constructor(id) {
            Object.assign(this, { sessionId: id, status: 'connected', media: [], receiver: { friendlyName: 'Living Room TV' }, listeners: [], updates: [] });
            c.sessions.push(this);
            c.newest = this;
        }
        addMessageListener(ns, fn) { if (ns === CAST_NS) { this.listeners.push(fn); } }
        addMediaListener() {}
        addUpdateListener(fn) { this.updates.push(fn); }
        sendMessage(ns, message, ok) { const m = JSON.parse(message); c.sent.push(m); receiver.hear(m); if (ok) { ok(); } }
    }
    const chromeCast = {
        isAvailable: true,
        SessionRequest: function (appId) { this.appId = appId; },
        ApiConfig: function (sessionRequest, sessionListener, receiverListener) { Object.assign(this, { sessionRequest, sessionListener, receiverListener }); },
        initialize(config, ok) {
            c.initializes++;
            setTimeout(() => {
                ok();
                config.receiverListener('available');
                // the app's SESSION_LISTENER, sent again while connected
                if (app && c.newest && c.newest.status === 'connected') { config.sessionListener(new Session(c.newest.sessionId)); }
            }, 0);
        },
        requestSession(ok, err) {
            c.requests++;
            setTimeout(() => (c.noChoice ? err({ code: 'cancel' }) : ok(new Session('s' + (++sessionCount)))), 0);
        }
    };
    const sendConnectionResult = isOk => {
        const resolve = currentResolve, reject = currentReject;
        currentResolve = currentReject = null;
        if (isOk) {
            if (resolve) { resolve(); }
        } else if (reject) {
            reject();
        } else {
            pm.removeActivePlayer('Google Cast');
        }
    };
    class CastPlayer {
        constructor() { Object.assign(this, { deviceState: 0, session: null, hasReceivers: false }); this.initializeCastPlayer(); }
        initializeCastPlayer() {
            const chrome = win.chrome;
            if (!chrome || !chrome.cast || !chrome.cast.isAvailable) { return; }
            Promise.resolve({ Configuration: { CastReceiverId: 'F007D354' } }).then(user => { // apiClient.getUser(userId)
                const config = new chrome.cast.ApiConfig(new chrome.cast.SessionRequest(user.Configuration.CastReceiverId), this.sessionListener.bind(this), this.receiverListener.bind(this));
                chrome.cast.initialize(config, () => { this.isInitialized = true; }, () => {});
            });
        }
        sessionListener(e) { this.session = e; if (this.session) { this.onSessionConnected(e); } }
        receiverListener(e) { this.hasReceivers = e === 'available'; }
        messageListener(ns, message) { message = JSON.parse(message); if (message.type) { events.trigger(this, message.type, [message.data]); } }
        sessionUpdateListener(isAlive) { if (!isAlive) { this.session = null; this.deviceState = 0; sendConnectionResult(false); } }
        launchApp() { win.chrome.cast.requestSession(this.onRequestSessionSuccess.bind(this), this.onLaunchError.bind(this)); }
        onRequestSessionSuccess(e) { this.onSessionConnected(e); }
        onSessionConnected(session) {
            const again = jf.rejoin && this.deviceState === 1 && this.connectedId === session.sessionId;
            this.session = session;
            this.deviceState = 1;
            this.connectedId = session.sessionId;
            session.addMessageListener(CAST_NS, this.messageListener.bind(this));
            session.addMediaListener(() => {});
            session.addUpdateListener(this.sessionUpdateListener.bind(this));
            if (again) { return; }
            events.trigger(this, 'connect');
            this.sendMessage({ options: {}, command: 'Identify' });
        }
        onLaunchError() { this.deviceState = 3; sendConnectionResult(false); }
        sendMessage(message) { return this.sendMessageInternal(Object.assign(message, { userId: 'u1', accessToken: 'token', serverAddress: 'http://srv' })); }
        sendMessageInternal(message) { this.session.sendMessage(CAST_NS, JSON.stringify(message), () => {}, () => {}); return Promise.resolve(); }
    }
    class ChromecastPlayer {
        constructor() { Object.assign(this, { name: 'Google Cast', id: 'chromecast', isLocalPlayer: false, lastPlayerData: {} }); }
        tryPair() {
            const castPlayer = this._castPlayer;
            if (jf.pair === 'rejoins' && castPlayer.deviceState === 1) { return Promise.resolve(); }
            if ((castPlayer.deviceState !== 1 || jf.pair === 'asks') && castPlayer.isInitialized) {
                return new Promise((resolve, reject) => { currentResolve = resolve; currentReject = reject; castPlayer.launchApp(); });
            }
            currentResolve = currentReject = null;
            return Promise.reject(new Error('tryPair failed'));
        }
        getCurrentTargetInfo() {
            const s = this._castPlayer.session;
            return { name: 'Google Cast', id: 'Google Cast', playerName: 'Google Cast', isLocalPlayer: false, deviceName: s && s.receiver ? s.receiver.friendlyName : null, deviceType: 'cast',
                supportedCommands: ['VolumeUp', 'VolumeDown', 'Mute', 'Unmute', 'ToggleMute', 'SetVolume', 'SetAudioStreamIndex', 'SetSubtitleStreamIndex', 'DisplayContent', 'SetRepeatMode'] };
        }
        getPlayerStateInternal(data) {
            const triggerStateChange = !!data && !this.lastPlayerData;
            data = data || this.lastPlayerData;
            this.lastPlayerData = data;
            if (triggerStateChange) { events.trigger(this, 'statechange', [data]); }
            return data;
        }
        seek(position) { this._castPlayer.sendMessage({ options: { position: parseInt(position, 10) / 10000000 }, command: 'Seek' }); }
        currentTime() { return ((this.lastPlayerData || {}).PlayState || {}).PositionTicks / 10000; }
    }
    const player = new ChromecastPlayer();
    const s = await jellyfinPlayback(fixes, {
        app, unseen: app, players: p => [p.audio, p.video, player],
        before: w => {
            win = w;
            Object.defineProperty(w.navigator, 'userAgent', { get: () => (app ? UA.webview : UA.chrome), configurable: true });
            w.chrome = { cast: chromeCast };
            if (opts.before) { opts.before(w); }
        },
        made: made => {
            pm = made;
            const setActivePlayer = pm.setActivePlayer;
            pm.setActivePlayer = function (p) { if (p !== 'localplayer') { c.activations++; } return setActivePlayer.apply(this, arguments); };
        }
    });
    if (app) { s.hand(); } // the app's NavigationPlugin, once its plugins have loaded
    events.on(pm, 'pairerror', () => { c.pairErrors++; });
    events.on(pm, 'playerchange', (e, p) => { if (!p) { c.bar = null; } });
    ['statechange', 'playbackstart'].forEach(type => events.on(player, type, (e, state) => {
        if (pm.getCurrentPlayer() === player && state && state.NowPlayingItem) { c.bar = state.NowPlayingItem.Name; }
    }));
    events.on(player, 'playbackstop', () => { if (pm.getCurrentPlayer() === player) { c.bar = null; c.closed++; } });
    events.on(player, 'timeupdate', () => { c.timeupdates++; });
    // initializeChromecast, once the cast library has loaded and a user is signed in
    player._castPlayer = new CastPlayer();
    s.doc.dispatchEvent(new s.w.CustomEvent('chromecastloaded', { detail: { player } }));
    events.on(player._castPlayer, 'connect', () => {
        if (currentResolve) { sendConnectionResult(true); } else { pm.setActivePlayer('Google Cast', player.getCurrentTargetInfo()); }
        player.lastPlayerData = null; // so that statechange fires
    });
    events.on(player._castPlayer, 'playbackstart', (e, data) => {
        if (!jf.noReinit) { player._castPlayer.initializeCastPlayer(); }
        events.trigger(player, 'playbackstart', [player.getPlayerStateInternal(data)]);
    });
    events.on(player._castPlayer, 'playbackstop', (e, data) => {
        events.trigger(player, 'playbackstop', [player.getPlayerStateInternal(data)]);
        const state = player.lastPlayerData.PlayState || {};
        player.lastPlayerData = { PlayState: { VolumeLevel: state.VolumeLevel || 0.5, IsMuted: state.IsMuted || false } };
    });
    events.on(player._castPlayer, 'playbackprogress', (e, data) => { events.trigger(player, 'timeupdate', [player.getPlayerStateInternal(data)]); });
    await wait(5);
    return Object.assign(s, {
        world: c, receiver, player, cast: player._castPlayer,
        pick: async () => { pm.trySetActivePlayer(player, player.getCurrentTargetInfo()); await wait(10); },
        // picked, then the episode plays on the Chromecast (its PLAYING sets the cast player up again)
        playing: async () => { await s.pick(); receiver.play(EPISODE); await wait(10); await settle(); },
        disconnect: () => pm.setDefaultPlayerActive(), // disconnectFromPlayer, for a player without EndSession
        // the cast stopped on the Chromecast: the session's update listeners hear it (the bridge's newest Session's)
        endOnTv: () => { c.newest.status = 'stopped'; c.newest.updates.forEach(fn => fn(false)); },
        identifies: () => c.sent.filter(m => m.command === 'Identify').length,
        seeks: () => c.sent.filter(m => m.command === 'Seek').map(m => m.options.position),
        count: fix => appliedCount(s.w, fix),
        details: fix => appliedDetails(s.w, fix)
    });
};

// ================================================================ fixture: the library page
// jellyfin-web's query cache (jellyfinQueries) as the modern library page uses it, LibraryProvider's useQuery
// rendering on it (queryHook).
// The modern library page (12.x): LibraryProvider (useLibrary.tsx), mounted once for the modern app, with one query
// observer (useGetItemsViewByType) for the view shown and its settings in localStorage under '<view type> - <library
// id>' (usehooks-ts' useLocalStorage; 'movies - null' off the library pages; '<view type> - livetv' at an opts.hash
// with collectionType=livetv, Live TV from the menu). The page loads on the home screen (the
// view type undefined, the query disabled), or with opts.start ([id, type]) on that view (the observer mounting
// there: a reload). go(id, type): to a library's view (go(): the home screen). The first render after the key changed
// has the settings of the page before (useLocalStorage reads the new key's in an effect; opts.readsAtOnce: a Jellyfin
// that reads them in that render): it asks the cache for that query (getOptimisticResult) and useQuery's effect moves
// the observer onto it; then the saved settings (or the defaults) come and it renders again. sort(changes): the
// view's settings changed (the sort menu, the pager), saved and rendered. step(fn): fn, then a moment. Each step
// starts shows (what each render of a library view showed: the item ids, played ones marked *, or 'spinner') and
// fetches ('X SortName', 'X Random page 2', as asked) afresh. The server: the items a..f by name, f..a by date added,
// a new shuffle at each Random fetch. userData(list): a UserDataChanged message for u1, to this script's handlers
// (subscribed through apiClient.subscribe as it found the query cache) and then Jellyfin's QueryClientEventHandler,
// which marks ['User', id, 'Items'] stale (opts.skipRandom: a Jellyfin whose handler leaves Random views alone), as
// it does at REFRESH_NEEDED (refresh); handlers: those subscribed, in order. opts.jellyfinStatic: a Jellyfin whose
// library query has a staleTime 'static' of its own when sorted by Random. opts.saved: view settings saved before
// the page loaded. opts.late: the observer mounting before the script finds the query cache (React running its
// effects in the task that filled #reactRoot). restore(id, type, settings, ids, ago): an answer saved before the
// page loaded (ago ms before now), restored by the persister. cancelled(): the views whose fetch was cancelled (its
// signal aborted, as the last observer leaving a fetch aborts it). opts.renamed: a TanStack whose methods the script
// doesn't know (jellyfinQueries' renamed); jellyfins: the observer's and the cache's methods as TanStack has them.
const LIBRARY_ITEMS = ['a', 'b', 'c', 'd', 'e', 'f'];
const viewDefaults = () => ({ SortBy: ['SortName'], SortOrder: 'Ascending', StartIndex: 0, ViewMode: 'Grid' });
const byDate = Object.assign(viewDefaults(), { SortBy: ['DateCreated'] });
const viewKey = (id, type, settings) => ['User', 'u1', 'Items', id, 'ViewByType', type, { itemType: ['Movie'], libraryViewSettings: settings }];
const playedC = [{ ItemId: 'c', Played: true, PlaybackPositionTicks: 0, IsFavorite: false, Key: 'c' }];
async function libraryPage(fixes, opts = {}) {
    let clock = 5000000, shuffles = 0;
    const handlers = [], shows = [], fetches = [], played = {};
    const s = await setup(fixes, {
        hash: opts.hash,
        react: true,
        before: win => {
            win.Date.now = () => clock;
            win.Events = jellyfinEvents();
            win.ApiClient.subscribe = (types, fn) => { if (types.includes('UserDataChanged')) { handlers.push(fn); } return () => {}; };
            Object.keys(opts.saved || {}).forEach(k => win.localStorage.setItem(k, JSON.stringify(opts.saved[k])));
        }
    });
    const w = s.w, client = jellyfinQueries(w, { renamed: opts.renamed }), core = coreOf.get(client), cancelled = [];
    const jellyfins = { getOptimisticResult: core.QueryObserver.prototype.getOptimisticResult, build: client.getQueryCache().build };
    const items = ids => ({ Items: ids.map(i => ({ Id: i, UserData: { ItemId: i, Played: !!played[i], IsFavorite: false } })), TotalRecordCount: 6 });
    const ask = (id, settings) => {
        const by = settings.SortBy.join(',');
        let ids = by === 'DateCreated' ? LIBRARY_ITEMS.slice().reverse() : LIBRARY_ITEMS.slice();
        if (by === 'Random') {
            const n = (shuffles++ % 5) + 1;
            ids = ids.slice(n).concat(ids.slice(0, n));
        }
        fetches.push(id + ' ' + by + (settings.StartIndex ? ' page ' + (settings.StartIndex / 100 + 1) : ''));
        const answer = items(ids);
        return new Promise(r => setTimeout(() => r(answer), 1));
    };
    const storeKey = (id, type) => (type || 'movies') + ' - ' + (/[?&]collectionType=livetv(&|$)/.test(w.location.hash) ? 'livetv' : id);
    const read = (id, type) => { const v = w.localStorage.getItem(storeKey(id, type)); return v ? JSON.parse(v) : viewDefaults(); };
    const page = { id: opts.start ? opts.start[0] : null, type: opts.start ? opts.start[1] : undefined };
    let settings = read(page.id, page.type), hook = null;
    const show = r => (r.data === undefined ? 'spinner' : r.data.Items.map(i => i.Id + (i.UserData && i.UserData.Played ? '*' : '')).join(''));
    const render = next => {
        settings = next || settings;
        const id = page.id, type = page.type, these = settings;
        const queryFn = ({ signal }) => {
            signal.addEventListener('abort', () => cancelled.push(id + ' ' + these.SortBy.join(',')));
            return ask(id, these);
        };
        const o = { queryKey: viewKey(id, type, these), queryFn, refetchOnWindowFocus: false, enabled: !!type };
        if (opts.jellyfinStatic && these.SortBy.includes('Random')) { o.staleTime = 'static'; }
        const result = hook.render(o);
        if (type) { shows.push(show(result)); }
    };
    const mount = () => {
        hook = queryHook(client, () => render());
        render(settings);
    };
    if (opts.late) {
        mount();
    }
    renderReact(w, client);
    await wait(20);
    const jellyfin = () => client.invalidateQueries(opts.skipRandom
        ? { queryKey: ['User', 'u1', 'Items'], predicate: q => !JSON.stringify(q.queryKey).includes('Random') } : { queryKey: ['User', 'u1', 'Items'] });
    handlers.push(jellyfin);
    w.Events.on(w.document, 'REFRESH_NEEDED', jellyfin);
    if (!opts.late) {
        mount();
    }
    await wait(20);
    const step = async fn => { shows.length = 0; fetches.length = 0; fn(); await wait(20); };
    return Object.assign(s, {
        client, shows, fetches, step, page, handlers, jellyfins, observer: () => hook.observer(),
        go: (id = null, type = undefined) => step(() => {
            const changed = storeKey(id, type) !== storeKey(page.id, page.type);
            page.id = id;
            page.type = type;
            if (changed && !opts.readsAtOnce) { render(settings); }
            render(read(id, type));
        }),
        sort: changes => step(() => {
            const next = Object.assign({}, settings, changes);
            w.localStorage.setItem(storeKey(page.id, page.type), JSON.stringify(next));
            render(next);
        }),
        userData: list => {
            list.forEach(u => { played[u.ItemId] = u.Played; });
            const msg = { MessageType: 'UserDataChanged', Data: { UserId: 'u1', UserDataList: list } };
            handlers.slice().forEach(h => h(msg));
        },
        refresh: () => w.Events.trigger(w.document, 'REFRESH_NEEDED'),
        restore: (id, type, these, ids, ago) => restoreQueries(client, [{ queryKey: viewKey(id, type, these), state: { data: items(ids), dataUpdatedAt: clock - ago, status: 'success', isInvalidated: false } }]),
        cached: (id, type, these) => client.getQueryCache().find({ queryKey: viewKey(id, type, these) }),
        randomQueries: id => client.getQueryCache().findAll({ queryKey: ['User', 'u1', 'Items', id] }).filter(q => q.queryKey[6] && q.queryKey[6].libraryViewSettings.SortBy.includes('Random')),
        cancelled: () => cancelled,
        last: () => shows[shows.length - 1],
        tick: ms => { clock += ms; }
    });
}
// A library sorted by date added, left for the home screen and entered again: the first render asks for its items
// by name (the home screen's settings), which it showed when first entered.
const backToSorted = async p => {
    await p.go('X', 'movies');
    await p.sort({ SortBy: ['DateCreated'] });
    await p.go();
    await p.go('X', 'movies');
};

// ================================================================ fixture: jellyfin-web's playback (the shared fake)
// jellyfin-web 12.4's playbackManager with Jellyfin's own audio and video players in its list, on the page's media
// elements (tools/fake-jellyfin.js and tools/fake-jellyfin-players.js say what they follow, and what they leave out),
// in place of a playbackManager written for one fix: the page's media and Web Audio are the fake's, the script meets
// playbackManager as a browser's page hands it out (Events.on: a component subscribing to it; opts.unseen: none
// does). opts.app: the Android app's page (NativeInterface), whose playbackManager the app hands out once its plugins
// have loaded (hand(): NavigationHelper, when the harness says). opts.eventsLate: window.Events set once the script has
// started, as index.jsx does. opts.tv: a TV's audio player (no fade); opts.players: the list, from { audio, video,
// another, exo } (the first two by default; another(id, kind): another plugin's player, with the body of Jellyfin's
// audio player or, kind 'video', its video player; exo: a stand-in for the Android app's ExoPlayer); opts.pm:
// options for the fake playbackManager; opts.profile: the device's profile (DIRECT_PLAY by default);
// opts.before(window), opts.hash: as setup's; opts.made(pm, { audio, video }): before the script meets playbackManager (a
// Jellyfin that differs: its methods wrapped under the fix's). t.atPlay: a function to run, once, as playbackManager
// next hands a player a stream (the stream set on the player, its element not yet touched). played(): the items
// handed to a player so far. Every media element lasts 180 s, as a songItem.
const songItem = id => ({ Id: id, Name: 'Song ' + id, Type: 'Audio', MediaType: 'Audio', ServerId: 'srv1', RunTimeTicks: 1800000000, Container: 'mp3', AudioCodec: 'mp3' });
const filmItem = id => ({ Id: id, Name: 'Film ' + id, Type: 'Movie', MediaType: 'Video', ServerId: 'srv1', RunTimeTicks: 6000000000, Container: 'mp4' });
const DIRECT_PLAY = { DirectPlayProfiles: [{ Type: 'Audio', Container: 'mp3', AudioCodec: 'mp3' }, { Type: 'Video', Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac' }], TranscodingProfiles: [] };
async function jellyfinPlayback(fixes, opts = {}) {
    let media = null;
    const s = await setup(fixes, { audio: false, hash: opts.hash, before: win => {
        media = installFakeMedia(win);
        media.defaultDuration = 180;
        if (opts.app) { win.NativeInterface = {}; }
        if (!opts.eventsLate) { eventsOf(win); }
        if (opts.before) { opts.before(win); }
    } });
    const w = s.w, deps = makeDeps(w, null, { profile: opts.profile || DIRECT_PLAY });
    const Hls = opts.hls ? makeHls(w) : undefined; // a browser playing HLS through hls.js
    const audio = makeHtmlAudioPlayer(w, deps, { tv: opts.tv, hls: Hls, head: opts.head }), video = makeHtmlVideoPlayer(w, deps, { hls: Hls, updateVideoUrl: opts.updateVideoUrl });
    // The Android app's video player, ExoPlayer (jellyfin-android, app/src/main/assets/native/ExoPlayerPlugin.js): first
    // for a video played full screen, with a queue of its own (getPlaylist); it triggers no event and never becomes current.
    const exo = { name: 'ExoPlayer', type: 'mediaplayer', id: 'exoplayer', priority: -1, isLocalPlayer: true, played: [],
        play(o) { this.played.push(...o.items.map(item => item.Id)); return w.Promise.resolve(); }, stop: () => w.Promise.resolve(), destroy() {},
        canPlayMediaType: mediaType => mediaType === 'Video', canPlayItem: (item, playOptions) => playOptions.fullscreen,
        getPlaylist: () => w.Promise.resolve([]), getDeviceProfile: () => w.Promise.resolve({ DirectPlayProfiles: [{ Type: 'Video' }, { Type: 'Audio' }] }) };
    const another = (id, kind) => Object.assign((kind === 'video' ? makeHtmlVideoPlayer : makeHtmlAudioPlayer)(w, deps, { hls: Hls, head: opts.head }), { id, name: 'Other Player' });
    const players = opts.players ? opts.players({ audio, video, another, exo }) : [audio, video];
    players.forEach(player => {
        const play = player.play;
        player.play = function () { const during = s.atPlay; s.atPlay = null; if (during) { during(); } return play.apply(this, arguments); };
    });
    // opts.registered: pluginManager registers the players once the fixes are there, as jellyfin-web registers a plugin
    // loaded after them; else playbackManager has them from the start.
    const pluginManager = makePluginManager(w);
    const pm = makePlaybackManager(w, null, Object.assign({ players: opts.registered ? [] : players, pluginManager, errorDelay: 0 }, opts.pm));
    deps.playbackManager = pm;
    const hand = () => { w.NavigationHelper = { playbackManager: pm }; };
    if (opts.registered) { players.forEach(player => pluginManager.register(player)); }
    if (opts.made) { opts.made(pm, { audio, video }); }
    if (!opts.unseen) { w.Events.on(pm, 'playerchange', () => {}); }
    // stopReports(): where each stop was reported, in seconds; starts(): how many starts were reported; started(n):
    // once there are more than n.
    const stopReports = () => pm.reports.filter(r => r.kind === 'stopped').map(r => r.PositionTicks / 10000000);
    const starts = () => pm.reports.filter(r => r.kind === 'start').length;
    // startedItems(), stoppedItems(): the items of the start reports, and of the stop reports, joined.
    const reportedItems = kind => pm.reports.filter(r => r.kind === kind).map(r => r.ItemId).join();
    const startedItems = () => reportedItems('start'), stoppedItems = () => reportedItems('stopped');
    const started = async n => { await until(() => starts() > n, 30000); await wait(0); };
    const played = () => pm.streamInfos.map(streamInfo => streamInfo.item.Id); // the items handed to a player so far
    // The media elements given a source so far, in the page or taken out of it; those of them still loading; the last
    // one given a source.
    const elements = () => Array.from(new Set(media.loads.map(l => l.el)));
    const loading = () => elements().filter(el => el.getAttribute('src') && el.readyState === 0 && !el.error);
    const lastElement = () => media.loads[media.loads.length - 1].el;
    // With opts.hls: each playlist hls.js still waits for is parsed (after Hls.hold = true).
    const manifests = () => { if (Hls) { Hls.instances.filter(h => !h.destroyed).forEach(h => h.manifest()); } };
    // The server answers a change of stream held at pm.hold's changeInfo, then, where playbackManager waits for it, the
    // stopActiveEncodings held at stopEncoding: the player has the new stream, and no timer has passed.
    const answerChange = async () => {
        pm.release('changeInfo');
        await turns();
        if (pm.held('stopEncoding')) { pm.release('stopEncoding'); }
        await turns();
    };
    return Object.assign(s, {
        media, deps, pm, pluginManager, audio, video, exo, hand, Hls, stopReports, starts, startedItems, stoppedItems, started, played, elements, loading, lastElement, manifests, answerChange
    });
}

(async () => {
    // ================================================================ set-up and start: nothing switched on, modes, one fix failing, no polling
    test('set-up', async check => {
        const before = jellyfinEvents();
        const origTrigger = before.trigger;
        const { w } = await setup([], { events: before });
        const proto = w.AudioContext.prototype.createMediaElementSource;
        await wait(500);
        check('off: Events left alone', w.Events.trigger === origTrigger);
        check('off: Web Audio left alone', w.AudioContext.prototype.createMediaElementSource === proto && !w.AudioContext.prototype.__wcfHooked);
        check('off: contextStates still there for checking a device, and no API for other plugins (no wakeAudio)', typeof w.__webClientFixes.contextStates === 'function' && w.__webClientFixes.contextStates() === 'none' && !('wakeAudio' in w.__webClientFixes));
    });
    test('set-up', async check => {
        const { w } = await setup('f=wake-audio&c=stale-player,native-subtitles&w=nowplaying-stop');
        const W = w.__webClientFixes;
        check('modes: read from the URL', W.modes['wake-audio'] === 'fix' && W.modes['stale-player'] === 'check' && W.modes['native-subtitles'] === 'check' && W.modes['nowplaying-stop'] === 'watch');
        check('modes: all of them hooked', W.fixes['wake-audio'] && W.fixes['stale-player'] && W.fixes['nowplaying-stop'] && W.fixes['native-subtitles']);
    });
    test('set-up', async check => {
        const { w } = await setup([], { data: { f: 'wake-audio,pause-key', c: 'stale-player', w: 'nowplaying-stop' } });
        const m = w.__webClientFixes.modes;
        check('0.14 set-up: modes from the tag\'s data attributes (data-f, data-c, data-w)', m['wake-audio'] === 'fix' && m['pause-key'] === 'fix' && m['stale-player'] === 'check' && m['nowplaying-stop'] === 'watch' && w.__webClientFixes.version === '0.14.0.0', JSON.stringify(m));
    });
    test('set-up', async check => {
        const { w } = await setup([], { data: { f: '' } });
        check('0.14 set-up: an empty data-f means no fixes (not the URL\'s)', Object.keys(w.__webClientFixes.modes).length === 0);
    });
    test('set-up', async check => {
        // A fix that fails as it starts (here: the app's shell throws when read) doesn't stop the others.
        const { w } = await setup(['app-fullscreen', 'wake-audio'], {
            before: win => { Object.defineProperty(win, 'NativeShell', { get() { throw new Error('broken shell'); }, configurable: true }); }
        });
        check('0.14 start: one fix failing to start leaves the others running', w.AudioContext.prototype.__wcfHooked === true);
    });
    const timers = () => {
        const t = { started: 0 };
        t.before = win => {
            const si = win.setInterval.bind(win);
            win.setInterval = (fn, ms) => { t.started++; return si(fn, ms); };
        };
        return t;
    };
    test('set-up', async check => {
        const t = timers();
        const { w } = await setup(['stale-player', 'nowplaying-stop', 'wake-audio', 'native-subtitles', 'pause-key', 'bitrate-cap'], { before: t.before });
        await wait(300);
        check('0.13 timer: every fix on: no polling timer', t.started === 0);
        const events = jellyfinEvents(), jellyfinTrigger = events.trigger;
        w.Events = events;
        check('0.13 timer: jellyfin-web setting window.Events guards it at once', stopGuarded(w.Events, jellyfinTrigger));
    });
    test('set-up', async check => {
        // Another script wrapping shared functions before the fixes do, and marking its wrappers: as DogEar marks its
        // playbackManager.seekMs (__abpChapters, read from whatever function is on top) and its Events.trigger
        // (__dogearStop, so it never wraps twice). The fixes' wrappers on top keep those marks, and still call it.
        const events = jellyfinEvents(), calls = [];
        const pm = fakePm({ seekMs() {}, seek() {}, stop() {} });
        const shell = { updateMediaSession() {}, hideMediaSession() {} };
        let shared, marked;
        const { w } = await setup(['app-notification', 'nowplaying-stop', 'stream-stop', 'stream-position', 'wake-audio'], { before: win => {
            win.NativeInterface = {};
            shared = [[events, 'trigger'], [pm, 'seekMs'], [pm, 'seek'], [pm, 'stop'], [shell, 'updateMediaSession'], [shell, 'hideMediaSession'],
                [win.AudioContext.prototype, 'createMediaElementSource']];
            marked = shared.map(([obj, name]) => {
                const inner = obj[name];
                obj[name] = function () { calls.push(name); return inner.apply(this, arguments); };
                obj[name].__otherMark = true;
                obj[name].__otherInner = inner; // what it wrapped, for taking its wrapper off: not a mark
                return obj[name];
            });
            win.Events = events;
            win.NativeShell = shell;
            win.NavigationHelper = { playbackManager: pm };
        } });
        await wait(50);
        const now = shared.map(([obj, name]) => obj[name]), names = shared.map(([, name]) => name);
        check('wrappers: every one of those shared functions wrapped by a fix, on top of the other script\'s', now.every((f, i) => f !== marked[i]),
            names.filter((n, i) => now[i] === marked[i]).join());
        check('wrappers: ...and each keeps the other script\'s mark', now.every(f => f.__otherMark === true), names.filter((n, i) => now[i].__otherMark !== true).join());
        check('wrappers: ...but not the function it keeps on its wrapper (taking that wrapper off mustn\'t take the fix\'s with it)', now.every(f => !Object.prototype.hasOwnProperty.call(f, '__otherInner')),
            names.filter((n, i) => Object.prototype.hasOwnProperty.call(now[i], '__otherInner')).join());
        events.trigger({}, 'nothing', []);
        pm.seekMs(1000);
        pm.seek(1000);
        pm.stop();
        shell.updateMediaSession({ action: 'timeupdate' });
        shell.hideMediaSession();
        check('wrappers: ...and still calls it', names.slice(0, 6).every(n => calls.indexOf(n) >= 0), calls.join()); // (not an AudioContext's: no element)
    });
    test('set-up', async check => {
        // A marked wrapper that throws when asked for a mark it hasn't (a Proxy's trap): the fix's wrapper on top keeps
        // its marks all the same, the count of WCF's wrappers read after them.
        const events = jellyfinEvents(), inner = events.trigger;
        const marked = function () { return inner.apply(this, arguments); };
        marked.__otherMark = true;
        const strict = new Proxy(marked, { get: (f, key) => {
            if (typeof key === 'string' && key.indexOf('__') === 0 && !Object.prototype.hasOwnProperty.call(f, key)) {
                throw new Error('no ' + key);
            }
            return f[key];
        } });
        events.trigger = strict;
        const { w } = await setup(['nowplaying-stop', 'stream-stop'], { before: win => { win.Events = events; } });
        await wait(50);
        check('wrappers: a wrapper that throws at an unknown mark: still wrapped, its mark kept', w.Events.trigger !== strict && w.Events.trigger.__otherMark === true && w.Events.trigger.__wcfWraps === 1,
            String(w.Events.trigger.__otherMark) + ' ' + w.Events.trigger.__wcfWraps);
    });
    test('set-up', async check => {
        // chainMethod alone, taken from the script with keepMarks: which chain a fix's step joins. An object that
        // inherits a chained method (a player's play from its class) gets a chain of its own over it, the class's
        // other objects left as they are. A wrapper another script put over the script's answers for its chain (a
        // Proxy reads through to it, a copy of its properties carries it): the next fix wraps over that wrapper, as
        // stacked wrappers did, not inside the chain under it; nor in another method's chain, its wrapper copied to the
        // method this fix steps into. A mark of the same name another script fixed on its wrapper stops nothing.
        const source = name => {
            const start = SCRIPT.indexOf('\n    function ' + name + '(');
            return SCRIPT.slice(start, SCRIPT.indexOf('\n    }\n', start) + 6);
        };
        const chainMethod = new Function('"use strict";' + source('keepMarks') + source('chainMethod') + 'return chainMethod;')();
        const runs = [];
        const link = id => method => function () { runs.push(id); return method.apply(this, arguments); };
        const Player = function () {};
        Player.prototype.play = function () { runs.push('jellyfin'); };
        chainMethod(Player.prototype, 'play', link('every player'));
        const one = new Player(), two = new Player();
        chainMethod(one, 'play', link('this one'));
        one.play();
        two.play();
        check('chain: an object inheriting a chained method: a chain of its own over it, the others left as they are', runs.join() === 'this one,every player,jellyfin,every player,jellyfin' &&
            Object.prototype.hasOwnProperty.call(one, 'play') && !Object.prototype.hasOwnProperty.call(two, 'play') && one.play.__wcfWraps === 2, runs.join() + ' ' + one.play.__wcfWraps);
        const over = (label, cover) => {
            runs.length = 0;
            const pm = { stop() { runs.push('jellyfin'); } };
            chainMethod(pm, 'stop', link('first'));
            const ours = pm.stop, other = cover(ours);
            pm.stop = other;
            chainMethod(pm, 'stop', link('second'), '__wcfSecond');
            pm.stop();
            check('chain: another script\'s wrapper over the script\'s (' + label + '): the next fix wraps over it, as stacked wrappers did', pm.stop !== other &&
                runs.join() === 'second,other,first,jellyfin' && pm.stop.__wcfSecond === true && !Object.prototype.hasOwnProperty.call(ours, '__wcfSecond'), runs.join());
        };
        over('a Proxy', ours => new Proxy(ours, { apply: (f, self, args) => { runs.push('other'); return Reflect.apply(f, self, args); } }));
        over('a copy of its properties', ours => {
            const copy = function () { runs.push('other'); return ours.apply(this, arguments); };
            Object.getOwnPropertyNames(ours).filter(key => key.indexOf('__') === 0).forEach(key => Object.defineProperty(copy, key, Object.getOwnPropertyDescriptor(ours, key)));
            return copy;
        });
        runs.length = 0;
        const shell = { show() { runs.push('show'); } };
        chainMethod(shell, 'show', link('show fix'));
        shell.alias = shell.show;
        chainMethod(shell, 'alias', link('alias fix'));
        shell.show();
        check('chain: another method\'s wrapper copied to the one a fix steps into: its own chain, the other method\'s left as it was', runs.join() === 'show fix,show' && shell.alias !== shell.show, runs.join());
        const storage = { getItem() { return 'saved'; } };
        Object.defineProperty(storage.getItem, '__wcfSubtitles', { value: true, enumerable: true });
        let stepped;
        try {
            stepped = chainMethod(storage, 'getItem', method => function () { return method.apply(this, arguments) + ', read'; }, '__wcfSubtitles');
        } catch (e) {
            stepped = e.message;
        }
        check('chain: a mark of the same name, fixed on another script\'s wrapper: the fix steps in all the same', stepped === true && storage.getItem() === 'saved, read' && storage.getItem.__wcfSubtitles === true, String(stepped));
    });
    test('set-up', async check => {
        // The wrapper guard. A function the script wraps is wrapped once, however many fixes step into it (through the
        // shared hooks: chainMethod, and beforeMethod, afterMethod and onPlay on it, onTrigger, wrapFetch, onXhrOpen),
        // and the script's wraps are listed here with the fixes each call runs through (a chain's links; 1 for a
        // wrapper with its own table of handlers): a new wrap, or a fix joining a chain (not a table), changes the
        // list, and is added to it on purpose. A function jellyfin-web calls often runs through one link at most. Every
        // fix on, in the Android app, in Chrome on a computer and in Jellyfin Desktop (each has fixes of its own),
        // playbackManager found and a video player started; not listed: what a fix wraps on objects that come later
        // (the query cache, the SDK, the cast and audio players, a plugin), or on a player only at a reload or a move.
        // The count of wraps is of the script's wrappers stacked together: one put on another script's wrapper counts
        // from 1 (the count isn't a mark, so that wrapper doesn't carry it).
        const all = SCRIPT_FIXES;
        const wrapsOf = (label, obj) => Object.getOwnPropertyNames(obj).map(name => {
            const d = Object.getOwnPropertyDescriptor(obj, name), f = d.get || d.value;
            return typeof f === 'function' && f.__wcfWraps ? [label + '.' + name, f.__wcfWraps, f.__wcfChain ? f.__wcfChain.links : 1] : null;
        }).filter(Boolean);
        // The page's own properties and every interface's prototype, then jellyfin-web's objects.
        const prototypes = w => Object.getOwnPropertyNames(w).map(name => {
            const d = Object.getOwnPropertyDescriptor(w, name);
            return typeof d.value === 'function' && d.value.prototype && !d.value.__wcfWraps ? [name, d.value.prototype] : null;
        }).filter(Boolean);
        // playbackManager and the app's NativeShell with every method the script names on them (pm.<name>, shell.<name>,
        // a method hooked by name, or each name of a list hooked in turn, written in place or kept in a var): a fix
        // hooks only a method that is there, so one missing here would leave its wraps out of the list.
        const quoted = list => (list.match(/'\w+'/g) || []).map(s => s.slice(1, -1));
        const namedOn = obj => [...new Set([
            ...[...SCRIPT.matchAll(new RegExp('\\b' + obj + '\\.([a-z]\\w*)', 'g'))].map(m => m[1]),
            ...[...SCRIPT.matchAll(new RegExp('\\b(?:before|after|chain)Method\\(' + obj + ", '(\\w+)'", 'g'))].map(m => m[1]),
            ...[...SCRIPT.matchAll(new RegExp('(\\[[^\\]]*\\]|\\b[A-Z_]+)\\.forEach\\(function \\(name\\) \\{\\s*(?:before|after|chain)Method\\(' + obj + ', name', 'g'))]
                .flatMap(m => quoted(m[1][0] === '[' ? m[1] : (SCRIPT.match(new RegExp('var ' + m[1] + ' = (\\[[^\\]]*\\])')) || ['', ''])[1]))
        ])];
        const pmNames = namedOn('pm'), shellNames = namedOn('shell');
        const methods = names => Object.fromEntries(names.map(n => [n, n === 'getPlayers' ? () => [] : () => {}]));
        const page = async (ua, app, desktop) => {
            const events = jellyfinEvents(), pm = fakePm(methods(pmNames.filter(n => !(n in fakePm())))), shell = methods(shellNames);
            pm._playQueueManager = methods(['getPlaylist', 'getRepeatMode', 'setRepeatMode', 'setPlaylist']); // its queue (repeat-mode)
            const { w } = await setup(all, { events, ua, app: app && pm, before: win => {
                win.fetch = () => Promise.resolve({ ok: true, status: 200 });
                if (app) {
                    win.NativeShell = shell;
                    // Chrome on Android's link speed, which bitrate-cap's hooks wait for
                    win.NetworkInformation = class NetworkInformation { get downlinkMax() { return 100; } };
                }
                if (desktop) {
                    win.jmpInfo = { settings: {} };
                }
            } });
            events.on(pm, 'playbackstart', () => {}); // in a browser, how the script finds playbackManager
            await wait(50);
            // jellyfin-web's video player, registered, then starting an item: what the fixes step into on a player (its
            // methods its class's, as jellyfin-web's players are: each fix's step goes on the player, not the class).
            const playerClass = methods(['play', 'stop', 'currentTime', 'getDeviceProfile', 'getPlaybackRate', 'setPlaybackRate']);
            const video = Object.assign(Object.create(playerClass), htmlVideoPlayer());
            events.trigger({}, 'registered', [video]);
            events.trigger(pm, 'playbackstart', [video]);
            await wait(20);
            return [['window', w]].concat(prototypes(w), [['Events', events], ['playbackManager', pm], ['playQueueManager', pm._playQueueManager], ['NativeShell', shell], ['player', video], ['playerClass', playerClass]])
                .flatMap(([label, obj]) => wrapsOf(label, obj));
        };
        const pages = await Promise.all([page(UA.webview, true), page(UA.chrome, false), page(UA.chrome, false, true)]);
        const twice = pages.flat().filter(([, wraps]) => wraps !== 1).map(([name, wraps]) => name + ':' + wraps);
        check('wrapper guard: each function wrapped once', !twice.length, twice.join());
        const hot = ['Events.trigger', 'window.fetch', 'XMLHttpRequest.open', 'XMLHttpRequest.responseText', 'Storage.getItem', 'Storage.setItem', 'HTMLMediaElement.play'];
        const crowded = pages.flat().filter(([name, , links]) => hot.indexOf(name) >= 0 && links !== 1).map(([name, , links]) => name + ':' + links);
        check('wrapper guard: a function jellyfin-web calls often runs through one link at most (a table of handlers is one)', !crowded.length, crowded.join());
        const [android, chrome, desktop] = pages.map(wraps => wraps.map(([name, , links]) => name + ':' + links).join());
        const common = 'XMLHttpRequest.open:1,XMLHttpRequest.responseText:1';
        const player = 'player.play:6,player.getDeviceProfile:1';
        const pmStreams = 'playbackManager.setMaxStreamingBitrate:1,playbackManager.setAudioStreamIndex:1,playbackManager.setSubtitleStreamIndex:1,playbackManager.setCurrentPlaylistItem:3,playbackManager.pause:1,playbackManager.unpause:1,playQueueManager.setPlaylist:1';
        check('wrapper guard: the Android app: what the script wraps', android === ['window.fetch:1,AudioContext.createMediaElementSource:1,NetworkInformation.downlinkMax:1,HTMLMediaElement.play:1', common,
            'Storage.setItem:1,Events.trigger:1,playbackManager.play:5,playbackManager.stop:3,playbackManager.playPause:1,playbackManager.nextTrack:3,playbackManager.seekMs:1,playbackManager.seek:1,playbackManager.previousTrack:3', pmStreams,
            'NativeShell.enableFullscreen:1,NativeShell.disableFullscreen:1,NativeShell.updateMediaSession:1,NativeShell.hideMediaSession:1', player].join(), android);
        const browser = pmMethods => ['window.fetch:1,AudioContext.createMediaElementSource:1', common, 'Storage.getItem:1,Events.trigger:1', pmMethods, pmStreams, player].join();
        check('wrapper guard: Chrome on a computer: what the script wraps', chrome === browser('playbackManager.play:4,playbackManager.stop:3,playbackManager.playPause:1,playbackManager.nextTrack:3,playbackManager.seek:1,playbackManager.previousTrack:3'), chrome);
        check('wrapper guard: Jellyfin Desktop: what the script wraps', desktop === browser('playbackManager.play:4,playbackManager.stop:3,playbackManager.playPause:1,playbackManager.nextTrack:4,playbackManager.seek:1,playbackManager.previousTrack:4'), desktop);
    });
    test('set-up', async check => {
        // Every section shares the script's one scope, where a second function of the same name silently replaces the
        // first, the earlier fix then calling the later one's (audio-route's first draft did that to stale-player's).
        const names = [...SCRIPT.matchAll(/^ {4}(?:function (\w+)|var (\w+)\b)/gm)].map(m => m[1] || m[2]);
        const twice = names.filter((n, i) => names.indexOf(n) !== i);
        check('scope: no function or variable declared twice in the script\'s scope', names.length > 100 && !twice.length, twice.join());
    });
    test('set-up', async check => {
        // This file follows the catalogue (Fixes.cs), whose order the server tests hold fixes.js and the settings page to:
        // set-up, the reports, then a section per fix in that order, playing-favorite's (on the server, no section in
        // fixes.js) included. Two fixes that landed the same day once put early-tracks' tests ahead of next-stop's.
        const catalogue = [...fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.WebClientFixes/Fixes.cs'), 'utf8').matchAll(/new FixInfo\("([^"]+)"/g)].map(m => m[1]);
        const groups = tests.map(t => t.name.replace(/ \d+$/, '')).filter((g, i, all) => g !== all[i - 1]);
        const expected = ['set-up', 'reports'].concat(catalogue.filter(id => groups.includes(id)));
        check('tests: set-up, the reports, then each fix\'s blocks together, in the catalogue\'s order', catalogue.length > 40 && groups.join() === expected.join(), groups.join());
        // The shared start-up check (tools/live-start.js) turns every fix on through tools/live-start-init.js, an
        // --init-module whose arg reads the fixes from fixes.js; moduleScript is how the tool turns it into the page's script.
        const initFile = path.join(__dirname, '../../tools/live-start-init.js');
        const initFixes = require(initFile).arg(), initScript = require('../../../tools/live-start.js').moduleScript(initFile);
        const withSection = catalogue.filter(id => SCRIPT.includes("FIXES['" + id + "'] = ")); // another way to find them
        check('start-up check: tools/live-start-init.js finds every fix in fixes.js', withSection.length > 40 && SCRIPT_FIXES.join() === withSection.join() && (process.env.WCF_SCRIPT || initFixes.join() === SCRIPT_FIXES.join()), initFixes.join());
        // A fix whose installer throws, or a hook that fails, is caught by the script, which carries on without it: it
        // lists it in W.failed, and the set-up fails the run on it (the run would time the script without that fix).
        const broken = await setup(['letter-bar'], { before: w => {
            const create = w.document.createElement.bind(w.document);
            w.document.createElement = tag => { if (tag === 'style') { throw new Error('no style'); } return create(tag); };
        } });
        check('start-up check: a fix that could not start is listed in __webClientFixes.failed', broken.w.__webClientFixes.failed.join() === 'letter-bar could not start: no style', broken.w.__webClientFixes.failed.join());
        // A hook on an object found later (here the app's playbackManager, frozen, so wrapping its play throws).
        const frozen = Object.freeze({ play() {}, getCurrentPlayer() { return null; }, getPlayerState() { return {}; } });
        const hookless = await setup(['stale-player'], { app: frozen });
        await wait(10);
        const hookFailed = hookless.w.__webClientFixes.failed;
        check('start-up check: a hook that threw is listed in __webClientFixes.failed', hookFailed.length > 0 && hookFailed.every(text => /^could not hook playbackManager: /.test(text)), hookFailed.join(' | '));
        // Every hook names what it hooks: jellyfin-web setting window.Events, here to an object that throws when read.
        const eventsBroken = await setup(['keep-sign-in'], { after: w => { w.Events = new Proxy({}, { get() { throw new Error('no events'); } }); } });
        const eventsFailed = eventsBroken.w.__webClientFixes.failed;
        check('start-up check: a hook on a global jellyfin-web sets is listed in __webClientFixes.failed too', eventsFailed.some(text => /^could not hook window\.Events: no events$/.test(text)), eventsFailed.join(' | '));
        // A hook that fails at every call (here at each request opened, on a request the fix can't mark) says so once, in
        // the console as in the list, rather than at every request for as long as the page is open, and a different
        // failure after it is still listed.
        const said = [];
        const everyCall = await setup(['dashboard-pages', 'keep-sign-in'], { before: w => { w.console.info = text => said.push(text); } });
        for (let i = 0; i < 30; i++) {
            const xhr = Object.freeze(new everyCall.w.XMLHttpRequest());
            try { xhr.open('GET', 'http://srv/web/x' + i); } catch (e) { /* open itself, on a frozen request */ }
        }
        everyCall.w.Events = new Proxy({}, { get() { throw new Error('no events'); } });
        const requestLines = said.filter(text => text.includes('could not hook a request'));
        const everyFailed = everyCall.w.__webClientFixes.failed;
        check('start-up check: a hook failing at every call is listed and logged once, and another failure after it still listed', everyFailed.filter(text => text.startsWith('could not hook a request')).length === 1 && requestLines.length === 1
            && everyFailed.includes('could not hook window.Events: no events'), everyFailed.length + ' listed, ' + requestLines.length + ' logged: ' + everyFailed.join(' | '));

        // A request opened with a method that can't be turned into text: open() fails, the caller's error, not listed.
        const badOpen = await setup(['dashboard-pages']);
        const badThrew = throws(() => new badOpen.w.XMLHttpRequest().open({ toString() { throw new Error('bad method'); } }, 'http://srv/web/x'));
        check('start-up check: a request opened with a method that can\'t be read: open() fails as it would, nothing listed', badThrew && badOpen.w.__webClientFixes.failed.length === 0, badThrew + ' ' + badOpen.w.__webClientFixes.failed.join(' | '));

        const initErrors = failed => {
            const dom = new JSDOM('<!doctype html><body>', { runScripts: 'outside-only' }), w = dom.window, errors = [];
            w.addEventListener('error', e => { errors.push(e.message); e.preventDefault(); });
            w.eval(initScript);
            w.__webClientFixes = { fixes: Object.fromEntries(initFixes.map(id => [id, true])), failed, startMs: 1 };
            w.dispatchEvent(new w.Event('load'));
            dom.window.close();
            return errors.join(' | ');
        };
        const threw = initErrors(['next-stop could not start: x', 'could not hook playbackManager: y']), clean = initErrors([]);
        check('start-up check: the set-up fails the run when something failed at the start, and not otherwise', /failed at load: next-stop could not start: x; could not hook playbackManager: y$/.test(threw) && clean === '', threw + ' / ' + clean);
    });

    // ================================================================ telling the server: after the sign-in, with a count (0.11)
    test('reports', async check => {
        // Reports wait for the sign-in.
        const { w, posts } = await setup(['wake-audio'], { apiClient: false });
        const ctx = new w.AudioContext(), a = addMedia(w, 'audio');
        a.className = 'mediaPlayerAudio hide';
        ctx.createMediaElementSource(a);
        ctx.state = 'suspended';
        a.dispatchEvent(new w.Event('play'));
        await wait(50);
        check('report: none before Jellyfin has signed in', posts.length === 0 && appliedCount(w, 'wake-audio') === 1);
        const later = [];
        w.ApiClient = { accessToken: () => 't', getUrl: p => p, ajax(r) { later.push(JSON.parse(r.data)); return Promise.resolve(); } };
        await wait(2200);
        check('report: sent once signed in', later.length === 1 && later[0].length === 1 && later[0][0].Fix === 'wake-audio' && /play \(was suspended\)/.test(later[0][0].Detail));
    });
    test('reports', async check => {
        // The minute-long report timers noted, to check the fix's wait.
        const pm = buggyPm();
        const timers = [];
        const { w, posts } = await setup(['stale-player', 'wake-audio'], {
            before: win => {
                win.NativeInterface = {};
                win.NavigationHelper = { playbackManager: pm };
                noteTimers(win, timers, ms => ms > 30000);
            }
        });
        await wait(300);
        for (let i = 0; i < 3; i++) {
            pm._loaded = false; // the leftover again
            await pm.play({ ids: ['x' + i] }); // each play settled before the next (one under way holds the clearing back)
        }
        // Another fix stepping in that minute: in the same report.
        const ctx = new w.AudioContext(), a = addMedia(w, 'audio');
        a.className = 'mediaPlayerAudio hide';
        ctx.createMediaElementSource(a);
        ctx.state = 'suspended';
        a.dispatchEvent(new w.Event('play'));
        await wait(50);
        const counts = () => posts.map(p => p.body.map(r => r.Fix + ':' + r.Count).join('+')).join();
        check('count: the first step is reported at once, as 1', posts.length === 1 && counts() === 'stale-player:1', counts());
        check('count: the next steps that minute, of every fix, wait for one report at its end', timers.length === 1 && pending(timers).length === 1 && timers[0].ms <= 60000 && timers[0].ms > 59000, JSON.stringify(timers));
        await runNext(timers);
        await wait(50);
        check('count: ...one request, which carries both fixes, each with its count and latest detail', counts() === 'stale-player:1,stale-player:2+wake-audio:1' && /before play/.test(posts[1].body[0].Detail) &&
            /play \(was suspended\)/.test(posts[1].body[1].Detail) && appliedCount(w, 'stale-player') === 3, counts());
        check('count: nothing left to report: no further timer', timers.length === 1 && !pending(timers).length, JSON.stringify(timers));
    });
    test('reports', async check => {
        // A report waits for the sign-in however long that takes (a fix stepping in on the sign-in page).
        const { w } = await setup(['wake-audio'], { apiClient: false });
        const looks = [];
        noteTimers(w, looks, ms => ms >= 1000);
        const ctx = new w.AudioContext(), a = addMedia(w, 'audio');
        a.className = 'mediaPlayerAudio hide';
        ctx.createMediaElementSource(a);
        ctx.state = 'suspended';
        a.dispatchEvent(new w.Event('play'));
        await wait(90000); // a minute and a half without a sign-in
        const waiting = pending(looks).length, looked = looks.length;
        const sent = [];
        w.ApiClient = { accessToken: () => 't', getUrl: p => p, ajax(r) { sent.push(JSON.parse(r.data)); return Promise.resolve(); } };
        await wait(2100);
        check('report: still waiting after a minute and a half without a sign-in, one look at a time; sent once signed in, no look left', waiting === 1 && looked > 40 && sent.length === 1 && sent[0].length === 1 && sent[0][0].Fix === 'wake-audio' && sent[0][0].Count === 1 && !pending(looks).length,
            `${waiting} ${looked} ${pending(looks).length} ${JSON.stringify(sent)}`);
    });
    function failingServer(fixes) {
        const pm = buggyPm(), timers = [], sent = [];
        const t = { pm, timers, sent, answer: () => Promise.resolve() };
        t.ready = setup(fixes, {
            apiClient: false,
            before: win => {
                win.NativeInterface = {};
                win.NavigationHelper = { playbackManager: pm };
                win.ApiClient = { accessToken: () => 't', getUrl: p => p, ajax(r) { sent.push({ url: r.url, body: JSON.parse(r.data) }); return t.answer(); } };
                noteTimers(win, timers, ms => ms > 30000);
            }
        });
        t.step = async id => { pm._loaded = false; await pm.play({ ids: [id] }); await wait(50); };
        t.applied = () => reported(sent).map(r => r.Count);
        return t;
    }
    test('reports', async check => {
        // The server not taking a report (restarting: 503): its count goes with the next report, a minute later.
        const t = failingServer(['stale-player']);
        const { w } = await t.ready;
        await wait(300);
        t.answer = () => Promise.reject({ status: 503 });
        await t.step('a');
        const resent = t.applied().join() === '1' && pending(t.timers).length === 1;
        await t.step('b');
        t.answer = () => Promise.resolve();
        await runNext(t.timers);
        await wait(50);
        check('report: not taken (503): sent again a minute later, with what stepped in since', resent && t.applied().join() === '1,2' && !pending(t.timers).length, t.applied().join() + ' ' + JSON.stringify(t.timers));
        // Refused (400: a fix this server doesn't know): final.
        t.answer = () => Promise.reject({ status: 400 });
        await t.step('c');
        await runNext(t.timers);
        await wait(50);
        check('report: refused (400): not sent again', t.applied().join() === '1,2,1' && !pending(t.timers).length, t.applied().join() + ' ' + JSON.stringify(t.timers));
    });
    test('reports', async check => {
        // The page hidden (another app, the screen off, a tab closing) while steps wait for their minute: sent then.
        const t = failingServer(['stale-player']);
        const { w } = await t.ready;
        await wait(300);
        await t.step('a');
        await t.step('b');
        const waited = t.applied().join() === '1' && pending(t.timers).length === 1;
        const hide = hidden => { Object.defineProperty(w.document, 'hidden', { value: hidden, configurable: true }); w.document.dispatchEvent(new w.Event('visibilitychange')); };
        hide(true);
        await wait(50);
        check('report: the page hidden while a step waits for its minute: sent then', waited && t.applied().join() === '1,1', t.applied().join());
        await t.step('c'); // still hidden: audio playing in the background, say
        check('report: ...a step while hidden waits for its minute again', t.applied().join() === '1,1' && t.timers.length === 2 && pending(t.timers).length === 1, t.applied().join() + ' ' + JSON.stringify(t.timers));
        hide(false);
        await wait(50);
        const shown = t.applied().join() === '1,1';
        hide(true);
        await wait(50);
        check('report: ...and goes when the page is next hidden, not when it comes back', shown && t.applied().join() === '1,1,1', t.applied().join());
    });
    test('reports', async check => {
        // The page hidden while a report is on its way, a step waiting behind it: that step goes as the report is
        // answered, not a minute later (Android may have stopped the app by then).
        const t = failingServer(['stale-player']);
        const { w } = await t.ready;
        await wait(300);
        let answer = null;
        t.answer = () => new Promise(resolve => { answer = resolve; });
        await t.step('a'); // sent at once, its answer held
        await t.step('b'); // waits behind it
        Object.defineProperty(w.document, 'hidden', { value: true, configurable: true });
        w.document.dispatchEvent(new w.Event('visibilitychange'));
        t.answer = () => Promise.resolve();
        answer();
        await wait(50);
        check('report: the page hidden while a report is on its way: what waits behind it goes as that one is answered', t.applied().join() === '1,1' && !t.timers.length, t.applied().join() + ' ' + JSON.stringify(t.timers));
    });
    test('reports', async check => {
        // Hidden and back again before the report on its way is answered: what waits behind it keeps its minute.
        const t = failingServer(['stale-player']);
        const { w } = await t.ready;
        await wait(300);
        let answer = null;
        t.answer = () => new Promise(resolve => { answer = resolve; });
        await t.step('a');
        await t.step('b');
        const hide = hidden => { Object.defineProperty(w.document, 'hidden', { value: hidden, configurable: true }); w.document.dispatchEvent(new w.Event('visibilitychange')); };
        hide(true);
        hide(false);
        t.answer = () => Promise.resolve();
        answer();
        await wait(50);
        check('report: hidden and shown again while a report is on its way: what waits behind it waits for its minute', t.applied().join() === '1' && pending(t.timers).length === 1, t.applied().join() + ' ' + JSON.stringify(t.timers));
    });
    test('reports', async check => {
        // A report held until a late sign-in: the next minute counts from its answer, so what stepped in while it waited
        // goes a minute later, not straight after it.
        const t = failingServer(['stale-player']);
        let token = null;
        const { w } = await t.ready;
        w.ApiClient.accessToken = () => token;
        await wait(300);
        await t.step('a'); // on the sign-in page
        await wait(60000);
        await t.step('b');
        await wait(240000);
        token = 't'; // signed in five minutes later
        await wait(2100); // the next look for the sign-in
        const next = pending(t.timers);
        check('report: held until a late sign-in: sent then, and what stepped in meanwhile a minute after it (the one minute timer set)', t.applied().join() === '1' && t.timers.length === 1 && next.length === 1 && next[0].ms > 59000 && next[0].ms <= 60000,
            t.applied().join() + ' ' + JSON.stringify(t.timers));
    });
    test('reports', async check => {
        // The clock set back after a report (a TV's clock put right): the next report waits a minute at most.
        const t = failingServer(['stale-player']);
        const { w } = await t.ready;
        let offset = 0;
        shiftClock(w, () => offset);
        await wait(300);
        offset = 3 * 3600000;
        await t.step('a');
        offset = 0;
        await t.step('b');
        check('report: the clock set back three hours after a report: the next waits a minute, not three hours', t.applied().join() === '1' && pending(t.timers).length === 1 && t.timers[0].ms <= 60000,
            t.applied().join() + ' ' + JSON.stringify(t.timers));
    });
    test('reports', async check => {
        // Checking, the server out of reach (a network error): the check's result is sent again a minute later.
        const t = failingServer('f=&c=stale-player');
        const { w } = await t.ready;
        await wait(300);
        t.answer = () => Promise.reject(new TypeError('Failed to fetch'));
        await t.step('a');
        const checked = () => t.sent.filter(x => /Checked$/.test(x.url)).map(x => x.body.Result);
        const first = checked().join() === 'bug' && pending(t.timers).some(h => h.ms === 60000);
        t.answer = () => Promise.resolve();
        await runAll(t.timers);
        await wait(50);
        check('report: a check\'s result not taken: sent again a minute later, then no more', first && checked().join() === 'bug,bug' && t.applied().join() === '1,1' && !pending(t.timers).length, checked().join() + ' ' + t.applied().join() + ' ' + JSON.stringify(t.timers));
    });

    // ================================================================ stale-player (#8900)
    // The Android app's page (jellyfinPlayback, opts.app): jellyfin-web 12.4's playbackManager with Jellyfin's audio and
    // video players and the app's own (ExoPlayer: it takes a video played full screen, and never becomes current). A song
    // plays in the audio player (song); a film then goes to the app's player (film), for which playbackManager stops the
    // audio player and leaves it current with nothing loaded: the leftover. Every later play fails on it (failed():
    // those plays). The app hands out its playbackManager once its plugins have loaded (hand: NavigationHelper). No
    // component subscribes to playbackManager here, so that the fix has it only once it is handed out.
    // opts.leftover false: no leftover made first; opts.found false: not handed out (the test does it); opts.browser: no
    // Android app, the third player another plugin's; opts.other: the songs play in another plugin's audio player;
    // opts.web: the app set to Jellyfin's web player (no player of its own); opts.noFade: the audio player stops at once
    // (as a TV's does), where a test times the stop itself.
    // videoLeftover(): Jellyfin's video player left the same way (a film it plays in the page, then one the app's player
    // takes), which the fix, switched on, doesn't let go at its stop. current(): the current player's id and item.
    async function staleApp(fixes, opts = {}) {
        let other = null;
        const t = await jellyfinPlayback(fixes, {
            app: !opts.browser, unseen: !opts.browser, before: opts.before, pm: opts.pm, tv: opts.noFade,
            players: p => {
                other = Object.assign(p.another('otherplayer'), { canPlayItem: () => !!opts.other });
                return [other, p.audio, p.video].concat(opts.web ? [] : [p.exo]);
            }
        });
        const { pm, w } = t, ownPlay = pm.play;
        // A play that reaches onPlaybackChanging with no timer after play(), as 12.4 does when its bitrate test answers
        // from its cache (bitrateTest.ts v12.4 204-209): the fake's round trip there is held and answered within the
        // turn, so that a leftover cleared, or looked at, later than play() itself is seen. A song must get there within
        // the turn (the release throws if not); a film may ask the server first. Its answer: { playing }, the play's
        // promise, once the round trip is answered.
        const playNow = async o => {
            pm.hold('precheck');
            const playing = pm.play(o);
            playing.catch(() => {});
            await turns();
            pm.unhold('precheck');
            const first = o.items && o.items[0];
            if ((first && first.MediaType === 'Audio') || pm.held('precheck')) { pm.release('precheck'); }
            return { playing };
        };
        // such a play, until its start is reported
        const start = async o => { const before = t.starts(); await playNow(o); await t.started(before); };
        const song = id => start({ items: [songItem(id)] });
        const film = async id => {
            const before = t.exo.played.length;
            pm.play({ items: [filmItem(id)] }).catch(() => {});
            await until(() => t.exo.played.length > before, 30000);
            await settle();
        };
        const videoLeftover = async () => { await start({ items: [filmItem('paged')], fullscreen: false }); await film('film2'); };
        // afterStop: the current player once every listener has heard a stop; changing: onPlaybackChanging's stops heard.
        // A run asks for it once playbackManager is handed out: a subscriber before that would hand it to the fix.
        t.changing = 0;
        const watchStops = () => w.Events.on(pm, 'playbackstop', (e, info) => {
            if (info.nextItem) { t.changing++; }
            w.queueMicrotask(() => { t.afterStop = pm._currentPlayer; });
        });
        const current = () => { const p = pm._currentPlayer, item = p && pm.currentItem(p); return p ? `${p.id}/${item ? item.Id : '-'}` : 'none'; };
        if (opts.leftover !== false) {
            await song('song1');
            await film('film1');
        }
        if (opts.found !== false && !opts.browser) { t.hand(); }
        return Object.assign(t, { other, ownPlay, playNow, song, videoLeftover, watchStops, current, failed: () => pm.failedPlays.length, count: () => appliedCount(w, 'stale-player') });
    }
    // Runs one after another, so that no run's timers come between another's. Each run's page is closed as it ends
    // (its timers stop), so that what a check reads later is what the run left.
    const inTurn = async runs => { const done = []; for (const run of runs) { const t = await run(); t.w.close(); done.push(t); } return done; };
    test('stale-player', async check => {
        const t = await staleApp(['stale-player']), { w, posts } = t;
        check('stale: (Jellyfin: the audio player left current with nothing loaded once the app\'s player has the film)', t.current() === 'htmlaudioplayer/-' && t.exo.played.join() === 'film1' && t.count() === 0, t.current());
        await wait(300);
        await t.song('a');
        check('stale: leftover cleared before play, so it plays', t.current() === 'htmlaudioplayer/a' && t.failed() === 0, `${t.current()} ${t.failed()}`);
        check('stale: counted', t.count() === 1 && /before play \(Html Audio Player\)/.test(logDetail(w, 0)));
        await wait(50);
        check('stale: reported to the server', posts.length === 1 && reported(posts).length === 1 && reported(posts)[0].Fix === 'stale-player' && /before play/.test(JSON.stringify(reported(posts)[0])), JSON.stringify(reported(posts)));
        await t.videoLeftover(); // a leftover again
        const left = t.current();
        await t.song('b');
        await wait(50);
        check('stale: second repair within a minute not reported again', left === 'htmlvideoplayer/-' && t.current() === 'htmlaudioplayer/b' && t.count() === 2 && posts.length === 1, `${left} ${t.current()} ${t.count()} ${posts.length}`);
    });
    test('stale-player', async check => {
        const t = await staleApp(['stale-player'], { found: false });
        await wait(700);
        const before = t.current();
        t.hand(); // the app's native plugins load after this script
        await wait(4600);
        await until(() => t.pm._currentPlayer === null);
        check('stale: playbackManager handed out later is found; leftover cleared when idle', before === 'htmlaudioplayer/-' && t.pm._currentPlayer === null && t.count() === 1, before);
    });
    test('stale-player', async check => {
        const t = await staleApp(['stale-player'], { leftover: false, found: false });
        await t.song('song1');
        t.hand();
        await wait(4600);
        check('stale: a player with something loaded is left alone', t.current() === 'htmlaudioplayer/song1' && !t.count(), t.current());
        await t.song('song2');
        check('stale: ...and not let go before the next play either', t.current() === 'htmlaudioplayer/song2' && !t.count() && !t.failed(), `${t.current()} ${t.count()}`);
    });
    test('stale-player', async check => {
        const t = await staleApp(['stale-player'], { found: false });
        addMedia(t.w, 'audio');
        t.hand();
        await wait(4600);
        check('stale: not cleared while an element has media loaded', t.current() === 'htmlaudioplayer/-', t.current());
    });
    test('stale-player', async check => {
        // jellyfin-web empties the audio player's element at every stop (resetSrc: src = '', then the attribute removed),
        // and Chromium keeps the old address in currentSrc, with nothing loaded (networkState empty, or no source). That
        // element has nothing loaded, so the leftover is still cleared once idle; one that picked a <source> and holds it
        // (networkState idle or loading) has media loaded. The element is the audio player's own, as its stop left it.
        await Promise.all([[0, false], [3, false], [1, true], [2, true]].map(async ([networkState, loaded]) => {
            const t = await staleApp(['stale-player'], { found: false }), w = t.w;
            const el = w.document.querySelector('.mediaPlayerAudio');
            const emptied = !!el && !el.getAttribute('src') && el.paused;
            Object.defineProperty(el, 'currentSrc', { get: () => 'http://srv/Audio/x/universal', configurable: true });
            Object.defineProperty(el, 'networkState', { get: () => networkState, configurable: true });
            t.hand();
            await wait(4600);
            if (!loaded) { await until(() => t.pm._currentPlayer === null); }
            check(loaded ? 'stale: a <source> the element holds (networkState ' + networkState + ') is media loaded: not cleared'
                : 'stale: an element Jellyfin emptied, its old currentSrc kept (networkState ' + networkState + '): cleared once idle',
            emptied && (loaded ? t.current() === 'htmlaudioplayer/-' && !t.count()
                : t.pm._currentPlayer === null && /idle/.test(logDetail(w, 0))), emptied + ' ' + JSON.stringify(w.__webClientFixes.log));
        }));
    });
    test('stale-player', async check => {
        const t = await staleApp(['wake-audio']);
        await wait(500);
        check('stale switched off: playbackManager untouched', t.pm.play === t.ownPlay && t.current() === 'htmlaudioplayer/-', t.current());
    });
    test('stale-player', async check => {
        // A browser: playbackManager found through Events.on (shuffle-order wants it), but no Android app.
        const t = await staleApp(['stale-player', 'shuffle-order'], { browser: true }), { w, pm } = t;
        w.Events.on(pm, 'playbackstart', () => {});
        await wait(4600);
        check('stale: a browser (no Android app): its playbackManager is left as it is', w.__webClientFixes.found.playbackManager && pm.play.__wcfShuffle && t.current() === 'htmlaudioplayer/-' && !t.count(), t.current());
        await t.playNow({ items: [songItem('a')] });
        await wait(20);
        check('stale: ...not even cleared before play', t.failed() === 1 && t.current() === 'htmlaudioplayer/-' && !!pm.play.__wcfShuffle, `${t.failed()} ${t.current()}`);
    });
    test('stale-player', async check => {
        const t = await staleApp(['stale-player'], { found: false }), w = t.w;
        // Like the app's NavigationPlugin: window.NavigationHelper first, its playbackManager right after.
        const helper = {};
        w.NavigationHelper = helper;
        helper.playbackManager = t.pm;
        await wait(20);
        await t.song('a');
        check('0.13 stale: playbackManager set just after NavigationHelper is still hooked', t.current() === 'htmlaudioplayer/a' && t.failed() === 0, `${t.current()} ${t.failed()}`);
    });
    test('stale-player', async check => {
        const t = await staleApp(['stale-player'], { leftover: false }), w = t.w;
        // Something else in the page has media loaded while the looks that the plays and stops start come, so that each
        // ends with nothing cleared, and only the look at coming back in front is left to clear the leftover: by then
        // the last of them has run (15 s after the last play).
        const busy = addMedia(w, 'audio', { paused: true });
        await t.song('song1');
        await wait(4000);
        await t.videoLeftover(); // the app's video player took over: the leftover, while the page was hidden
        await wait(20000);
        busy.remove();
        await wait(5000);
        const left = t.current();
        Object.defineProperty(w.document, 'hidden', { value: false, configurable: true });
        w.document.dispatchEvent(new w.Event('visibilitychange'));
        const back = Date.now();
        await until(() => t.pm._currentPlayer === null, 30000);
        const took = Date.now() - back;
        check('0.13 stale: back in front: the leftover is cleared once idle 3 s', left === 'htmlvideoplayer/-' && t.pm._currentPlayer === null && /idle/.test(logDetail(w, 0)) && took >= 3400 && took < 6000, `${left} ${took} ${JSON.stringify(w.__webClientFixes.log)}`);
    });
    test('stale-player', async check => {
        // stale-player: in the app the leftover forms only after playbackManager's asynchronous bitrate detection, often
        // more than half a second after play(); playbackManager then announces the audio player's stop (nextMediaType
        // Video), and play()'s promise settles once the app's player has the video. Switched on, it is let go at that
        // stop; checking, the idle clean-up must still happen.
        // No fade here: the stop comes as the hold ends, 0.55 s after play(), so that the idle look (3.5 s after the stop)
        // comes before the check's own look (6.1 s after play()) on a slowed clock too.
        const run = async query => {
            const t = await staleApp(query, { leftover: false, noFade: true });
            await t.song('song1');
            t.watchStops();
            await wait(50);
            t.pm.hold('precheck');
            t.pm.play({ items: [filmItem('film')] }).catch(() => {});
            await wait(550);
            t.early = t.current(); // the song still there: nothing stopped yet
            t.pm.unhold('precheck');
            t.pm.release('precheck');
            await wait(5200);
            await until(() => t.pm._currentPlayer === null);
            return t;
        };
        const [on, checked] = await inTurn([() => run(['stale-player']), () => run('f=&c=stale-player')]);
        check('bug hunt: stale-player lets go of a leftover that forms more than half a second after play(), at its stop', on.early === 'htmlaudioplayer/song1' && on.afterStop === null && on.count() === 1 && /stopped for another player/.test(logDetail(on.w, 0)), on.early + ' ' + JSON.stringify(on.w.__webClientFixes.log));
        check('bug hunt: ...checking, cleared once idle', checked.afterStop === checked.audio && checked.pm._currentPlayer === null && /idle/.test(logDetail(checked.w, 0)), JSON.stringify(checked.w.__webClientFixes.log));
    });

    test('stale-player', async check => {
        // Another plugin's player left current with nothing loaded: that plugin's to let go, so it is neither cleared
        // before a play nor once idle.
        const t = await staleApp(['stale-player'], { other: true }), { w, posts } = t;
        const left = t.current();
        await wait(300);
        await t.playNow({ items: [songItem('a')] });
        await wait(20);
        check('stale: another plugin\'s player current with nothing loaded: not cleared before play (Jellyfin\'s play as it is)', left === 'otherplayer/-' && t.failed() === 1 && t.played().join() === 'song1' && t.current() === 'otherplayer/-' && !t.count(), `${left} ${t.failed()} ${t.played()}`);
        await wait(4300);
        check('stale: ...nor once idle, and nothing reported', t.current() === 'otherplayer/-' && !t.count() && !posts.length, JSON.stringify(w.__webClientFixes.log));
    });

    // Checking (c=) and watching (w=): a song playing (staleApp; opts.other: in another plugin's player), then play(args)
    // and 6.7 s. how: 'buggy', 12.4 as it is (the film goes to the app's player, the audio player left current with
    // nothing loaded); 'fixed', a Jellyfin that lets go of the stopped player before it announces the stop (a stand-in, on
    // Events.trigger before this script wraps it; opts.noStopEvent: and never announces that stop); 'webplayer', the app
    // set to Jellyfin's web player, which takes the film and becomes current.
    const staleRun = async (query, how, args, opts = {}) => {
        let t = null;
        t = await staleApp(query, {
            leftover: false, other: opts.other, web: how === 'webplayer', pm: { library: { film: filmItem('film') } },
            before: win => {
                if (how !== 'fixed') { return; }
                const trigger = win.Events.trigger;
                win.Events.trigger = function (obj, name, args) {
                    const info = args && args[0];
                    if (t && obj === t.pm && name === 'playbackstop' && info && info.nextMediaType === 'Video') {
                        t.pm._currentPlayer = null;
                        if (opts.noStopEvent) { return; }
                    }
                    trigger.apply(this, arguments);
                };
            }
        });
        await t.song('song1');
        await wait(300);
        await t.playNow(args);
        await until(() => t.exo.played.length || /\/(film|song2)$/.test(t.current()), 30000); // the play has landed
        await wait(6700);
        return t;
    };
    test('stale-player', async check => {
        const film = { items: [filmItem('film')] }, byIds = { ids: ['film'] };
        const runs = await inTurn([
            () => staleRun('f=&c=stale-player', 'fixed', film),
            () => staleRun('f=&c=stale-player', 'fixed', byIds),
            () => staleRun('f=&c=stale-player', 'fixed', byIds, { noStopEvent: true }),
            () => staleRun('f=&c=stale-player', 'fixed', { items: [songItem('song2')] }),
            () => staleRun('f=&c=stale-player', 'buggy', film),
            () => staleRun('f=&w=stale-player', 'buggy', film),
            () => staleRun('f=&w=stale-player', 'fixed', film),
            () => staleRun('f=stale-player', 'fixed', film),
            () => staleRun('f=&c=stale-player', 'webplayer', film)
        ]);
        const [byItem, byId, byIdNoEvent, audioToAudio, buggy, watchBuggy, watchFixed, plain, webPlayer] = runs;
        check('0.15 stale check: the app\'s web or external player becoming current tells nothing (review)', webPlayer.current() === 'htmlvideoplayer/film' && checks(webPlayer.posts).length === 0, webPlayer.current() + ' ' + checksOf(webPlayer));
        check('stale check: a video took over and the audio player let go: clean', byItem.current() === 'none' && byItem.exo.played.join() === 'film' && checksOf(byItem) === 'stale-player:clean' && /let go/.test(byItem.posts.find(p => p.body.Result).body.Detail), checksOf(byItem));
        check('stale check: played by id, playbackManager\'s stop event tells it was a video: clean', byId.exo.played.join() === 'film' && checksOf(byId) === 'stale-player:clean', checksOf(byId));
        check('stale check: played by id with nothing saying it was a video: nothing told', byIdNoEvent.exo.played.join() === 'film' && byIdNoEvent.current() === 'none' && checks(byIdNoEvent.posts).length === 0, checksOf(byIdNoEvent));
        check('stale check: audio after audio isn\'t the situation: nothing told', audioToAudio.current() === 'htmlaudioplayer/song2' && checks(audioToAudio.posts).length === 0, audioToAudio.current());
        check('stale check: the leftover (#8900): repaired, and told as the bug', checksOf(buggy) === 'stale-player:bug' && buggy.pm._currentPlayer === null && buggy.count() === 1, checksOf(buggy));
        check('stale watch: the leftover: told, repaired, and the fix is on again here', checksOf(watchBuggy) === 'stale-player:bug' && watchBuggy.pm._currentPlayer === null && modeOf(watchBuggy.w, 'stale-player') === 'fix');
        check('stale watch: Jellyfin handling it tells nothing (clean passes are only for checks)', checks(watchFixed.posts).length === 0 && watchFixed.posts.length === 0);
        check('stale on: no checks told', checks(plain.posts).length === 0);
    });
    test('stale-player', async check => {
        // Another plugin's player playing the audio when a video starts: neither judged nor cleared, whether it lets go
        // or stays current with nothing loaded.
        const film = { items: [filmItem('film')] };
        const runs = await inTurn([
            () => staleRun('f=&c=stale-player', 'buggy', film, { other: true }),
            () => staleRun('f=&c=stale-player', 'fixed', film, { other: true }),
            () => staleRun('f=&w=stale-player', 'buggy', film, { other: true }),
            () => staleRun(['stale-player'], 'buggy', film, { other: true })
        ]);
        const [left, letGo, watched, on] = runs;
        check('stale check: another plugin\'s player left current with nothing loaded after a video: not the bug, not cleared', !checks(left.posts).length && left.current() === 'otherplayer/-' && !left.count(), left.current() + ' ' + checksOf(left));
        check('stale check: ...letting go: no clean pass either', letGo.current() === 'none' && !checks(letGo.posts).length, checksOf(letGo));
        check('stale watch and on: ...nothing reported or cleared', [watched, on].every(r => !r.posts.length && r.current() === 'otherplayer/-' && !r.count()), [watched, on].map(r => r.current() + ' ' + checksOf(r)).join(' / '));
    });

    // The Android app, a change of item from a song playing (staleApp; opts: its own). The server takes `slow` ms to
    // answer for each new item (its PlaybackInfo, asked for as the player before begins to stop; opts.refused: it
    // refuses the item, and playbackManager cancels the play). The audio player fades out for 0.6 s before it is stopped for another
    // player's item, so that stop comes that much after the play. during(t): the test's steps, which wait for what they
    // name (shows(now): until current() is that) and for no fixed time. answered: the server's answers so far;
    // afterStop and changing: staleApp's watchStops; changes: each playerchange's [new player, target, previous
    // player]; tap(item): playbackManager's play of it, through staleApp's playNow (settled: how many of those have settled).
    const changeRun = async (query, slow, during, opts = {}) => {
        const t = await staleApp(query, Object.assign({ leftover: false }, opts));
        const { pm, w } = t;
        await t.song('song1');
        t.changes = [];
        w.Events.on(pm, 'playerchange', (e, ...args) => t.changes.push(args));
        t.watchStops();
        // the server: each PlaybackInfo asked for is answered `slow` ms later
        let serving = true, answering = 0;
        t.answered = 0;
        // one answer (with slow Infinity: when the test says); pm.release counts its arguments, so no error is none given
        t.answer = () => { t.answered++; pm.release('playbackInfo', ...(opts.refused ? [new Error('refused')] : [])); };
        t.shows = async now => { await until(() => t.current() === now, 30000); await wait(50); };
        pm.hold('playbackInfo');
        const server = (async () => {
            while (serving && slow !== Infinity) {
                if (pm.held('playbackInfo') > answering) {
                    answering++;
                    w.setTimeout(() => { answering--; t.answer(); }, slow);
                }
                await sleep(20);
            }
        })();
        t.settled = 0; // the taps' plays that have settled, either way
        t.tap = item => { const settled = () => { t.settled++; }; t.playNow({ items: [item] }).then(({ playing }) => playing.then(settled, settled)); };
        t.since = () => t.played().slice(1).join(); // the items handed to a player after song1
        await wait(50);
        try {
            await during(t);
        } finally { // the server's loop ends with the run, its last turn included
            serving = false;
            await server;
        }
        return t;
    };
    test('stale-player', async check => {
        // Bug review: a second song tapped while the server is slow to answer for the first. jellyfin-web swallows the
        // second (onPlaybackChanging) and plays the first; it isn't the leftover, so nothing is cleared or reported.
        const tapTwice = async t => { t.tap(songItem('song2')); await until(() => t.changing, 30000); t.tap(songItem('song3')); await t.shows('htmlaudioplayer/song2'); };
        const runs = await inTurn([() => changeRun(['stale-player'], 2500, tapTwice), () => changeRun('f=&c=stale-player', 2500, tapTwice)]);
        const [on, checked] = runs;
        check('0.15 stale: a play during a slow change of item isn\'t taken for the leftover: nothing cleared, Jellyfin\'s own order', !on.count() && on.since() === 'song2' && on.failed() === 1 && on.current() === 'htmlaudioplayer/song2', JSON.stringify({ applied: on.w.__webClientFixes.applied, played: on.played(), failed: on.failed(), log: on.w.__webClientFixes.log }));
        check('0.15 stale check: ...and not reported as the bug', !checks(checked.posts).includes('stale-player:bug') && !checked.count(), checksOf(checked));
    });
    test('stale-player', async check => {
        const runs = await inTurn([
            // The server takes 4.5 s: longer than the idle look's 3 s.
            () => changeRun('f=&c=stale-player', 4500, async t => { t.tap(songItem('song2')); await t.shows('htmlaudioplayer/song2'); }),
            // The next song through nextTrack (the queue, the now-playing bar), which goes round play(), and a tap meanwhile.
            () => changeRun(['stale-player'], 2500, async t => {
                t.pm.queue({ items: [songItem('song2')] });
                await wait(20);
                t.pm.nextTrack();
                await until(() => t.changing, 30000);
                t.tap(songItem('song3'));
                await t.shows('htmlaudioplayer/song2');
            })
        ]);
        const [slow, next] = runs;
        check('0.15 stale: a change of item slower than 3 s isn\'t cleared as idle', !slow.count() && slow.since() === 'song2' && !checks(slow.posts).length, JSON.stringify(slow.w.__webClientFixes.log));
        check('0.15 stale: a change of item from nextTrack holds back the clearing before play too', !next.count() && next.since() === 'song2' && next.failed() === 1, next.played() + ' ' + next.failed() + ' ' + JSON.stringify(next.w.__webClientFixes.log));
    });

    test('stale-player', async check => {
        // A play whose promise never settles (the server never answers for the next song) holds the judgement back for
        // 15 s at most. unnamed: a stand-in Jellyfin whose stop doesn't say what plays next, so that only the play
        // itself is under way; 12.4's names it, and the change of item it starts is held for its own 15 s too.
        const neverSettles = async unnamed => {
            const timers = [];
            const t = await staleApp(['stale-player'], { leftover: false, before: win => {
                noteTimers(win, timers, ms => ms > 10000);
                if (!unnamed) { return; }
                const trigger = win.Events.trigger;
                win.Events.trigger = function (obj, type, args) {
                    if (type === 'playbackstop' && args && args[0] && args[0].nextItem) { args = [Object.assign({}, args[0], { nextItem: null, nextMediaType: null })]; }
                    return trigger.call(this, obj, type, args);
                };
            } });
            await t.song('song1');
            await wait(50);
            t.pm.hold('playbackInfo');
            await t.playNow({ items: [songItem('song2')] });
            await wait(4000);
            return Object.assign(t, { timers, held: () => t.current() === 'htmlaudioplayer/-' && t.pm.held('playbackInfo') === 1 && pending(timers).length === timers.length && timers.every(timer => timer.ms > 15000 && timer.ms < 16000) });
        };
        const t = await neverSettles(true), { w, pm, timers } = t;
        check('0.15 stale: a play that never settles: nothing cleared while it may still land', t.held() && timers.length === 1, t.current() + JSON.stringify(timers));
        await runNext(timers);
        await wait(3700);
        await until(() => pm._currentPlayer === null);
        check('0.15 stale: ...15 s on, the leftover is cleared as idle', pm._currentPlayer === null && /idle/.test(logDetail(w, 0)), JSON.stringify(w.__webClientFixes.log));
        const named = await neverSettles(false);
        check('stale: ...nor with the stop naming the next song, as Jellyfin\'s does (the play and its change of item, 15 s each)', named.held() && named.timers.length === 2, named.current() + JSON.stringify(named.timers));
        await runAll(named.timers);
        await wait(3700);
        await until(() => named.pm._currentPlayer === null);
        check('stale: ...and 15 s on that leftover is cleared as idle too', named.pm._currentPlayer === null && /idle/.test(logDetail(named.w, 0)), JSON.stringify(named.w.__webClientFixes.log));
    });

    test('stale-player', async check => {
        // Switched on: let go at onPlaybackChanging's stop when the next item is one the stopped player doesn't play.
        // each tap plays a film item of its own: a play leaves its options on the item it starts with
        const appRun = (query, during, opts) => changeRun(query, 800, during, opts);
        const thenSong = start => async t => { start(t); await until(() => t.exo.played.length, 30000); t.tap(songItem('song2')); await t.shows('htmlaudioplayer/song2'); };
        const filmThenSong = thenSong(t => t.tap(filmItem('film')));
        // nextTrack (the queue, autoplay) going on to a video: 12.4 hands the app's player no items for a queued film it
        // hasn't played before in this page, so that play fails and playbackManager cancels it (item
        // wcf-android-queued-film). The film is this run's own: one played before, here or in another run, would carry
        // the options of that play.
        const nextThenSong = async t => {
            t.pm.queue({ items: [filmItem('queued')] });
            t.w.setTimeout(() => t.pm.nextTrack(), 20);
            await until(() => t.changes.length, 30000);
            t.tap(songItem('song2'));
            await t.shows('htmlaudioplayer/song2');
        };
        // the same, the song tapped before the server answers for the film: only the change of item is under way (no
        // play() of the film's), and the song's play begins during it
        // (tapped as soon as every listener has heard the stop: Jellyfin cancels the film's play a few turns later)
        const nextSongMeanwhile = async t => {
            t.w.Events.on(t.pm, 'playbackstop', (e, info) => {
                if (!info.nextItem) { return; }
                t.w.queueMicrotask(() => { t.beforeTap = t.count(); t.tap(songItem('song2')); t.atTap = t.count(); });
            });
            t.pm.queue({ items: [filmItem('queued')] });
            t.w.setTimeout(() => t.pm.nextTrack(), 20);
            await t.shows('htmlaudioplayer/song2');
        };
        // a song tapped once the audio player is stopped for the film, the server still to answer for the film
        const songMeanwhile = async t => {
            t.tap(filmItem('film'));
            await until(() => t.changing, 30000);
            t.tap(songItem('song2'));
            t.atTap = t.count();
            await t.shows('htmlaudioplayer/song2');
        };
        // until the film has landed: in the app's player, or (landed) where that run's film ends
        const filmUntil = landed => async t => { t.tap(filmItem('film')); await until(() => landed(t), 30000); await wait(300); };
        const filmOnly = filmUntil(t => t.exo.played.length);
        // The film tapped and, once the audio player's stop for it has been heard (the fake asks the server as the fade
        // begins, so a timed answer could come before the stop, and Jellyfin would cancel with the player current),
        // meanwhile(t) if given, then the server's answer, until the play has settled.
        const filmAnswered = meanwhile => async t => {
            t.tap(filmItem('film'));
            await until(() => t.changing, 30000);
            if (meanwhile) { await meanwhile(t); }
            t.answer();
            await until(() => t.settled, 30000);
            await wait(300);
        };
        const filmRefused = filmAnswered();
        // ...then a song tapped, answered at once
        const refusedThenSong = async t => {
            await filmRefused(t);
            t.pm.unhold('playbackInfo');
            t.tap(songItem('song2'));
            await t.shows('htmlaudioplayer/song2');
        };
        // A stop as the film loads naming nothing next. announced(by): announced here by the test, of another plugin's
        // player, or of the audio player by a stand-in Jellyfin (12.4 announces none for a Stop then: the audio player,
        // emptied already, does nothing, htmlAudioPlayer/plugin.js v12.4 240-267). jellyfinStop: that Stop, as 12.4
        // carries it out.
        const announced = by => t => { t.w.Events.trigger(t.pm, 'playbackstop', [{ player: by(t), state: {}, nextItem: null, nextMediaType: null }]); };
        const jellyfinStop = t => { t.pm.stop(t.audio); };
        const filmStopped = stop => filmAnswered(async t => { await wait(100); stop(t); await wait(100); });
        const runs = await inTurn([
            () => appRun(['stale-player'], filmThenSong),
            () => appRun(['stale-player'], nextThenSong),
            () => changeRun(['stale-player'], 3000, songMeanwhile),
            () => changeRun(['stale-player'], 3000, nextSongMeanwhile),
            () => appRun(['stale-player'], filmUntil(t => t.current() === 'htmlvideoplayer/film'), { web: true }),
            () => appRun('f=&c=stale-player', filmOnly),
            () => appRun('f=&w=stale-player', filmOnly),
            () => appRun(['stale-player'], filmOnly, { other: true }),
            () => appRun(['stale-player'], async t => { t.tap(songItem('song2')); await t.shows('htmlaudioplayer/song2'); }),
            // no fade in these three: on a slowed clock the fade alone can outlast the 15 s a play counts as under way
            () => changeRun(['stale-player'], Infinity, filmStopped(announced(t => t.audio)), { noFade: true }),
            () => changeRun(['stale-player'], Infinity, filmStopped(announced(t => t.other)), { noFade: true }),
            () => changeRun(['stale-player'], Infinity, filmStopped(jellyfinStop), { noFade: true }),
            () => changeRun(['stale-player'], Infinity, filmRefused, { refused: true }),
            () => changeRun('f=&c=stale-player', Infinity, filmRefused, { refused: true }),
            () => changeRun(['stale-player'], Infinity, refusedThenSong, { refused: true }),
            () => changeRun('f=&c=stale-player', Infinity, refusedThenSong, { refused: true })
        ]);
        const [on, next, meanwhile, nextMeanwhile, web, checked, watched, other, songs, stopped, otherStop, ownStop, refusedOn, refusedChecked, songAfterOn, songAfterChecked] = runs;
        const log = r => JSON.stringify({ log: r.w.__webClientFixes.log, played: r.played(), app: r.exo.played, failed: r.failed(), current: r.current() });
        check('stale: the audio player stopped for a video in the app\'s player: let go at that stop, counted once the play settled, and the next song plays', on.afterStop === null && on.count() === 1 && /^stopped for another player \(Html Audio Player\)/.test(logDetail(on.w, 0)) && on.exo.played.join() === 'film' && on.current() === 'htmlaudioplayer/song2' && !on.failed(), log(on));
        const removed = r => r.changes.length === 1 && r.changes[0][0] === null && r.changes[0][2] === r.audio;
        // ...and the audio player's return for the next song, which the now-playing bar and the notification bind to again
        const removedAndBack = r => r.changes.length === 2 && removed({ changes: r.changes.slice(0, 1), audio: r.audio }) && r.changes[1][0] === r.audio && !r.changes[1][2];
        const changed = r => JSON.stringify(r.changes.map(c => c.map(x => x && x.id)));
        check('stale: ...through nextTrack, which Jellyfin cancels for the app\'s player: let go at the stop, the player change announced, not counted, and a song tapped then plays, the audio player\'s return announced', next.afterStop === null && removedAndBack(next) && !next.exo.played.length && next.current() === 'htmlaudioplayer/song2' && !next.count(), log(next) + ' ' + changed(next));
        check('stale: ...through nextTrack, a song tapped before the server answers for the film: the let go is counted as that play begins, with no play of the film\'s under way, and Jellyfin cancelling the film after it announces no player change', nextMeanwhile.afterStop === null && nextMeanwhile.beforeTap === 0 && nextMeanwhile.atTap === 1 && nextMeanwhile.count() === 1 && nextMeanwhile.failed() === 1 && !nextMeanwhile.changes.length && nextMeanwhile.current() === 'htmlaudioplayer/song2',
            log(nextMeanwhile) + ` ${nextMeanwhile.beforeTap} ${nextMeanwhile.atTap} ${nextMeanwhile.changes.length}`);
        check('stale: ...a song tapped before the film\'s play has settled: the let go is counted as that play begins, and the song plays', meanwhile.afterStop === null && meanwhile.atTap === 1 && meanwhile.count() === 1 && meanwhile.current() === 'htmlaudioplayer/song2', log(meanwhile) + ' ' + meanwhile.atTap);
        check('stale: the app set to Jellyfin\'s web player: let go at the stop, the video player current as it starts, not counted', web.afterStop === null && web.current() === 'htmlvideoplayer/film' && !web.count(), log(web));
        check('stale check and watch: not let go at the stop (it would hide what Jellyfin does)', [checked, watched].every(r => r.afterStop === r.audio), [checked, watched].map(log).join(' / '));
        check('stale: another plugin\'s player stopped for a video: not let go', other.afterStop === other.other && other.current() === 'otherplayer/-' && !other.count(), log(other));
        check('stale: a Jellyfin announcing a stop of the audio player before the film\'s play settled (a stand-in): let go at the stop, not counted', stopped.afterStop === null && !stopped.count(), log(stopped));
        check('stale: ...a Stop as the film loads, as 12.4 carries it out (no stop announced, the film still handed to the app\'s player): the let go counted once the play settles', ownStop.afterStop === null && ownStop.exo.played.join() === 'film' && ownStop.count() === 1, log(ownStop));
        check('stale: ...another plugin\'s player stopping meanwhile: counted all the same', otherStop.afterStop === null && otherStop.count() === 1, log(otherStop));
        check('stale: the film refused by the server after the let go: the player change cancelPlayback would have announced is announced, not counted, as Jellyfin does when checking', removed(refusedOn) && !refusedOn.pm._currentPlayer && !refusedOn.count() && removed(refusedChecked),
            [refusedOn, refusedChecked].map(r => `${log(r)} ${r.changes.length}`).join(' / '));
        check('stale: ...a song tapped after that plays, the audio player\'s return announced, as Jellyfin does when checking', [songAfterOn, songAfterChecked].every(r => removedAndBack(r) && r.current() === 'htmlaudioplayer/song2') && !songAfterOn.count(),
            [songAfterOn, songAfterChecked].map(r => `${log(r)} ${changed(r)}`).join(' / '));
        check('stale: audio after audio (the same player plays it): not let go', songs.afterStop === songs.audio && songs.current() === 'htmlaudioplayer/song2' && !songs.count(), log(songs));
    });

    // ================================================================ wake-audio
    // jellyfin-web's audio player's element (htmlAudioPlayer createMediaElement), which it routes through Web Audio with
    // normalization on.
    const playerAudio = (w, opts) => { const a = addMedia(w, 'audio', opts); a.className = 'mediaPlayerAudio hide'; return a; };
    test('wake-audio', async check => {
        // A fix failing as Jellyfin routes its audio through Web Audio (here a context that can't take a listener): the
        // route made all the same, nothing thrown, the failure listed as the audio route's.
        const { w } = await setup(['wake-audio']);
        const ctx = new w.AudioContext();
        ctx.addEventListener = () => { throw new Error('no listener'); };
        let source = null;
        const threw = throws(() => { source = ctx.createMediaElementSource(playerAudio(w)); });
        const failed = w.__webClientFixes.failed;
        check('wake: the fix failing as the audio is routed: routed all the same, nothing thrown, listed as the audio route\'s', !threw && !!source && failed.includes('could not hook an audio route: no listener'), threw + ' ' + failed.join(' | '));
    });
    test('wake-audio', async check => {
        const { w, posts } = await setup(['wake-audio']);
        const a = playerAudio(w);
        const ctx = new w.AudioContext(); // what jellyfin-web's player does with normalization on
        ctx.createMediaElementSource(a);
        ctx.state = 'suspended';
        a.dispatchEvent(new w.Event('play')); // media events don't bubble: caught in the capture phase
        await wait(20);
        check('wake: woken when media plays', ctx.state === 'running' && ctx.resumes === 1);
        check('wake: counted and reported', appliedCount(w, 'wake-audio') === 1 && /play \(was suspended\)/.test(logDetail(w, 0)) && reported(posts).some(p => p.Fix === 'wake-audio'));
        ctx.sleep(); // Android takes it again while playing
        await wait(20);
        check('0.13 wake: put to sleep while playing: woken at once (its statechange, no polling)', ctx.state === 'running' && ctx.resumes === 2);
        ctx.sleep();
        await wait(20);
        check('0.13 wake: again within 3 s: not at once, so a context the system keeps taking makes no loop', ctx.state === 'suspended' && ctx.resumes === 2);
        await wait(3100);
        check('0.13 wake: ...but once the 3 s are up', ctx.state === 'running' && ctx.resumes === 3);
        a.__paused = true;
        await wait(3100);
        ctx.sleep();
        await wait(20);
        check('wake: left asleep while nothing plays', ctx.state === 'suspended');
        check('wake: context states for checking a device', w.__webClientFixes.contextStates() === 'suspended');
    });
    test('wake-audio', async check => {
        const { w } = await setup(['wake-audio']);
        const a = playerAudio(w);
        const ctx = new w.AudioContext();
        ctx.createMediaElementSource(a);
        let tries = 0;
        ctx.state = 'suspended';
        ctx.resume = () => { tries++; if (tries === 1) { return Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })); } ctx.state = 'running'; return Promise.resolve(); };
        a.dispatchEvent(new w.Event('play'));
        await wait(30);
        check('wake: refused without a tap: still asleep', ctx.state === 'suspended' && tries === 1);
        w.document.body.dispatchEvent(new w.Event('pointerdown', { bubbles: true }));
        await wait(30);
        check('wake: the next tap wakes it', ctx.state === 'running' && tries === 2);
    });
    test('wake-audio', async check => {
        // Another plugin wrapping the same method after this one: both run, its result returned.
        const { w } = await setup(['wake-audio']);
        const inner = w.AudioContext.prototype.createMediaElementSource;
        w.AudioContext.prototype.createMediaElementSource = function (el) { const s = inner.call(this, el); s.boosted = true; return s; };
        const a = playerAudio(w);
        const ctx = new w.AudioContext();
        const src = ctx.createMediaElementSource(a);
        ctx.state = 'suspended';
        a.dispatchEvent(new w.Event('play'));
        await wait(20);
        check('wake: works under another wrapper', src.boosted === true && ctx.state === 'running' && ctx.resumes === 1);
    });
    test('wake-audio', async check => {
        // ...and before it: a wrapper installed earlier keeps working too.
        const { w } = await setup(['wake-audio'], {
            before: win => {
                const inner = win.AudioContext.prototype.createMediaElementSource;
                win.AudioContext.prototype.createMediaElementSource = function (el) { const s = inner.call(this, el); s.boosted = true; return s; };
            }
        });
        const ctx = new w.AudioContext();
        const src = ctx.createMediaElementSource(playerAudio(w));
        check('wake: works over an earlier wrapper', src.boosted === true && w.__webClientFixes.contextStates() === 'running');
    });
    // Another plugin's player, in an element of its own (<audio class="otherPlayerAudio">) that it routes through a
    // context of its own, with its own wrapper of createMediaElementSource, made after this script's (or before it,
    // opts.wrapFirst). Its element plays, its context is put to sleep while it plays, and the app comes back to the
    // front; meanwhile jellyfin-web's audio player's context sleeps, its element paused (the app's own player took the
    // audio earlier). Then jellyfin-web's element plays.
    const otherPluginAudio = async (query, opts = {}) => {
        const wrap = win => {
            const inner = win.AudioContext.prototype.createMediaElementSource;
            win.AudioContext.prototype.createMediaElementSource = function (el) { const s = inner.call(this, el); s.wrapped = true; return s; };
        };
        const env = await setup(query, {
            before: win => {
                Object.defineProperty(win.navigator, 'userAgent', { get: () => UA.webview, configurable: true });
                if (opts.wrapFirst) { wrap(win); }
            }
        });
        const { w } = env;
        if (!opts.wrapFirst) { wrap(w); }
        const audio = playerAudio(w, { paused: true }), jctx = new w.AudioContext(), jsrc = jctx.createMediaElementSource(audio);
        jctx.state = 'suspended';
        const other = addMedia(w, 'audio');
        other.className = 'otherPlayerAudio hide';
        const ctx = new w.AudioContext(), src = ctx.createMediaElementSource(other);
        ctx.state = 'suspended';
        other.dispatchEvent(new w.Event('play'));
        await wait(20);
        ctx.state = 'running';
        ctx.sleep(); // suspended while it plays
        w.document.dispatchEvent(new w.Event('visibilitychange')); // back in front, while it plays
        await wait(1700); // past the 1.5 s Jellyfin gets while checking
        const before = { states: w.__webClientFixes.contextStates(), jellyfinResumes: jctx.resumes, applied: appliedCount(w, 'wake-audio'), checks: checks(env.posts) };
        audio.__paused = false;
        audio.dispatchEvent(new w.Event('play'));
        await wait(20);
        return Object.assign(env, { audio, jctx, jsrc, other, ctx, src, before });
    };
    test('wake-audio', async check => {
        const runs = await Promise.all([
            otherPluginAudio(['wake-audio']),
            otherPluginAudio(['wake-audio'], { wrapFirst: true }),
            otherPluginAudio('f=&c=wake-audio'),
            otherPluginAudio('f=&w=wake-audio', { wrapFirst: true })
        ]);
        const [after, first, checked, watched] = runs;
        check('wake: another plugin\'s wrapper, after this script\'s or before it, still runs for its own element and for jellyfin-web\'s', runs.every(r => r.src.wrapped === true && r.jsrc.wrapped === true));
        check('wake: another plugin\'s element and its context: its context not counted, not woken as it plays, sleeps while it plays, or the app comes back', runs.every(r => r.before.states === 'suspended' && r.ctx.resumes === 0 && r.ctx.state === 'suspended'), runs.map(r => r.before.states + ' ' + r.ctx.resumes).join());
        check('wake: ...nor jellyfin-web\'s sleeping context woken for it, nothing counted', [after, first].every(r => r.before.jellyfinResumes === 0 && r.before.applied === 0));
        check('wake check: ...and nothing told, checking or watching', [checked, watched].every(r => !r.before.checks.length && r.before.jellyfinResumes === 0) && modeOf(watched.w, 'wake-audio') === 'watch', checked.before.checks.concat(watched.before.checks).join());
        check('wake: jellyfin-web\'s element playing then: its context woken, whichever wrapper came first', [after, first].every(r => r.jctx.state === 'running' && r.jctx.resumes === 1 && appliedCount(r.w, 'wake-audio') === 1 && r.ctx.resumes === 0));
    });

    // Checking and watching: Jellyfin (or the browser) waking the context by itself, or not
    const wakeRun = async (query, opts = {}) => {
        const env = await setup(query, { ua: opts.ua || UA.webview });
        const a = playerAudio(env.w);
        const ctx = new env.w.AudioContext();
        ctx.createMediaElementSource(a);
        ctx.state = 'suspended';
        if (opts.selfWake) { setTimeout(() => { ctx.state = 'running'; }, opts.selfWake); }
        const playAt = Date.now();
        a.dispatchEvent(new env.w.Event('play'));
        await wait(1800);
        // Woken within a second of play: at once, not after Jellyfin's chance.
        const early = ctx.resumedAt.filter(t => t - playAt < 1000).length;
        return Object.assign(env, { ctx, early });
    };
    test('wake-audio', async check => {
        const runs = await Promise.all([
            wakeRun('f=&c=wake-audio', { selfWake: 500 }),
            wakeRun('f=&c=wake-audio', { selfWake: 500, ua: UA.chrome }),
            wakeRun('f=&c=wake-audio'),
            wakeRun('f=&w=wake-audio'),
            wakeRun('f=&w=wake-audio', { selfWake: 500 })
        ]);
        const [selfAndroid, selfDesktop, asleep, watchAsleep, watchSelf] = runs;
        check('wake check: not woken at once: Jellyfin gets its chance', selfAndroid.early === 0 && asleep.early === 0 && watchAsleep.early === 0);
        check('wake check: woke by itself on Android: clean', checksOf(selfAndroid) === 'wake-audio:clean' && selfAndroid.ctx.resumes === 0, checksOf(selfAndroid));
        check('wake check: woke by itself on a computer: nothing told (the bug is Android\'s)', checks(selfDesktop.posts).length === 0);
        check('wake check: still asleep 1.5 s on: woken, and told as the bug', asleep.ctx.state === 'running' && asleep.ctx.resumes === 1 && checksOf(asleep) === 'wake-audio:bug' && /still suspended 1.5 s after play/.test(asleep.posts.find(p => p.body.Result).body.Detail), checksOf(asleep));
        check('wake watch: still asleep: told, woken, and the fix is on again here', watchAsleep.ctx.state === 'running' && checksOf(watchAsleep) === 'wake-audio:bug' && modeOf(watchAsleep.w, 'wake-audio') === 'fix');
        check('wake watch: woke by itself: nothing told, nothing woken here', watchSelf.posts.length === 0 && watchSelf.ctx.resumes === 0);
    });
    // The audio player's element routed through a context (normalization on), paused, its context asleep (the app's own
    // player or a call took the audio meanwhile); then a video, which jellyfin-web never routes through Web Audio.
    const videoWhileAudioSleeps = async (query, opts = {}) => {
        const env = await setup(query, { ua: UA.webview });
        const audio = playerAudio(env.w, { paused: true });
        const ctx = new env.w.AudioContext();
        ctx.createMediaElementSource(audio);
        ctx.state = 'suspended';
        const video = addMedia(env.w, 'video');
        video.className = 'htmlvideoplayer';
        if (opts.sleepWhileVideo) {
            ctx.state = 'running';
            ctx.sleep(); // put to sleep while only the video plays
        } else {
            video.dispatchEvent(new env.w.Event('play'));
        }
        await wait(1700);
        return Object.assign(env, { ctx, audio, video });
    };
    test('wake-audio', async check => {
        const runs = await Promise.all([
            videoWhileAudioSleeps('f=&w=wake-audio'),
            videoWhileAudioSleeps('f=&c=wake-audio'),
            videoWhileAudioSleeps(['wake-audio'], { sleepWhileVideo: true }),
            videoWhileAudioSleeps('f=&c=wake-audio', { sleepWhileVideo: true })
        ]);
        const [watched, checked, onSleep, checkSleep] = runs;
        check('0.15 wake watch: a video starting says nothing about the audio player\'s sleeping context: nothing told, still off (bug review)', !watched.posts.length && modeOf(watched.w, 'wake-audio') === 'watch', checksOf(watched));
        check('0.15 wake check: ...nor while checking', !checks(checked.posts).length && checked.ctx.resumes === 0, checksOf(checked));
        check('0.15 wake: a context asleep while only a video plays (nothing it routes plays) is left asleep', onSleep.ctx.state === 'suspended' && onSleep.ctx.resumes === 0 && !appliedCount(onSleep.w, 'wake-audio'));
        check('0.15 wake check: ...and nothing told', !checks(checkSleep.posts).length, checksOf(checkSleep));
    });

    // ================================================================ audio-route
    // The Android app, jellyfin-web's audio player (htmlAudioPlayer: its element, and its gainNode once it routed it) and
    // Web Audio as Chromium has it: an element is routed once, for good (a second createMediaElementSource throws); a
    // context made where the browser wants a tap first starts suspended, and its resume() settles only once one allowed
    // it; nodes note what they connect to. Normalization as userSettings keeps it ('<user id>-selectAudioNormalization').
    const node = (ctx, kind) => ({ kind, context: ctx, gain: { value: 1 }, outputs: [], connect(n) { this.outputs.push(n); return n; } });
    const routeSetup = async (query, opts = {}) => {
        const made = [];
        let allowed = !opts.suspended;
        let audio = null, player = null;
        const env0 = {}; // what before() made for the test
        const env = await setup(query, {
            before: win => {
                class ChromiumCtx extends win.AudioContext {
                    constructor() { super(); made.push(this); this.destination = { kind: 'destination' }; this.parked = []; this.closed = false; if (!allowed) { this.state = 'suspended'; } }
                    createMediaElementSource(el) {
                        if (el.__source) { throw new Error('HTMLMediaElement already connected previously to a different MediaElementSourceNode'); }
                        el.__source = Object.assign(node(this, 'source'), { el });
                        return el.__source;
                    }
                    createGain() { return node(this, 'gain'); }
                    resume() {
                        this.resumes++;
                        if (!allowed) { return new Promise(r => this.parked.push(r)); }
                        this.state = 'running';
                        this.parked.splice(0).forEach(r => r());
                        return Promise.resolve();
                    }
                    close() { this.state = 'closed'; this.closed = true; return Promise.resolve(); }
                }
                win.AudioContext = ChromiumCtx;
                if (!opts.browser) { win.NativeInterface = {}; }
                audio = addMedia(win, 'audio');
                audio.classList.add('mediaPlayerAudio');
                // jellyfin-web asks for CORS for the library's media (a remote source, opts.src, without it)
                if (opts.src) { audio.setAttribute('src', opts.src); } else { audio.crossOrigin = 'anonymous'; }
                player = { name: 'Html Audio Player', id: 'htmlaudioplayer', _mediaElement: audio };
                win.NavigationHelper = { playbackManager: fakePm({ getPlayers: () => [player] }) };
                win.ApiClient.getCurrentUserId = () => 'u1';
                if (opts.normalization) { win.localStorage.setItem('u1-selectAudioNormalization', opts.normalization); }
                if (opts.other) { env0.other = otherPlugin(win); }
                if (opts.before) { opts.before(win); }
            }
        });
        await wait(20); // playbackManager, a moment after the app's NavigationHelper
        return Object.assign(env, env0, { audio, player, made, jellyfinErrors: [], activate: () => { allowed = true; } });
    };
    // Another plugin (made before this script's hook with opts.other, after it with otherPlugin(env.w)): its own wrapper
    // of createMediaElementSource notes each element's graph and slips its node in (here: marks what connects through
    // it). Its player plays in an element of its own (<audio class="otherPlayerAudio">, el), which route() sends through
    // a context of its own; route(audio) stands for something else routing jellyfin-web's element before Jellyfin has.
    const otherPlugin = win => {
        const graphs = new Map(), orig = win.AudioContext.prototype.createMediaElementSource;
        win.AudioContext.prototype.createMediaElementSource = function (el) {
            const src = orig.call(this, el);
            graphs.set(el, { ctx: this });
            const connect = src.connect;
            src.connect = function (n) { src.wrapped = true; return connect.call(src, n); };
            return src;
        };
        const el = addMedia(win, 'audio');
        el.className = 'otherPlayerAudio hide';
        el.crossOrigin = 'anonymous';
        return {
            graphs, el,
            route(target = el) {
                if (!graphs.has(target)) { const ctx = new win.AudioContext(); ctx.createMediaElementSource(target).connect(ctx.destination); }
                return graphs.get(target);
            }
        };
    };
    // htmlAudioPlayer setCurrentSrc's graph (12.4): with TrackGain or AlbumGain (TrackGain when unset; always: a
    // jellyfin-web that routes it whatever the setting), addGainElement routes the element once through a new context and
    // a gain node (a failure caught and logged, no gainNode), then the gain is set; with normalization off, nothing.
    const jellyfinTrack = (env, gain = 1, always = false) => {
        const { w, player, audio } = env, n = w.localStorage.getItem('u1-selectAudioNormalization') || 'TrackGain';
        if (!always && n !== 'TrackGain' && n !== 'AlbumGain') { return; }
        if (!player.gainNode) {
            try {
                const ctx = new w.AudioContext(), src = ctx.createMediaElementSource(audio), g = ctx.createGain();
                src.connect(g);
                g.connect(ctx.destination);
                player.gainNode = g;
            } catch (e) { env.jellyfinErrors.push(e.message); }
            if (!player.gainNode) { return; }
        }
        player.gainNode.gain.value = gain;
        player.normalizationGain = gain;
    };
    const playing = env => env.audio.dispatchEvent(new env.w.Event('playing')); // as the element starts, or plays on after a pause
    // The element's path to the speaker: the nodes from its source on, by kind.
    const pathOf = el => { const p = []; let n = el.__source; while (n) { p.push(n.kind); n = n.outputs && n.outputs[0]; } return p.join('>'); };

    test('audio-route', async check => {
        const env = await routeSetup(['wake-audio', 'audio-route'], { normalization: 'Off' });
        const { w, audio, player, made } = env;
        jellyfinTrack(env); // normalization off: plays the element as it is
        playing(env);
        await wait(20);
        check('route: normalization off, nothing routing the element: routed through a context and a gain node to the speaker', made.length === 1 && pathOf(audio) === 'source>gain>destination' && audio.__source.context === made[0], pathOf(audio));
        check('route: the gain node handed to jellyfin-web\'s player as its own, at 1', player.gainNode === audio.__source.outputs[0] && player.gainNode.gain.value === 1 && player.normalizationGain === 1);
        check('route: counted once, and its context is one wake-audio wakes', appliedCount(w, 'audio-route') === 1 && /normalization off/.test(appliedDetails(w, 'audio-route')[0]) && w.__webClientFixes.contextStates() === 'running');
        playing(env); // played on after a pause
        jellyfinTrack(env); // the next track, still off
        playing(env);
        await wait(20);
        check('route: a pause, or the next track on the same element: not routed again', made.length === 1 && appliedCount(w, 'audio-route') === 1 && !env.jellyfinErrors.length);
        w.localStorage.setItem('u1-selectAudioNormalization', 'TrackGain');
        jellyfinTrack(env, 0.5); // normalization turned on: jellyfin-web sets the gain node it has
        playing(env);
        await wait(20);
        check('route: normalization turned on later: jellyfin-web sets that gain node, no second routing, no new context, no error', made.length === 1 && player.gainNode.gain.value === 0.5 && !env.jellyfinErrors.length && pathOf(audio) === 'source>gain>destination', env.jellyfinErrors.join());
        made[0].sleep(); // Android takes the audio (a call)
        await wait(20);
        check('route: Android suspending its context while the element plays: woken by wake-audio', made[0].state === 'running' && made[0].resumes === 1 && appliedCount(w, 'wake-audio') === 1);
    });
    test('audio-route', async check => {
        const runs = await Promise.all([
            routeSetup(['wake-audio', 'audio-route']), // normalization unset: TrackGain
            routeSetup(['wake-audio', 'audio-route'], { normalization: 'AlbumGain' }),
            routeSetup(['audio-route'], { normalization: 'Off', browser: true }),
            routeSetup(['wake-audio'], { normalization: 'Off' }),
            routeSetup(['audio-route'], { normalization: 'Off' }),
            routeSetup(['wake-audio', 'audio-route'], { normalization: 'Off', src: 'http://radio.example/stream.mp3' })
        ]);
        const [trackGain, albumGain, browser, switchedOff, noWake, remote] = runs;
        runs.forEach(r => { jellyfinTrack(r); playing(r); });
        await wait(20);
        check('route: normalization on (unset or a gain chosen): jellyfin-web\'s own graph, left alone', [trackGain, albumGain].every(r => r.made.length === 1 && r.player.gainNode && r.player.gainNode.context === r.made[0] && !appliedCount(r.w, 'audio-route') && !r.jellyfinErrors.length));
        check('route: not in the Android app (a browser): nothing routed, Web Audio not hooked', browser.made.length === 0 && !browser.player.gainNode && !browser.w.AudioContext.prototype.__wcfHooked);
        check('route: switched off: nothing routed', switchedOff.made.length === 0 && !switchedOff.player.gainNode);
        check('route: wake-audio off, so nothing would wake the context once Android suspends it: nothing routed', noWake.made.length === 0 && !noWake.player.gainNode);
        check('route: another site\'s media without CORS (it would play silence through Web Audio): left as it is', remote.made.length === 0 && !remote.player.gainNode);
    });
    test('audio-route', async check => {
        // From the page's own address, or asked for with CORS (jellyfin-web sets crossOrigin for all but remote sources).
        const env = await routeSetup(['wake-audio', 'audio-route'], { normalization: 'Off', src: 'http://radio.example/stream.mp3' });
        env.audio.crossOrigin = 'anonymous';
        playing(env);
        await wait(20);
        check('route: another site\'s media fetched with CORS: routed', env.made.length === 1 && pathOf(env.audio) === 'source>gain>destination');
    });
    test('audio-route', async check => {
        // A remote source Jellyfin serves from the page's own address (transcoded) or through hls.js (blob:), with no
        // CORS asked for: readable now, but the element, once routed, stays routed, and a remote source played next from
        // another site without CORS would be silent through Web Audio.
        const runs = await Promise.all([
            routeSetup(['wake-audio', 'audio-route'], { normalization: 'Off', src: '/Audio/remote/universal' }),
            routeSetup(['wake-audio', 'audio-route'], { normalization: 'Off', src: 'blob:http://localhost/0d9c' })
        ]);
        runs.forEach(r => playing(r));
        await wait(20);
        check('route: media from the page\'s own address or a blob: without CORS asked for: left as it is', runs.every(r => r.made.length === 0 && !r.player.gainNode && !r.audio.__source));
    });
    test('audio-route', async check => {
        // Another plugin wrapping createMediaElementSource, after this script and before it.
        const later = await routeSetup(['wake-audio', 'audio-route'], { normalization: 'Off' });
        later.other = otherPlugin(later.w);
        const earlier = await routeSetup(['wake-audio', 'audio-route'], { normalization: 'Off', other: true });
        [later, earlier].forEach(r => playing(r));
        await wait(20);
        const routedThroughWrapper = r => r.made.length === 1 && r.other.graphs.get(r.audio).ctx === r.made[0] && r.audio.__source.wrapped === true && pathOf(r.audio) === 'source>gain>destination';
        check('route: another plugin\'s wrapper sees the element routed here and slips its node in, whichever wraps first', routedThroughWrapper(later) && routedThroughWrapper(earlier));
    });
    test('audio-route', async check => {
        // jellyfin-web's element routed by something else first (normalization off).
        const env = await routeSetup(['wake-audio', 'audio-route'], { normalization: 'Off', other: true });
        env.other.route(env.audio);
        playing(env);
        await wait(20);
        check('route: jellyfin-web\'s element routed by something else already: left alone, no second context, nothing counted', env.made.length === 1 && !env.player.gainNode && !appliedCount(env.w, 'audio-route'));
    });
    test('audio-route', async check => {
        // Another plugin's player in an element of its own, which it routes through a context of its own (its wrapper
        // made after this script's or before it), with normalization off: it plays, and Android suspends its context
        // while it plays. Then jellyfin-web's audio player plays too.
        const runs = await Promise.all([
            routeSetup(['wake-audio', 'audio-route'], { normalization: 'Off' }),
            routeSetup(['wake-audio', 'audio-route'], { normalization: 'Off', other: true }),
            routeSetup('f=&c=wake-audio,audio-route', { normalization: 'Off', other: true }),
            routeSetup('f=wake-audio&w=audio-route', { normalization: 'Off' })
        ]);
        runs.forEach(r => { if (!r.other) { r.other = otherPlugin(r.w); } });
        const [later, earlier, checked, watched] = runs;
        runs.forEach(r => {
            r.other.route();
            r.other.el.dispatchEvent(new r.w.Event('play'));
            r.other.el.dispatchEvent(new r.w.Event('playing'));
        });
        await wait(20);
        runs.forEach(r => r.made[0].sleep());
        await wait(1700); // past the 1.5 s Jellyfin gets while checking
        const theirs = r => r.made.length === 1 && r.other.graphs.get(r.other.el).ctx === r.made[0] && r.other.el.__source.wrapped === true;
        check('route: another plugin routing its own element: its wrapper runs, one context (its own), whichever wraps first', runs.every(theirs), runs.map(r => r.made.length).join());
        check('route: ...its element not marked, its context not counted or woken while it plays, nothing counted', runs.every(r => !r.other.el.__wcfRoutedOff && r.w.__webClientFixes.contextStates() === 'none' &&
            r.made[0].resumes === 0 && r.made[0].state === 'suspended' && !appliedCount(r.w, 'audio-route') && !appliedCount(r.w, 'wake-audio')), runs.map(r => !!r.other.el.__wcfRoutedOff + ' ' + r.w.__webClientFixes.contextStates() + ' ' + r.made[0].resumes).join());
        check('route check: ...and nothing told, checking or watching', [checked, watched].every(r => !checks(r.posts).length) && modeOf(watched.w, 'audio-route') === 'watch', checks(checked.posts).concat(checks(watched.posts)).join());
        [later, earlier].forEach(r => { jellyfinTrack(r); playing(r); });
        await wait(20);
        check('route: jellyfin-web\'s audio player then: its element routed as ever, through the other plugin\'s wrapper too', [later, earlier].every(r => r.made.length === 2 && pathOf(r.audio) === 'source>gain>destination' &&
            r.audio.__source.context === r.made[1] && r.audio.__source.wrapped === true && appliedCount(r.w, 'audio-route') === 1 && r.w.__webClientFixes.contextStates() === 'running'));
    });
    test('audio-route', async check => {
        // A context the browser won't start without a tap (Chrome before any tap on the page; the app's web view lets
        // Web Audio start without one).
        const env = await routeSetup(['wake-audio', 'audio-route'], { normalization: 'Off', suspended: true });
        playing(env);
        await wait(20);
        check('route: its context suspended: the element isn\'t routed into it (it would play silence)', env.made.length === 1 && !env.audio.__source && !env.player.gainNode);
        playing(env);
        await wait(20);
        check('route: ...nor a second context made as it plays on', env.made.length === 1);
        env.activate();
        env.w.document.body.dispatchEvent(new env.w.MouseEvent('click', { bubbles: true }));
        await wait(20);
        check('route: ...the next tap starts it, and then the element is routed', env.made[0].state === 'running' && pathOf(env.audio) === 'source>gain>destination' && env.player.gainNode === env.audio.__source.outputs[0] && appliedCount(env.w, 'audio-route') === 1);
    });
    test('audio-route', async check => {
        // ...and jellyfin-web routing the element itself meanwhile (normalization turned on, the next track).
        const env = await routeSetup(['wake-audio', 'audio-route'], { normalization: 'Off', suspended: true });
        playing(env);
        await wait(20);
        env.w.localStorage.setItem('u1-selectAudioNormalization', 'TrackGain');
        env.activate();
        jellyfinTrack(env, 0.8);
        env.w.document.body.dispatchEvent(new env.w.MouseEvent('click', { bubbles: true }));
        await wait(20);
        check('route: jellyfin-web routed it while its context waited: that context closed, jellyfin-web\'s graph kept, no error', env.made.length === 2 && env.made[0].closed && env.audio.__source.context === env.made[1] && env.player.gainNode.context === env.made[1] && !env.jellyfinErrors.length && !appliedCount(env.w, 'audio-route'));
    });
    test('audio-route', async check => {
        // The element routed by something that didn't go through the hooked method: createMediaElementSource throws.
        const env = await routeSetup(['wake-audio', 'audio-route'], { normalization: 'Off' });
        env.audio.__source = node(null, 'source');
        const threw = throws(() => playing(env));
        await wait(20);
        playing(env);
        await wait(20);
        check('route: routing failing: nothing thrown, its context closed, and not tried again with a new context', !threw && env.made.length === 1 && env.made[0].closed && !env.player.gainNode && !appliedCount(env.w, 'audio-route'));
    });
    test('audio-route', async check => {
        // Checking and watching: normalization off is the situation behind the bug.
        const runs = await Promise.all([
            routeSetup('f=wake-audio&c=audio-route', { normalization: 'Off' }),
            routeSetup('f=wake-audio&c=audio-route', { normalization: 'Off' }),
            routeSetup('f=wake-audio&c=audio-route'),
            routeSetup('f=wake-audio&c=audio-route'),
            routeSetup('f=wake-audio&c=audio-route', { normalization: 'Off', other: true }),
            routeSetup('f=wake-audio&w=audio-route', { normalization: 'Off' }),
            routeSetup('f=wake-audio&w=audio-route', { normalization: 'Off' })
        ]);
        const [plain, routesAnyway, normalized, turnedOff, boosted, watchPlain, watchRoutes] = runs;
        jellyfinTrack(plain);
        jellyfinTrack(routesAnyway, 1, true); // a jellyfin-web that routes it with normalization off too
        jellyfinTrack(normalized);
        jellyfinTrack(turnedOff); // routed with normalization on...
        turnedOff.w.localStorage.setItem('u1-selectAudioNormalization', 'Off'); // ...which is then turned off
        boosted.other.route(boosted.audio);
        jellyfinTrack(watchRoutes, 1, true);
        runs.forEach(r => playing(r));
        await wait(20);
        check('route check: normalization off and no graph: the bug, and routed', checksOf(plain) === 'audio-route:bug' && plain.made.length === 1 && plain.player.gainNode, checksOf(plain));
        check('route check: jellyfin-web routing it itself with normalization off: clean, left alone', checksOf(routesAnyway) === 'audio-route:clean' && routesAnyway.made.length === 1 && !appliedCount(routesAnyway.w, 'audio-route'), checksOf(routesAnyway));
        check('route check: normalization on: nothing told', !checks(normalized.posts).length);
        check('route check: a graph from while normalization was on, turned off since: nothing told', !checks(turnedOff.posts).length, checksOf(turnedOff));
        check('route check: something else\'s graph on jellyfin-web\'s element with normalization off: nothing told', !checks(boosted.posts).length, checksOf(boosted));
        playing(plain);
        await wait(20);
        check('route check: the element routed here tells nothing more (no clean pass from its own graph)', checksOf(plain) === 'audio-route:bug');
        check('route watch: no graph: told, routed, and the fix is on again here', checksOf(watchPlain) === 'audio-route:bug' && watchPlain.made.length === 1 && watchPlain.player.gainNode && modeOf(watchPlain.w, 'audio-route') === 'fix', checksOf(watchPlain));
        check('route watch: jellyfin-web routing it itself: nothing told, left alone, still watching', !watchRoutes.posts.length && watchRoutes.made.length === 1 && modeOf(watchRoutes.w, 'audio-route') === 'watch');
    });

    // ================================================================ bitrate-cap (#8554)
    // The browser's downlinkMax (Mbps, a getter on NetworkInformation.prototype, as in Chrome on Android), and
    // jellyfin-web's bitrate detection (bitrateTest.ts normalizeReturnBitrate + getMaxBandwidth): the measured bitrate
    // less 30%, capped by downlinkMax (12.x: divided by 8 first), saved by appSettings away from home.
    const bitrateSetup = async (query, opts = {}) => {
        const s = await setup(query, {
            before: win => {
                if (opts.desktop) { return; }
                class NetworkInformation { get downlinkMax() { return this._max; } }
                win.NetworkInformation = NetworkInformation;
                const conn = new NetworkInformation();
                conn._max = 100;
                Object.defineProperty(win.navigator, 'connection', { value: conn, configurable: true });
            }
        });
        s.link = mbps => { s.w.navigator.connection._max = mbps; };
        const getMaxBandwidth = () => {
            const connection = s.w.navigator.connection;
            if (connection) {
                let max = connection.downlinkMax;
                if (max && max > 0 && max < Number.POSITIVE_INFINITY) {
                    if (!opts.fixed) { max /= 8; } // the bug
                    max *= 1000000;
                    max *= 0.7;
                    return max;
                }
            }
            return null;
        };
        // One detection: measured bits per second in, the saved result out.
        s.detect = (measured, home = false) => {
            let result = Math.min(Math.round(measured * 0.7), 2147483647);
            const maxRate = getMaxBandwidth();
            if (maxRate) { result = Math.min(result, maxRate); }
            if (home) { result = Math.max(result, 140000000); }
            s.w.localStorage.setItem('maxbitrate-Video-' + home, result);
            return result;
        };
        return s;
    };
    test('bitrate-cap', async check => {
        const s = await bitrateSetup(['bitrate-cap']);
        check('bitrate: 5G (100 Mbps), 40 Mbps measured: 28 Mbps, not Jellyfin\'s 8.75', s.detect(40e6) === 28e6 && appliedCount(s.w, 'bitrate-cap') === 1);
        await wait(30);
        check('bitrate: reported, with the link speed', s.posts.length === 1 && reported(s.posts)[0].Fix === 'bitrate-cap' && /100 Mbps link: 28 Mbps, where Jellyfin's cap stops at 8\.75/.test(reported(s.posts)[0].Detail), JSON.stringify(s.posts.map(p => p.body)));
        s.link(2);
        check('bitrate: the link reported as 2 Mbps: capped at 1.4, not 0.175', s.detect(40e6) === 1400000 && appliedCount(s.w, 'bitrate-cap') === 2);
        s.link(100);
        check('bitrate: measured below even Jellyfin\'s cap: nothing changes, nothing counted', s.detect(1e6) === 700000 && appliedCount(s.w, 'bitrate-cap') === 2);
        s.w.localStorage.setItem('maxbitrate-Video-false', 28e6);
        check('bitrate: saved again without a new detection (Jellyfin\'s hour-long cache): counted once', appliedCount(s.w, 'bitrate-cap') === 2);
        check('bitrate: at home (Jellyfin allows 140 Mbps there): left alone', s.detect(40e6, true) === 140e6 && appliedCount(s.w, 'bitrate-cap') === 2);
        check('bitrate: other settings saved as they are', (s.w.localStorage.setItem('x', 'y'), s.w.localStorage.getItem('x') === 'y'));
    });
    test('bitrate-cap', async check => {
        const s = await bitrateSetup([]);
        check('bitrate: switched off: Jellyfin\'s 8.75 Mbps cap stays', s.detect(40e6) === 8750000 && s.w.navigator.connection.downlinkMax === 100);
    });
    test('bitrate-cap', async check => {
        const s = await bitrateSetup(['bitrate-cap'], { desktop: true });
        check('bitrate: no downlinkMax (desktop browsers): nothing to do, nothing breaks', s.detect(40e6) === 28e6 && !appliedCount(s.w, 'bitrate-cap'));
        check('0.15 bitrate: ...and saved settings aren\'t looked at there (localStorage.setItem left as it is)', !s.w.Storage.prototype.setItem.__wcfBitrate);
    });
    test('bitrate-cap', async check => {
        const s = await bitrateSetup('f=&c=bitrate-cap');
        s.detect(40e6);
        await wait(30);
        check('bitrate check: the cap didn\'t matter (28 of 70 Mbps): nothing told, still fixed', checks(s.posts).length === 0 && appliedCount(s.w, 'bitrate-cap') === 1, checksOf(s));
        check('bitrate check: at the cap Jellyfin\'s division by 8 gives: "bug"', s.detect(150e6) === 70e6 && (await wait(30), checksOf(s) === 'bitrate-cap:bug'), checksOf(s));
    });
    test('bitrate-cap', async check => {
        // At home a detection reads downlinkMax and is saved as -true; within the hour, away from home, Jellyfin saves its
        // cached 140 Mbps as -false without reading downlinkMax again: that tells nothing (review).
        const s = await bitrateSetup('f=&c=bitrate-cap');
        s.link(72);
        s.detect(200e6, true);
        s.w.localStorage.setItem('maxbitrate-Video-false', '140000000');
        await wait(30);
        check('0.15 bitrate check: a home read doesn\'t count for a later save away from home', checks(s.posts).length === 0, checksOf(s));
    });
    test('bitrate-cap', async check => {
        // A read for a detection Jellyfin keeps without saving (the one at sign-in), then a save minutes later: tells nothing.
        const s = await bitrateSetup('f=&c=bitrate-cap');
        const realNow = s.w.Date.now();
        void s.w.navigator.connection.downlinkMax;
        s.w.Date.now = () => realNow + 6000;
        s.w.localStorage.setItem('maxbitrate-Video-false', '70000000');
        await wait(30);
        check('0.15 bitrate check: a read seconds older than the save doesn\'t count', checks(s.posts).length === 0, checksOf(s));
    });
    test('bitrate-cap', async check => {
        const s = await bitrateSetup('f=&c=bitrate-cap', { fixed: true });
        s.detect(150e6);
        await wait(30);
        check('bitrate check: past that cap: Jellyfin no longer divides: clean, nothing counted', checksOf(s) === 'bitrate-cap:clean' && !appliedCount(s.w, 'bitrate-cap'), checksOf(s));
    });
    test('bitrate-cap', async check => {
        const s = await bitrateSetup('f=&w=bitrate-cap');
        check('bitrate watch: Jellyfin\'s own cap (8.75 Mbps)', s.detect(40e6) === 8750000);
        await wait(30);
        check('bitrate watch: ...is the bug: told, and the fix is on again', checksOf(s) === 'bitrate-cap:bug' && modeOf(s.w, 'bitrate-cap') === 'fix', checksOf(s));
        check('bitrate watch: ...from the next detection on', s.detect(40e6) === 28e6);
    });
    test('bitrate-cap', async check => {
        const s = await bitrateSetup('f=&w=bitrate-cap', { fixed: true });
        s.detect(40e6);
        await wait(30);
        check('bitrate watch: Jellyfin fixed: nothing told or done', s.posts.length === 0 && modeOf(s.w, 'bitrate-cap') === 'watch');
    });

    // ================================================================ home-refresh (jellyfin-android #822)
    // The Android app's ExoPlayerPlugin (assets/native/ExoPlayerPlugin.js): sets window.ExoPlayer as it is made, keeps
    // playbackManager, and never sends "itemstopped". A home row (emby-itemscontainer, data-monitor "videoplayback")
    // reloads on playbackManager's "playbackstop" for a video. fixed: an app that announces the stop itself.
    const homeSetup = async (query, opts = {}) => {
        const s = await setup(query, {
            before: win => {
                win.NativeInterface = {}; // the app's bridge, there before the page loads
                win.Events = jellyfinEvents();
            }
        });
        s.pm = {};
        s.reloads = [];
        s.w.Events.on(s.pm, 'playbackstop', (e, info) => {
            if (info.state.NowPlayingItem && info.state.NowPlayingItem.MediaType === 'Video') { s.reloads.push(info.state.NowPlayingItem.Id); }
        });
        const w = s.w, pm = s.pm;
        class ExoPlayerPlugin {
            constructor() { w.ExoPlayer = this; this.playbackManager = pm; this.id = 'exoplayer'; this.isLocalPlayer = true; }
            play(options) {
                this.played = options.items.map(i => i.Id);
                if (opts.fixed) { this.stopLater = options.items[0]; }
                return Promise.resolve();
            }
        }
        s.exo = new ExoPlayerPlugin();
        s.watch = item => s.exo.play({ items: [item], startIndex: 0 });
        s.close = () => { if (opts.fixed && s.exo.stopLater) { w.Events.trigger(pm, 'playbackstop', [{ player: s.exo, state: { NowPlayingItem: s.exo.stopLater } }]); } };
        s.touch = () => s.doc.dispatchEvent(new w.Event('pointerdown', { bubbles: true }));
        return s;
    };
    const EP = { Id: 'ep1', Name: 'Episode 1', MediaType: 'Video', Type: 'Episode' };
    test('home-refresh', async check => {
        // A fix's step into a player's play failing before the play (onPlay; here the items can't be read the first
        // time): the play goes on as Jellyfin's own, nothing thrown, the failure listed.
        const s = await homeSetup(['home-refresh']);
        let reads = 0;
        const options = { startIndex: 0, get items() { if (reads++ === 0) { throw new Error('not yet'); } return [EP]; } };
        const threw = throws(() => s.exo.play(options));
        const failed = s.w.__webClientFixes.failed;
        check('home: the fix failing before the app\'s player plays: it still plays, nothing thrown, the failure listed', !threw && (s.exo.played || []).join() === 'ep1' && failed.includes('could not hook a player\'s play: not yet'), threw + ' ' + s.exo.played + ' ' + failed.join(' | '));
    });
    test('home-refresh', async check => {
        const s = await homeSetup(['home-refresh']);
        s.watch(EP);
        check('home: the app\'s player still gets the video', s.exo.played.join() === 'ep1');
        s.touch();
        check('home: a touch while the player is starting isn\'t "back"', s.reloads.length === 0);
        await wait(60000);
        s.touch();
        check('home: back from the app\'s player: the end is announced, and the rows reload', s.reloads.join() === 'ep1' && appliedCount(s.w, 'home-refresh') === 1 && /Episode 1/.test(logDetail(s.w, 0)));
        s.touch();
        check('home: once per video', s.reloads.length === 1);
        s.watch({ Id: 'song', MediaType: 'Audio' });
        await wait(60000);
        s.touch();
        check('home: audio isn\'t watched (it plays in Jellyfin\'s own player)', s.reloads.length === 1);
    });
    test('home-refresh', async check => {
        const s = await homeSetup([]);
        s.watch(EP);
        await wait(60000);
        s.touch();
        check('home: switched off: nothing announced', s.reloads.length === 0 && s.exo.played.join() === 'ep1');
    });
    test('home-refresh', async check => {
        const s = await homeSetup('f=&c=home-refresh');
        s.watch(EP);
        await wait(60000);
        s.touch();
        await wait(30);
        check('home check: not announced by Jellyfin: "bug", and announced', checksOf(s) === 'home-refresh:bug' && s.reloads.join() === 'ep1', checksOf(s));
    });
    test('home-refresh', async check => {
        const s = await homeSetup('f=&c=home-refresh', { fixed: true });
        s.watch(EP);
        await wait(60000);
        s.close();
        s.touch();
        await wait(30);
        check('home check: announced by Jellyfin: clean, not announced twice', checksOf(s) === 'home-refresh:clean' && s.reloads.join() === 'ep1' && !appliedCount(s.w, 'home-refresh'), checksOf(s) + ' ' + s.reloads.join());
    });
    test('home-refresh', async check => {
        const s = await homeSetup('f=&w=home-refresh');
        s.watch(EP);
        await wait(60000);
        s.touch();
        await wait(30);
        check('home watch: not announced: told, the fix is on again, and announced', checksOf(s) === 'home-refresh:bug' && modeOf(s.w, 'home-refresh') === 'fix' && s.reloads.join() === 'ep1', checksOf(s));
    });
    test('home-refresh', async check => {
        // home-refresh listens for touches and keys only while a video is out in the app's player.
        const listening = new Set();
        const s = await setup(['home-refresh'], {
            before: win => {
                win.NativeInterface = {};
                win.Events = jellyfinEvents();
                const add = win.document.addEventListener.bind(win.document), remove = win.document.removeEventListener.bind(win.document);
                win.document.addEventListener = (type, fn, o) => { if (type === 'pointerdown') { listening.add(fn); } return add(type, fn, o); };
                win.document.removeEventListener = (type, fn, o) => { if (type === 'pointerdown') { listening.delete(fn); } return remove(type, fn, o); };
            }
        });
        check('0.14 home: no touch listener until a video goes to the app\'s player', listening.size === 0);
        const pm = {};
        const exo = new (class { constructor() { s.w.ExoPlayer = this; this.playbackManager = pm; } play() { return Promise.resolve(); } })();
        exo.play({ items: [{ Id: 'ep1', MediaType: 'Video' }] });
        check('0.14 home: ...one while it is there', listening.size === 1);
        await wait(60000);
        s.doc.dispatchEvent(new s.w.Event('pointerdown', { bubbles: true }));
        check('0.14 home: ...and none again once back', listening.size === 0 && appliedCount(s.w, 'home-refresh') === 1);
    });
    test('home-refresh', async check => {
        // A browser (no NativeInterface): the app's player never comes, so nothing waits for it.
        const { w } = await setup(['home-refresh'], { events: jellyfinEvents() });
        check('0.15 home: not in the Android app: no setter left waiting for window.ExoPlayer', Object.getOwnPropertyDescriptor(w, 'ExoPlayer') === undefined);
    });

    // ================================================================ app-fullscreen (jellyfin-android #1133, #1850)
    // The Android app's NativeShell (nativeshell.js): enableFullscreen / disableFullscreen, which make the app
    // fullscreen and landscape, and back. jellyfin-web 12.x's views (viewContainer.js, viewManager.js), as it changes
    // pages: the router changes the URL (s.go's how: 'push', its history.pushState; 'replace', replaceState; 'back',
    // history.back(); 'link', a link setting the hash), then viewContainer puts the next view in .mainAnimatedPages (Back:
    // shows again the one it kept) and viewManager fires viewbeforehide (bubbling) on the view it leaves, makes the new
    // view's controller, hides the other views (class 'hide') and fires viewhide on the one left. A React page (o.react:
    // Page.tsx) fires both through viewManager.hideView() instead, which hides the view left and keeps none current.
    // o.layout: a page in a layout of its own (the dashboard's), whose AppBody takes the place of the old layout's, its
    // views going out of the document before viewManager closes the one left. s.openVideo(): the router's way to the
    // video page (#videoOsdPage), whose controller calls shell.enableFullscreen() as it is made; o.playing: a video still
    // plays as it closes, so its onViewHideStopPlayback (added at the start of playback, after that) gives fullscreen back.
    const shellSetup = async (query, opts = {}) => {
        const calls = [];
        const pm = fakePm();
        const shell = () => ({ enableFullscreen() { calls.push('on'); }, disableFullscreen() { calls.push('off'); } });
        const s = await setup(query, {
            hash: opts.hash || '#/details?id=1',
            before: win => {
                win.Events = jellyfinEvents();
                win.NavigationHelper = { playbackManager: pm };
                if (!opts.webos) { win.NativeInterface = { disableFullscreen() {} }; }
                if (!opts.shellLater) { win.NativeShell = shell(); }
            }
        });
        if (opts.shellLater) {
            if (opts.emptyFirst) { s.w.NativeShell = null; } // an empty value first, the shell after it
            s.w.NativeShell = shell();
        }
        const { w, doc } = s;
        const newPages = () => {
            const el = doc.createElement('div');
            el.className = 'mainAnimatedPages';
            doc.body.appendChild(el);
            return el;
        };
        let pages = newPages();
        const newView = (o = {}) => {
            const view = doc.createElement('div');
            if (o.video) {
                view.id = 'videoOsdPage';
                view.setAttribute('data-type', 'video-osd');
            }
            view.className = 'page libraryPage mainAnimatedPage';
            pages.appendChild(view);
            return view;
        };
        let current = newView();
        const kept = [current]; // the views Back shows again, as the history has them
        s.go = async (hash, how = 'link', o = {}) => {
            if (how === 'push') { w.history.pushState(null, '', hash); }
            if (how === 'replace') { w.history.replaceState(null, '', hash); }
            if (how === 'back') { w.history.back(); }
            if (how === 'link') { w.location.hash = hash; }
            await wait(10); // React Router renders the route; the view's controller and html load
            if (o.layout) {
                pages.remove();
                pages = newPages();
                kept.length = 0;
            }
            const last = current;
            if (o.react) {
                if (last) {
                    viewEvent(last, 'viewbeforehide');
                    viewEvent(last, 'viewhide');
                    last.classList.add('hide');
                }
                current = null;
            } else {
                if (how === 'back' || how === 'replace') { kept.pop(); }
                const restored = how === 'back' ? kept[kept.length - 1] : null;
                const view = restored || newView(o);
                if (!restored) { kept.push(view); }
                if (last) { viewEvent(last, 'viewbeforehide'); }
                if (!restored && o.video) { // video/index.js, as viewManager makes the page's controller
                    w.NativeShell.enableFullscreen();
                    if (o.playing) { view.addEventListener('viewbeforehide', () => w.NativeShell.disableFullscreen()); }
                }
                [...pages.children].forEach(v => { v.classList.toggle('hide', v !== view); });
                if (last) { viewEvent(last, 'viewhide'); }
                current = view;
            }
            await wait(20);
        };
        s.openVideo = (o = {}) => s.go('#/video', 'push', Object.assign({ video: true }, o));
        s.calls = calls;
        s.pm = pm;
        return s;
    };
    test('app-fullscreen', async check => {
        // LG's webOS app has a NativeShell with the same two functions and no NativeInterface: left alone (review).
        const s = await shellSetup('f=&w=app-fullscreen', { webos: true });
        await s.openVideo();
        await s.go('#/home', 'push', { react: true });
        await wait(1200);
        check('0.15 fullscreen: LG\'s webOS shell isn\'t hooked: nothing reported, nothing done', s.calls.join() === 'on' && !checks(s.posts).length && !s.w.NativeShell.__wcfFullscreen, s.calls.join() + ' ' + checksOf(s));
    });
    test('app-fullscreen', async check => {
        const s = await shellSetup(['app-fullscreen']);
        await s.openVideo();
        await s.go('#/details?id=1', 'back'); // the video ended: the page goes back (appRouter.back) without giving fullscreen back
        await wait(1100);
        check('fullscreen: the video page left still fullscreen: the app is taken out of it', s.calls.join() === 'on,off' && appliedCount(s.w, 'app-fullscreen') === 1 && /video page was left/.test(logDetail(s.w, 0)), s.calls.join());
        await s.openVideo();
        s.w.Events.trigger(s.pm, 'playerchange', [{ name: 'Living Room TV', isLocalPlayer: false }]);
        await wait(1100);
        check('fullscreen: playback moved to a Chromecast: out of fullscreen, still on the page', s.calls.join() === 'on,off,on,off' && /moved to Living Room TV/.test(logDetail(s.w, 1)) && s.w.location.hash === '#/video', s.calls.join());
        await s.go('#/details?id=1', 'back');
        await wait(1100);
        check('fullscreen: ...the page left after that: nothing more to do', s.calls.join() === 'on,off,on,off' && appliedCount(s.w, 'app-fullscreen') === 2, s.calls.join());
        await s.openVideo({ playing: true });
        s.w.Events.trigger(s.pm, 'playerchange', [{ name: 'Html Video Player', isLocalPlayer: true }]);
        await wait(1100);
        check('fullscreen: another local player: left alone', s.calls.join() === 'on,off,on,off,on', s.calls.join());
        await s.go('#/details?id=1', 'back'); // Back while a video plays: Jellyfin gives it back as the page closes
        await wait(1100);
        check('fullscreen: given back by Jellyfin: nothing more done', s.calls.join() === 'on,off,on,off,on,off' && appliedCount(s.w, 'app-fullscreen') === 2, s.calls.join());
    });
    test('app-fullscreen', async check => {
        // The fix's step before the app's enableFullscreen failing (the page unreadable): the app still goes fullscreen,
        // the failure listed.
        const s = await shellSetup(['app-fullscreen']);
        s.doc.querySelector = () => { throw new Error('no page'); };
        const threw = throws(() => s.w.NativeShell.enableFullscreen());
        delete s.doc.querySelector;
        const failed = s.w.__webClientFixes.failed;
        check('fullscreen: the fix failing before enableFullscreen: the app still goes fullscreen, nothing thrown, the failure listed', !threw && s.calls.join() === 'on' && failed.includes('could not hook enableFullscreen: no page'), threw + ' ' + s.calls.join() + ' ' + failed.join(' | '));
    });
    test('app-fullscreen', async check => {
        const s = await shellSetup(['app-fullscreen'], { shellLater: true });
        await s.openVideo();
        await wait(1100);
        check('fullscreen: the app\'s shell set after this script is hooked; fullscreen on its own page left alone', s.calls.join() === 'on' && s.w.NativeShell.__wcfFullscreen === true);
        await s.go('#/details?id=1', 'back');
        await wait(1100);
        check('fullscreen: ...and given back once that page is left', s.calls.join() === 'on,off');
    });
    test('app-fullscreen', async check => {
        const s = await shellSetup(['app-fullscreen'], { shellLater: true, emptyFirst: true });
        await s.openVideo();
        await wait(1100);
        await s.go('#/details?id=1', 'back');
        await wait(1100);
        check('fullscreen: a shell set after an empty value (null) first is still hooked', s.w.NativeShell.__wcfFullscreen === true && s.calls.join() === 'on,off', s.calls.join());
    });
    test('app-fullscreen', async check => {
        // The book reader asks the app for fullscreen itself where the browser can't give it (BookOsd.tsx, in a dialog
        // over the item's page: no view of viewManager's), and gives it back as it closes: neither its fullscreen kept
        // nor given back says anything about the video page (bug review). Not even with an earlier video page still in
        // the document, hidden (viewManager keeps up to three views), playback then moving to a Chromecast.
        const reader = async (query, o = {}) => {
            const s = await shellSetup(query, { hash: '#/details?id=2' });
            if (o.watchedFirst) {
                await s.openVideo({ playing: true });
                await s.go('#/details?id=2', 'back');
                await wait(1100);
            }
            s.w.NativeShell.enableFullscreen();
            if (o.watchedFirst) { s.w.Events.trigger(s.pm, 'playerchange', [{ name: 'Living Room TV', isLocalPlayer: false }]); }
            await s.go('#/home', 'push', { react: true });
            if (o.givesBack) { s.w.NativeShell.disableFullscreen(); }
            await wait(1100);
            return s;
        };
        const runs = await Promise.all([reader(['app-fullscreen']), reader('f=&c=app-fullscreen'), reader('f=&w=app-fullscreen'), reader('f=&c=app-fullscreen', { givesBack: true }), reader('f=&c=app-fullscreen', { watchedFirst: true })]);
        const [on, checked, watched, gaveBack, hidden] = runs;
        check('0.15 fullscreen: the book reader\'s fullscreen isn\'t this bug\'s: left as it is', on.calls.join() === 'on' && !appliedCount(on.w, 'app-fullscreen'), on.calls.join());
        check('0.15 fullscreen check: ...nothing told when it stays (no bug), nor when the reader gives it back (no clean pass)', !checks(checked.posts).length && !checks(watched.posts).length && modeOf(watched.w, 'app-fullscreen') === 'watch' && !checks(gaveBack.posts).length, [checked, watched, gaveBack].map(r => checksOf(r)).join(' / '));
        check('fullscreen: the book reader with an earlier video page hidden in the document: still left as it is', hidden.doc.querySelectorAll('#videoOsdPage.hide').length === 1 && hidden.calls.join() === 'on,off,on' && !appliedCount(hidden.w, 'app-fullscreen') && checksOf(hidden) === 'app-fullscreen:clean', hidden.calls.join() + ' ' + checksOf(hidden));
    });
    test('app-fullscreen', async check => {
        // However the video page is left, viewManager closes it: the router's history.pushState (a link button) or
        // replaceState, Back (popstate), a plain link (the hash), or a React page's viewManager.hideView() (bug review).
        const leave = async (query, how, o) => {
            const s = await shellSetup(query);
            await s.openVideo();
            if (how !== 'stay') { await s.go('#/details?id=1', how, o); }
            await wait(1100);
            return s;
        };
        const runs = await Promise.all([leave(['app-fullscreen'], 'push'), leave(['app-fullscreen'], 'replace'), leave(['app-fullscreen'], 'back'), leave(['app-fullscreen'], 'link'), leave(['app-fullscreen'], 'push', { react: true }), leave('f=&c=app-fullscreen', 'push'), leave(['app-fullscreen'], 'stay')]);
        const [push, replace, back, link, react, checked, stay] = runs;
        check('0.15 fullscreen: the video page left through the router\'s pushState: given back', push.calls.join() === 'on,off' && appliedCount(push.w, 'app-fullscreen') === 1 && push.w.location.hash === '#/details?id=1', push.calls.join());
        check('0.15 fullscreen: ...through replaceState, Back and a link, too', replace.calls.join() === 'on,off' && back.calls.join() === 'on,off' && link.calls.join() === 'on,off', [replace, back, link].map(r => r.calls.join()).join(' / '));
        check('fullscreen: ...and for a React page (viewManager.hideView)', react.calls.join() === 'on,off', react.calls.join());
        check('0.15 fullscreen check: ...and told as the bug', checksOf(checked) === 'app-fullscreen:bug', checksOf(checked));
        check('0.15 fullscreen: still on the video page: left alone', stay.calls.join() === 'on', stay.calls.join());
        check('fullscreen: the router\'s history.pushState and replaceState left as they are', runs.every(r => !Object.prototype.hasOwnProperty.call(r.w.history, 'pushState') && !Object.prototype.hasOwnProperty.call(r.w.history, 'replaceState')));
    });
    test('app-fullscreen', async check => {
        // A page in a layout of its own (the dashboard's: Back to it after a video started there with "Play on", say):
        // React takes the old layout's views, the video page among them, out of the document before viewManager closes
        // it, so the page's viewbeforehide never reaches the document (bug review).
        const runs = await Promise.all([shellSetup(['app-fullscreen']), shellSetup('f=&c=app-fullscreen'), shellSetup('f=&c=app-fullscreen')]);
        const [on, checked, playing] = runs;
        await Promise.all([on.openVideo(), checked.openVideo(), playing.openVideo({ playing: true })]);
        await Promise.all(runs.map(r => r.go('#/dashboard', 'push', { react: true, layout: true })));
        await wait(1100);
        check('fullscreen: the video page closing out of the document (the dashboard\'s layout): given back', on.calls.join() === 'on,off' && appliedCount(on.w, 'app-fullscreen') === 1 && !on.doc.getElementById('videoOsdPage'), on.calls.join());
        check('fullscreen check: ...told as the bug; Jellyfin giving it back there (a video still playing), a clean pass', checksOf(checked) === 'app-fullscreen:bug' && checksOf(playing) === 'app-fullscreen:clean' && playing.calls.join() === 'on,off', checksOf(checked) + ' / ' + checksOf(playing) + ' ' + playing.calls.join());
    });
    test('app-fullscreen', async check => {
        // A change of URL that keeps the video page: a dialog on it (dialogHelper pushes the same path, with its state,
        // and Back closes it), which viewManager doesn't see. And a change of page the router makes without viewManager
        // closing the video page: only viewManager's word counts now.
        const s = await shellSetup('f=&c=app-fullscreen');
        await s.openVideo();
        s.w.history.pushState({ dialogs: ['osd'] }, '', '#/video');
        await wait(30);
        s.w.history.back();
        await wait(30);
        s.w.history.pushState(null, '', '#/details?id=1');
        await wait(1100);
        check('fullscreen: a dialog on the video page, a URL change alone: left alone, nothing told', s.calls.join() === 'on' && !checks(s.posts).length && !appliedCount(s.w, 'app-fullscreen'), s.calls.join() + ' ' + checksOf(s));
    });
    test('app-fullscreen', async check => {
        // Two fixes waiting for the same global (window.NavigationHelper, set by the app after this script): both get it.
        const calls = [];
        const pm = buggyPm();
        const { w } = await setup(['stale-player', 'app-fullscreen'], {
            hash: '#/video',
            before: win => {
                win.Events = jellyfinEvents();
                win.NativeInterface = { disableFullscreen() {} }; win.NativeShell = { enableFullscreen() { calls.push('on'); }, disableFullscreen() { calls.push('off'); } };
            }
        });
        const helper = {};
        w.NavigationHelper = helper;
        helper.playbackManager = pm;
        await wait(20);
        pm.play({ ids: ['a'] });
        const view = w.document.createElement('div'); // the video page, as it asks
        view.id = 'videoOsdPage';
        w.document.body.appendChild(view);
        w.NativeShell.enableFullscreen();
        w.Events.trigger(pm, 'playerchange', [{ name: 'Chromecast', isLocalPlayer: false }]);
        await wait(1100);
        check('0.14 shared global: stale-player and app-fullscreen both hooked to the app\'s NavigationHelper', pm.plays.length === 1 && pm.swallowed === 0 && calls.join() === 'on,off', calls.join() + ' ' + pm.plays.length);
    });
    test('app-fullscreen', async check => {
        const runs = await Promise.all([shellSetup([]), shellSetup(['app-fullscreen'])]);
        const [off, on] = runs;
        await Promise.all([off.openVideo(), on.openVideo({ playing: true })]);
        await Promise.all([off.go('#/details?id=1', 'back'), on.go('#/details?id=1', 'back')]);
        await wait(1100);
        check('fullscreen: switched off: the app stays fullscreen', off.calls.join() === 'on');
        check('fullscreen: Jellyfin giving it back as the page closes (a video still playing): nothing more done', on.calls.join() === 'on,off' && !appliedCount(on.w, 'app-fullscreen'), on.calls.join());
    });
    test('app-fullscreen', async check => {
        const s = await shellSetup('f=&c=app-fullscreen');
        await s.openVideo();
        await s.go('#/home', 'push', { react: true });
        await wait(1100);
        check('fullscreen check: still fullscreen: "bug", and given back', checksOf(s) === 'app-fullscreen:bug' && s.calls.join() === 'on,off', checksOf(s));
    });
    test('app-fullscreen', async check => {
        const s = await shellSetup('f=&c=app-fullscreen');
        await s.openVideo();
        s.w.NativeShell.disableFullscreen();
        await s.go('#/home', 'push', { react: true });
        await wait(1100);
        check('fullscreen check: Jellyfin gave it back: nothing to tell (it was never left fullscreen)', checks(s.posts).length === 0 && s.calls.join() === 'on,off');
    });
    test('app-fullscreen', async check => {
        // Jellyfin's own release hangs on the same viewbeforehide (onViewHideStopPlayback), heard after the fix's.
        const runs = await Promise.all([shellSetup('f=&c=app-fullscreen'), shellSetup('f=&w=app-fullscreen')]);
        const [checked, watched] = runs;
        await Promise.all(runs.map(r => r.openVideo({ playing: true })));
        await Promise.all(runs.map(r => r.go('#/details?id=1', 'back')));
        await wait(1100);
        check('fullscreen check: Jellyfin gave it back as the page closed: a clean pass, nothing more done', checksOf(checked) === 'app-fullscreen:clean' && checked.calls.join() === 'on,off' && !appliedCount(checked.w, 'app-fullscreen'), checksOf(checked) + ' ' + checked.calls.join());
        check('fullscreen watch: ...nothing told, still watching', !checks(watched.posts).length && modeOf(watched.w, 'app-fullscreen') === 'watch' && watched.calls.join() === 'on,off', checksOf(watched) + ' ' + watched.calls.join());
    });
    test('app-fullscreen', async check => {
        const s = await shellSetup('f=&w=app-fullscreen');
        await s.openVideo();
        await s.go('#/home', 'push', { react: true });
        await wait(1100);
        check('fullscreen watch: still fullscreen: told, the fix is on again, and given back', checksOf(s) === 'app-fullscreen:bug' && modeOf(s.w, 'app-fullscreen') === 'fix' && s.calls.join() === 'on,off', checksOf(s));
    });
    test('app-fullscreen', async check => {
        // Two signs within a second (the page left while playback moves to a cast): one check, no false clean pass.
        const s = await shellSetup('f=&c=app-fullscreen');
        await s.openVideo();
        s.w.Events.trigger(s.pm, 'playerchange', [{ name: 'Chromecast', isLocalPlayer: false }]);
        await s.go('#/home', 'push', { react: true });
        await wait(1200);
        check('0.14 fullscreen check: two signs, one check: "bug" only, given back once', checksOf(s) === 'app-fullscreen:bug' && s.calls.join() === 'on,off', checksOf(s) + ' ' + s.calls.join());
    });
    test('app-fullscreen', async check => {
        // app-fullscreen: fullscreen asked for again within the second (another video opening) isn't Jellyfin giving it
        // back: no clean pass.
        const s = await shellSetup('f=&c=app-fullscreen');
        await s.openVideo();
        await s.go('#/details?id=1', 'link');
        await wait(300);
        await s.openVideo(); // another video's page asks again
        await wait(1000);
        check('bug hunt: app-fullscreen asked again within the second: no clean pass told', !checks(s.posts).includes('app-fullscreen:clean') && s.calls.join() === 'on,on', checksOf(s) + ' ' + s.calls.join());
    });

    // ================================================================ app-links (#8394)
    // Android app: a Markdown link (plain <a href>) to another site; the app's NativeInterface bridge opens URLs in the
    // phone's browser, as NativeShell.openUrl does for jellyfin-web's own link buttons.
    async function appLinks(fixes, opts = {}) {
        const opened = [];
        const s = await setup(fixes, {
            before: win => {
                if (opts.app !== false) { win.NativeInterface = { openUrl(u) { opened.push('bridge ' + u); return true; } }; }
                if (opts.shell) { win.NativeShell = { openUrl(u, t) { opened.push('shell ' + u + ' ' + t); } }; }
                win.document.body.innerHTML = '<div class="markdown"><a id="ext" href="https://github.com/owner/plugin/releases">changelog</a>' +
                    '<a id="int" href="#/details?id=1">an item</a><a id="blank" href="https://example.org/" target="_blank">new window</a>' +
                    '<a id="handled" href="https://example.org/x">handled</a><span id="inner"><a id="nested" href="https://example.org/y"><b id="bold">bold</b></a></span></div>';
                win.document.getElementById('handled').addEventListener('click', e => e.preventDefault()); // jellyfin-web's own handler
            }
        });
        const click = id => { const e = new s.w.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }); s.doc.getElementById(id).dispatchEvent(e); return e.defaultPrevented; };
        return Object.assign(s, { opened, click });
    }
    test('app-links', async check => {
        const a = await appLinks(['app-links']);
        check('0.15 app-links: a link to another site goes to the phone\'s browser', a.click('ext') === true && a.opened.join() === 'bridge https://github.com/owner/plugin/releases', a.opened.join());
        check('0.15 app-links: counted, with the site', appliedCount(a.w, 'app-links') === 1 && logDetail(a.w, 0) === 'github.com');
        check('0.15 app-links: a click on something inside the link counts too', a.click('bold') === true && a.opened.length === 2 && /example\.org\/y/.test(a.opened[1]));
        a.click('int');
        check('0.15 app-links: Jellyfin\'s own pages left alone', a.opened.length === 2);
    });
    test('app-links', async check => {
        const a = await appLinks(['app-links'], { shell: true });
        a.click('ext');
        check('0.15 app-links: through NativeShell.openUrl when the shell has it', a.opened.join() === 'shell https://github.com/owner/plugin/releases _blank', a.opened.join());
        a.click('handled');
        check('0.15 app-links: a click jellyfin-web handled itself is left alone', a.opened.length === 1);
    });
    test('app-links', async check => {
        const a = await appLinks(['app-links'], { app: false });
        a.click('handled');
        check('0.15 app-links: not in the Android app: nothing installed', !a.opened.length && !appliedCount(a.w, 'app-links'));
    });

    // ================================================================ app-autoplay (jellyfin-android #2259)
    // The app's web view: an element's play() needs a tap from the last few seconds (navigator.userActivation.isActive)
    // until it has played once; else it is refused with NotAllowedError, which jellyfin-web swallows (playWithPromise).
    const autoplay = async (fixes, opts = {}) => {
        const ua = { isActive: false };
        let stub = null;
        const s = await setup(fixes, {
            before: win => {
                if (opts.app !== false) { win.NativeInterface = {}; }
                Object.defineProperty(win.navigator, 'userActivation', { get: () => ua, configurable: true });
                stub = win.HTMLMediaElement.prototype.play = function () {
                    if (opts.allow || ua.isActive || this.__unlocked) {
                        this.__unlocked = true;
                        this.__paused = false;
                        return Promise.resolve();
                    }
                    return Promise.reject(new win.DOMException('play() can only be initiated by a user gesture.', 'NotAllowedError'));
                };
            }
        });
        const media = (kind, cls) => {
            const el = addMedia(s.w, kind, { paused: true });
            if (cls) { el.className = cls; }
            return el;
        };
        const video = media('video', 'htmlvideoplayer');
        const start = async el => { el.play().catch(() => {}); await wait(10); };
        const tap = async target => {
            ua.isActive = true;
            target.dispatchEvent(new s.w.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
            await wait(20);
            ua.isActive = false;
        };
        const key = async k => {
            ua.isActive = true;
            s.doc.body.dispatchEvent(new s.w.KeyboardEvent('keydown', { key: k, bubbles: true }));
            await wait(20);
            ua.isActive = false;
        };
        const count = () => appliedCount(s.w, 'app-autoplay');
        return Object.assign(s, { ua, stub, media, video, start, tap, key, count });
    };
    test('app-autoplay', async check => {
        const a = await autoplay(['app-autoplay']);
        await a.start(a.video);
        check('0.15 app-autoplay: the refused start stays paused until a tap', a.video.paused && a.count() === 0);
        await a.tap(a.doc.body);
        check('0.15 app-autoplay: the next tap starts it', !a.video.paused && a.count() === 1 && logDetail(a.w, 0) === 'started a video the app held back until a tap', JSON.stringify(a.w.__webClientFixes.log));
        a.video.__paused = true; // paused by the user since
        await a.tap(a.doc.body);
        check('0.15 app-autoplay: once: a later tap is Jellyfin\'s', a.video.paused && a.count() === 1);
    });
    test('app-autoplay', async check => {
        const a = await autoplay(['app-autoplay']);
        const button = a.doc.createElement('button');
        a.doc.body.appendChild(button);
        await a.start(a.video);
        await a.tap(button);
        check('0.15 app-autoplay: a tap on a button is left to it, still waiting', a.video.paused && a.count() === 0);
        await a.key('Escape');
        await a.key('GoBack');
        check('0.15 app-autoplay: keys that go back are left alone too', a.video.paused && a.count() === 0);
        await a.key('Enter');
        check('0.15 app-autoplay: another key press starts it', !a.video.paused && a.count() === 1);
    });
    test('app-autoplay', async check => {
        const a = await autoplay(['app-autoplay']);
        await a.start(a.video);
        a.doc.body.addEventListener('click', () => { a.video.play(); }); // Jellyfin's own handler starts it on the tap
        await a.tap(a.doc.body);
        check('0.15 app-autoplay: started by Jellyfin\'s own handler for the tap: not started again or counted', !a.video.paused && a.count() === 0);
    });
    test('app-autoplay', async check => {
        const a = await autoplay(['app-autoplay']);
        const other = a.media('video'); // a trailer's or another plugin's element
        await a.start(other);
        await a.tap(a.doc.body);
        check('0.15 app-autoplay: another element than Jellyfin\'s players: left alone', other.paused && a.count() === 0);
        const audio = a.media('audio', 'mediaPlayerAudio');
        await a.start(audio);
        await a.tap(a.doc.body);
        check('0.15 app-autoplay: Jellyfin\'s audio element is started by a tap too', !audio.paused && a.count() === 1 && /started audio/.test(logDetail(a.w, 0)));
    });
    test('app-autoplay', async check => {
        const off = await autoplay([]);
        await off.start(off.video);
        await off.tap(off.doc.body);
        check('0.15 app-autoplay: off: play() left alone', off.w.HTMLMediaElement.prototype.play === off.stub && off.video.paused);
    });
    test('app-autoplay', async check => {
        const browser = await autoplay(['app-autoplay'], { app: false });
        check('0.15 app-autoplay: not the Android app: play() left alone', browser.w.HTMLMediaElement.prototype.play === browser.stub);
    });
    test('app-autoplay', async check => {
        const a = await autoplay('f=&c=app-autoplay');
        await a.start(a.video);
        check('0.15 app-autoplay check: a start without a tap refused is the bug', checksOf(a) === 'app-autoplay:bug', checksOf(a));
        await a.tap(a.doc.body);
        check('0.15 app-autoplay check: ...and repaired', !a.video.paused && a.count() === 1);
    });
    test('app-autoplay', async check => {
        const a = await autoplay('f=&c=app-autoplay', { allow: true });
        await a.start(a.video);
        check('0.15 app-autoplay check: a start without a tap that plays is a clean pass', checksOf(a) === 'app-autoplay:clean', checksOf(a));
    });
    test('app-autoplay', async check => {
        const a = await autoplay('f=&c=app-autoplay');
        a.ua.isActive = true;
        await a.start(a.video);
        a.ua.isActive = false;
        a.video.__paused = true;
        await a.start(a.video); // played once: the web view lets it play now
        check('0.15 app-autoplay check: a start right after a tap, or of an element that has played, tells nothing', checks(a.posts).length === 0, checksOf(a));
    });
    test('app-autoplay', async check => {
        const a = await autoplay('f=&w=app-autoplay');
        check('0.15 app-autoplay watch: play() hooked to look', a.w.HTMLMediaElement.prototype.play !== a.stub);
        await a.start(a.video);
        check('0.15 app-autoplay watch: a refusal is reported and brings the fix back', checksOf(a) === 'app-autoplay:bug' && modeOf(a.w, 'app-autoplay') === 'fix');
        await a.tap(a.doc.body);
        check('0.15 app-autoplay watch: ...so the next tap starts it', !a.video.paused && a.count() === 1);
    });
    test('app-autoplay', async check => {
        const ok = await autoplay('f=&w=app-autoplay', { allow: true });
        await ok.start(ok.video);
        check('0.15 app-autoplay watch: a start that plays sends nothing', ok.posts.length === 0);
    });
    test('app-autoplay', async check => {
        // The fix's step after play() failing (here the app's userActivation unreadable): play() answers as the element
        // did, nothing thrown, the failure listed under the method it steps into, not a bare 'play'.
        const a = await autoplay(['app-autoplay']);
        Object.defineProperty(a.w.navigator, 'userActivation', { get: () => { throw new Error('no activation'); }, configurable: true });
        let threw = null, answer = null;
        try { answer = a.video.play(); } catch (e) { threw = e; }
        const outcome = answer && typeof answer.then === 'function' ? await answer.then(() => 'played', e => e.name) : String(answer);
        const failed = a.w.__webClientFixes.failed;
        check('app-autoplay: the fix failing after play(): the element\'s own answer (refused), nothing thrown, listed as HTMLMediaElement.play\'s', !threw && outcome === 'NotAllowedError' && failed.includes('could not hook HTMLMediaElement.play: no activation'), threw + ' ' + outcome + ' ' + failed.join(' | '));
    });

    // ================================================================ app-bitrate (jellyfin-android #2227)
    // jellyfin-web's appSettings (appSettings.js), and the app's ExoPlayerPlugin.js play(), which reads both bitrates and
    // hands them to the app's player before it returns. opts.fallback: a Jellyfin answering something else with nothing saved.
    class AppSettings {
        constructor(saved, opts) { this.store = Object.assign({}, saved); this.fallback = opts.fallback || 1500000; }
        get(k) { return this.store[k] === undefined ? null : this.store[k]; }
        set(k, v) { this.store[k] = String(v); }
        enableAutomaticBitrateDetection(inNetwork, mediaType) { return this.get('enableautobitratebitrate-' + mediaType + '-' + inNetwork) !== 'false'; }
        maxStreamingBitrate(inNetwork, mediaType, val) {
            const key = 'maxbitrate-' + mediaType + '-' + inNetwork;
            if (val !== undefined && !(inNetwork && mediaType === 'Audio')) { this.set(key, val); }
            if (inNetwork && mediaType === 'Audio') { return 150000000; }
            return parseInt(this.get(key) || '0', 10) || this.fallback;
        }
    }
    const appBitrate = async (fixes, saved, opts = {}) => {
        const settings = new AppSettings(saved, opts);
        const exo = {
            appSettings: settings, handed: null,
            async play(options) {
                this.handed = { local: this.appSettings.maxStreamingBitrate(true, 'Video'), remote: this.appSettings.maxStreamingBitrate(false, 'Video') };
                this.saved = opts.saveDuring ? this.appSettings.maxStreamingBitrate(false, 'Video', opts.saveDuring) : null;
                return options;
            }
        };
        const play = exo.play;
        const s = await setup(fixes, { before: win => { if (opts.app !== false) { win.NativeInterface = {}; } if (opts.early) { win.ExoPlayer = exo; } } });
        if (!opts.early) { s.w.ExoPlayer = exo; } // the app's player plugin, made as jellyfin-web loads its plugins
        const run = async () => { await exo.play({ items: [{ Id: 'x' }] }); return exo.handed; };
        const count = () => appliedCount(s.w, 'app-bitrate');
        return Object.assign(s, { settings, exo, play, run, count });
    };
    test('app-bitrate', async check => {
        const b = await appBitrate(['app-bitrate'], { 'maxbitrate-Video-true': '80000000' });
        const h = await b.run();
        check('0.15 app-bitrate: away from home with nothing saved: the app\'s own Auto (120 Mbps) instead of 1.5 Mbps; home\'s detection left to home', h.remote === 120000000 && h.local === 80000000, JSON.stringify(h));
        check('0.15 app-bitrate: counted', b.count() === 1 && logDetail(b.w, 0) === 'Auto quality away from home with nothing saved: gave the app\'s player its own Auto (120 Mbps) instead of 1.5 Mbps', JSON.stringify(b.w.__webClientFixes.log));
        check('0.15 app-bitrate: only while the player is handed its bitrates: Jellyfin\'s settings as they were, nothing saved', b.settings.maxStreamingBitrate(false, 'Video') === 1500000 && !Object.prototype.hasOwnProperty.call(b.settings, 'maxStreamingBitrate') && b.settings.get('maxbitrate-Video-false') === null);
    });
    test('app-bitrate', async check => {
        // The app's player handed its bitrates (h: { local, remote }); HOME: a bitrate saved at home only.
        const HOME = { 'maxbitrate-Video-true': '80000000' };
        const detail = b => checksOf(b) + ' ' + JSON.stringify(b.h);
        await Promise.all([
            // What the app's player is handed by the time the call returns: no timer let run first.
            cases(check, appBitrate, async b => { b.h = await b.run(); }, [
                ['0.15 app-bitrate: at home with nothing saved: the app\'s own Auto too (player made before the script)', [['app-bitrate'], { 'maxbitrate-Video-false': '20000000' }, { early: true }], b => b.h.local === 120000000 && b.h.remote === 20000000],
                ['0.15 app-bitrate: a bitrate saved for a network is that network\'s, however low or high', [['app-bitrate'], { 'maxbitrate-Video-false': '400000', 'maxbitrate-Video-true': '2147483647' }], b => b.h.local === 2147483647 && b.h.remote === 400000 && b.count() === 0],
                ['0.15 app-bitrate: nothing saved at all: the app\'s own Auto for both', [['app-bitrate'], {}], b => b.h.local === 120000000 && b.h.remote === 120000000 && b.count() === 2],
                ['0.15 app-bitrate: Auto off away from home: Jellyfin\'s answer left alone', [['app-bitrate'], { 'enableautobitratebitrate-Video-false': 'false', 'maxbitrate-Video-true': '80000000' }], b => b.h.remote === 1500000 && b.h.local === 80000000 && b.count() === 0],
                ['0.15 app-bitrate: a quality chosen in the settings is left alone', [['app-bitrate'], { 'enableautobitratebitrate-Video-false': 'false', 'maxbitrate-Video-false': '3000000', 'maxbitrate-Video-true': '80000000' }], b => b.h.remote === 3000000 && b.count() === 0],
                ['0.15 app-bitrate: a bitrate saved during the call goes through as Jellyfin\'s', [['app-bitrate'], HOME, { saveDuring: 5000000 }], b => b.exo.saved === 5000000 && b.settings.get('maxbitrate-Video-false') === '5000000'],
                ['0.15 app-bitrate: off: the player left alone (1.5 Mbps, the bug)', [[], HOME], b => b.exo.play === b.play && b.h.remote === 1500000]
            ], detail),
            // Checking and watching: the result goes out on a timer, let run.
            cases(check, appBitrate, async b => { b.h = await b.run(); await wait(20); }, [
                ['0.15 app-bitrate check: 1.5 Mbps with nothing saved is the bug (and repaired)', ['f=&c=app-bitrate', HOME], b => checksOf(b) === 'app-bitrate:bug' && b.h.remote === 120000000],
                ['0.15 app-bitrate check: Jellyfin answering something else by itself is a clean pass, its answer kept', ['f=&c=app-bitrate', HOME, { fallback: 20000000 }], b => checksOf(b) === 'app-bitrate:clean' && b.h.remote === 20000000 && b.count() === 0],
                ['0.15 app-bitrate watch: the bug reported, the fix back on and repairing at once', ['f=&w=app-bitrate', HOME], b => checksOf(b) === 'app-bitrate:bug' && modeOf(b.w, 'app-bitrate') === 'fix' && b.h.remote === 120000000]
            ], detail)
        ]);
    });
    test('app-bitrate', async check => {
        const browser = await appBitrate(['app-bitrate'], { 'maxbitrate-Video-true': '80000000' }, { app: false });
        check('0.15 app-bitrate: not the Android app: nothing hooked', browser.exo.play === browser.play);
    });
    test('app-bitrate', async check => {
        // The fix failing as it judges a bitrate (here appSettings' enableAutomaticBitrateDetection failing): the app's
        // player handed Jellyfin's answers, nothing thrown into its play, the failure listed.
        const b = await appBitrate(['app-bitrate'], { 'maxbitrate-Video-true': '80000000' });
        b.settings.enableAutomaticBitrateDetection = () => { throw new Error('no setting'); };
        let threw = null, h = null;
        try { h = await b.run(); } catch (e) { threw = e; }
        const failed = b.w.__webClientFixes.failed;
        check('app-bitrate: the fix failing on a bitrate: the player handed Jellyfin\'s answers (1.5 Mbps away, 80 at home), nothing thrown, the failure listed', !threw && h && h.remote === 1500000 && h.local === 80000000 && b.count() === 0 && failed.includes('could not hook the app player\'s bitrate: no setting'), threw + ' ' + JSON.stringify(h) + ' ' + failed.join(' | '));
    });

    // ================================================================ cast-rejoin (jellyfin-android #459)
    // On the Chromecast world (castWorld, in the shared helpers).
    test('cast-rejoin', async check => {
        const c = await castWorld(['cast-rejoin']);
        await c.pick();
        check('0.17 cast-rejoin: picked: the Chromecast is the player, Jellyfin identified itself once', c.pm.getCurrentPlayer() === c.player && c.identifies() === 1 && c.world.requests === 1);
        c.receiver.play(EPISODE);
        await wait(10);
        await settle();
        check('0.17 cast-rejoin: playing: Jellyfin set up again, and the app\'s bridge handed it the same session as a new Session', c.world.initializes === 2 && c.world.sessions.length === 2 && c.world.sessions[1].sessionId === 's1' && c.cast.session === c.world.sessions[1]);
        check('0.17 cast-rejoin: ...the playing bar stays and Remote Control stays open', c.world.bar === 'Episode 1' && c.world.closed === 0, c.world.bar + ' ' + c.world.closed);
        check('0.17 cast-rejoin: ...no second Identify (which the receiver answers with playbackstop), the Chromecast not made the player again', c.identifies() === 1 && c.world.activations === 0);
        check('0.17 cast-rejoin: ...counted once, naming what was held back', c.count('cast-rejoin') === 1 && c.details('cast-rejoin')[0] === 'kept the casting controls when the app reconnected to the Chromecast it was casting to (held back Jellyfin\'s connect and Identify)', JSON.stringify(c.details('cast-rejoin')));
        check('0.17 cast-rejoin: ...Jellyfin\'s sendMessage is its own again', !Object.prototype.hasOwnProperty.call(c.cast, 'sendMessage'));
        c.receiver.progress(42);
        await wait(10);
        check('0.17 cast-rejoin: Jellyfin\'s listeners are on the new Session: progress still heard', c.world.timeupdates === 1 && c.player.currentTime() === 42000, c.world.timeupdates + ' ' + c.player.currentTime());
        c.receiver.play(EPISODE); // playing again, after a pause or buffering
        await wait(10);
        await settle();
        check('0.17 cast-rejoin: each reconnect (after a pause, after buffering) is held back the same way', c.world.sessions.length === 3 && c.count('cast-rejoin') === 2 && c.world.bar === 'Episode 1' && c.world.closed === 0 && c.identifies() === 1);
        c.player.seek(c.player.currentTime() * 10000 + 300000000);
        await wait(5);
        check('0.17 cast-rejoin: ...the position kept through it: 30 s forward right after goes to 1:12', c.seeks().join() === '72' && c.receiver.position === 72, c.seeks().join());
    });
    test('cast-rejoin', async check => {
        const c = await castWorld([]);
        await c.playing();
        check('0.17 cast-rejoin: off: the reconnect is a new connection to Jellyfin: the Chromecast made the player again, a second Identify', c.world.activations === 1 && c.identifies() === 2);
        check('0.17 cast-rejoin: off: ...answered with playbackstop: the playing bar gone, Remote Control closed (the bug)', c.world.bar === null && c.world.closed === 1, c.world.bar + ' ' + c.world.closed);
        check('0.17 cast-rejoin: off: ...the position forgotten until the next progress', isNaN(c.player.currentTime()));
        c.player.seek(c.player.currentTime() * 10000 + 300000000);
        await wait(5);
        check('0.17 cast-rejoin: off: ...so 30 s forward meanwhile starts it over', c.seeks().length === 1 && c.seeks()[0] === null && c.receiver.position === 0, JSON.stringify(c.seeks()));
        check('0.17 cast-rejoin: off: nothing hooked', !Object.prototype.hasOwnProperty.call(c.cast, 'onSessionConnected') && !Object.prototype.hasOwnProperty.call(c.player, 'seek'));
    });
    test('cast-rejoin', async check => {
        const c = await castWorld(['cast-rejoin']);
        await c.pick();
        c.player.seek(NaN);
        c.player.seek('');
        await wait(5);
        check('0.17 cast-rejoin: a seek to an unknown position is dropped, counted', c.seeks().length === 0 && c.count('cast-rejoin') === 2 && c.details('cast-rejoin')[0] === 'dropped a seek to an unknown position, which the Chromecast would take as 0:00');
        c.player.seek(600000000);
        c.player.seek(0);
        await wait(5);
        check('0.17 cast-rejoin: ...one to a known position (0:00 too) goes out as Jellyfin sends it', c.seeks().join() === '60,0' && c.count('cast-rejoin') === 2, c.seeks().join());
    });
    test('cast-rejoin', async check => {
        const c = await castWorld(['cast-rejoin']);
        await c.playing();
        c.endOnTv();
        await wait(5);
        check('0.17 cast-rejoin: the cast stopped on the Chromecast: Jellyfin lets it go as before', c.cast.deviceState === 0 && c.pm.getCurrentPlayer() === null);
        await c.pick();
        check('0.17 cast-rejoin: a new connection after it is Jellyfin\'s own: paired, the player, identified', c.pm.getCurrentPlayer() === c.player && c.world.requests === 2 && c.cast.session.sessionId === 's2' && c.identifies() === 2 && c.count('cast-rejoin') === 1);
    });
    test('cast-rejoin', async check => {
        const c = await castWorld('f=&c=cast-rejoin');
        await c.playing();
        check('0.17 cast-rejoin check: 12.4 taking the reconnect for a new connection is the bug (and held back)', checksOf(c) === 'cast-rejoin:bug' && c.world.bar === 'Episode 1' && c.world.closed === 0 && c.identifies() === 1, checksOf(c));
        check('0.17 cast-rejoin check: ...naming the first step seen', /\(connect\)$/.test(c.w.__webClientFixes.checks[0].detail), c.w.__webClientFixes.checks[0].detail);
        await wait(10100);
        check('0.17 cast-rejoin check: ...the look for a reconnect after playbackstart ended by it: no clean pass 10 s later', checksOf(c) === 'cast-rejoin:bug', checksOf(c));
    });
    test('cast-rejoin', async check => {
        const c = await castWorld('f=&c=cast-rejoin', { jellyfin: { rejoin: true } });
        await c.playing();
        check('0.17 cast-rejoin check: a Jellyfin taking the reconnect as the same connection is a clean pass, left alone', checksOf(c) === 'cast-rejoin:clean' && c.count('cast-rejoin') === 0 && c.world.bar === 'Episode 1' && c.identifies() === 1, checksOf(c));
    });
    test('cast-rejoin', async check => {
        // A reconnect Jellyfin's onSessionConnected fails on before it gets to 'connect' or Identify (the new Session
        // refusing its listeners): it didn't take the reconnect as the same connection, so that is no clean pass.
        const c = await castWorld('f=&c=cast-rejoin', { jellyfin: { noReinit: true } });
        await c.pick();
        const broken = { sessionId: c.cast.session.sessionId, media: [], addMessageListener() { throw new Error('no listeners'); } };
        let threw = false;
        try {
            c.cast.onSessionConnected(broken);
        } catch (e) {
            threw = e.message === 'no listeners';
        }
        await wait(5);
        check('0.17 cast-rejoin check: a reconnect Jellyfin failed on halfway is no clean pass, its failure Jellyfin\'s own', threw && checksOf(c) === '' && c.count('cast-rejoin') === 0 && !Object.prototype.hasOwnProperty.call(c.cast, 'sendMessage'), checksOf(c));
    });
    test('cast-rejoin', async check => {
        // the fix's 10 s wait is noted and run out, not sat through: a slowed clock stretches a wait of the test's own
        const timers = [];
        const c = await castWorld('f=&c=cast-rejoin', { jellyfin: { noReinit: true }, before: w => noteTimers(w, timers, ms => ms === 10000) });
        await c.playing();
        await wait(1000);
        check('0.17 cast-rejoin check: a Jellyfin not setting up again on playbackstart: no reconnect, nothing said for 10 s', c.world.sessions.length === 1 && checksOf(c) === '' && pending(timers).length === 1, checksOf(c) + ' ' + JSON.stringify(timers));
        await runAll(timers);
        await wait(100);
        check('0.17 cast-rejoin check: ...none 10 s later is a clean pass', checksOf(c) === 'cast-rejoin:clean' && c.count('cast-rejoin') === 0, checksOf(c));
    });
    test('cast-rejoin', async check => {
        // the cast stopped on the TV before the app reconnected (so no reconnect), and another started within the 10 s
        const c = await castWorld('f=&c=cast-rejoin', { jellyfin: { noReinit: true } });
        const looks = [];
        noteTimers(c.w, looks, ms => ms >= 1000);
        await c.playing();
        c.cast.onSessionConnected({ sessionId: 'another', media: [], receiver: { friendlyName: 'TV' }, addMessageListener() {}, addMediaListener() {}, addUpdateListener() {}, sendMessage() {} });
        await wait(10100);
        check('0.17 cast-rejoin check: a new cast session within the 10 s is no clean pass, nor a second look', checksOf(c) === '' && looks.length === 1, `${checksOf(c)} ${JSON.stringify(looks)}`);
    });
    test('cast-rejoin', async check => {
        // A reconnect is the same session again while connected: another session (another Chromecast, the receiver
        // started again) is a connection of its own; the same one after the cast ended connects anew.
        const runs = await Promise.all([castWorld(['cast-rejoin']), castWorld(['cast-rejoin'])]);
        const [other, again] = runs;
        for (const c of runs) { await c.playing(); }
        const session = (c, id) => new c.world.sessions[0].constructor(id); // the world's own Session: what it sends is noted there
        const otherIds = other.identifies(), otherHeld = other.count('cast-rejoin');
        other.cast.sessionListener(session(other, 's9'));
        again.endOnTv();
        await wait(5);
        const againIds = again.identifies(), againHeld = again.count('cast-rejoin');
        again.cast.sessionListener(session(again, again.world.sessions[0].sessionId));
        await wait(10);
        check('0.17 cast-rejoin: another session while connected: Jellyfin\'s own connect and Identify', other.identifies() === otherIds + 1 && other.count('cast-rejoin') === otherHeld, `${other.identifies()} ${other.count('cast-rejoin')}`);
        check('0.17 cast-rejoin: the same session after the cast ended: connected anew (Identify, the Chromecast the player)', again.identifies() === againIds + 1 && again.pm.getCurrentPlayer() === again.player && again.count('cast-rejoin') === againHeld, `${again.identifies()} ${again.count('cast-rejoin')}`);
    });
    test('cast-rejoin', async check => {
        const c = await castWorld('f=&c=cast-rejoin', { jellyfin: { noReinit: true } });
        await c.playing();
        c.endOnTv();
        await wait(10100);
        check('0.17 cast-rejoin check: the cast ended before the 10 s were up: nothing said', checksOf(c) === '', checksOf(c));
    });
    test('cast-rejoin', async check => {
        const runs = await Promise.all([castWorld('f=&w=cast-rejoin'), castWorld('f=&w=cast-rejoin', { jellyfin: { rejoin: true } })]);
        for (const c of runs) {
            await c.pick();
            c.receiver.play(EPISODE);
        }
        await wait(10);
        const [buggy, fixed] = runs;
        check('0.17 cast-rejoin watch: the bug reported, the fix back on, and that reconnect held back already', checksOf(buggy) === 'cast-rejoin:bug' && modeOf(buggy.w, 'cast-rejoin') === 'fix' && buggy.world.bar === 'Episode 1' && buggy.identifies() === 1, checksOf(buggy));
        check('0.17 cast-rejoin watch: a Jellyfin without the bug: nothing reported, nothing done, still watching', !fixed.posts.length && modeOf(fixed.w, 'cast-rejoin') === 'watch' && fixed.count('cast-rejoin') === 0 && fixed.world.bar === 'Episode 1');
    });
    test('cast-rejoin', async check => {
        const c = await castWorld(['cast-rejoin'], { app: false });
        check('0.17 cast-rejoin: not the Android app (Chrome\'s cast library): nothing hooked', !Object.prototype.hasOwnProperty.call(c.cast, 'onSessionConnected') && !Object.prototype.hasOwnProperty.call(c.player, 'seek') && !c.w.__webClientFixes.found.castPlayer);
    });

    // ================================================================ app-notification (not reported)
    // The Android app's media notification as jellyfin-web fills it (mediaSessionSubscriber.ts: NativeShell.updateMediaSession,
    // which nativeshell.js hands to the app), the app's seek bar (WebappFunctionChannel.seekTo: playbackManager.seekMs(ms)
    // alone), and jellyfin-web's audio player (its .mediaPlayerAudio element, at opts.rate). The app's injected scripts set
    // NativeShell and NavigationHelper after this script starts. state: what playbackManager says plays (ticks), with
    // jellyfin-web's audio player current (use(player) makes another current). opts.other: another plugin's hook in
    // front, as it wraps NativeShell and seekMs later: jellyfin-web's data passed on, or with other.chapter set, sent as
    // a chapter under an id of its own ('<id>#<chapter>@<speed>'); its seekMs wrapper notes each seek it passes on.
    const BOOK = 'aaaa1111aaaa1111aaaa1111aaaa1111';
    const OTHER_PLAYER = otherPlayer();
    async function appNotify(fixes, opts = {}) {
        const sent = [], seeks = [];
        const state = { pos: 1200000000, paused: false, item: BOOK };
        const s = await setup(fixes, { before: win => { if (opts.app !== false) { win.NativeInterface = {}; } } });
        const audio = addMedia(s.w, 'audio');
        audio.className = 'mediaPlayerAudio hide';
        audio.playbackRate = opts.rate || 1;
        const player = htmlAudioPlayer();
        let current = player;
        const use = p => { current = p; };
        const pm = fakePm({
            getCurrentPlayer: () => current,
            getPlayerState: () => ({ NowPlayingItem: { Id: state.item }, PlayState: { PositionTicks: state.pos, IsPaused: state.paused } }),
            seekMs(ms) { seeks.push(ms); }
        });
        s.w.NativeShell = { updateMediaSession: info => sent.push(info), hideMediaSession: () => sent.push('hide') };
        s.w.NavigationHelper = { playbackManager: pm };
        await wait(10);
        const other = { chapter: false, seeks: [] };
        if (opts.other) {
            const inner = s.w.NativeShell.updateMediaSession;
            s.w.NativeShell.updateMediaSession = function (info) {
                if (other.chapter && info.action !== 'playbackstop') {
                    return inner.call(this, Object.assign({}, info, { action: 'timeupdate', itemId: info.itemId + '#2@' + audio.playbackRate, title: 'Chapter 3', duration: 400000, position: 1000 }));
                }
                return inner.apply(this, arguments);
            };
            const seekMs = pm.seekMs;
            pm.seekMs = function (ms) { other.seeks.push(ms); return seekMs.apply(this, arguments); };
        }
        const jellyfin = (over = {}) => s.w.NativeShell.updateMediaSession(Object.assign({ action: 'playbackstart', isLocalPlayer: true, itemId: BOOK, title: 'Book',
            duration: 3600000, position: 60000, canSeek: true, isPaused: false }, over));
        const media = async type => { audio.dispatchEvent(new s.w.Event(type)); await wait(10); };
        const last = () => sent[sent.length - 1];
        const count = () => appliedCount(s.w, 'app-notification');
        return Object.assign(s, { sent, seeks, state, audio, pm, player, use, jellyfin, media, last, count, other });
    }
    test('app-notification', async check => {
        const n = await appNotify(['app-notification'], { rate: 1.5 });
        n.jellyfin();
        check('0.17.2 app-notification: at 1.5x the notification gets the item in listening time, under an id with the speed', n.last().itemId === BOOK + '@1.5' &&
            n.last().duration === 2400000 && n.last().position === 40000 && n.last().title === 'Book' && n.last().canSeek === true, JSON.stringify(n.last()));
        check('0.17.2 app-notification: counted once for the item at that speed', n.count() === 1 && /Book at 1\.5x/.test(appliedDetails(n.w, 'app-notification')[0]));
        n.jellyfin({ action: 'pause', position: 90000, isPaused: true });
        check('0.17.2 app-notification: ...and jellyfin-web\'s later updates of it too, not counted again', n.last().itemId === BOOK + '@1.5' && n.last().position === 60000 && n.last().isPaused === true && n.count() === 1);
        n.pm.seekMs(20000);
        check('0.17.2 app-notification: a seek from the bar (the time alone) is multiplied back by the speed', n.seeks.join() === '30000');
        n.pm.seekMs(20000, n.player);
        check('0.17.2 app-notification: ...a seek naming its player (jellyfin-web\'s own) left alone', n.seeks.join() === '30000,20000');
        const before = n.sent.length;
        n.state.pos = 1800000000;
        await n.media('seeked');
        check('0.17.2 app-notification: a seek in the page sends the notification the position again, at the speed', n.sent.length === before + 1 && n.last().action === 'timeupdate' &&
            n.last().position === 120000 && n.last().itemId === BOOK + '@1.5' && n.last().isPaused === false, JSON.stringify(n.last()));
        n.audio.playbackRate = 1;
        await wait(10);
        check('0.17.2 app-notification: back to 1x: the item\'s own id, length and position again', n.last().itemId === BOOK && n.last().duration === 3600000 && n.last().position === 180000 && n.count() === 1, JSON.stringify(n.last()));
        n.pm.seekMs(20000);
        check('0.17.2 app-notification: ...and a seek from the bar left alone', n.seeks.slice(-1)[0] === 20000);
        n.audio.playbackRate = 2;
        await wait(10);
        check('0.17.2 app-notification: a speed change sends it at the new speed, counted', n.last().itemId === BOOK + '@2' && n.last().duration === 1800000 && n.last().position === 90000 && n.count() === 2, JSON.stringify(n.last()));
        n.w.NativeShell.hideMediaSession();
        const hidden = n.sent.length;
        await n.media('seeked');
        n.pm.seekMs(1000);
        check('0.17.2 app-notification: once hidden (playback stopped), nothing is sent again, and seeks are left alone', n.sent.length === hidden && n.last() === 'hide' && n.seeks.slice(-1)[0] === 1000);
    });
    test('app-notification', async check => {
        const n = await appNotify(['app-notification']);
        n.jellyfin();
        check('0.17.2 app-notification: at 1x jellyfin-web\'s data is passed on as it is, not counted', n.last().itemId === BOOK && n.last().position === 60000 && n.last().duration === 3600000 && n.count() === 0);
        n.state.pos = 600000000;
        await n.media('seeked');
        check('0.17.2 app-notification: a seek in the page at 1x sends the position again too', n.last().action === 'timeupdate' && n.last().position === 60000 && n.sent.length === 2);
        n.state.item = 'bbbb2222bbbb2222bbbb2222bbbb2222';
        await n.media('seeked');
        check('0.17.2 app-notification: ...but not while another item plays than the notification shows', n.sent.length === 2);
    });
    test('app-notification', async check => {
        const n = await appNotify(['app-notification'], { rate: 1.5 });
        n.jellyfin({ isLocalPlayer: false });
        check('0.17.2 app-notification: another device\'s playback (remote control) passed on as it is', n.last().itemId === BOOK && n.last().position === 60000);
        await n.media('seeked');
        n.pm.seekMs(1000);
        check('0.17.2 app-notification: ...and then nothing sent again, seeks left alone', n.sent.length === 1 && n.seeks.join() === '1000' && n.count() === 0);
    });
    test('app-notification', async check => {
        const n = await appNotify([], { rate: 1.5 });
        n.jellyfin();
        n.state.pos = 600000000;
        await n.media('seeked');
        n.pm.seekMs(20000);
        check('0.17.2 app-notification: off: the notification gets 1x figures (the bug), nothing sent again, seeks left alone', n.sent.length === 1 && n.last().itemId === BOOK &&
            n.last().position === 60000 && n.seeks.join() === '20000');
    });
    test('app-notification', async check => {
        const n = await appNotify(['app-notification'], { rate: 1.5, app: false });
        n.jellyfin();
        check('0.17.2 app-notification: not the Android app: NativeShell left alone', n.last().itemId === BOOK && n.last().position === 60000 && n.count() === 0);
    });
    test('app-notification', async check => {
        const n = await appNotify(['app-notification'], { rate: 1.5, other: true });
        n.jellyfin();
        check('0.17.2 app-notification: with another plugin\'s hook in front, jellyfin-web\'s data it passes on still gets the speed', n.last().itemId === BOOK + '@1.5' && n.last().position === 40000);
        n.pm.seekMs(20000);
        check('app-notification: ...and a seek from the bar through its seekMs wrapper in front is still multiplied back behind it', n.other.seeks.join() === '20000' && n.seeks.join() === '30000');
        n.other.chapter = true;
        n.jellyfin({ action: 'unpause' });
        check('0.17.2 app-notification: its chapter, under an id of its own, passed on as it sent it', n.last().itemId === BOOK + '#2@1.5' && n.last().position === 1000 && n.last().duration === 400000);
        const shown = n.sent.length;
        await n.media('seeked');
        n.pm.seekMs(500);
        check('0.17.2 app-notification: while its chapter shows, nothing is sent again and seeks are its own', n.sent.length === shown && n.seeks.join() === '30000,500');
        n.other.chapter = false;
        n.jellyfin({ action: 'timeupdate', position: 90000 });
        check('0.17.2 app-notification: jellyfin-web\'s own again (the hook putting it back): at the speed', n.last().itemId === BOOK + '@1.5' && n.last().position === 60000);
    });
    test('app-notification', async check => {
        // Another plugin's local player current (playbackManager's, the one mediaSessionSubscriber reports), while
        // jellyfin-web's audio element keeps the 1.5x of music it played earlier: what goes to the notification for it,
        // under the item's id (jellyfin-web's data for it) or ids of its own, passes as it was sent, and its seeks are its
        // own. Then the same after jellyfin-web's audio player showed at 1.5x.
        const runs = await Promise.all([appNotify(['app-notification'], { rate: 1.5 }), appNotify(['app-notification'], { rate: 1.5, other: true })]);
        const [fresh, after] = runs;
        fresh.use(OTHER_PLAYER);
        fresh.jellyfin();
        check('app-notification: another plugin\'s player at 1x: its data passed on as it is (the item\'s own id, figures not divided), not counted', fresh.last().itemId === BOOK && fresh.last().position === 60000 &&
            fresh.last().duration === 3600000 && fresh.count() === 0, JSON.stringify(fresh.last()));
        fresh.pm.seekMs(20000);
        const shown = fresh.sent.length;
        await fresh.media('seeked');
        await fresh.media('ratechange');
        check('app-notification: ...its seeks from the bar left alone, and jellyfin-web\'s element seeking or changing speed sends nothing', fresh.seeks.join() === '20000' && fresh.sent.length === shown);
        fresh.jellyfin({ itemId: BOOK + '@1.25', duration: 2880000, position: 48000 });
        const file = fresh.last();
        fresh.jellyfin({ itemId: BOOK + '#2@1.25', duration: 320000, position: 800 });
        check('app-notification: ...and what it sends under ids of its own (\'<id>@<rate>\', \'<id>#<chapter>@<speed>\') untouched', file.itemId === BOOK + '@1.25' && file.position === 48000 && file.duration === 2880000 &&
            fresh.last().itemId === BOOK + '#2@1.25' && fresh.last().position === 800 && fresh.last().duration === 320000 && fresh.count() === 0);
        after.jellyfin();
        check('app-notification: jellyfin-web\'s audio player first: at the speed', after.last().itemId === BOOK + '@1.5' && after.count() === 1);
        after.use(OTHER_PLAYER);
        after.jellyfin({ action: 'timeupdate', position: 90000 });
        check('app-notification: ...then another plugin\'s player current: its data passed on as it is', after.last().itemId === BOOK && after.last().position === 90000 && after.last().duration === 3600000 && after.count() === 1, JSON.stringify(after.last()));
        after.pm.seekMs(20000);
        const now = after.sent.length;
        await after.media('seeked');
        check('app-notification: ...its seeks from the bar left alone, behind another plugin\'s seekMs wrapper too, and nothing sent again', after.seeks.join() === '20000' && after.other.seeks.join() === '20000' && after.sent.length === now);
    });
    test('app-notification', async check => {
        // Not checked (the app ignores a speed in the data): jellyfin-web sending one someday is sent in listening time
        // all the same, without it, so an app that read it couldn't apply it twice; and nothing is ever judged.
        const runs = await Promise.all([appNotify(['app-notification'], { rate: 1.5 }), appNotify('f=&c=app-notification', { rate: 1.5 }), appNotify('f=&w=app-notification', { rate: 1.5 })]);
        const [sped, asked, watched] = runs;
        sped.jellyfin({ playbackRate: 1.5 });
        check('0.18.1 app-notification: jellyfin-web sending the speed: still sent in listening time, without the speed', sped.last().itemId === BOOK + '@1.5' && sped.last().position === 40000 &&
            sped.last().duration === 2400000 && !('playbackRate' in sped.last()) && sped.count() === 1, JSON.stringify(sped.last()));
        sped.state.pos = 600000000;
        await sped.media('seeked');
        sped.pm.seekMs(20000);
        check('0.18.1 app-notification: ...after a seek in the page too, and a seek from the bar multiplied back', sped.last().position === 40000 && !('playbackRate' in sped.last()) && sped.seeks.join() === '30000', JSON.stringify(sped.last()));
        asked.jellyfin();
        asked.jellyfin({ playbackRate: 1.5 });
        watched.jellyfin();
        check('0.18.1 app-notification: never judged, even in a mode the server never sends it (checking: fixed; watching: left as it is)', !checks(asked.posts).length && !checks(watched.posts).length &&
            asked.last().itemId === BOOK + '@1.5' && watched.last().itemId === BOOK && watched.last().position === 60000, checks(asked.posts).concat(checks(watched.posts)).join());
    });

    // ================================================================ nowplaying-stop
    // Now Playing (hash, #/queue unless given) on a phone (layout 'desktop': not), Emby.Page.back counted (backs());
    // lateEvents: Events set 0.6 s after the script, as on a slow start. jellyfinTrigger: jellyfin-web's own trigger.
    const npRun = async (query, opts = {}) => {
        const events = jellyfinEvents(), jellyfinTrigger = events.trigger;
        let backs = 0;
        const env = await setup(query, { hash: opts.hash || '#/queue', events: !opts.lateEvents && events, before: win => { win.Emby = { Page: { back() { backs++; return Promise.resolve(); } } }; } });
        if (opts.lateEvents) { await wait(600); env.w.Events = events; }
        if (opts.layout !== 'desktop') { env.doc.documentElement.classList.add('layout-mobile'); }
        await wait(300);
        return Object.assign(env, { events, jellyfinTrigger, backs: () => backs });
    };
    test('nowplaying-stop', async check => {
        const s = await npRun(['nowplaying-stop'], { layout: 'desktop' });
        const player = {}, ran = [];
        s.events.on(player, 'playbackstop', () => ran.push('bar'));
        // like remotecontrol.js in the phone layout: fails before its appRouter.back()
        s.events.on(player, 'playbackstop', (e, state) => { ran.push('nowplaying'); if (!state.NextMediaType) { const item = undefined; return item.Type; } });
        s.events.on(player, 'playbackstop', () => ran.push('after'));
        const threw = throws(() => s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]));
        check('stop: a failing listener no longer stops the rest (or playbackManager\'s clean-up)', !threw && ran.join(',') === 'bar,nowplaying,after', ran.join(','));
        check('stop: Now Playing closed as it meant to', s.backs() === 1);
        check('stop: counted and noted', appliedCount(s.w, 'nowplaying-stop') === 1 && /asked Jellyfin to close Now Playing/.test(logDetail(s.w, 0)));
        await wait(50);
        check('stop: reported', reported(s.posts).some(p => p.Fix === 'nowplaying-stop'));
    });
    test('nowplaying-stop', async check => {
        const s = await npRun(['nowplaying-stop'], { layout: 'desktop' });
        const player = {};
        s.events.on(player, 'playbackstop', () => { s.w.Emby.Page.back(); }); // a listener already went back
        s.events.on(player, 'playbackstop', () => { throw new Error('x'); });
        s.events.trigger(player, 'playbackstop', [{}]);
        check('stop: no second back when a listener already went back', s.backs() === 1);
    });
    test('nowplaying-stop', async check => {
        const s = await npRun(['nowplaying-stop'], { layout: 'desktop' });
        const player = {};
        s.events.on(player, 'playbackstop', () => { throw new Error('x'); });
        s.events.trigger(player, 'playbackstop', [{ NextMediaType: 'Audio' }]);
        check('stop: next item coming: stays on Now Playing', s.backs() === 0);
    });
    test('nowplaying-stop', async check => {
        const s = await npRun(['nowplaying-stop'], { hash: '#/home', layout: 'desktop' });
        const player = {};
        s.events.on(player, 'playbackstop', () => { throw new Error('x'); });
        s.events.trigger(player, 'playbackstop', [{}]);
        check('stop: away from Now Playing: no back', s.backs() === 0 && appliedCount(s.w, 'nowplaying-stop') === 1);
    });
    test('nowplaying-stop', async check => {
        const s = await npRun(['nowplaying-stop'], { layout: 'desktop', lateEvents: true });
        const player = {};
        s.events.on(player, 'timeupdate', () => { throw new Error('x'); });
        let otherThrew = false;
        try { s.events.trigger(player, 'timeupdate'); } catch (e) { otherThrew = true; }
        check('stop: Events set after this script are guarded too; other events dispatched as Jellyfin does', s.w.Events.trigger !== s.jellyfinTrigger && otherThrew);
        const okPlayer = {}, seen = [];
        s.events.on(okPlayer, 'playbackstop', (e, st) => seen.push(e.type + ':' + st.x));
        s.events.trigger(okPlayer, 'playbackstop', [{ x: 1 }]);
        s.events.trigger({}, 'playbackstop', []);
        check('stop: normal stops unchanged (same arguments), no back, nothing counted', seen.join() === 'playbackstop:1' && s.backs() === 0 && !appliedCount(s.w, 'nowplaying-stop'));
    });
    test('nowplaying-stop', async check => {
        const events = jellyfinEvents(), jellyfinTrigger = events.trigger;
        const { w } = await setup(['nowplaying-stop'], { events: events });
        check('0.13 timer: Events already there: guarded at once', stopGuarded(w.Events, jellyfinTrigger));
    });
    test('nowplaying-stop', async check => {
        // nowplaying-stop: when a listener of playbackManager's own stop event fails with something next (its stop
        // info says nextMediaType), Now Playing must not be closed.
        const events = jellyfinEvents();
        let backs = 0;
        const { w } = await setup(['nowplaying-stop'], {
            hash: '#/queue',
            before: win => {
                win.Events = events;
                win.Emby = { Page: { back() { backs++; } } };
                win.document.documentElement.classList.add('layout-mobile');
            }
        });
        const pm = {};
        w.Events.on(pm, 'playbackstop', () => { throw new Error('a listener failed'); });
        w.Events.trigger(pm, 'playbackstop', [{ player: {}, state: {}, nextItem: { Id: 'song2' }, nextMediaType: 'Audio' }]);
        check('bug hunt: nowplaying-stop stays on Now Playing when something plays next (stop info nextMediaType)', backs === 0);
    });
    test('nowplaying-stop', async check => {
        // Jellyfin's router failing to go back as the fix closes Now Playing (a step the fix takes): every listener ran
        // once, nothing thrown into the code that fired the stop, contained but not counted as closed, the failure listed.
        const s = await npRun(['nowplaying-stop'], { layout: 'desktop' });
        s.w.Emby.Page.back = () => { throw new Error('no history'); };
        const player = {}, ran = [];
        s.events.on(player, 'playbackstop', () => ran.push('bar'));
        s.events.on(player, 'playbackstop', () => { ran.push('nowplaying'); throw new Error('x'); });
        s.events.on(player, 'playbackstop', () => ran.push('after'));
        const threw = throws(() => s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]));
        const failed = s.w.__webClientFixes.failed, details = appliedDetails(s.w, 'nowplaying-stop');
        check('stop: Jellyfin\'s back failing as the fix closes Now Playing: each listener ran once, nothing thrown, contained without "closed Now Playing", the failure listed', !threw && ran.join() === 'bar,nowplaying,after' && details.join() === 'x' && failed.join() === 'could not hook closing Now Playing: no history', threw + ' ' + ran.join() + ' ' + details.join() + ' ' + failed.join(' | '));
    });
    test('nowplaying-stop', async check => {
        // jellyfin-web's back is async (router/appRouter.js:58): its promise refusing, later, is listed, and no unhandled
        // rejection is left.
        const s = await npRun(['nowplaying-stop'], { layout: 'desktop' });
        s.w.Emby.Page.back = async () => { throw new Error('no history yet'); };
        const player = {};
        s.events.on(player, 'playbackstop', () => { throw new Error('x'); });
        s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]);
        await wait(10);
        const failed = s.w.__webClientFixes.failed, details = appliedDetails(s.w, 'nowplaying-stop');
        check('stop: Jellyfin\'s async back refusing as the fix closes Now Playing: the failure listed, the count saying only that it asked', failed.join() === 'could not hook closing Now Playing: no history yet' && details.join() === 'x; asked Jellyfin to close Now Playing', failed.join(' | ') + ' ' + details.join());
    });
    test('nowplaying-stop', async check => {
        // The fix failing after the listeners ran (here the stop's state unreadable to it): each listener ran once (not
        // run again by onTrigger), nothing thrown, the failure listed under a name of its own.
        const s = await npRun(['nowplaying-stop'], { layout: 'desktop' });
        const player = {}, ran = [];
        s.events.on(player, 'playbackstop', () => { ran.push('nowplaying'); throw new Error('x'); });
        s.events.on(player, 'playbackstop', () => ran.push('after'));
        const state = { get NextMediaType() { if (ran.length === 2) { throw new Error('no state'); } return null; } }; // once they ran
        const threw = throws(() => s.events.trigger(player, 'playbackstop', [state]));
        const failed = s.w.__webClientFixes.failed;
        check('stop: the fix failing after the listeners ran: each ran once, nothing thrown, listed as its own', !threw && ran.join() === 'nowplaying,after' && failed.join() === 'could not hook a playbackstop after its listeners: no state', threw + ' ' + ran.join() + ' ' + failed.join(' | '));
    });

    // Checking and watching
    const nowPlaying = (events, player, failing) => {
        events.on(player, 'playbackstop', () => {});
        events.on(player, 'playbackstop', (e, state) => { if (!state.NextMediaType) { if (failing) { const item = undefined; return item.Type; } } });
    };
    test('nowplaying-stop', async check => {
        const s = await npRun('f=&c=nowplaying-stop');
        const player = {};
        nowPlaying(s.events, player, false);
        s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]);
        await wait(30);
        check('stop check: Now Playing got through a stop with nothing next: clean', checksOf(s) === 'nowplaying-stop:clean' && s.backs() === 0, checksOf(s));
        s.events.trigger({ player }, 'playbackstop', [{ player, state: {} }]);
    });
    test('nowplaying-stop', async check => {
        // A cast video's stop with Now Playing open: remotecontrol.js reads item.Type only when no video plays, so the
        // stop gets through whatever Jellyfin's state; it says nothing either way (review).
        const s = await npRun('f=&c=nowplaying-stop');
        const player = {};
        nowPlaying(s.events, player, false);
        s.events.trigger(player, 'playbackstop', [{ NextMediaType: null, NowPlayingItem: { Id: 'film', MediaType: 'Video' } }]);
        await wait(30);
        check('0.15 stop check: a video\'s stop isn\'t counted as a clean pass', checks(s.posts).length === 0, checksOf(s));
    });
    test('nowplaying-stop', async check => {
        const s = await npRun('f=&c=nowplaying-stop');
        const player = {};
        nowPlaying(s.events, player, true);
        const threw = throws(() => s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]));
        await wait(30);
        check('stop check: the failing listener: contained, Now Playing closed, told as the bug', !threw && s.backs() === 1 && checksOf(s) === 'nowplaying-stop:bug' && appliedCount(s.w, 'nowplaying-stop') === 1, checksOf(s));
    });
    test('nowplaying-stop', async check => {
        const runs = await Promise.all([npRun('f=&c=nowplaying-stop', { layout: 'desktop' }), npRun('f=&c=nowplaying-stop', { hash: '#/home' }), npRun('f=&c=nowplaying-stop')]);
        const player = {};
        nowPlaying(runs[0].events, player, false);
        runs[0].events.trigger(player, 'playbackstop', [{}]);
        nowPlaying(runs[1].events, player, false);
        runs[1].events.trigger(player, 'playbackstop', [{}]);
        const pm = {};
        runs[2].events.on(pm, 'playbackstop', () => {});
        runs[2].events.trigger(pm, 'playbackstop', [{ player, state: {}, nextMediaType: null }]);
        nowPlaying(runs[2].events, player, false);
        runs[2].events.trigger(player, 'playbackstop', [{ NextMediaType: 'Audio' }]);
        await wait(30);
        check('stop check: not the situation (computer layout, Now Playing closed, playbackManager\'s own event, a next item): nothing told', runs.every(r => checks(r.posts).length === 0), runs.map(r => checksOf(r)).join(' / '));
    });
    test('nowplaying-stop', async check => {
        const s = await npRun('f=&w=nowplaying-stop');
        const player = {}, ran = [];
        nowPlaying(s.events, player, true);
        s.events.on(player, 'playbackstop', () => ran.push('after'));
        const threw = throws(() => s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]));
        await wait(30);
        check('stop watch: Jellyfin\'s own trigger runs as it is (the error goes on), told as the bug', threw && ran.length === 0 && s.backs() === 0 && checksOf(s) === 'nowplaying-stop:bug', checksOf(s));
        let threwAgain = false;
        try { s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]); } catch (e) { threwAgain = true; }
        check('stop watch: from then on the fix is on here', !threwAgain && ran.length === 1 && s.backs() === 1 && modeOf(s.w, 'nowplaying-stop') === 'fix');
    });
    test('nowplaying-stop', async check => {
        const s = await npRun('f=&w=nowplaying-stop');
        const player = {};
        nowPlaying(s.events, player, false);
        s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]);
        await wait(30);
        check('stop watch: a clean stop tells nothing', s.posts.length === 0);
    });
    test('nowplaying-stop', async check => {
        // nowplaying-stop alone in a browser finds playbackManager itself (no other fix asks for it), so a stop while a
        // video plays, with nothing in the stop's own state saying so (a cast's), isn't taken for a clean pass.
        const s = await npRun('f=&c=nowplaying-stop');
        const pm = fakePm({ isPlayingVideo: () => true });
        s.events.on(pm, 'playbackstart', () => {}); // jellyfin-web subscribing to playbackManager's events
        const player = {};
        nowPlaying(s.events, player, false);
        s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]);
        await wait(30);
        check('0.15 stop check: playbackManager found by this fix alone: a stop while a video plays isn\'t a clean pass', s.w.__webClientFixes.found.playbackManager === true && checks(s.posts).length === 0, checksOf(s));
    });
    test('nowplaying-stop', async check => {
        // The next episode (autoplay on): playbackManager's onPlaybackChanging clears the player's streamInfo, then fires
        // its own playbackstop inside the play's promise chain, while isPlayingVideo() (currentSrc still set) reads
        // streamInfo.mediaType and throws. 0.15.0.0 and 0.16.0.0 asked it first, so the throw rejected the play: "There
        // was an error processing the request", and no next episode.
        const run = async query => {
            const t = await jellyfinPlayback(query, { hash: '#/queue', before: win => { win.document.documentElement.classList.add('layout-mobile'); } });
            const { w, pm } = t, player = {}, heard = [];
            let moving = false, threw = null;
            nowPlaying(w.Events, player, false);
            w.Events.on(player, 'playbackstop', () => heard.push('player'));
            w.Events.on(pm, 'playbackstop', (e, info) => {
                heard.push('pm:' + info.nextMediaType);
                if (moving || !throws(() => pm.isPlayingVideo())) { return; }
                moving = true;
                // a stop that passes every other test of the situation: playbackManager is asked, and throws
                try { w.Events.trigger(player, 'playbackstop', [{ NextMediaType: null, NowPlayingItem: { MediaType: 'Audio' } }]); } catch (e2) { threw = e2; }
            });
            await pm.play({ items: [filmItem('ep1'), filmItem('ep2')], fullscreen: true });
            await t.started(0);
            t.media.finish(t.lastElement());
            await t.started(1);
            await wait(30);
            const played = pm.messages.length ? 'error dialog: ' + pm.messages.join() : t.startedItems();
            const fellBack = w.__webClientFixes.failed.some(text => /^could not hook the event /.test(text));
            w.close();
            return Object.assign(t, { moving, played, heard, threw, fellBack });
        };
        const [fix, chk] = [await run('f=nowplaying-stop'), await run('f=&c=nowplaying-stop')];
        check('0.16.1 next episode: playbackManager\'s stop while it moves on (isPlayingVideo throwing) doesn\'t stop the play', [fix, chk].every(r => r.moving && r.played === 'ep1,ep2'), fix.played + ' / ' + chk.played);
        check('0.16.1 next episode: every listener heard both stops, nothing thrown, the fix still running them (no fallback)', [fix, chk].every(r => r.heard.join() === 'pm:Video,pm:Video,player' && !r.threw && !r.fellBack), [fix, chk].map(r => r.heard.join() + ':' + r.threw + ':' + r.fellBack).join(' / '));
        check('0.16.1 next episode: isPlayingVideo throwing is not a clean pass (nothing told), nothing counted', checks(chk.posts).length === 0 && !appliedCount(fix.w, 'nowplaying-stop'), checksOf(chk));
    });
    test('nowplaying-stop', async check => {
        // The shared Events.trigger wrapper: a fix's handler throwing before it dispatched hands the event to Jellyfin's
        // own trigger (here: reading the listeners off the player throws `thrown` once, for the fix's read only).
        const failOnce = async thrown => {
            const s = await npRun('f=nowplaying-stop');
            const player = {}, ran = [];
            s.events.on(player, 'playbackstop', () => ran.push('bar'));
            const list = player._callbacks;
            let reads = 0;
            Object.defineProperty(player, '_callbacks', { get() { if (reads++ === 0) { throw thrown; } return list; }, set() { } });
            const threw = throws(() => s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]));
            const failed = s.w.__webClientFixes.failed;
            s.w.close();
            return { threw, ran: ran.join(), failed, says: threw + ' ' + ran.join() + ' ' + failed.join(' | ') };
        };
        const plain = await failOnce(new TypeError('not now'));
        check('0.16.1 onTrigger: a handler failing before it dispatched: Jellyfin\'s own trigger runs the event, nothing thrown, the failure listed', !plain.threw && plain.ran === 'bar' && plain.failed.includes('could not hook the event playbackstop: not now'), plain.says);
        // ...and when what it throws can't even be turned into text (an object with no prototype)
        const odd = await failOnce(Object.create(null));
        check('onTrigger: ...a throw that can\'t be read: the event still runs, nothing thrown, listed as unreadable', !odd.threw && odd.ran === 'bar' && odd.failed.includes('could not hook the event playbackstop: an error that can\'t be read'), odd.says);
    });
    test('nowplaying-stop', async check => {
        // Another playbackstop listener failing (any page, any layout) isn't Now Playing's failure: only a TypeError in
        // its situation is (remotecontrol.js reads item.Type on undefined) (bug review).
        const otherFailure = async (query, opts) => {
            const s = await npRun(query, opts);
            const player = {};
            s.events.on(player, 'playbackstop', () => { throw opts.error || new Error('a plugin\'s listener failed'); });
            try { s.events.trigger(player, 'playbackstop', [opts.state || { NextMediaType: null }]); } catch (e) { s.threw = true; }
            await wait(30);
            return s;
        };
        const runs = await Promise.all([
            otherFailure('f=&w=nowplaying-stop', { layout: 'desktop', error: new TypeError('x is undefined') }),
            otherFailure('f=&w=nowplaying-stop', { hash: '#/home', error: new TypeError('x is undefined') }),
            otherFailure('f=&w=nowplaying-stop', {}),
            otherFailure('f=&c=nowplaying-stop', { layout: 'desktop', error: new TypeError('x is undefined') }),
            otherFailure('f=&c=nowplaying-stop', { state: { NextMediaType: null, NowPlayingItem: { MediaType: 'Video' } }, error: new TypeError('x is undefined') }),
            otherFailure('f=&c=nowplaying-stop', {})
        ]);
        const [watchDesktop, watchHome, watchOther, checkDesktop, checkVideo, checkOther] = runs;
        check('0.15 stop watch: another listener failing (computer layout, away from Now Playing, not a TypeError): not told, still off, the error goes on', [watchDesktop, watchHome, watchOther].every(r => !r.posts.length && r.threw && modeOf(r.w, 'nowplaying-stop') === 'watch'), [watchDesktop, watchHome, watchOther].map(r => checksOf(r) + ':' + r.threw).join(' / '));
        check('0.15 stop check: ...nor told while checking (still contained)', [checkDesktop, checkVideo, checkOther].every(r => !checks(r.posts).length && !r.threw && appliedCount(r.w, 'nowplaying-stop') === 1), [checkDesktop, checkVideo, checkOther].map(r => checksOf(r)).join(' / '));
    });
    // Another plugin's local player, and Jellyfin's audio player, for the tests below.
    test('nowplaying-stop', async check => {
        // Another plugin's player stopping in the bug's situation (Now Playing open in the phone layout, a listener of its
        // stop failing as Now Playing's does), and playbackManager's stop naming it failing a listener: left to the
        // trigger as it is in every mode (that plugin guards its own): the error goes on, nothing contained, closed or
        // told. Jellyfin's audio player stopping the same way on that page is still the fix's.
        const run = async query => {
            const s = await npRun(query);
            const other = otherPlayer(), audio = htmlAudioPlayer(), pm = {};
            nowPlaying(s.events, other, true);
            s.events.on(pm, 'playbackstop', (e, info) => { if (info.player === other) { throw new TypeError('x is undefined'); } });
            const threw = [[other, [{ NextMediaType: null }]], [pm, [{ player: other, state: {} }]]].map(([obj, args]) => {
                try { s.events.trigger(obj, 'playbackstop', args); return false; } catch (e) { return true; }
            });
            await wait(30);
            const r = { threw, otherPosts: checksOf(s), otherApplied: appliedCount(s.w, 'nowplaying-stop'), otherBacks: s.backs() };
            nowPlaying(s.events, audio, true);
            try { s.events.trigger(audio, 'playbackstop', [{ NextMediaType: null }]); } catch (e) { r.audioThrew = true; }
            await wait(30);
            Object.assign(r, { posts: checksOf(s), applied: appliedCount(s.w, 'nowplaying-stop'), backs: s.backs() });
            s.w.close();
            return r;
        };
        const [fix, chk, watch] = await Promise.all(['f=nowplaying-stop', 'f=&c=nowplaying-stop', 'f=&w=nowplaying-stop'].map(run));
        check('stop: another plugin\'s player\'s stop, its own and playbackManager\'s: the trigger as it is (the error goes on), nothing contained, closed or told, in every mode', [fix, chk, watch].every(r => r.threw.join() === 'true,true' && !r.otherPosts && !r.otherApplied && !r.otherBacks), JSON.stringify([fix, chk, watch]));
        check('stop: ...Jellyfin\'s audio player\'s stop on that page: contained and Now Playing closed (on), the bug told (checking, watching)', !fix.audioThrew && fix.applied === 1 && fix.backs === 1 && !chk.audioThrew && chk.posts === 'nowplaying-stop:bug' && chk.applied === 1 && watch.audioThrew && watch.posts === 'nowplaying-stop:bug', JSON.stringify([fix, chk, watch]));
    });
    test('nowplaying-stop', async check => {
        // Every one of Jellyfin's own local players (jellyfin-web's, Jellyfin Desktop's, and the Android, iOS and Xbox
        // apps' own) stopping with Now Playing open in the phone layout: the failing listener contained and Now Playing
        // closed, as for jellyfin-web's audio player (review: the iOS and Xbox apps' players were left out at first).
        const ids = ['htmlaudioplayer', 'htmlvideoplayer', 'photoplayer', 'bookplayer', 'pdfplayer', 'comicsplayer', 'youtubeplayer',
            'mpvaudioplayer', 'mpvvideoplayer', 'exoplayer', 'externalplayer', 'expoaudioplayer', 'expovideoplayer',
            'uwpmediaplayervideoplayer', 'uwpvlcvideoplayer'];
        const runs = await Promise.all(ids.map(async id => {
            const s = await npRun('f=nowplaying-stop');
            const player = { id, name: id, isLocalPlayer: true };
            nowPlaying(s.events, player, true);
            const threw = throws(() => s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]));
            await wait(30);
            const r = { id, threw, applied: appliedCount(s.w, 'nowplaying-stop'), backs: s.backs() };
            s.w.close();
            return r;
        }));
        const missed = runs.filter(r => r.threw || r.applied !== 1 || r.backs !== 1);
        check('stop: each of Jellyfin\'s own players\' stops contained and Now Playing closed, the iOS and Xbox apps\' too', !missed.length, JSON.stringify(missed));
    });
    test('nowplaying-stop', async check => {
        // Another plugin guarding its own player's playbackstop with a wrapper of Events.trigger of its own (it runs that
        // stop's listeners each on its own), put there before this script's or after it: its player's stops reach its
        // guard, whichever wrapped first, and Jellyfin's audio player's stop is still this fix's.
        const guard = (events, other, guarded) => {
            const before = events.trigger;
            events.trigger = function (obj, type, args) {
                const info = args && args[0];
                if (type !== 'playbackstop' || (obj !== other && !(info && info.player === other))) { return before.apply(this, arguments); }
                guarded.push(obj === other ? 'own' : 'playbackManager\'s');
                ((obj._callbacks || {})[type] || []).slice(0).forEach(fn => { try { fn.apply(obj, [{ type }].concat(args)); } catch (e) { /* its own guard */ } });
                return undefined;
            };
        };
        const run = async first => {
            const events = jellyfinEvents(), other = otherPlayer(), audio = htmlAudioPlayer(), pm = {}, guarded = [], heard = [];
            if (first) { guard(events, other, guarded); }
            const s = await setup(['nowplaying-stop'], { hash: '#/queue', events: events, before: win => { win.Emby = { Page: { back() {} } }; } });
            s.doc.documentElement.classList.add('layout-mobile');
            await wait(50);
            if (!first) { guard(events, other, guarded); }
            nowPlaying(events, other, true);
            events.on(other, 'playbackstop', () => heard.push('own'));
            events.on(pm, 'playbackstop', () => heard.push('playbackManager\'s'));
            nowPlaying(events, audio, true);
            const threw = throws(() => {
                events.trigger(other, 'playbackstop', [{ NextMediaType: null }]);
                events.trigger(pm, 'playbackstop', [{ player: other, state: {} }]);
                events.trigger(audio, 'playbackstop', [{ NextMediaType: null }]);
            });
            const r = { guarded: guarded.join(), heard: heard.join(), threw, applied: appliedDetails(s.w, 'nowplaying-stop') };
            s.w.close();
            return r;
        };
        const [first, after] = await Promise.all([run(true), run(false)]);
        check('stop: another plugin\'s guard of Events.trigger, put there before this script\'s or after: its player\'s stops reach it, every listener heard them, nothing thrown', [first, after].every(r => r.guarded === 'own,playbackManager\'s' && r.heard === 'own,playbackManager\'s' && !r.threw), JSON.stringify([first, after]));
        check('stop: ...and only Jellyfin\'s audio player\'s stop was this fix\'s, in either order', [first, after].every(r => r.applied.length === 1), JSON.stringify([first, after]));
    });

    // ================================================================ mouse-cursor (jellyfin-web #8716)
    // The video page hides the pointer with its controls (body.mouseIdle) and triggers SHOW_VIDEO_OSD; jellyfin-web's
    // mouseManager shows it on a mouse move only outside the phone layout. opts.fixed: a Jellyfin that does in every layout.
    const cursor = async (fixes, opts = {}) => {
        const events = jellyfinEvents();
        const s = await setup(fixes, {
            hash: '#/video',
            before: win => {
                win.document.documentElement.classList.add(opts.layout || 'layout-mobile');
                win.Events = events;
                if (opts.fixed) { // mouseManager's onPointerMove, which notes the first move only
                    let moves = 0;
                    win.document.addEventListener('pointermove', () => { if (moves++) { win.document.body.classList.remove('mouseIdle'); } });
                }
            }
        });
        let x = 100;
        const move = async (type = 'mouse', dx = 50) => {
            x += dx;
            const e = new s.w.MouseEvent('pointermove', { bubbles: true, screenX: x, screenY: 300 });
            Object.defineProperty(e, 'pointerType', { value: type });
            s.doc.body.dispatchEvent(e);
            await wait(10);
        };
        const osd = shown => events.trigger(s.doc, 'SHOW_VIDEO_OSD', [shown]);
        const hide = () => { s.doc.body.classList.add('mouseIdle'); osd(false); }; // hideOsd
        const hidden = () => s.doc.body.classList.contains('mouseIdle');
        const count = () => appliedCount(s.w, 'mouse-cursor');
        return Object.assign(s, { events, move, osd, hide, hidden, count });
    };
    test('mouse-cursor', async check => {
        const c = await cursor(['mouse-cursor']);
        c.hide();
        await c.move(); // the first move only notes where the mouse is, as mouseManager does
        await c.move('mouse', 5);
        check('0.15 mouse-cursor: a first move, and one under 10 px, don\'t count', c.hidden() && c.count() === 0);
        await c.move();
        check('0.15 mouse-cursor: the mouse moving shows the pointer again', !c.hidden() && c.count() === 1);
        c.osd(false); // the controls fade again: Jellyfin, counting it hidden, doesn't hide it
        check('0.15 mouse-cursor: hidden again with the controls', c.hidden());
        await c.move();
        check('0.15 mouse-cursor: ...and shown by the next move', !c.hidden() && c.count() === 2);
        c.doc.body.classList.add('mouseIdle'); // hidden, but not by the controls fading
        await c.move();
        check('0.15 mouse-cursor: not listening once it was looked at, until the controls fade again', c.hidden() && c.count() === 2);
    });
    test('mouse-cursor', async check => {
        const c = await cursor(['mouse-cursor']);
        c.hide();
        await c.move('touch');
        await c.move('touch');
        await c.move('pen');
        await c.move('pen');
        check('0.15 mouse-cursor: touch and pens left alone', c.hidden() && c.count() === 0);
    });
    test('mouse-cursor', async check => {
        const c = await cursor(['mouse-cursor'], { layout: 'layout-desktop' });
        c.hide();
        await c.move();
        await c.move();
        check('0.15 mouse-cursor: desktop layout (Jellyfin\'s own mouseManager there): not listening', c.hidden() && c.count() === 0);
        c.doc.documentElement.classList.replace('layout-desktop', 'layout-mobile');
        c.hide();
        await c.move(); // the first move it hears only notes where the mouse is
        await c.move();
        check('0.15 mouse-cursor: switched to the phone layout, the controls fading: listening from then', !c.hidden() && c.count() === 1);
        c.doc.documentElement.classList.replace('layout-mobile', 'layout-desktop');
        c.hide();
        await c.move();
        await c.move();
        check('0.15 mouse-cursor: ...and back to the desktop layout: not any more', c.hidden() && c.count() === 1);
    });
    test('mouse-cursor', async check => {
        // The controls fading, then the mouse moving twice (the first move only notes where it is).
        await cases(check, cursor, async c => { c.hide(); await c.move(); await c.move(); }, [
            ['0.15 mouse-cursor: off: the pointer stays hidden (the bug)', [[]], c => c.hidden() && c.count() === 0],
            ['0.15 mouse-cursor check: the pointer staying hidden is the bug (and repaired)', ['f=&c=mouse-cursor'], c => checksOf(c) === 'mouse-cursor:bug' && !c.hidden()],
            ['0.15 mouse-cursor check: Jellyfin showing it is a clean pass', ['f=&c=mouse-cursor', { fixed: true }], c => checksOf(c) === 'mouse-cursor:clean' && c.count() === 0],
            ['0.15 mouse-cursor check: the desktop layout tells nothing', ['f=&c=mouse-cursor', { layout: 'layout-desktop' }], c => c.posts.length === 0],
            ['0.15 mouse-cursor watch: the bug reported, the fix back on, the pointer shown', ['f=&w=mouse-cursor'], c => checksOf(c) === 'mouse-cursor:bug' && modeOf(c.w, 'mouse-cursor') === 'fix' && !c.hidden() && c.count() === 1]
        ]);
    });
    test('mouse-cursor', async check => {
        const c = await cursor(['mouse-cursor'], { fixed: true });
        c.hide();
        await c.move();
        await c.move();
        c.osd(false);
        check('0.15 mouse-cursor: Jellyfin showing it itself: not counted, and not hidden again by the fix', !c.hidden() && c.count() === 0);
    });

    // ================================================================ home-empty (not reported)
    // jellyfin-web's query cache (jellyfinQueries) as far as a cancelled fetch goes: a call joining a query's fetch gets
    // the fetch's own promise, which, cancelled with revert as the last watcher goes (Query.removeObserver, when the
    // query function read its signal; without, only its retries stop), rejects with the CancelledError, while the call
    // that started the fetch gets the answer the query had; a sign-out's removal cancels it silently.
    // The phone back from a landscape video: the user views (['User', <id>, 'Views', ...]) answered 70 s ago and watched
    // by the fixed side menu, which fetches them again as home is rebuilt; home (loadSections) waits on them through
    // opts.via ('fetchQuery', 12.4, or 'query', master); the phone turns upright and the fixed menu goes (opts.swiped:
    // the swiped menu's list mounts at once, fetching too; by default it isn't mounted while closed). The page loads at
    // 1000 s. load(): home's call, its outcome kept; turn(): the menu swapping; requests: the server's, each held
    // ({ aborted, answer, fail }) until answer(i) answers it; scans(): how often the cache was searched (find, findAll)
    // rather than looked up by hash, by anyone: TanStack's own invalidate, cancel and remove search it too, and none of
    // those run here unless a test makes them. opts.views: more of the views query's options; opts.noSignal: a query function
    // that doesn't read its signal; opts.revertJoined: a TanStack that gives a joined call the answer the query went
    // back to (one that fixed the bug).
    const USER = 'bbbb2222bbbb2222bbbb2222bbbb2222';
    const VIEWS = ['User', USER, 'Views', { userId: USER }];
    const views = () => ({ Items: [{ Id: 'movies', Name: 'Movies' }] });
    async function homeEmpty(fixes, opts = {}) {
        const clock = 1000000;
        const s = await setup(fixes, { react: true, before: win => { win.Date.now = () => clock; } });
        const client = jellyfinQueries(s.w, { master: opts.via === 'query' }), cache = client.getQueryCache(), requests = [];
        if (opts.revertJoined) {
            const own = client.fetchQuery, { isCancelledError } = coreOf.get(client);
            client.fetchQuery = function (o) {
                return own.apply(this, arguments).catch(e => {
                    const data = this.getQueryData(o.queryKey);
                    if (isCancelledError(e) && e.revert && data !== undefined) { return data; }
                    throw e;
                });
            };
        }
        const original = { fetchQuery: client.fetchQuery, query: client.query };
        let scans = 0;
        ['find', 'findAll'].forEach(name => { const own = cache[name]; cache[name] = function () { scans++; return own.apply(this, arguments); }; });
        const request = context => new Promise((answer, fail) => {
            const req = { aborted: false, answer, fail };
            if (!opts.noSignal) { context.signal.addEventListener('abort', () => { req.aborted = true; }); }
            requests.push(req);
        });
        const viewsOptions = (extra = {}) => Object.assign({ queryKey: VIEWS, queryFn: request }, opts.views, extra);
        client.setQueryData(VIEWS, { Items: [{ Id: 'old', Name: 'Old' }] }, { updatedAt: clock - (opts.ago === undefined ? 70000 : opts.ago) });
        renderReact(s.w, client);
        await wait(20);
        let menu = opts.noMenu ? null : mountQuery(client, viewsOptions());
        const outcome = { settled: false };
        const load = (extra = {}) => {
            const via = opts.via || 'fetchQuery';
            client[via](viewsOptions(extra)).then(data => { Object.assign(outcome, { settled: true, data }); },
                error => { Object.assign(outcome, { settled: true, error }); });
        };
        const turn = () => {
            if (menu) { menu(); }
            menu = opts.swiped ? mountQuery(client, viewsOptions()) : null;
        };
        const answer = i => { requests[i].answer(views()); };
        const shown = () => (outcome.data && outcome.data.Items ? outcome.data.Items.map(v => v.Id).join() : outcome.data);
        const count = () => appliedCount(s.w, 'home-empty');
        return Object.assign(s, { client, original, requests, load, turn, answer, outcome, shown, count, scans: () => scans, mount: () => { menu = mountQuery(client, viewsOptions()); } });
    }
    const cancelledAt = o => !!o.error && o.error.message === 'CancelledError';
    test('home-empty', async check => {
        const h = await homeEmpty(['home-empty']);
        check('0.17.2 home-empty: the query cache found, its events listened to, fetchQuery wrapped (12.4\'s client has no query)', h.w.__webClientFixes.found.queryClient === true &&
            h.client.getQueryCache().listeners.size === 1 && h.client.fetchQuery !== h.original.fetchQuery && h.client.query === undefined);
        check('0.17.2 home-empty: the menu fetches the stale list as home comes back', h.requests.length === 1);
        h.load();
        h.turn();
        await wait(10);
        check('0.17.2 home-empty: the menu going cancels the fetch home joined (request aborted): home\'s call made again, a new request', h.requests[0].aborted && h.requests.length === 2 && !h.outcome.settled);
        h.answer(1);
        await wait(10);
        check('0.17.2 home-empty: ...whose answer home gets', h.shown() === 'movies' && !h.outcome.error);
        check('0.17.2 home-empty: counted once, naming the query', h.count() === 1 && /^fetched User Views again/.test(appliedDetails(h.w, 'home-empty')[0]), appliedDetails(h.w, 'home-empty')[0]);
        check('0.17.2 home-empty: the query looked up by its hash, not by a scan of the cache', h.scans() === 0);
        check('0.17.2 home-empty: nothing reported as a check while simply on', !checks(h.posts).length);
    });
    test('home-empty', async check => {
        const h = await homeEmpty([]);
        h.load();
        h.turn();
        await wait(10);
        check('0.17.2 home-empty: off: home\'s call rejects with the CancelledError (the bug the fix is for), nothing fetched again', cancelledAt(h.outcome) && h.requests.length === 1);
        check('0.17.2 home-empty: off: nothing wrapped or listened to', h.client.fetchQuery === h.original.fetchQuery && h.client.query === h.original.query && !h.client.getQueryCache().listeners.size);
    });
    test('home-empty', async check => {
        const h = await homeEmpty(['home-empty'], { swiped: true });
        h.load();
        h.turn();
        await wait(10);
        check('0.17.2 home-empty: the swiped menu mounting fetches at once: home\'s call made again joins its fetch (no third request)', h.requests.length === 2 && h.requests[0].aborted && !h.requests[1].aborted);
        h.answer(1);
        await wait(10);
        check('0.17.2 home-empty: ...and gets its answer, counted', h.shown() === 'movies' && h.count() === 1);
    });
    test('home-empty', async check => {
        const h = await homeEmpty(['home-empty'], { via: 'query' });
        check('0.17.2 home-empty: master\'s client: fetchQuery and query both wrapped', h.client.fetchQuery !== h.original.fetchQuery && h.client.query !== h.original.query);
        h.load({ select: d => ({ Items: d.Items.concat([{ Id: 'selected' }]) }) });
        h.turn();
        await wait(10);
        h.answer(1);
        await wait(10);
        check('0.17.2 home-empty: master\'s queryClient.query: made again too, with its select', h.shown() === 'movies,selected' && h.count() === 1);
    });
    test('home-empty', async check => {
        // The phone turning four times, each new fetch cancelled in turn by the menu swapping back.
        const h = await homeEmpty(['home-empty'], { swiped: true });
        h.load();
        for (let i = 0; i < 4; i++) { h.turn(); await wait(10); }
        check('0.17.2 home-empty: made again three times at most, then the CancelledError is Jellyfin\'s', cancelledAt(h.outcome) && h.count() === 3);
    });
    test('home-empty', async check => {
        // Home starting the fetch itself (nothing fetching yet), a watcher coming and going while it waits.
        const h = await homeEmpty(['home-empty'], { noMenu: true });
        h.load();
        h.mount();
        h.turn();
        await wait(10);
        check('0.17.2 home-empty: a call that started the fetch gets the answer the query had: left alone, not counted', h.shown() === 'old' && h.requests.length === 1 && h.count() === 0);
    });
    test('home-empty', async check => {
        const h = await homeEmpty(['home-empty']);
        h.load();
        h.client.removeQueries({ queryKey: VIEWS });
        await wait(10);
        check('0.17.2 home-empty: a sign-out removing the query (silent cancel, watchers still there): the rejection is Jellyfin\'s', cancelledAt(h.outcome) && h.outcome.error.silent && h.requests.length === 1 && h.count() === 0);
    });
    test('home-empty', async check => {
        const h = await homeEmpty(['home-empty'], { views: { retry: false } }); // (the failure at once, not after two retries)
        h.load();
        h.requests[0].fail(new Error('Request failed with status code 500'));
        await wait(10);
        check('0.17.2 home-empty: any other failure is Jellyfin\'s, not made again', h.outcome.error && h.outcome.error.message.includes('500') && h.requests.length === 1 && h.count() === 0);
    });
    test('home-empty', async check => {
        const h = await homeEmpty(['home-empty'], { ago: 10000 });
        h.load();
        await wait(10);
        check('0.17.2 home-empty: a list under a minute old: answered from the cache, nothing fetched', h.shown() === 'old' && h.requests.length === 0);
    });
    test('home-empty', async check => {
        const runs = await Promise.all([homeEmpty('f=&c=home-empty'), homeEmpty('f=&c=home-empty', { revertJoined: true }), homeEmpty('f=&w=home-empty'), homeEmpty('f=&c=home-empty', { noSignal: true })]);
        runs.forEach(h => { h.load(); h.turn(); });
        await wait(10);
        runs.forEach(h => h.answer(h.requests.length - 1));
        await wait(10);
        const [bugged, fixed, watched, unsignalled] = runs;
        check('0.17.2 home-empty: checking: the CancelledError reported as the bug, the call made again', checksOf(bugged) === 'home-empty:bug' && bugged.shown() === 'movies' && bugged.count() === 1, checksOf(bugged));
        check('0.17.2 home-empty: checking: a TanStack answering the joined call after the cancel: a clean pass, nothing made again', checksOf(fixed) === 'home-empty:clean' && fixed.shown() === 'old' && fixed.count() === 0, checksOf(fixed));
        check('0.17.2 home-empty: watching: the bug reported, and the call made again from then on', checksOf(watched) === 'home-empty:bug' && watched.shown() === 'movies' && watched.count() === 1, checksOf(watched));
        check('0.17.2 home-empty: checking: a fetch that goes on when its last watcher goes (query function without the signal): not the situation, nothing reported', !checks(unsignalled.posts).length && unsignalled.shown() === 'movies' && unsignalled.requests.length === 1, checksOf(unsignalled));
    });
    test('home-empty', async check => {
        // With home-rows on too: both find the cache; home-rows still leaves fetchQuery and query to home-empty.
        const h = await homeEmpty(['home-rows', 'home-empty']);
        h.load();
        h.turn();
        await wait(10);
        h.answer(1);
        await wait(10);
        check('0.17.2 home-empty: with home-rows on too, home\'s call still made again, through one query cache listener for both', h.shown() === 'movies' && h.count() === 1 && h.client.getQueryCache().listeners.size === 1);
    });

    // ================================================================ pause-key (#8484)
    // jellyfin-web's key handler (keyboardNavigation.js): on window, bubbling, added after this script; names a key
    // by keyCode first, then code; acts on Pause and marks it handled. 12.x lost 19: 'Pause' from its table.
    const pauseSetup = async (query, opts = {}) => {
        const s = await setup(query);
        s.pauses = 0;
        const names = opts.fixed ? { 19: 'Pause', 415: 'MediaPlay' } : { 415: 'MediaPlay' };
        s.w.addEventListener('keydown', e => {
            if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) { return; }
            const key = names[e.keyCode] || e.code || '';
            if (key === 'Pause') { s.pauses++; e.preventDefault(); }
        });
        // A remote key as the TV sends it.
        s.press = (keyCode, code, init = {}) => {
            const e = new s.w.KeyboardEvent('keydown', Object.assign({ code, bubbles: true, cancelable: true }, init));
            Object.defineProperty(e, 'keyCode', { value: keyCode });
            s.doc.body.dispatchEvent(e);
            return e;
        };
        return s;
    };
    test('pause-key', async check => {
        const s = await pauseSetup(['pause-key']);
        s.press(19, '');
        await wait(20);
        check('pause: the bare Pause key Jellyfin ignored is passed on, and pauses', s.pauses === 1 && appliedCount(s.w, 'pause-key') === 1);
        await wait(30);
        check('pause: reported to the server', s.posts.length === 1 && reported(s.posts)[0].Fix === 'pause-key' && /keyCode 19/.test(reported(s.posts)[0].Detail));
        s.press(19, '');
        await wait(20);
        check('pause: every press, not only the first', s.pauses === 2 && appliedCount(s.w, 'pause-key') === 2);
    });
    test('pause-key', async check => {
        const s = await pauseSetup(['pause-key'], { fixed: true });
        s.press(19, '');
        await wait(20);
        check('pause: Jellyfin handling it itself: one pause, nothing passed on', s.pauses === 1 && !appliedCount(s.w, 'pause-key'));
    });
    test('pause-key', async check => {
        const s = await pauseSetup(['pause-key']);
        s.press(19, 'Pause');
        s.press(19, '', { shiftKey: true });
        s.press(415, '');
        await wait(20);
        check('pause: newer firmware (code "Pause"), modified keys and other keys left alone', s.pauses === 1 && !appliedCount(s.w, 'pause-key'));
    });
    test('pause-key', async check => {
        const s = await pauseSetup([]);
        s.press(19, '');
        await wait(20);
        check('pause: switched off: the press stays Jellyfin\'s (ignored)', s.pauses === 0 && s.posts.length === 0);
    });
    test('pause-key', async check => {
        const s = await pauseSetup('f=&c=pause-key');
        s.press(19, '');
        await wait(50);
        check('pause check: ignored by Jellyfin: "bug" told, and still passed on', checksOf(s) === 'pause-key:bug' && s.pauses === 1, checksOf(s));
    });
    test('pause-key', async check => {
        const s = await pauseSetup('f=&c=pause-key', { fixed: true });
        s.press(19, '');
        s.press(19, '');
        await wait(50);
        check('pause check: handled by Jellyfin: one clean pass (at most one an hour)', checksOf(s) === 'pause-key:clean' && s.pauses === 2, checksOf(s));
    });
    test('pause-key', async check => {
        // The server counts one clean pass an hour per device and fix (CleanSpacing): a device sends no more than that.
        const s = await pauseSetup('f=&c=pause-key', { fixed: true });
        s.press(19, '');
        await wait(11 * 60000);
        s.press(19, '');
        await wait(20);
        check('0.15 pause check: a clean pass 11 minutes after the last isn\'t sent (the server wouldn\'t count it)', checksOf(s) === 'pause-key:clean', checksOf(s));
        await wait(50 * 60000);
        s.press(19, '');
        await wait(20);
        check('0.15 pause check: ...one an hour after it is', checksOf(s) === 'pause-key:clean,pause-key:clean', checksOf(s));
    });
    // Whose word a check's result is: the server takes it as the word of who is signed in as it is sent, and jellyfin-web
    // signs out and in without loading the page again (utils/dashboard.js logout).
    // A sign-in is announced as jellyfin-web's connection manager announces it ('localusersignedin', with the user).
    const asUser = s => {
        s.w.Events = s.w.Events || jellyfinEvents();
        return user => {
            s.w.ApiClient.getCurrentUserId = () => user;
            s.w.ApiClient.accessToken = () => user;
            if (user) { s.w.Events.trigger({}, 'localusersignedin', [{ Id: user }]); }
        };
    };
    test('pause-key', async check => {
        // Whose a clean pass after a sign-out is doesn't hang on what the script happened to look at meanwhile: a user
        // who signed in and out with nothing checked is still the one who signed out.
        const s = await pauseSetup('f=&c=pause-key', { fixed: true }), signIn = asUser(s);
        signIn('admin');
        s.press(19, '');
        await wait(1000);
        signIn(null);
        signIn('kid');
        signIn(null);
        await wait(3600000);
        s.press(19, '');
        await wait(1000);
        signIn('admin');
        await wait(61000);
        const asAdmin = checksOf(s);
        signIn('kid');
        await wait(61000);
        check('said: a clean pass after the sign-out of a user nothing was checked for: theirs, not the user\'s before them', asAdmin === 'pause-key:clean' && checksOf(s) === asAdmin + ',' + asAdmin, asAdmin + ' ' + checksOf(s));
    });
    test('pause-key', async check => {
        const s = await pauseSetup('f=&c=pause-key', { fixed: true });
        s.w.ApiClient.getCurrentUserId = () => 'kid';
        s.press(19, '');
        await wait(1000);
        s.w.ApiClient.getCurrentUserId = () => null;
        s.w.ApiClient.accessToken = () => null;
        await wait(3600000);
        s.press(19, '');
        await wait(1000);
        s.w.ApiClient.getCurrentUserId = () => 'kid';
        s.w.ApiClient.accessToken = () => 'kid';
        await wait(61000);
        check('said: after a sign-out with no sign-in announced on the page: nobody\'s word, not told', checksOf(s) === 'pause-key:clean', checksOf(s));
    });
    test('pause-key', async check => {
        const s = await pauseSetup('f=&c=pause-key', { fixed: true }), signIn = asUser(s);
        for (const user of ['kid', 'kid', 'admin', 'kid']) {
            signIn(user);
            s.press(19, '');
            await wait(1000);
        }
        check('said: a clean pass an hour for each user signed in on the page', checksOf(s) === 'pause-key:clean,pause-key:clean', checksOf(s));
    });
    for (const [fixed, next, again] of [[true, 'kid', true], [true, 'admin', false], [true, null, false], [false, 'admin', true]]) {
        test('pause-key', async check => {
            const s = await pauseSetup('f=&c=pause-key', { fixed }), signIn = asUser(s), told = 'pause-key:' + (fixed ? 'clean' : 'bug');
            const ajax = s.w.ApiClient.ajax;
            s.w.ApiClient.ajax = function (r) { ajax.apply(this, arguments); return Promise.reject(new TypeError('Failed to fetch')); };
            signIn('kid');
            s.press(19, '');
            await wait(50);
            s.w.ApiClient.ajax = ajax;
            const first = checksOf(s) === told;
            signIn(next);
            await wait(61000);
            signIn('admin');
            await wait(180000);
            check('said: a ' + told + ' the server didn\'t take from one user, ' + (next || 'nobody') + ' signed in a minute later: ' + (again ? 'sent again' : 'dropped, never sent as another user\'s word'),
                first && checksOf(s) === (again ? told + ',' + told : told), first + ' ' + checksOf(s));
        });
    }
    test('pause-key', async check => {
        const s = await pauseSetup('f=&c=pause-key', { fixed: true }), signIn = asUser(s);
        signIn(null);
        s.press(19, '');
        await wait(1000);
        signIn('admin');
        await wait(5000);
        check('said: a clean pass seen before anyone signed in on the page: nobody\'s word, never sent', checksOf(s) === '', checksOf(s));
        s.press(19, '');
        await wait(1000);
        const own = checksOf(s);
        signIn(null);
        await wait(3600000);
        s.press(19, '');
        await wait(1000);
        signIn('kid');
        await wait(5000);
        const asKid = checksOf(s);
        signIn('admin');
        await wait(61000);
        check('said: ...one seen after a sign-out: held for the user who signed out, never sent as the next one\'s', own === 'pause-key:clean' && asKid === own && checksOf(s) === own + ',' + own, own + ' ' + asKid + ' ' + checksOf(s));
    });
    test('pause-key', async check => {
        const s = await pauseSetup('f=&c=pause-key', { fixed: true }), signIn = asUser(s);
        const ajax = s.w.ApiClient.ajax;
        s.w.ApiClient.ajax = () => Promise.reject(new TypeError('Failed to fetch'));
        signIn('kid');
        s.press(19, '');
        await wait(50);
        s.w.ApiClient.ajax = ajax;
        signIn('admin');
        await wait(12 * 60000);
        const meanwhile = checksOf(s);
        signIn('kid');
        s.press(19, '');
        await wait(1000);
        check('said: a clean pass given up on (its user not back within ten minutes) doesn\'t hold back that user\'s next one', meanwhile === '' && checksOf(s) === 'pause-key:clean', meanwhile + ' ' + checksOf(s));
    });
    test('pause-key', async check => {
        const s = await pauseSetup('f=&w=pause-key');
        s.press(19, '');
        await wait(50);
        check('pause watch: the bug is back: told, the fix is on again here, and this press pauses', checksOf(s) === 'pause-key:bug' && modeOf(s.w, 'pause-key') === 'fix' && s.pauses === 1, checksOf(s));
    });
    test('pause-key', async check => {
        const s = await pauseSetup('f=&w=pause-key', { fixed: true });
        s.press(19, '');
        await wait(50);
        check('pause watch: handled by Jellyfin: nothing told or done', s.posts.length === 0 && s.pauses === 1 && modeOf(s.w, 'pause-key') === 'watch');
    });
    test('pause-key', async check => {
        // 0.12: keyCode 19 with a code other than "Pause" is the Pause key too.
        const s = await pauseSetup(['pause-key']);
        s.press(19, 'MediaPause');
        await wait(20);
        check('0.12 pause: keyCode 19 with another code Jellyfin ignores is passed on too', s.pauses === 1 && /keyCode 19, code MediaPause/.test(logDetail(s.w, 0)), JSON.stringify(s.w.__webClientFixes.log));
    });

    // ================================================================ tv-header (#8868)
    // jellyfin-web's layoutManager (layoutManager.js) on a TV (browser.tv): setLayout('') runs autoLayout(), which lays
    // out for the TV with setLayout('tv', false) and announces it; back in the outer call, modern = !isLegacyLayout with
    // '' (true), saved, announced again. The legacy app's header is hidden while modern is true. opts.fixed: a Jellyfin
    // that keeps autoLayout's modern for Auto; opts.modernTv: one whose TV layout is a modern one (not legacy);
    // opts.defaultLayout: what autoLayout picks (the TV's here; 'modern' in a computer's browser).
    const LAYOUTS = ['auto', 'desktop', 'desktop-legacy', 'modern', 'mobile', 'mobile-legacy', 'tv'];
    const fakeLayoutManager = (w, events, opts = {}) => {
        const legacy = new Set(opts.modernTv ? ['desktop-legacy', 'mobile-legacy'] : ['desktop-legacy', 'mobile-legacy', 'tv']);
        const mark = (lm, layout, selected) => { lm[layout] = layout === selected; w.document.documentElement.classList.toggle('layout-' + layout, layout === selected); };
        return {
            tv: false, mobile: false, desktop: false, modern: false,
            setLayout(layout = '', save = true) {
                const value = (!layout || layout === 'auto') ? '' : layout;
                const normalized = value.split('-')[0];
                if (!value) {
                    this.autoLayout();
                } else {
                    mark(this, 'mobile', normalized); mark(this, 'tv', normalized); mark(this, 'desktop', normalized);
                }
                if (value || !opts.fixed) { this.modern = !legacy.has(value); }
                if (value === 'modern') { mark(this, 'desktop', 'desktop'); }
                if (save) { w.localStorage.setItem('layout', value); }
                events.trigger(this, 'modechange');
            },
            getSavedLayout() { const s = w.localStorage.getItem('layout'); return s && LAYOUTS.includes(s) ? s : undefined; },
            autoLayout() { this.setLayout(opts.defaultLayout || 'tv', false); },
            init() { const saved = this.getSavedLayout(); if (saved) { this.setLayout(saved, false); } else { this.autoLayout(); } }
        };
    };
    // The page as jellyfin-web starts it: layoutManager lays out as its module loads (Events not yet on window), then
    // jellyfin-web sets window.Events. seen: modern as each later modechange listener saw it (mouseManager's, say).
    // save(): Settings › Display's Save, the field showing the saved layout ('' for Auto) unless another is chosen.
    const tvSetup = async (query, opts = {}) => {
        const s = await setup(query, { before: win => { if (opts.saved) { win.localStorage.setItem('layout', opts.saved); } } });
        const events = jellyfinEvents(), jellyfinTrigger = events.trigger;
        const lm = fakeLayoutManager(s.w, events, opts);
        lm.init();
        const seen = [];
        events.on(lm, 'modechange', () => seen.push(lm.modern));
        s.w.Events = events;
        const save = async layout => { lm.setLayout(layout === undefined ? (lm.getSavedLayout() || '') : layout); await wait(20); };
        const hooked = () => s.w.Events.trigger !== jellyfinTrigger;
        return Object.assign(s, { events, lm, seen, save, hooked, count: () => appliedCount(s.w, 'tv-header') });
    };
    test('tv-header', async check => {
        const t = await tvSetup(['tv-header']);
        check('0.16 tv-header: the TV laid out as the page starts, header showing; Events hooked', t.lm.tv && !t.lm.modern && t.doc.documentElement.classList.contains('layout-tv') && t.hooked());
        await t.save();
        check('0.16 tv-header: Save on Auto: the TV layout stays legacy, so the header stays', t.lm.tv && t.lm.modern === false && t.count() === 1, JSON.stringify(t.lm));
        check('0.16 tv-header: ...put right before any listener saw the outer announcement', t.seen.join() === 'false,false', t.seen.join());
        check('0.16 tv-header: ...Auto still saved, and reported to the server', t.w.localStorage.getItem('layout') === '' && reported(t.posts).some(p => p.Fix === 'tv-header' && /Settings › Display/.test(p.Detail)), JSON.stringify(t.posts));
        await t.save();
        check('0.16 tv-header: every Save, not only the first', t.lm.modern === false && t.count() === 2);
    });
    test('tv-header', async check => {
        const t = await tvSetup([]);
        await t.save();
        check('0.16 tv-header: off: the header hidden after Save (the bug), Events left alone', t.lm.modern === true && t.count() === 0 && !t.hooked());
    });
    test('tv-header', async check => {
        const runs = await Promise.all([tvSetup(['tv-header'], { fixed: true }), tvSetup(['tv-header'], { modernTv: true }), tvSetup(['tv-header'], { saved: 'tv' })]);
        const [fixed, modernTv, chosen] = runs;
        await Promise.all(runs.map(t => t.save()));
        check('0.16 tv-header: a Jellyfin that keeps autoLayout\'s choice: nothing done', fixed.lm.modern === false && fixed.count() === 0);
        check('0.16 tv-header: a TV layout autoLayout itself announces as modern: left modern', modernTv.lm.tv && modernTv.lm.modern === true && modernTv.count() === 0);
        check('0.16 tv-header: TV chosen in the settings: Jellyfin keeps it legacy, nothing done', chosen.lm.modern === false && chosen.count() === 0 && chosen.seen.join() === 'false');
        await chosen.save('');
        check('0.16 tv-header: ...switched back to Auto: put right', chosen.lm.modern === false && chosen.count() === 1 && chosen.w.localStorage.getItem('layout') === '');
    });
    test('tv-header', async check => {
        // A computer's browser on Auto (autoLayout picks the modern layout): the bug can't happen, nothing is hooked.
        const desk = await tvSetup(['tv-header'], { defaultLayout: 'modern' });
        check('0.16 tv-header: not laid out for a TV, Auto saved: Events left alone', !desk.hooked());
        await desk.save();
        check('0.16 tv-header: ...and Save works as Jellyfin\'s', desk.lm.modern === true && desk.lm.desktop && !desk.lm.tv && desk.count() === 0);
        desk.w.close();
        // A TV with another layout chosen (laid out for a computer as it starts): switching to Auto brings the TV's.
        const tv = await tvSetup(['tv-header'], { saved: 'desktop-legacy' });
        check('0.16 tv-header: a TV with another layout chosen: hooked', tv.lm.desktop && !tv.lm.modern && tv.hooked());
        await tv.save('');
        check('0.16 tv-header: ...switched to Auto: the TV layout, header kept', tv.lm.tv && !tv.lm.desktop && tv.lm.modern === false && tv.count() === 1, JSON.stringify(tv.lm));
    });
    test('tv-header', async check => {
        // nowplaying-stop's guard and this fix share one wrapper of Events.trigger; each works without the other.
        const alone = await tvSetup(['tv-header']);
        const player = {};
        alone.events.on(player, 'playbackstop', () => { throw new TypeError('x is undefined'); });
        const threw = throws(() => alone.events.trigger(player, 'playbackstop', [{}]));
        check('0.16 tv-header alone: playbackstop goes to Jellyfin\'s own trigger (the error goes on)', threw);
        alone.w.close();
        const both = await tvSetup(['nowplaying-stop', 'tv-header'], { saved: '' });
        both.events.on(player, 'playbackstop', () => { throw new TypeError('x is undefined'); });
        let threwBoth = false;
        try { both.events.trigger(player, 'playbackstop', [{}]); } catch (e) { threwBoth = true; }
        await both.save();
        check('0.16 tv-header with nowplaying-stop: the stop contained, the header kept, one wrapper of Events.trigger', !threwBoth && appliedCount(both.w, 'nowplaying-stop') === 1 && both.lm.modern === false && both.count() === 1 && both.hooked());
        let otherThrew = false;
        both.events.on(player, 'timeupdate', () => { throw new Error('x'); });
        try { both.events.trigger(player, 'timeupdate'); } catch (e) { otherThrew = true; }
        check('0.16 tv-header with nowplaying-stop: other events dispatched as Jellyfin does', otherThrew);
    });
    test('tv-header', async check => {
        const runs = await Promise.all([tvSetup('f=&c=tv-header'), tvSetup('f=&c=tv-header', { fixed: true }), tvSetup('f=&c=tv-header', { saved: 'tv' }), tvSetup('f=&c=tv-header', { modernTv: true })]);
        const [bug, fixed, chosen, modernTv] = runs;
        await Promise.all(runs.map(t => t.save()));
        await wait(30);
        check('0.16 tv-header check: Jellyfin marking the TV layout modern: "bug" told, and put right at once', checksOf(bug) === 'tv-header:bug' && bug.lm.modern === false && bug.seen.join() === 'false,false' && bug.count() === 1, checksOf(bug));
        check('0.16 tv-header check: Jellyfin keeping it: a clean pass', checksOf(fixed) === 'tv-header:clean' && fixed.count() === 0, checksOf(fixed));
        check('0.16 tv-header check: TV chosen in the settings, or a TV layout autoLayout announces modern: nothing told', checks(chosen.posts).length === 0 && checks(modernTv.posts).length === 0, checksOf(chosen) + ' / ' + checksOf(modernTv));
        await fixed.save();
        await wait(30);
        check('0.16 tv-header check: a second clean Save within the hour isn\'t sent', checksOf(fixed) === 'tv-header:clean', checksOf(fixed));
    });
    test('tv-header', async check => {
        const t = await tvSetup('f=&w=tv-header');
        t.lm.setLayout(t.lm.getSavedLayout() || '');
        check('0.16 tv-header watch: Jellyfin\'s code runs as it is (its listeners see modern true)', t.lm.modern === true && t.seen.join() === 'false,true' && t.count() === 0);
        await Promise.resolve();
        check('0.16 tv-header watch: ...put right at the end of the step, before the next page is drawn', t.lm.modern === false && t.count() === 1 && modeOf(t.w, 'tv-header') === 'fix');
        await wait(30);
        check('0.16 tv-header watch: the bug told, and the fix is on here from then on', checksOf(t) === 'tv-header:bug', checksOf(t));
        await t.save();
        check('0.16 tv-header watch: ...repairing the next Save before its listeners', t.lm.modern === false && t.seen.slice(2).join() === 'false,false' && t.count() === 2, t.seen.join());
    });
    test('tv-header', async check => {
        const t = await tvSetup('f=&w=tv-header', { fixed: true });
        await t.save();
        await wait(30);
        check('0.16 tv-header watch: Jellyfin keeping the TV layout: nothing told or done', t.posts.length === 0 && t.lm.modern === false && t.count() === 0 && modeOf(t.w, 'tv-header') === 'watch');
    });

    // ================================================================ tv-guide-scroll (#5705)
    // lib/scroller (index.js) as the guide's vertical scroller uses it, written as there: ensureSizeInfo measures the
    // frame as the slider's clientHeight (opts.fixed: the frame's offsetHeight, as before 10.9); each scroller's own
    // getPos, getCenterPosition (which asks self.getPos) and slideTo, with the TV layout's one limit (never above the
    // top); and the prototype's to (which asks this.getPos), toStart, toCenter and toEnd. Scrolling by transform
    // (Chromium, Tizen) or, with opts.native, natively (webOS), where the frame's scrollTop stops at both ends as a
    // browser's does. getPos keeps its last answer in .answered, so a check can tell Jellyfin's own answer went back.
    const scrollerPrototype = {
        to(location, item, immediate) {
            if (typeof item === 'boolean') { immediate = item; item = undefined; }
            if (item === undefined) { this.slideTo(this._pos[location], immediate); return; }
            const itemPos = this.getPos(item);
            if (itemPos) { this.slideTo(itemPos[location], immediate, itemPos); }
        },
        toStart(item, immediate) { this.to('start', item, immediate); },
        toEnd(item, immediate) { this.to('end', item, immediate); },
        toCenter(item, immediate) { this.to('center', item, immediate); }
    };
    const scrollerMethods = Object.assign({}, scrollerPrototype);
    const within = (n, a, b) => Math.min(Math.max(n, Math.min(a, b)), Math.max(a, b));
    const guideScroller = (frame, slider, opts) => {
        const transform = !opts.native;
        const pos = { start: 0, center: 0, end: 0, cur: 0, dest: 0 };
        let requiresReflow = true, frameSize = 0;
        const ensureSizeInfo = () => {
            if (requiresReflow) {
                requiresReflow = false;
                frameSize = opts.fixed ? frame.offsetHeight : slider.clientHeight;
                pos.end = Math.max(Math.max(slider.offsetHeight, slider.scrollHeight) - frameSize, 0);
            }
        };
        const self = Object.assign(Object.create(scrollerPrototype), {
            _pos: pos,
            reload() { requiresReflow = true; ensureSizeInfo(); },
            getScrollEventName: () => (transform ? 'scrollanimate' : 'scroll'),
            getScrollSlider: () => slider,
            getScrollPosition: () => (transform ? pos.cur : frame.scrollTop),
            slideTo(newPos, immediate, fullItemPos) {
                ensureSizeInfo();
                newPos = Math.max(newPos, pos.start); // layoutManager.tv: within(newPos, pos.start)
                if (!transform) { frame.scrollTop = newPos; return; }
                // skipSlideToWhenVisible: the guide's data-skipfocuswhenvisible
                if (!immediate && fullItemPos && fullItemPos.isVisible) { return; }
                pos.dest = pos.cur = newPos;
            },
            getPos(item) {
                const slideeOffset = (transform ? slider : frame).getBoundingClientRect(), itemOffset = item.getBoundingClientRect();
                let offset = itemOffset.top - slideeOffset.top;
                const size = itemOffset.height;
                if (!transform) { offset += frame.scrollTop; }
                ensureSizeInfo();
                const isVisible = offset >= pos.cur && offset + size <= pos.cur + frameSize;
                return (self.answered = { start: offset, center: offset - (frameSize / 2) + (size / 2), end: offset - frameSize + size, size, isVisible });
            },
            getCenterPosition(item) { ensureSizeInfo(); const p = self.getPos(item); return within(p.center, p.start, p.end); }
        });
        self.reload();
        return self;
    };
    // The TV layout's Live TV guide as jellyfin-web 12.4 builds it (tvguide.template.html): an emby-scroller frame
    // (.guideVerticalScroller) around a slider as tall as all its rows (.programContainer is align-items: flex-start),
    // each row a channel button and a programme cell. Sizes as a 1280x720 page measured them live: a 448 px frame whose
    // last 300 px are its padding (livetv.scss's 15em, room to scroll the last rows up), 59 px rows, 24 channels (a
    // 1421 px slider). emby-scroller's prototype is shared by every emby-scroller on the page; its
    // toCenter hands over to the element's scroller. guide.js's onScrollerFocus is the scroller's captured focus
    // listener: after an Up or Down it calls toCenter(the programme cell or button, true). opts: rows, pad (the frame's
    // bottom padding), layout ('tv'), rtl, native, fixed.
    const ROW = 59, FRAME_TOP = 160;
    const guideSetup = async (query, opts = {}) => {
        const s = await setup(query);
        const doc = s.doc, rows = opts.rows || 24, content = rows * ROW + 5; // + the program grid's padding and a border
        const PAD = opts.pad === undefined ? 300 : opts.pad;
        let frameH = 448, scrollTop = 0, lastFocusDirection = null; // resize() changes the frame's height
        doc.documentElement.classList.add('layout-' + (opts.layout || 'tv'));
        if (opts.rtl) { doc.documentElement.setAttribute('dir', 'rtl'); }
        const proto = Object.create(s.w.HTMLDivElement.prototype);
        const jellyfinToCenter = function (elem, immediate) { proto.calls++; if (this.scroller) { this.scroller.toCenter(elem, immediate); } };
        Object.assign(proto, { toCenter: jellyfinToCenter, calls: 0 });
        const el = Object.setPrototypeOf(doc.createElement('div'), proto);
        el.className = 'guideVerticalScroller flex flex-grow programContainer guideScroller emby-scroller';
        el.innerHTML = '<div class="scrollSlider flex flex-grow flex-direction-row"><div class="channelsContainer"><div class="channelList"></div></div>' +
            '<div class="programGrid scrollX guideScroller flex-grow focuscontainer-right"></div></div>';
        for (let i = 0; i < rows; i++) {
            el.querySelector('.channelList').insertAdjacentHTML('beforeend', `<button type="button" class="guide-channelHeaderCell" data-row="${i}">${i + 1}</button>`);
            el.querySelector('.programGrid').insertAdjacentHTML('beforeend', `<div class="channelPrograms channelPrograms-tv"><button type="button" class="programCell" data-row="${i}">News</button></div>`);
        }
        el.style.paddingBottom = PAD + 'px';
        doc.body.appendChild(el);
        const slider = el.querySelector('.scrollSlider');
        Object.defineProperties(el, {
            clientHeight: { get: () => frameH, configurable: true },
            offsetHeight: { get: () => frameH, configurable: true },
            scrollHeight: { get: () => Math.max(content + PAD, frameH), configurable: true },
            scrollTop: { get: () => scrollTop, set: v => { scrollTop = Math.min(Math.max(Math.round(v), 0), Math.max(content + PAD - frameH, 0)); }, configurable: true }
        });
        ['clientHeight', 'offsetHeight', 'scrollHeight'].forEach(p => Object.defineProperty(slider, p, { get: () => content, configurable: true }));
        // emby-scroller's attachedCallback makes the element's scroller (a new one each time the element is attached)
        const newScroller = () => guideScroller(el, slider, opts);
        el.scroller = newScroller();
        const at = () => el.scroller.getScrollPosition();
        const rect = (top, height) => ({ top, bottom: top + height, height, left: 0, right: 1280, width: 1280, x: 0, y: top });
        el.getBoundingClientRect = () => rect(FRAME_TOP, frameH);
        slider.getBoundingClientRect = () => rect(FRAME_TOP - at(), content);
        el.querySelectorAll('[data-row]').forEach(cell => { cell.getBoundingClientRect = () => rect(FRAME_TOP - at() + Number(cell.dataset.row) * ROW, ROW); });
        el.addEventListener('focus', e => {
            const programCell = e.target.closest('.programCell');
            if (lastFocusDirection === 'up' || lastFocusDirection === 'down') {
                const verticalScroller = e.target.closest('.guideVerticalScroller');
                if (verticalScroller) { verticalScroller.toCenter(programCell || e.target.closest('button'), true); }
            }
        }, { capture: true, passive: true });
        const cell = (row, kind = '.programCell') => el.querySelector(`${kind}[data-row="${row}"]`);
        // Where the focused row shows in the frame: in view, and centred (its middle within a pixel of the frame's).
        const view = () => {
            const row = Number(doc.activeElement.dataset.row), top = row * ROW - at();
            return { row, top: Math.round(top), inView: top >= -1 && top + ROW <= frameH + 1, centred: Math.abs(top + ROW / 2 - frameH / 2) <= 1 };
        };
        const focus = (row, kind) => { lastFocusDirection = null; cell(row, kind).focus(); };
        // Up or Down n times, as guide.js moves the focus to the next row's cell of the same kind: the views after each.
        // Each press is a task of its own, as a remote's are (so the blocks running alongside keep their timing).
        const press = async (dir, n = 1) => {
            const seen = [];
            for (let i = 0; i < n; i++) {
                const f = doc.activeElement;
                const next = cell(Number(f.dataset.row) + (dir === 'down' ? 1 : -1), f.classList.contains('programCell') ? '.programCell' : '.guide-channelHeaderCell');
                if (!next) { break; }
                lastFocusDirection = dir;
                next.focus();
                seen.push(view());
                await sleep(0);
            }
            return seen;
        };
        const list = seen => seen.map(v => `${v.row}:${v.top}${v.inView ? '' : '!'}`).join(' ');
        // Whether getPos gave back Jellyfin's own answer for a row (its very object, untouched).
        const ownAnswer = row => el.scroller.getPos(cell(row)) === el.scroller.answered;
        return Object.assign(s, { el, proto, jellyfinToCenter, newScroller, cell, view, focus, press, list, at, ownAnswer, resize: h => { frameH = h; }, count: () => appliedCount(s.w, 'tv-guide-scroll') });
    };
    const guideHooked = el => !!(el.scroller && el.scroller.getPos && el.scroller.getPos.__wcfGuide);
    test('tv-guide-scroll', async check => {
        const t = await guideSetup(['tv-guide-scroll']);
        t.focus(0);
        await t.press('down');
        const getPos = t.el.scroller.getPos;
        await t.press('down', 10);
        check('0.17 tv-guide-scroll: the guide\'s scroller hooked once, however often the focus moves in it', guideHooked(t.el) && t.el.scroller.getPos === getPos);
        // The guide attached again: emby-scroller makes it a new scroller, hooked as the focus next moves in the guide.
        t.el.scroller = t.newScroller();
        const after = await t.press('down');
        check('tv-guide-scroll: a new scroller for the guide hooked at the next press, and the row centred', guideHooked(t.el) && after[0].inView && after[0].centred, t.list(after));
    });
    test('tv-guide-scroll', async check => {
        const t = await guideSetup(['tv-guide-scroll']);
        t.focus(0);
        const down = await t.press('down', 20);
        check('tv-guide-scroll: 20 Downs through 24 channels: the focused row always in view', down.length === 20 && down.every(v => v.inView), t.list(down));
        check('tv-guide-scroll: ...the first rows where they are (no scroll due), centred from the 5th on', down.slice(0, 3).every(v => v.top === v.row * ROW) && down.slice(3).every(v => v.centred), t.list(down));
        check('tv-guide-scroll: ...Jellyfin\'s own toCenter every time, its getPos corrected where it would have scrolled elsewhere (17 rows)', t.count() === 17 && t.proto.calls === 20, t.count() + ' ' + t.proto.calls);
        check('tv-guide-scroll: ...only this scroller\'s getPos wrapped; emby-scroller\'s and the scroller\'s prototypes untouched',
            guideHooked(t.el) && Object.prototype.hasOwnProperty.call(t.el.scroller, 'getPos') && !Object.prototype.hasOwnProperty.call(t.el, 'toCenter') && t.proto.toCenter === t.jellyfinToCenter &&
            Object.keys(scrollerMethods).every(k => scrollerPrototype[k] === scrollerMethods[k] && !Object.prototype.hasOwnProperty.call(t.el.scroller, k)));
        await wait(20);
        check('tv-guide-scroll: ...reported to the server (the first at once), with where it scrolled', t.posts.length === 1 && reported(t.posts)[0].Fix === 'tv-guide-scroll' &&
            reported(t.posts)[0].Detail === 'centred the focused row (236-295 px) in the guide at 42 px, where Jellyfin would have scrolled to 0 px', JSON.stringify(t.posts.map(p => p.body)));
        const up = await t.press('up', 10);
        check('tv-guide-scroll: Up: centred too', up.length === 10 && up.every(v => v.inView && v.centred), t.list(up));
        t.focus(0, '.guide-channelHeaderCell');
        const channels = await t.press('down', 12);
        check('tv-guide-scroll: Down on the channel buttons: in view, centred from the 5th', channels.every(v => v.inView) && channels.slice(3).every(v => v.centred), t.list(channels));
        t.resize(600);
        const taller = await t.press('down');
        check('tv-guide-scroll: the frame measured at each press: a guide grown to 600 px centres in 600', taller[0].inView && Math.abs(taller[0].top + ROW / 2 - 300) <= 1, t.list(taller));
        t.resize(448);
        // A toCenter without immediate (none in 12.4's guide) skips a row already in view, judged on the real frame.
        t.focus(12);
        await t.press('down');
        const before = t.at();
        t.el.toCenter(t.cell(14), false);
        check('tv-guide-scroll: a non-immediate toCenter leaves a row the frame shows where it is', t.at() === before);
        t.el.toCenter(t.cell(22), false);
        check('tv-guide-scroll: ...and scrolls to one it doesn\'t show (which Jellyfin\'s frame size counted as in view)', Math.abs(t.at() - (22 * ROW - 224 + ROW / 2)) < 1, String(t.at()));
        // toEnd, toStart and getCenterPosition ask the same getPos (none of them on 12.4's guide): on the frame's height.
        const counted = t.count();
        t.el.scroller.toEnd(t.cell(20), true);
        check('tv-guide-scroll: toEnd puts the row at the frame\'s bottom', Math.abs(t.at() - (21 * ROW - 448)) < 1, String(t.at()));
        t.el.scroller.toStart(t.cell(10), true);
        check('tv-guide-scroll: toStart, which no frame size changes, puts it at the top', t.at() === 10 * ROW, String(t.at()));
        const centre = t.el.scroller.getCenterPosition(t.cell(16));
        check('tv-guide-scroll: getCenterPosition: where the row is centred', Math.abs(centre - (16 * ROW + ROW / 2 - 224)) < 1, String(centre));
        // jellyfin-web's getPos reads its scroller as self, never this: asked on its own, the answer is corrected too.
        const getPos = t.el.scroller.getPos, alone = getPos(t.cell(16));
        check('tv-guide-scroll: getPos asked without its scroller as this: corrected all the same', Math.abs(alone.center - (16 * ROW + ROW / 2 - 224)) < 1, JSON.stringify(alone));
        check('tv-guide-scroll: ...none of those counted as a step-in (only the guide\'s toCenter at an Up or Down is)', t.count() === counted, t.count() + ' ' + counted);
    });
    test('tv-guide-scroll', async check => {
        // Off: the bug as the live check saw it (frame 448 px, slider 1421 px).
        const t = await guideSetup([]);
        t.focus(0);
        const down = await t.press('down', 20);
        check('tv-guide-scroll off: the focused row leaves the guide from the 7th row on, as measured live', down.slice(0, 6).every(v => v.inView) && down.slice(6).every(v => !v.inView) && down[11].top === 681 && down[19].top === 681, t.list(down));
        check('tv-guide-scroll off: ...the scroller left alone', !guideHooked(t.el) && !Object.prototype.hasOwnProperty.call(t.el, 'toCenter') && t.proto.calls === 20 && t.count() === 0);
        t.el.scroller.toEnd(t.cell(20), true);
        const centre = t.el.scroller.getCenterPosition(t.cell(16));
        check('tv-guide-scroll off: ...Jellyfin\'s toEnd leaves the row below the frame, its getCenterPosition short', t.at() === 0 && Math.abs(centre - (16 * ROW + ROW / 2 - 1421 / 2)) < 1, t.at() + ' ' + centre);
    });
    test('tv-guide-scroll', async check => {
        // webOS scrolls natively: the same centring, and the browser stops at the end.
        const runs = await Promise.all([guideSetup(['tv-guide-scroll'], { native: true }), guideSetup([], { native: true })]);
        const [on, off] = runs;
        runs.forEach(t => t.focus(0));
        const fixed = await on.press('down', 23), buggy = await off.press('down', 23);
        check('tv-guide-scroll native: every row in view and centred, the last one too (the frame\'s padding is room to scroll)', fixed.every(v => v.inView) && fixed.slice(3).every(v => v.centred) && on.at() === Math.round(23 * ROW + ROW / 2 - 224), on.list(fixed) + ' at ' + on.at());
        check('tv-guide-scroll native, off: the focused row leaves the guide from the 7th row', buggy.slice(6, 20).every(v => !v.inView), off.list(buggy));
    });
    test('tv-guide-scroll', async check => {
        // A Jellyfin that measures the frame (as before 10.9): its own toCenter centres every row; nothing done.
        const t = await guideSetup(['tv-guide-scroll'], { fixed: true });
        t.focus(0);
        const down = await t.press('down', 20);
        check('tv-guide-scroll: a Jellyfin without the bug: Jellyfin\'s toCenter every time, nothing counted', down.every(v => v.inView) && down.slice(3).every(v => v.centred) && t.proto.calls === 20 && t.count() === 0, t.list(down));
        check('tv-guide-scroll: ...its getPos answer given back untouched (the scroller hooked all the same)', guideHooked(t.el) && t.ownAnswer(22) && t.ownAnswer(2) && t.count() === 0);
    });
    test('tv-guide-scroll', async check => {
        const t = await guideSetup(['tv-guide-scroll']);
        // Another emby-scroller (a home row) focused in the TV layout: not hooked, and Jellyfin's toCenter as it is.
        const row = Object.setPrototypeOf(t.doc.createElement('div'), t.proto);
        row.className = 'emby-scroller';
        row.innerHTML = '<div class="scrollSlider"><button type="button" class="card">Film</button></div>';
        let handed = 0;
        row.scroller = { toCenter() { handed++; }, getPos: () => ({ start: 0, center: 0, end: 0, size: 10, isVisible: true }) };
        t.doc.body.appendChild(row);
        row.querySelector('.card').focus();
        row.toCenter(row.querySelector('.card'), true);
        check('tv-guide-scroll: other emby-scrollers left alone', !guideHooked(row) && !Object.prototype.hasOwnProperty.call(row, 'toCenter') && handed === 1 && t.proto.toCenter === t.jellyfinToCenter);
        // The layout changed away from TV after the guide was hooked: Jellyfin's own answer, and its scroll.
        t.focus(0);
        t.doc.documentElement.classList.replace('layout-tv', 'layout-desktop');
        t.el.toCenter(t.cell(12), true);
        check('tv-guide-scroll: hooked, then out of the TV layout: Jellyfin\'s own getPos answer and scroll', guideHooked(t.el) && t.at() === 27 && t.ownAnswer(12) && t.count() === 0, String(t.at()));
        t.w.close();
        // Not the TV layout: the guide's scroller isn't hooked. A right-to-left layout, or a scroller that isn't the one
        // 12.4 has: Jellyfin's own answer, and nothing breaks.
        const runs = await Promise.all([guideSetup(['tv-guide-scroll'], { layout: 'desktop' }), guideSetup(['tv-guide-scroll'], { rtl: true }), guideSetup(['tv-guide-scroll'])]);
        const [desk, rtl, other] = runs;
        desk.focus(3);
        check('tv-guide-scroll: desktop layout: not hooked', !guideHooked(desk.el));
        rtl.focus(0);
        await rtl.press('down', 12);
        check('tv-guide-scroll: right to left: Jellyfin\'s own getPos answer', rtl.proto.calls === 12 && rtl.ownAnswer(12) && rtl.count() === 0);
        let otherCalls = 0;
        other.el.scroller = { toCenter() { otherCalls++; }, getScrollPosition: () => 0 };
        other.focus(0);
        await other.press('down', 12);
        check('tv-guide-scroll: a scroller without getPos: Jellyfin\'s own toCenter, no error', otherCalls === 12 && other.count() === 0);
    });
    test('tv-guide-scroll', async check => {
        const runs = await Promise.all([guideSetup('f=&c=tv-guide-scroll'), guideSetup('f=&c=tv-guide-scroll', { fixed: true }), guideSetup('f=&c=tv-guide-scroll', { rows: 12 }),
            guideSetup('f=&c=tv-guide-scroll', { rows: 12, native: true, pad: 0 })]);
        const [bug, fixed, short, shortNative] = runs;
        runs.forEach(t => t.focus(0));
        const first = await bug.press('down', 6);
        check('tv-guide-scroll check: rows Jellyfin would keep on screen: nothing told, still centred', checks(bug.posts).length === 0 && first.every(v => v.inView) && first.slice(3).every(v => v.centred), checksOf(bug));
        const rest = await bug.press('down', 14);
        check('tv-guide-scroll check: Jellyfin leaving a row off screen: "bug" told once, every row centred', checksOf(bug) === 'tv-guide-scroll:bug' && rest.every(v => v.inView && v.centred) && bug.count() === 17, checksOf(bug));
        const fine = await fixed.press('down', 20);
        check('tv-guide-scroll check: Jellyfin centring by itself: one clean pass (at most one an hour), nothing done', checksOf(fixed) === 'tv-guide-scroll:clean' && fine.every(v => v.inView && v.centred || v.row < 4) && fixed.count() === 0 && fixed.ownAnswer(12), checksOf(fixed));
        const shorter = await short.press('down', 11);
        check('tv-guide-scroll check: 12 channels, which Jellyfin keeps on screen off centre: nothing told, centred', checks(short.posts).length === 0 && shorter.every(v => v.inView) && shorter.slice(3).every(v => v.centred) && short.count() > 0, checksOf(short) + ' ' + short.list(shorter));
        const toEnd = await shortNative.press('down', 11);
        check('tv-guide-scroll check: ...scrolled natively without the bottom padding, the last rows, where both stop at the guide\'s end: no clean pass', checks(shortNative.posts).length === 0 && toEnd.every(v => v.inView) && shortNative.at() === 12 * ROW + 5 - 448, checksOf(shortNative) + ' ' + shortNative.list(toEnd));
    });
    test('tv-guide-scroll', async check => {
        const runs = await Promise.all([guideSetup('f=&w=tv-guide-scroll'), guideSetup('f=&w=tv-guide-scroll', { fixed: true })]);
        const [bug, fixed] = runs;
        runs.forEach(t => t.focus(0));
        const first = await bug.press('down', 6);
        check('tv-guide-scroll watch: Jellyfin\'s own getPos answer while rows stay on screen (the guide left at the top)', first.every(v => v.inView) && bug.at() === 0 && bug.proto.calls === 6 && bug.count() === 0 && checks(bug.posts).length === 0 && guideHooked(bug.el) && bug.ownAnswer(3));
        const seventh = await bug.press('down');
        check('tv-guide-scroll watch: the 7th row, which Jellyfin would leave off screen: told, the fix on here, the row centred', checksOf(bug) === 'tv-guide-scroll:bug' && modeOf(bug.w, 'tv-guide-scroll') === 'fix' && seventh[0].inView && seventh[0].centred && bug.count() === 1, checksOf(bug) + ' ' + bug.list(seventh));
        const rest = await bug.press('down', 13);
        check('tv-guide-scroll watch: ...and every row after it', rest.every(v => v.inView && v.centred) && bug.count() === 14, bug.list(rest));
        const fine = await fixed.press('down', 20);
        check('tv-guide-scroll watch: Jellyfin centring by itself: nothing told or done', fixed.posts.length === 0 && fine.every(v => v.inView) && fixed.count() === 0 && fixed.proto.calls === 20 && modeOf(fixed.w, 'tv-guide-scroll') === 'watch' && fixed.ownAnswer(12));
    });
    test('tv-guide-scroll', async check => {
        // Other callers of the scroller's getPos (none on 12.4's guide), outside the focus event of an Up or Down: the
        // corrected answer, neither judged nor counted. toStart's target doesn't depend on the frame size, so Jellyfin's
        // own toStart is right; judged as a centring, it would look like the bug.
        const runs = await Promise.all([guideSetup('f=&w=tv-guide-scroll'), guideSetup('f=&c=tv-guide-scroll'), guideSetup(['tv-guide-scroll'])]);
        const [watch, checked, fixed] = runs;
        runs.forEach(t => t.focus(0));
        await Promise.all(runs.map(t => t.press('down', 3)));
        runs.forEach(t => t.el.scroller.toStart(t.cell(15), true));
        check('tv-guide-scroll watch: toStart(row 15): the row at the top, nothing told, still watching',
            watch.at() === 15 * ROW && watch.posts.length === 0 && modeOf(watch.w, 'tv-guide-scroll') === 'watch' && watch.count() === 0, watch.at() + ' ' + checksOf(watch));
        check('tv-guide-scroll check: toStart(row 15): the row at the top, nothing told or counted', checked.at() === 15 * ROW && checks(checked.posts).length === 0 && checked.count() === 0, checked.at() + ' ' + checksOf(checked) + ' ' + checked.count());
        const centre = fixed.el.scroller.getCenterPosition(fixed.cell(15));
        fixed.el.toCenter(fixed.cell(18), true);
        check('tv-guide-scroll: getCenterPosition, toStart and a toCenter outside a focus event: corrected, nothing counted',
            Math.abs(centre - (15 * ROW + ROW / 2 - 224)) < 1 && Math.abs(fixed.at() - (18 * ROW + ROW / 2 - 224)) < 1 && fixed.count() === 0, centre + ' ' + fixed.at() + ' ' + fixed.count());
        const [w, c, f] = await Promise.all([watch.press('down', 4), checked.press('down', 4), fixed.press('down')]);
        check('tv-guide-scroll: ...the Ups and Downs after them judged and counted as before (watching and checking, the bug at the 7th row; on, a step-in at the 5th)',
            checksOf(watch) === 'tv-guide-scroll:bug' && modeOf(watch.w, 'tv-guide-scroll') === 'fix' && w[3].inView && w[3].centred &&
            checksOf(checked) === 'tv-guide-scroll:bug' && c[3].centred && f[0].centred && fixed.count() === 1,
            [checks(watch.posts), watch.list(w), checks(checked.posts), checked.list(c), fixed.list(f), fixed.count()].join(' | '));
    });

    // ================================================================ native-subtitles (#6728, #8621)
    const KEY = 'u1-localplayersubtitleappearance3';
    const subsSetup = async (ua, fixes = ['native-subtitles']) => {
        const env = await setup(fixes, { ua: ua });
        // the player page: jellyfin-web's video element inside its container
        env.openPlayer = () => {
            const c = env.doc.createElement('div');
            c.className = 'videoPlayerContainer';
            const v = env.doc.createElement('video');
            v.className = 'htmlvideoplayer';
            c.appendChild(v);
            env.doc.body.appendChild(c);
            return c;
        };
        env.read = () => env.w.localStorage.getItem(KEY);
        env.styling = () => JSON.parse(env.read() || '{}').subtitleStyling;
        return env;
    };
    test('native-subtitles', async check => {
        const s = await subsSetup(UA.chrome);
        s.w.localStorage.setItem(KEY, JSON.stringify({ subtitleStyling: 'Auto', textSize: 'larger', verticalPosition: -4 }));
        check('subs: outside the player Auto stays Auto', s.styling() === 'Auto' && !appliedCount(s.w, 'native-subtitles'));
        const player = s.openPlayer();
        const during = JSON.parse(s.read());
        check('subs: in the player Auto reads as Custom on desktop Chrome, other settings kept', during.subtitleStyling === 'Custom' && during.textSize === 'larger' && during.verticalPosition === -4);
        s.read(); s.read();
        check('subs: counted once per video', appliedCount(s.w, 'native-subtitles') === 1 && /Auto: Jellyfin's subtitle element \(Chrome 157\)/.test(logDetail(s.w, 0)));
        await wait(50);
        check('subs: reported', reported(s.posts).some(p => p.Fix === 'native-subtitles'));
        check('subs: the stored setting is never changed', JSON.parse(s.w.localStorage[KEY]).subtitleStyling === 'Auto');
        player.remove();
        check('subs: player closed: Auto again', s.styling() === 'Auto');
        s.openPlayer();
        s.read();
        check('subs: a new video counts again', appliedCount(s.w, 'native-subtitles') === 2);
    });
    test('native-subtitles', async check => {
        const s = await subsSetup(UA.chrome);
        s.openPlayer();
        check('subs: nothing stored yet: Custom in the player', s.styling() === 'Custom');
        s.w.localStorage.setItem(KEY, JSON.stringify({ subtitleStyling: 'Native', textSize: 'large' }));
        const native = s.read();
        check('subs: Native chosen: left exactly as stored', native === JSON.stringify({ subtitleStyling: 'Native', textSize: 'large' }));
        s.w.localStorage.setItem(KEY, JSON.stringify({ subtitleStyling: 'Custom' }));
        check('subs: Custom chosen: left alone', s.styling() === 'Custom');
        s.w.localStorage.setItem(KEY, '{not json');
        check('subs: unreadable value returned as stored', s.read() === '{not json');
        s.w.localStorage.setItem('u1-somethingelse', '{"subtitleStyling":"Auto"}');
        s.w.sessionStorage.setItem(KEY, '{"subtitleStyling":"Auto"}');
        check('subs: other keys and sessionStorage untouched', s.w.localStorage.getItem('u1-somethingelse') === '{"subtitleStyling":"Auto"}' && s.w.sessionStorage.getItem(KEY) === '{"subtitleStyling":"Auto"}');
    });
    test('native-subtitles', async check => {
        // jellyfin-web's userSettings.getSubtitleAppearanceSettings: Object.assign(defaults, JSON.parse(get(key) || '{}')),
        // with one shared defaults object. A Custom read in the player must not stick for the settings page afterwards.
        const s = await subsSetup(UA.chrome);
        const defaults = { verticalPosition: -3, aspectMode: 'contain' };
        const jellyfinRead = () => Object.assign(defaults, JSON.parse(s.w.localStorage.getItem(KEY) || '{}'));
        const player = s.openPlayer();
        const inPlayer = jellyfinRead().subtitleStyling;
        player.remove();
        const onSettingsPage = jellyfinRead().subtitleStyling;
        check('subs: Jellyfin\'s shared defaults don\'t keep Custom after the player (settings page shows Auto)', inPlayer === 'Custom' && onSettingsPage === 'Auto', inPlayer + ' / ' + onSettingsPage);
    });
    test('native-subtitles', async check => {
        const s = await subsSetup(UA.edge);
        s.openPlayer();
        check('subs: Edge (Chromium) switched too', s.styling() === 'Custom' && /\(Edge 157\)/.test(logDetail(s.w, 0)));
    });
    for (const name of ['firefox', 'safari', 'android', 'webview', 'webos']) {
        test('native-subtitles', async check => {
            const s = await subsSetup(UA[name]);
            s.openPlayer();
            check('subs: ' + name + ' not switched (Jellyfin picks there already, or not affected)', s.read() === null && !appliedCount(s.w, 'native-subtitles'));
            check('0.14 subs: ' + name + ': storage not even wrapped (the bug is desktop Chromium\'s)', !s.w.Storage.prototype.getItem.__wcfSubtitles);
        });
    }
    test('native-subtitles', async check => {
        const s = await subsSetup(UA.chrome, ['wake-audio']);
        s.openPlayer();
        check('subs switched off: localStorage untouched', !s.w.Storage.prototype.getItem.__wcfSubtitles && s.read() === null);
    });

    // Checking: seeing once what Jellyfin's own "Auto" picks
    const tracksOf = v => { const list = []; Object.defineProperty(v, 'textTracks', { value: list, configurable: true }); return list; };
    test('native-subtitles', async check => {
        const s = await subsSetup(UA.chrome, 'f=&c=native-subtitles');
        s.w.localStorage.setItem(KEY, JSON.stringify({ subtitleStyling: 'Auto', textSize: 'larger' }));
        check('subs check: outside the player: Auto', s.styling() === 'Auto');
        const player = s.openPlayer();
        const tracks = tracksOf(player.querySelector('video'));
        check('subs check: the first video reads Jellyfin\'s own Auto', s.styling() === 'Auto' && s.styling() === 'Auto' && !appliedCount(s.w, 'native-subtitles'));
        tracks.push({ label: 'manualTrack', mode: 'showing' }); // jellyfin-web's native path
        await wait(400);
        check('subs check: the browser\'s text track: told "bug"', checksOf(s) === 'native-subtitles:bug' && /\(Chrome 157\)/.test(s.posts.find(p => p.body.Result).body.Detail), checksOf(s));
        check('subs check: then the fix is back: Custom', s.styling() === 'Custom' && appliedCount(s.w, 'native-subtitles') === 1);
        player.remove();
        s.openPlayer();
        check('subs check: no second look this page', s.styling() === 'Custom' && checks(s.posts).length === 1);
    });
    test('native-subtitles', async check => {
        const s = await subsSetup(UA.chrome, 'f=&c=native-subtitles');
        const player = s.openPlayer();
        tracksOf(player.querySelector('video'));
        check('subs check: nothing stored: Auto for the look', s.styling() === 'Auto');
        const box = s.doc.createElement('div');
        box.className = 'videoSubtitles';
        box.innerHTML = '<div class="videoSubtitlesInner"></div>';
        player.appendChild(box); // jellyfin-web's own subtitle element
        await wait(400);
        check('subs check: Jellyfin\'s own element: told "fixed", and the fix stands down', checksOf(s) === 'native-subtitles:fixed' && modeOf(s.w, 'native-subtitles') === 'off', checksOf(s));
        const W = s.w.__webClientFixes;
        check('0.17.1 subs check: ...through the shared fixed(), listed in the device\'s checks with what it saw', W.checks.length === 1 && W.checks[0].result === 'fixed' && /Jellyfin's subtitle element \(Chrome 157\)/.test(W.checks[0].detail), JSON.stringify(W.checks));
        check('subs check: ...reads as stored from then on', s.read() === null);
        const qs = s.doc.querySelector;
        let looks = 0;
        s.doc.querySelector = function () { looks++; return qs.apply(this, arguments); };
        s.w.localStorage.setItem(KEY, JSON.stringify({ subtitleStyling: 'Auto' }));
        check('0.15 subs check: ...without even looking at the page', s.styling() === 'Auto' && looks === 0, String(looks));
    });
    test('native-subtitles', async check => {
        // A subtitle element left from before the look isn't Jellyfin choosing it.
        const s = await subsSetup(UA.chrome, 'f=&c=native-subtitles');
        const old = s.doc.createElement('div');
        old.className = 'videoSubtitles';
        old.innerHTML = '<div class="videoSubtitlesInner"></div>';
        s.doc.body.appendChild(old);
        const player = s.openPlayer();
        const tracks = tracksOf(player.querySelector('video'));
        s.read();
        await wait(400);
        tracks.push({ label: 'manualTrack', mode: 'showing' });
        await wait(400);
        check('subs check: an element already there doesn\'t count; the browser\'s track then does', checksOf(s) === 'native-subtitles:bug', checksOf(s));
    });
    test('native-subtitles', async check => {
        const s = await subsSetup(UA.chrome, 'f=&c=native-subtitles');
        for (let i = 0; i < 3; i++) {
            const player = s.openPlayer();
            s.read();
            player.remove(); // closed before any subtitles: nothing seen
            await wait(400);
        }
        s.openPlayer();
        check('subs check: three looks a page at most, then the fix', s.styling() === 'Custom' && checks(s.posts).length === 0);
    });
    test('native-subtitles', async check => {
        const s = await subsSetup(UA.chrome, 'f=&c=native-subtitles');
        Object.defineProperty(s.doc, 'fullscreenElement', { get: () => s.doc.body, configurable: true });
        s.openPlayer();
        check('subs check: no look in fullscreen (the bug shows there): the fix', s.styling() === 'Custom');
    });
    test('native-subtitles', async check => {
        const s = await subsSetup(UA.firefox, 'f=&c=native-subtitles');
        s.openPlayer();
        check('subs check: not Chromium: nothing looked at or changed', s.read() === null && checks(s.posts).length === 0 && !s.w.Storage.prototype.getItem.__wcfSubtitles);
    });

    // ================================================================ letter-bar (jellyfin-web #8562)
    // AlphabetPicker.tsx: a fixed box from 96 px down to the window's bottom, its MUI Paper of letters centred in it.
    // jsdom lays nothing out: the sizes are a 1366×768 laptop's (673 px of letters, 561 px of room in a 657 px window),
    // the letters running off both ends unless something keeps them to the box: the fix's class on <html> (its rule,
    // checked once through jsdom's style cascade, which is too slow to lay out with), or opts.fixed for a Jellyfin that
    // does it itself.
    const letterBar = async (fixes, opts = {}) => {
        const s = await setup(fixes, { hash: '#/movies' });
        const { w, doc } = s;
        const box = doc.createElement('div');
        box.className = 'alphaPicker-fixed-right';
        const paper = doc.createElement('div');
        paper.className = 'MuiPaper-root';
        if (opts.fixed) { paper.style.maxHeight = '100%'; paper.style.overflowY = 'auto'; }
        box.appendChild(paper);
        const need = opts.need || 673, room = 561, top = 96;
        const rect = (t, h) => ({ top: t, bottom: t + h, height: h, left: 1300, right: 1340, width: 40, x: 1300, y: t });
        box.getBoundingClientRect = () => rect(top, room);
        paper.getBoundingClientRect = () => {
            const h = opts.fixed || doc.documentElement.classList.contains('wcf-letter-bar') ? Math.min(need, room) : need;
            return rect(top + (room - h) / 2, h);
        };
        Object.defineProperty(paper, 'scrollHeight', { get: () => need });
        Object.defineProperty(paper, 'clientHeight', { get: () => paper.getBoundingClientRect().height });
        const show = (name = 'wcf-letter-bar-shown') => {
            if (!box.isConnected) { doc.body.appendChild(box); }
            const e = new w.Event('animationstart', { bubbles: true });
            Object.defineProperty(e, 'animationName', { value: name });
            box.dispatchEvent(e);
        };
        const inside = () => { const b = box.getBoundingClientRect(), p = paper.getBoundingClientRect(); return p.top >= b.top && p.bottom <= b.bottom; };
        const styles = () => fixStyles(doc);
        const count = () => appliedCount(w, 'letter-bar');
        return Object.assign(s, { box, paper, show, inside, styles, count });
    };
    test('letter-bar', async check => {
        const l = await letterBar(['letter-bar']);
        const st = l.styles();
        check('0.15 letter-bar: one style element, with the rule and the bar\'s appearance animation', st.length === 1 && /\.wcf-letter-bar \.alphaPicker-fixed-right > \* \{ max-height: 100%; overflow-y: auto;/.test(st[0]) && /@keyframes wcf-letter-bar-shown/.test(st[0]) && /\.alphaPicker-fixed-right \{ animation: wcf-letter-bar-shown 1ms; \}/.test(st[0]), st.join('|'));
        l.show();
        check('0.15 letter-bar: the letters kept inside their space', l.doc.documentElement.classList.contains('wcf-letter-bar') && l.inside());
        check('0.15 letter-bar: the rule reaches the bar\'s Paper', l.w.getComputedStyle(l.paper).overflowY === 'auto' && l.w.getComputedStyle(l.paper).maxHeight === '100%');
        check('0.15 letter-bar: counted when the rule mattered', l.count() === 1 && logDetail(l.w, 0) === 'kept the letter bar inside its space (673 px of letters in 561 px)', JSON.stringify(l.w.__webClientFixes.log));
    });
    test('letter-bar', async check => {
        const l = await letterBar(['letter-bar'], { need: 400 });
        l.show();
        l.show('MuiFade'); // anyone else's animation
        check('0.15 letter-bar: letters that fit (a taller window): nothing to count', l.inside() && l.count() === 0);
    });
    test('letter-bar', async check => {
        const l = await letterBar([]);
        l.show();
        check('0.15 letter-bar: off: no style added, the letters run off (the bug)', l.styles().length === 0 && !l.inside() && l.count() === 0);
    });
    test('letter-bar', async check => {
        const l = await letterBar('f=&c=letter-bar');
        l.show();
        check('0.15 letter-bar check: letters running off is the bug (and repaired)', checksOf(l) === 'letter-bar:bug' && l.inside(), checksOf(l));
    });
    test('letter-bar', async check => {
        const l = await letterBar('f=&c=letter-bar', { fixed: true });
        l.show();
        check('0.15 letter-bar check: Jellyfin keeping them inside is a clean pass', checksOf(l) === 'letter-bar:clean' && l.count() === 0, checksOf(l));
    });
    test('letter-bar', async check => {
        const fits = await letterBar('f=&c=letter-bar', { need: 400 });
        fits.show();
        check('0.15 letter-bar check: letters that fit tell nothing', fits.posts.length === 0);
    });
    test('letter-bar', async check => {
        const l = await letterBar('f=&w=letter-bar');
        check('0.15 letter-bar watch: the rule off', !l.doc.documentElement.classList.contains('wcf-letter-bar') && l.styles().length === 1);
        l.show();
        check('0.15 letter-bar watch: the bug reported, and the rule on from then', checksOf(l) === 'letter-bar:bug' && modeOf(l.w, 'letter-bar') === 'fix' && l.inside() && l.count() === 1, checksOf(l));
    });

    // ================================================================ card-overlay (jellyfin-web #8542)
    // card.scss: a hoverable card's overlay shows on :hover and on :focus-within. jsdom has no hover, counts every focus
    // as the keyboard's (:focus-visible) and doesn't restyle on focus changes, so here the overlay's opacity is
    // Jellyfin's rule as a fake (shown while the focus is inside the card, unless the fix's class is on <html>, or
    // opts.fixed for a Jellyfin that hides it itself) and the button's :focus-visible is the test's to say. The rule
    // itself is checked in a real browser.
    const cardSetup = async (fixes, opts = {}) => {
        const s = await setup(fixes, {
            before: win => {
                if (opts.css !== false) { win.CSS = { supports: () => true }; }
                const gcs = win.getComputedStyle.bind(win);
                win.getComputedStyle = (el, pseudo) => {
                    if (el && el.classList && el.classList.contains('cardOverlayContainer')) {
                        const card = el.closest('.card-hoverable');
                        const within = !!card && card.contains(win.document.activeElement);
                        const hidden = opts.fixed || win.document.documentElement.classList.contains('wcf-card-overlay');
                        return { opacity: within && !hidden ? '1' : '0' };
                    }
                    return gcs(el, pseudo);
                };
            }
        });
        const { w, doc } = s;
        const card = doc.createElement('div');
        card.className = opts.hoverable === false ? 'card' : 'card card-hoverable';
        card.innerHTML = '<div class="cardBox"><div class="cardOverlayContainer"><button is="paper-icon-button-light" class="cardOverlayButton cardOverlayButton-hover" data-action="markplayed"><span class="material-icons check"></span></button></div><button class="cardText">Name</button></div>';
        doc.body.appendChild(card);
        const button = card.querySelector('.cardOverlayButton'), icon = button.querySelector('span'), overlay = card.querySelector('.cardOverlayContainer');
        let keyboard = false;
        button.matches = function (sel) { return sel === ':focus-visible' ? keyboard && doc.activeElement === button : w.Element.prototype.matches.call(this, sel); };
        const click = (target = icon, detail = 1) => {
            (target.closest('button') || target).focus();
            target.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, detail }));
        };
        const leave = async () => { card.dispatchEvent(new w.MouseEvent('pointerleave')); await wait(10); };
        const shown = () => w.getComputedStyle(overlay).opacity === '1';
        const styles = () => fixStyles(doc);
        const count = () => appliedCount(w, 'card-overlay');
        return Object.assign(s, { card, button, icon, overlay, click, leave, shown, styles, count, setKeyboard: v => { keyboard = v; } });
    };
    test('card-overlay', async check => {
        const c = await cardSetup(['card-overlay']);
        const st = c.styles();
        check('0.15 card-overlay: one style rule: a card the mouse left, focused by a click, hides its overlay', st.length === 1 && st[0].includes('.wcf-card-overlay .card-hoverable:focus-within:not(:hover):not(:has(:focus-visible)) .cardOverlayContainer, .wcf-card-overlay .card-hoverable:focus-within:not(:hover):not(:has(:focus-visible)) .cardOverlayButton-hover { opacity: 0; }') && c.doc.documentElement.classList.contains('wcf-card-overlay'), st.join('|'));
        c.click();
        await c.leave();
        check('0.15 card-overlay: a click on an overlay button, then the mouse leaving: hidden, counted', !c.shown() && c.count() === 1 && logDetail(c.w, 0) === 'hid a card\'s overlay a click had kept showing', JSON.stringify(c.w.__webClientFixes.log));
        c.click();
        c.click();
        await c.leave();
        await c.leave();
        check('0.15 card-overlay: one look per time the mouse leaves', c.count() === 2);
    });
    test('card-overlay', async check => {
        const c = await cardSetup(['card-overlay']);
        c.click(c.button, 0); // Enter on the focused button: a click with detail 0
        await c.leave();
        c.setKeyboard(true);
        c.click();
        await c.leave();
        check('0.15 card-overlay: the keyboard\'s clicks and focus are left alone', c.count() === 0);
        c.setKeyboard(false);
        c.click();
        const other = c.doc.createElement('input');
        c.doc.body.appendChild(other);
        other.focus(); // the ⋮ menu's list took the focus
        await c.leave();
        check('0.15 card-overlay: the focus gone from the card before the mouse left: nothing to do', c.count() === 0);
        c.click(c.card.querySelector('.cardText'));
        await c.leave();
        check('0.15 card-overlay: a button outside the overlay: left alone', c.count() === 0);
    });
    test('card-overlay', async check => {
        const c = await cardSetup(['card-overlay'], { hoverable: false });
        c.click();
        await c.leave();
        check('0.15 card-overlay: phone and TV layouts\' cards (not hoverable): left alone', c.count() === 0);
    });
    test('card-overlay', async check => {
        const old = await cardSetup(['card-overlay'], { css: false });
        old.click();
        await old.leave();
        check('0.15 card-overlay: a browser without :has(): nothing installed', old.styles().length === 0 && !old.doc.documentElement.classList.contains('wcf-card-overlay') && old.count() === 0);
    });
    test('card-overlay', async check => {
        const c = await cardSetup([]);
        c.click();
        await c.leave();
        check('0.15 card-overlay: off: no style, the overlay stays (the bug)', c.styles().length === 0 && c.shown() && c.count() === 0);
    });
    test('card-overlay', async check => {
        const c = await cardSetup('f=&c=card-overlay');
        c.click();
        await c.leave();
        check('0.15 card-overlay check: Jellyfin\'s overlay still shown is the bug (and repaired)', checksOf(c) === 'card-overlay:bug' && !c.shown(), checksOf(c));
    });
    test('card-overlay', async check => {
        const c = await cardSetup('f=&c=card-overlay', { fixed: true });
        c.click();
        await c.leave();
        check('0.15 card-overlay check: Jellyfin hiding it itself is a clean pass', checksOf(c) === 'card-overlay:clean' && c.count() === 0, checksOf(c));
    });
    test('card-overlay', async check => {
        const c = await cardSetup('f=&w=card-overlay');
        check('0.15 card-overlay watch: the rule off', !c.doc.documentElement.classList.contains('wcf-card-overlay'));
        c.click();
        await c.leave();
        check('0.15 card-overlay watch: the bug reported, and the rule on from then', checksOf(c) === 'card-overlay:bug' && modeOf(c.w, 'card-overlay') === 'fix' && !c.shown() && c.count() === 1, checksOf(c));
    });
    test('card-overlay', async check => {
        const c = await cardSetup(['card-overlay', 'letter-bar']);
        const st = c.styles();
        check('0.15 styles: the style fixes share one style element', st.length === 1 && st[0].includes('wcf-card-overlay') && st[0].includes('wcf-letter-bar'), st.length);
    });

    // ================================================================ kde-media-keys (jellyfin-web #5208, #5087)
    // KDE's Plasma Browser Integration as its scripts work: its content script empties its list of the page's media
    // session actions on a pagehide at window (content-script.js sendPlayerGone); its page script replaces
    // navigator.mediaSession.setActionHandler with its own (an own property) and hands the content script that list
    // whenever it changes, and defines metadata and playbackState as accessors (page-script.js). Both run as the page
    // starts; opts.other: another plugin's hook (an own setActionHandler of its own) on top, as a plugin's script
    // running after this one would add it; opts.late: the shim comes after this script
    // (the extension reads its settings first), still before jellyfin-web sets its handlers. opts.shim false: a browser
    // without the extension (its own media session; a window listener stands in for any other); opts.session false: no
    // media session at all. jellyfin-web sets its eight handlers once, at start-up (mediaSessionSubscriber.ts), and on
    // each change of view sends the view events and their page twins as CustomEvents with bubbles: true, the old view's
    // hide events around the new one's show (viewManager.js); opts.fixed: a Jellyfin whose page events don't bubble.
    // heard: what jellyfin-web's own pagehide listeners (one on the document, as pageClassOn adds, one on each view) got.
    const MEDIA_ACTIONS = ['pause', 'play', 'previoustrack', 'nexttrack', 'stop', 'seekto', 'seekbackward', 'seekforward'];
    const kdeSetup = async (fixes, opts = {}) => {
        const ext = { actions: [], gone: 0 };
        const shim = win => {
            const session = win.navigator.mediaSession, native = session.setActionHandler, handlers = {};
            session.setActionHandler = function (name, cb) {
                const before = Object.keys(handlers).sort().join();
                if (cb) { handlers[name] = cb; } else { delete handlers[name]; }
                if (Object.keys(handlers).sort().join() !== before) { ext.actions = Object.keys(handlers); }
                return native.call(session, name, cb);
            };
            const kept = { metadata: null, playbackState: 'none' };
            ['metadata', 'playbackState'].forEach(k => Object.defineProperty(session, k, { get: () => kept[k], set: v => { kept[k] = v; } }));
        };
        const otherHook = win => { // another plugin wrapping setActionHandler (an own property)
            const ms = win.navigator.mediaSession, original = ms.setActionHandler.bind(ms);
            ms.setActionHandler = (action, handler) => original(action, handler);
        };
        const s = await setup(fixes, {
            before: win => {
                if (opts.app) { win.NativeInterface = {}; }
                if (opts.session !== false) {
                    class MediaSession { setActionHandler() {} }
                    win.navigator.mediaSession = new MediaSession();
                }
                win.addEventListener('pagehide', () => { ext.gone++; ext.actions = []; });
                if (opts.shim !== false && opts.session !== false && !opts.late) { shim(win); }
            }
        });
        const { w, doc } = s;
        if (opts.late) { shim(w); }
        if (opts.other) { otherHook(w); }
        if (opts.session !== false) { MEDIA_ACTIONS.forEach(a => w.navigator.mediaSession.setActionHandler(a, () => {})); }
        const heard = { doc: 0, view: 0 };
        doc.addEventListener('pagehide', e => { if (e.target.classList && e.target.classList.contains('page')) { heard.doc++; } });
        const send = (view, name) => {
            const info = { detail: { type: null, properties: [] }, bubbles: !opts.fixed, cancelable: false };
            view.dispatchEvent(new w.CustomEvent(name, info));
            view.dispatchEvent(new w.CustomEvent(name.replace('view', 'page'), info));
        };
        let current = null;
        const change = () => {
            const view = doc.createElement('div');
            view.className = 'page';
            view.setAttribute('data-role', 'page');
            view.addEventListener('pagehide', () => { heard.view++; });
            doc.body.appendChild(view);
            if (current) { send(current, 'viewbeforehide'); }
            send(view, 'viewbeforeshow');
            if (current) { send(current, 'viewhide'); }
            send(view, 'viewshow');
            current = view;
        };
        change(); // the page Jellyfin opens on: nothing hidden
        const keeps = () => ext.actions.includes('nexttrack') && ext.actions.includes('previoustrack');
        return Object.assign(s, { ext, heard, change, keeps, count: () => appliedCount(w, 'kde-media-keys') });
    };
    test('kde-media-keys', async check => {
        const k = await kdeSetup(['kde-media-keys']);
        check('kde-media-keys: the extension has Jellyfin\'s actions from the start', k.ext.actions.length === 8 && k.keeps(), k.ext.actions.join());
        k.change();
        k.change();
        await wait(10);
        check('kde-media-keys: page changes: Next and Previous kept, the player not gone', k.keeps() && k.ext.gone === 0, JSON.stringify(k.ext));
        check('kde-media-keys: ...counted each time', k.count() === 2 && logDetail(k.w, 0) === 'kept a page change\'s pagehide from the window, so the Plasma Browser Integration keeps Next and Previous', JSON.stringify(k.w.__webClientFixes.log));
        check('kde-media-keys: Jellyfin\'s own listeners (the document\'s and the views\') still hear its pagehide', k.heard.doc === 2 && k.heard.view === 2, JSON.stringify(k.heard));
        k.w.dispatchEvent(new k.w.PageTransitionEvent('pagehide', { persisted: false }));
        check('kde-media-keys: the browser\'s real pagehide (on window) still reaches the extension, and isn\'t counted', k.ext.gone === 1 && k.count() === 2);
    });
    test('kde-media-keys', async check => {
        const k = await kdeSetup(['kde-media-keys']);
        const view = k.doc.querySelector('.page');
        view.dispatchEvent(new k.w.Event('pagehide', { bubbles: true }));
        k.doc.dispatchEvent(new k.w.CustomEvent('pagehide', { bubbles: true }));
        view.dispatchEvent(new k.w.CustomEvent('pagebeforehide', { bubbles: true }));
        check('kde-media-keys: a pagehide that isn\'t jellyfin-web\'s page change (a plain Event, one sent on the document), and pagebeforehide: left alone', k.ext.gone === 2 && k.count() === 0, JSON.stringify(k.ext));
    });
    test('kde-media-keys', async check => {
        const k = await kdeSetup(['kde-media-keys'], { late: true });
        k.change();
        check('kde-media-keys: the shim coming after this script (before Jellyfin\'s handlers): kept all the same', k.keeps() && k.ext.gone === 0 && k.count() === 1, JSON.stringify(k.ext));
    });
    test('kde-media-keys', async check => {
        const k = await kdeSetup(['kde-media-keys'], { shim: false });
        k.change();
        check('kde-media-keys: no extension (the browser\'s own media session): the page change goes on to window, as Jellyfin sends it', k.ext.gone === 1 && k.count() === 0 && k.heard.doc === 1);
        k.w.close();
        const none = await kdeSetup(['kde-media-keys'], { session: false });
        none.change();
        check('kde-media-keys: no media session at all: the same', none.ext.gone === 1 && none.count() === 0);
        none.w.close();
        const app = await kdeSetup(['kde-media-keys'], { app: true });
        app.change();
        check('kde-media-keys: the Android app (no browser extensions): nothing installed', app.ext.gone === 1 && app.count() === 0);
    });
    test('kde-media-keys', async check => {
        // Another plugin may wrap setActionHandler too (an own property, as the extension's shim is): 0.16.0.0 took that
        // for the extension, stopping each page change's pagehide and counting it.
        const [alone, both] = [await kdeSetup(['kde-media-keys'], { shim: false, other: true }), await kdeSetup(['kde-media-keys'], { other: true })];
        alone.change(); both.change();
        check('0.16.1 kde-media-keys: another plugin\'s hook without the extension: the page change goes on to window, nothing counted', alone.ext.gone === 1 && alone.count() === 0 && alone.heard.doc === 1, JSON.stringify(alone.ext) + ' ' + alone.count());
        check('0.16.1 kde-media-keys: another plugin\'s hook over the extension\'s shim: still kept', both.ext.gone === 0 && both.count() === 1 && both.keeps(), JSON.stringify(both.ext) + ' ' + both.count());
        alone.w.close(); both.w.close();
    });
    test('kde-media-keys', async check => {
        const k = await kdeSetup([]);
        k.change();
        check('kde-media-keys: off: a page change empties the extension\'s actions (the bug)', !k.keeps() && k.ext.actions.length === 0 && k.ext.gone === 1 && k.count() === 0);
    });
    test('kde-media-keys', async check => {
        const k = await kdeSetup('f=&c=kde-media-keys');
        k.change();
        k.change();
        await wait(10);
        check('kde-media-keys check: the page change\'s pagehide on its way to window is the bug (once a page), and repaired', checksOf(k) === 'kde-media-keys:bug' && k.keeps() && k.ext.gone === 0 && k.count() === 2, checksOf(k));
    });
    test('kde-media-keys', async check => {
        const k = await kdeSetup('f=&c=kde-media-keys', { fixed: true });
        k.change();
        k.change();
        await wait(10);
        check('kde-media-keys check: a page change sending no pagehide on to window is a clean pass (once an hour)', checksOf(k) === 'kde-media-keys:clean' && k.keeps() && k.count() === 0, checksOf(k));
    });
    test('kde-media-keys', async check => {
        const k = await kdeSetup('f=&c=kde-media-keys', { shim: false });
        k.change();
        await wait(10);
        const fixed = await kdeSetup('f=&c=kde-media-keys', { shim: false, fixed: true });
        fixed.change();
        await wait(10);
        check('kde-media-keys check: without the extension a page change tells nothing either way', checks(k.posts).length === 0 && checks(fixed.posts).length === 0 && k.ext.gone === 1, checksOf(k));
    });
    test('kde-media-keys', async check => {
        const k = await kdeSetup('f=&w=kde-media-keys');
        k.change();
        check('kde-media-keys watch: the bug reported and the fix back on, before the extension heard that pagehide', checksOf(k) === 'kde-media-keys:bug' && modeOf(k.w, 'kde-media-keys') === 'fix' && k.keeps() && k.ext.gone === 0 && k.count() === 1, checksOf(k) + ' ' + JSON.stringify(k.ext));
        k.change();
        check('kde-media-keys watch: ...and kept from then on', k.keeps() && k.count() === 2 && checks(k.posts).length === 1);
        k.w.close();
        const fixed = await kdeSetup('f=&w=kde-media-keys', { fixed: true });
        fixed.change();
        await wait(10);
        check('kde-media-keys watch: a Jellyfin whose page events stay in the page: nothing reported or done', checks(fixed.posts).length === 0 && modeOf(fixed.w, 'kde-media-keys') === 'watch' && fixed.count() === 0);
    });

    // ================================================================ episode-end (jellyfin-desktop #634)
    // An episode playing on the video page (#videoOsdPage) in Jellyfin Desktop, with jellyfin-web's playbackManager and
    // players (jellyfinPlayback), "Play next episode automatically" off unless opts.autoplay. The player is a stand-in for
    // the app's mpv player (mpvVideoPlayer.js): jellyfin-web's video player, but for its currentSrc(), empty once it has
    // ended or stopped (just after its stop event).
    // The page (12.4's apps/legacy/controllers/playback/video/index.js) goes back at a stop unless the next item is a
    // video (554-563), and as it closes (viewbeforehide) stops the player if playbackManager.isPlayingVideo()
    // (1591-1601); then the router shows the next page (viewhide). opts.fixed: a Jellyfin whose page stops the player if
    // it is on an item at all; opts.fixedAtEnd: one that lets go of an ended player at once when nothing plays next.
    // opts.html: jellyfin-web's own video player (mpv off in the app); opts.keepsSrc: an mpv player whose currentSrc()
    // survives the end, as the html one's does; opts.other: another plugin's player, otherwise like mpv's.
    // opts.app false: a browser (no window.jmpInfo). opts.start: the first episode played, of three.
    const EPISODES = [1, 2, 3].map(n => Object.assign(filmItem('ep' + n), { Name: 'Episode ' + n, Type: 'Episode' }));
    const mpvPlayer = (player, element, keepsSrc) => {
        const { play, stop, currentSrc } = player;
        let ended = false;
        const end = () => { ended = !keepsSrc; };
        return Object.assign(player, {
            play(options) {
                ended = false;
                return play.call(player, options).then(() => { element().addEventListener('ended', end); });
            },
            stop(destroy) {
                const stopped = stop.call(player, destroy);
                end();
                return stopped;
            },
            currentSrc: () => (ended ? null : currentSrc())
        });
    };
    const episodeSetup = async (query, opts = {}) => {
        const original = {};
        let player = null, destroys = 0;
        const s = await jellyfinPlayback(query, {
            pm: { nextEpisodeAutoPlay: !!opts.autoplay },
            hash: '#/video',
            before: win => { if (opts.app !== false) { win.jmpInfo = { settings: {} }; } },
            players: ({ audio, video, another }) => {
                player = opts.html ? video : mpvPlayer(another(opts.other ? 'otherplayer' : 'mpvvideoplayer', 'video'), () => s.lastElement(), opts.keepsSrc);
                const destroy = player.destroy;
                player.destroy = () => { destroys++; destroy.call(player); };
                return [audio, player];
            },
            made: pm => { Object.assign(original, { nextTrack: pm.nextTrack, previousTrack: pm.previousTrack }); }
        });
        const { w, doc, pm } = s, Ev = w.Events;
        const view = doc.createElement('div');
        view.id = 'videoOsdPage';
        view.className = 'page libraryPage';
        doc.body.appendChild(view);
        const onViewHideStopPlayback = () => {
            if (opts.fixed ? !!pm.currentItem(player) : typeof pm.isPlayingVideo === 'function' && pm.isPlayingVideo()) {
                view.removeEventListener('viewbeforehide', onViewHideStopPlayback);
                pm.stop(player);
            }
        };
        // Leaving the page: the router's change of URL, then viewManager's events from the old view (from: another page).
        const leave = (from = view) => {
            if (from === view) {
                if (view.classList.contains('hide')) { return; }
                w.history.pushState(null, '', '#/details?id=ep1');
            }
            viewEvent(from, 'viewbeforehide');
            viewEvent(from, 'viewhide');
            if (from === view) { view.classList.add('hide'); }
        };
        const onPageStop = (e, state) => {
            if (state.NextMediaType !== 'Video') {
                view.removeEventListener('viewbeforehide', onViewHideStopPlayback);
                leave();
            }
        };
        const onPageStart = () => { // enableStopOnBack (1603-1609)
            view.removeEventListener('viewbeforehide', onViewHideStopPlayback);
            if (pm.isPlayingVideo(player)) { view.addEventListener('viewbeforehide', onViewHideStopPlayback); }
        };
        Ev.on(player, 'playbackstop', onPageStop);
        Ev.on(player, 'playbackstart', onPageStart);
        view.addEventListener('viewbeforehide', () => { // releaseCurrentPlayer (609-624)
            Ev.off(player, 'playbackstop', onPageStop);
            Ev.off(player, 'playbackstart', onPageStart);
        });
        if (opts.fixedAtEnd) {
            Ev.on(pm, 'playbackstop', () => {
                w.Promise.resolve().then(() => {
                    player.streamInfo = null;
                    player.destroy();
                    pm._currentPlayer = null;
                    Ev.trigger(pm, 'playerchange', [null, null, player]);
                });
            });
        }
        await pm.play({ items: EPISODES, startIndex: opts.start || 0, fullscreen: true });
        await s.started(0);
        return Object.assign(s, {
            player, original, leave,
            left: () => view.classList.contains('hide'), // the video page closed
            destroys: () => destroys,
            end: () => s.media.finish(s.lastElement()),
            leftovers: () => [doc.querySelector('.videoPlayerContainer') ? 'container' : '', doc.body.classList.contains('hide-scroll') ? 'hide-scroll' : '', pm._currentPlayer === player ? 'current' : ''].filter(Boolean).join(),
            count: () => appliedCount(w, 'episode-end'),
            playing: () => (pm.currentItem(player) || {}).Id,
            // another page of viewManager's, in the document
            otherPage: () => { const page = doc.createElement('div'); page.className = 'page'; doc.body.appendChild(page); return page; }
        });
    };
    test('episode-end', async check => {
        const e = await episodeSetup(['episode-end']);
        check('episode-end: the episode plays in the desktop app\'s player', e.leftovers() === 'container,hide-scroll,current' && e.player.currentSrc() !== null);
        e.end();
        await wait(10);
        check('episode-end: it ends with the next one queued, autoplay off: the video page stays, the player kept (as Jellyfin has it)', !e.left() && e.leftovers() === 'container,hide-scroll,current' && e.player.currentSrc() === null && e.playing() === 'ep1' && e.count() === 0, e.leftovers());
        e.leave();
        await wait(10);
        check('episode-end: Back: the player is stopped, destroyed and dropped, as in browsers', e.leftovers() === '' && e.destroys() >= 1 && e.pm._currentPlayer === null, e.leftovers());
        check('episode-end: ...through playbackManager.stop (its second stop report, as jellyfin-web\'s own stop sends in browsers)', e.stoppedItems() === 'ep1,ep1' && e.pm.stopCalls === 1, e.stoppedItems());
        check('episode-end: ...counted once', e.count() === 1 && logDetail(e.w, 0) === 'stopped the player an ended episode left behind after the video page closed', JSON.stringify(e.w.__webClientFixes.log));
        e.leave(e.otherPage());
        await wait(10);
        check('episode-end: ...and that is all: nothing more on later page changes', e.count() === 1);
    });
    test('episode-end', async check => {
        // Another plugin's player in the desktop app, its video ending with the next one queued and still current as the
        // video page closes (its currentSrc emptied, as mpv's is): that plugin's to stop; nothing done or judged here.
        const runs = await Promise.all([episodeSetup(['episode-end'], { other: true }), episodeSetup('f=&c=episode-end', { other: true })]);
        for (const e of runs) {
            e.end();
            e.leave();
        }
        await wait(10);
        const [on, checked] = runs;
        check('episode-end: another plugin\'s player left current after Back: not stopped, nothing counted', on.leftovers() === 'container,hide-scroll,current' && on.destroys() === 0 && on.count() === 0, on.leftovers());
        check('episode-end check: ...nor judged', !checks(checked.posts).length && checked.count() === 0 && checked.leftovers() === 'container,hide-scroll,current', checksOf(checked) + ' ' + checked.leftovers());
    });
    test('episode-end', async check => {
        const e = await episodeSetup([]);
        e.end();
        e.leave();
        await wait(10);
        check('episode-end: off: after Back the player stays current, its container and hide-scroll left (the bug)', e.leftovers() === 'container,hide-scroll,current' && e.destroys() === 0 && e.stoppedItems() === 'ep1', e.leftovers());
        check('episode-end: off: playbackManager\'s nextTrack left alone', e.pm.nextTrack === e.original.nextTrack);
    });
    test('episode-end', async check => {
        // (12.4 reports the ended episode's stop once more as the next one starts: playbackmanager.js 3639-3641)
        const e = await episodeSetup(['episode-end'], { autoplay: true });
        e.end();
        await e.started(1);
        check('episode-end: autoplay on: the next episode plays on the same page', !e.left() && e.playing() === 'ep2' && e.player.currentSrc() !== null && e.pm.nextTrack !== e.original.nextTrack);
        e.leave();
        await wait(10);
        check('episode-end: ...Back stops it the way Jellyfin does, the fix not stepping in', e.leftovers() === '' && e.count() === 0 && e.stoppedItems() === 'ep1,ep1,ep2', e.leftovers() + ' ' + e.stoppedItems());
    });
    test('episode-end', async check => {
        // The next episode asked for after the end, autoplay off: the up-next prompt's Start now and the page's Next button
        // call playbackManager.nextTrack(player); Previous, previousTrack.
        // leaveDuring: the page closed with that play on its way (the ended episode still on the player), then the play let
        // go on; whether it was still waiting once the page had closed.
        const leaveDuring = async (t, name) => {
            t.end();
            t.pm.hold('precheck');
            t.pm[name](t.player);
            await until(() => t.pm.held('precheck') === 1, 30000);
            t.leave();
            await settle();
            const waiting = t.pm.held('precheck') === 1;
            t.pm.release('precheck');
            await t.started(1);
            return waiting;
        };
        const e = await episodeSetup(['episode-end']);
        e.end();
        e.pm.nextTrack(e.player);
        await e.started(1);
        e.leave();
        await wait(10);
        check('episode-end: Next after the end: the next episode plays, and Back stops it as Jellyfin does', e.stoppedItems() === 'ep1,ep1,ep2' && e.leftovers() === '' && e.count() === 0, e.stoppedItems());
        e.w.close();
        const slow = await episodeSetup(['episode-end']);
        const nextWaiting = await leaveDuring(slow, 'nextTrack');
        check('episode-end: Next, then Back before it has started: left alone, and the next episode plays', nextWaiting && slow.count() === 0 && slow.destroys() === 0 && slow.playing() === 'ep2' && slow.leftovers() === 'container,hide-scroll,current', slow.leftovers());
        slow.w.close();
        const prev = await episodeSetup(['episode-end'], { start: 1 });
        const previousWaiting = await leaveDuring(prev, 'previousTrack');
        check('episode-end: Previous, then Back before it has started: left alone too', previousWaiting && prev.count() === 0 && prev.playing() === 'ep1' && prev.destroys() === 0, prev.playing());
        prev.w.close();
        // Previous on the first episode plays nothing (playbackManager has none before it): Back still stops the player.
        const first = await episodeSetup(['episode-end']);
        first.end();
        first.pm.previousTrack(first.player);
        first.leave();
        await wait(10);
        check('episode-end: Previous on the first episode (nothing plays), then Back: the ended player still stopped', first.leftovers() === '' && first.count() === 1, first.leftovers());
    });
    test('episode-end', async check => {
        const runs = await Promise.all([episodeSetup('f=&c=episode-end', { keepsSrc: true }), episodeSetup('f=&c=episode-end')]);
        const [fixedApp, dropped] = runs;
        fixedApp.end();
        fixedApp.leave();
        // Jellyfin drops the ended player as the page closes, but leaves its container and hide-scroll
        dropped.end();
        dropped.doc.getElementById('videoOsdPage').addEventListener('viewbeforehide', () => { dropped.pm._currentPlayer = null; });
        dropped.leave();
        await wait(10);
        check('episode-end check: the app\'s player keeping its source at the end (jellyfin-web stops it itself): a clean pass', checksOf(fixedApp) === 'episode-end:clean' && fixedApp.leftovers() === '' && fixedApp.count() === 0, checksOf(fixedApp) + ' ' + fixedApp.leftovers());
        check('episode-end check: the player dropped with its container left: no clean pass', !checks(dropped.posts).includes('episode-end:clean'), checksOf(dropped) + ' ' + dropped.leftovers());
    });
    test('episode-end', async check => {
        const e = await episodeSetup(['episode-end'], { start: 2 });
        e.end();
        await wait(10);
        check('episode-end: the last episode ends: the page goes back and Jellyfin destroys the player itself, the fix not stepping in', e.left() && e.leftovers() === '' && e.count() === 0, e.leftovers());
        e.w.close();
        const other = await episodeSetup(['episode-end']);
        other.end();
        other.leave(other.otherPage());
        await wait(10);
        check('episode-end: another page closing leaves the ended player alone', other.leftovers() === 'container,hide-scroll,current' && other.count() === 0);
        other.leave();
        await wait(10);
        check('episode-end: ...the video page closing then stops it', other.leftovers() === '' && other.count() === 1);
    });
    test('episode-end', async check => {
        const html = await episodeSetup('f=&c=episode-end', { html: true });
        html.end();
        await wait(10);
        check('episode-end: jellyfin-web\'s html player (mpv off in the app): its source survives the end', html.player.currentSrc() !== null && html.leftovers() === 'container,hide-scroll,current');
        html.leave();
        await wait(10);
        check('episode-end: ...Jellyfin stops it as the page closes, the fix not stepping in, and nothing reported', html.leftovers() === '' && html.count() === 0 && checks(html.posts).length === 0, checksOf(html));
        html.w.close();
        const browser = await episodeSetup(['episode-end'], { app: false });
        browser.end();
        browser.leave();
        await wait(10);
        check('episode-end: not the desktop app (no window.jmpInfo): nothing installed', browser.leftovers() === 'container,hide-scroll,current' && browser.count() === 0 && browser.pm.nextTrack === browser.original.nextTrack && browser.pm.previousTrack === browser.original.previousTrack);
    });
    test('episode-end', async check => {
        const e = await episodeSetup('f=&c=episode-end');
        e.end();
        e.leave();
        await wait(10);
        check('episode-end check: the ended player still current after the page closed is the bug, and it is stopped', checksOf(e) === 'episode-end:bug' && e.leftovers() === '' && e.count() === 1, checksOf(e));
        check('episode-end check: ...naming what was left', /stayed current after the video page closed \(its container, hide-scroll left\)$/.test((e.w.__webClientFixes.checks[0] || {}).detail), JSON.stringify(e.w.__webClientFixes.checks));
    });
    test('episode-end', async check => {
        const runs = await Promise.all([episodeSetup('f=&c=episode-end', { fixed: true }), episodeSetup('f=&c=episode-end', { fixedAtEnd: true })]);
        for (const e of runs) {
            e.end();
            await wait(0);
            e.leave();
        }
        await wait(10);
        check('episode-end check: a Jellyfin that stops the ended player as the page closes, or destroys it at the end: a clean pass, nothing done', runs.every(e => checksOf(e) === 'episode-end:clean' && e.leftovers() === '' && e.count() === 0), runs.map(e => checksOf(e) + '/' + e.leftovers()).join(' '));
    });
    test('episode-end', async check => {
        const e = await episodeSetup('f=&w=episode-end');
        e.end();
        e.leave();
        await wait(10);
        check('episode-end watch: the bug reported, the fix back on, and the player stopped', checksOf(e) === 'episode-end:bug' && modeOf(e.w, 'episode-end') === 'fix' && e.leftovers() === '' && e.count() === 1, checksOf(e));
        e.w.close();
        const fixed = await episodeSetup('f=&w=episode-end', { fixed: true });
        fixed.end();
        fixed.leave();
        await wait(10);
        check('episode-end watch: a Jellyfin that stops it itself: nothing reported or done, still watching', checks(fixed.posts).length === 0 && modeOf(fixed.w, 'episode-end') === 'watch' && fixed.leftovers() === '' && fixed.count() === 0);
    });
    test('episode-end', async check => {
        // A playbackManager without what the fix asks of it, and a stop that fails: the page carries on.
        const e = await episodeSetup(['episode-end']);
        e.end();
        delete e.pm.isPlayingVideo;
        e.leave();
        await wait(10);
        check('episode-end: no isPlayingVideo to ask: left as it is, quietly', e.count() === 0 && e.leftovers() === 'container,hide-scroll,current');
        e.w.close();
        const failing = await episodeSetup(['episode-end']);
        failing.end();
        failing.pm.stop = () => { throw new Error('stop failed'); };
        failing.leave();
        await wait(10);
        check('episode-end: a stop that throws: counted as tried, saying the player stayed', failing.count() === 1 && /\(it stayed current\)$/.test(logDetail(failing.w, 0)), JSON.stringify(failing.w.__webClientFixes.log));
    });
    test('episode-end', async check => {
        // A page in a layout of its own (the dashboard's, a plugin page): React takes the old layout's views, the video
        // page among them, out of the document before viewManager closes it, so the page's viewbeforehide never reaches
        // the document (app-fullscreen's review). The page was shown as viewManager shows it (viewbeforeshow).
        const runs = await Promise.all([episodeSetup(['episode-end']), episodeSetup('f=&c=episode-end'), episodeSetup(['episode-end'])]);
        const [e, checked, unshown] = runs;
        runs.forEach(s => {
            const page = s.doc.getElementById('videoOsdPage');
            if (s !== unshown) { viewEvent(page, 'viewbeforeshow'); }
            s.end();
        });
        await wait(10);
        runs.forEach(s => { s.doc.getElementById('videoOsdPage').remove(); s.leave(); });
        await wait(10);
        check('episode-end: the video page closing out of the document: the player stopped, counted', e.leftovers() === '' && e.count() === 1 && e.pm._currentPlayer === null, e.leftovers());
        check('episode-end check: ...told as the bug', checksOf(checked) === 'episode-end:bug', checksOf(checked));
        check('episode-end: ...heard on the page from when it is shown (one never shown, as the fake\'s others, isn\'t heard there)', unshown.count() === 0 && unshown.leftovers() === 'container,hide-scroll,current', unshown.leftovers());
    });

    // ================================================================ queue-space (not reported)
    // jellyfin-web's Now Playing (apps/legacy/controllers/playback/queue/index.js, the same in 12.z and master): from the
    // page's viewshow to its viewbeforehide, a keydown listener on the document takes every keyCode 32 whose target isn't
    // a BUTTON for playbackManager.playPause(currentPlayer), cancelled and stopped. playPause is a method of the
    // PlaybackManager class (on its prototype). The page (#nowPlayingPage) has its slider and buttons (Save:
    // .btnSavePlaylist); the playlist editor its Save opens (playlisteditor.ts, through dialogHelper) is a .dialogContainer
    // outside the page, its Name field #txtNewPlaylistName. Pages viewContainer keeps but doesn't show have `hide`.
    // .otherUi is another plugin's dialog. opts.fixed: a Jellyfin whose listener leaves fields alone; opts.direct: one that
    // plays or pauses some other way than playbackManager's playPause (the player's own); opts.none: no
    // listener on the document (one moved to the page, say); opts.pm false: playbackManager never found; opts.before: as
    // setup's, and opts.after (the fix adds its listener once the page has loaded, after both). reached: the keydowns
    // that got to the document's listeners (heard: the real ones; copies: a check's).
    const queueSetup = async (query, opts = {}) => {
        const s = await setup(query, { hash: '#/queue', events: jellyfinEvents(), before: opts.before, after: opts.after });
        const { w, doc } = s;
        if (doc.readyState === 'loading') { await new Promise(r => doc.addEventListener('DOMContentLoaded', r)); }
        s.toggles = 0;
        s.pm = Object.create(fakePm({ playPause() { s.toggles++; } })); // playPause on the prototype, as on PlaybackManager's
        if (opts.pm !== false) { w.Events.on(s.pm, 'playbackstart', () => {}); } // jellyfin-web subscribing to its events
        doc.body.innerHTML = '<div class="mainAnimatedPages skinBody">' +
            '<div id="indexPage" data-role="page" class="page homePage libraryPage hide"></div>' +
            '<div id="nowPlayingPage" data-role="page" class="page libraryPage nowPlayingPage noSecondaryNavPage selfBackdropPage">' +
            '<input type="range" is="emby-slider" class="nowPlayingPositionSlider"><button is="paper-icon-button-light" class="btnSavePlaylist">Save</button></div></div>' +
            '<div class="dialogContainer"><div class="focuscontainer dialog"><form>' +
            '<input is="emby-input" type="text" id="txtNewPlaylistName"><textarea id="txtOverview"></textarea><div id="editable" contenteditable="true"></div>' +
            '<input is="emby-checkbox" type="checkbox" id="chkPublic"><select id="selectPlaylist"><option>New playlist</option></select>' +
            '<input type="submit" id="inputSubmit" value="Save"><button is="emby-button" type="submit" class="btnSubmit">Save</button></form></div></div>' +
            '<div class="dialogContainer otherUi"><input type="text" id="otherField"></div>';
        Object.defineProperty(doc.getElementById('editable'), 'isContentEditable', { get: () => true }); // as a browser has it (jsdom hasn't)
        doc.addEventListener('keydown', e => {
            const field = (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && !/^(range|button|submit)$/.test(e.target.type)) || e.target.isContentEditable;
            if (!opts.none && e.keyCode === 32 && e.target.tagName !== 'BUTTON' && !(opts.fixed && field)) {
                if (opts.direct) { s.toggles++; } else { s.pm.playPause(null); } // opts.direct: the player's own playPause
                e.preventDefault();
                e.stopPropagation();
            }
        });
        s.reached = [];
        s.sent = [];
        doc.addEventListener('keydown', e => s.reached.push(e)); // after the page's: heard even once it stopped them
        s.heard = () => s.reached.filter(e => s.sent.includes(e)).length;
        s.copies = () => s.reached.filter(e => !s.sent.includes(e)).length;
        s.$ = sel => doc.querySelector(sel);
        // A key as the keyboard sends it, on the element sel: a space unless init says otherwise.
        s.key = (sel, init = {}) => {
            const e = new w.KeyboardEvent('keydown', Object.assign({ key: ' ', code: 'Space', keyCode: 32, bubbles: true, cancelable: true }, init));
            s.sent.push(e);
            s.$(sel).dispatchEvent(e);
            return e;
        };
        s.count = () => appliedCount(w, 'queue-space');
        return s;
    };
    test('queue-space', async check => {
        const s = await queueSetup(['queue-space']);
        const typed = s.key('#txtNewPlaylistName');
        check('queue-space: a space in the playlist editor\'s Name over Now Playing is typed: not taken for play/pause, not cancelled', s.toggles === 0 && !typed.defaultPrevented && s.heard() === 0,
            `${s.toggles} ${typed.defaultPrevented} ${s.heard()}`);
        check('queue-space: ...counted, naming the field', s.count() === 1 && logDetail(s.w, 0) === 'kept a space pressed in a text field (#txtNewPlaylistName) over Now Playing from play/pause', logDetail(s.w, 0));
        s.key('#txtNewPlaylistName');
        const held = s.key('#txtNewPlaylistName', { repeat: true });
        check('queue-space: every press counted once (a held key\'s repeats typed too, not counted again)', s.toggles === 0 && !held.defaultPrevented && s.count() === 2, `${s.toggles} ${s.count()}`);
        await wait(30);
        check('queue-space: reported to the server', s.posts.length === 1 && reported(s.posts)[0].Fix === 'queue-space' && reported(s.posts)[0].Count === 1, JSON.stringify(s.posts));
        check('queue-space: switched on, no copy sent and playbackManager not looked for', s.copies() === 0 && !s.w.__webClientFixes.found.playbackManager);
    });
    test('queue-space', async check => {
        const s = await queueSetup(['queue-space']);
        const taken = ['.nowPlayingPositionSlider', '#nowPlayingPage', '#inputSubmit'].map(sel => s.key(sel).defaultPrevented);
        check('queue-space: on the page\'s slider, the page itself and an input button, the space bar is still play/pause', s.toggles === 3 && taken.every(Boolean) && s.count() === 0, `${s.toggles} ${taken}`);
        s.key('.btnSavePlaylist');
        s.key('.btnSubmit');
        check('queue-space: ...and a button\'s space goes on to the document as it is (Jellyfin leaves it to the button)', s.toggles === 3 && s.heard() === 5 && s.count() === 0, `${s.toggles} ${s.heard()}`);
    });
    test('queue-space', async check => {
        const s = await queueSetup(['queue-space']);
        s.$('#nowPlayingPage').classList.add('hide');
        s.$('#indexPage').classList.remove('hide');
        const hidden = s.key('#txtNewPlaylistName');
        s.$('#nowPlayingPage').remove();
        const gone = s.key('#txtNewPlaylistName');
        check('queue-space: Now Playing hidden (another page shown), or gone: nothing done (the document\'s listeners have the space)', s.count() === 0 && s.heard() === 2 && hidden.defaultPrevented && gone.defaultPrevented,
            `${s.count()} ${s.heard()}`);
    });
    test('queue-space', async check => {
        const s = await queueSetup(['queue-space']);
        s.key('#txtNewPlaylistName', { key: 'a', code: 'KeyA', keyCode: 65 });
        s.key('#txtNewPlaylistName', { keyCode: 229 }); // a phone's on-screen keyboard
        ['ctrlKey', 'altKey', 'metaKey'].forEach(m => s.key('#txtNewPlaylistName', { [m]: true }));
        check('queue-space: another key, a space as on-screen keyboards send it (229), and a space with Ctrl, Alt or Meta are left alone', s.count() === 0 && s.heard() === 5 && s.toggles === 3, `${s.count()} ${s.heard()} ${s.toggles}`);
        const shifted = s.key('#txtNewPlaylistName', { shiftKey: true });
        check('queue-space: ...a space with Shift (it types a space too) is typed', s.count() === 1 && !shifted.defaultPrevented && s.toggles === 3);
    });
    test('queue-space', async check => {
        const s = await queueSetup(['queue-space']);
        const prevented = ['#txtOverview', '#editable', '#chkPublic', '#selectPlaylist'].map(sel => s.key(sel).defaultPrevented);
        check('queue-space: a textarea, editable text, a checkbox and a list are covered too', s.toggles === 0 && !prevented.some(Boolean) && s.count() === 4 && s.heard() === 0, `${s.toggles} ${prevented} ${s.count()}`);
        check('queue-space: ...each named', appliedDetails(s.w, 'queue-space').join('|') === ['a text box (#txtOverview)', 'editable text (#editable)', 'a checkbox (#chkPublic)', 'a list (#selectPlaylist)']
            .map(f => 'kept a space pressed in ' + f + ' over Now Playing from play/pause').join('|'), appliedDetails(s.w, 'queue-space').join('|'));
    });
    test('queue-space', async check => {
        // Another plugin's listener on the root element stopping a space in its own fields, added before this script runs
        // or after it but before the page has loaded (a script later in the page): it runs first, and its space is left
        // alone, nothing counted.
        const theirs = [0, 0];
        const stopOwn = i => win => win.document.documentElement.addEventListener('keydown', e => {
            if (e.keyCode === 32 && e.target.closest('.otherUi')) { theirs[i]++; e.stopPropagation(); }
        });
        const runs = [await queueSetup(['queue-space'], { before: stopOwn(0) }), await queueSetup(['queue-space'], { after: stopOwn(1) })];
        runs.forEach((s, i) => {
            const e = s.key('#otherField');
            const which = i ? 'added later in the page' : 'added before this script';
            check('queue-space: a space another listener on the root element (' + which + ') stopped first is left alone: nothing counted',
                theirs[i] === 1 && s.toggles === 0 && !e.defaultPrevented && s.count() === 0, `${theirs[i]} ${s.toggles} ${s.count()}`);
            s.key('#txtNewPlaylistName');
            check('queue-space: ...Jellyfin\'s own field still typed, and counted (' + which + ')', theirs[i] === 1 && s.toggles === 0 && s.count() === 1);
        });
    });
    test('queue-space', async check => {
        const s = await queueSetup([]);
        const e = s.key('#txtNewPlaylistName');
        check('queue-space: switched off: the space taken for play/pause and cancelled, as 12.4 does', s.toggles === 1 && e.defaultPrevented && s.count() === 0 && s.posts.length === 0);
    });
    test('queue-space', async check => {
        const s = await queueSetup('f=&c=queue-space');
        const e = s.key('#txtNewPlaylistName');
        await wait(30);
        check('queue-space check: Jellyfin taking the copy: "bug" told, the real space typed (nothing played or paused, not cancelled)', checksOf(s) === 'queue-space:bug' && s.toggles === 0 && !e.defaultPrevented && s.heard() === 0,
            `${checksOf(s)} ${s.toggles} ${e.defaultPrevented}`);
        check('queue-space check: ...saying what Jellyfin did, counted (the fix mattered), one copy sent, and playbackManager as it was (playPause its class\'s again)',
            /^Jellyfin took a space pressed in a text field \(#txtNewPlaylistName\) over Now Playing for play\/pause$/.test((s.w.__webClientFixes.checks[0] || {}).detail) && s.count() === 1 && s.copies() === 1 &&
            !Object.prototype.hasOwnProperty.call(s.pm, 'playPause'), JSON.stringify(s.w.__webClientFixes.checks));
        s.key('#txtNewPlaylistName');
        s.key('#selectPlaylist');
        await wait(30);
        check('queue-space check: a kind of field found taken isn\'t tried again on the page, another is; the bug told once a page, every space typed', checksOf(s) === 'queue-space:bug' && s.copies() === 2 && s.toggles === 0 && s.count() === 3,
            `${checksOf(s)} ${s.copies()} ${s.toggles} ${s.count()}`);
    });
    test('queue-space', async check => {
        // jellyfin-web's emby-checkbox and emby-radio on Tizen tick themselves on a space (keydown, cancelled): a copy
        // would tick one and the real space untick it. A checkbox or a radio button gets no copy, checking or watching.
        const runs = await Promise.all(['f=&c=queue-space', 'f=&w=queue-space'].map(q => queueSetup(q)));
        runs.forEach(s => {
            s.ticks = 0;
            s.$('#chkPublic').addEventListener('keydown', e => { if (e.keyCode === 32) { s.ticks++; e.preventDefault(); } });
            s.key('#chkPublic');
        });
        await wait(30);
        const [checked, watched] = runs;
        check('queue-space check: a space in a checkbox: no copy sent (the box ticked once), nothing told, the space kept from play/pause and counted',
            checked.copies() === 0 && checked.ticks === 1 && checksOf(checked) === '' && checked.toggles === 0 && checked.count() === 1, `${checked.copies()} ${checked.ticks} ${checksOf(checked)} ${checked.toggles}`);
        check('queue-space watch: ...no copy either: the space goes on to Jellyfin as it is', watched.copies() === 0 && watched.ticks === 1 && watched.posts.length === 0 && watched.toggles === 1 && modeOf(watched.w, 'queue-space') === 'watch',
            `${watched.copies()} ${watched.ticks} ${watched.posts.length} ${watched.toggles}`);
    });
    test('queue-space', async check => {
        // A Jellyfin that plays or pauses some other way than playbackManager's playPause: the copy cancelled is the bug
        // all the same, and the copy acts on it once at most for a kind of field on a page.
        const s = await queueSetup('f=&c=queue-space', { direct: true });
        const e = s.key('#txtNewPlaylistName');
        s.key('#txtNewPlaylistName');
        await wait(30);
        check('queue-space check: Jellyfin cancelling the copy without playbackManager\'s playPause: "bug" told, saying it was cancelled', checksOf(s) === 'queue-space:bug' &&
            /^a space pressed in a text field \(#txtNewPlaylistName\) over Now Playing was cancelled$/.test((s.w.__webClientFixes.checks[0] || {}).detail), JSON.stringify(s.w.__webClientFixes.checks));
        check('queue-space check: ...the real spaces typed, the copy acting once at most (not tried again for that kind of field)', !e.defaultPrevented && s.toggles === 1 && s.copies() === 1 && s.count() === 2,
            `${e.defaultPrevented} ${s.toggles} ${s.copies()} ${s.count()}`);
    });
    test('queue-space', async check => {
        // Jellyfin leaving fields alone, or with no listener on the document: clean, and the real space typed all the same.
        const runs = await Promise.all([queueSetup('f=&c=queue-space', { fixed: true }), queueSetup('f=&c=queue-space', { none: true })]);
        runs.forEach(s => { s.typed = s.key('#txtNewPlaylistName'); s.key('#txtNewPlaylistName'); });
        await wait(30);
        runs.forEach((s, i) => {
            const which = i ? 'no listener on the document' : 'a listener that leaves fields alone';
            check('queue-space check: ' + which + ': one clean pass (the same kind of field not tried again within the hour), the space typed, not counted',
                checksOf(s) === 'queue-space:clean' && s.copies() === 1 && s.toggles === 0 && !s.typed.defaultPrevented && s.count() === 0, `${checksOf(s)} ${s.copies()} ${s.toggles} ${s.count()}`);
        });
        const fixed = runs[0];
        fixed.key('#nowPlayingPage');
        check('queue-space check: ...a space on the page itself still Jellyfin\'s play/pause, no copy sent', fixed.toggles === 1 && fixed.copies() === 1);
    });
    test('queue-space', async check => {
        // A clean pass is sent at most once an hour (CleanSpacing): the same kind of field is tried again an hour later.
        const s = await queueSetup('f=&c=queue-space', { fixed: true });
        s.key('#txtNewPlaylistName');
        await wait(30 * 60000);
        s.key('#txtNewPlaylistName');
        await wait(30);
        // A passing check is also the clock's progress: without one here, the 61 minutes would pass its 60-minute cap.
        check('queue-space check: not tried again half an hour after the last', checksOf(s) === 'queue-space:clean' && s.copies() === 1, `${checksOf(s)} ${s.copies()}`);
        await wait(31 * 60000);
        s.key('#txtNewPlaylistName');
        await wait(30);
        check('queue-space check: tried again, and a clean pass sent again, an hour after the last', checksOf(s) === 'queue-space:clean,queue-space:clean' && s.copies() === 2, `${checksOf(s)} ${s.copies()}`);
    });
    test('queue-space', async check => {
        // The copy stopped and cancelled short of the document by the field's own listener (another plugin's, say), in a
        // check or a watch: someone else's, it tells nothing; the real space typed, and in a watch left to Jellyfin.
        const runs = await Promise.all(['f=&c=queue-space', 'f=&w=queue-space'].map(q => queueSetup(q)));
        runs.forEach(s => {
            s.$('#txtNewPlaylistName').addEventListener('keydown', e => { if (e.keyCode === 32 && !s.sent.includes(e)) { e.preventDefault(); e.stopPropagation(); } }); // the copy only
            s.typed = s.key('#txtNewPlaylistName');
        });
        await wait(30);
        const [checked, watched] = runs;
        check('queue-space check: the copy cancelled by the field\'s own listener: nothing told, the space typed and counted',
            checksOf(checked) === '' && checked.toggles === 0 && !checked.typed.defaultPrevented && checked.count() === 1, `${checksOf(checked)} ${checked.toggles} ${checked.count()}`);
        check('queue-space watch: ...nothing told, the fix not turned on, the space left to Jellyfin', watched.posts.length === 0 && modeOf(watched.w, 'queue-space') === 'watch' && watched.toggles === 1,
            `${watched.posts.length} ${modeOf(watched.w, 'queue-space')} ${watched.toggles}`);
    });
    test('queue-space', async check => {
        // The copy stopped short of the document by a listener on the root element added after the page loaded (another
        // plugin loading later), or no playbackManager to stand in for: nothing told, the space typed and counted.
        const later = await queueSetup('f=&c=queue-space');
        later.doc.documentElement.addEventListener('keydown', e => { if (e.keyCode === 32) { e.stopPropagation(); } });
        const noPm = await queueSetup('f=&c=queue-space', { pm: false });
        const typed = [later, noPm].map(s => s.key('#txtNewPlaylistName'));
        later.key('#txtNewPlaylistName');
        await wait(30);
        check('queue-space check: the copy stopped short of the document, or no playbackManager: nothing told, the space typed and counted',
            checksOf(later) === '' && checksOf(noPm) === '' && [later, noPm].every((s, i) => s.toggles === 0 && !typed[i].defaultPrevented && s.reached.length === 0) && later.count() === 2 && noPm.count() === 1,
            `${checksOf(later)} ${checksOf(noPm)} ${later.count()} ${noPm.count()}`);
    });
    test('queue-space', async check => {
        const s = await queueSetup('f=&w=queue-space');
        const e = s.key('#txtNewPlaylistName');
        await wait(30);
        check('queue-space watch: the bug is back: told, the fix on again here, and that space typed', checksOf(s) === 'queue-space:bug' && modeOf(s.w, 'queue-space') === 'fix' && s.toggles === 0 && !e.defaultPrevented && s.count() === 1,
            `${checksOf(s)} ${modeOf(s.w, 'queue-space')} ${s.toggles}`);
        s.key('#chkPublic');
        check('queue-space watch: ...from then on repaired, without a copy', s.toggles === 0 && s.count() === 2 && s.copies() === 1);
    });
    test('queue-space', async check => {
        const s = await queueSetup('f=&w=queue-space', { fixed: true });
        const e = s.key('#txtNewPlaylistName');
        s.key('#txtNewPlaylistName');
        await wait(30);
        check('queue-space watch: Jellyfin leaving fields alone: nothing told or done, the space goes on to the document as it is', s.posts.length === 0 && modeOf(s.w, 'queue-space') === 'watch' &&
            s.heard() === 2 && s.copies() === 1 && s.toggles === 0 && !e.defaultPrevented && s.count() === 0, `${s.posts.length} ${s.heard()} ${s.copies()} ${s.count()}`);
    });

    // ================================================================ subtitle-offset (#3783)
    // jellyfin-web's subtitle offset (subtitlesync.js + template, the same in 12.z and master): init() builds a box and a
    // range slider of -30..+30 s, then gives the slider its own updateOffset, which sets the slider's value (the browser
    // clamps it) and hands that value to the player (setSubtitleOffset: s.offsets) and the box. Enter in the box hands
    // the typed number to updateOffset; the video page's G and H (video/index.js onKeyDown: decrementOffset,
    // incrementOffset, then update()) hand it the slider's value one step down or up. range: the slider's, for a
    // Jellyfin that widened it (fixed).
    const offsetUi = (s, range = [-30, 30]) => {
        const parent = s.doc.createElement('div');
        s.doc.body.appendChild(parent);
        parent.innerHTML = '<div class="subtitleSync"><div class="subtitleSyncContainer">'
            + '<div class="subtitleSyncTextField" contenteditable="true">0s</div>'
            + `<div class="sliderContainer"><input type="range" step="0.1" min="${range[0]}" max="${range[1]}" value="0" class="subtitleSyncSlider"></div>`
            + '</div></div>';
        const box = parent.querySelector('.subtitleSyncTextField'), slider = parent.querySelector('.subtitleSyncSlider');
        box.updateOffset = function (offset) { this.textContent = offset + 's'; };
        box.addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                const m = /[-+]?\d+\.?\d*/g.exec(box.textContent);
                if (m) { slider.updateOffset(parseFloat(m[0])); }
                e.preventDefault();
            }
            e.stopPropagation();
        });
        const updateSubtitleOffset = () => {
            const value = parseFloat(slider.value);
            s.offsets.push(value);
            box.updateOffset(value);
        };
        slider.updateOffset = function (sliderValue) {
            this.value = sliderValue === undefined ? 0 : sliderValue;
            updateSubtitleOffset();
        };
        return { box, slider, update: offset => slider.updateOffset(parseFloat(slider.value) + offset) };
    };
    const offsetSetup = async (query, opts = {}) => {
        const s = await setup(query);
        s.offsets = [];
        s.ui = offsetUi(s, opts.range);
        s.doc.addEventListener('keydown', e => {
            if (e.code === 'KeyG') { s.ui.update(-s.ui.slider.step); }
            if (e.code === 'KeyH') { s.ui.update(+s.ui.slider.step); }
        });
        // The fix acts within Jellyfin's own call: nothing to wait for.
        s.type = text => {
            s.ui.box.textContent = text;
            s.ui.box.dispatchEvent(new s.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        };
        // G or H on the page (code 'KeyG', 'KeyH'), times times.
        s.key = (code, times = 1) => {
            for (let i = 0; i < times; i++) {
                s.doc.body.dispatchEvent(new s.w.KeyboardEvent('keydown', { code, key: code.slice(3).toLowerCase(), bubbles: true, cancelable: true }));
            }
        };
        s.last = () => s.offsets[s.offsets.length - 1];
        return s;
    };
    const near = (a, b) => Math.abs(a - b) < 1e-6;
    test('subtitle-offset', async check => {
        const s = await offsetSetup(['subtitle-offset']);
        check('offset: Jellyfin\'s updateOffset is wrapped as the slider gets it', s.ui.slider.updateOffset.__wcfOffset === true && Object.prototype.hasOwnProperty.call(s.ui.slider, 'updateOffset'));
        s.type('45');
        check('offset: 45 s typed: the player gets 45, once, not 30', s.offsets.join() === '45' && s.ui.box.textContent === '45s' && s.ui.slider.value === '45', JSON.stringify(s.offsets) + ' ' + s.ui.box.textContent);
        check('offset: ...the slider stretched to hold it, and counted', s.ui.slider.max === '45' && s.ui.slider.min === '-30' && appliedCount(s.w, 'subtitle-offset') === 1 && /^subtitle offset 45 s kept \(the slider stops at -30\.\.30 s\)$/.test(appliedDetails(s.w, 'subtitle-offset')[0]), appliedDetails(s.w, 'subtitle-offset').join(' | '));
        s.type('-90.5');
        check('offset: -90.5 s typed: kept, slider stretched the other way', s.offsets.join() === '45,-90.5' && s.ui.slider.min === '-91' && appliedCount(s.w, 'subtitle-offset') === 2, JSON.stringify(s.offsets));
        s.type('12.3');
        s.type('40');
        check('offset: within the slider (stretched or not): left to Jellyfin alone', s.offsets.join() === '45,-90.5,12.3,40' && appliedCount(s.w, 'subtitle-offset') === 2, JSON.stringify(s.offsets));
        check('offset: fixing reports nothing', checks(s.posts).length === 0);
    });
    test('subtitle-offset', async check => {
        // G and H: the video page's shortcuts reach the slider through the same updateOffset, never through the box.
        const s = await offsetSetup(['subtitle-offset']);
        s.type('29.9');
        s.key('KeyH');
        check('offset keys: H from 29.9: 30, as Jellyfin has it (rounding, not beyond)', near(s.last(), 30) && s.ui.slider.max === '30' && !appliedCount(s.w, 'subtitle-offset'), JSON.stringify(s.offsets));
        s.key('KeyH');
        check('offset keys: H at 30: 30.1, the slider stretched, counted', near(s.last(), 30.1) && s.ui.slider.max === '31' && appliedCount(s.w, 'subtitle-offset') === 1, JSON.stringify(s.offsets) + ' ' + s.ui.slider.max);
        const before = s.offsets.length;
        s.key('KeyH', 10);
        check('offset keys: ten more: 31.1, one value each to the player, stretched once more at 31', s.offsets.length === before + 10 && near(s.last(), 31.1) && s.ui.slider.max === '32' && appliedCount(s.w, 'subtitle-offset') === 2, JSON.stringify(s.offsets.slice(before)) + ' ' + s.ui.slider.max);
        s.type('-30');
        s.key('KeyG');
        check('offset keys: G at -30: -30.1, stretched the other way', near(s.last(), -30.1) && s.ui.slider.min === '-31' && appliedCount(s.w, 'subtitle-offset') === 3, JSON.stringify(s.offsets.slice(-3)));
        check('offset keys: each time, Jellyfin\'s range named, not the one the fix stretched it to', appliedDetails(s.w, 'subtitle-offset').every(d => / \(the slider stops at -30\.\.30 s\)$/.test(d)), appliedDetails(s.w, 'subtitle-offset').join(' | '));
    });
    test('subtitle-offset', async check => {
        // A Jellyfin without the bug: its slider reaches further, and the fix leaves it as it is.
        const s = await offsetSetup(['subtitle-offset'], { range: [-600, 600] });
        s.type('45');
        s.key('KeyH');
        check('offset: Jellyfin\'s slider holding 45, then 45.1: left as it is, nothing counted', s.offsets[0] === 45 && near(s.last(), 45.1) && s.offsets.length === 2 && s.ui.slider.min === '-600' && s.ui.slider.max === '600' && !appliedCount(s.w, 'subtitle-offset'), JSON.stringify(s.offsets) + ' ' + s.ui.slider.min + '..' + s.ui.slider.max);
    });
    test('subtitle-offset', async check => {
        // Some 300 digits typed read as Infinity, which no slider holds: Jellyfin's own answer (the slider's default) stands.
        const digits = '9'.repeat(400);
        const fix = await offsetSetup(['subtitle-offset']);
        fix.type(digits);
        check('offset: a number too large to hold: Jellyfin\'s own answer, the slider left as it is', fix.offsets.join() === '0' && fix.ui.slider.max === '30' && !appliedCount(fix.w, 'subtitle-offset'), JSON.stringify(fix.offsets) + ' ' + fix.ui.slider.max);
        fix.w.close();
        const watch = await offsetSetup('f=&w=subtitle-offset');
        watch.type(digits);
        check('offset watch: a number too large to hold: not taken for the bug', watch.posts.length === 0 && modeOf(watch.w, 'subtitle-offset') === 'watch' && watch.offsets.join() === '0' && watch.ui.slider.max === '30', checksOf(watch) + ' ' + JSON.stringify(watch.offsets));
    });
    test('subtitle-offset', async check => {
        const s = await offsetSetup([]);
        s.type('45');
        check('offset: switched off: Jellyfin\'s 30 s stays', s.ui.box.textContent === '30s' && s.offsets.join() === '30');
        s.key('KeyH');
        check('offset: switched off: H at 30 stays at 30', s.offsets.join() === '30,30');
        check('offset: switched off: nothing hooked, nothing counted or reported', !Object.getOwnPropertyDescriptor(s.w.HTMLInputElement.prototype, 'updateOffset') && !s.ui.slider.updateOffset.__wcfOffset && !appliedCount(s.w, 'subtitle-offset') && s.posts.length === 0);
    });
    test('subtitle-offset', async check => {
        // Jellyfin builds the subtitle sync UI again for the next video page; other inputs given an updateOffset keep theirs.
        const s = await offsetSetup(['subtitle-offset']);
        s.ui = offsetUi(s);
        s.type('45');
        check('offset: a slider built later: wrapped too, 45 kept', s.ui.slider.updateOffset.__wcfOffset === true && s.offsets.join() === '45' && s.ui.slider.max === '45');
        const other = s.doc.createElement('input'), own = function () { return 'own'; };
        other.updateOffset = own;
        check('offset: another input\'s updateOffset: its own, as given', other.updateOffset === own && Object.prototype.hasOwnProperty.call(other, 'updateOffset'));
        check('offset: an input without one still has none', s.doc.createElement('input').updateOffset === undefined);
        const made = Object.create(s.w.HTMLInputElement.prototype);
        let threw = null;
        try { made.updateOffset = own; } catch (e) { threw = e; }
        check('offset: an object made from the input prototype: given its updateOffset, as a plain assignment would', !threw && made.updateOffset === own && Object.prototype.hasOwnProperty.call(made, 'updateOffset'), String(threw));
    });
    test('subtitle-offset', async check => {
        const s = await offsetSetup('f=&c=subtitle-offset');
        s.type('45');
        check('offset check: cut to 30: "bug", and set again with the slider stretched', checksOf(s) === 'subtitle-offset:bug' && s.ui.box.textContent === '45s' && s.ui.slider.max === '45' && appliedCount(s.w, 'subtitle-offset') === 1, checksOf(s));
        check('offset check: ...Jellyfin\'s own ran first (30), then the repair (45)', s.offsets.join() === '30,45', JSON.stringify(s.offsets));
        s.type('50');
        check('offset check: that slider repaired from then on, without Jellyfin\'s 30 first', s.offsets.join() === '30,45,50' && s.ui.slider.max === '50' && checksOf(s) === 'subtitle-offset:bug', JSON.stringify(s.offsets));
    });
    test('subtitle-offset', async check => {
        const s = await offsetSetup('f=&c=subtitle-offset', { range: [-600, 600] });
        s.type('45');
        check('offset check: Jellyfin\'s slider keeping 45: clean, nothing done', checksOf(s) === 'subtitle-offset:clean' && !appliedCount(s.w, 'subtitle-offset') && s.offsets.join() === '45' && s.ui.slider.max === '600', checksOf(s));
    });
    test('subtitle-offset', async check => {
        const s = await offsetSetup('f=&c=subtitle-offset');
        s.type('12.3');
        s.type('-30');
        s.type('30.04');
        s.type('29.9');
        s.key('KeyH');
        check('offset check: within 30 s, or past it by less than the slider rounds: nothing reported, nothing done', s.posts.length === 0 && !appliedCount(s.w, 'subtitle-offset') && s.offsets.length === 5, JSON.stringify(s.offsets) + ' ' + checksOf(s));
    });
    test('subtitle-offset', async check => {
        const s = await offsetSetup('f=&c=subtitle-offset');
        s.type('30');
        s.key('KeyH');
        check('offset check: H at 30 cut back: "bug", and 30.1 kept', checksOf(s) === 'subtitle-offset:bug' && near(s.last(), 30.1) && s.ui.slider.max === '31' && appliedCount(s.w, 'subtitle-offset') === 1, JSON.stringify(s.offsets) + ' ' + checksOf(s));
    });
    test('subtitle-offset', async check => {
        const s = await offsetSetup('f=&w=subtitle-offset');
        check('offset watch: the slider\'s updateOffset is wrapped, Jellyfin\'s running as it is', s.ui.slider.updateOffset.__wcfOffset === true);
        s.type('12.3');
        check('offset watch: within 30 s: Jellyfin alone, nothing told', s.offsets.join() === '12.3' && s.posts.length === 0);
        s.type('45');
        check('offset watch: cut to 30: told, the fix is on again, and this value kept', checksOf(s) === 'subtitle-offset:bug' && modeOf(s.w, 'subtitle-offset') === 'fix' && s.ui.box.textContent === '45s' && s.offsets.join() === '12.3,30,45', checksOf(s) + ' ' + JSON.stringify(s.offsets));
        s.key('KeyH');
        check('offset watch: from then on repaired before Jellyfin\'s runs: H gives 45.1 alone', near(s.last(), 45.1) && s.offsets.length === 4 && s.ui.slider.max === '46', JSON.stringify(s.offsets));
    });
    test('subtitle-offset', async check => {
        const s = await offsetSetup('f=&w=subtitle-offset', { range: [-600, 600] });
        s.type('45');
        check('offset watch: Jellyfin\'s slider keeping 45: nothing told, still watching', s.posts.length === 0 && modeOf(s.w, 'subtitle-offset') === 'watch' && s.offsets.join() === '45' && !appliedCount(s.w, 'subtitle-offset'));
    });
    test('subtitle-offset', async check => {
        // The fix failing on the slider (here its min, or its step, unreadable once Jellyfin has given it its
        // updateOffset): before Jellyfin's updateOffset (fixing) or after it (checking), the offset as Jellyfin sets it
        // (30), nothing thrown, the failure listed.
        const [fix, look] = await Promise.all([offsetSetup(['subtitle-offset']), offsetSetup('f=&c=subtitle-offset')]);
        Object.defineProperty(fix.ui.slider, 'min', { get: () => { throw new Error('no min'); }, configurable: true });
        Object.defineProperty(look.ui.slider, 'step', { get: () => { throw new Error('no step'); }, configurable: true });
        const run = s => { try { s.ui.slider.updateOffset(45); return null; } catch (e) { return e; } };
        const threw = [run(fix), run(look)];
        const failedOf = s => s.w.__webClientFixes.failed;
        check('offset: the fix failing before Jellyfin\'s updateOffset: Jellyfin\'s 30, nothing thrown, the failure listed', !threw[0] && fix.offsets.join() === '30' && failedOf(fix).includes('could not hook the subtitle offset: no min'), threw[0] + ' ' + fix.offsets.join() + ' ' + failedOf(fix).join(' | '));
        check('offset check: the fix failing after Jellyfin\'s updateOffset: Jellyfin\'s 30, nothing thrown or reported, the failure listed', !threw[1] && look.offsets.join() === '30' && !checks(look.posts).length && failedOf(look).includes('could not hook the subtitle offset: no step'), threw[1] + ' ' + look.offsets.join() + ' ' + failedOf(look).join(' | '));
    });
    test('subtitle-offset', async check => {
        // Checking: Jellyfin's own updateOffset failing as the fix runs it again on the widened slider (here its text
        // box), a step the fix takes: nothing thrown into Jellyfin's caller, the first answer kept, the failure listed.
        const look = await offsetSetup('f=&c=subtitle-offset');
        let calls = 0;
        look.ui.box.updateOffset = function (offset) { if (++calls === 2) { throw new Error('no box'); } this.textContent = offset + 's'; };
        let threw = null;
        try { look.ui.slider.updateOffset(45); } catch (e) { threw = e; }
        const failed = look.w.__webClientFixes.failed;
        check('offset check: Jellyfin\'s updateOffset failing when the fix runs it again: nothing thrown, the failure listed', !threw && look.offsets.join() === '30,45' && failed.join() === 'could not hook the subtitle offset: no box', String(threw) + ' ' + look.offsets.join() + ' ' + failed.join(' | '));
    });

    // ================================================================ dashboard-pages (#8190)
    // A browser XMLHttpRequest (responseText a getter on the prototype), read the way axios reads it
    // (silentJSONParsing: text that isn't JSON comes back as text), and the dashboard menu's pagesInfo?.map(...).
    const fakeXhr = win => {
        class XMLHttpRequest {
            open(method, url) { this._method = method; this._url = url; this.readyState = 1; }
            send() { this.readyState = 4; }
            get responseText() { return this._text; }
        }
        win.XMLHttpRequest = XMLHttpRequest;
    };
    const request = (w, url, status, text) => {
        const xhr = new w.XMLHttpRequest();
        xhr.open('GET', url, true);
        xhr._text = text;
        xhr.status = status;
        xhr.send();
        let data = xhr.responseText;
        try { data = JSON.parse(data); } catch (e) { /* axios: silent, data stays text */ }
        return data;
    };
    const drawer = data => { try { return { pages: data?.map(p => '/' + p.Name) }; } catch (e) { return { error: e.message }; } };
    const PAGES = 'http://srv/jf/web/ConfigurationPages?enableInMainMenu=true';
    test('dashboard-pages', async check => {
        const s = await setup(['dashboard-pages'], { before: fakeXhr });
        check('dashboard: a proxy\'s web page for the plugin page list: an empty list, no crash', JSON.stringify(drawer(request(s.w, PAGES, 200, '<!DOCTYPE html><html>...</html>'))) === '{"pages":[]}');
        check('dashboard: ...counted, saying what came', appliedCount(s.w, 'dashboard-pages') === 1 && /a web page \(a reverse proxy/.test(logDetail(s.w, 0)), JSON.stringify(s.w.__webClientFixes.log));
        check('dashboard: an empty answer: an empty list too', JSON.stringify(drawer(request(s.w, PAGES, 200, ''))) === '{"pages":[]}' && /an empty answer/.test(logDetail(s.w, 1)));
        check('dashboard: a real list passes untouched', JSON.stringify(drawer(request(s.w, PAGES, 200, '[{"Name":"DogEar"}]'))) === '{"pages":["/DogEar"]}' && appliedCount(s.w, 'dashboard-pages') === 2);
        check('dashboard: other requests untouched', request(s.w, 'http://srv/jf/web/index.html', 200, '<html>') === '<html>');
        check('dashboard: errors untouched (Jellyfin shows its own error)', request(s.w, PAGES, 500, 'oops') === 'oops');
    });
    test('dashboard-pages', async check => {
        // The fix failing as jellyfin-web reads the answer (here its status can't be read): the text as it came, nothing
        // thrown into the SDK, the failure listed.
        const s = await setup(['dashboard-pages'], { before: fakeXhr });
        const xhr = new s.w.XMLHttpRequest();
        xhr.open('GET', PAGES, true);
        xhr._text = '<!DOCTYPE html>';
        Object.defineProperty(xhr, 'status', { get() { throw new Error('no status'); } });
        xhr.send();
        let text = null;
        const threw = throws(() => { text = xhr.responseText; });
        const failed = s.w.__webClientFixes.failed;
        check('dashboard: the fix failing as the answer is read: the text as it came, nothing thrown, the failure listed', !threw && text === '<!DOCTYPE html>' && failed.includes('could not hook responseText: no status'), threw + ' ' + text + ' ' + failed.join(' | '));
    });
    test('dashboard-pages', async check => {
        const s = await setup([], { before: fakeXhr });
        check('dashboard: switched off: the crash Jellyfin has', /map is not a function/.test(drawer(request(s.w, PAGES, 200, '<!DOCTYPE html>')).error || ''));
    });
    // A small IndexedDB (async, like the real one) holding idb-keyval's store, as jellyfin-web's query persister uses it.
    const fakeIdb = (saved) => {
        const dbs = {};
        if (saved !== undefined) { dbs['keyval-store'] = { keyval: new Map([['jellyfin-query-cache', saved]]) }; }
        // Its callbacks are tasks, as in a real IndexedDB. idle() gives the script 50 ms to start (or not start) reading
        // the store, then waits for every callback, however busy the other blocks keep the event loop.
        let pending = 0;
        const later = fn => { pending++; setTimeout(() => { pending--; fn(); }, 0); };
        const api = {
            dbs, opens: 0,
            async idle() { await wait(50); for (let i = 0; i < 300 && pending; i++) { await wait(10); } },
            open(name) {
                api.opens++;
                const req = {};
                later(() => {
                    const fresh = !dbs[name];
                    if (fresh) { dbs[name] = {}; }
                    const stores = dbs[name];
                    req.result = {
                        createObjectStore(n) { stores[n] = new Map(); },
                        close() { req.closed = true; },
                        transaction(n) {
                            if (!stores[n]) { throw new Error('NotFoundError'); }
                            const tx = { pending: 0 };
                            const done = () => later(() => { if (!tx.pending && tx.oncomplete) { tx.oncomplete(); } });
                            tx.objectStore = () => ({
                                get(key) { const r = {}; tx.pending++; later(() => { r.result = stores[n].get(key); tx.pending--; if (r.onsuccess) { r.onsuccess(); } done(); }); return r; },
                                put(value, key) { stores[n].set(key, JSON.parse(JSON.stringify(value))); }
                            });
                            done();
                            return tx;
                        }
                    };
                    if (fresh && req.onupgradeneeded) { req.onupgradeneeded(); }
                    if (req.onsuccess) { req.onsuccess(); }
                });
                return req;
            }
        };
        return api;
    };
    test('dashboard-pages', async check => {
        const saved = { timestamp: 1, buster: '12.4', clientState: { mutations: [], queries: [
            { queryKey: ['ConfigurationPages', true], state: { data: '' } },
            { queryKey: ['Plugins'], state: { data: [{ Name: 'DogEar' }] } },
            { queryKey: ['ConfigurationPages', null], state: { data: [{ Name: 'DogEar' }] } }
        ] } };
        const idb = fakeIdb(saved);
        const s = await setup(['dashboard-pages'], { before: win => { win.indexedDB = idb; } });
        await idb.idle();
        const kept = idb.dbs['keyval-store'].keyval.get('jellyfin-query-cache').clientState.queries;
        check('dashboard: a saved plugin page list that isn\'t a list is dropped before jellyfin-web restores it', kept.length === 2 && !kept.some(q => q.state.data === ''), JSON.stringify(kept));
        check('dashboard: ...the rest of the saved data kept, and counted', kept[0].queryKey[0] === 'Plugins' && Array.isArray(kept[1].state.data) && appliedCount(s.w, 'dashboard-pages') === 1);
    });
    test('dashboard-pages', async check => {
        const idb = fakeIdb(undefined);
        const s = await setup(['dashboard-pages'], { before: win => { win.indexedDB = idb; } });
        await idb.idle();
        check('dashboard: nothing saved yet: the store set up as idb-keyval would, nothing else', idb.dbs['keyval-store'] && idb.dbs['keyval-store'].keyval instanceof Map && idb.dbs['keyval-store'].keyval.size === 0 && !appliedCount(s.w, 'dashboard-pages'));
    });
    test('dashboard-pages', async check => {
        const saved = { clientState: { queries: [{ queryKey: ['ConfigurationPages', true], state: { data: '' } }] } };
        const idb = fakeIdb(saved);
        const s = await setup([], { before: win => { win.indexedDB = idb; } });
        await idb.idle();
        check('dashboard: switched off: the saved data left alone', idb.dbs['keyval-store'].keyval.get('jellyfin-query-cache').clientState.queries.length === 1);
    });
    // The saved cache is looked through once a week (localStorage wcf-pages-scan: when), and at the first page load
    // after one with the fix off: only an answer read while it was off can have gone into the cache unguarded.
    const DAY = 86400000, badSave = () => ({ clientState: { queries: [{ queryKey: ['ConfigurationPages', true], state: { data: '' } }] } });
    test('dashboard-pages', async check => {
        const idb = fakeIdb(badSave());
        const s = await setup(['dashboard-pages'], { before: win => { win.indexedDB = idb; win.localStorage.setItem('wcf-pages-scan', String(Date.now() - DAY)); } });
        await idb.idle();
        check('0.15 dashboard: looked through a day ago, the fix on since: the saved cache isn\'t opened at start-up', idb.opens === 0 && !appliedCount(s.w, 'dashboard-pages'));
    });
    test('dashboard-pages', async check => {
        const idb = fakeIdb({ clientState: { queries: [] } });
        const before = Date.now();
        const s = await setup(['dashboard-pages'], { before: win => { win.indexedDB = idb; } });
        await idb.idle();
        const at = Number(s.w.localStorage.getItem('wcf-pages-scan'));
        check('0.15 dashboard: never looked through on this device: looked through, and the time noted', idb.opens === 1 && at >= before && at <= Date.now(), String(at));
    });
    test('dashboard-pages', async check => {
        const idb = fakeIdb(badSave());
        const s = await setup(['dashboard-pages'], { before: win => { win.indexedDB = idb; win.localStorage.setItem('wcf-pages-scan', String(Date.now() - 8 * DAY)); } });
        await idb.idle();
        check('0.15 dashboard: looked through over a week ago: looked through again', idb.opens === 1 && idb.dbs['keyval-store'].keyval.get('jellyfin-query-cache').clientState.queries.length === 0 && Date.now() - Number(s.w.localStorage.getItem('wcf-pages-scan')) < 5000);
    });
    test('dashboard-pages', async check => {
        const s = await setup(['wake-audio'], { before: win => { win.localStorage.setItem('wcf-pages-scan', String(Date.now() - DAY)); } });
        check('0.15 dashboard: a page load with the fix off forgets the last look (the next one with it on looks again)', s.w.localStorage.getItem('wcf-pages-scan') === null);
    });
    test('dashboard-pages', async check => {
        const idb = fakeIdb(badSave());
        const s = await setup(['dashboard-pages'], { before: win => { win.indexedDB = idb; Object.defineProperty(win, 'localStorage', { get() { throw new Error('SecurityError'); }, configurable: true }); } });
        await idb.idle();
        check('0.15 dashboard: storage blocked: looked through at every page load, and the bad list dropped', idb.opens === 1 && appliedCount(s.w, 'dashboard-pages') === 1);
    });

    // ================================================================ sidebar-links
    // The dashboard's menu: PluginDrawerSection's list of plugin pages, read through useConfigurationPages (its query
    // answered by server.pages) and drawn as React draws keyed children (reconcileChildrenArray): in step while the keys
    // match, then by a map holding one child a key; a child the map lost stays in the page. opts.saved: the list
    // the persister restores; opts.late: the client found after the menu is up.
    const pluginPage = (plugin, name) => ({ Name: name, DisplayName: name, EnableInMainMenu: true, PluginId: plugin });
    const ONE = [pluginPage('p1', 'One')], FOUR = ['F1', 'F2', 'F3', 'F4'].map(n => pluginPage('p4', n)), LAST = [pluginPage('p9', 'Last')];
    const MENU_KEY = ['ConfigurationPages', true];
    async function sidebar(fixes, pages, opts = {}) {
        const s = await setup(fixes, { react: true }), d = s.w.document, client = jellyfinQueries(s.w), server = { pages };
        if (opts.break) { opts.break(client); }
        if (opts.saved) { restoreQueries(client, [{ queryKey: MENU_KEY, state: { data: opts.saved, dataUpdatedAt: Date.now() - 70000, status: 'success' } }]); }
        if (!opts.late) { renderReact(s.w, client); await wait(0); }
        let hook, list, drawn, shown;
        const draw = data => {
            const items = (Array.isArray(data) ? data : []).map(p => ({ key: p.PluginId, name: p.Name }));
            let i = 0;
            while (i < items.length && i < drawn.length && items[i].key === drawn[i].key) { drawn[i].el.textContent = items[i].name; items[i].el = drawn[i].el; i++; }
            const rest = drawn.slice(i);
            if (i === items.length) {
                rest.forEach(c => c.el.remove());
            } else {
                const map = new Map(rest.map(c => [c.key, c]));
                items.slice(i).forEach(item => {
                    const same = map.get(item.key);
                    map.delete(item.key);
                    item.el = same ? same.el : d.createElement('a');
                    item.el.textContent = item.name;
                    list.appendChild(item.el);
                });
                map.forEach(c => c.el.remove());
            }
            drawn = items;
        };
        const render = () => {
            const result = hook.render({ queryKey: MENU_KEY, queryFn: () => Promise.resolve(JSON.parse(JSON.stringify(server.pages))) });
            shown = result.data;
            draw(shown);
        };
        const open = async () => {
            hook = queryHook(client, () => render());
            list = d.createElement('ul');
            list.setAttribute('aria-labelledby', 'plugins-subheader');
            drawn = [];
            render();
            d.body.appendChild(list);
            await wait(20);
        };
        await open();
        if (opts.late) { renderReact(s.w, client); await wait(0); }
        return {
            s, client, open, close() { list.remove(); },
            data: () => shown, links: () => [...list.children].map(a => a.textContent).join(' '), count: () => appliedCount(s.w, 'sidebar-links'),
            async change(next) { server.pages = next; await client.invalidateQueries({ queryKey: ['ConfigurationPages'] }); await wait(20); }
        };
    }
    test('sidebar-links', async check => {
        const off = await sidebar([], [...ONE, ...FOUR, ...LAST]);
        await off.change([...FOUR, ...LAST]);
        check('sidebar-links: off: a plugin before a four-page one uninstalled: three of its links twice (as seen live)', off.links() === 'F1 F2 F3 F1 F2 F3 F4 Last', off.links());
        const on = await sidebar(['sidebar-links'], [...ONE, ...FOUR, ...LAST]);
        check('sidebar-links: the menu as the server lists it', on.links() === 'One F1 F2 F3 F4 Last' && !on.count(), on.links());
        await on.change([...FOUR, ...LAST]);
        check('sidebar-links: a plugin before a four-page one uninstalled: each link once, counted once', on.links() === 'F1 F2 F3 F4 Last' && on.count() === 1, on.links() + ' ' + on.count());
        await on.change([...ONE, ...FOUR, ...LAST]);
        check('sidebar-links: ...and installed again: each link once', on.links() === 'One F1 F2 F3 F4 Last' && on.count() === 2, on.links() + ' ' + on.count());
        await on.change([...ONE, ...LAST]);
        check('sidebar-links: the four-page plugin itself uninstalled: none of its links stay', on.links() === 'One Last' && on.count() === 3, on.links() + ' ' + on.count());
    });
    test('sidebar-links', async check => {
        const on = await sidebar(['sidebar-links'], [...ONE, ...FOUR, ...LAST]);
        check('sidebar-links: each page gets an id of its own, the rest of it kept', on.data().map(p => p.PluginId).join() === 'p1/One/1,p4/F1/1,p4/F2/1,p4/F3/1,p4/F4/1,p9/Last/1' && on.data()[1].DisplayName === 'F1' && on.data()[1].EnableInMainMenu === true, JSON.stringify(on.data()));
        check('sidebar-links: the cached answer stays as it came', on.client.getQueryData(MENU_KEY).map(p => p.PluginId).join() === 'p1,p4,p4,p4,p4,p9');
        const details = queryHook(on.client, () => {}), read = () => details.render({ queryKey: ['ConfigurationPages', undefined], queryFn: () => Promise.resolve(FOUR) }).data;
        read();
        await wait(20);
        check('sidebar-links: the plugin\'s own page (the whole list, matched by PluginId) reads it as it came', read().every(p => p.PluginId === 'p4'), JSON.stringify(read()));
        await on.change([...ONE, ...FOUR]);
        check('sidebar-links: a plugin after it uninstalled: right without the fix, so not counted', on.links() === 'One F1 F2 F3 F4' && !on.count(), on.links() + ' ' + on.count());
        await on.change([...ONE, ...FOUR]);
        check('sidebar-links: the same list again: not counted', on.links() === 'One F1 F2 F3 F4' && !on.count());
        on.close();
        await on.change([...FOUR]);
        await on.open();
        check('sidebar-links: a list that changed with the menu away: the menu right, not counted', on.links() === 'F1 F2 F3 F4' && !on.count(), on.links() + ' ' + on.count());
    });
    test('sidebar-links', async check => {
        const on = await sidebar(['sidebar-links'], [...FOUR, ...LAST], { saved: [...ONE, ...FOUR, ...LAST] });
        check('sidebar-links: a list saved before the fix, then the server\'s: each link once', on.links() === 'F1 F2 F3 F4 Last', on.links());
        const single = await sidebar(['sidebar-links'], [...ONE, pluginPage('p2', 'Two'), ...LAST]);
        await single.change([pluginPage('p2', 'Two'), ...LAST]);
        check('sidebar-links: plugins of one page each: right without the fix, so not counted', single.links() === 'Two Last' && !single.count(), single.links());
    });
    test('sidebar-links', async check => {
        // Jellyfin 12.4 loads both copies after an older version is installed over a newer one, and lists each page twice.
        const twice = await sidebar(['sidebar-links'], [...ONE, ...FOUR, ...FOUR, ...LAST]);
        check('sidebar-links: two copies of a plugin loaded: an id for each listing of a page', new Set(twice.data().map(p => p.PluginId)).size === 10, twice.data().map(p => p.PluginId).join());
        await twice.change([...FOUR, ...FOUR, ...LAST]);
        check('sidebar-links: ...a plugin before them uninstalled: the links as the server lists them', twice.links() === 'F1 F2 F3 F4 F1 F2 F3 F4 Last', twice.links());
    });
    test('sidebar-links', async check => {
        const late = await sidebar(['sidebar-links'], [...ONE, ...FOUR], { late: true });
        await late.change([...ONE, ...FOUR]);
        check('sidebar-links: the menu up before the cache is found: left as Jellyfin has it (new ids then would repeat its links)', late.links() === 'One F1 F2 F3 F4' && late.data()[1].PluginId === 'p4', late.links());
        const odd = await sidebar(['sidebar-links'], '<!DOCTYPE html>');
        check('sidebar-links: an answer that isn\'t a list: as it came', odd.data() === '<!DOCTYPE html>' && !odd.s.w.__webClientFixes.failed.length);
        const bad = await sidebar(['sidebar-links'], [...ONE, ...FOUR]), look = bad.s.w.document.querySelector;
        bad.s.w.document.querySelector = () => { throw new Error('no look'); };
        await bad.change([...FOUR]);
        bad.s.w.document.querySelector = look;
        check('sidebar-links: the fix failing as the menu reads the list: the list as it came, no error for the menu, the failure listed', bad.data().length === 4 && bad.data()[0].PluginId === 'p4' && bad.s.w.__webClientFixes.failed.join() === 'could not hook the dashboard\'s menu: no look', bad.s.w.__webClientFixes.failed.join());
        const none = await sidebar(['sidebar-links'], [...ONE, ...FOUR], { break: client => { client.setQueryDefaults = undefined; } });
        check('sidebar-links: a query client without setQueryDefaults: as Jellyfin has it, nothing failed', none.data()[1].PluginId === 'p4' && !none.s.w.__webClientFixes.failed.length);
    });

    // ================================================================ user-policy
    // Dashboard › Users › a user, as jellyfin-web 12.4 has it: the page holds the user in the query cache
    // (['User', id]). Access and Parental Control read the user afresh and save its policy, through the API client
    // (fetch, 12.4) or the SDK (XMLHttpRequest, master), and don't mark the cached user stale. Profile saves the cached
    // user's policy through the SDK, Jellyfin's own mutations marking the user stale after each request (useUpdateUser,
    // useUpdateUserPolicy). The page holds the user through one observer for as long as it is open, whatever the tab
    // (users/edit.tsx's useUser), so a user marked stale is fetched again at once, and Profile shows what it has.
    // opts.fixed: a Jellyfin whose Access and Parental Control tabs mark the user stale themselves, that many ms after
    // the server's answer.
    async function userPage(fixes, opts = {}) {
        const server = { policy: { EnableAllDevices: true, MaxParentalRating: null, IsAdministrator: false }, saves: 0, refuse: false };
        const getUser = () => Promise.resolve({ Id: 'u1', Name: 'bob', Policy: JSON.parse(JSON.stringify(server.policy)) });
        const answer = (method, url, body) => {
            if (method === 'POST' && /\/Users\/[^/]+\/Policy$/.test(url)) {
                if (server.refuse) { return { ok: false, status: 500 }; }
                server.saves++;
                if (/\/Users\/u1\//.test(url)) { server.policy = JSON.parse(body); }
            }
            return { ok: true, status: 204 };
        };
        let fetchStub = null, openStub = null;
        const s = await setup(fixes, {
            hash: '#/dashboard/users/u1/profile',
            react: true,
            before: win => {
                ({ fetchStub, openStub } = fakeRequests(win, answer));
                if (opts.polyfill) { delete win.fetch; }
            }
        });
        if (opts.polyfill) { s.w.fetch = xhrFetch(s.w); } // no fetch when the script started; jellyfin-web's polyfill after it
        const client = jellyfinQueries(s.w);
        const jellyfins = [client.fetchQuery, client.invalidateQueries, client.getQueryCache];
        mountQuery(client, { queryKey: ['User', 'u1'], queryFn: getUser }); // the page opens: its useUser, which holds the user until it closes
        renderReact(s.w, client);
        await wait(20);
        const tab = name => { s.w.location.hash = '#/dashboard/users/u1/' + name; };
        const refreshed = () => { if (opts.fixed !== undefined) { setTimeout(() => client.invalidateQueries({ queryKey: ['User', 'u1'] }), opts.fixed); } };
        // The SDK's request (axios): its own handler (on loadend) comes after the load listeners added as it opened.
        const sdkPost = (url, body) => xhrFetch(s.w)(url, { method: 'POST', body }).then(r => r.status);
        // 12.4's Access tab: ApiClient.getUser, then ApiClient.updateUserPolicy (ajax, through fetch).
        // Each save makes the same change: the user kept to chosen devices (Access), a maximum rating (Parental Control).
        const accessSave = async (user = 'u1') => {
            tab('access');
            const u = await getUser();
            u.Policy.EnableAllDevices = false;
            const r = await s.w.fetch('http://srv/Users/' + user + '/Policy', { method: 'POST', body: JSON.stringify(u.Policy), headers: { 'Content-Type': 'application/json' } });
            if (r.ok) { refreshed(); }
        };
        // master's Parental Control tab: the SDK's getUserById, then its updateUserPolicy.
        const parentalSave = async () => {
            tab('parentalcontrol');
            const u = await getUser();
            u.Policy.MaxParentalRating = 7;
            if (await sdkPost('http://srv/Users/u1/Policy', JSON.stringify(u.Policy)) === 204) { refreshed(); }
        };
        const userQuery = () => client.getQueryCache().find({ queryKey: ['User', 'u1'] });
        // Profile: the user the page holds, saved back with the changes made there (none here).
        const profileSave = async () => {
            tab('profile');
            await wait(10);
            const u = userQuery().state.data;
            await sdkPost('http://srv/Users/u1', JSON.stringify(u));
            client.invalidateQueries({ queryKey: ['User', 'u1'] }); // useUpdateUser
            await sdkPost('http://srv/Users/u1/Policy', JSON.stringify(u.Policy));
            client.invalidateQueries({ queryKey: ['User', 'u1'] }); // useUpdateUserPolicy
        };
        // The fix's own marks: that query only (exact).
        const marked = () => client.invalidations.filter(f => f.exact && JSON.stringify(f.queryKey) === '["User","u1"]').length;
        const untouched = () => [client.fetchQuery, client.invalidateQueries, client.getQueryCache].every((f, i) => f === jellyfins[i]);
        return Object.assign(s, { server, client, fetchStub, openStub, tab, accessSave, parentalSave, profileSave, userQuery, marked, untouched, pageFetches: () => client.fetched.filter(k => JSON.stringify(k) === '["User","u1"]').length, count: () => appliedCount(s.w, 'user-policy') });
    }
    const POLICY_JUDGED = 600; // judged half a second after the server's answer
    test('user-policy', async check => {
        const p = await userPage(['user-policy']);
        await p.accessSave();
        check('user-policy: 12.4\'s Access tab (the API client, fetch) saved to the server', p.server.policy.EnableAllDevices === false);
        await wait(POLICY_JUDGED);
        check('user-policy: ...and left the user cached as before: marked stale, that query only, and the page fetched it again at once', p.marked() === 1 && p.pageFetches() === 2 && p.userQuery().state.data.Policy.EnableAllDevices === false, JSON.stringify(p.client.invalidations) + ' ' + p.pageFetches());
        await p.profileSave();
        check('user-policy: ...so saving Profile afterwards keeps the Access change', p.server.policy.EnableAllDevices === false && p.server.saves === 2);
        check('user-policy: counted, naming the tab', p.count() === 1 && /^Access tab saved: /.test(logDetail(p.w, 0)), JSON.stringify(p.w.__webClientFixes.log));
    });
    test('user-policy', async check => {
        // The fix's own invalidate failing: the user cached as before, nothing counted, the failure listed.
        const p = await userPage(['user-policy']);
        refuseInvalidate(p.client);
        await p.accessSave();
        await wait(POLICY_JUDGED);
        const failed = p.w.__webClientFixes.failed;
        check('user-policy: the fix\'s invalidate failing: nothing counted, the failure listed', p.count() === 0 && failed.includes('could not hook the user\'s policy: no invalidate'), p.count() + ' ' + failed.join(' | '));
    });
    test('user-policy', async check => {
        const p = await userPage(['user-policy']);
        await p.parentalSave();
        await wait(POLICY_JUDGED);
        await p.profileSave();
        check('user-policy: master\'s Parental Control tab (the SDK, XMLHttpRequest): saving Profile afterwards keeps the maximum rating', p.server.policy.MaxParentalRating === 7 && p.marked() === 1 && p.count() === 1 && /^Parental Control tab saved/.test(logDetail(p.w, 0)), JSON.stringify(p.server.policy));
    });
    test('user-policy', async check => {
        // The fix's own mark goes through the client's own invalidateQueries, under the other fixes' hooks on it
        // (home-rows'), which hear Jellyfin's marks alone.
        const p = await userPage(['user-policy', 'home-rows']);
        const hooked = p.client.invalidateQueries, wrapped = !p.untouched(), heard = [];
        p.client.invalidateQueries = function (f) { heard.push(f); return hooked.apply(this, arguments); };
        await p.accessSave();
        await wait(POLICY_JUDGED);
        check('user-policy: its mark made under the other fixes\' invalidateQueries hooks, not through them', wrapped && p.marked() === 1 && !heard.length, JSON.stringify(heard));
    });
    test('user-policy', async check => {
        const p = await userPage([]);
        check('user-policy: off: fetch and XMLHttpRequest left alone', p.w.fetch === p.fetchStub && p.w.XMLHttpRequest.prototype.open === p.openStub);
        await p.accessSave();
        await p.parentalSave();
        await wait(POLICY_JUDGED);
        await p.profileSave();
        check('user-policy: off: saving Profile puts the old access and parental settings back (the bug the fix is for)', p.server.policy.EnableAllDevices === true && p.server.policy.MaxParentalRating === null && p.marked() === 0);
    });
    test('user-policy', async check => {
        // parental-refusal hears every answer through the same hook, and registers first (user-policy waits for the
        // query client): each save still reaches user-policy, through fetch and through XMLHttpRequest.
        const [viaFetch, viaXhr] = await Promise.all([userPage(['user-policy', 'parental-refusal']), userPage(['user-policy', 'parental-refusal'])]);
        await viaFetch.accessSave();
        await viaXhr.parentalSave();
        await wait(POLICY_JUDGED);
        await viaFetch.profileSave();
        await viaXhr.profileSave();
        check('user-policy: with parental-refusal on too: the Access save (fetch) is kept', viaFetch.server.policy.EnableAllDevices === false && viaFetch.marked() === 1 && viaFetch.count() === 1, JSON.stringify(viaFetch.server.policy));
        check('user-policy: ...and the Parental Control save (XMLHttpRequest)', viaXhr.server.policy.MaxParentalRating === 7 && viaXhr.marked() === 1 && viaXhr.count() === 1, JSON.stringify(viaXhr.server.policy));
    });
    test('user-policy', async check => {
        // A Jellyfin that marks the user stale itself after the save, a moment later (the fix waits for it).
        const runs = await Promise.all([userPage(['user-policy'], { fixed: 0 }), userPage(['user-policy'], { fixed: 100 })]);
        for (const p of runs) {
            await p.accessSave();
            await wait(POLICY_JUDGED);
            await p.profileSave();
        }
        check('user-policy: Jellyfin marking the user stale itself: nothing done', runs.every(p => p.marked() === 0 && p.count() === 0 && p.server.policy.EnableAllDevices === false), runs.map(p => p.marked() + '/' + p.count()).join(' '));
    });
    test('user-policy', async check => {
        const p = await userPage(['user-policy']);
        await p.accessSave('u2');
        await wait(POLICY_JUDGED);
        check('user-policy: another user\'s policy, not cached: nothing done', p.marked() === 0 && p.count() === 0 && p.server.saves === 1);
        p.server.refuse = true;
        await p.accessSave();
        await wait(POLICY_JUDGED);
        check('user-policy: a save the server refused: nothing done', p.marked() === 0 && p.count() === 0 && p.server.policy.EnableAllDevices === true);
        p.server.refuse = false;
        p.userQuery().state.fetchStatus = 'fetching'; // the page fetching the user anew as the answer comes
        await p.accessSave();
        await wait(POLICY_JUDGED);
        check('user-policy: Jellyfin fetching the user anew already: nothing done', p.marked() === 0 && p.count() === 0 && p.server.policy.EnableAllDevices === false);
        p.userQuery().state.fetchStatus = 'idle';
        await p.profileSave();
        await wait(POLICY_JUDGED);
        check('user-policy: Profile\'s own save (Jellyfin marks the user stale before and after it): nothing done', p.marked() === 0 && p.count() === 0 && p.server.saves === 3);
    });
    test('user-policy', async check => {
        const runs = await Promise.all([userPage('f=&c=user-policy'), userPage('f=&c=user-policy', { fixed: 0 })]);
        const [buggy, fixed] = runs;
        await buggy.accessSave();
        await fixed.parentalSave();
        await wait(POLICY_JUDGED);
        check('user-policy check: the user left cached after an Access save is the bug (and repaired)', checksOf(buggy) === 'user-policy:bug' && buggy.marked() === 1, checksOf(buggy));
        check('user-policy check: Jellyfin marking it stale after a Parental Control save is a clean pass, nothing done', checksOf(fixed) === 'user-policy:clean' && fixed.marked() === 0, checksOf(fixed));
        await buggy.profileSave();
        check('user-policy check: ...the repaired one keeps the Access change through a Profile save', buggy.server.policy.EnableAllDevices === false);
    });
    test('user-policy', async check => {
        // No fetch when the script starts (old TVs' Chrome): jellyfin-web's polyfill, set later, sends each save through
        // an XMLHttpRequest of its own, which isn't heard a second time.
        const runs = await Promise.all([userPage('f=&c=user-policy', { polyfill: true }), userPage('f=&c=user-policy', { polyfill: true, fixed: 0 })]);
        const [buggy, fixed] = runs;
        await buggy.accessSave();
        await fixed.accessSave();
        await wait(POLICY_JUDGED);
        check('user-policy check: through a fetch polyfill set after the script, each save heard once (the bug; a clean pass)', checksOf(buggy) === 'user-policy:bug' && checksOf(fixed) === 'user-policy:clean', `${checks(buggy.posts)} | ${checks(fixed.posts)}`);
    });
    test('user-policy', async check => {
        // No fetch when the script starts (old TVs' Chrome), ui-language on too: jellyfin-web's polyfill, set later, is
        // wrapped once for both, and its own XMLHttpRequest isn't heard a second time.
        const p = await userPage(['user-policy', 'ui-language'], { polyfill: true });
        await p.accessSave();
        await wait(POLICY_JUDGED);
        await p.profileSave();
        check('user-policy: a fetch polyfill set after the script, ui-language on too: wrapped, the save heard once (marked stale once)', p.server.policy.EnableAllDevices === false && p.marked() === 1 && p.count() === 1, `${JSON.stringify(p.server.policy)} ${p.marked()} ${p.count()}`);
    });
    test('user-policy', async check => {
        // Profile's own save isn't the situation; nor is a policy save from anywhere else, but leaving the user cached
        // after one is still the bug.
        const runs = await Promise.all([userPage('f=&c=user-policy'), userPage('f=&c=user-policy', { fixed: 0 }), userPage('f=&c=user-policy')]);
        const [profile, elsewhereFixed, elsewhereBuggy] = runs;
        await profile.profileSave();
        for (const p of [elsewhereFixed, elsewhereBuggy]) {
            p.w.location.hash = '#/dashboard/users';
            const r = await p.w.fetch('http://srv/Users/u1/Policy', { method: 'POST', body: JSON.stringify(Object.assign({}, p.server.policy, { EnableAllDevices: false })) });
            if (r.ok && p === elsewhereFixed) { p.client.invalidateQueries({ queryKey: ['User', 'u1'] }); }
        }
        await wait(POLICY_JUDGED);
        check('user-policy check: Profile\'s own save: nothing told', !checks(profile.posts).length, checksOf(profile));
        check('user-policy check: a save from another page that Jellyfin followed with a refresh: no clean pass', !checks(elsewhereFixed.posts).length, checksOf(elsewhereFixed));
        check('user-policy check: ...one it didn\'t: the bug', checksOf(elsewhereBuggy) === 'user-policy:bug' && elsewhereBuggy.marked() === 1, checksOf(elsewhereBuggy));
    });
    test('user-policy', async check => {
        // The page was fetching the user anew already (the window got the focus back) as the save's answer came, and
        // that fetch lands within the half second: what it brought can't be told from Jellyfin refreshing the user
        // after the save, so it isn't a clean pass.
        const p = await userPage('f=&c=user-policy');
        p.userQuery().state.fetchStatus = 'fetching';
        await p.accessSave();
        Object.assign(p.userQuery().state, { fetchStatus: 'idle', dataUpdatedAt: Date.now() + 1 });
        await wait(POLICY_JUDGED);
        check('user-policy check: a fetch under way as the answer came: nothing told', !checks(p.posts).length && p.marked() === 0, checksOf(p));
    });
    test('user-policy', async check => {
        const runs = await Promise.all([userPage('f=&w=user-policy'), userPage('f=&w=user-policy', { fixed: 0 })]);
        const [buggy, fixed] = runs;
        check('user-policy watch: saves looked at, Jellyfin\'s query cache left as it is', buggy.w.fetch !== buggy.fetchStub && buggy.untouched());
        await fixed.accessSave();
        await buggy.accessSave();
        await wait(POLICY_JUDGED);
        check('user-policy watch: Jellyfin refreshing the user itself: nothing told, the fix stays off', !fixed.posts.length && modeOf(fixed.w, 'user-policy') === 'watch' && fixed.marked() === 0);
        check('user-policy watch: the bug reported, the fix back on, the user marked stale', checksOf(buggy) === 'user-policy:bug' && modeOf(buggy.w, 'user-policy') === 'fix' && buggy.marked() === 1 && buggy.count() === 1, checksOf(buggy));
        await buggy.profileSave();
        check('user-policy watch: ...so saving Profile keeps the change', buggy.server.policy.EnableAllDevices === false);
    });

    // ================================================================ dashboard-live (jellyfin-web #7561)
    // The dashboard home as jellyfin-web 12.4 has it, as far as its live lists go. The SDK's Api (@jellyfin/sdk 1.0.2):
    // subscribe(types, fn) keeps each type's handlers in order, sending <type>Start to the server for a type's first
    // (Sessions, ActivityLogEntry) and <type>Stop when its last goes; jellyfin-web's ApiClient.subscribe is that method
    // bound as the ApiClient is made (ServerConnections' apiclientcreated), before window.ApiClient is set, which
    // happens after this script starts. The query cache: jellyfin-web's (jellyfinQueries), the widgets' useQuery hooks
    // mounting on it (mountQuery); fetches(key): how often a query's fetch was answered; writes(key): how often
    // setQueryData wrote it (the cache's 'updated' events with a manual 'success').
    // The Devices widget (useLiveSessions): ['Sessions', { activeWithinSeconds: 960 }] fetched (the server's sessions
    // active within 960 s), then each Sessions message's sessions that filterSessions keeps merged in by DeviceId
    // (opts.fixed: a jellyfin-web taking the card list from them, cards in their order, as jellyfin-web #8893 would;
    // opts.active: a jellyfin-web whose filter keeps sessions active within that many seconds, not 95; opts.updater: one
    // handing setQueryData an updater instead of reading the list with getQueryData).
    // The Activity and Alerts widgets (useLogEntries): fetched as they mount (opts.fixedActivity: a jellyfin-web that
    // subscribes to ActivityLogEntry and marks them stale). The server: server.sessions, every session it has (each
    // message has them all; push() sends one), and newEntry(), an activity entry and the message to those subscribed.
    const SESSIONS_KEY = ['Sessions', { activeWithinSeconds: 960 }];
    // An ISO date s seconds ago, with the server's seven-digit fraction.
    const secondsAgo = s => new Date(Date.now() - s * 1000).toISOString().replace('Z', '4567Z');
    const liveSession = (id, device, o = {}) => Object.assign({ Id: id, DeviceId: device, DeviceName: device, Client: 'Jellyfin Web', UserId: o.user || 'u1', LastActivityDate: secondsAgo(o.ago || 2) },
        o.playing ? { NowPlayingItem: { Id: 'i' + id, Name: 'Movie ' + id } } : {});
    function sdkApi() {
        const handlers = new Map(), sent = [], STARTS = ['Sessions', 'ActivityLogEntry'];
        class Api {
            subscribe(types, onMessage) {
                for (const t of types) {
                    const isNew = !handlers.has(t);
                    if (isNew) { handlers.set(t, []); }
                    handlers.get(t).push(onMessage);
                    if (isNew && STARTS.includes(t)) { sent.push(t + 'Start'); }
                }
                return () => {
                    for (const t of types) {
                        const h = handlers.get(t);
                        if (!h) { continue; }
                        if (h.indexOf(onMessage) !== -1) { h.splice(h.indexOf(onMessage), 1); }
                        if (!h.length) { handlers.delete(t); if (STARTS.includes(t)) { sent.push(t + 'Stop'); } }
                    }
                };
            }
        }
        return { Api, api: new Api(), handlers, sent, deliver: msg => (handlers.get(msg.MessageType) || []).forEach(h => h(msg)) };
    }
    async function dashboardHome(fixes, opts = {}) {
        const server = {
            sessions: opts.sessions || [liveSession('s1', 'tv', { playing: true }), liveSession('s2', 'phone', { playing: true }), liveSession('s3', 'laptop')],
            entries: [{ Id: 1, Name: 'bob signed in', UserId: 'u1' }, { Id: 2, Name: 'a task failed' }], refuse: false
        };
        let entryId = 2;
        const s = await setup(fixes, { hash: opts.hash || '#/dashboard', apiClient: false, react: true });
        const socket = sdkApi();
        const original = socket.Api.prototype.subscribe;
        const apiClient = {
            accessToken: () => 'token', getCurrentUserId: () => 'user', getUrl: p => 'http://srv/' + p,
            ajax(req) { s.posts.push({ url: req.url, body: JSON.parse(req.data) }); return Promise.resolve(); }
        };
        const sdkLater = () => { apiClient._sdk = socket.api; apiClient.subscribe = socket.api.subscribe.bind(socket.api); };
        if (!opts.sdkLater) { sdkLater(); }
        s.w.ApiClient = apiClient;
        if (opts.sdkLater) { sdkLater(); }
        const client = jellyfinQueries(s.w, { queries: opts.queries }), written = [], { hashKey } = coreOf.get(client), same = key => k => hashKey(k) === hashKey(key);
        client.getQueryCache().subscribe(({ type, query, action }) => { if (type === 'updated' && action.type === 'success' && action.manual) { written.push(query.queryKey); } });
        renderReact(s.w, client);
        await wait(20);
        const copy = list => list.map(x => Object.assign({}, x));
        const kept = list => list.filter(x => x.LastActivityDate && Date.parse(x.LastActivityDate) >= Date.now() - (opts.active || 95) * 1000 && (x.NowPlayingItem || x.UserId));
        const updateSessions = (list, data) => {
            const sessions = kept(list);
            if (opts.fixed) {
                const ids = (data || []).map(x => x.Id);
                return sessions.filter(x => ids.includes(x.Id)).sort((a, b) => ids.indexOf(a.Id) - ids.indexOf(b.Id)).concat(sessions.filter(x => !ids.includes(x.Id)));
            }
            if (!data) { return sessions; }
            const current = [...data];
            for (const x of sessions) {
                const i = current.findIndex(v => v.DeviceId === x.DeviceId);
                if (i === -1) { current.push(x); } else { current[i] = x; }
            }
            return current;
        };
        const mounted = [];
        const mountDevices = () => {
            mounted.push(mountQuery(client, { queryKey: SESSIONS_KEY, queryFn: () => Promise.resolve(copy(server.sessions.filter(x => Date.now() - Date.parse(x.LastActivityDate) < 960000))) }));
            mounted.push(socket.api.subscribe(['Sessions'], ({ Data }) => {
                client.setQueryData(SESSIONS_KEY, opts.updater ? data => updateSessions(Data ?? [], data) : updateSessions(Data ?? [], client.getQueryData(SESSIONS_KEY)));
            }));
        };
        const ACTIVITY = ['ActivityLogEntries', { startIndex: 0, limit: 7, minDate: secondsAgo(86400), hasUserId: true }];
        const ALERTS = ['ActivityLogEntries', { startIndex: 0, limit: 4, minDate: secondsAgo(604800), hasUserId: false }];
        const logEntries = withUser => () => (server.refuse ? Promise.reject({ response: { status: 403 } }) : Promise.resolve({ Items: copy(server.entries.filter(e => !!e.UserId === withUser)) }));
        const mountActivity = () => {
            mounted.push(mountQuery(client, { queryKey: ACTIVITY, queryFn: logEntries(true) }), mountQuery(client, { queryKey: ALERTS, queryFn: logEntries(false) }));
            if (opts.fixedActivity) { mounted.push(socket.api.subscribe(['ActivityLogEntry'], () => client.invalidateQueries({ queryKey: ['ActivityLogEntries'] }))); }
        };
        if (opts.mount !== false) {
            mountDevices();
            mountActivity();
            await wait(20);
        }
        const push = (list = server.sessions) => socket.deliver({ MessageType: 'Sessions', Data: copy(list) });
        const end = id => { server.sessions = server.sessions.filter(x => x.Id !== id); push(); }; // the server ends a session
        const newEntry = (withUser = true) => {
            server.entries.unshift(Object.assign({ Id: ++entryId, Name: 'entry ' + entryId }, withUser ? { UserId: 'u2' } : {}));
            socket.deliver({ MessageType: 'ActivityLogEntry', Data: [] });
        };
        const leave = (hash = '#/dashboard/users') => { s.w.location.hash = hash; mounted.splice(0).forEach(f => f()); };
        const cards = () => (client.getQueryData(SESSIONS_KEY) || []).map(x => x.Id).join(',');
        const shown = key => { const data = client.getQueryData(key); return data ? data.Items.map(e => e.Id).join(',') : ''; };
        const ours = () => client.invalidations.filter(f => f.predicate).length; // the fix's own refetches
        return Object.assign(s, {
            server, socket, original, client, apiClient, mountDevices, mountActivity, push, end, newEntry, leave, cards, ours, ACTIVITY, ALERTS,
            fetches: key => client.fetched.filter(same(key)).length, writes: key => written.filter(same(key)).length,
            activity: () => shown(ACTIVITY), alerts: () => shown(ALERTS), count: () => appliedCount(s.w, 'dashboard-live'), details: () => appliedDetails(s.w, 'dashboard-live')
        });
    }
    const ACTIVITY_JUDGED = 1100; // a second after an ActivityLogEntry message
    test('dashboard-live', async check => {
        const d = await dashboardHome(['dashboard-live']);
        check('dashboard-live: the SDK Api\'s subscribe wrapped once ApiClient is set; the cards as the page fetched them', d.socket.Api.prototype.subscribe !== d.original && d.w.__webClientFixes.found.sessionMessages === true && d.cards() === 's1,s2,s3', d.cards());
        d.end('s2'); // the phone's page closed: the server ends its session
        check('dashboard-live: a session the server ended: its card taken off, the others kept', d.cards() === 's1,s3' && d.count() === 1, d.cards());
        check('dashboard-live: ...counted, saying what it did', d.details().join() === 'Devices: took off 1 card of sessions that ended or went quiet', d.details().join());
        d.server.sessions = [liveSession('s4', 'tablet', { playing: true }), liveSession('s3', 'laptop'), liveSession('s1', 'tv', { playing: true })];
        d.push();
        check('dashboard-live: a new session added after the cards there, which keep their order (by Id) whatever the server\'s', d.cards() === 's1,s3,s4' && d.count() === 1, d.cards());
        d.server.sessions = [liveSession('s3', 'laptop')]; // the TV signed out, the tablet's app closed
        d.push();
        check('dashboard-live: a sign-out and a closed app: both cards taken off', d.cards() === 's3' && d.count() === 2, d.cards());
        d.push([]);
        check('dashboard-live: an empty list clears the cards', d.cards() === '' && d.count() === 3, d.cards());
    });
    test('dashboard-live', async check => {
        // A session last active 200 s ago: the page's fetch (960 s) lists it, jellyfin-web's filter (95 s) not; one with
        // neither a user nor anything playing isn't kept either.
        const quiet = [liveSession('s1', 'tv', { playing: true }), liveSession('s5', 'kodi', { ago: 200, playing: true })];
        const d = await dashboardHome(['dashboard-live'], { sessions: quiet });
        check('dashboard-live: the page\'s first list left as it is until a message comes', d.cards() === 's1,s5' && d.count() === 0, d.cards());
        d.push();
        check('dashboard-live: a session gone quiet (jellyfin-web\'s filter: 95 s) taken off at the first message', d.cards() === 's1' && d.count() === 1, d.cards());
        d.push([liveSession('s1', 'tv', { playing: true }), Object.assign(liveSession('s6', 'anon'), { UserId: null })]);
        check('dashboard-live: a session with no user and nothing playing gets no card', d.cards() === 's1' && d.count() === 1, d.cards());
    });
    test('dashboard-live', async check => {
        // Two sessions on one device id (two users of one browser, or two apps sharing an id): jellyfin-web's merge by
        // DeviceId puts the second over the first, and the page's own copy of the second stays.
        const shared = [liveSession('a', 'shared', { user: 'u1', playing: true }), liveSession('b', 'shared', { user: 'u2' }), liveSession('c', 'tv')];
        const runs = await Promise.all([dashboardHome([], { sessions: shared }), dashboardHome(['dashboard-live'], { sessions: shared })]);
        runs.forEach(d => d.push());
        check('dashboard-live: off: two sessions sharing a device id end up as one, shown twice (the bug)', runs[0].cards() === 'b,b,c', runs[0].cards());
        check('dashboard-live: on: each has its card, in their order', runs[1].cards() === 'a,b,c' && runs[1].count() === 1 && /^Devices: showed sessions sharing a device id apart$/.test(runs[1].details()[0]), runs[1].cards() + ' ' + runs[1].details());
    });
    test('dashboard-live', async check => {
        const d = await dashboardHome([]);
        check('dashboard-live: off: the SDK left alone', d.socket.Api.prototype.subscribe === d.original && !d.w.__webClientFixes.found.sessionMessages);
        d.end('s2');
        check('dashboard-live: off: the ended session keeps its card (the bug the fix is for)', d.cards() === 's1,s2,s3', d.cards());
        d.newEntry();
        await wait(ACTIVITY_JUDGED);
        check('dashboard-live: off: no activity messages asked for, the Activity list stays as it was (the bug)', !d.socket.sent.includes('ActivityLogEntryStart') && d.activity() === '1', `${d.socket.sent} ${d.activity()}`);
    });
    test('dashboard-live', async check => {
        const runs = await Promise.all([dashboardHome('f=&c=dashboard-live'), dashboardHome('f=&c=dashboard-live', { fixed: true })]);
        const [buggy, fixed] = runs;
        runs.forEach(d => d.push());
        await wait(20);
        check('dashboard-live check: a message with nothing to take off: nothing told', runs.every(d => !checks(d.posts).length && d.count() === 0), runs.map(d => checks(d.posts)).join(' | '));
        runs.forEach(d => d.end('s2'));
        await wait(20);
        check('dashboard-live check: 12.4 keeping an ended session\'s card is the bug (and repaired)', checksOf(buggy) === 'dashboard-live:bug' && buggy.cards() === 's1,s3' && buggy.count() === 1, checksOf(buggy) + ' ' + buggy.cards());
        check('dashboard-live check: jellyfin-web taking it off itself is a clean pass, nothing done', checksOf(fixed) === 'dashboard-live:clean' && fixed.cards() === 's1,s3' && fixed.count() === 0, checksOf(fixed) + ' ' + fixed.cards());
        check('dashboard-live check: ...jellyfin-web\'s handler run again dry wrote nothing: the list written once a message', fixed.writes(SESSIONS_KEY) === 2, fixed.writes(SESSIONS_KEY));
    });
    test('dashboard-live', async check => {
        // Another Sessions handler given to the SDK's Api ahead of the widget's (wrapped too): it writes no Devices list,
        // so it runs once, as it is, and the list isn't looked at before jellyfin-web's own handler has run.
        const d = await dashboardHome('f=&c=dashboard-live', { fixed: true, mount: false });
        let heard = 0;
        d.socket.api.subscribe(['Sessions'], () => { heard++; });
        d.mountDevices();
        await wait(20);
        d.end('s2');
        await wait(20);
        check('dashboard-live check: a handler ahead of jellyfin-web\'s that writes no list: run once, only jellyfin-web\'s update judged (a clean pass)', heard === 1 && checksOf(d) === 'dashboard-live:clean' && d.cards() === 's1,s3', checksOf(d));
    });
    test('dashboard-live', async check => {
        const runs = await Promise.all([dashboardHome('f=&w=dashboard-live'), dashboardHome('f=&w=dashboard-live', { fixed: true })]);
        const [buggy, fixed] = runs;
        runs.forEach(d => d.push());
        check('dashboard-live watch: a message with nothing to take off: the list as Jellyfin left it', buggy.cards() === 's1,s2,s3' && buggy.count() === 0 && modeOf(buggy.w, 'dashboard-live') === 'watch');
        runs.forEach(d => d.end('s2'));
        await wait(20);
        check('dashboard-live watch: jellyfin-web without the bug: nothing told, the fix stays off', !fixed.posts.length && modeOf(fixed.w, 'dashboard-live') === 'watch' && fixed.cards() === 's1,s3' && fixed.count() === 0);
        check('dashboard-live watch: 12.4: the bug reported, the fix back on, the card taken off', checksOf(buggy) === 'dashboard-live:bug' && modeOf(buggy.w, 'dashboard-live') === 'fix' && buggy.cards() === 's1,s3' && buggy.count() === 1, checksOf(buggy));
    });
    test('dashboard-live', async check => {
        const d = await dashboardHome(['dashboard-live']);
        check('dashboard-live: the home\'s Activity lists answered: the server\'s activity messages asked for, once', d.socket.sent.filter(m => m === 'ActivityLogEntryStart').length === 1 && d.activity() === '1' && d.alerts() === '2', d.socket.sent.join());
        d.newEntry();
        await wait(300);
        check('dashboard-live: a new entry: not fetched at once (the entries of a second go together)', d.activity() === '1' && d.ours() === 0);
        d.newEntry();
        d.newEntry(false);
        await wait(ACTIVITY_JUDGED);
        check('dashboard-live: ...a second on, the Activity and Alerts lists fetched again, once, those queries only', d.activity() === '4,3,1' && d.alerts() === '5,2' && d.fetches(d.ACTIVITY) === 2 && d.ours() === 1 && d.count() === 1, `${d.activity()} ${d.alerts()} ${d.fetches(d.ACTIVITY)} ${d.ours()}`);
        check('dashboard-live: ...counted, saying what it did', d.details().join() === 'Activity: fetched again after a new entry', d.details().join());
        refuseInvalidate(d.client);
        d.newEntry();
        await wait(ACTIVITY_JUDGED);
        const failed = d.w.__webClientFixes.failed;
        check('dashboard-live: the fix\'s invalidate failing on the next entry: not counted again, the failure listed', d.count() === 1 && failed.includes('could not hook the dashboard\'s Activity: no invalidate'), d.count() + ' ' + failed.join(' | '));
        d.leave();
        await wait(20);
        check('dashboard-live: leaving the home stops the activity messages (and the Devices widget\'s own subscription ends as it did)', d.socket.sent.join() === 'SessionsStart,ActivityLogEntryStart,SessionsStop,ActivityLogEntryStop' && !d.socket.handlers.size, d.socket.sent.join());
    });
    test('dashboard-live', async check => {
        const runs = await Promise.all([dashboardHome('f=&c=dashboard-live'), dashboardHome('f=&c=dashboard-live', { fixedActivity: true })]);
        const [buggy, fixed] = runs;
        runs.forEach(d => d.newEntry());
        await wait(ACTIVITY_JUDGED);
        check('dashboard-live check: 12.4 leaving the Activity list after a new entry is the bug (and it is fetched)', checksOf(buggy) === 'dashboard-live:bug' && buggy.activity() === '3,1' && buggy.ours() === 1, checksOf(buggy) + ' ' + buggy.activity());
        check('dashboard-live check: jellyfin-web fetching it itself is a clean pass, nothing done', checksOf(fixed) === 'dashboard-live:clean' && fixed.activity() === '3,1' && fixed.ours() === 0, checksOf(fixed) + ' ' + fixed.activity());
        buggy.newEntry();
        await wait(ACTIVITY_JUDGED);
        check('dashboard-live check: the fix\'s own fetch, a second before, isn\'t mistaken for Jellyfin\'s', checksOf(buggy) === 'dashboard-live:bug' && buggy.activity() === '4,3,1' && buggy.ours() === 2, checksOf(buggy));
    });
    test('dashboard-live', async check => {
        // Checking: the page shown again within the second after a new entry, when TanStack fetches the lists shown
        // again whatever the message (refetchOnWindowFocus, the lists stale by then: staleTime 0 here; the event
        // bubbles to window, where TanStack's focusManager hears it): nothing judged (code review). And the fix's own
        // fetch made through the client's own invalidateQueries, which the other fixes' hooks of it (home-rows' here)
        // don't hear.
        const [shown, own] = await Promise.all([dashboardHome('f=&c=dashboard-live', { queries: { staleTime: 0 } }), dashboardHome('f=home-rows&c=dashboard-live')]);
        const before = shown.fetches(shown.ACTIVITY);
        shown.newEntry();
        shown.w.document.dispatchEvent(new shown.w.Event('visibilitychange', { bubbles: true }));
        const hooked = own.client.invalidateQueries;
        let heard = 0;
        own.client.invalidateQueries = function () { heard++; return hooked.apply(this, arguments); };
        own.newEntry();
        await wait(ACTIVITY_JUDGED);
        check('dashboard-live check: the page shown again within the second: TanStack fetches the list itself, nothing judged, the fix fetches nothing', shown.fetches(shown.ACTIVITY) === before + 1 && !checks(shown.posts).length && shown.ours() === 0, `${before} ${shown.fetches(shown.ACTIVITY)} ${checksOf(shown)}`);
        check('dashboard-live check: its own fetch through the client\'s own invalidateQueries, which other fixes don\'t hear', checksOf(own) === 'dashboard-live:bug' && own.ours() === 1 && heard === 0, `${checks(own.posts)} ${own.ours()} ${heard}`);
    });
    test('dashboard-live', async check => {
        const runs = await Promise.all([dashboardHome('f=&w=dashboard-live'), dashboardHome('f=&w=dashboard-live', { fixedActivity: true })]);
        const [buggy, fixed] = runs;
        check('dashboard-live watch: the activity messages asked for, to hear them', runs.every(d => d.socket.sent.includes('ActivityLogEntryStart')));
        runs.forEach(d => d.newEntry());
        await wait(ACTIVITY_JUDGED);
        check('dashboard-live watch: jellyfin-web fetching the list itself: nothing told, the fix stays off', !fixed.posts.length && modeOf(fixed.w, 'dashboard-live') === 'watch' && fixed.ours() === 0 && fixed.activity() === '3,1');
        check('dashboard-live watch: 12.4: the bug reported, the fix back on, the list fetched', checksOf(buggy) === 'dashboard-live:bug' && modeOf(buggy.w, 'dashboard-live') === 'fix' && buggy.activity() === '3,1' && buggy.count() === 1, checksOf(buggy));
    });
    test('dashboard-live', async check => {
        // The Activity page (its own list, paged) and a user the server doesn't give the activity log to: no messages.
        // The refusal not retried, so both lists have failed by the time the script looks.
        const runs = await Promise.all([dashboardHome(['dashboard-live'], { hash: '#/dashboard/activity' }), dashboardHome(['dashboard-live'], { mount: false, queries: { retry: false } })]);
        const [page, refused] = runs;
        refused.server.refuse = true;
        refused.mountActivity();
        await wait(50);
        const failed = [refused.ACTIVITY, refused.ALERTS].map(key => refused.client.getQueryState(key).status).join();
        check('dashboard-live: the Activity page\'s list: no activity messages asked for', !page.socket.sent.includes('ActivityLogEntryStart'), page.socket.sent.join());
        check('dashboard-live: the activity log refused (not an admin): both lists failed, no activity messages asked for', failed === 'error,error' && !refused.socket.sent.length, failed + ' ' + refused.socket.sent.join());
        page.newEntry();
        await wait(ACTIVITY_JUDGED);
        check('dashboard-live: ...nor anything fetched', page.ours() === 0 && page.count() === 0);
    });
    test('dashboard-live', async check => {
        // Off the dashboard (a page with the same list somewhere else): left as it is.
        const d = await dashboardHome(['dashboard-live'], { hash: '#/home' });
        d.end('s2');
        check('dashboard-live: off the dashboard: nothing done', d.cards() === 's1,s2,s3' && d.count() === 0, d.cards());
    });
    test('dashboard-live', async check => {
        // Which sessions stay is jellyfin-web's own filter's call (its handler run dry): one keeping sessions active
        // within 300 s keeps the one quiet for 200 s, with the bug and without it.
        const quiet = () => [liveSession('s1', 'tv', { playing: true }), liveSession('s5', 'kodi', { ago: 200, playing: true })];
        const runs = await Promise.all([dashboardHome(['dashboard-live'], { sessions: quiet(), active: 300 }), dashboardHome('f=&c=dashboard-live', { sessions: quiet(), active: 300, fixed: true })]);
        const [on, fixed] = runs;
        runs.forEach(d => d.push());
        check('dashboard-live: a jellyfin-web keeping sessions longer: the quiet one kept, nothing done', on.cards() === 's1,s5' && on.count() === 0, on.cards());
        runs.forEach(d => d.end('s1'));
        check('dashboard-live: ...an ended one still taken off', on.cards() === 's5' && on.count() === 1, on.cards());
        check('dashboard-live check: ...and such a jellyfin-web without the bug is a clean pass, nothing done', checksOf(fixed) === 'dashboard-live:clean' && fixed.cards() === 's5' && fixed.count() === 0, checksOf(fixed) + ' ' + fixed.cards());
    });
    test('dashboard-live', async check => {
        // A handler giving setQueryData an updater (its dry run's updater given no list, as nothing is cached then).
        const runs = await Promise.all([dashboardHome(['dashboard-live'], { updater: true }), dashboardHome('f=&c=dashboard-live', { updater: true, fixed: true })]);
        const [on, fixed] = runs;
        runs.forEach(d => d.end('s2'));
        check('dashboard-live: a handler giving setQueryData an updater: the card taken off all the same', on.cards() === 's1,s3' && on.count() === 1, on.cards());
        check('dashboard-live check: ...and one without the bug is a clean pass', checksOf(fixed) === 'dashboard-live:clean' && fixed.cards() === 's1,s3' && fixed.count() === 0, checksOf(fixed) + ' ' + fixed.cards());
    });
    test('dashboard-live', async check => {
        // jellyfin-web making the SDK's Api just after setting ApiClient: found a moment later. The handlers given to
        // ApiClient.subscribe (the copy bound before: the remote control's, serverNotifications') aren't wrapped, and
        // jellyfin-web's own unsubscribe still removes the widget's wrapped handler.
        const d = await dashboardHome(['dashboard-live'], { sdkLater: true, mount: false });
        const remote = () => {};
        d.apiClient.subscribe(['Sessions'], remote);
        d.mountDevices();
        await wait(20);
        const handlers = d.socket.handlers.get('Sessions');
        check('dashboard-live: the SDK\'s Api made after ApiClient: found a moment later', d.socket.Api.prototype.subscribe !== d.original && handlers.length === 2 && handlers[0] === remote && handlers[1] !== remote);
        d.end('s2');
        check('dashboard-live: ...and the card taken off', d.cards() === 's1,s3' && d.count() === 1, d.cards());
        d.leave();
        check('dashboard-live: the widget leaving removes its wrapped handler, the remote control\'s stays', d.socket.handlers.get('Sessions').length === 1 && d.socket.handlers.get('Sessions')[0] === remote);
    });
    test('dashboard-live', async check => {
        // The fix failing as it looks at the list a Sessions message wrote (here a session's Id unreadable the first time,
        // the fix's read): the list as jellyfin-web left it, nothing thrown, the failure listed.
        const d = await dashboardHome(['dashboard-live']);
        const odd = liveSession('x', 'odd', { playing: true });
        let reads = 0;
        Object.defineProperty(odd, 'Id', { get: () => { if (!reads++) { throw new Error('no id'); } return 's9'; }, enumerable: true });
        const threw = throws(() => d.socket.deliver({ MessageType: 'Sessions', Data: [odd] }));
        const failed = d.w.__webClientFixes.failed;
        check('dashboard-live: the fix failing on a Sessions message: the list as jellyfin-web left it, nothing thrown, the failure listed', !threw && d.cards() === 's1,s2,s3,s9' && d.count() === 0 && failed.includes('could not hook a Sessions message: no id'), threw + ' ' + d.cards() + ' ' + failed.join(' | '));
    });

    test('dashboard-live', async check => {
        // jellyfin-web's handler failing only as the fix runs it again dry (here the message's data unreadable the second
        // time): a step the fix takes, so listed; the list as jellyfin-web left it, nothing thrown.
        const d = await dashboardHome(['dashboard-live']);
        let reads = 0;
        const sessions = [liveSession('s1', 'one'), liveSession('s2', 'two'), liveSession('s3', 'three'), liveSession('x', 'nine', { playing: true })];
        const msg = { MessageType: 'Sessions', get Data() { if (reads++ === 1) { throw new Error('not twice'); } return sessions; } };
        const threw = throws(() => d.socket.deliver(msg));
        const failed = d.w.__webClientFixes.failed;
        check('dashboard-live: jellyfin-web\'s handler failing as the fix runs it again: nothing thrown, nothing counted, the failure listed', !threw && d.count() === 0 && failed.includes('could not hook a Sessions message: not twice'), threw + ' ' + d.cards() + ' ' + reads + ' ' + failed.join(' | '));
    });

    // ================================================================ library-options (jellyfin-web #8955)
    // Manage library (mediaLibraryEditor.js, libraryoptionseditor.js v12.4) as a fake: the dialog, its options element
    // with the editor's form as embed leaves it until its requests come back (empty language and country lists, no
    // metadata fetchers), which gets availableOptions once the editor has put the saved options in (ready()), and OK,
    // whose own listener (onEditLibrary) counts a save. opts.add: the Add library dialog instead (no saved options).
    const libraryEditor = async (fixes, opts = {}) => {
        const s = await setup(fixes);
        const { w, doc } = s;
        const dlg = doc.createElement('div');
        dlg.className = opts.add ? 'dialog dlg-librarycreator' : 'dialog dlg-libraryeditor formDialog';
        dlg.innerHTML = '<div class="formDialogContent"><div class="libraryOptions"><select id="selectLanguage"></select><select id="selectCountry"></select><div class="metadataFetchers"></div></div></div><div class="formDialogFooter"><button is="emby-button" type="button" class="raised btnSubmit button-submit block formDialogFooterItem"><span>Ok</span></button></div>';
        doc.body.appendChild(dlg);
        const ok = dlg.querySelector('.btnSubmit'), label = ok.querySelector('span');
        let saves = 0;
        ok.addEventListener('click', () => { saves++; });
        const click = (target = label) => target.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
        const ready = () => { dlg.querySelector('.libraryOptions').availableOptions = { TypeOptions: [] }; };
        return Object.assign(s, { dlg, ok, click, ready, saves: () => saves, count: () => appliedCount(w, 'library-options') });
    };
    test('library-options', async check => {
        const e = await libraryEditor(['library-options']);
        e.click();
        e.click();
        await wait(300);
        check('library-options: OK before the saved settings are in: dropped, nothing saved, counted once', e.saves() === 0 && e.count() === 1 && logDetail(e.w, 0) === 'dropped an OK in Manage library pressed before the library\'s saved settings were in the form, which would have wiped them', JSON.stringify(e.w.__webClientFixes.log));
        const notes = e.dlg.querySelectorAll('.wcfLibraryOptionsWait');
        check('library-options: a dropped OK says so in the dialog, once, beside OK', notes.length === 1 && notes[0].nextElementSibling === e.ok && /still loading/.test(notes[0].textContent), e.dlg.innerHTML);
        e.ready();
        await wait(500);
        check('library-options: the settings coming in doesn\'t press OK for the user (any change they made is reset by then)', e.saves() === 0);
        e.click();
        check('library-options: OK with the settings in goes through at once, nothing more counted', e.saves() === 1 && e.count() === 1);
        check('library-options: nothing reported while simply on', checksOf(e) === '');
    });
    test('library-options', async check => {
        const e = await libraryEditor(['library-options']);
        e.click();
        e.dlg.dispatchEvent(new e.w.CustomEvent('closing')); // Cancel: dialogHelper's exit animation, then removed
        e.ready();
        await wait(300);
        check('library-options: the dialog cancelled after an early OK: nothing saved', e.saves() === 0);
        const never = await libraryEditor(['library-options']);
        never.click();
        await wait(35000);
        never.click();
        check('library-options: the settings never in (a request failed): OK is still dropped 35 s on, nothing saved', never.saves() === 0, never.saves());
        // A Jellyfin that no longer sets availableOptions: the form visibly loaded (languages, countries, the metadata
        // fetchers rendered) lets OK through.
        const later = await libraryEditor(['library-options']);
        later.click();
        later.dlg.querySelector('.libraryOptions').innerHTML = '<select id="selectLanguage"><option value=""></option><option value="de">German</option></select><select id="selectCountry"><option value=""></option><option value="DE">Germany</option></select><div class="metadataFetchers"><div class="metadataFetcher" data-type="Movie"></div></div>';
        later.click();
        check('library-options: no availableOptions, but the form visibly loaded: OK goes through', later.saves() === 1, later.saves());
        const half = await libraryEditor(['library-options']);
        half.dlg.querySelector('.libraryOptions').innerHTML = '<select id="selectLanguage"><option value=""></option><option value="de">German</option></select><select id="selectCountry"><option value=""></option></select><div class="metadataFetchers"></div>';
        half.click();
        check('library-options: languages in but the fetchers not rendered: still dropped', half.saves() === 0);
        const add = await libraryEditor(['library-options'], { add: true });
        add.click();
        check('library-options: the Add library dialog is left alone', add.saves() === 1 && add.count() === 0);
        const off = await libraryEditor([]);
        off.click();
        check('library-options: off: OK goes through as Jellyfin has it', off.saves() === 1);
    });
    test('library-options', async check => {
        // A Jellyfin whose Manage library no longer has the editor's form this knows: OK is left alone, never dead.
        const odd = await libraryEditor(['library-options']);
        odd.dlg.querySelector('.libraryOptions').innerHTML = '<div class="metadataSettings"></div>';
        odd.click();
        check('library-options: a Manage library without the editor form it knows: OK goes through', odd.saves() === 1 && odd.count() === 0, odd.saves());
        const none = await libraryEditor(['library-options']);
        none.dlg.querySelector('.libraryOptions').remove();
        none.click();
        check('library-options: no options element at all: OK goes through', none.saves() === 1, none.saves());
    });

    // ================================================================ home-rows (#8498, #8543)
    // jellyfin-web's query cache (jellyfinQueries), where master's query doesn't go through fetchQuery, and the
    // persister's restore gives a query already cached the saved state only if it is newer (setState).
    // The home screen's rows through that cache: Continue Watching fetched, the episode finished (the server's answer
    // changes), Jellyfin's UserDataChanged handler marks only ['User', id, 'Items'] stale, then the home screen
    // refreshes within the minute. The page loads (this script starts) at 1000 s. opts.via: how the row is loaded,
    // 'fetchQuery' (12.4), 'query' (master) or 'useQuery' (a useQuery mounting, as useResumeItems would). opts.saved:
    // Continue Watching's items as saved before the page loaded (opts.savedAgo before it, 20 s by default; savedState:
    // more of the saved state), which the persister restores after React's first render (an effect, then IndexedDB),
    // or before it with restoreFirst (hydrate(saved): the persister restoring those; then restored(client), if given). opts.observedFirst: a useQuery built
    // while the cache was being restored; opts.loadFirst: the row's load begun before the restore, its answer held until
    // release(). opts.resume: what the server has in Continue Watching (e1 being watched, by default). opts.queries: more
    // of the client's default query options; opts.queryOnly: a client without fetchQuery (only query, which master's
    // TanStack keeps).
    // userData(list): a UserDataChanged message for u1 as the server sends it, to the handlers subscribed through
    // apiClient.subscribe (this script's, once it found the query cache) and jellyfin-web's QueryClientEventHandler,
    // which marks ['User', id, 'Items'] stale (and `also` more, in a Jellyfin that fixed the bug); that one subscribes as
    // React mounts it, after this script's, unless jellyfinFirst.
    const RESUME = ['User', 'u1', 'ResumeItems', { limit: 12 }];
    const watchingE1 = () => [{ Id: 'e1', UserData: { PlaybackPositionTicks: 600000000, Played: false } }];
    const rowIds = data => data.Items.map(i => i.Id).join(',');
    async function homeRows(fixes, opts = {}) {
        const server = { resume: opts.resume || watchingE1() };
        let clock = 1000000;
        const handlers = [];
        const s = await setup(fixes, {
            react: true,
            before: win => {
                win.Date.now = () => clock;
                win.ApiClient.subscribe = (types, fn) => { if (types.includes('UserDataChanged')) { handlers.push(fn); } return () => {}; };
            }
        });
        const client = jellyfinQueries(s.w, { master: opts.via === 'query' || opts.queryOnly, queries: opts.queries }), core = coreOf.get(client);
        const original = { fetchQuery: client.fetchQuery, query: client.query, invalidateQueries: client.invalidateQueries };
        if (opts.queryOnly) { client.fetchQuery = undefined; }
        const via = opts.via || (client.fetchQuery ? 'fetchQuery' : 'query');
        const resumeOptions = (extra = {}) => Object.assign({ queryKey: RESUME, queryFn: () => Promise.resolve({ Items: server.resume.slice() }) }, extra);
        const saved = opts.saved && [{ queryKey: RESUME, state: Object.assign({ data: { Items: opts.saved }, dataUpdatedAt: clock - (opts.savedAgo || 20000), status: 'success', isInvalidated: false }, opts.savedState) }];
        const hydrate = list => restoreQueries(client, list);
        let observer = opts.observedFirst ? new core.QueryObserver(client, resumeOptions()) : null, release = null;
        const first = opts.loadFirst ? client[via](resumeOptions({ queryFn: () => new Promise(r => { release = () => r({ Items: server.resume.slice() }); }) })) : null;
        if (saved && opts.restoreFirst) { hydrate(saved); }
        if (opts.restored) { opts.restored(client); }
        if (opts.renderLater) { await wait(50); }
        renderReact(s.w, client);
        await wait(20);
        if (saved && !opts.restoreFirst) { hydrate(saved); }
        // What the row shows once loaded (a useQuery: mounting, the one built early first, and its fetch if any).
        const row = async extra => {
            if (via === 'useQuery') {
                const ob = observer || new core.QueryObserver(client, resumeOptions(extra));
                observer = null;
                ob.subscribe(() => {});
                const q = ob.getCurrentQuery();
                return rowIds(q.state.fetchStatus === 'fetching' ? await q.promise : q.state.data);
            }
            return rowIds(await client[via](resumeOptions(extra)));
        };
        const userData = (list, o = {}) => {
            const msg = { MessageType: 'UserDataChanged', Data: { UserId: 'u1', UserDataList: list } };
            const jellyfin = () => { client.invalidateQueries({ queryKey: ['User', 'u1', 'Items'] }); if (o.also) { client.invalidateQueries({ queryKey: o.also }); } };
            (o.jellyfinFirst ? [jellyfin].concat(handlers) : handlers.concat([jellyfin])).forEach(h => h(msg));
        };
        const resumeQuery = () => client.getQueryCache().find({ queryKey: RESUME });
        return Object.assign(s, {
            client, original, server, row, userData, handlers, first, resumeQuery, hydrate, release: () => release(),
            tick: ms => { clock += ms; }, statusChanged: () => client.invalidateQueries({ queryKey: ['User', 'u1', 'Items'] })
        });
    }
    const finished = [{ ItemId: 'e1', Played: true, PlaybackPositionTicks: 0 }];
    const favourite = [{ ItemId: 'e1', Played: false, PlaybackPositionTicks: 600000000, IsFavorite: true }];
    const JUDGED = 1600; // the judgement comes 1.5 s after the message
    test('home-rows', async check => {
        // Checking, then a switch to another server (a new window.ApiClient, ServerConnections.setLocalApiClient), with
        // no Random view to move the subscription: its home rows loading move it to the new client's socket.
        const h = await homeRows('f=&c=home-rows');
        await h.row();
        const first = h.handlers.length;
        const other = [];
        h.w.ApiClient = Object.assign({}, h.w.ApiClient, { subscribe: (types, fn) => { if (types.includes('UserDataChanged')) { other.push(fn); } return () => {}; } });
        h.tick(70000); // the row stale by then: the new server's home fetches it
        await h.row();
        check('home-rows: checking, another server\'s ApiClient: its messages subscribed to as its home rows load', first === 1 && other.length === 1 && h.client.fetched.length === 2, first + ' ' + other.length + ' ' + h.client.fetched.join());
    });
    test('home-rows', async check => {
        // The fix's own invalidate failing as it marks the row stale: the row's answer as Jellyfin has it, not left
        // marked (so judged again), the failure listed.
        const h = await homeRows(['home-rows']);
        await h.row();
        refuseInvalidate(h.client);
        h.server.resume = [];
        await h.statusChanged();
        const q = h.resumeQuery(), failed = h.w.__webClientFixes.failed;
        check('home-rows: the fix\'s invalidate failing: the row as Jellyfin has it, not left marked, the failure listed', !q.state.isInvalidated && !q.__wcfMark && failed.includes('could not hook the home rows: no invalidate'), q.state.isInvalidated + ' ' + JSON.stringify(q.__wcfMark) + ' ' + failed.join(' | '));
    });
    test('home-rows', async check => {
        const h = await homeRows(['home-rows']);
        check('0.15 home-rows: the query cache is found from the React root once React renders, and its events listened to', h.w.__webClientFixes.found.queryClient === true && h.client.getQueryCache().listeners.size === 1);
        check('0.15 home-rows: ...fetchQuery and query left as Jellyfin has them, only invalidateQueries wrapped', h.client.fetchQuery === h.original.fetchQuery && h.client.query === h.original.query && h.client.invalidateQueries !== h.original.invalidateQueries);
        check('0.15 home-rows: first load fetched', await h.row() === 'e1' && h.client.fetched.length === 1);
        h.server.resume = []; // the episode was finished
        await h.statusChanged();
        h.tick(10000); // the refresh 10 s later, inside the minute
        check('0.15 home-rows: refreshed within the minute: fetched fresh, the finished episode gone', await h.row() === '' && h.client.fetched.length === 2, h.client.fetched.join());
        await wait(20);
        check('0.15 home-rows: counted as stepping in (the cached row was out of date)', appliedCount(h.w, 'home-rows') === 1 && /Continue Watching/.test(logDetail(h.w, 0)));
        h.tick(5000);
        await h.row();
        check('0.15 home-rows: back to the home screen with no change since: Jellyfin\'s cache (no request)', h.client.fetched.length === 2, h.client.fetched.join());
        await h.statusChanged(); // a change that leaves the row as it was
        h.tick(5000);
        await h.row();
        await wait(20);
        check('0.15 home-rows: a fresh fetch that changes nothing isn\'t counted', h.client.fetched.length === 3 && appliedCount(h.w, 'home-rows') === 1);
        await h.client.invalidateQueries({ queryKey: ['User', 'u2', 'Items'] });
        h.tick(5000);
        await h.row();
        check('0.15 home-rows: another user\'s change leaves this user\'s rows cached', h.client.fetched.length === 3, h.client.fetched.join());
        const other = { queryKey: ['User', 'u1', 'Items', 'x'], queryFn: () => Promise.resolve({ Items: [] }) };
        await h.client.fetchQuery(other);
        await h.client.fetchQuery(other);
        check('0.15 home-rows: other queries keep Jellyfin\'s cache', h.client.fetched.filter(k => k[2] === 'Items').length === 1);
        h.server.resume = watchingE1();
        await h.statusChanged();
        h.tick(70000); // past the minute: Jellyfin would have fetched it anyway
        await h.row();
        await wait(20);
        check('0.15 home-rows: a row this fix marked stale, fetched once past its minute: not counted', h.client.fetched.length === 5 && appliedCount(h.w, 'home-rows') === 1, h.client.fetched.join());
    });
    test('home-rows', async check => {
        // Saved 20 s before a reload (the episode since finished on another device): marked stale as the persister
        // restores it, so the first load fetches it anew; then cached.
        const h = await homeRows(['home-rows'], { saved: watchingE1() });
        check('0.15 home-rows: an answer saved before the page loaded is marked stale as it is restored (nothing fetched then)', h.resumeQuery().state.isInvalidated === true && h.client.fetched.length === 0);
        h.server.resume = [];
        h.tick(5000);
        check('0.15 home-rows: the first load after a reload doesn\'t trust the saved answer', await h.row() === '' && h.client.fetched.length === 1);
        await wait(20);
        check('0.15 home-rows: ...counted, the saved row was out of date', appliedCount(h.w, 'home-rows') === 1 && /^Continue Watching: /.test(appliedDetails(h.w, 'home-rows')[0]));
        h.tick(5000);
        await h.row();
        check('0.15 home-rows: ...and from then on Jellyfin\'s cache', h.client.fetched.length === 1);
    });
    test('home-rows', async check => {
        const h = await homeRows([], { saved: watchingE1() });
        h.server.resume = [];
        h.tick(5000);
        check('0.15 home-rows: off: the saved answer is shown after a reload (the bug the fix is for)', await h.row() === 'e1' && h.client.fetched.length === 0);
        check('0.15 home-rows: off: the query cache isn\'t listened to, nothing wrapped', h.client.getQueryCache().listeners.size === 0 && h.client.invalidateQueries === h.original.invalidateQueries);
    });
    test('home-rows', async check => {
        // The persister restored the cache before React rendered into #reactRoot (where the cache is found from).
        const h = await homeRows(['home-rows'], { saved: watchingE1(), restoreFirst: true, renderLater: true });
        check('0.15 home-rows: React rendering after the script starts: found then', h.w.__webClientFixes.found.queryClient === true);
        h.server.resume = [];
        check('0.15 home-rows: rows restored before the cache was found: marked stale once it is, fetched anew', await h.row() === '' && h.client.fetched.length === 1);
        await wait(20);
        check('0.15 home-rows: ...counted', appliedCount(h.w, 'home-rows') === 1);
    });
    test('home-rows', async check => {
        // The fix failing on a row restored before the cache was found (here the row refusing to be marked stale): the
        // row as Jellyfin has it, nothing thrown, the failure listed, the next restored row (Next Up) marked all the
        // same, the rest of the fix hooked.
        const NEXT_UP = ['User', 'u1', 'NextUp', { limit: 24 }];
        const h = await homeRows(['home-rows'], {
            saved: watchingE1(), restoreFirst: true, renderLater: true,
            restored: client => {
                restoreQueries(client, [{ queryKey: NEXT_UP, state: { data: { Items: [] }, dataUpdatedAt: 980000, status: 'success', isInvalidated: false } }]);
                client.getQueryCache().find({ queryKey: RESUME }).invalidate = () => { throw new Error('no invalidate'); };
            }
        });
        const failed = h.w.__webClientFixes.failed, nextUp = h.client.getQueryCache().find({ queryKey: NEXT_UP });
        check('home-rows: the fix failing on a row restored before the cache was found: the row as Jellyfin has it, the failure listed, the next row marked, the rest hooked', h.w.__webClientFixes.found.queryClient === true && !h.resumeQuery().state.isInvalidated && nextUp.state.isInvalidated && h.client.invalidateQueries !== h.original.invalidateQueries && failed.includes('could not hook the home rows: no invalidate'), h.resumeQuery().state.isInvalidated + ' ' + nextUp.state.isInvalidated + ' ' + failed.join(' | '));
    });
    test('home-rows', async check => {
        const h = await homeRows([]);
        await h.row();
        h.server.resume = [];
        await h.statusChanged();
        h.tick(10000);
        check('0.15 home-rows: off: Jellyfin\'s cache shows the finished episode (the bug the fix is for)', await h.row() === 'e1' && h.client.getQueryCache().listeners.size === 0);
    });
    test('home-rows', async check => {
        // Every saved home row (Recently Added once per library, another user's too) is marked stale as it is restored;
        // the user's other queries and other keys aren't, nor is anything fetched then.
        const h = await homeRows(['home-rows']);
        const at = 980000, answer = queryKey => ({ queryKey, state: { data: { Items: [{ Id: 'x' }] }, dataUpdatedAt: at, status: 'success', isInvalidated: false } });
        const rows = [RESUME, ['User', 'u1', 'NextUp', { limit: 24 }], ['User', 'u1', 'LatestMedia', { parentId: 'films' }], ['User', 'u1', 'LatestMedia', { parentId: 'shows' }], ['User', 'u2', 'ResumeItems', { limit: 12 }]];
        const others = [['User', 'u1', 'Items', 'x'], ['User', 'u1', 'Views'], ['SystemInfo']];
        h.hydrate(rows.concat(others).map(answer));
        const stale = queryKey => h.client.getQueryCache().find({ queryKey }).state.isInvalidated;
        check('0.15 home-rows: every restored home row marked stale', rows.every(stale) && !h.client.fetched.length);
        check('0.15 home-rows: ...and nothing else', !others.some(stale));
    });
    test('home-rows', async check => {
        // A row watched by a useQuery (useResumeItems, which neither 12.4's home screen nor master's uses yet). Restored
        // as hydrate builds the query ('added'), or onto the query a useQuery built while the cache was being restored
        // (setState): marked stale either way, so mounting fetches it anew. Off, it shows the saved answer.
        const saved = { via: 'useQuery', saved: watchingE1(), resume: [] };
        const early = Object.assign({ observedFirst: true }, saved);
        const runs = await Promise.all([homeRows(['home-rows'], saved), homeRows(['home-rows'], early), homeRows([], saved), homeRows([], early)]);
        const shown = [];
        for (const h of runs) { shown.push(await h.row()); }
        await wait(20);
        const fetched = runs.map(h => h.client.fetched.length), counted = runs.map(h => appliedCount(h.w, 'home-rows'));
        check('0.15 home-rows: a useQuery mounting after the restore fetches the row anew, counted', shown[0] === '' && fetched[0] === 1 && counted[0] === 1, shown.join('|') + ' ' + fetched.join() + ' ' + counted.join());
        check('0.15 home-rows: ...and one built while the cache was being restored', shown[1] === '' && fetched[1] === 1 && counted[1] === 1, shown.join('|') + ' ' + fetched.join() + ' ' + counted.join());
        check('0.15 home-rows: off: a useQuery shows the saved answer (the bug the fix is for)', shown[2] === 'e1' && shown[3] === 'e1' && !fetched[2] && !fetched[3], shown.join('|') + ' ' + fetched.join());
        const h = runs[0];
        h.server.resume = watchingE1(); // started again elsewhere: a watch-status change
        h.tick(5000);
        await h.statusChanged();
        await wait(20);
        check('0.15 home-rows: a mounted useQuery\'s row marked stale on a watch-status change is refetched at once, counted', rowIds(h.resumeQuery().state.data) === 'e1' && h.client.fetched.length === 2 && appliedCount(h.w, 'home-rows') === 2, h.client.fetched.join());
    });
    test('home-rows', async check => {
        // Without the bug, nothing done: an answer saved already marked stale (Jellyfin fetches it anew itself), or the
        // home screen's fetch begun before the persister restored the cache (hydrate puts the saved answer on the query
        // being fetched, which goes on fetching: Jellyfin's answer replaces it).
        const runs = await Promise.all([
            homeRows(['home-rows'], { saved: watchingE1(), savedState: { isInvalidated: true }, resume: [] }),
            homeRows(['home-rows'], { saved: watchingE1(), loadFirst: true, resume: [] })
        ]);
        const [savedStale, underWay] = runs;
        check('0.15 home-rows: an answer saved marked stale: Jellyfin fetches it anew itself, not counted', await savedStale.row() === '' && savedStale.client.fetched.length === 1 && appliedCount(savedStale.w, 'home-rows') === 0);
        const q = underWay.resumeQuery();
        check('0.15 home-rows: a fetch under way as the cache is restored: the saved answer on it left alone', q.state.fetchStatus === 'fetching' && rowIds(q.state.data) === 'e1' && !q.state.isInvalidated, JSON.stringify(q.state));
        underWay.release();
        check('0.15 home-rows: ...Jellyfin\'s answer, one fetch, not counted', rowIds(await underWay.first) === '' && underWay.client.fetched.length === 1 && appliedCount(underWay.w, 'home-rows') === 0);
        check('0.15 home-rows: ...and cached from then on', await underWay.row() === '' && underWay.client.fetched.length === 1);
    });
    test('home-rows', async check => {
        // Checking an answer saved before the page loaded. Jellyfin would have shown it (younger than the row's staleTime
        // as it loads it) and it turns out out of date: the bug (and repaired, counted, as when on). The same answer:
        // nothing told. Jellyfin's own staleTime (0) making it stale: a clean pass, not counted. Past its minute (Jellyfin
        // fetches it anew anyway): nothing told.
        const variants = {
            'out of date': { resume: [] },
            'unchanged': {},
            'own staleTime': { resume: [], extra: { staleTime: 0 } },
            'past its minute': { resume: [], savedAgo: 70000 }
        };
        const names = Object.keys(variants);
        const runs = await Promise.all(names.map(n => homeRows('f=&c=home-rows', { saved: watchingE1(), resume: variants[n].resume, savedAgo: variants[n].savedAgo })));
        const shown = [];
        for (const [i, h] of runs.entries()) { shown.push(await h.row(variants[names[i]].extra)); }
        await wait(20);
        const told = runs.map(h => checksOf(h)), counted = runs.map(h => appliedCount(h.w, 'home-rows'));
        const by = name => names.indexOf(name), detail = told.join(' / ') + ' ' + counted.join();
        check('0.15 home-rows check: a restored answer Jellyfin would have shown, out of date, is the bug (repaired, counted)', told[by('out of date')] === 'home-rows:bug' && shown[by('out of date')] === '' && counted[by('out of date')] === 1, detail);
        check('0.15 home-rows check: ...the same answer: nothing told, not counted', told[by('unchanged')] === '' && counted[by('unchanged')] === 0, detail);
        check('0.15 home-rows check: Jellyfin\'s own staleTime making it stale: a clean pass, not counted', told[by('own staleTime')] === 'home-rows:clean' && shown[by('own staleTime')] === '' && counted[by('own staleTime')] === 0, detail);
        check('0.15 home-rows check: an answer past its minute: nothing told, not counted', told[by('past its minute')] === '' && shown[by('past its minute')] === '' && counted[by('past its minute')] === 0, detail);
    });
    test('home-rows', async check => {
        const h = await homeRows('f=&w=home-rows', { saved: watchingE1(), resume: [] });
        check('0.15 home-rows watch: a restored answer is left as Jellyfin has it: shown, nothing reported, still watching', await h.row() === 'e1' && !h.posts.length && modeOf(h.w, 'home-rows') === 'watch' && !h.resumeQuery().state.isInvalidated);
    });
    test('home-rows', async check => {
        const h = await homeRows('f=&c=home-rows');
        await h.row();
        h.userData(finished);
        await wait(JUDGED);
        check('0.15 home-rows check: a watch-status change that leaves the rows cached is the bug', checks(h.posts).includes('home-rows:bug') && h.handlers.length === 1, checksOf(h));
        h.userData([{ ItemId: 'e1', Played: false, PlaybackPositionTicks: 0 }]); // another change before the home screen fetched the rows this fix marked stale
        await wait(JUDGED);
        check('0.15 home-rows check: rows this fix marked stale aren\'t taken for Jellyfin\'s doing (no clean pass)', !checks(h.posts).includes('home-rows:clean'), checksOf(h));
    });
    test('home-rows', async check => {
        // A Jellyfin that marks the rows stale itself as it hears the change: its handler running after this script's,
        // or before it (bug review: the order handlers subscribed in isn't fixed).
        const runs = await Promise.all([homeRows('f=&c=home-rows'), homeRows('f=&c=home-rows')]);
        for (const [i, h] of runs.entries()) {
            await h.row();
            h.userData(finished, { also: ['User', 'u1', 'ResumeItems'], jellyfinFirst: i === 1 });
        }
        await wait(JUDGED);
        check('0.15 home-rows check: Jellyfin marking the rows stale itself is a clean pass', runs.every(h => checks(h.posts).includes('home-rows:clean') && !checks(h.posts).includes('home-rows:bug')), runs.map(h => checksOf(h)).join(' / '));
    });
    test('home-rows', async check => {
        // The favourite button marks ['User', id, 'Items'] stale itself (emby-ratingbutton.js) and the server's message
        // changes no watch state: not a watch-status change (bug review).
        const fave = async query => {
            const h = await homeRows(query);
            await h.row();
            await h.client.invalidateQueries({ queryKey: ['User', 'u1', 'Items'] });
            h.userData(favourite);
            await wait(JUDGED);
            return h;
        };
        const runs = await Promise.all([fave('f=&c=home-rows'), fave('f=&w=home-rows')]);
        const [checked, watched] = runs;
        check('0.15 home-rows check: a favourite isn\'t judged: nothing told', !checks(checked.posts).length, checksOf(checked));
        check('0.15 home-rows watch: ...nor reported, and the fix stays off', !watched.posts.length && modeOf(watched.w, 'home-rows') === 'watch', checksOf(watched));
        checked.server.resume = [];
        checked.tick(5000);
        check('0.15 home-rows check: ...the rows still marked stale as when on', await checked.row() === '' && checked.client.fetched.length === 2, checked.client.fetched.join());
    });
    test('home-rows', async check => {
        // Rows Jellyfin marked stale before the change for another reason: the image editor marks every query stale
        // (invalidateQueries(['User', id]): no filter in TanStack Query 5), saving the home screen settings every query
        // of the user's. That says nothing about watch-status changes (bug review). Nor does a row older than Jellyfin's
        // minute (it is fetched anew anyway), or an item nothing knew the watch state of.
        const before = async how => {
            const h = await homeRows('f=&c=home-rows');
            await h.row();
            if (how === 'image') { await h.client.invalidateQueries(['User', 'u1']); }
            if (how === 'settings') { await h.client.invalidateQueries({ queryKey: ['User', 'u1'] }); }
            h.tick(how === 'old' ? 70000 : 5000);
            h.userData(how === 'unknown' ? [{ ItemId: 'x9', Played: true, PlaybackPositionTicks: 0 }] : finished);
            await wait(JUDGED);
            return h;
        };
        const runs = await Promise.all(['image', 'settings', 'old', 'unknown'].map(before));
        check('0.15 home-rows check: rows already marked stale, a row past its minute, an unknown item: nothing told (no clean pass)', runs.every(h => !checks(h.posts).length), runs.map(h => checksOf(h)).join(' / '));
    });
    test('home-rows', async check => {
        // Jellyfin setting the rows' staleTime itself, read from the query's options as its fetch begins: a clean pass;
        // with a staleTime that serves the answer as long as the minute would, a watch-status change is judged by it.
        const [own, long] = await Promise.all([homeRows('f=&c=home-rows'), homeRows('f=&c=home-rows')]);
        await Promise.all([(async () => {
            await own.row({ staleTime: 0 });
            await wait(20);
            check('0.15 home-rows check: Jellyfin setting the rows\' staleTime itself is a clean pass', checks(own.posts).includes('home-rows:clean'), checksOf(own));
            own.userData(finished);
            await wait(JUDGED);
            check('0.15 home-rows check: ...rows always fetched anew aren\'t judged on a watch-status change (no bug)', !checks(own.posts).includes('home-rows:bug'), checksOf(own));
        })(), (async () => {
            await long.row({ staleTime: 300000 });
            long.tick(90000); // past jellyfin-web's minute, inside the row's own five
            long.userData(finished);
            await wait(JUDGED);
            check('0.15 home-rows check: a row Jellyfin keeps five minutes, left cached by a watch-status change after one: the bug', checks(long.posts).includes('home-rows:bug'), checksOf(long));
        })()]);
    });
    test('home-rows', async check => {
        const h = await homeRows('f=&w=home-rows');
        await h.row();
        h.server.resume = [];
        h.tick(5000);
        check('0.15 home-rows watch: off until the bug shows: Jellyfin\'s cache is used', await h.row() === 'e1');
        h.userData(finished);
        await wait(JUDGED);
        h.tick(5000);
        check('0.15 home-rows watch: the bug seen (reported), the fix is back: fetched fresh', checks(h.posts).includes('home-rows:bug') && modeOf(h.w, 'home-rows') === 'fix' && await h.row() === '', checksOf(h));
    });
    test('home-rows', async check => {
        // Every home row of the user cached (Recently Added once per library), with another query of theirs and another
        // user's row: TanStack Query goes through its whole cache for each invalidateQueries call (and again to refetch).
        const h = await homeRows(['home-rows']);
        const rows = [['User', 'u1', 'ResumeItems', { limit: 12 }], ['User', 'u1', 'NextUp', { limit: 24 }], ['User', 'u1', 'LatestMedia', { parentId: 'films' }], ['User', 'u1', 'LatestMedia', { parentId: 'shows' }]];
        const others = [['User', 'u1', 'Views'], ['User', 'u2', 'ResumeItems', { limit: 12 }]];
        for (const queryKey of rows.concat(others)) { await h.client.fetchQuery({ queryKey, queryFn: () => Promise.resolve({ Items: [{ Id: 'x' }] }) }); }
        await h.statusChanged();
        const stale = queryKey => h.client.getQueryCache().find({ queryKey }).state.isInvalidated;
        check('0.15 home-rows: a watch-status change marks the user\'s rows stale in one call, after Jellyfin\'s own', h.client.invalidations.length === 2 && rows.every(stale), JSON.stringify(h.client.invalidations.map(f => f.queryKey)));
        check('0.15 home-rows: ...and nothing else', !others.some(stale));
    });
    test('home-rows', async check => {
        // jellyfin-web master (jellyfin-web #8862) loads the rows with queryClient.query, which doesn't go through
        // fetchQuery: the rows are marked stale in the cache, whichever loads them.
        const h = await homeRows(['home-rows'], { via: 'query' });
        await h.row();
        h.server.resume = [];
        await h.statusChanged();
        h.tick(10000);
        check('home-rows: through query: refreshed within the minute, the finished episode gone', await h.row() === '' && h.client.fetched.length === 2, h.client.fetched.join());
        await wait(20);
        check('home-rows: ...counted', appliedCount(h.w, 'home-rows') === 1);
        const saved = await homeRows(['home-rows'], { via: 'query', saved: watchingE1(), resume: [] });
        check('home-rows: through query: the first load after a reload doesn\'t trust the saved answer', await saved.row() === '' && saved.client.fetched.length === 1);
        await wait(20);
        check('home-rows: ...counted', appliedCount(saved.w, 'home-rows') === 1);
    });
    test('home-rows', async check => {
        // query() with select answers with what select made of the data: what the row shows is told from the cache.
        const runs = await Promise.all([homeRows(['home-rows'], { via: 'query', saved: watchingE1() }), homeRows(['home-rows'], { via: 'query', saved: watchingE1(), resume: [] })]);
        const [same, changed] = runs;
        const ids = d => d.Items.map(i => i.Id);
        for (const h of runs) {
            await h.client.query({ queryKey: RESUME, queryFn: () => Promise.resolve({ Items: h.server.resume.slice() }), select: ids });
        }
        await wait(20);
        check('home-rows: query with select: an answer that changed nothing isn\'t counted, one that did is', !appliedCount(same.w, 'home-rows') && appliedCount(changed.w, 'home-rows') === 1, JSON.stringify(runs.map(h => h.w.__webClientFixes.applied)));
    });
    test('home-rows', async check => {
        // TanStack Query's next major drops fetchQuery: a client with query only is still found and hooked.
        const h = await homeRows(['home-rows'], { queryOnly: true });
        check('home-rows: a client without fetchQuery: found, its events listened to', h.client.fetchQuery === undefined && h.client.getQueryCache().listeners.size === 1);
        await h.row();
        h.server.resume = [];
        await h.statusChanged();
        h.tick(10000);
        check('home-rows: ...and the rows refreshed after a watch-status change', await h.row() === '' && h.client.fetched.length === 2, h.client.fetched.join());
    });

    test('home-rows', async check => {
        // Checking a restored row: a watch-status change heard after the page loaded, which this Jellyfin handles itself
        // (it marks the rows stale too), before the row loads. Its answer may have been right when restored, so the
        // fetch showing something else doesn't tell the restore's bug (bug review: it was reported as one).
        const h = await homeRows('f=&c=home-rows', { saved: watchingE1() });
        h.tick(3000);
        h.server.resume = [];
        h.userData(finished, { also: ['User', 'u1', 'ResumeItems'] });
        await wait(JUDGED);
        h.tick(2000);
        check('0.15 home-rows check: a restored row loaded after a watch-status change: fetched anew', await h.row() === '' && h.client.fetched.length === 1);
        await wait(20);
        check('0.15 home-rows check: ...not told as the restore\'s bug', !checks(h.posts).includes('home-rows:bug'), checksOf(h));
    });
    test('home-rows', async check => {
        // Saved before the device's clock was set back 30 s: stamped later than now, which Jellyfin counts fresh until
        // the clock catches up (bug review: only answers from before the page loaded were marked stale).
        const runs = await Promise.all([homeRows(['home-rows'], { saved: watchingE1(), savedAgo: -30000, resume: [] }), homeRows([], { saved: watchingE1(), savedAgo: -30000, resume: [] })]);
        const [on, off] = runs;
        check('0.15 home-rows: an answer stamped later than now is marked stale as it is restored', on.resumeQuery().state.isInvalidated === true && !on.client.fetched.length);
        check('0.15 home-rows: ...fetched anew on the first load', await on.row() === '' && on.client.fetched.length === 1);
        await wait(20);
        check('0.15 home-rows: ...counted', appliedCount(on.w, 'home-rows') === 1);
        check('0.15 home-rows: off: it is shown (the bug)', await off.row() === 'e1' && !off.client.fetched.length);
    });
    test('home-rows', async check => {
        // The cache cleared (signing out, a language change) while a watch-status change is judged: the rows' queries,
        // gone, still hold the answers they had, which says nothing about Jellyfin (bug review: taken for the bug, and
        // while watching that turned the fix back on).
        const runs = await Promise.all([homeRows('f=&c=home-rows'), homeRows('f=&w=home-rows')]);
        for (const h of runs) {
            await h.row();
            h.userData(finished);
            h.client.clear();
        }
        await wait(JUDGED);
        const [checked, watched] = runs;
        check('0.15 home-rows check: rows gone from the cache by the judgement: nothing told', !checks(checked.posts).length, checksOf(checked));
        check('0.15 home-rows watch: ...nor reported, and the fix stays off', !watched.posts.length && modeOf(watched.w, 'home-rows') === 'watch', checksOf(watched));
    });
    test('home-rows', async check => {
        // A Jellyfin whose client sets no staleTime: TanStack Query counts every answer stale at once, so the rows are
        // fetched anew on every load (bug review: taken for a minute's).
        const noStaleTime = { staleTime: undefined };
        const runs = await Promise.all([homeRows('f=&c=home-rows', { queries: noStaleTime }), homeRows(['home-rows'], { queries: noStaleTime })]);
        const [checked, on] = runs;
        await checked.row();
        checked.userData(finished);
        await wait(JUDGED);
        check('0.15 home-rows check: rows Jellyfin fetches anew every time aren\'t judged: no bug', !checks(checked.posts).includes('home-rows:bug'), checksOf(checked));
        await on.row();
        on.server.resume = [];
        await on.statusChanged();
        check('0.15 home-rows: ...and their fetch after this fix marks them stale isn\'t counted as stepping in', await on.row() === '' && on.client.fetched.length === 2, on.client.fetched.join());
        await wait(20);
        check('0.15 home-rows: ...not counted', appliedCount(on.w, 'home-rows') === 0);
    });
    test('home-rows', async check => {
        // A cached row whose Items isn't a list: marking the rows stale runs inside Jellyfin's own invalidateQueries
        // call, which must still return (bug review: what the row showed was read as a list, and threw).
        const h = await homeRows(['home-rows']);
        await h.client.fetchQuery({ queryKey: RESUME, queryFn: () => Promise.resolve({ Items: { e1: {} } }) });
        let threw = null;
        try {
            await h.statusChanged();
        } catch (e) {
            threw = e;
        }
        check('0.15 home-rows: an answer whose Items isn\'t a list: Jellyfin\'s invalidateQueries returns, the row marked stale', !threw && h.resumeQuery().state.isInvalidated === true, String(threw));
    });

    // ================================================================ shuffle-order (#8617)
    // The library Shuffle button with a filter on: play({ items: <the view, in order>, autoplay, queryOptions: { SortBy:
    // ['Random'] } }), no shuffle: true. playbackManager is found when jellyfin-web subscribes to its events.
    const viewItems = n => Array.from({ length: n }, (_, i) => ({ Id: 'm' + i, Type: 'Movie', IsFolder: false }));
    const filteredShuffle = (items, extra = {}) => Object.assign({ items, autoplay: true, queryOptions: { ParentId: 'lib', Filters: 'IsUnplayed', SortBy: ['Random'] } }, extra);
    test('shuffle-order', async check => {
        const ev = jellyfinEvents(), origOn = ev.on;
        const { w, posts } = await setup(['shuffle-order'], { events: ev });
        const pm = fakePm();
        w.Events.on(pm, 'playbackstart', () => {}); // a library page or the header subscribing
        check('0.15 shuffle: playbackManager found through Events.on, and Events.on given back', pm.play.__wcfShuffle === true && w.Events.on === origOn);
        check('0.15 shuffle: a browser: nothing left waiting for the Android app\'s window.NavigationHelper', Object.getOwnPropertyDescriptor(w, 'NavigationHelper') === undefined);
        const items = viewItems(20);
        pm.play(filteredShuffle(items));
        const played = pm.plays[0];
        check('0.15 shuffle: a filtered view\'s queue is shuffled: same items, another order, from the first', played.items.length === 20 && played.items.map(i => i.Id).sort().join() === items.map(i => i.Id).sort().join() && played.items.map(i => i.Id).join() !== items.map(i => i.Id).join() && played.startIndex === 0);
        check('0.15 shuffle: the view\'s own array is left as it was', items.map(i => i.Id).join() === viewItems(20).map(i => i.Id).join());
        check('0.15 shuffle: counted', appliedCount(w, 'shuffle-order') === 1 && /shuffled 20 items/.test(logDetail(w, 0)));
        pm.play(filteredShuffle(items, { shuffle: true }));
        pm.play({ items, autoplay: true });
        pm.play(filteredShuffle(viewItems(5).map(i => Object.assign(i, { Type: 'Series', IsFolder: true }))));
        check('0.15 shuffle: left alone: already shuffling, no random sort, folders', pm.plays[1].items === items && pm.plays[2].items === items && pm.plays[3].items[0].Id === 'm0' && appliedCount(w, 'shuffle-order') === 1);
        await wait(20);
        check('0.15 shuffle: nothing told the server beyond the count while simply on', !checks(posts).length);
    });
    test('shuffle-order', async check => {
        const pm = fakePm();
        const { w } = await setup(['shuffle-order'], { app: pm });
        await wait(20);
        check('0.15 shuffle: the Android app\'s playbackManager is used too', pm.play.__wcfShuffle === true);
    });
    test('shuffle-order', async check => {
        const ev = jellyfinEvents();
        const { w, posts } = await setup('f=&c=shuffle-order', { events: ev });
        const pm = fakePm();
        w.Events.on(pm, 'playbackstart', () => {});
        pm.play(filteredShuffle(viewItems(10)));
        pm.play(filteredShuffle(viewItems(10), { shuffle: true }));
        await wait(20);
        check('0.15 shuffle check: the view-order call is the bug, a random-sorted queue asking for shuffle a clean pass', checks(posts).includes('shuffle-order:bug') && checks(posts).includes('shuffle-order:clean'), checks(posts).join());
    });
    test('shuffle-order', async check => {
        const ev = jellyfinEvents();
        const { w } = await setup([], { events: ev });
        const pm = fakePm();
        w.Events.on(pm, 'playbackstart', () => {});
        const items = viewItems(10);
        pm.play(filteredShuffle(items));
        check('0.15 shuffle: off: the view order goes through (the bug the fix is for)', pm.plays[0].items === items && !pm.play.__wcfShuffle);
    });
    test('shuffle-order', async check => {
        // Play All in a filtered view the user sorted by Random (PlayAllButton.tsx): the same call with the view's
        // SortOrder. It plays the (random) order shown: neither shuffled again nor taken for the bug (bug review).
        const ev = jellyfinEvents();
        const { w, posts } = await setup('f=&w=shuffle-order', { events: ev });
        const pm = fakePm();
        w.Events.on(pm, 'playbackstart', () => {});
        const items = viewItems(10);
        pm.play({ items, autoplay: true, queryOptions: { ParentId: 'lib', Filters: 'IsUnplayed', SortBy: ['Random'], SortOrder: ['Ascending'] } });
        await wait(20);
        check('0.15 shuffle: Play All in a Random-sorted view: the order shown, not reported as the bug', pm.plays[0].items === items && !checks(posts).length && modeOf(w, 'shuffle-order') === 'watch', checks(posts).join());
        pm.play(filteredShuffle(items));
        await wait(20);
        check('0.15 shuffle watch: ...while Shuffle\'s call still is (and the fix is back on)', checks(posts).join() === 'shuffle-order:bug' && modeOf(w, 'shuffle-order') === 'fix', checks(posts).join());
    });
    test('shuffle-order', async check => {
        // Two fixes in one playbackManager method run in turn, the one hooked last first, as stacked wrappers would: in
        // the Android app, a Shuffle's play goes through shuffle-order (hooked after stale-player), whose shuffled queue
        // then goes through stale-player, which clears the leftover before it plays.
        const pm = buggyPm();
        const { w } = await setup(['stale-player', 'shuffle-order'], { app: pm });
        await wait(300);
        pm.play(filteredShuffle(viewItems(3)));
        const order = w.__webClientFixes.log.map(e => e.fix).join();
        check('shuffle with stale-player: the fix hooked last steps in first (the queue shuffled, then the leftover cleared before it plays)',
            order === 'shuffle-order,stale-player' && pm.plays.length === 1 && pm.plays[0].items.length === 3 && !pm.swallowed, order);
    });

    // ================================================================ repeat-mode (#6908, #8595)
    // jellyfin-web 12.4's playbackManager and its queue (jellyfinPlayback): a play starts its item in its player (its
    // stream set on the player, then the player's play), then hands its items to the queue's setPlaylist, which gives
    // new items their PlaylistItemIds and sets RepeatNone (opts.keeps: a Jellyfin that keeps the mode); then that player
    // is made current and the start announced (playbackstart: startedWith, the mode then), its stream marked started.
    // The players: Jellyfin's audio and video players, and another plugin's (other: the audio player's body under
    // another id), which takes the songs while other.takes is set.
    const tracks = (...ids) => ids.map(songItem);
    // A page with an album of four queued and playing in Jellyfin's audio player (opts.queue: other items; opts.other:
    // in the other plugin's player; opts.idle: nothing played, the queue set and no player current), Repeat as given.
    const repeatPage = async (fixes, mode, opts = {}) => {
        let other = null;
        const t = await jellyfinPlayback(fixes, {
            pm: { intros: opts.intros },
            players: p => {
                other = Object.assign(p.another('otherplayer'), { takes: !!opts.other });
                other.canPlayItem = () => other.takes;
                return [other, p.audio, p.video];
            },
            made: pm => {
                if (opts.keeps) {
                    const queue = pm._playQueueManager, setPlaylist = queue.setPlaylist;
                    queue.setPlaylist = function () { const kept = this.getRepeatMode(); setPlaylist.apply(this, arguments); this._repeatMode = kept; };
                }
            }
        });
        t.other = other;
        t.w.Events.on(t.pm, 'playbackstart', () => { t.startedWith = t.pm.getRepeatMode(); });
        if (opts.idle) {
            t.pm._playQueueManager.setPlaylist(tracks('a', 'b', 'c', 'd'));
            t.pm._playQueueManager.setRepeatMode(mode);
        } else {
            t.pm.play({ items: opts.queue || tracks('a', 'b', 'c', 'd') });
            await t.started(0);
            t.pm.setRepeatMode(mode);
        }
        return t;
    };
    // A play of items (from the server: new objects), from the third: during(pm) while it loads (its stream on its
    // player), then its start; o.fail: the server refusing its PlaybackInfo, so that it fails before the queue is
    // replaced (and Jellyfin lets the current player go); o.other: it goes to the other plugin's player; o.version: of
    // another version of the item (its stream holds a copy).
    const replay = async (t, items, during, o = {}) => {
        const before = t.starts();
        t.other.takes = !!o.other;
        t.atPlay = during ? () => during(t.pm) : null;
        if (o.fail) { t.pm.hold('playbackInfo'); }
        t.pm.play(Object.assign({ items, startIndex: Math.min(2, items.length - 1) }, o.version ? { mediaSourceId: 'version2' } : {})).catch(() => {});
        if (o.fail) {
            await until(() => t.pm.held('playbackInfo'));
            t.pm.unhold('playbackInfo');
            t.pm.release('playbackInfo', new Error('stopped'));
            await wait(20);
        } else {
            await t.started(before);
        }
    };
    const firstEntry = t => t.pm._playQueueManager.getPlaylist()[0].PlaylistItemId;
    test('repeat-mode', async check => {
        const t = await repeatPage(['repeat-mode'], 'RepeatAll'), { w, pm } = t;
        check('repeat-mode: the queue\'s setPlaylist stepped into', pm._playQueueManager.setPlaylist.__wcfRepeat === true);
        let loading = null;
        const entry = firstEntry(t);
        await replay(t, tracks('a', 'b', 'c', 'd'), p => { loading = p.getRepeatMode(); });
        check('repeat-mode: while the play loads, the mode is as it was', loading === 'RepeatAll');
        check('repeat-mode: the queued album played again from track 3 keeps Repeat all', pm.getRepeatMode() === 'RepeatAll' && firstEntry(t) !== entry, pm.getRepeatMode());
        check('repeat-mode: the start is reported with Repeat all already back', t.startedWith === 'RepeatAll', t.startedWith);
        check('repeat-mode: counted', appliedCount(w, 'repeat-mode') === 1 && logDetail(w, 0) === 'put back RepeatAll', logDetail(w, 0));
        pm.setRepeatMode('RepeatOne');
        await replay(t, tracks('a', 'b', 'c', 'd'));
        check('repeat-mode: Repeat one too', pm.getRepeatMode() === 'RepeatOne' && appliedCount(w, 'repeat-mode') === 2);
        await replay(t, tracks('d', 'b'));
        check('repeat-mode: a play of other items starts with Repeat off, as Jellyfin has it', pm.getRepeatMode() === 'RepeatNone' && appliedCount(w, 'repeat-mode') === 2);
        await replay(t, tracks('a', 'b', 'c', 'd'));
        pm.setRepeatMode('RepeatAll');
        await replay(t, tracks('b', 'a', 'c', 'd'));
        check('repeat-mode: the same items in another order are other items', pm.getRepeatMode() === 'RepeatNone' && appliedCount(w, 'repeat-mode') === 2);
    });
    test('repeat-mode', async check => {
        const t = await repeatPage(['repeat-mode'], 'RepeatAll'), { w, pm } = t;
        await replay(t, tracks('a', 'b', 'c', 'd'), p => p.setRepeatMode('RepeatOne'));
        check('repeat-mode: Repeat changed while the play loads: the change is kept', pm.getRepeatMode() === 'RepeatOne', pm.getRepeatMode());
        await replay(t, tracks('a', 'b', 'c', 'd'), p => p.setRepeatMode('RepeatNone'));
        check('repeat-mode: ...Repeat turned off while it loads stays off', pm.getRepeatMode() === 'RepeatNone' && appliedCount(w, 'repeat-mode') === 1);
        pm.setRepeatMode('RepeatAll');
        await replay(t, tracks('a', 'b', 'c', 'd'), null, { fail: true });
        check('repeat-mode: a play that failed before replacing the queue: left alone', pm.getRepeatMode() === 'RepeatAll' && appliedCount(w, 'repeat-mode') === 1 && !w.__webClientFixes.failed.length, w.__webClientFixes.failed.join());
    });
    test('repeat-mode', async check => {
        // Another device's player isn't one the fake's list takes: here Jellyfin's audio player plays, and
        // playbackManager names a remote player as its current one while the queue is replaced.
        const remote = { name: 'Chromecast', id: 'chromecast', isLocalPlayer: false };
        for (const [label, opts] of [['another plugin\'s player', { other: true }], ['a remote player', { remote }], ['no player', { idle: true }]]) {
            const t = await repeatPage(['repeat-mode'], 'RepeatAll', opts), { w, pm } = t;
            const current = pm.getCurrentPlayer;
            await replay(t, tracks('a', 'b', 'c', 'd'), opts.remote && (() => { pm.getCurrentPlayer = () => remote; }), { other: opts.other });
            pm.getCurrentPlayer = current;
            check('repeat-mode: ' + label + ' current: left alone', pm.getRepeatMode() === 'RepeatNone' && appliedCount(w, 'repeat-mode') === 0 && !w.__webClientFixes.failed.length, w.__webClientFixes.failed.join());
        }
    });
    test('repeat-mode', async check => {
        const t = await repeatPage('f=&c=repeat-mode', 'RepeatAll'), { pm, posts } = t;
        await replay(t, tracks('a', 'b', 'c', 'd'));
        await wait(20);
        check('repeat-mode check: the mode turned off is the bug, and put back', checks(posts).join() === 'repeat-mode:bug' && pm.getRepeatMode() === 'RepeatAll', checks(posts).join());
        // A play that fails before the queue is replaced leaves no player current (Jellyfin cancels what played), so
        // the items are played once more before the play that tells.
        const kept = await repeatPage('f=&c=repeat-mode', 'RepeatAll', { keeps: true });
        await replay(kept, tracks('d', 'b'));
        await replay(kept, tracks('d', 'b'), null, { fail: true });
        await replay(kept, tracks('d', 'b'));
        await wait(20);
        check('repeat-mode check: no clean pass for other items, nor a play that didn\'t replace the queue', !checks(kept.posts).length, checks(kept.posts).join());
        await replay(kept, tracks('d', 'b'));
        await wait(20);
        check('repeat-mode check: the queue replaced with the same items, the mode kept: a clean pass', checks(kept.posts).join() === 'repeat-mode:clean' && kept.pm.getRepeatMode() === 'RepeatAll', checks(kept.posts).join());
    });
    test('repeat-mode', async check => {
        const t = await repeatPage('f=&w=repeat-mode', 'RepeatAll'), { w, pm, posts } = t;
        await replay(t, tracks('a', 'b', 'c', 'd'));
        await wait(20);
        check('repeat-mode watch: the bug reported, and the fix back on: the mode put back', checks(posts).join() === 'repeat-mode:bug' && pm.getRepeatMode() === 'RepeatAll' && modeOf(w, 'repeat-mode') === 'fix' && appliedCount(w, 'repeat-mode') === 1, checks(posts).join());
        const quiet = await repeatPage('f=&w=repeat-mode', 'RepeatAll');
        await replay(quiet, tracks('d', 'b'));
        await wait(20);
        check('repeat-mode watch: a play of other items: nothing reported, still watching', !checks(quiet.posts).length && modeOf(quiet.w, 'repeat-mode') === 'watch');
    });
    test('repeat-mode', async check => {
        // Review round 1: the queue's player is Jellyfin's, the play's another plugin's (DogEar's, for an audiobook's
        // file in a playlist): the player current at setPlaylist is still the old one (onPlaybackStarted makes the new
        // one current after it, playbackmanager.js 3366).
        const t = await repeatPage(['repeat-mode'], 'RepeatAll'), { w, pm } = t;
        await replay(t, tracks('a', 'b', 'c', 'd'), null, { other: true });
        check('repeat-mode: the queued items played again in another plugin\'s player: left alone', pm.getRepeatMode() === 'RepeatNone' && pm.getCurrentPlayer().id === 'otherplayer' && appliedCount(w, 'repeat-mode') === 0, pm.getRepeatMode());
        await replay(t, tracks('a', 'b', 'c', 'd'));
        pm.setRepeatMode('RepeatAll');
        await replay(t, tracks('a', 'b', 'c', 'd'));
        check('repeat-mode: ...then in Jellyfin\'s player again: kept', pm.getRepeatMode() === 'RepeatAll' && pm.getCurrentPlayer() === t.audio && appliedCount(w, 'repeat-mode') === 1, pm.getRepeatMode());
    });
    test('repeat-mode', async check => {
        // Fix round 1: a stream another plugin's player never started (a start that hung) is for other items: it says
        // nothing of this play. And a reload made while the item opens (a seek, an audio change: setSrcIntoPlayer puts
        // it on the player, playbackmanager.js 1806) is this play's stream in Jellyfin's player.
        const t = await repeatPage(['repeat-mode'], 'RepeatAll'), { w, pm, audio, other } = t;
        other.streamInfo = { item: { Id: 'book1' }, resetSubtitleOffset: true };
        await replay(t, tracks('a', 'b', 'c', 'd'));
        check('repeat-mode: another plugin\'s player holding a stream of other items that never started: kept', pm.getRepeatMode() === 'RepeatAll' && appliedCount(w, 'repeat-mode') === 1, pm.getRepeatMode());
        // changeStream's reload holds the item the player plays (currentItem: its stream's item, playbackmanager.js
        // 742-743, 1763)
        await replay(t, tracks('a', 'b', 'c', 'd'), () => { audio.streamInfo = Object.assign({}, audio.streamInfo, { resetSubtitleOffset: false }); });
        check('repeat-mode: a reload made while the item opens: kept', pm.getRepeatMode() === 'RepeatAll' && appliedCount(w, 'repeat-mode') === 2, pm.getRepeatMode());
        // Final round: such a stream of one of the items again (an audiobook's file in the playlist, its start hung
        // earlier) is still not this play's, whose stream holds the play's own item object (getItemOfMediaSource,
        // playbackmanager.js 2988-2991).
        other.streamInfo = { item: songItem('b'), resetSubtitleOffset: true };
        await replay(t, tracks('a', 'b', 'c', 'd'));
        check('repeat-mode: another plugin\'s player holding a hung stream of one of the items: kept', pm.getRepeatMode() === 'RepeatAll' && appliedCount(w, 'repeat-mode') === 3, pm.getRepeatMode());
        // Round 5: a play of another version of its item (mediaSourceId), into another plugin's player: left alone.
        // What the check needs built, each part asserted below:
        // - the stream that play makes holds a copy of the item, not the item (the other player asks the server about
        //   a song, as DogEar's does: without that a song gets no copy);
        // - Jellyfin's video player holds a stream that never started, of the very item the play starts with (the
        //   video player because it isn't current: a stop empties the current one).
        // So the fix has to know the copy for this play's stream, and must not take the hung one for it.
        const played = tracks('a', 'b', 'c', 'd');
        t.video.streamInfo = { item: played[2], resetSubtitleOffset: true }; // the very item the play starts with
        other.useServerPlaybackInfoForAudio = true;
        let hung = false;
        await replay(t, played, () => { hung = !!t.video.streamInfo && !t.video.streamInfo.started; }, { other: true, version: true });
        check('repeat-mode: a play of an item with versions into another plugin\'s player: left alone', pm.getRepeatMode() === 'RepeatNone' && appliedCount(w, 'repeat-mode') === 3 &&
            hung && other.streamInfo.item !== played[2] && other.streamInfo.item.Id === 'c', `${pm.getRepeatMode()} ${hung} ${other.streamInfo.item === played[2]}`);
        // The same in Jellyfin's own player (a film's other version: its stream holds a copy too): kept.
        const films = await repeatPage(['repeat-mode'], 'RepeatAll', { queue: [filmItem('movie')] }), film = filmItem('movie');
        await replay(films, [film], null, { version: true });
        check('repeat-mode: a play of an item with versions in Jellyfin\'s own player: kept', films.pm.getRepeatMode() === 'RepeatAll' && appliedCount(films.w, 'repeat-mode') === 1 && films.video.streamInfo.item !== film,
            `${films.pm.getRepeatMode()} ${films.video.streamInfo.item === film}`);
    });
    test('repeat-mode', async check => {
        // Round 6: a movie queued after its pre-roll (cinema mode), played again: the stream starts with the intro, which
        // has no playOptions (playbackmanager.js 2353, 2362, 1743).
        const intros = () => [filmItem('preroll')];
        const t = await repeatPage(['repeat-mode'], 'RepeatAll', { queue: [filmItem('movie')], intros }), { w, pm } = t;
        const queued = pm._playQueueManager.getPlaylist().map(i => i.Id).join();
        const before = t.starts();
        pm.play({ items: [filmItem('movie')] });
        await t.started(before);
        check('repeat-mode: the movie played again after its intro: Repeat kept', queued === 'preroll,movie' && pm.getRepeatMode() === 'RepeatAll' && appliedCount(w, 'repeat-mode') === 1, queued + ' ' + pm.getRepeatMode());
    });
    test('repeat-mode', async check => {
        // Review round 1: items with no Id (playTrailers' remote trailers: Name and Url) are not the same items. The
        // fake plays no item without an Id, so the queue is handed them as a play would: a film playing in Jellyfin's
        // video player, the queue holding trailers, the player given a trailer's stream, not started yet.
        const urls = (...names) => names.map(n => ({ Name: n, Url: 'https://example.org/' + n, MediaType: 'Video', Type: 'Trailer' }));
        const t = await repeatPage(['repeat-mode'], 'RepeatAll', { queue: [filmItem('film1')] }), { w, pm } = t;
        const queue = pm._playQueueManager, again = urls('y1', 'y2');
        queue._playlist = urls('x1', 'x2');
        t.video.streamInfo = { item: again[0], resetSubtitleOffset: true };
        queue.setPlaylist(again);
        check('repeat-mode: items with no Id: another list, Repeat off as Jellyfin has it', pm.getRepeatMode() === 'RepeatNone' && appliedCount(w, 'repeat-mode') === 0, pm.getRepeatMode());
    });
    test('repeat-mode', async check => {
        const t = await repeatPage([], 'RepeatAll'), { pm } = t;
        await replay(t, tracks('a', 'b', 'c', 'd'));
        check('repeat-mode: off: the queued album played again turns Repeat off (the bug the fix is for)', pm.getRepeatMode() === 'RepeatNone' && !pm._playQueueManager.setPlaylist.__wcfRepeat);
    });

    // ================================================================ library-flash (#8489)
    // On the library page (libraryPage, in the shared helpers).
    test('library-flash', async check => {
        const p = await libraryPage(['library-flash']);
        check('0.19 library-flash: the query cache found from the React root; LibraryProvider\'s observer found, its getOptimisticResult hooked, the cache\'s build Jellyfin\'s',
            p.w.__webClientFixes.found.queryClient === true && p.observer().getOptimisticResult !== p.jellyfins.getOptimisticResult && p.client.getQueryCache().build === p.jellyfins.build);
        await p.go('X', 'movies');
        check('0.19 library-flash: a library entered with nothing saved: the spinner, then its items by name, nothing dropped', p.shows.join() === 'spinner,spinner,abcdef' && p.fetches.join() === 'X SortName' && appliedCount(p.w, 'library-flash') === 0, p.shows.join());
        await p.sort({ SortBy: ['DateCreated'] });
        check('0.19 library-flash: sorted by date added: fetched', p.shows.join() === 'spinner,fedcba' && p.fetches.join() === 'X DateCreated', p.shows.join());
        await p.go();
        await p.go('X', 'movies');
        check('0.19 library-flash: back from the home screen: the spinner, not its items by name, then by date added', p.shows.join() === 'spinner,fedcba', p.shows.join());
        check('0.19 library-flash: ...the answer by name dropped (counted once), its new fetch cancelled as the page moved on; the one by date added shown from the cache', appliedCount(p.w, 'library-flash') === 1 &&
            /^movies: dropped the items cached with the settings of the page before/.test(appliedDetails(p.w, 'library-flash')[0]) && p.fetches.join() === 'X SortName' && p.cancelled().join() === 'X SortName', `${p.fetches} ${p.cancelled()}`);
        await p.sort({ StartIndex: 100 });
        await p.sort({ StartIndex: 0 });
        check('0.19 library-flash: another page and back: the first page shown from the cache, nothing dropped', p.shows.join() === 'fedcba' && !p.fetches.length && appliedCount(p.w, 'library-flash') === 1, p.shows.join());
        await p.go('Y', 'movies');
        check('0.19 library-flash: a library with nothing saved: Jellyfin\'s defaults, left to Jellyfin', p.shows.join() === 'spinner,spinner,abcdef' && appliedCount(p.w, 'library-flash') === 1 && p.cancelled().join() === 'X SortName,Y DateCreated', `${p.shows} ${p.cancelled()}`);
        await p.go('X', 'movies');
        check('0.19 library-flash: from it to the library sorted by date added (by name cached no more): its spinner, then by date added', p.shows.join() === 'spinner,fedcba' && appliedCount(p.w, 'library-flash') === 1, p.shows.join());
        check('0.19 library-flash: on: nothing reported', !checks(p.posts).length);
    });
    test('library-flash', async check => {
        const p = await libraryPage([]);
        await backToSorted(p);
        check('0.19 library-flash: off: back to the library: its items by name first, then by date added (the bug the fix is for)', p.shows.join() === 'abcdef,fedcba' && !p.fetches.length, p.shows.join());
    });
    test('library-flash', async check => {
        // Checking: 12.4, and a Jellyfin that reads a view's saved settings in its first render.
        const [buggy, fixed] = await Promise.all([libraryPage('f=&c=library-flash'), libraryPage('f=&c=library-flash', { readsAtOnce: true })]);
        await Promise.all([backToSorted(buggy), backToSorted(fixed)]);
        check('0.19 library-flash check: 12.4: the bug, reported once, repaired as when on (the spinner first)', checksOf(buggy) === 'library-flash:bug' && buggy.shows.join() === 'spinner,fedcba' && appliedCount(buggy.w, 'library-flash') === 1, `${checks(buggy.posts)} ${buggy.shows}`);
        check('0.19 library-flash check: a Jellyfin that reads the saved settings at once: a clean pass, nothing dropped', checksOf(fixed) === 'library-flash:clean' && fixed.shows.join() === 'fedcba' && appliedCount(fixed.w, 'library-flash') === 0, `${checks(fixed.posts)} ${fixed.shows}`);
    });
    test('library-flash', async check => {
        const [buggy, fixed] = await Promise.all([libraryPage('f=&w=library-flash'), libraryPage('f=&w=library-flash', { readsAtOnce: true })]);
        await Promise.all([backToSorted(buggy), backToSorted(fixed)]);
        check('0.19 library-flash watch: 12.4: the flash left as Jellyfin shows it, the bug reported, the fix back on', buggy.shows.join() === 'abcdef,fedcba' && checksOf(buggy) === 'library-flash:bug' && modeOf(buggy.w, 'library-flash') === 'fix' && appliedCount(buggy.w, 'library-flash') === 0, `${buggy.shows} ${checks(buggy.posts)}`);
        await buggy.go();
        await buggy.go('X', 'movies');
        check('0.19 library-flash watch: ...and the next time repaired', buggy.shows.join() === 'spinner,fedcba' && appliedCount(buggy.w, 'library-flash') === 1, buggy.shows.join());
        check('0.19 library-flash watch: a Jellyfin without the bug: nothing reported, still watching', !fixed.posts.length && modeOf(fixed.w, 'library-flash') === 'watch' && fixed.shows.join() === 'fedcba');
    });
    test('library-flash', async check => {
        // A reload on the library (a new observer reads the saved settings at once), then an answer the persister
        // restores, then the library entered again from the home screen.
        const p = await libraryPage('f=&c=library-flash', { saved: { 'movies - X': byDate }, start: ['X', 'movies'] });
        check('0.19 library-flash check: a reload on the library: its saved settings at once, nothing told or dropped', p.last() === 'fedcba' && !checks(p.posts).length && appliedCount(p.w, 'library-flash') === 0, `${p.shows} ${checks(p.posts)}`);
        await p.go();
        p.restore('X', 'movies', viewDefaults(), LIBRARY_ITEMS, 30000);
        check('0.19 library-flash: an answer by name restored as the page loads (hydrate) is not dropped as it is restored', p.cached('X', 'movies', viewDefaults()) && p.cached('X', 'movies', viewDefaults()).state.data && appliedCount(p.w, 'library-flash') === 0);
        await p.go('X', 'movies');
        check('0.19 library-flash: ...but as the library is entered with the home screen\'s settings', p.shows.join() === 'spinner,fedcba' && appliedCount(p.w, 'library-flash') === 1 && checksOf(p) === 'library-flash:bug', `${p.shows} ${checks(p.posts)}`);
    });
    test('library-flash', async check => {
        // LibraryProvider's observer subscribed before the script found the query cache: found among the cache's queries
        // as the cache is found, so the page's first library visit, an answer by name restored, is repaired too.
        const p = await libraryPage(['library-flash'], { saved: { 'movies - X': byDate }, late: true });
        p.restore('X', 'movies', viewDefaults(), LIBRARY_ITEMS, 30000);
        await p.go('X', 'movies');
        check('0.19 library-flash: the observer subscribed before the cache was found: the first library visit repaired', p.shows.join() === 'spinner,spinner,fedcba' && appliedCount(p.w, 'library-flash') === 1, p.shows.join());
    });
    test('library-flash', async check => {
        // Live TV from the menu (collectionType=livetv): its views' settings are kept under '<view type> - livetv'
        // (useCurrentTab's settings key), not under the library id (none there).
        const p = await libraryPage(['library-flash'], { hash: '#/livetv?collectionType=livetv', saved: { 'channels - livetv': byDate } });
        p.restore(null, 'channels', viewDefaults(), LIBRARY_ITEMS, 30000);
        await p.go(null, 'channels');
        check('0.19 library-flash: Live TV\'s Channels, its settings saved under \'channels - livetv\': repaired', p.shows.join() === 'spinner,spinner,fedcba' && appliedCount(p.w, 'library-flash') === 1, p.shows.join());
    });
    test('library-flash', async check => {
        // A query cache whose methods the script doesn't know: the fix stands aside, the page works as Jellyfin's.
        const p = await libraryPage(['library-flash'], { renamed: true });
        await backToSorted(p);
        check('0.19 library-flash: a query cache of another shape: nothing done, the page as Jellyfin shows it', p.w.__webClientFixes.found.queryClient === true && p.shows.join() === 'abcdef,fedcba' && appliedCount(p.w, 'library-flash') === 0, p.shows.join());
    });

    // ================================================================ back-place (jellyfin-android #2157)
    // A window with what jsdom lacks: the Navigation API (an entry a page, each with its key), layout (a page as tall as
    // it is given, 800 px of it in view, shown unless hidden) with its scrolling (clamped, its event sent after), and
    // ResizeObserver (a page's own box never grows with what it holds, viewContainer.scss 1-8 and site.scss 88-90 v12.4:
    // only its children's do). Jellyfin's part is libraryMenu.js's: every page shown that isn't restored goes to the top.
    async function placePage(fixes, opts = {}) {
        const p = { y: 0, sizes: [], heard: 0, writes: [] };
        const entries = [{ key: 'k0', url: 'http://srv/web/index.html#/home' }];
        let at = 0, keys = 0, heard = [];
        const pageOf = () => [...p.doc.querySelectorAll('.page')].filter(el => el.getClientRects().length).pop();
        const send = (type, init) => heard.slice().forEach(fn => fn(Object.assign({ type: 'navigate', navigationType: type }, init)));
        const { w, doc, posts } = await setup(fixes, {
            before(win) {
                Object.defineProperty(win, 'scrollY', { get: () => p.y });
                win.innerWidth = 400;
                win.scrollTo = (a, b) => {
                    const page = pageOf(), to = Math.max(0, Math.min(typeof a === 'object' ? a.top : b, (page ? page.__h : 800) - 800));
                    if (typeof a === 'object') { p.writes.push(a.behavior); }
                    if (to !== p.y) { p.y = to; win.setTimeout(() => win.dispatchEvent(new win.Event('scroll')), 0); }
                };
                win.Element.prototype.getClientRects = function () { return this.isConnected && !this.closest('.hide') ? [{}] : []; };
                win.ResizeObserver = class { constructor(fn) { this.fn = fn; } observe(el) { p.sizes.push({ fn: this.fn, el, of: this }); } disconnect() { p.sizes = p.sizes.filter(s => s.of !== this); } };
                [win, win.document].forEach(o => ['addEventListener', 'removeEventListener'].forEach((name, i) => {
                    const own = o[name];
                    o[name] = function (type) { if (/^(pageshow|pointerdown|wheel|keydown|resize)$/.test(type)) { p.heard += i ? -1 : 1; } return own.apply(this, arguments); };
                }));
                if (!opts.noApi) { win.navigation = { get currentEntry() { return entries[at]; }, addEventListener(type, fn) { if (type === 'navigate') { heard.push(fn); } } }; }
                if (opts.tv) { win.document.documentElement.className = 'layout-tv'; }
            }
        });
        Object.assign(p, { w, doc, posts, listening: p.heard });
        const go = () => w.history.replaceState(null, '', entries[at].url);
        // Jellyfin's older pages have a container of their own (viewContainer.js 10-14).
        const old = ['itemDetailPage', 'listPage', 'lyricPage'], kept = doc.createElement('div');
        kept.className = 'mainAnimatedPages';
        doc.body.appendChild(kept);
        p.page = (id, h, html) => {
            const el = doc.createElement('div');
            el.id = id; el.className = 'page'; el.__h = h; el.innerHTML = html || '<div></div>';
            return (old.includes(id) ? kept : doc.body).appendChild(el);
        };
        p.grow = (el, h) => { el.__h = h; p.sizes.filter(s => s.el.parentNode === el).forEach(s => s.fn()); };
        p.scroll = async y => { w.scrollTo(0, y); await sleep(5); };
        p.push = hash => {
            const url = 'http://srv/web/index.html' + hash;
            send('push', { destination: { url, key: '' } });
            entries.splice(++at, entries.length, { key: 'k' + ++keys, url });
            go();
        };
        p.replace = () => send('replace', { destination: { url: entries[at].url, key: '' } });
        p.back = (by = -1) => { send('traverse', { destination: entries[at + by] }); at += by; go(); };
        p.show = (el, isRestored) => { el.dispatchEvent(new w.CustomEvent('pageshow', { bubbles: true, detail: { isRestored } })); if (!isRestored) { w.scrollTo(0, 0); } };
        // Another page in place of the one shown, which goes; put shows it too.
        p.swap = el => doc.querySelectorAll('.page').forEach(o => { if (o !== el) { o.remove(); } });
        p.put = (id, h, html) => { const el = p.page(id, h, html); p.swap(el); p.show(el); };
        p.open = async (hash, id, h, html) => { p.push(hash); p.put(id, h, html); await sleep(5); };
        // Home left at y, an item opened; then Back, Home built again: empty, then whole after 200 ms (or at once).
        p.leave = async (y = 694, html) => { const el = p.page('indexPage', 2000, html); p.show(el, false); await p.scroll(y); await p.open('#/details?id=a', 'itemDetailPage', 900); };
        p.home = async (h = 2000, o = {}) => {
            p.back();
            const spinner = o.spin && spinning(p);
            const el = p.page('indexPage', o.whole ? h : 800, o.html);
            p.swap(el);
            p.show(el, !!o.restored);
            if (o.y !== undefined) { p.y = o.y; }
            await sleep(200);
            if (!o.whole) { p.grow(el, h); }
            if (spinner) { spinner.classList.remove('mdlSpinnerActive'); }
            return el;
        };
        return p;
    }
    const paging = later => `<div class="paging"><button class="btnPreviousPage"${later ? '' : ' disabled'}></button></div>`;
    const spinning = p => { const s = p.doc.createElement('div'); s.className = 'docspinner mdlSpinnerActive'; return p.doc.body.appendChild(s); };
    const tabs = open => [0, 1].map(i => `<div class="pageTabContent${i === open ? ' is-active' : ''}" data-index="${i}"></div>`).join('');

    test('back-place', async check => {
        const [on, off] = await Promise.all([placePage(['back-place']), placePage([])]);
        await Promise.all([on, off].map(async p => { await p.leave(); await p.home(); await sleep(900); }));
        check('back-place: Home built again after Back: left at the top until it has been still for a second', on.y === 0 && appliedCount(on.w, 'back-place') === 0, on.y);
        await sleep(200);
        check('back-place: ...then back where it was left, told once, nothing reported', on.y === 694 && appliedDetails(on.w, 'back-place').join() === '/home: 0 to 694 px' && !checks(on.posts).length, `${on.y} ${appliedDetails(on.w, 'back-place')}`);
        check('back-place: scrolled at once, not smoothly', on.writes.length > 0 && on.writes.every(b => b === 'instant'), on.writes.join());
        check('back-place: ...and nothing listened to any longer but the scrolling and the navigations', on.heard === on.listening && !on.sizes.length, `${on.heard} ${on.listening}`);
        check('back-place: off: Home stays at the top (the bug the fix is for)', off.y === 0);
        await on.scroll(300);
        await sleep(3000);
        check('back-place: once a visit: scrolled away after it, the page stays there', on.y === 300 && appliedCount(on.w, 'back-place') === 1, on.y);
    });
    test('back-place', async check => {
        const p = await placePage(['back-place']);
        await p.leave();
        await p.home(2000, { whole: true });
        check('back-place: a page whole in its first frame: put back in it', p.y === 694 && appliedCount(p.w, 'back-place') === 1, p.y);
        const near = await placePage(['back-place']);
        await near.leave();
        await near.home(2000, { whole: true, restored: true, y: 680 });
        await sleep(1500);
        check('back-place: a page the browser put back by itself: left as it is', near.y === 680 && appliedCount(near.w, 'back-place') === 0 && near.heard === near.listening, near.y);
        const short = await placePage(['back-place']);
        await short.leave();
        await short.home(1200);
        await sleep(900);
        const before = short.y;
        await sleep(300);
        check('back-place: a page shorter than it was: as far down as it goes, once still', before === 0 && short.y === 400 && appliedDetails(short.w, 'back-place').join() === '/home: 0 to 400 px', `${before} ${short.y}`);
    });
    test('back-place', async check => {
        const p = await placePage(['back-place']);
        await p.leave();
        const el = await p.home(1200);
        for (let i = 1; i <= 4; i++) { await sleep(700); p.grow(el, 1200 + i * 200); }
        const growing = p.y;
        await sleep(700);
        el.appendChild(p.doc.createElement('div'));
        await sleep(700);
        const swapped = p.y;
        await sleep(400);
        check('back-place: every change (a height, a child added) starts the second again', growing === 0 && swapped === 0 && p.y === 694, `${growing} ${swapped} ${p.y}`);
        const part = await placePage(['back-place']); // tall enough to scroll in its first frame, not to its place
        await part.leave();
        const half = await part.home(1200, { whole: true });
        const first = part.y;
        part.grow(half, 2000);
        await sleep(1100);
        check('back-place: not all there in its first frame: left at the top until it is', first === 0 && part.y === 694, `${first} ${part.y}`);
        const cards = await placePage(['back-place']);
        await cards.leave();
        const home = await cards.home(2000, { html: '<div class="card"></div>' });
        for (let i = 0; i < 4; i++) { await sleep(300); home.firstChild.classList.toggle('lazy'); }
        check('back-place: a card\'s class changing as its picture loads doesn\'t', cards.y === 694, cards.y);
    });
    test('back-place', async check => {
        // What a page has to be before its place is put back: each kept from it, then given it.
        await cases(check, async (before, after, o = {}) => ({ p: await placePage(['back-place']), before, after, o }), async r => {
            await r.p.leave(694, r.o.html);
            r.el = await r.p.home(2000, { html: r.o.again || r.o.html });
            r.x = r.before(r.p, r.el);
            await sleep(2500);
            r.held = r.p.y;
            r.after(r.p, r.el, r.x);
            await sleep(1200);
        }, [
            ['back-place: Jellyfin\'s spinner showing: not until it hides', [p => spinning(p), (p, el, s) => s.classList.remove('mdlSpinnerActive')], r => r.held === 0 && r.p.y === 694],
            ['back-place: another width (the phone turned): not until it is back', [p => { p.w.innerWidth = 800; p.w.dispatchEvent(new p.w.Event('resize')); }, p => { p.w.innerWidth = 400; p.w.dispatchEvent(new p.w.Event('resize')); }], r => r.held === 0 && r.p.y === 694],
            ['back-place: the page hidden: not until it is shown', [(p, el) => { el.classList.add('hide'); return p.page('other', 2000); }, (p, el, other) => { other.remove(); el.classList.remove('hide'); }], r => r.held === 0 && r.p.y === 694],
            ['back-place: another tab open than it was left on: not until that one opens', [() => {}, (p, el) => { el.children[0].classList.remove('is-active'); el.children[1].classList.add('is-active'); }, { html: tabs(1), again: tabs(0) }], r => r.held === 0 && r.p.y === 694],
            ['back-place: on the tab it was left on: at once', [() => {}, () => {}, { html: tabs(1) }], r => r.held === 694]
        ], r => `${r.held} ${r.p.y}`);
        const p = await placePage(['back-place']); // Home's tabs stay in the header on a library page, which has none
        p.doc.body.insertAdjacentHTML('beforeend', '<div class="skinHeader"><button class="emby-tab-button emby-tab-button-active" data-index="1"></button></div>');
        await p.leave();
        p.doc.querySelector('.emby-tab-button').setAttribute('data-index', '0');
        await p.home();
        await sleep(1100);
        check('back-place: the header\'s tabs aren\'t the page\'s', p.y === 694, p.y);
        const clamped = await placePage(['back-place']); // a switch to a shorter tab moves the page: the place is that tab's
        const home = clamped.page('indexPage', 2000, tabs(0));
        clamped.show(home, false);
        await clamped.scroll(694);
        home.children[0].classList.remove('is-active');
        home.children[1].classList.add('is-active');
        home.__h = 1100;
        await clamped.scroll(300);
        await clamped.open('#/details?id=a', 'itemDetailPage', 900);
        await clamped.home(2000, { html: tabs(1) });
        await sleep(1100);
        check('back-place: a switch to a shorter tab: that tab\'s place', clamped.y === 300, clamped.y);
    });
    test('back-place', async check => {
        // Whatever ends a restore, half a second into it: no jump after it, nothing listened to. The first row, nothing.
        const event = type => p => p.doc.dispatchEvent(new p.w.Event(type, { bubbles: true }));
        const hide = p => { Object.defineProperty(p.doc, 'hidden', { value: true, configurable: true }); event('visibilitychange')(p); };
        await cases(check, async end => ({ p: await placePage(['back-place']), end }), async r => {
            await r.p.leave();
            await r.p.home();
            await sleep(500);
            r.end(r.p);
            r.over = r.p.heard === r.p.listening;
            await sleep(3000);
        }, [
            ['back-place: nothing done meanwhile: put back', () => {}, r => !r.over && r.p.y === 694],
            ...['pointerdown', 'wheel', 'keydown'].map(type => [`back-place: ${type}: given up`, event(type), r => r.over && r.p.y === 0]),
            ['back-place: the page hidden (another app): given up', hide, r => r.over && r.p.y === 0],
            ['back-place: a dialog opened (the same address pushed): given up', p => p.push('#/home'), r => r.over && r.p.y === 0],
            ['back-place: the entry replaced: given up', p => p.replace(), r => r.over && r.p.y === 0],
            ['back-place: a move of the mouse, a press released: not', p => ['pointermove', 'pointerup', 'keyup'].forEach(t => event(t)(p)), r => !r.over && r.p.y === 694]
        ].map(([name, end, ok]) => [name, [end], ok]), r => `${r.over} ${r.p.y}`);
        const slow = await placePage(['back-place']);
        await slow.leave();
        const home = await slow.home(800);
        for (let i = 0; i < 13; i++) { await sleep(730); home.appendChild(slow.doc.createElement('div')); }
        slow.grow(home, 2000);
        const before = slow.heard > slow.listening;
        await sleep(3000);
        check('back-place: still loading ten seconds after Back: given up', before && slow.y === 0 && slow.heard === slow.listening, `${before} ${slow.y}`);
    });
    test('back-place', async check => {
        // Which navigations put a place back, and which places are kept.
        await cases(check, async (play, opts) => ({ p: await placePage(['back-place'], opts), play }), async r => {
            await r.play(r.p);
            await sleep(1500);
        }, [
            ['back-place: left 20 px down: not worth it', [async p => { await p.leave(20); await p.home(); }], r => r.p.y === 0 && r.p.heard === r.p.listening],
            ['back-place: left 21 px down: put back', [async p => { await p.leave(21); await p.home(); }], r => r.p.y === 21],
            ['back-place: the TV layout: left alone', [async p => { await p.leave(); await p.home(); }, { tv: true }], r => r.p.y === 0 && r.p.heard === r.p.listening],
            ['back-place: the TV layout picked after a place was kept: left alone', [async p => { await p.leave(); p.doc.documentElement.className = 'layout-tv'; await p.home(); }], r => r.p.y === 0 && r.p.heard === r.p.listening],
            ['back-place: a browser without the Navigation API: nothing', [async p => { await p.leave(); await p.home(); }, { noApi: true }], r => r.p.y === 0 && !r.p.w.__webClientFixes.failed.length],
            ['back-place: Home opened anew (a push): at its top', [async p => { await p.leave(); await p.open('#/home', 'indexPage', 2000); }], r => r.p.y === 0],
            ['back-place: a dialog closed (Back at the same address): left where it is', [async p => { const el = p.page('indexPage', 2000); p.show(el, false); await p.scroll(694); p.push('#/home'); await p.scroll(100); p.back(); }], r => r.p.y === 100 && r.p.heard === r.p.listening],
            ['back-place: Forward too', [async p => { await p.leave(); await p.scroll(90); await p.home(2000, { whole: true }); p.back(1); p.put('itemDetailPage', 900); }], r => r.p.y === 90],
            ['back-place: a page shown late, at another address: not taken for it', [async p => { await p.leave(); p.back(); p.w.history.replaceState(null, '', '#/details?id=b'); p.put('itemDetailPage', 2000); }], r => r.p.y === 0],
            ['back-place: a second page shown there, the first one gone: not taken for it', [async p => { await p.leave(); (await p.home(800)).classList.add('hide'); p.show(p.page('other', 2000)); await sleep(10000); }], r => r.p.y === 0],
            ['back-place: a second Back before the page loads loses no place', [async p => {
                await p.leave();
                await p.scroll(100);
                await p.open('#/details?id=b', 'itemDetailPage', 900);
                await p.scroll(50);
                p.back();
                p.put('itemDetailPage', 800); // at the top, still empty
                await sleep(100);
                await p.home(2000, { whole: true });
                p.back(1);
                p.put('itemDetailPage', 900);
            }], r => r.p.y === 100],
            ['back-place: given up at a tap on a card: left at the top, so back at the top', [async p => { await p.leave(); await p.home(); p.w.dispatchEvent(new p.w.Event('pointerdown')); await p.open('#/details?id=b', 'itemDetailPage', 900); await p.home(); }], r => r.p.y === 0],
            ['back-place: a tap on Back before the page loads loses no place', [async p => { await p.leave(); await p.scroll(100); await p.open('#/details?id=b', 'itemDetailPage', 900); p.back(); p.put('itemDetailPage', 800); p.w.dispatchEvent(new p.w.Event('pointerdown')); await p.home(); p.back(1); p.put('itemDetailPage', 900); }], r => r.p.y === 100],
            ['back-place: another tab opened, the page not moved: that tab\'s place', [async p => {
                const el = p.page('indexPage', 2000, tabs(0)); p.show(el, false); await p.scroll(694);
                el.children[0].classList.remove('is-active'); el.children[1].classList.add('is-active');
                await p.open('#/details?id=a', 'itemDetailPage', 900);
                await p.home(2000, { html: tabs(1) });
            }], r => r.p.y === 694],
            ['back-place: a link followed before the page opened shows: the place of the page still up isn\'t its own', [async p => {
                p.show(p.page('indexPage', 2000), false); await p.scroll(694); p.push('#/details?id=b');
                await p.open('#/details?id=c', 'itemDetailPage', 900);
                p.back(); p.put('itemDetailPage', 2000);
            }], r => r.p.y === 0],
            ['back-place: a link tapped before the page gone back to shows: its place stays', [async p => {
                await p.leave(); await p.scroll(50); p.back(); p.w.dispatchEvent(new p.w.Event('pointerdown'));
                await p.open('#/details?id=b', 'itemDetailPage', 900);
                await p.home();
            }], r => r.p.y === 694],
            ['back-place: Lyrics, showing another song since: left alone', [async p => {
                await p.open('#/lyrics', 'lyricPage', 2000); await p.scroll(694);
                await p.open('#/details?id=a', 'itemDetailPage', 900);
                p.back(); p.put('lyricPage', 2000);
            }], r => r.p.y === 0 && r.p.heard === r.p.listening],
            ['back-place: the page still up scrolled before the one gone back to shows: that one\'s place stays', [async p => {
                await p.leave(); await p.scroll(50); p.back(); p.w.dispatchEvent(new p.w.Event('pointerdown')); await p.scroll(90);
                await p.open('#/details?id=b', 'itemDetailPage', 900);
                await p.home();
            }], r => r.p.y === 694],
            ['back-place: another item\'s page still up scrolled before this one\'s shows: not its place', [async p => {
                await p.open('#/details?id=a', 'itemDetailPage', 2000); p.push('#/details?id=b'); await p.scroll(694);
                await p.open('#/details?id=c', 'itemDetailPage', 900);
                p.back(); p.put('itemDetailPage', 2000);
            }], r => r.p.y === 0],
            ['back-place: Favorites opened from Home, Home not left: its own place', [async p => {
                p.show(p.page('indexPage', 2000), false); await p.scroll(300); p.push('#/home?tab=1'); await p.scroll(694);
                await p.open('#/details?id=a', 'itemDetailPage', 900);
                await p.home();
            }], r => r.p.y === 694],
            ['back-place: a tab of the dashboard\'s user page, which is in the path, the page not left: its place', [async p => {
                await p.open('#/dashboard/users/u1/profile', 'usersEditPage', 2000); p.push('#/dashboard/users/u1/access'); await p.scroll(694);
                await p.open('#/dashboard/logs', 'logsPage', 900);
                p.back(); p.put('usersEditPage', 2000);
            }], r => r.p.y === 694],
            ['back-place: scrolled after Back with no touch, wheel or key (a screen reader, a fling): left there', [async p => { await p.leave(); await p.home(); await p.scroll(1100); }], r => r.p.y === 1100 && r.p.heard === r.p.listening],
            ['back-place: a list left on its second page, built again on its first: left at the top', [async p => {
                await p.open('#/list?genreId=g', 'listPage', 2000, paging(true)); await p.scroll(694);
                await p.open('#/details?id=a', 'itemDetailPage', 900);
                p.back(); p.put('listPage', 2000, paging(false));
            }], r => r.p.y === 0],
            ['back-place: a list left on its first page: put back', [async p => {
                await p.open('#/list?genreId=g', 'listPage', 2000, paging(false)); await p.scroll(694);
                await p.open('#/details?id=a', 'itemDetailPage', 900);
                p.back(); p.put('listPage', 2000, paging(false));
            }], r => r.p.y === 694],
            ['back-place: a section put in, that grows by itself later: put back', [async p => {
                await p.leave(); const el = await p.home(1200); await sleep(100);
                const s = el.appendChild(p.doc.createElement('div')); await sleep(700); el.__h = 2000; p.sizes.filter(o => o.el === s).forEach(o => o.fn()); await sleep(600);
                p.early = p.y;
            }], r => r.p.early === 0 && r.p.y === 694],
            ['back-place: every page covered (DogEar\'s screens), scrolled to the top, then left: the place stays', [async p => {
                const el = p.page('indexPage', 2000); p.show(el, false); await p.scroll(694);
                el.classList.add('hide'); p.y = 0; p.w.dispatchEvent(new p.w.Event('scroll')); await sleep(5);
                await p.open('#/details?id=a', 'itemDetailPage', 900);
                await p.home();
            }], r => r.p.y === 694],
            ['back-place: fifty places kept: the fifty-first page back, forgotten', [async p => { await p.leave(); for (let i = 0; i < 49; i++) { await p.open('#/details?id=' + i, 'itemDetailPage', 900); await p.scroll(50); } p.back(-49); await p.home(); }], r => r.p.y === 0],
            ['back-place: ...the fiftieth, kept', [async p => { await p.leave(); for (let i = 0; i < 48; i++) { await p.open('#/details?id=' + i, 'itemDetailPage', 900); await p.scroll(50); } p.back(-48); await p.home(); }], r => r.p.y === 694],
            ['back-place: ...and the one forgotten is the one scrolled longest ago', [async p => { await p.leave(); await p.scroll(50); await p.home(2000, { whole: true }); for (let i = 0; i < 49; i++) { await p.open('#/details?id=' + i, 'itemDetailPage', 900); await p.scroll(50); } p.back(-48); await p.home(); }], r => r.p.y === 694]
        ], r => `${r.p.y} ${r.p.w.__webClientFixes.failed}`);
    });
    test('back-place', async check => {
        // Checking and watching: what each says, and where it leaves the page. at: put there by a Jellyfin that does.
        const run = async r => { await r.p.leave(r.o.left); await r.p.home(r.o.h, r.o); if (r.o.at !== undefined) { r.p.y = r.o.at; } await sleep(1500); };
        const make = async (query, o = {}) => ({ p: await placePage(query), o });
        const said = (r, what, y, mode) => checksOf(r.p) === what && r.p.y === y && modeOf(r.p.w, 'back-place') === mode;
        const c = 'f=&c=back-place', w = 'f=&w=back-place';
        await cases(check, make, run, [
            ['back-place check: whole and at its place in its first frame, Jellyfin\'s spinner still up: nothing said', [c, { whole: true, y: 694, spin: true }], r => said(r, '', 694, 'check')],
            ['back-place check: 12.4: the bug, and put back', [c], r => said(r, 'back-place:bug', 694, 'check') && appliedCount(r.p.w, 'back-place') === 1],
            ['back-place check: at its place by itself, once still: a clean pass', [c, { at: 690 }], r => said(r, 'back-place:clean', 690, 'check') && appliedCount(r.p.w, 'back-place') === 0],
            ['back-place check: whole in its first frame: put back, nothing said', [c, { whole: true }], r => said(r, '', 694, 'check')],
            ['back-place check: a page Jellyfin kept: put back, nothing said', [c, { restored: true }], r => said(r, '', 694, 'check')],
            ['back-place check: too short for its place: nothing said', [c, { h: 1200 }], r => said(r, '', 400, 'check')],
            ['back-place check: below its place: nothing said', [c, { at: 900 }], r => said(r, '', 900, 'check')],
            ['back-place watch: 12.4: the bug, the fix back on, and put back', [w], r => said(r, 'back-place:bug', 694, 'fix')],
            ['back-place watch: at its place by itself: nothing said', [w, { at: 690 }], r => said(r, '', 690, 'watch')],
            ['back-place watch: whole in its first frame: left at the top', [w, { whole: true }], r => said(r, '', 0, 'watch') && appliedCount(r.p.w, 'back-place') === 0],
            ['back-place watch: too short for its place: left where it was', [w, { h: 1200, at: 100 }], r => said(r, '', 100, 'watch') && appliedCount(r.p.w, 'back-place') === 0]
        ], r => `${checksOf(r.p)} ${r.p.y} ${modeOf(r.p.w, 'back-place')} ${appliedCount(r.p.w, 'back-place')}`);
    });

    // ================================================================ random-sort (#8892)
    // On the library page (libraryPage, in the shared helpers).
    const byRandom = Object.assign(viewDefaults(), { SortBy: ['Random'] });
    // Each page to library X's movies, sorted by Random there.
    const toRandom = (...pages) => Promise.all(pages.map(async p => {
        await p.go('X', 'movies');
        await p.sort({ SortBy: ['Random'] });
    }));
    test('random-sort', async check => {
        const p = await libraryPage(['random-sort']);
        await toRandom(p);
        const first = p.last(), firstC = first.replace('c', 'c*');
        check('0.19 random-sort: sorted by Random: fetched, a shuffle', p.fetches.join() === 'X Random' && p.shows.join() === 'spinner,' + first && first !== 'abcdef', p.shows.join());
        await p.step(() => p.userData(playedC));
        check('0.19 random-sort: a track change (UserDataChanged): Jellyfin marks it stale, but it is not fetched again: the same order, c marked played in it', !p.fetches.length && p.last() === firstC && p.client.invalidations.length === 1, `${p.fetches} ${p.shows}`);
        check('0.19 random-sort: ...counted once', appliedCount(p.w, 'random-sort') === 1 && appliedDetails(p.w, 'random-sort')[0] === 'movies: kept the random order Jellyfin would have fetched again', appliedDetails(p.w, 'random-sort').join());
        await p.step(() => p.userData(playedC));
        check('0.19 random-sort: a second mark within the second (Jellyfin\'s two handlers): kept, not counted again', !p.fetches.length && p.last() === firstC && appliedCount(p.w, 'random-sort') === 1);
        p.tick(2000);
        await p.step(() => p.client.invalidateQueries({ queryKey: ['User', 'u1', 'Items'] }));
        check('0.19 random-sort: the card\'s Favourite button marking it stale (again): kept', !p.fetches.length && appliedCount(p.w, 'random-sort') === 2, `${p.fetches} ${appliedCount(p.w, 'random-sort')}`);
        await p.go();
        p.tick(61000);
        await p.go('X', 'movies');
        check('0.19 random-sort: back to it over a minute later (Back from an item): the same order, not fetched', p.last() === firstC && !p.fetches.includes('X Random') && appliedCount(p.w, 'random-sort') === 3 &&
            appliedDetails(p.w, 'random-sort')[2] === 'movies: kept the random order on coming back to it', `${p.fetches} ${p.shows}`);
        await p.step(() => { p.refresh(); p.tick(100); });
        const second = p.last();
        check('0.19 random-sort: REFRESH_NEEDED (an item deleted or edited): fetched anew, a new shuffle, not counted', p.fetches.join() === 'X Random' && second !== firstC && second.includes('c*') && appliedCount(p.w, 'random-sort') === 3, `${p.fetches} ${p.shows}`);
        p.tick(2000);
        await p.step(() => p.userData([{ ItemId: 'a', Played: true, PlaybackPositionTicks: 0, Key: 'a' }]));
        check('0.19 random-sort: ...and that shuffle kept in turn', !p.fetches.length && p.last() === second.replace('a', 'a*') && appliedCount(p.w, 'random-sort') === 4, `${p.fetches} ${p.shows}`);
        await p.sort({ StartIndex: 100 });
        check('0.19 random-sort: page 2: fetched', p.fetches.join() === 'X Random page 2');
        await p.sort({ StartIndex: 0 });
        check('0.19 random-sort: back to page 1: its order, from the cache', !p.fetches.length && p.last() === second.replace('a', 'a*'), p.shows.join());
        await p.sort({ SortBy: ['SortName'] });
        check('0.19 random-sort: sorted by name: fetched; the view\'s Random answers dropped', p.fetches.join() === 'X SortName' && p.last() === 'a*bc*def' && !p.randomQueries('X').length, `${p.fetches} ${p.shows} ${p.randomQueries('X').length}`);
        await p.sort({ SortBy: ['Random'] });
        check('0.19 random-sort: Random again: a new shuffle, as on a first visit', p.fetches.join() === 'X Random' && p.shows[0] === 'spinner' && p.last() !== second.replace('a', 'a*'), `${p.fetches} ${p.shows}`);
        check('0.19 random-sort: on: nothing reported', !checks(p.posts).length);
    });
    test('random-sort', async check => {
        const p = await libraryPage([]);
        await toRandom(p);
        const first = p.last();
        await p.step(() => p.userData(playedC));
        check('0.19 random-sort: off: a track change: fetched again, in a new order (the bug the fix is for)', p.fetches.join() === 'X Random' && p.last() !== first.replace('c', 'c*'), `${p.fetches} ${p.shows}`);
        await p.go();
        p.tick(61000);
        await p.go('X', 'movies');
        check('0.19 random-sort: off: back to it over a minute later: fetched again', p.fetches.includes('X Random') && !checks(p.posts).length && appliedCount(p.w, 'random-sort') === 0, p.fetches.join());
    });
    test('random-sort', async check => {
        // Checking 12.4: a track change, and (another page) coming back to it with no track change.
        const [marked, back] = await Promise.all([libraryPage('f=&c=random-sort'), libraryPage('f=&c=random-sort')]);
        await toRandom(marked, back);
        const first = marked.last();
        await marked.step(() => marked.userData(playedC));
        check('0.19 random-sort check: a track change: the bug, reported once, and kept as when on', checksOf(marked) === 'random-sort:bug' && !marked.fetches.length && marked.last() === first.replace('c', 'c*') && appliedCount(marked.w, 'random-sort') === 1, `${checks(marked.posts)} ${marked.fetches}`);
        const order = back.last();
        await back.go();
        back.tick(61000);
        await back.go('X', 'movies');
        check('0.19 random-sort check: coming back over a minute later: the bug, and kept', checksOf(back) === 'random-sort:bug' && !back.fetches.includes('X Random') && back.last() === order && appliedCount(back.w, 'random-sort') === 1, `${checks(back.posts)} ${back.fetches}`);
    });
    test('random-sort', async check => {
        // Checking a Jellyfin that keeps Random views itself (a staleTime 'static' of its own), and one whose handler
        // leaves them alone: clean passes, nothing counted.
        const [own, alone] = await Promise.all([libraryPage('f=&c=random-sort', { jellyfinStatic: true }), libraryPage('f=&c=random-sort', { skipRandom: true })]);
        await toRandom(own, alone);
        await Promise.all([own, alone].map(p => p.step(() => p.userData(playedC))));
        check('0.19 random-sort check: a Jellyfin that keeps it with a staleTime \'static\' of its own: a clean pass', checksOf(own) === 'random-sort:clean' && !own.fetches.length && appliedCount(own.w, 'random-sort') === 0, checksOf(own));
        check('0.19 random-sort check: one whose handler leaves it alone: nothing yet (1.5 s to mark it)', !checks(alone.posts).length);
        await wait(1600);
        check('0.19 random-sort check: ...then a clean pass', checksOf(alone) === 'random-sort:clean' && !alone.fetches.length && appliedCount(alone.w, 'random-sort') === 0, checksOf(alone));
    });
    test('random-sort', async check => {
        const [buggy, fixed] = await Promise.all([libraryPage('f=&w=random-sort'), libraryPage('f=&w=random-sort', { jellyfinStatic: true })]);
        await toRandom(buggy, fixed);
        await Promise.all([buggy, fixed].map(p => p.step(() => p.userData(playedC))));
        check('0.19 random-sort watch: 12.4: fetched again as Jellyfin does, the bug reported, the fix back on', buggy.fetches.join() === 'X Random' && checksOf(buggy) === 'random-sort:bug' && modeOf(buggy.w, 'random-sort') === 'fix', `${buggy.fetches} ${checks(buggy.posts)}`);
        const order = buggy.last();
        buggy.tick(2000);
        await buggy.step(() => buggy.userData([{ ItemId: 'a', Played: true, Key: 'a' }]));
        check('0.19 random-sort watch: ...and that order kept from then on', !buggy.fetches.length && buggy.last() === order.replace('a', 'a*') && appliedCount(buggy.w, 'random-sort') === 1, `${buggy.fetches} ${buggy.shows}`);
        check('0.19 random-sort watch: a Jellyfin without the bug: nothing reported, still watching', !fixed.posts.length && !fixed.fetches.length && modeOf(fixed.w, 'random-sort') === 'watch');
    });
    test('random-sort', async check => {
        // A Random answer saved before the page loaded (restored by the persister) is Jellyfin's: fetched again at the
        // next track change, as without the fix; the new one is kept. With home-rows on too (both wrap invalidateQueries).
        const p = await libraryPage(['home-rows', 'random-sort'], { saved: { 'movies - X': byRandom } });
        p.restore('X', 'movies', byRandom, ['f', 'e', 'd', 'c', 'b', 'a'], 10000);
        await p.go('X', 'movies');
        check('0.19 random-sort: a restored Random answer younger than a minute: shown, not fetched (as Jellyfin does)', p.last() === 'fedcba' && !p.fetches.includes('X Random'), `${p.fetches} ${p.shows}`);
        await p.step(() => p.userData(playedC));
        const order = p.last();
        check('0.19 random-sort: ...a track change fetches it again, not counted', p.fetches.join() === 'X Random' && order !== 'fedc*ba' && appliedCount(p.w, 'random-sort') === 0, `${p.fetches} ${p.shows}`);
        p.tick(2000);
        await p.step(() => p.userData([{ ItemId: 'a', Played: true, Key: 'a' }]));
        check('0.19 random-sort: ...and the answer fetched on this page kept, with home-rows wrapping invalidateQueries too', !p.fetches.length && p.last() === order.replace('a', 'a*') && appliedCount(p.w, 'random-sort') === 1, `${p.fetches} ${p.shows}`);
        const options = key => p.client.defaultQueryOptions({ queryKey: key }).staleTime;
        check('0.19 random-sort: other queries keep Jellyfin\'s staleTime (useGetItems\' Random, a library by name)', options(['Items', { SortBy: 'Random' }]) === 60000 && options(viewKey('X', 'movies', viewDefaults())) === 60000 &&
            typeof options(viewKey('X', 'movies', byRandom)) === 'function');
    });
    test('random-sort', async check => {
        // Until a Random view has been seen, a UserDataChanged message and Jellyfin's invalidateQueries leave the query
        // cache to Jellyfin: its own invalidateQueries is the only one to look through it (twice: marking queries stale,
        // then fetching the watched ones again).
        const p = await libraryPage(['random-sort']);
        await p.go('X', 'movies');
        const cache = p.client.getQueryCache(), findAll = cache.findAll;
        let looks = 0;
        cache.findAll = filters => { looks++; return findAll.call(cache, filters); };
        await p.step(() => p.userData(playedC));
        check('0.19 random-sort: before a Random view, the cache is looked through by Jellyfin only', looks === 2 && p.fetches.join() === 'X SortName', `${looks} ${p.fetches}`);
        const jellyfins = looks;
        await p.sort({ SortBy: ['Random'] });
        looks = 0;
        p.tick(2000);
        await p.step(() => p.userData(playedC));
        check('0.19 random-sort: ...then by the fix too, and the Random order kept', looks > jellyfins && !p.fetches.length && appliedCount(p.w, 'random-sort') === 1, `${looks} ${p.fetches}`);
        const both = await libraryPage('f=random-sort&c=home-rows');
        check('0.19 random-sort: with home-rows (checking) hearing UserDataChanged too, one subscription for both', both.handlers.length === 2, String(both.handlers.length));
    });
    test('random-sort', async check => {
        // Checking: Jellyfin's handlers for a message running ahead of the fix's, the clock moving on between them: its
        // mark of the view still counts as after the message, so no clean pass (code review).
        const p = await libraryPage('f=&c=random-sort');
        await toRandom(p);
        const [fix, jellyfin] = p.handlers;
        p.handlers.splice(0, 2, jellyfin, () => p.tick(1), fix);
        await p.step(() => p.userData(playedC));
        await wait(1600);
        check('0.19 random-sort check: Jellyfin\'s handler ahead of the fix\'s, a millisecond between: the bug, no clean pass', checksOf(p) === 'random-sort:bug', checksOf(p));
    });
    test('random-sort', async check => {
        // A message naming part of an item's user data: the rest of the item's kept (code review). Then a switch to
        // another server (a new window.ApiClient, ServerConnections.setLocalApiClient): the Random view shown again moves
        // the subscription to its socket, whose messages still reach the kept answer.
        const p = await libraryPage(['random-sort']);
        await toRandom(p);
        p.tick(2000);
        await p.step(() => p.userData([{ ItemId: 'c', Played: true }]));
        const c = () => p.randomQueries('X')[0].state.data.Items.find(i => i.Id === 'c').UserData;
        check('0.19 random-sort: a message naming Played only: merged into the item\'s user data, IsFavorite kept', c().Played === true && c().IsFavorite === false && !p.fetches.length, JSON.stringify(c()));
        const other = [];
        p.w.ApiClient = Object.assign({}, p.w.ApiClient, { subscribe: (types, fn) => { if (types.includes('UserDataChanged')) { other.push(fn); } return () => {}; } });
        await p.go();
        await p.go('X', 'movies');
        const msg = { MessageType: 'UserDataChanged', Data: { UserId: 'u1', UserDataList: [{ ItemId: 'a', Played: true, PlaybackPositionTicks: 0, IsFavorite: true, Key: 'a' }] } };
        p.tick(2000);
        await p.step(() => { other.forEach(h => h(msg)); p.client.invalidateQueries({ queryKey: ['User', 'u1', 'Items'] }); });
        const a = p.randomQueries('X')[0].state.data.Items.find(i => i.Id === 'a').UserData;
        check('0.19 random-sort: another server\'s ApiClient: subscribed to as the Random view shows again, its messages kept in the answer', other.length === 1 && a.Played === true && a.IsFavorite === true && !p.fetches.length, `${other.length} ${JSON.stringify(a)} ${p.fetches}`);
    });
    test('random-sort', async check => {
        // A query cache whose methods the script doesn't know: the fix stands aside, the page works as Jellyfin's.
        const p = await libraryPage(['random-sort'], { renamed: true });
        await toRandom(p);
        const first = p.last();
        await p.step(() => p.userData(playedC));
        check('0.19 random-sort: a query cache of another shape: a library sorted by Random fetched again as Jellyfin does', p.w.__webClientFixes.found.queryClient === true && p.fetches.join() === 'X Random' && p.last() !== first.replace('c', 'c*') && appliedCount(p.w, 'random-sort') === 0, `${p.fetches} ${p.shows}`);
    });

    // ================================================================ stream-position (#8725)
    // jellyfin-web 12.4's playbackManager and video player (jellyfinPlayback) with a film the server transcodes, at 8:26.
    // playbackManager reads the position as floor(10000 * player.currentTime()) + the stream's transcoding offset. A
    // change of quality, audio track or burned-in subtitles asks the server (reload(): its answer), then hands the
    // player the item's new stream (setSrcIntoPlayer: resetSubtitleOffset false), and the video element, back at 0,
    // loads it until plays(). Over HLS a stream's offset is 0, so a change during the reload reads 0:00; opts.http: a
    // transcode that isn't HLS, whose offset is where it starts (opts.start, in ticks), so that Jellyfin's own reading
    // is right once the element is back at 0. Tracks: audio 1 and 2, subtitles 3 (text, beside the stream: no reload)
    // and 4 (burned in). opts.other: the film plays in another plugin's player, with a video element of its own;
    // opts.id: Jellyfin's video player under another id; opts.parts(player): the video player's parts changed;
    // opts.speed: the speed the user picked, kept for the session and set as the film starts (the video page does that
    // on playbackstart); opts.before(window): as setup's. reads(): the position of each change of stream, in order;
    // sets: the speeds the player's setPlaybackRate was given since the start.
    const AT_826 = 5060000000;
    const PLAYED_ON = AT_826 / 10000 + 20000; // the player's time, in ms, 20 s on from the kept position
    const TRACKS = [{ Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 1, Codec: 'aac', IsDefault: true }, { Type: 'Audio', Index: 2, Codec: 'aac' },
        { Type: 'Subtitle', Index: 3, Codec: 'srt', DeliveryMethod: 'External', IsExternal: true }, { Type: 'Subtitle', Index: 4, Codec: 'pgssub', DeliveryMethod: 'Encode' }];
    const transcoded = id => Object.assign(filmItem(id), { Container: 'mkv', MediaStreams: TRACKS, DefaultAudioStreamIndex: 1 });
    const HTTP_TS = { DirectPlayProfiles: [], TranscodingProfiles: [{ Type: 'Video', Container: 'ts', Protocol: 'http', VideoCodec: 'h264', AudioCodec: 'aac' }] };
    async function streamChanges(fixes, opts = {}) {
        const t = await jellyfinPlayback(fixes, {
            pm: { hold: ['changeInfo', 'stopEncoding'] }, profile: opts.http ? HTTP_TS : null, hls: opts.hls, tv: opts.tv, head: opts.song && opts.hls ? () => Promise.resolve('application/x-mpegurl') : undefined,
            updateVideoUrl: opts.updateVideoUrl,
            before: win => {
                if (opts.speed) { win.sessionStorage.setItem('playbackRateSpeed', opts.speed); }
                if (opts.before) { opts.before(win); }
            },
            players: p => {
                const used = opts.other ? p.another('otherplayer', 'video') : opts.song ? p.audio : p.video;
                if (opts.id) { used.id = opts.id; }
                if (opts.parts) { opts.parts(used); }
                return opts.other || opts.id ? [used] : [p.audio, p.video];
            }
        });
        let loads = !opts.loading; // whether a stream loads at once
        t.media.defaultDuration = undefined;
        t.media.durations = () => (loads ? 600 : undefined);
        if (opts.http) { t.media.seekables = () => []; } // a progressive transcode: no seeking in the element
        const kind = opts.song ? 'audio' : 'video', first = opts.song ? songItem('song1') : transcoded('film1');
        const player = t.pm.getPlayers().find(p => p.canPlayMediaType(opts.song ? 'Audio' : 'Video')), start = opts.start || 0, ownPlay = player.play, sets = [];
        t.pm.play({ items: [first], startPositionTicks: start });
        if (opts.loading) { // its first stream still loading
            await until(() => t.doc.querySelector(kind));
            await settle();
        } else {
            await t.started(0);
        }
        loads = false;
        const video = t.doc.querySelector(kind);
        if (opts.other) { video.className = 'otherPlayerVideo'; }
        if (!opts.loading) { t.media.advance(video, (AT_826 - start) / 10000000 - video.currentTime); }
        if (opts.speed) { video.playbackRate = Number(opts.speed); }
        const setRate = player.setPlaybackRate;
        player.setPlaybackRate = function (v) { sets.push(Number(v)); return setRate.apply(this, arguments); };
        // change(fn): a change made, as far as playbackManager's question to the server; reload(): the server answers
        // the oldest one, and the player has its stream, the element back at 0 and loading; plays(): the element plays
        // (false: it fails, and playbackManager asks the server for its retry).
        // Each as far as it goes with no timer (playbackManager's two waits are held, and answered here), but for the
        // element's own events, a timer's turn after: little time passes, whatever the clock does (VCLOCK_ switches).
        const change = async fn => { fn(); await turns(); };
        const reload = t.answerChange;
        const plays = async (ok = true) => {
            const el = t.doc.querySelector(kind);
            if (ok) { t.media.metadata(el, 600); } else { t.media.fail(el, 4); } // 4: the source refused, so the play rejects
            await elementTurns();
        };
        const ownTime = () => Object.getPrototypeOf(player).currentTime.call(player);
        const position = () => t.pm.getPlayerState(player).PlayState.PositionTicks;
        return Object.assign(t, { player, elem: video, ownPlay, sets, change, reload, plays, ownTime, position, reads: () => t.pm.changes.map(c => c.ticks) });
    }
    const bitrate = t => t.change(() => t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }));
    const audioTrack = t => t.change(() => t.pm.setAudioStreamIndex(2));
    const subtitles = (t, index) => t.change(() => t.pm.setSubtitleStreamIndex(index));
    test('stream-position', async check => {
        const t = await streamChanges(['stream-position']);
        await bitrate(t);
        await t.reload();
        await audioTrack(t);
        check('0.15 stream-position: a second change while the new stream loads reloads at 8:26, not 0:00', t.reads().length === 2 && t.reads()[0] === AT_826 && t.reads()[1] === AT_826, t.reads().join());
        check('0.15 stream-position: counted, with what Jellyfin read', appliedCount(t.w, 'stream-position') === 1 && /kept 8:26 \(Jellyfin read 0:00\)/.test(logDetail(t.w, 0)), t.w.__webClientFixes.log.map(l => l.detail).join());
        await t.reload();
        await subtitles(t, 4);
        check('0.15 stream-position: and a third', t.reads()[2] === AT_826, t.reads().join());
        await t.reload(); // the third change's reload
        await t.plays(); // the new stream, from the kept position
        const position = t.position();
        t.media.advance(t.elem, 20); // on from the kept position, which the player's own time now tells apart
        check('0.15 stream-position: once the last reload plays, the player\'s own time again', t.player.currentTime() === PLAYED_ON && t.ownTime() === PLAYED_ON && !t.player.__wcfCurrentTime && position === AT_826, `${t.player.currentTime()} ${position}`);
    });
    test('stream-position', async check => {
        // Another script wrapping the player's currentTime while a reload runs (after this fix's wrapper went on).
        const t = await streamChanges(['stream-position']);
        await bitrate(t);
        await t.reload();
        await audioTrack(t);
        const under = t.player.currentTime;
        let heard = 0;
        const theirs = function () { heard++; return under.apply(this, arguments); };
        t.player.currentTime = theirs;
        await t.reload();
        await t.plays();
        t.media.advance(t.elem, 20); // on from the kept position, which the player's own time now tells apart
        heard = 0;
        const time = t.player.currentTime();
        check('stream-position: a wrapper put over the player\'s currentTime during a reload stays once it plays, reading the player\'s own time', t.reads()[1] === AT_826 && t.player.currentTime === theirs && time === PLAYED_ON && t.ownTime() === PLAYED_ON && heard === 1, `${t.reads()} ${time} ${heard}`);
    });
    test('stream-position', async check => {
        // The player's currentTime is its class's (htmlVideoPlayer's): the class's again once the reload plays. And one
        // of the player's own (another script's, put on before): that one again.
        const [classes, own] = await Promise.all([1, 2].map(() => streamChanges(['stream-position'])));
        const proto = Object.getPrototypeOf(own.player), theirs = function () { return proto.currentTime.apply(this, arguments); };
        own.player.currentTime = theirs;
        for (const t of [classes, own]) {
            await bitrate(t);
            await t.reload();
            await audioTrack(t);
            t.wrapped = Object.prototype.hasOwnProperty.call(t.player, 'currentTime') && t.player.currentTime !== theirs;
            await t.reload();
            await t.plays();
        }
        check('stream-position: a class\'s currentTime: wrapped on the player during the reload, the class\'s again after', classes.reads()[1] === AT_826 && classes.wrapped && !Object.prototype.hasOwnProperty.call(classes.player, 'currentTime'), classes.reads().join());
        check('stream-position: a currentTime of the player\'s own: wrapped during the reload, the player\'s own again after', own.reads()[1] === AT_826 && own.wrapped && own.player.currentTime === theirs, own.reads().join());
    });
    test('stream-position', async check => {
        // A transcode that isn't HLS, begun at 5:00: its offset is where it starts, and the new stream's is where the
        // change was made, so with the element back at 0 Jellyfin's own reading is right.
        const t = await streamChanges(['stream-position'], { http: true, start: 3000000000 });
        await bitrate(t);
        await t.reload();
        await bitrate(t);
        check('0.15 stream-position: a stream that isn\'t HLS, begun at 5:00: Jellyfin reads 8:26 itself during the reload, untouched', t.reads()[1] === AT_826 && !appliedCount(t.w, 'stream-position'), t.reads().join());
    });
    test('stream-position', async check => {
        const t = await streamChanges(['stream-position']);
        await bitrate(t);
        await audioTrack(t); // before the reload began: Jellyfin's position is still right
        check('0.15 stream-position: two changes before the reload starts: Jellyfin\'s own position, untouched', t.reads()[1] === AT_826 && !appliedCount(t.w, 'stream-position'));
    });
    test('stream-position', async check => {
        const t = await streamChanges([]);
        await bitrate(t);
        await t.reload();
        await audioTrack(t);
        check('0.15 stream-position: off: the second change reloads at 0:00 (the bug the fix is for)', t.reads()[1] === 0, t.reads().join());
    });
    test('stream-position', async check => {
        // Another plugin's player, with a video element of its own, changing its stream again while that reloads: left to
        // Jellyfin (0:00, as the bug has it), nothing kept, answered, counted or judged.
        const runs = await Promise.all(['f=stream-position', 'f=&c=stream-position'].map(f => streamChanges(f, { other: true })));
        for (const t of runs) {
            await bitrate(t);
            await t.reload();
            await audioTrack(t);
        }
        await wait(30);
        check('stream-position: another plugin\'s player: its second change during the reload read as Jellyfin reads it, nothing done or told', runs.every(t => t.reads().join() === AT_826 + ',0' && !t.player.__wcfCurrentTime && !appliedCount(t.w, 'stream-position') && !checks(t.posts).length), runs.map(t => t.reads().join() + ' ' + checksOf(t)).join(' | '));
    });
    test('stream-position', async check => {
        // Another plugin's video element starting to load while a change of Jellyfin's video player waits for its reload:
        // not that reload (Jellyfin's element plays on), so a second change is Jellyfin's as it is, and says nothing.
        const t = await streamChanges('f=&c=stream-position');
        await bitrate(t);
        const theirs = t.doc.body.appendChild(t.doc.createElement('video'));
        theirs.className = 'otherPlayerVideo';
        theirs.dispatchEvent(new t.w.Event('loadstart'));
        await audioTrack(t);
        await wait(30);
        check('stream-position check: another plugin\'s video loading isn\'t Jellyfin\'s reload: nothing judged', t.reads().join() === AT_826 + ',' + AT_826 && !checks(t.posts).length && !appliedCount(t.w, 'stream-position'), checksOf(t));
    });
    // A kept position applies only to its own change's reload (bug review). Each case: the later change during a reload
    // reads what Jellyfin reads, as there is nothing right to keep.
    test('stream-position', async check => {
        // A change that reloads nothing (a text subtitle), then 20 s later a reload of the same video for another reason
        // (the element failing: playbackManager's retry).
        const t = await streamChanges(['stream-position']);
        await subtitles(t, 3);
        await wait(20000);
        t.media.fail(t.elem, 3);
        await wait(10);
        const retry = t.reads().length === 1;
        await t.reload();
        await audioTrack(t);
        check('0.15 stream-position: a change that reloaded nothing doesn\'t hand its position to a later reload', retry && t.reads()[1] === 0 && !appliedCount(t.w, 'stream-position'), t.reads().join());
    });
    test('stream-position', async check => {
        // A change at 8:26 in one video, then the next video starting within seconds.
        const t = await streamChanges(['stream-position']);
        await subtitles(t, 3);
        await wait(3000);
        const before = t.pm.streamInfos.length;
        t.pm.play({ items: [transcoded('film2')], startPositionTicks: 1 }); // (a start position: no intros asked for)
        await until(() => t.pm.streamInfos.length > before);
        await settle();
        await bitrate(t);
        check('0.15 stream-position: another video\'s reload doesn\'t take the kept position', t.pm.streamInfos[before].item.Id === 'film2' && t.reads().join() === '0' && !appliedCount(t.w, 'stream-position'), t.reads().join());
    });
    test('stream-position', async check => {
        // A change, then a seek elsewhere before it settles: the seek's position wins over the kept one. A transcode
        // that isn't HLS: the seek reloads it, from 5:00, which Jellyfin reads itself during that reload.
        const t = await streamChanges(['stream-position'], { http: true });
        await subtitles(t, 3);
        await t.change(() => t.pm.seek(3000000000));
        await t.reload();
        await bitrate(t);
        check('0.15 stream-position: a seek drops the kept position', t.reads().join() === '3000000000,3000000000' && !appliedCount(t.w, 'stream-position'), t.reads().join());
    });
    test('stream-position', async check => {
        // A change on a stream that isn't HLS and started at 5:00: playbackManager hands the player the new stream (its
        // offset 8:26) before the element lets go of the old one, still at 3:26.
        const t = await streamChanges(['stream-position'], { http: true, start: 3000000000 });
        await bitrate(t);
        t.atPlay = () => t.pm.setAudioStreamIndex(2);
        await t.reload();
        check('stream-position: a change as the reload is handed its stream, the element not yet reset, reloads at 8:26, not 11:52', t.reads()[1] === AT_826 && appliedCount(t.w, 'stream-position') === 1 && /Jellyfin read 11:52/.test(logDetail(t.w, 0)), t.reads().join() + ' ' + logDetail(t.w, 0));
        // The same after the film played 20 s on during the first change (to 8:46), the stream handed over being that
        // first change's, which starts at 8:26: the answer for the kept 8:46 is the player's own part of it, 20 s, not 0.
        const on = await streamChanges(['stream-position'], { http: true });
        await bitrate(on);
        on.media.advance(on.elem, 20);
        await audioTrack(on);
        on.atPlay = () => on.pm.setSubtitleStreamIndex(4);
        await on.reload();
        check('stream-position: ...and of a film 20 s on by then: reloads at 8:46', on.reads().join() === [AT_826, AT_826 + 200000000, AT_826 + 200000000].join() && appliedCount(on.w, 'stream-position') === 1, on.reads().join() + ' ' + logDetail(on.w, 0));
    });
    test('stream-position', async check => {
        // A slow server: the reload starts 10 s after the change, still the change's own.
        const t = await streamChanges(['stream-position']);
        await bitrate(t);
        await wait(10000);
        await t.reload();
        await wait(20000); // the new stream takes its time
        await audioTrack(t);
        check('0.15 stream-position: a reload that starts 10 s after its change still keeps the position', t.reads()[1] === AT_826, t.reads().join());
    });
    test('stream-position', async check => {
        // The first reload starts playing before the second change's reload has started loading (playbackManager asks
        // the server first); a third change during that second reload (bug review).
        const t = await streamChanges(['stream-position']);
        await bitrate(t);
        await t.reload();
        await audioTrack(t); // during the first reload: answered from 8:26
        await t.plays(); // the first reload plays, at 8:26
        check('0.15 stream-position: a reload playing while a later change\'s is still to come: the player\'s own time meanwhile', t.player.currentTime() === t.ownTime() && t.position() === AT_826, String(t.player.currentTime()));
        await t.reload(); // the second change's reload: the element back at 0
        await subtitles(t, 4);
        check('0.15 stream-position: a third change during the second reload still reloads at 8:26, not 0:00', t.reads().length === 3 && t.reads()[2] === AT_826, t.reads().join());
        await t.reload();
        await t.plays();
        check('0.15 stream-position: ...and once the last one plays, the kept position is let go', !t.player.__wcfCurrentTime && t.position() === AT_826);
    });
    test('stream-position', async check => {
        // A change during a reload that reloads nothing (a text subtitle): no reload of its own comes, and 20 s on, a
        // change reads Jellyfin's own position again.
        const t = await streamChanges(['stream-position']);
        await bitrate(t);
        await t.reload();
        await subtitles(t, 3);
        await t.plays();
        await wait(20000);
        t.media.advance(t.elem, 20); // played on for 20 s
        await audioTrack(t);
        check('0.15 stream-position: a change that reloaded nothing leaves no kept position behind', t.reads()[1] === AT_826 + 200000000 && !t.player.__wcfCurrentTime, t.reads().join());
    });
    test('stream-position', async check => {
        const t = await streamChanges('f=&c=stream-position');
        await bitrate(t);
        await t.reload();
        await audioTrack(t);
        await wait(20);
        check('0.15 stream-position check: Jellyfin reading 0:00 during the reload is the bug (and repaired)', checks(t.posts).includes('stream-position:bug') && t.reads()[1] === AT_826, checksOf(t));
    });
    test('stream-position', async check => {
        // A stream that isn't HLS: Jellyfin's own reading during the reload is right (its offset where the change was).
        const t = await streamChanges('f=&c=stream-position', { http: true });
        await bitrate(t);
        await t.reload();
        await audioTrack(t);
        await wait(20);
        check('0.15 stream-position check: Jellyfin keeping the position itself is a clean pass', checks(t.posts).includes('stream-position:clean') && !checks(t.posts).includes('stream-position:bug') && t.reads()[1] === AT_826, checksOf(t));
    });

    // ================================================================ stream-speed (not reported; jellyfin-android #1023 is the app's own player's)
    // On jellyfin-web's video player and playbackManager's changes of stream (streamChanges, in stream-position's
    // section), the film playing at 1.5x, the user's speed (opts.speed: another, or null: none ever picked). A reload
    // gives the element a new source, which sets its speed back to 1. changes(): a change of quality, answered by the
    // server (the element loading its stream); reloads(): that, and the element plays; handed(): the player's play called
    // as setSrcIntoPlayer calls it, with the item's stream for a reload, answering { answer, inner: what Jellyfin's own
    // play answered }.
    async function speedChanges(fixes, opts = {}) {
        const answers = [];
        const t = await streamChanges(fixes, Object.assign({}, opts, { speed: opts.speed === undefined ? '1.5' : opts.speed, parts: player => {
            if (opts.parts) { opts.parts(player); }
            const play = player.play;
            player.play = function () { const answer = play.apply(this, arguments); answers.push(answer); return answer; };
        } }));
        const rate = () => t.doc.querySelector('video').playbackRate;
        const changes = async () => { await bitrate(t); await t.reload(); };
        const reloads = async () => { await changes(); await t.plays(); };
        // As setSrcIntoPlayer hands a reload over: the stream is the player's before its play (playbackmanager.js v12.4 1806).
        const handed = () => {
            t.player.streamInfo = Object.assign({}, t.player.streamInfo, { resetSubtitleOffset: false });
            const answer = t.player.play(t.player.streamInfo);
            return { answer, inner: answers[answers.length - 1] };
        };
        return Object.assign(t, { rate, changes, reloads, handed });
    }
    test('stream-speed', async check => {
        const t = await speedChanges(['stream-speed']);
        const wrapped = t.player.play;
        await t.changes();
        const last = t.pm.streamInfos[t.pm.streamInfos.length - 1];
        const { answer, inner } = t.handed();
        await settle();
        check('stream-speed: the reload loads at 1x (as jellyfin-web 12.4 leaves it); Jellyfin\'s play had its stream and answers its own promise', t.rate() === 1 && last.item.Id === 'film1' && last.resetSubtitleOffset === false && answer === inner && typeof answer.then === 'function');
        await t.plays();
        check('stream-speed: once it plays, 1.5x again, through the player\'s own setPlaybackRate', t.rate() === 1.5 && t.sets.join() === '1.5', t.sets.join());
        check('stream-speed: counted', appliedCount(t.w, 'stream-speed') === 1 && appliedDetails(t.w, 'stream-speed')[0] === 'set 1.5x again after the video reloaded its stream', appliedDetails(t.w, 'stream-speed').join());
        t.w.Events.trigger(t.pm, 'playbackstart', [t.player, {}]); // the next item: the player wrapped once
        await t.reloads();
        await t.reloads();
        check('stream-speed: and each reload after it', t.player.play === wrapped && wrapped !== t.ownPlay && t.rate() === 1.5 && t.sets.join() === '1.5,1.5,1.5' && appliedCount(t.w, 'stream-speed') === 3, t.sets.join());
    });
    test('stream-speed', async check => {
        const t = await speedChanges([]);
        await t.reloads();
        check('stream-speed: off: the reload plays on at 1x (the bug the fix is for), the player\'s play untouched', t.rate() === 1 && !t.sets.length && t.player.play === t.ownPlay);
    });
    test('stream-speed', async check => {
        // Checking: 12.4 (back at 1x), a Jellyfin that sets the speed again on the element's playing (after this fix's
        // capturing listener), one that sets it half a second later, and 12.4 with a second reload within that second.
        const runs = await Promise.all([1, 2, 3, 4].map(() => speedChanges('f=&c=stream-speed')));
        const [buggy, onPlaying, later, again] = runs;
        onPlaying.elem.addEventListener('playing', () => { onPlaying.elem.playbackRate = 1.5; });
        later.elem.addEventListener('playing', () => setTimeout(() => { later.elem.playbackRate = 1.5; }, 500));
        const atPlay = []; // as each reload plays: what was judged by then, and 12.4's speed
        runs.forEach(t => t.elem.addEventListener('playing', () => atPlay.push(checks(t.posts).length + (t === buggy ? ' ' + t.rate() : ''))));
        await Promise.all(runs.map(t => t.reloads()));
        await again.reloads(); // at 1x: the first one's speed, judged once this one plays
        check('stream-speed check: Jellyfin gets a second to set the speed again itself', atPlay.sort().join() === '0,0,0,0,0 1', atPlay.join());
        await wait(1100);
        check('stream-speed check: 12.4: the bug, and 1.5x again (once, for two reloads in a row)', [buggy, again].every(t => checksOf(t) === 'stream-speed:bug' && t.rate() === 1.5 && t.sets.join() === '1.5'), [buggy, again].map(t => checksOf(t) + ' ' + t.sets.join()).join(' | '));
        check('stream-speed check: a Jellyfin setting it on the element\'s playing, or half a second later: clean passes, nothing set', [onPlaying, later].every(t => checksOf(t) === 'stream-speed:clean' && t.rate() === 1.5 && !t.sets.length && !appliedCount(t.w, 'stream-speed')), runs.map(t => checksOf(t)).join(' | '));
    });
    test('stream-speed', async check => {
        const runs = await Promise.all([speedChanges('f=&w=stream-speed'), speedChanges('f=&w=stream-speed')]);
        const [buggy, fixed] = runs;
        fixed.elem.defaultPlaybackRate = 1.5; // a Jellyfin whose reloads keep the speed
        await Promise.all(runs.map(t => t.reloads()));
        await wait(1100);
        check('stream-speed watch: 12.4: the bug reported, the fix back on, 1.5x again', checksOf(buggy) === 'stream-speed:bug' && modeOf(buggy.w, 'stream-speed') === 'fix' && buggy.rate() === 1.5, checksOf(buggy));
        check('stream-speed watch: a Jellyfin without the bug: nothing reported, still watching', !fixed.posts.length && modeOf(fixed.w, 'stream-speed') === 'watch' && fixed.rate() === 1.5 && !fixed.sets.length);
    });
    test('stream-speed', async check => {
        // Not the user's speed when the reload came: SyncPlay catching up (1.07x, the session keeping 1.5x), 1x picked,
        // or no speed ever picked (nothing kept for the session).
        const runs = await Promise.all([speedChanges(['stream-speed']), speedChanges(['stream-speed'], { speed: '1' }), speedChanges(['stream-speed'], { speed: null })]);
        runs[0].elem.playbackRate = 1.07;
        await Promise.all(runs.map(t => t.reloads()));
        check('stream-speed: a speed that wasn\'t the user\'s (SyncPlay\'s, 1x, none kept): the reload left at 1x', runs.every(t => t.rate() === 1 && !t.sets.length && !appliedCount(t.w, 'stream-speed')));
    });
    test('stream-speed', async check => {
        // While it reloads: the user picks 1.25x (after the new source), or 1x; SyncPlay sets 1.07x.
        const runs = await Promise.all([1, 2, 3].map(() => speedChanges('f=&c=stream-speed')));
        await Promise.all(runs.map(t => t.changes()));
        runs[0].pm.setPlaybackRate(1.25);
        runs[1].pm.setPlaybackRate(1);
        runs[2].player.setPlaybackRate(1.07);
        await Promise.all(runs.map(t => t.plays()));
        await wait(1100);
        check('stream-speed: a speed picked while it reloads stays (1.25x, 1x), and so does SyncPlay\'s: nothing set, nothing judged', runs.map(t => t.rate()).join() === '1.25,1,1.07' && runs.every(t => t.sets.length === 1 && !checks(t.posts).length), runs.map(t => t.rate() + ' ' + checks(t.posts)).join(' | '));
    });
    test('stream-speed', async check => {
        // The next item: playbackManager's play of its first stream, whose speed the video page sets at its
        // playbackstart. Three runs, the next item's answer from the server a round trip away in each (nextItem):
        // - next: nothing reloading;
        // - during: a reload still loading, the fix on. It looks at the reload at once, before the next item is there;
        // - looking: the same, checking. It looks a second later, after the next item's own play (answered at once, so
        //   that the second can't pass first however slow the timers).
        const runs = await Promise.all([speedChanges(['stream-speed']), speedChanges(['stream-speed']), speedChanges('f=&c=stream-speed')]);
        const [next, during, looking] = runs;
        // atOnce: the answer comes as soon as it is asked for, with no timer passed since the stop.
        const nextItem = async (t, atOnce) => {
            const before = t.pm.streamInfos.length, stop = t.player.stop;
            if (atOnce) {
                t.player.stop = function () {
                    t.player.stop = stop;
                    (async () => {
                        for (let i = 0; i < 20 && !t.pm.held('playbackInfo'); i++) { await turns(); }
                        t.atOnce = t.pm.held('playbackInfo');
                        t.pm.unhold('playbackInfo');
                        t.pm.release('playbackInfo');
                    })();
                    return stop.apply(this, arguments);
                };
            }
            // The server's answer for the next item held past the stop of the one before, as a real round trip is:
            // 12.4 sends that request only once the stop has settled (playbackmanager.js 2683, 2738).
            t.pm.hold('playbackInfo');
            t.pm.play({ items: [transcoded('film2')], startPositionTicks: 1 });
            if (!atOnce) {
                await until(() => t.pm.held('playbackInfo'), 30000);
                await wait(5); // the cut-off reload's answer, and the fix's look at it a timer later, come first
                t.pm.unhold('playbackInfo');
                t.pm.release('playbackInfo');
            }
            await until(() => t.pm.streamInfos.length > before, 30000);
            await settle();
            await t.plays();
        };
        await nextItem(next);
        await during.changes();
        await nextItem(during);
        // Checking, the fix looks a second after the reload plays: the next item's own play comes first, and takes the look away.
        await looking.changes();
        await nextItem(looking, true);
        await wait(1100);
        const last = t => t.pm.streamInfos[t.pm.streamInfos.length - 1].item.Id;
        check('stream-speed: the next item: left to Jellyfin', last(next) === 'film2' && next.rate() === 1 && !next.sets.length, `${next.rate()} ${next.sets}`);
        // The reload's play, cut off by the next item's stop, still answers (playWithPromise takes an AbortError for a
        // play, htmlMediaHelper.js v12.4 201-208), on a stopped player whose <video> reads 1x: no reload that played, so
        // nothing is judged, set or counted.
        check('stream-speed: the next item as a reload still loads: left to Jellyfin (the reload cut off is no reload that played: nothing set, nothing counted)',
            last(during) === 'film2' && during.rate() === 1 && !during.sets.length && !appliedCount(during.w, 'stream-speed'), `${during.rate()} ${during.sets} ${appliedDetails(during.w, 'stream-speed')}`);
        check('stream-speed check: the next item as a reload still loads, begun before the look at that reload: nothing judged, nothing set', last(looking) === 'film2' && looking.atOnce === 1 && !looking.sets.length && !checks(looking.posts).length && !appliedCount(looking.w, 'stream-speed'),
            `${looking.rate()} ${looking.sets} ${checksOf(looking)}`);
    });
    test('stream-speed', async check => {
        // Reloads in a row: one begun once the one before plays (at 1.5x again), one begun while it still loads (at 1x:
        // its new source took the speed), and the retry after a reload that failed (onPlaybackError, through changeStream).
        const runs = await Promise.all([1, 2, 3].map(() => speedChanges(['stream-speed'])));
        const [after, during, retry] = runs;
        await after.reloads();
        await after.reloads();
        await during.changes();
        await during.changes(); // the first one's play ends as the second's source replaces it
        await wait(5);
        check('stream-speed: a reload begun while another loads: nothing set as the first one\'s play ends', during.rate() === 1 && !during.sets.length);
        await during.plays();
        await retry.changes();
        await retry.plays(false);
        const retried = retry.reads().length === 2;
        await retry.reload();
        await retry.plays();
        check('stream-speed: after another, during another, or retrying a failed one: 1.5x again, once for each that played', retried && after.sets.join() === '1.5,1.5' && during.sets.join() === '1.5' && retry.sets.join() === '1.5' && runs.every(t => t.rate() === 1.5), runs.map(t => t.sets.join()).join(' | ') + ' ' + retried);
    });
    test('stream-speed', async check => {
        // With stream-position, which wraps playbackManager's changes and the player's currentTime: each does its part.
        const t = await speedChanges(['stream-position', 'stream-speed']);
        await bitrate(t);
        await t.reload();
        await audioTrack(t); // during the reload: stream-position answers 8:26
        await t.plays();
        await t.reload(); // the second change's
        await t.plays();
        check('stream-speed with stream-position: both changes at 8:26, each reload playing at 1.5x', t.reads().join() === AT_826 + ',' + AT_826 && t.rate() === 1.5 && t.sets.join() === '1.5,1.5' && appliedCount(t.w, 'stream-position') === 1 && appliedCount(t.w, 'stream-speed') === 2, t.reads().join() + ' ' + t.sets.join());
    });
    test('stream-speed', async check => {
        // Other players, as playbackManager announces playbackstart with them (here the video player's body under their
        // ids): the audio player, a remote one, the Android app's own (ExoPlayer); and the app with its Web player,
        // jellyfin-web's own.
        const app = win => { win.NativeInterface = {}; };
        const others = await Promise.all(['htmlaudioplayer', 'chromecast', 'exoplayer'].map(id => speedChanges(['stream-speed'], { id, before: id === 'exoplayer' ? app : null })));
        const web = await speedChanges(['stream-speed'], { before: app });
        await Promise.all(others.concat(web).map(t => t.reloads()));
        check('stream-speed: the audio player, a remote one and the app\'s own: their play untouched, nothing set', others.every(t => t.player.play === t.ownPlay && t.rate() === 1 && !t.sets.length && !appliedCount(t.w, 'stream-speed')));
        check('stream-speed: the app with its Web player: 1.5x again', web.rate() === 1.5 && web.sets.join() === '1.5');
    });
    test('stream-speed', async check => {
        // jellyfin-web's internals differing: a player without getPlaybackRate, one whose getPlaybackRate fails as a
        // reload is handed over, a play answering no promise, playbackstart without a player.
        const silent = player => { const play = player.play; player.play = function () { if (player.silent) { player.unanswered = (player.unanswered || 0) + 1; return undefined; } return play.apply(this, arguments); }; };
        const [none, failing, noPromise] = await Promise.all([{ parts: player => { player.getPlaybackRate = undefined; } }, {}, { parts: silent }].map(o => speedChanges(['stream-speed'], o)));
        let heard = 0;
        none.w.Events.on(none.pm, 'playbackstart', () => { heard++; });
        none.w.Events.trigger(none.pm, 'playbackstart', []);
        await none.reloads();
        const rate = failing.player.getPlaybackRate;
        failing.player.getPlaybackRate = () => { throw new Error('no element'); };
        failing.handed();
        failing.player.getPlaybackRate = rate;
        await failing.plays();
        noPromise.player.silent = true;
        const { answer } = noPromise.handed();
        await wait(20);
        check('stream-speed: jellyfin-web\'s internals differing: Jellyfin\'s play and listeners run as they are, nothing set', none.player.play === none.ownPlay && heard === 1 && failing.player.play !== failing.ownPlay && answer === undefined && noPromise.player.unanswered === 1 && [none, failing, noPromise].every(t => !t.sets.length));
    });
    test('stream-speed', async check => {
        // The fix failing on the player's speed: before the reload (getPlaybackRate failing as the stream is handed
        // over), or once it plays (failing only then): the reload plays as Jellyfin leaves it (1x), Jellyfin's play
        // answering its own promise, nothing thrown, the failure listed.
        const [before, after] = await Promise.all([1, 2].map(() => speedChanges(['stream-speed'])));
        const breaks = t => { const rate = t.player.getPlaybackRate; t.player.getPlaybackRate = () => { throw new Error('no element'); }; return () => { t.player.getPlaybackRate = rate; }; };
        const handed = t => { try { return t.handed(); } catch (e) { return { threw: e }; } };
        const mend = breaks(before);
        const r = [handed(before), handed(after)];
        mend();
        // The speed kept, unreadable by the time the reload plays: from the play's answer (heard after the fix heard
        // it) until the fix has looked.
        r[1].answer.then(() => { const mended = breaks(after); setTimeout(mended, 1); });
        await before.plays();
        await after.plays();
        const failedOf = t => t.w.__webClientFixes.failed;
        check('stream-speed: the fix failing on the speed before the reload or once it plays: 1x as Jellyfin leaves it, Jellyfin\'s promise answered, nothing thrown, the failure listed', [before, after].every((t, i) => !r[i].threw && r[i].answer === r[i].inner && t.rate() === 1 && !t.sets.length && failedOf(t).includes('could not hook the playback speed: no element')),
            [before, after].map((t, i) => r[i].threw + ' ' + t.rate() + ' ' + t.sets.join() + ' ' + failedOf(t).join(' | ')).join(' || '));
    });

    // ================================================================ stream-stop (not reported)
    // jellyfin-web 12.4's playbackManager and players (streamChanges, above) through a stop during a change of stream.
    // change(): a change of quality (or change(fn): another), as far as playbackManager's question to the server;
    // info(): the server's answer, on which changeStreamToUrl sets the player's isChangingStream and, with a stream
    // playing, waits for apiClient.stopActiveEncodings; encodings(): that answered, and setSrcIntoPlayer hands the new
    // stream to the player's play; plays(): every source still loading plays (with hls.js, its playlist parsed first);
    // fails(): refused instead. stop(): playbackManager.stop(player). next(): another item of the same kind picked;
    // elsewhere(): a song, for the audio player.
    // opts.song: a song on the audio player (which fades out for a stop, but on a TV, opts.tv) instead of the film
    // (with opts.hls, a converted song); opts.other: the film on
    // another plugin's player; opts.hls: a browser playing HLS through hls.js, a playlist's answer waiting for plays();
    // opts.unannounced: the film's first stream still loading; opts.speed: the user's; opts.parts(player): as
    // streamChanges'. opts.early: the stop comes as the player's play has just been handed the stream, before the element
    // has its source (encodings() only arms it, stop() does both): the load carries on, on the element the stop took
    // out of the page (htmlVideoPlayer/plugin.js v12.4 lines 516-520, 654-663).
    // opts.wait: the change's play, and each later one, waits between having its element and giving it a source, as for
    // Live TV on iOS and macOS (updateVideoUrl, plugin.js v12.4 lines 475-496, 519), until go(0) for the change's,
    // go(1) for the next item's; go(0, 1) lets both go at once.
    // opts.handles: a Jellyfin whose onPlaybackStopped doesn't return while the flag is set, and which drops a change
    // stopped before its play (encodings() then answers nothing).
    // stops(): playbackManager's playbackstop events; stopped(): where each stop was reported, in ticks; answered(): the
    // reloads Jellyfin's handler took as started (it then reports progress); loaded(): the streams handed to the
    // player's own play since the harness began; playing(): an element in the page plays; left(): elements taken out
    // of the page that play; destroyed(): calls of the player's destroy.
    async function streamStops(fixes, opts = {}) {
        const handed = [];
        let destroyed = 0, win = null, stops = 0, early = false, set = false, waits = null;
        const t = await streamChanges(fixes, {
            updateVideoUrl: () => (waits ? new Promise(go => { waits.push(go); }) : Promise.resolve()),
            hls: opts.hls, tv: opts.tv, speed: opts.speed, other: opts.other, song: opts.song, loading: opts.unannounced,
            before: w => { win = w; },
            parts: player => {
                const play = player.play, destroy = player.destroy;
                player.play = function (streamInfo) { handed.push(streamInfo); return play.apply(this, arguments); };
                player.destroy = function () { destroyed++; return destroy.apply(this, arguments); };
                // before playbackManager's own listener: the flag out of its way, and back once it has stopped (below)
                if (opts.handles) { win.Events.on(player, 'stopped', () => { set = player.isChangingStream; player.isChangingStream = false; }); }
                if (opts.parts) { opts.parts(player); }
            }
        });
        const ev = t.w.Events, pm = t.pm, player = t.player, change = t.change;
        ev.on(pm, 'playbackstop', () => { stops++; });
        if (opts.handles) { ev.on(player, 'stopped', () => { player.isChangingStream = set; }); }
        if (t.Hls) { t.Hls.hold = true; }
        if (opts.wait) { waits = []; }
        const first = handed.length, reported = pm.reports.length, given = pm.streamInfos.length;
        const since = kind => pm.reports.slice(reported).filter(r => r.kind === kind).map(r => r.PositionTicks);
        const step = change;
        const made = t.elements, loading = t.loading;
        return Object.assign(t, {
            ev, handed,
            // opts.hls: the hls.js instances made so far, and those of them not destroyed
            hlsMade: () => t.Hls.instances.length, hlsLoading: () => t.Hls.instances.filter(h => !h.destroyed).length,
            next: async () => {
                const before = handed.length;
                pm.play({ items: [opts.song ? songItem('song2') : transcoded('film2')] });
                await until(() => handed.length > before, 30000);
                await turns();
            },
            elsewhere: async () => {
                const before = pm.streamInfos.length;
                pm.play({ items: [songItem('song1')] });
                await until(() => pm.streamInfos.length > before, 30000);
                await turns();
            },
            go: async (...which) => { which.forEach(n => waits[n]()); await elementTurns(); },
            change: fn => change(fn || (() => pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }))),
            info: () => step(() => pm.release('changeInfo')),
            encodings: () => step(() => {
                if (opts.early) { early = true; } else if (!opts.handles || pm._currentPlayer === player) { pm.release('stopEncoding'); }
            }),
            plays: async () => {
                t.manifests();
                loading().forEach(v => t.media.metadata(v, 600));
                await elementTurns();
            },
            stop: () => step(() => {
                if (!early) { pm.stop(player); return; }
                early = false;
                t.atPlay = () => t.w.queueMicrotask(() => { pm.stop(player); });
                pm.release('stopEncoding');
            }),
            stops: () => stops, stopped: () => since('stopped'), progress: () => since('progress'), errors: () => pm.errors.length,
            queue: () => pm._playQueueManager.getPlaylist().length, destroyed: () => destroyed,
            // over the streams playbackManager gave the player (above the fixes' wrappers of its play: one a fix withholds counts)
            answered: () => pm.streamInfos.slice(given).filter(streamInfo => streamInfo.resetSubtitleOffset === false && streamInfo.started).length,
            fails: async () => { loading().forEach(v => t.media.fail(v, 4)); await elementTurns(); },
            playing: () => made().some(v => v.isConnected && !v.paused && v.readyState > 0),
            left: () => made().filter(v => !v.isConnected && !v.paused && v.readyState > 0).length,
            videos: () => t.doc.querySelectorAll('video').length,
            loaded: () => handed.length - first
        });
    }
    // A change of stream stopped inside its play's wait (opts.wait), its element (out) taken out of the page, and the next
    // item begun, in its own wait; all through hls.js. outIs(): what has become of that element.
    async function stoppedInTheWait(opts) {
        const t = await streamStops(['stream-stop'], Object.assign({ hls: true, wait: true }, opts));
        await t.change();
        await t.info();
        await t.encodings();
        await t.stop();
        await t.next();
        const out = t.elem;
        return Object.assign(t, { out, outIs: () => [out.paused && 'paused', out.muted && 'muted', !out.getAttribute('src') && 'emptied'].filter(Boolean).join() });
    }
    // Stopped as any stop is: one playbackstop, one stop report at pos, the queue cleared, nothing current, no video.
    const stoppedAt = (t, pos) => t.stops() === 1 && t.stopped().join() === String(pos) && !t.queue() && !t.pm._currentPlayer && !t.playing() && !t.videos();
    test('stream-stop', async check => {
        // Stop while stopActiveEncodings is on its way (the change's play still to come).
        const t = await streamStops(['stream-stop']);
        await t.change();
        await t.info();
        await t.stop();
        check('stream-stop: a stop during the stopActiveEncodings wait: set aside by Jellyfin (as 12.4 does), then Jellyfin\'s own within that \'stopped\': one report at 8:26, playbackstop, the queue cleared', stoppedAt(t, 5060000000) && !t.player.isChangingStream, `${t.stops()} ${t.stopped()} ${t.videos()}`);
        check('stream-stop: counted', appliedDetails(t.w, 'stream-stop').join() === 'carried out a Stop Jellyfin set aside during a stream change', appliedDetails(t.w, 'stream-stop').join());
        await t.encodings();
        check('stream-stop: ...the change then left over: its new stream not started, nothing reported after the stop (counted too)', !t.loaded() && stoppedAt(t, 5060000000) && !t.answered() && appliedCount(t.w, 'stream-stop') === 2 && appliedDetails(t.w, 'stream-stop')[1] === 'kept a stream change from playing after the player stopped', `${t.loaded()} ${t.stops()} ${t.stopped()} ${t.videos()}`);
        await wait(50);
        check('stream-stop: ...and that once', t.stops() === 1 && t.stopped().length === 1 && appliedCount(t.w, 'stream-stop') === 2);
    });
    test('stream-stop', async check => {
        // A fix failing after it has handed a play on (onPlay; here stream-stop marking the reload on a player that
        // refuses it): the play goes on as Jellyfin's, its answer Jellyfin's own, nothing thrown, the failure listed.
        const t = await streamStops(['stream-stop']);
        Object.defineProperty(t.player, '__wcfReload', { get: () => null, set: v => { if (v) { throw new Error('no reload'); } }, configurable: true });
        await t.change();
        await t.info();
        await t.encodings();
        await t.plays();
        const failed = t.w.__webClientFixes.failed;
        check('stream-stop: the fix failing after the change\'s play went on: it plays, no error from Jellyfin\'s play, the failure listed', t.loaded() === 1 && t.errors() === 0 && t.answered() === 1 && failed.includes('could not hook a player\'s play: no reload'), t.loaded() + ' ' + t.errors() + ' ' + t.progress().join() + ' ' + failed.join(' | '));
    });
    test('stream-stop', async check => {
        // A fix's playback event listener failing (here stream-stop's playbackstop, with a player that can't be read):
        // Jellyfin's listeners after it still hear the event, nothing thrown into the code that fired it, the failure
        // listed (jellyfin-web's trigger runs the listeners without a try).
        const t = await streamStops(['stream-stop']);
        let heard = 0;
        t.ev.on(t.pm, 'playbackstop', () => { heard++; });
        const threw = throws(() => t.ev.trigger(t.pm, 'playbackstop', [{ get player() { throw new Error('no player'); } }]));
        const failed = t.w.__webClientFixes.failed;
        check('stream-stop: its playbackstop listener failing: the listeners after it still run, nothing thrown, the failure listed', !threw && heard === 1 && failed.includes('could not hook a listener of playbackstop: no player'), threw + ' ' + heard + ' ' + failed.join(' | '));
    });
    test('stream-stop', async check => {
        // The player failing to be torn down after a stop, as an abandoned load plays after all: nothing for Jellyfin,
        // which has stopped (no error from the play), the failure listed.
        const t = await streamStops(['stream-stop'], { early: true });
        await t.change();
        await t.info();
        await t.encodings();
        await t.stop();
        t.player.destroy = () => { throw new Error('no destroy'); };
        await t.plays();
        await wait(20);
        const failed = t.w.__webClientFixes.failed;
        check('stream-stop: the player failing to be torn down after the stop: no error for Jellyfin, the failure listed', t.errors() === 0 && failed.includes('could not hook a player\'s play: no destroy'), t.errors() + ' ' + failed.join(' | '));
    });
    test('stream-stop', async check => {
        // A converted song, stopped as its change's play has just been handed the stream, on a TV (no fade-out to wait
        // for the load in): the load carries on, and its hls.js, made after the stop, plays the song in the audio
        // player's one element, which stays in the page. Torn down with it.
        const t = await streamStops(['stream-stop'], { song: true, hls: true, tv: true, early: true });
        const had = t.hlsMade();
        await t.change(); await t.info(); await t.encodings(); await t.stop();
        await until(() => t.hlsMade() > had, 30000);
        const loading = t.hlsLoading();
        await t.plays(); await wait(20);
        check('stream-stop: a converted song whose hls.js comes after the stop: ended with the load, nothing heard', t.stops() === 1 && loading === 1 && t.hlsLoading() === 0 && !t.player._hlsPlayer && !t.playing() && !t.answered(),
            `${t.stops()} ${loading} ${t.hlsLoading()} ${!!t.player._hlsPlayer} ${t.playing()} ${t.answered()}`);
    });
    test('stream-stop', async check => {
        // The fix failing as it judges the user's 'stopped' (here the player's mark for a reload unreadable), Jellyfin
        // having had it: the stop as Jellyfin left it (set aside: no playbackstop, the flag still set, the queue kept),
        // nothing thrown into the stop, the failure listed.
        const t = await streamStops(['stream-stop']);
        await t.change();
        await t.info();
        Object.defineProperty(t.player, '__wcfReload', { get: () => { throw new Error('no reload'); }, set: () => {}, configurable: true });
        let threw = null;
        try { await t.stop(); } catch (e) { threw = e; }
        const failed = t.w.__webClientFixes.failed;
        check('stream-stop: the fix failing on the user\'s \'stopped\': set aside as Jellyfin left it, nothing thrown, the failure listed', !threw && t.stops() === 0 && t.player.isChangingStream === true && t.queue() === 1 && !appliedCount(t.w, 'stream-stop') && failed.includes('could not hook a stop after its listeners: no reload'), threw + ' ' + t.stops() + ' ' + t.player.isChangingStream + ' ' + failed.join(' | '));
    });
    test('stream-stop', async check => {
        // A listener of Jellyfin's failing as the fix hands the user's 'stopped' to Jellyfin again: the stop carried out
        // and counted, nothing thrown into the stop, and Jellyfin's error not listed as the fix's.
        const t = await streamStops(['stream-stop']);
        await t.change();
        await t.info();
        t.ev.on(t.player, 'stopped', () => { if (t.player.isChangingStream === false) { throw new Error('a listener failed'); } });
        let threw = null;
        try { await t.stop(); } catch (e) { threw = e; }
        const failed = t.w.__webClientFixes.failed;
        check('stream-stop: a listener of Jellyfin\'s failing on the \'stopped\' handed on again: carried out and counted, nothing thrown, nothing listed', !threw && t.stops() === 1 && appliedCount(t.w, 'stream-stop') === 1 && !failed.length, threw + ' ' + t.stops() + ' ' + appliedCount(t.w, 'stream-stop') + ' ' + failed.join(' | '));
    });
    test('stream-stop', async check => {
        // Stop while the change's play loads its new stream: the load the stop empties resolves (a plain source), or
        // never settles (hls.js destroyed), or carries on and plays on the element taken away (its source still to set).
        const runs = await Promise.all([{}, { hls: true }, { early: true }].map(opts => streamStops(['stream-stop'], opts)));
        const hls = runs[1], had = hls.hlsMade();
        for (const t of runs) {
            await t.change();
            await t.info();
            await t.encodings();
        }
        await until(() => hls.hlsMade() > had, 30000); // the player loads hls.js a timer after it is handed the stream
        const loadingHls = hls.hlsLoading();
        await Promise.all(runs.map(t => t.stop()));
        check('stream-stop: a stop while the new stream loads: Jellyfin\'s own stop runs, once, its report at where the new stream starts (8:26; Jellyfin reads 0:00 then)', runs.every(t => stoppedAt(t, 5060000000) && !t.player.isChangingStream) &&
            loadingHls === 1 && hls.hlsLoading() === 0, runs.map(t => `${t.stops()} ${t.stopped()} ${t.videos()} ${t.player.isChangingStream}`).join(' | ') + ` ${had} ${loadingHls} ${hls.hlsLoading()}`);
        // The load's answer withheld (Jellyfin has stopped): no progress report from Jellyfin's handler on it.
        check('stream-stop: ...the load\'s answer withheld: no progress reported', runs.every(t => !t.answered() && !t.errors()), runs.map(t => t.progress().join()).join(' | '));
        const early = runs[2], destroyed = early.destroyed();
        await early.plays(); // the load on the element taken away plays after all
        // The destroy finds no element on the player any more (htmlVideoPlayer/plugin.js v12.4 963-1006): the fix
        // silences the one the stop took out of the page (left() is 0).
        check('stream-stop: a load that plays after all, on the player stopped meanwhile: the player\'s destroy called, nothing in the page plays, the element taken out of it silenced', early.destroyed() === destroyed + 1 && !early.playing() && early.left() === 0 && early.stops() === 1 && !early.answered() && !early.errors() && !early.w.__webClientFixes.failed.length,
            `${early.destroyed()} ${early.playing()} ${early.left()}`);
        check('stream-stop: counted once each', runs.every(t => appliedDetails(t.w, 'stream-stop').join() === 'carried out a Stop Jellyfin set aside while a stream change loaded'), runs.map(t => appliedDetails(t.w, 'stream-stop').join()).join(' | '));
    });
    test('stream-stop', async check => {
        // The same, its load failing after the stop (its source refused, on the element taken away: hls.js, destroyed,
        // reports nothing more), or playing after all once the player has begun the next item.
        const runs = await Promise.all([{ early: true }, { early: true }].map(opts => streamStops(['stream-stop'], opts)));
        const [failing, later] = runs;
        for (const t of runs) {
            await t.change();
            await t.info();
            await t.encodings();
            await t.stop();
        }
        await failing.fails();
        await wait(20);
        check('stream-stop: a load failing after the stop: Jellyfin not told (no playback error after a Stop)', !failing.errors() && stoppedAt(failing, 5060000000), `${failing.errors()}`);
        await later.next();
        const destroyed = later.destroyed();
        await later.plays(); // the abandoned load plays after all, on the element taken away, and the next item's
        check('stream-stop: a load playing after all once the next item has begun: that item left playing, the element taken out of the page silenced', later.destroyed() === destroyed && later.videos() === 1 && later.playing() && later.left() === 0 && appliedCount(later.w, 'stream-stop') === 1, `${later.destroyed() - destroyed} ${later.videos()} ${later.playing()} ${later.left()}`);
    });
    test('stream-stop', async check => {
        // The ended load's own hls.js, made after the stop and feeding the element out of the page, the next item begun
        // (so the player's destroy isn't called): destroyed and taken off the player; and one whose destroy throws
        // (hls.js's can: jellyfin-web guards the call, htmlMediaHelper.js v12.4 234-245): the element silenced and
        // emptied all the same.
        const runs = await Promise.all([1, 2].map(() => stoppedInTheWait()));
        const [fine, throwing] = runs, calls = [];
        for (const t of runs) {
            await t.go(0);
            const hls = t.player._hlsPlayer, destroy = hls.destroy;
            t.made = hls.media === t.out;
            hls.destroy = function () { calls.push(t === fine ? 'fine' : 'throwing'); if (t === throwing) { throw new Error('hls.js failing'); } return destroy.call(this); };
            await t.plays(); // the ended load
            t.off = t.player._hlsPlayer === null && t.outIs() === 'paused,muted,emptied';
            await t.go(1);
            await t.plays(); // the next item's
        }
        check('stream-stop: the ended load\'s hls.js, feeding the element out of the page: destroyed and off the player, the element silenced and emptied, the next item playing', calls.join() === 'fine,throwing' && runs.every(t => t.made && t.off && t.left() === 0 && t.playing() && t.videos() === 1), `${calls} ${runs.map(t => `${t.made} ${t.off} ${t.left()} ${t.playing()} ${t.videos()}`).join(' | ')}`);
        check('stream-stop: ...its destroy throwing: listed, the element silenced and emptied all the same', !fine.w.__webClientFixes.failed.length && throwing.w.__webClientFixes.failed.length === 1, `${fine.w.__webClientFixes.failed} | ${throwing.w.__webClientFixes.failed}`);
    });
    test('stream-stop', async check => {
        // Both plays past the player's destroyHlsPlayer (plugin.js v12.4 605) before either has its hls.js (both waiting
        // on the first download of it; seen live on 12.4): the ended load's is made first, and the next item's takes its
        // place on the player (582). It was handed to the player on the way, so it is found: destroyed, its element
        // emptied, the next item's left the player's.
        const t = await stoppedInTheWait();
        await t.go(0, 1);
        const [old, own] = t.Hls.instances.slice(-2), made = old.media === t.out && own.media === t.doc.querySelector('video') && t.player._hlsPlayer === own;
        await t.plays();
        check('stream-stop: the ended load\'s hls.js replaced on the player by the next item\'s: found all the same and destroyed, its element emptied; the next item\'s hls.js left the player\'s, playing',
            made && old.destroyed && t.outIs() === 'paused,muted,emptied' && t.player._hlsPlayer === own && !own.destroyed && t.left() === 0 && t.playing() && !t.w.__webClientFixes.failed.length,
            `${made} ${old.destroyed} ${t.outIs()} ${t.player._hlsPlayer === own} ${own.destroyed} ${t.left()} ${t.playing()} ${t.w.__webClientFixes.failed}`);
    });
    test('stream-stop', async check => {
        // The same where the fix can't follow the player's _hlsPlayer (here a property that can't be redefined): the ended
        // load's hls.js isn't found, and the next item's is left alone. An error on the element would have the next
        // item's hls.js recover (handleHlsJsMediaError, htmlMediaHelper.js v12.4 79-95): so the element, its source a
        // blob: address, is paused and muted but not emptied under its hls.js, and the player's own error listener,
        // which playWithPromise puts on it once it plays (211-213), is taken off. The error here: decoding (3).
        const t = await stoppedInTheWait({ parts: player => { Object.defineProperty(player, '_hlsPlayer', { value: null, writable: true, configurable: false }); } });
        await t.go(0, 1);
        const [old, own] = t.Hls.instances.slice(-2), made = old.media === t.out && t.player._hlsPlayer === own;
        await t.plays();
        t.media.fail(t.out, 3);
        await elementTurns();
        const failed = t.w.__webClientFixes.failed;
        check('stream-stop: the ended load\'s hls.js not found: the element paused and muted, the player\'s error listener off it, not emptied under it; the next item\'s hls.js left, playing',
            made && t.outIs() === 'paused,muted' && !t.out.autoplay && t.player._hlsPlayer === own && !own.destroyed && t.left() === 0 && t.playing() && !own.calls.length && failed.length === 1,
            `${made} ${own.calls} ${t.outIs()} ${t.out.autoplay} ${own.destroyed} ${t.left()} ${t.playing()} ${failed}`);
    });
    test('stream-stop', async check => {
        // The next item already playing as the ended load goes on: Jellyfin's own destroyHlsPlayer (plugin.js v12.4 605)
        // ends the next item's hls.js before the fix can act, and that item stops (a limit). The ended load is silenced
        // all the same, its hls.js destroyed and off the player: none is left running.
        const t = await stoppedInTheWait();
        await t.go(1);
        await t.plays();
        const own = t.player._hlsPlayer, before = t.playing();
        await t.go(0);
        const cut = own.destroyed && t.player._hlsPlayer.media === t.out;
        await t.plays();
        check('stream-stop: the ended load going on over the next item (Jellyfin ends that item\'s hls.js): silenced, no hls.js left running', before && cut && !t.playing() && t.hlsLoading() === 0 && t.player._hlsPlayer === null && t.outIs() === 'paused,muted,emptied' && t.left() === 0 && !t.w.__webClientFixes.failed.length,
            `${before} ${cut} ${t.playing()} ${t.hlsLoading()} ${t.player._hlsPlayer} ${t.outIs()} ${t.left()} ${t.w.__webClientFixes.failed}`);
    });
    test('stream-stop', async check => {
        // Another plugin's player that playbackManager drives the same way (a stream change with isChangingStream): Stop
        // during its change is left to Jellyfin as it is (12.4 sets it aside; that plugin handles it for itself): its play
        // isn't wrapped, nothing is carried out, kept from playing, counted or judged.
        const runs = await Promise.all(['f=stream-stop', 'f=&c=stream-stop'].map(f => streamStops(f, { other: true })));
        for (const t of runs) {
            await t.change();
            await t.info();
            await t.stop();
        }
        check('stream-stop: another plugin\'s player stopped during a change: its play not wrapped', runs.every(t => t.player.play === t.ownPlay && !t.player.__wcfStop));
        check('stream-stop: ...the stop set aside by Jellyfin, as 12.4 does: not carried out here', runs.every(t => !t.stops() && !t.stopped().length && t.pm._currentPlayer === t.player && t.player.isChangingStream === true && !appliedCount(t.w, 'stream-stop')), runs.map(t => `${t.stops()} ${t.stopped()} ${t.player.isChangingStream}`).join(' | '));
        for (const t of runs) { await t.encodings(); }
        check('stream-stop: ...the change then going on into Jellyfin\'s play, not kept from it; nothing counted or told', runs.every(t => t.loaded() === 1 && !appliedCount(t.w, 'stream-stop') && !checks(t.posts).length), runs.map(t => `${t.loaded()} ${checks(t.posts)}`).join(' | '));
    });
    test('stream-stop', async check => {
        // Off: 12.4 as it is.
        const runs = await Promise.all([1, 2].map(() => streamStops([])));
        const [waiting, loading] = runs;
        await waiting.change();
        await waiting.info();
        await waiting.stop();
        await waiting.encodings();
        await waiting.plays();
        await loading.change();
        await loading.info();
        await loading.encodings();
        await loading.stop();
        check('stream-stop: off, stopped during the stopActiveEncodings wait: the new stream plays in a new video, no stop reported (the bug the fix is for)', waiting.playing() && waiting.videos() === 1 && !waiting.stops() && !waiting.stopped().length && waiting.pm._currentPlayer === waiting.player && waiting.queue() === 1, `${waiting.playing()} ${waiting.videos()} ${waiting.stops()} ${waiting.stopped()} ${waiting.queue()}`);
        check('stream-stop: off, stopped while it loads: nothing plays, yet playbackManager still has it, no stop reported', !loading.playing() && !loading.videos() && !loading.stops() && loading.pm._currentPlayer === loading.player && loading.queue() === 1);
        check('stream-stop: off: the player\'s play untouched', runs.every(t => t.player.play === t.ownPlay && !appliedCount(t.w, 'stream-stop')));
    });
    test('stream-stop', async check => {
        // Checking: 12.4 and a Jellyfin that stops during a change (onPlaybackStopped doesn't wait for it), each stopped
        // during the stopActiveEncodings wait and while the new stream loads.
        const runs = await Promise.all([{}, {}, { handles: true }, { handles: true }].map(opts => streamStops('f=&c=stream-stop', opts)));
        const [waiting, loading, handlesWaiting, handlesLoading] = runs;
        for (const t of runs) {
            await t.change();
            await t.info();
        }
        await waiting.stop();
        check('stream-stop check: a stop set aside during the stopActiveEncodings wait: the bug at once, and stopped', checksOf(waiting) === 'stream-stop:bug' && stoppedAt(waiting, 5060000000), checksOf(waiting));
        await handlesWaiting.stop();
        for (const t of [loading, handlesLoading]) {
            await t.encodings();
            await t.stop();
        }
        await waiting.encodings();
        await handlesWaiting.encodings();
        check('stream-stop check: 12.4: the bug (the change left over after the stop counted, not told again), and stopped', [waiting, loading].every(t => checksOf(t) === 'stream-stop:bug' && stoppedAt(t, 5060000000)), [waiting, loading].map(t => checksOf(t) + ' ' + t.stops()).join(' | '));
        check('stream-stop check: a Jellyfin stopping during a change, at either moment: a clean pass, nothing done', [handlesWaiting, handlesLoading].every(t => checksOf(t) === 'stream-stop:clean' && t.stops() === 1 && !appliedCount(t.w, 'stream-stop')), [handlesWaiting, handlesLoading].map(t => checksOf(t)).join(' | '));
    });
    test('stream-stop', async check => {
        const runs = await Promise.all([{}, { handles: true }].map(opts => streamStops('f=&w=stream-stop', opts)));
        for (const t of runs) {
            await t.change();
            await t.info();
            await t.stop();
            await t.encodings();
        }
        const [buggy, fixed] = runs;
        check('stream-stop watch: 12.4: the bug reported, the fix back on, and stopped', checksOf(buggy) === 'stream-stop:bug' && modeOf(buggy.w, 'stream-stop') === 'fix' && stoppedAt(buggy, 5060000000), checksOf(buggy));
        check('stream-stop watch: a Jellyfin without the bug: nothing reported, still watching, stopped by Jellyfin', !fixed.posts.length && modeOf(fixed.w, 'stream-stop') === 'watch' && fixed.stops() === 1 && !appliedCount(fixed.w, 'stream-stop'));
    });
    test('stream-stop', async check => {
        // A change with no stop, a stop with no change, and the player's own 'stopped' during a change (not the user's).
        const runs = await Promise.all([1, 2, 3].map(() => streamStops('f=&c=stream-stop')));
        const [change, plain, own] = runs;
        await change.change();
        await change.info();
        await change.encodings();
        await change.plays();
        check('stream-stop: a change with no stop: its new stream plays, Jellyfin\'s handler runs on its play (progress reported)', change.playing() && change.loaded() === 1 && !change.player.isChangingStream && change.answered() === 1 && change.pm._currentPlayer === change.player && !change.stops(), `${change.playing()} ${change.loaded()} ${change.progress()} ${change.stops()}`);
        await plain.stop();
        check('stream-stop: a stop with no change: Jellyfin\'s own, as it is', stoppedAt(plain, 5060000000));
        await own.change();
        await own.info();
        await own.encodings();
        own.ev.trigger(own.player, 'stopped', [{}]); // the player's own, as the old stream ends, say
        await wait(20);
        await own.plays();
        check('stream-stop: the player\'s own \'stopped\' during a change: left to Jellyfin, which plays the new stream', own.playing() && !own.stops() && own.pm._currentPlayer === own.player, `${own.playing()} ${own.stops()} ${own.loaded()}`);
        check('stream-stop: none of them counted or judged', runs.every(t => !appliedCount(t.w, 'stream-stop') && !checks(t.posts).length));
    });
    test('stream-stop', async check => {
        // Stopped during the change's PlaybackInfo request, before Jellyfin sets its flag: Jellyfin stops, then the
        // change goes on, its new stream into the stopped player.
        const runs = await Promise.all(['f=stream-stop', 'f=&c=stream-stop', 'f='].map(f => streamStops(f)));
        const [on, checking, off] = runs;
        for (const t of runs) {
            await t.change();
            await t.stop();
            await t.info();
        }
        check('stream-stop: a stop during the change\'s PlaybackInfo request: Jellyfin\'s own stop (as 12.4 does)', runs.every(t => t.stops() === 1 && t.stopped().join() === '5060000000'));
        await off.plays();
        check('stream-stop: off: the change then plays its new stream in a new video, and Jellyfin reports the item playing again', off.playing() && off.videos() === 1 && off.answered() === 1, `${off.playing()} ${off.videos()} ${off.progress()} ${off.loaded()}`);
        check('stream-stop: on: the change left over isn\'t started, nothing reported after the stop', [on, checking].every(t => !t.loaded() && !t.videos() && !t.answered() && appliedCount(t.w, 'stream-stop') === 1));
        check('stream-stop check: that is the bug', checksOf(checking) === 'stream-stop:bug' && !checks(on.posts).length);
        // The next item on that player: played as Jellyfin plays it, and its own changes too.
        await on.next();
        await on.plays();
        await on.change();
        await on.info();
        await on.encodings();
        await on.plays();
        const last = on.handed[on.handed.length - 1];
        check('stream-stop: the next item, and a change in it: played', on.playing() && on.loaded() === 2 && on.answered() === 1 && last.item.Id === 'film2' && last.resetSubtitleOffset === false && last.started && appliedCount(on.w, 'stream-stop') === 1, `${on.loaded()} ${on.answered()}`);
    });
    test('stream-stop', async check => {
        // The audio player fading out (12.4's htmlAudioPlayer): its 'stopped' comes as its stop settles, the change's
        // play having begun during the fade.
        const t = await streamStops(['stream-stop'], { song: true });
        await t.change();
        await t.info();
        await t.stop();
        await t.encodings(); // the change's play, as it fades out
        const during = `${t.stops()} ${t.player._isFadingOut}`;
        await until(() => t.stops(), 30000);
        await wait(20);
        check('stream-stop: the audio player\'s fade: its \'stopped\' after the change\'s play began: stopped, once', t.stops() === 1 && t.stopped().join() === '5060000000' && !t.pm._currentPlayer && appliedCount(t.w, 'stream-stop') === 1 && during === '0 true', `${t.stops()} ${t.stopped()} ${during} ${appliedDetails(t.w, 'stream-stop')}`);
    });
    test('stream-stop', async check => {
        // With stream-position and stream-speed, which wrap playbackManager's changes, the player's currentTime and (the
        // video player's) play: the three share the play's wrapper, each doing its part (speedChanges, in stream-speed's
        // tests).
        const t = await speedChanges(['stream-position', 'stream-speed', 'stream-stop']);
        await t.changes();
        await audioTrack(t); // during the reload: stream-position answers 8:26
        await t.plays();
        await t.reload(); // the second change's
        await t.plays();
        check('stream-stop with stream-position and stream-speed: both changes at 8:26, each reload playing at 1.5x', t.reads().join() === '5060000000,5060000000' && t.rate() === 1.5 && t.sets.join() === '1.5,1.5' && appliedCount(t.w, 'stream-position') === 1 && appliedCount(t.w, 'stream-speed') === 2 && !appliedCount(t.w, 'stream-stop'), t.reads().join() + ' ' + t.sets.join());
        const wrapped = t.player.play;
        t.w.Events.trigger(t.pm, 'playbackstart', [t.player, {}]);
        check('stream-stop with stream-speed: one wrapper on the player\'s play, put there once', wrapped === t.player.play && wrapped !== t.ownPlay);
        t.w.close();
        // And a stop while a reload loads, all three on.
        const u = await streamStops(['stream-position', 'stream-speed', 'stream-stop']);
        await u.change();
        await u.info();
        await u.encodings();
        await u.stop();
        check('stream-stop with stream-position and stream-speed: a stop while the new stream loads: stopped, once', stoppedAt(u, 5060000000) && appliedCount(u.w, 'stream-stop') === 1);
    });
    test('stream-stop', async check => {
        // stream-speed and stream-stop both wrapping the video player's play, at 1.5x: a change that plays, then one
        // stopped while it loads.
        const t = await streamStops(['stream-speed', 'stream-stop'], { speed: '1.5' });
        const wrapped = t.player.play;
        t.ev.trigger(t.pm, 'playbackstart', [t.player]); // as for the next item
        check('stream-stop with stream-speed: each fix\'s wrapper on the player\'s play, put there once', t.player.__wcfSpeed && t.player.__wcfStop && wrapped === t.player.play && wrapped !== t.ownPlay);
        await t.change();
        await t.info();
        await t.encodings();
        await t.plays();
        await wait(20);
        check('stream-stop with stream-speed: a change that plays: 1.5x again, Jellyfin answered (progress reported), no stop', t.player.getPlaybackRate() === 1.5 && t.sets.join() === '1.5' && t.answered() === 1 && !t.stops() && appliedCount(t.w, 'stream-speed') === 1 && !appliedCount(t.w, 'stream-stop'), `${t.sets} ${t.progress()}`);
        await t.change();
        await t.info();
        await t.encodings();
        await t.stop();
        await wait(20);
        check('stream-stop with stream-speed: the next stopped while it loads: stopped, once, at 8:26, no speed set on the player torn down', stoppedAt(t, 5060000000) && appliedCount(t.w, 'stream-stop') === 1 && t.sets.join() === '1.5' && t.answered() === 1, `${t.stops()} ${t.stopped()} ${t.sets}`);
    });
    test('stream-stop', async check => {
        // A stop whose promise never settles, then the next item and a change in it, and the player's own 'stopped'
        // during that change (not the user's: left to Jellyfin). Two such stops:
        // - cut: 12.4's audio player, its fade cut short by the next item's stop, whose 'stopped' Jellyfin doesn't hear
        //   (onPlaybackChanging unbinds it): no playbackstop before the next item's;
        // - heard: a video player whose stop fires its 'stopped', which Jellyfin hears, and answers nothing (a stand-in).
        const run = async (opts, before) => {
            const t = await streamStops('f=&c=stream-stop', opts), settled = [];
            t.pm.stop(t.player).then(() => settled.push(1), () => settled.push(1));
            await turns();
            const stopped = t.stops();
            await t.next();
            await t.plays();
            await t.change();
            await t.info();
            await t.encodings();
            t.ev.trigger(t.player, 'stopped', [{}]);
            await wait(20);
            await t.plays();
            return { ok: !settled.length && stopped === before && t.playing() && t.stops() === 1 && t.pm._currentPlayer === t.player && t.answered() === 1 && !appliedCount(t.w, 'stream-stop') && !checks(t.posts).length,
                detail: `${settled.length} ${stopped} ${t.playing()} ${t.stops()} ${t.answered()} ${checks(t.posts)}` };
        };
        const [cut, heard] = await Promise.all([run({ song: true }, 0), run({ parts: player => {
            const stop = player.stop;
            player.stop = function () { stop.apply(this, arguments); return new Promise(() => {}); };
        } }, 1)]);
        check('stream-stop: after a stop that never settles, the player\'s own \'stopped\' during a change: left to Jellyfin, which plays the new stream', cut.ok && heard.ok, `${cut.detail} | ${heard.detail}`);
    });

    test('stream-stop', async check => {
        // Another item picked at once during a change, after a Stop during its PlaybackInfo request (which 12.4 handles)
        // or without one: the change goes on, its old item's stream reaching the player after the next item's first play.
        // Fixed and checked: not started, the next item left playing and the player's stream and flag as that item has
        // them (its own Stop then carried out by Jellyfin); off, the old item's stream plays over the next one.
        const runs = await Promise.all(['f=stream-stop', 'f=&c=stream-stop', 'f=stream-stop', 'f='].map(f => streamStops(f)));
        const [stopped, asked, unstopped, off] = runs, own = new Map();
        const item = t => (t.pm.getPlayerState(t.player).NowPlayingItem || {}).Id;
        const tracks = t => `${t.player.audioStreamIndex} ${t.player.subtitleStreamIndex} ${t.player.maxStreamingBitrate}`;
        for (const t of runs) {
            // the film's other audio track (the next film's own is 1), or its subtitles to burn in (the next film's: none)
            await t.change(() => (t === asked || t === unstopped ? t.pm.setSubtitleStreamIndex(4) : t.pm.setAudioStreamIndex(2)));
            if (t !== unstopped) { await t.stop(); }
            await t.next();
            await t.plays();
            own.set(t, tracks(t)); // as onPlaybackStarted set them, from its media source
            await t.info();
            await t.encodings();
        }
        const fixed = [stopped, asked, unstopped];
        check('stream-stop: a change of the item before reaching the player after the next item\'s first play: not started, the next item left playing', fixed.every(t => t.loaded() === 1 && t.playing() && item(t) === 'film2'),
            fixed.map(t => `${t.loaded()} ${item(t)}`).join(' | '));
        check('stream-stop: ...with the next item\'s tracks and bitrate, not the ones the old change asked for', fixed.every(t => tracks(t) === own.get(t) && t.player.audioStreamIndex === 1 && t.player.subtitleStreamIndex === undefined) && tracks(off) !== own.get(off), fixed.concat(off).map(t => own.get(t) + ' > ' + tracks(t)).join(' | '));
        check('stream-stop: ...the player\'s flag cleared, counted once (after a Stop or without one)', fixed.every(t => t.player.isChangingStream === false && appliedCount(t.w, 'stream-stop') === 1) &&
            /item before/.test(appliedDetails(unstopped.w, 'stream-stop')[0]), fixed.map(t => `${t.player.isChangingStream} ${appliedCount(t.w, 'stream-stop')}`).join(' | '));
        check('stream-stop check: ...judged the bug', checksOf(asked) === 'stream-stop:bug', checksOf(asked));
        const stops = unstopped.stops(), reports = unstopped.stopped().length; // the item before had its own, as the next was picked
        await unstopped.stop();
        check('stream-stop: ...and the next item\'s own Stop then carried out by Jellyfin', unstopped.stops() === stops + 1 && unstopped.stopped().length === reports + 1, `${unstopped.stops()} ${unstopped.stopped()}`);
        check('stream-stop: off: the old item\'s stream plays over the next one, which Jellyfin then has as playing (the bug the fix is for)', off.loaded() === 2 && item(off) === 'film1', `${off.loaded()} ${item(off)}`);
    });
    test('stream-stop', async check => {
        // Another item picked for another player during a change (a song while a video's quality changes): Jellyfin stops
        // the video player itself (onPlaybackChanging, no Stop), then the change's answer comes. Fixed and checked: not
        // started, the player left stopped (no stream, the flag cleared); off, the old video plays over the song.
        const runs = await Promise.all(['f=stream-stop', 'f=&c=stream-stop', 'f='].map(f => streamStops(f)));
        const [fixed, asked, off] = runs;
        for (const t of runs) {
            await t.change();
            await t.elsewhere();
            await t.info();
        }
        check('stream-stop: a change reaching a player Jellyfin stopped for another player\'s item: not started, the player left without a stream, its flag cleared', [fixed, asked].every(t => !t.loaded() && !t.videos() && t.player.streamInfo === null && t.player.isChangingStream === false),
            [fixed, asked].map(t => `${t.loaded()} ${t.videos()} ${t.player.isChangingStream}`).join(' | '));
        check('stream-stop: ...counted, and judged the bug while checking', appliedDetails(fixed.w, 'stream-stop').join() === 'kept a stream change from playing after the player stopped' && checksOf(asked) === 'stream-stop:bug',
            `${appliedDetails(fixed.w, 'stream-stop')} ${checks(asked.posts)}`);
        check('stream-stop: off: the old video plays over the other player\'s item (the bug the fix is for)', off.loaded() === 1 && off.videos() === 1, `${off.loaded()} ${off.videos()}`);
    });
    test('stream-stop', async check => {
        // A player stopped before its first playbackstart (a first load stopped while it loads), so before its play is
        // wrapped: then its next item, and a change in it.
        // The first play never settles, as hls.js destroyed while it loads leaves it: no start is announced for it.
        let plays = 0;
        const t = await streamStops('f=&c=stream-stop', { unannounced: true, parts: player => {
            const play = player.play;
            player.play = function () { const answer = play.apply(this, arguments); return plays++ ? answer : new Promise(() => {}); };
        } });
        await t.stop();
        const wrapped = !!t.player.__wcfStop;
        await t.next();
        await t.plays();
        await t.change();
        await t.info();
        await t.encodings();
        await t.plays();
        check('stream-stop: a player stopped before its play was wrapped, then a change in its next item: played, nothing judged', !wrapped && t.playing() && t.loaded() === 2 && t.answered() === 1 && !t.player.isChangingStream && t.pm._currentPlayer === t.player && !appliedCount(t.w, 'stream-stop') && !checks(t.posts).length, `${t.loaded()} ${t.progress()} ${checks(t.posts)}`);
    });
    test('stream-stop', async check => {
        // 12.4's audio player fading out for a Stop during a change, then another song picked within the fade:
        // onPlaybackChanging unbinds onPlaybackStopped and stops the player (stop(false)), which fires 'stopped'.
        let t = null, after = null; // after Jellyfin's own stop(false): whether a stop was carried out, and the flag
        t = await streamStops('f=&c=stream-stop', { song: true, parts: player => {
            const stop = player.stop;
            player.stop = function (destroy) {
                const before = t && t.stops(), answer = stop.apply(this, arguments);
                if (destroy === false) { after = `${t.stops() - before} ${player.isChangingStream}`; }
                return answer;
            };
        } });
        await t.change();
        await t.info();
        await t.stop();
        const fading = t.player._isFadingOut;
        await t.next();
        check('stream-stop check: a \'stopped\' Jellyfin isn\'t listening to (onPlaybackChanging\'s stop during a fade): not the bug, the flag left to Jellyfin', fading && after === '0 true' && !checks(t.posts).length && !appliedCount(t.w, 'stream-stop'), `${fading} ${after} ${checks(t.posts)}`);
    });
    test('stream-stop', async check => {
        // Stop while the change's play loads, one of Jellyfin's playbackstop listeners throwing (remotecontrol.js's, with
        // nowplaying-stop off): the stop carried out all the same, and the load it ended still withheld from Jellyfin.
        const t = await streamStops(['stream-stop'], { early: true });
        await t.change();
        await t.info();
        await t.encodings();
        t.ev.on(t.pm, 'playbackstop', () => { throw new TypeError('Cannot read properties of null'); });
        await t.stop();
        const destroyed = t.destroyed();
        await t.plays(); // the load ended by the stop plays after all, on the element taken out of the page, which the fix silences (left())
        check('stream-stop: a playbackstop listener failing in the stop carried out: counted, the ended load\'s answer withheld', t.destroyed() === destroyed + 1 && t.stops() === 1 && t.stopped().join() === '5060000000' && !t.answered() && !t.playing() && t.left() === 0 && appliedCount(t.w, 'stream-stop') === 1,
            `${t.stops()} ${t.answered()} ${t.playing()} ${t.left()} ${appliedCount(t.w, 'stream-stop')}`);
    });

    // ================================================================ stream-early (not reported)
    // jellyfin-web 12.4's playbackManager and video player (jellyfinPlayback) with a film whose first stream plays
    // directly and loads until firstPlays(), and a change of audio track (opts.bitrate: of quality, asking for no
    // track) made before then, which the server answers with a transcode: setSrcIntoPlayer makes the change's stream
    // the player's and hands it to the player, whose new source ends the first play; that play's answer then has
    // onPlaybackStarted put the first stream back, with its media source's default tracks. changePlays(): the change's
    // stream plays. seen: the player's stream at each playbackstart, as a listener of Jellyfin's sees it; asked: the
    // tracks and bitrate on the player as the change was handed to it; tracks(): those it has now.
    // opts.registered: the player registered once the fixes are there, so that its play is wrapped from the first item
    // on (else it has been playbackManager's from the start). opts.hlsLate: a browser playing HLS through hls.js, which
    // the video player loads before the change has its source, the first stream playing meanwhile. opts.firstLast: the
    // first stream's source set after the change's (its play held back). opts.kept: a Jellyfin that keeps the change
    // (a stand-in: the player refuses the first stream over a reload of the same item). opts.other: another plugin's
    // player. opts.noChange: no change made. opts.before: the film before still has a change on its way as this one
    // starts, which then reaches the player.
    // a browser that plays the film as it is, but only with its first audio track: the other is the server's to transcode
    const EITHER = { DirectPlayProfiles: DIRECT_PLAY.DirectPlayProfiles, TranscodingProfiles: [{ Type: 'Video', Container: 'ts', Protocol: 'hls', VideoCodec: 'h264', AudioCodec: 'aac' }],
        CodecProfiles: [{ Type: 'VideoAudio', Conditions: [{ Condition: 'Equals', Property: 'IsSecondaryAudio', Value: 'false' }] }] };
    const twoTracks = id => Object.assign(filmItem(id), { MediaStreams: TRACKS, DefaultAudioStreamIndex: 1 });
    async function earlyChange(fixes, opts = {}) {
        const handed = [], seen = [];
        let heldBack = null, asked = null;
        const choices = player => `${player.audioStreamIndex} ${player.subtitleStreamIndex} ${player.maxStreamingBitrate}`;
        const t = await jellyfinPlayback(fixes, {
            profile: EITHER, hls: opts.hlsLate, registered: opts.registered, pm: { hold: ['changeInfo', 'stopEncoding'] },
            players: p => {
                const used = opts.other ? p.another('otherplayer', 'video') : p.video, play = used.play;
                used.play = function (streamInfo) {
                    handed.push(streamInfo);
                    if (streamInfo.resetSubtitleOffset === false) { asked = choices(used); }
                    if (opts.firstLast && handed.length === 1) {
                        return new Promise(resolve => { heldBack = () => resolve(play.call(used, streamInfo)); });
                    }
                    return play.apply(this, arguments);
                };
                if (opts.kept) {
                    let stream = null;
                    Object.defineProperty(used, 'streamInfo', { configurable: true, get: () => stream, set: v => {
                        if (!(stream && v && stream.resetSubtitleOffset === false && v.resetSubtitleOffset !== false && v.item.Id === stream.item.Id)) { stream = v; }
                    } });
                }
                return opts.other ? [used] : [p.audio, used];
            }
        });
        const pm = t.pm, player = pm.getPlayers().find(p => p.canPlayMediaType('Video'));
        t.media.defaultDuration = undefined;
        t.w.Events.on(player, 'playbackstart', () => seen.push(player.streamInfo));
        const answered = t.answerChange, element = t.lastElement;
        // the change: the film's other audio track; opts.subtitles: its subtitles to burn in; opts.bitrate: a lower quality
        const ask = () => {
            if (opts.bitrate) { pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }, player); } else if (opts.subtitles) { pm.setSubtitleStreamIndex(4, player); } else { pm.setAudioStreamIndex(2, player); }
        };
        if (opts.before) {
            t.media.defaultDuration = 600;
            pm.play({ items: [twoTracks('film0')] });
            await t.started(0);
            t.media.defaultDuration = undefined;
            pm.setAudioStreamIndex(2, player);
            await turns();
        }
        pm.play({ items: [twoTracks('film1')] });
        await until(() => handed.some(streamInfo => streamInfo.item.Id === 'film1'), 30000);
        await turns();
        const first = handed[handed.length - 1];
        if (opts.hlsLate) {
            // the first stream's 'playing' is the fake element's third timer from here: the change is handed to the player
            // a timer before it, so hls.js (a timer's turn to load) has the change's source after the first stream started
            t.media.metadata(element(), 600);
            ask();
            for (let i = 0; i < 2; i++) { await sleep(0); }
            await answered();
        } else if (!opts.noChange) {
            if (!opts.before) { ask(); }
            await turns();
            await answered();
        }
        if (heldBack) { heldBack(); await turns(); }
        if (opts.noChange || opts.firstLast) { t.media.metadata(element(), 600); }
        await until(() => seen.length, 30000);
        await turns();
        const change = handed.find(streamInfo => streamInfo.resetSubtitleOffset === false) || null;
        const changePlays = async () => {
            t.manifests();
            t.media.metadata(element(), 600);
            await elementTurns();
        };
        return Object.assign(t, { player, first, change, seen, changePlays, asked: () => asked, tracks: () => choices(player) });
    }
    test('stream-early', async check => {
        // A fix failing on a player as pluginManager registers it (here a player whose id can't be read): the player as
        // Jellyfin has it, nothing thrown, the failure listed.
        const s = await setup(['stream-early'], { events: jellyfinEvents() });
        const ev = s.w.Events, pluginManager = {};
        ev.on(pluginManager, 'registered', (e, plugin) => { plugin.isLocalPlayer = true; });
        const player = { get id() { throw new Error('no id'); } };
        const threw = throws(() => ev.trigger(pluginManager, 'registered', [player]));
        const failed = s.w.__webClientFixes.failed;
        check('stream-early: a fix failing on a player as it is registered: Jellyfin\'s listener had it, nothing thrown, the failure listed', !threw && player.isLocalPlayer === true && failed.includes('could not hook the event registered: no id'), threw + ' ' + failed.join(' | '));
    });
    test('stream-early', async check => {
        // Two fixes stepping into a player as it is registered, the later one's step (stream-early's) failing after it
        // handed on (a player refusing its mark): the other (early-tracks) still steps in, nothing thrown, it's listed.
        const s = await setup(['stream-early', 'early-tracks'], { events: jellyfinEvents() });
        const ev = s.w.Events, pluginManager = {};
        ev.on(pluginManager, 'registered', (e, plugin) => { plugin.isLocalPlayer = true; });
        const player = { id: 'htmlaudioplayer', play() { return Promise.resolve(); }, getDeviceProfile() {} };
        Object.defineProperty(player, '__wcfEarlyPlay', { get: () => undefined, set() { throw new Error('refused'); } });
        const threw = throws(() => ev.trigger(pluginManager, 'registered', [player]));
        const failed = s.w.__webClientFixes.failed;
        check('stream-early: one fix failing on a player as it is registered: the other still steps in, Jellyfin\'s listener had it, nothing thrown, the failure listed', !threw && player.isLocalPlayer === true && player.__wcfTracksPlay === true && failed.includes('could not hook the event registered: refused'), threw + ' ' + player.__wcfTracksPlay + ' ' + failed.join(' | '));
    });
    test('stream-early', async check => {
        const runs = await Promise.all(['f=stream-early', 'f=&c=stream-early', 'f=&w=stream-early', 'f='].map(f => earlyChange(f)));
        const [fixed, asked, watched, off] = runs;
        check('stream-early: the first stream put back over a change that plays: the change made the player\'s stream again, before Jellyfin\'s listeners', [fixed, asked].every(t => t.change && t.player.streamInfo === t.change && t.seen[0] === t.change),
            [fixed, asked].map(t => `${t.player.streamInfo.playMethod} ${t.seen[0] && t.seen[0].playMethod}`).join(' | '));
        check('stream-early: ...with the start stamped on the first stream, counted once', fixed.first.playbackStartTimeTicks > 0 && fixed.change.playbackStartTimeTicks === fixed.first.playbackStartTimeTicks && appliedCount(fixed.w, 'stream-early') === 1 &&
            /Transcode, not the first stream's DirectPlay/.test(appliedDetails(fixed.w, 'stream-early')[0]), appliedDetails(fixed.w, 'stream-early').join());
        check('stream-early check: ...the bug', checksOf(asked) === 'stream-early:bug', checksOf(asked));
        check('stream-early watch: the bug reported, and the fix back on (repaired)', checksOf(watched) === 'stream-early:bug' && watched.player.streamInfo === watched.change && modeOf(watched.w, 'stream-early') === 'fix',
            checksOf(watched));
        check('stream-early: off: Jellyfin goes back to the first stream (the bug the fix is for)', off.change && off.player.streamInfo === off.first && off.seen[0] === off.first);
    });
    test('stream-early', async check => {
        // A Jellyfin that keeps the change: a clean pass. The first stream's source set last (its player waited longer for
        // it): the first stream plays, and Jellyfin's books are right. A reload of another item; another plugin's player;
        // an item's first play with no change: all left as Jellyfin has them, nothing counted or judged.
        const runs = await Promise.all([{ kept: true }, { firstLast: true }, { before: true }, { other: true }, { noChange: true }].map(o => earlyChange('f=&c=stream-early', o)));
        const [kept, firstLast, otherItem, other, noChange] = runs;
        check('stream-early check: Jellyfin keeping the change: a clean pass', kept.change && kept.player.streamInfo === kept.change && checksOf(kept) === 'stream-early:clean' && !appliedCount(kept.w, 'stream-early'), checksOf(kept));
        check('stream-early: the first stream\'s source set last: the first stream left as the player\'s, nothing judged', firstLast.change && firstLast.player.currentSrc().indexOf(firstLast.first.url) === 0 && firstLast.player.streamInfo === firstLast.first && !checks(firstLast.posts).length && !appliedCount(firstLast.w, 'stream-early'), checksOf(firstLast));
        check('stream-early: a reload of another item, another plugin\'s player, or an item\'s first play with no change: left alone', otherItem.change.item.Id === 'film0' && other.change && !noChange.change && [otherItem, other, noChange].every(t => t.player.streamInfo === t.first && !checks(t.posts).length && !appliedCount(t.w, 'stream-early')),
            [otherItem, other, noChange].map(t => `${t.player.streamInfo === t.first} ${t.change && t.change.item.Id} ${checksOf(t)}`).join(' | '));
    });
    test('stream-early', async check => {
        // The player registered once the fixes are there (its play wrapped from the first item on): the change's tracks
        // and bitrate kept with its stream. Its source set after the first stream started (hls.js loading): left at
        // playbackstart, the change made the player's stream as it plays, before Jellyfin's progress report. Another
        // plugin's player registered: its play left alone.
        const runs = await Promise.all([['f=stream-early', {}], ['f=&c=stream-early', { hlsLate: true, subtitles: true }], ['f=', { hlsLate: true }],
            ['f=stream-early', { other: true }], ['f=stream-early', { bitrate: true }], ['f=stream-early', { subtitles: true }]].map(([f, o]) => earlyChange(f, Object.assign({ registered: true }, o))));
        const [fixed, late, off, other, unasked, subs] = runs;
        // a change of subtitles (burned in) reached the player as asked: its audio track unset then, Jellyfin's default after
        const burnedIn = t => /^undefined 4 /.test(t.asked()) && t.player.subtitleStreamIndex === 4;
        const atStart = runs.map(t => t.player.streamInfo);
        for (const t of runs) { await t.changePlays(); }
        // what Jellyfin reported as the change played: the play method of the player's stream then
        const reported = t => t.pm.reports.filter(r => r.kind === 'progress').map(r => r.PlayMethod).pop();
        check('stream-early: registered: the change made the player\'s stream with the tracks and bitrate it asked for', atStart[0] === fixed.change && fixed.player.streamInfo === fixed.change && fixed.tracks() === fixed.asked() && fixed.player.audioStreamIndex === 2 && appliedCount(fixed.w, 'stream-early') === 1 &&
            subs.player.streamInfo === subs.change && burnedIn(subs),
            `${fixed.player.streamInfo.playMethod} ${fixed.asked()} > ${fixed.tracks()} | ${subs.asked()} > ${subs.tracks()}`);
        check('stream-early: the change\'s source set after the first stream started: left at playbackstart, then the change made the player\'s stream as it played, before the progress report', late.seen[0] === late.first && atStart[1] === late.first && late.player.streamInfo === late.change && burnedIn(late) && reported(late) === 'Transcode',
            `${atStart[1].playMethod} ${late.player.streamInfo.playMethod} ${late.asked()} > ${late.tracks()} ${reported(late)}`);
        check('stream-early check: ...the bug, once', checksOf(late) === 'stream-early:bug', checksOf(late));
        check('stream-early: off: the first stream and its default tracks kept over the change that plays (the bug the fix is for)', off.player.streamInfo === off.first && off.player.audioStreamIndex === 1 && reported(off) === 'DirectPlay', `${off.asked()} > ${off.tracks()} ${reported(off)}`);
        check('stream-early: a change that asked for no tracks: the defaults Jellyfin set kept, its bitrate put back', unasked.player.streamInfo === unasked.change && unasked.player.audioStreamIndex === 1 && unasked.player.maxStreamingBitrate === 3e6, `${unasked.asked()} > ${unasked.tracks()}`);
        check('stream-early: another plugin\'s player: its play left as it is', !Object.prototype.hasOwnProperty.call(other.player, '__wcfEarlyPlay') && other.player.streamInfo === other.first && !appliedCount(other.w, 'stream-early'));
    });

    // ================================================================ next-twice (not reported)
    // jellyfin-web 12.4's playbackManager and players (jellyfinPlayback) with a queue playing: songs(n) or films(n).
    // An item on its way waits for the server's answer: answer() lets the oldest go, as far as its start; settle()
    // answers every one, the ones that follow too. next(): the now-playing bar's Next (naming the current player).
    // ends(): the song playing ends by itself, as far as Jellyfin's own nextTrack (user()). reached: the nextTrack
    // calls that reached Jellyfin; loads(): the items handed to a player; place(): the queue's place, from 0.
    // opts.other: Jellyfin's audio player is another plugin's; opts.syncPlay: in a SyncPlay group; opts.moves: a
    // Jellyfin that moves the queue's place as Next is pressed; opts.errorDelay: how long Jellyfin waits before it
    // handles a failed play (100 ms in 12.4), 0 if not given.
    async function nextTwices(fixes, opts = {}) {
        const starts = [];
        let reached = 0;
        const t = await jellyfinPlayback(fixes, {
            pm: { hold: ['playbackInfo', 'user'], errorDelay: opts.errorDelay || 0 },
            players: opts.other ? p => [p.another('otherplayer'), p.video] : undefined,
            made: pm => {
                const nextTrack = pm.nextTrack;
                pm.nextTrack = function () {
                    reached++;
                    const info = pm._playQueueManager.getNextItemInfo();
                    const answer = nextTrack.apply(this, arguments);
                    if (opts.moves && info) { pm._playQueueManager.setPlaylistState(info.item.PlaylistItemId); }
                    return answer;
                };
            }
        });
        const pm = t.pm;
        if (opts.syncPlay) { pm.syncPlayEnabled = true; }
        t.w.Events.on(pm, 'playbackstart', (e, player, state) => starts.push(state.NowPlayingItem.Id));
        const list = (make, n) => Array.from({ length: n }, (x, i) => make(i + 1));
        const answer = async () => {
            await until(() => pm.held('playbackInfo'), 30000);
            const before = starts.length;
            pm.release('playbackInfo');
            await until(() => starts.length > before, 5000);
            await turns();
        };
        const settle = async () => {
            for (;;) {
                await wait(50);
                if (!pm.held('playbackInfo')) { return; }
                await answer();
            }
        };
        const loads = () => t.played().join(), place = () => pm.getCurrentPlaylistIndex();
        return Object.assign(t, {
            starts, answer, settle, loads, place,
            songs: n => list(i => songItem('song' + i), n), films: n => list(i => filmItem('film' + i), n),
            playing: async items => { pm.play({ items }); await answer(); },
            next: () => pm.nextTrack(pm.getCurrentPlayer()),
            ends: async () => { t.media.finish(t.audio._mediaElement); await until(() => pm.held('user'), 30000); pm.release('user'); await wait(50); },
            reached: () => reached,
            detail: () => 'starts ' + starts.join() + '; loads ' + loads() + '; place ' + place() + '; reached ' + reached + '; applied ' + appliedCount(t.w, 'next-twice') + '; checks ' + checksOf(t) + '; failed ' + t.w.__webClientFixes.failed.join()
        });
    }
    // Next pressed n times while the first one's song loads, from the first of opts.items(t) (five songs if not given),
    // then every load answered.
    const nextsAtOnce = async (fixes, n, opts = {}) => {
        const t = await nextTwices(fixes, opts);
        await t.playing(opts.items ? opts.items(t) : t.songs(5));
        for (let i = 0; i < n; i++) { t.next(); await wait(20); }
        await t.settle();
        return t;
    };
    const quiet = t => !t.w.__webClientFixes.failed.length;

    test('next-twice', async check => {
        const off = await nextsAtOnce('', 2);
        check('next-twice: off: two Nexts while the next song loads move on by one song only (the bug)', off.place() === 1 && off.reached() === 2 && off.starts.every(id => id === 'song1' || id === 'song2'), off.detail());
        const two = await nextsAtOnce('f=next-twice', 2);
        check('next-twice: two Nexts while the next song loads end two songs on, one load at a time', two.place() === 2 && two.loads() === 'song1,song2,song3' && two.starts.join() === 'song1,song2,song3' && two.reached() === 2 &&
            appliedCount(two.w, 'next-twice') === 1 && quiet(two), two.detail());
        check('next-twice: the song passed over is reported started and stopped, as a Next pressed by hand has it', two.startedItems() === 'song1,song2,song3' && two.stoppedItems() === 'song1,song2', two.startedItems() + ' / ' + two.stoppedItems());
        const three = await nextsAtOnce('f=next-twice', 3);
        check('next-twice: three Nexts end three songs on, what is owed going with each load', three.place() === 3 && three.loads() === 'song1,song2,song3,song4' && appliedCount(three.w, 'next-twice') === 2 && quiet(three), three.detail());
        const one = await nextsAtOnce('f=next-twice', 1);
        one.next(); await one.settle(); // and another, once the song has started
        check('next-twice: a Next alone, and one after its song has started, go to Jellyfin untouched', one.place() === 2 && one.reached() === 2 && one.loads() === 'song1,song2,song3' && !appliedCount(one.w, 'next-twice') && quiet(one), one.detail());
        const last = await nextsAtOnce('f=next-twice', 2, { items: t => t.songs(2) });
        check('next-twice: at the queue\'s end the Next owed finds nothing next, and nothing more is owed', last.place() === 1 && last.loads() === 'song1,song2' && appliedCount(last.w, 'next-twice') === 1 && quiet(last), last.detail());
    });

    test('next-twice', async check => {
        // Rule 4: each of these forgets the load and what is owed, so the Next after it reaches Jellyfin and nothing is
        // given to Jellyfin later.
        const forgets = {
            'playbackManager.play': t => { t.pm.play({ items: [songItem('other')] }); },
            'previousTrack': t => { t.pm.previousTrack(t.pm.getCurrentPlayer()); },
            'setCurrentPlaylistItem': t => { t.pm.setCurrentPlaylistItem(t.pm._playQueueManager.getPlaylist()[4].PlaylistItemId, t.pm.getCurrentPlayer()); },
            'stop': t => { t.pm.stop(t.pm.getCurrentPlayer()); },
            'playbackcancelled': t => { t.w.Events.trigger(t.pm, 'playbackcancelled'); },
            'playbackerror': t => { t.w.Events.trigger(t.pm, 'playbackerror', ['x']); },
            'a playbackstop naming no next item': t => { t.w.Events.trigger(t.pm, 'playbackstop', [{ player: t.audio, state: {}, nextItem: null }]); }
        };
        for (const [name, act] of Object.entries(forgets)) {
            const t = await nextTwices('f=next-twice');
            await t.playing(t.songs(5));
            t.next(); await wait(20); t.next(); await wait(20);
            const kept = t.reached() === 1;
            act(t); await wait(20);
            t.next(); await wait(20);
            const passed = t.reached() === 2;
            await t.settle();
            check('next-twice: ' + name + ' forgets the load and the Next kept back', kept && passed && !appliedCount(t.w, 'next-twice') && quiet(t), t.detail());
        }
        const named = await nextTwices('f=next-twice');
        await named.playing(named.songs(5));
        named.next(); await wait(20); named.next();
        named.w.Events.trigger(named.pm, 'playbackstop', [{ player: named.audio, state: {}, nextItem: songItem('song2') }]);
        await named.settle();
        check('next-twice: a playbackstop naming the next item (Jellyfin stopping the song for it) forgets nothing', named.place() === 2 && appliedCount(named.w, 'next-twice') === 1, named.detail());
        const paused = await nextTwices('f=next-twice');
        await paused.playing(paused.songs(5));
        paused.next(); await wait(20); paused.next();
        paused.audio.paused = () => true; // a Pause carried out as the song started
        await paused.settle();
        check('next-twice: a song that starts paused keeps its place: the Next kept back is dropped', paused.place() === 1 && paused.loads() === 'song1,song2' && !appliedCount(paused.w, 'next-twice') && quiet(paused), paused.detail());
        const old = await nextTwices('f=next-twice');
        await old.playing(old.songs(5));
        old.next(); await wait(29000); old.next();
        const keptAt29 = old.reached() === 1;
        await wait(1500); old.next();
        check('next-twice: a load 30 s old is over: a Next then goes to Jellyfin', keptAt29 && old.reached() === 2, old.detail());
    });

    test('next-twice', async check => {
        // Left to Jellyfin: every Next reaches it, and nothing is given to it later.
        const left = t => t.reached() === 2 && !appliedCount(t.w, 'next-twice') && quiet(t);
        const ended = await nextTwices('f=next-twice');
        await ended.playing(ended.songs(5));
        await ended.ends(); // Jellyfin's own nextTrack, the stream marked ended
        ended.next(); await ended.settle();
        check('next-twice: Jellyfin\'s own move at a song\'s end, and a Next in that gap, are left alone', left(ended), ended.detail());
        const films = await nextsAtOnce('f=next-twice', 2, { items: t => t.films(4) });
        check('next-twice: videos are left alone', left(films), films.detail());
        const film = await nextsAtOnce('f=next-twice', 2, { items: () => [songItem('song1'), filmItem('film2'), songItem('song3')] });
        check('next-twice: a song with a video next is left alone', left(film), film.detail());
        const group = await nextsAtOnce('f=next-twice', 2, { syncPlay: true });
        check('next-twice: a SyncPlay group is left alone', left(group), group.detail());
        const other = await nextsAtOnce('f=next-twice', 2, { other: true });
        check('next-twice: another plugin\'s player is left alone', left(other), other.detail());
        const repeat = await nextTwices('f=next-twice');
        await repeat.playing(repeat.songs(5));
        repeat.pm.setRepeatMode('RepeatOne');
        repeat.next(); await wait(20); repeat.next(); await repeat.settle();
        check('next-twice: Repeat One, the next entry being the one playing, is left alone', left(repeat), repeat.detail());
    });

    test('next-twice', async check => {
        const checking = await nextsAtOnce('c=next-twice', 2);
        check('next-twice: checking: the queue\'s next entry still the one loading is the bug, repaired', checksOf(checking) === 'next-twice:bug' && checking.place() === 2 && appliedCount(checking.w, 'next-twice') === 1, checking.detail());
        const single = await nextsAtOnce('c=next-twice', 1);
        check('next-twice: checking: a Next alone tells nothing', checksOf(single) === '' && single.place() === 1, single.detail());
        const moved = await nextsAtOnce('c=next-twice', 2, { moves: true });
        check('next-twice: checking: a Jellyfin that moves the queue\'s place at the press is a clean pass, both Nexts its own', checksOf(moved) === 'next-twice:clean' && moved.reached() === 2 && !appliedCount(moved.w, 'next-twice') && quiet(moved), moved.detail());
        const fixedOn = await nextsAtOnce('f=next-twice', 2, { moves: true });
        check('next-twice: on: that Jellyfin is left to itself, nothing told', checksOf(fixedOn) === '' && fixedOn.reached() === 2 && !appliedCount(fixedOn.w, 'next-twice'), fixedOn.detail());
        const watching = await nextsAtOnce('w=next-twice', 1);
        check('next-twice: watching: a Next alone is Jellyfin\'s, nothing told', checksOf(watching) === '' && watching.reached() === 1 && modeOf(watching.w, 'next-twice') === 'watch', watching.detail());
        const back = await nextsAtOnce('w=next-twice', 2);
        check('next-twice: watching: the bug showing brings the fix back on, and that Next is carried out', checksOf(back) === 'next-twice:bug' && modeOf(back.w, 'next-twice') === 'fix' && back.place() === 2 && appliedCount(back.w, 'next-twice') === 1, back.detail());
        const watchMoved = await nextsAtOnce('w=next-twice', 2, { moves: true });
        check('next-twice: watching: a Jellyfin that moves the place tells nothing and stays off', checksOf(watchMoved) === '' && modeOf(watchMoved.w, 'next-twice') === 'watch' && watchMoved.reached() === 2, watchMoved.detail());
    });

    test('next-twice', async check => {
        // Round 1 of the review. A play that fails is announced as a start all the same (playbackmanager.js v12.4
        // 2774-2777), its error handled 100 ms later: nothing owed is carried out into that.
        const failing = await nextTwices('f=next-twice', { errorDelay: 100 });
        await failing.playing(failing.songs(5));
        failing.next(); await wait(20); failing.next();
        failing.media.playRejects = 'NotSupportedError';
        await failing.settle(); await wait(500);
        check('next-twice: a song whose play fails gets no Next carried out into Jellyfin\'s handling of the failure', failing.reached() === 1 && !appliedCount(failing.w, 'next-twice') && failing.loads().indexOf('song3') < 0 && quiet(failing), failing.detail());
        // Rounds 1 to 3: a key held down. jellyfin-web calls nextTrack at every repeated keydown of a Next key
        // (keyboardNavigation.js v12.4 248-249), and the browser clicks a focused Next button at each repeat of Enter
        // (seen in Chromium: project files wcf/next-twice/build/held-key.js). Whatever the calls come from, two are
        // owed at most, so playback goes on by two songs at most after the release; and no key changes what the fix does.
        const many = await nextsAtOnce('f=next-twice', 7, { items: t => t.songs(8) });
        check('next-twice: seven Nexts while a song loads owe two at most: three songs on, the rest not passed on', many.place() === 3 && many.reached() === 3 && appliedCount(many.w, 'next-twice') === 2 && quiet(many), many.detail());
        const keys = await nextTwices('f=next-twice');
        await keys.playing(keys.songs(8));
        keys.doc.dispatchEvent(new keys.w.KeyboardEvent('keydown', { key: 'Control', repeat: true })); // a key held, its release never seen
        keys.next(); await wait(20); keys.next(); await wait(20); keys.next();
        await keys.settle();
        check('next-twice: a key held down elsewhere changes nothing: three Nexts end three songs on', keys.place() === 3 && appliedCount(keys.w, 'next-twice') === 2 && quiet(keys), keys.detail());
        // Beside early-pause: a Next kept back is an ask to play for it too, as it is without next-twice.
        const order = await nextTwices('f=early-pause,next-twice');
        await order.playing(order.songs(5));
        order.next(); await wait(20); order.pm.pause(); await wait(20); order.next();
        await order.settle();
        check('next-twice: with early-pause on, Next, Pause, Next ends two songs on and playing: the last press was a Next', order.place() === 2 && !order.audio.paused() && appliedCount(order.w, 'next-twice') === 1 && quiet(order), order.detail());
        const pauseLast = await nextTwices('f=early-pause,next-twice');
        await pauseLast.playing(pauseLast.songs(5));
        pauseLast.next(); await wait(20); pauseLast.next(); await wait(20); pauseLast.pm.pause();
        await pauseLast.settle();
        check('next-twice: with early-pause on, Next, Next, Pause ends paused on the first song after: the Next kept back is dropped', pauseLast.place() === 1 && pauseLast.audio.paused() && !appliedCount(pauseLast.w, 'next-twice') && quiet(pauseLast), pauseLast.detail());
    });

    test('next-twice', async check => {
        // Beside the fixes that follow the same calls, which see a Next kept back as they see it without next-twice.
        const all = await nextsAtOnce('f=next-stop,early-pause,stale-player,next-twice', 3);
        check('next-twice: with next-stop, early-pause and stale-player on: three Nexts end three songs on, nothing else stepping in or failing', all.place() === 3 && all.loads() === 'song1,song2,song3,song4' &&
            appliedCount(all.w, 'next-twice') === 2 && !appliedCount(all.w, 'next-stop') && !appliedCount(all.w, 'early-pause') && quiet(all), all.detail());
    });

    // ================================================================ next-stop (not reported)
    // jellyfin-web 12.4's playbackManager and players (jellyfinPlayback) as the queue moves on from an item playing.
    // kind: 'audio' (two songs), 'video' (two episodes), 'mix' (a film, then a song) or 'book' (a book in another
    // plugin's player, book, then a song in Jellyfin's audio player). The first item plays; from then on each wait is
    // the test's to end, in 12.4's order:
    // - ends(): the item playing ends (its player's 'stopped': onPlaybackStopped names the next item and asks for the
    //   user); user(): that answer, and nextTrack. nextTrack() is Next, pick(item) a pick: playbackManager.play.
    // - precheck(): with opts.precheck, the answer to playInternal's checks before onPlaybackChanging (the gate
    //   precheck); without, they are answered within the turn.
    // - fade(): the audio player's 0.6 s fade-out is over (a Stop while it holds a song, or onPlaybackChanging's stop
    //   for another player's item): it holds nothing.
    // - fetch(): the server's answer before the player's play (the gate playbackInfo); probe(): the answer to the
    //   audio player's HEAD request, which sets its source; load(): the file the element waits for arrives.
    // - stop(): playbackManager.stop() (stopAnswer: its answer).
    // opts.other: the songs play in another plugin's player; opts.ownQueue: in one of Jellyfin's with a queue of its
    // own (getPlaylist, as the Android app's ExoPlayer), which playbackManager hands the list and never makes current;
    // opts.appVideo: the Android app's page, its video player (exo) taking the films the same way; opts.fixedStop: the
    // audio player fires 'stopped' even holding nothing (as a Jellyfin without the bug would); opts.bookHears: the
    // book's player does (as DogEar's own fix for a stop between two items has it).
    // opts.themed: the first item is jellyfin-web's theme media, the second queued behind it (Add to queue).
    // The browser is one where hls.js may play a stream (jellyfinPlayback's hls), the only kind where the audio player
    // sends that HEAD request. <player>.plays: the plays that reached it since the first item; src(player): the source
    // its element holds; step(fn): fn, then what follows it with no wait of the test's; atOnce(fn): fn with no timer
    // after it.
    async function nextStops(fixes, kind, opts = {}) {
        const spinner = { shown: false, show() { this.shown = true; }, hide() { this.shown = false; } };
        const heads = [];
        let book = null, songs = null, counted = null, held = false;
        const firesEmpty = (w, player) => {
            const stop = player.stop;
            player.stop = function () {
                if (player._currentSrc) { return stop.apply(this, arguments); }
                w.Events.trigger(player, 'stopped', [{ src: null }]);
                return w.Promise.resolve();
            };
        };
        const t = await jellyfinPlayback(fixes, {
            app: !!opts.appVideo, hls: true,
            before: win => { win.Loading = spinner; },
            head: () => (held ? new Promise(resolve => heads.push(resolve)) : sleep(0).then(() => 'audio/mpeg')),
            pm: { loading: spinner },
            players: p => {
                songs = p.audio;
                if (opts.other) { songs = p.another('otheraudioplayer'); }
                if (opts.ownQueue) { songs = Object.assign({}, p.exo, { played: [], canPlayMediaType: mediaType => mediaType === 'Audio', canPlayItem: () => true }); }
                book = Object.assign(p.another('dogearplayer'), { name: 'DogEar', canPlayItem: item => /^book/.test(item.Id) });
                counted = [book, songs, p.video].concat(opts.appVideo ? [p.exo] : []);
                counted.forEach(player => { const play = player.play; player.plays = 0; player.play = function () { player.plays++; return play.apply(this, arguments); }; });
                return counted;
            }
        });
        const { pm, w, media, video: paged } = t, films = opts.appVideo ? t.exo : paged;
        if (opts.fixedStop) { firesEmpty(w, t.audio); }
        if (opts.bookHears) { firesEmpty(w, book); }
        const items = {
            audio: [songItem('song1'), songItem('song2')],
            video: [filmItem('ep1'), filmItem('ep2')],
            mix: [filmItem('film1'), songItem('song1')],
            book: [songItem('book1'), songItem('song1')]
        }[kind];
        const playerFor = item => (/^book/.test(item.Id) ? book : item.MediaType === 'Video' ? films : songs);
        pm.play(opts.themed ? Object.assign({ items: [items[0]] }, THEME_PLAY) : { items: items.slice() }).catch(() => {});
        if (opts.ownQueue) { await until(() => songs.played.length > 0); } else { await t.started(0); }
        if (opts.themed) { pm.queue({ items: [items[1]] }); }
        const playing = opts.ownQueue ? null : t.lastElement();
        // From here on, each wait is the test's to end.
        held = true;
        media.defaultDuration = undefined;
        ['user', 'precheck', 'playbackInfo'].forEach(gate => pm.hold(gate));
        counted.forEach(player => { player.plays = 0; });
        // A step, and what follows it with no wait of the test's: promises, timers of no delay (the fix's, an
        // element's events), and, without opts.precheck, playInternal's checks, answered within the turn as 12.4's
        // bitrate test answers from its cache (bitrateTest.ts v12.4 204-209).
        const passChecks = () => { while (!opts.precheck && pm.held('precheck')) { pm.release('precheck'); } };
        const step = (fn = () => {}) => { fn(); return followed(passChecks); };
        // Jellyfin's video player keeps its element to itself: the page's last video element.
        const elementOf = player => player._mediaElement || (player === paged && t.elements().filter(el => el.tagName === 'VIDEO').pop());
        const src = player => { const el = elementOf(player); return (el && el.getAttribute('src')) || null; };
        const { startedItems, stoppedItems } = t;
        const stops = () => pm.stops.filter(info => !info.nextItem).length;
        return Object.assign(t, {
            audio: songs, video: films, book, next: playerFor(items[1]), spinner, src, startedItems, stoppedItems, stops,
            step,
            atOnce: fn => { fn(); return turns(); }, // with no timer after it: what a test times against the fade-out
            ends: () => step(() => media.finish(playing)),
            user: () => step(() => pm.release('user')),
            fetch: () => step(() => pm.release('playbackInfo')),
            probe: last => step(() => (last ? heads.pop() : heads.shift())('audio/mpeg')), // the first asked, or the last
            load: () => step(() => media.metadata(t.loading().pop(), 180)),
            stop: () => step(() => { t.stopAnswer = pm.stop(); }),
            precheck: () => step(() => pm.release('precheck')),
            fade: async () => { await until(() => !src(songs), 30000); await step(); },
            nextTrack: () => step(() => pm.nextTrack()),
            pick: item => step(() => { pm.play({ items: [item] }).catch(() => {}); }),
            // Stopped as any Stop: one playbackstop naming no next item, the queue reset, nothing current, nothing loaded
            // or reported playing after the first item, no spinner.
            stopped: () => stops() === 1 && !pm.playlist.length && !pm._currentPlayer && !counted.some(src) && startedItems() === items[0].Id && !spinner.shown
        });
    }
    const nextStopDetail = t => `stops ${t.stops()} queue ${t.pm.playlist.length} current ${t.pm._currentPlayer && t.pm._currentPlayer.id} src ${t.src(t.audio) || t.src(t.video)} starts ${t.startedItems()} stopped ${t.stoppedItems()} spinner ${t.spinner.shown}`;
    test('next-stop', async check => {
        // Stop as the song ends, before nextTrack (while playbackManager asks for the user): the audio player holds nothing,
        // so Jellyfin hears nothing; the fix hands it the stop. Off: the next song plays, the queue kept.
        const runs = await Promise.all(['f=next-stop', 'f='].map(f => nextStops(f, 'audio')));
        for (const t of runs) { await t.ends(); await t.stop(); await t.user(); }
        const [fixed, off] = runs;
        check('next-stop: Stop as a song ends, before the next one is asked for: carried out (queue reset, nothing current, one playbackstop naming no next item), counted once', fixed.stopped() && appliedCount(fixed.w, 'next-stop') === 1 &&
            /carried out a Stop Jellyfin set aside/.test(appliedDetails(fixed.w, 'next-stop')[0]), nextStopDetail(fixed));
        check('next-stop: ...the next song never handed to the player, the ended song reported stopped once, playbackManager.stop\'s answer passed on', fixed.audio.plays === 0 && fixed.stoppedItems() === 'song1' && typeof (fixed.stopAnswer && fixed.stopAnswer.then) === 'function',
            `${fixed.audio.plays} ${fixed.stoppedItems()}`);
        await off.fetch(); await off.probe(); await off.load();
        check('next-stop: off: the Stop lost, the next song plays and the queue stays (the bug the fix is for)', off.startedItems() === 'song1,song2' && off.pm._currentPlayer === off.audio && off.pm.playlist.length === 2 && !off.stops(), nextStopDetail(off));
    });
    test('next-stop', async check => {
        // The fix failing as it carries out a Stop Jellyfin set aside (here the audio player refusing, once, to have its
        // stream let go): the stop as Jellyfin left it (no playbackstop, the queue kept), playbackManager.stop's answer
        // Jellyfin's, nothing thrown, the failure listed.
        const t = await nextStops('f=next-stop', 'audio');
        await t.ends();
        let stream = t.audio.streamInfo, refuse = true;
        Object.defineProperty(t.audio, 'streamInfo', { get: () => stream, set: v => { if (v === null && refuse) { refuse = false; throw new Error('stream held'); } stream = v; }, configurable: true });
        let threw = null;
        try { await t.stop(); await t.stopAnswer; } catch (e) { threw = e; }
        await t.step();
        const failed = t.w.__webClientFixes.failed;
        check('next-stop: the fix failing as it carries out the Stop: as Jellyfin left it, its answer passed on, nothing thrown, the failure listed', !threw && typeof (t.stopAnswer && t.stopAnswer.then) === 'function' && !t.stops() && t.pm.playlist.length === 2 && !appliedCount(t.w, 'next-stop') && failed.includes('could not hook playbackManager\'s stop: stream held'), threw + ' ' + nextStopDetail(t) + ' ' + failed.join(' | '));
    });
    test('next-stop', async check => {
        // The fix failing as it keeps the next item from playing after a Stop (here the player's stream before unreadable
        // as the fix lets the next one go): the play not started all the same, nothing thrown, the failure listed.
        const t = await nextStops('f=next-stop', 'audio');
        await t.ends(); await t.user(); await t.stop();
        Object.defineProperty(t.audio, '__wcfPlaying', { get: () => { throw new Error('no stream'); }, set: () => {}, configurable: true });
        let threw = null;
        try { await t.fetch(); } catch (e) { threw = e; }
        const failed = t.w.__webClientFixes.failed;
        check('next-stop: the fix failing as it holds the next item\'s play: not started all the same, nothing thrown, the failure listed', !threw && t.next.plays === 0 && t.startedItems() === 'song1' && failed.includes('could not hook a player\'s play: no stream'), threw + ' ' + nextStopDetail(t) + ' ' + failed.join(' | '));
    });
    test('next-stop', async check => {
        // The fix failing as it withholds the answer of a play under way at a Stop (here the song its source let in
        // refusing to be torn down): withheld all the same (never reported playing), nothing thrown, the failure listed.
        const t = await nextStops('f=next-stop', 'audio');
        await t.ends(); await t.user(); await t.fetch(); await t.stop();
        t.audio.destroy = () => { throw new Error('no destroy'); };
        let threw = null;
        try { await t.probe(); await t.load(); } catch (e) { threw = e; }
        const failed = t.w.__webClientFixes.failed;
        check('next-stop: the fix failing as it withholds a play\'s answer: withheld all the same, nothing thrown, the failure listed', !threw && t.startedItems() === 'song1' && failed.includes('could not hook a player\'s play: no destroy'), threw + ' ' + nextStopDetail(t) + ' ' + failed.join(' | '));
    });
    test('next-stop', async check => {
        // Stop once the next item is being fetched (onPlaybackChanging done): two songs, a film then a song (the video player
        // torn down, holding nothing), and two episodes (the video player fires 'stopped' empty, so Jellyfin stops, but the
        // episode's play comes after). The fix carries out the stop where Jellyfin didn't, and the next item's play isn't
        // started: never handed to the player, its stream let go, the spinner hidden.
        const runs = await Promise.all(['audio', 'mix', 'video'].map(kind => nextStops('f=next-stop', kind)));
        for (const t of runs) { await t.ends(); await t.user(); await t.stop(); await t.fetch(); }
        const [songs, mix, episodes] = runs;
        check('next-stop: Stop while the next item is fetched, two songs and a film then a song: carried out, the next item\'s play not started, counted once', [songs, mix].every(t => t.stopped() && t.next.plays === 0 && !t.next.streamInfo && appliedCount(t.w, 'next-stop') === 1),
            [songs, mix].map(nextStopDetail).join(' | '));
        check('next-stop: ...two episodes: Jellyfin\'s own stop kept, the next episode\'s play not started (its stream let go, the spinner hidden), counted once', episodes.stopped() && episodes.video.plays === 0 && !episodes.video.streamInfo && appliedCount(episodes.w, 'next-stop') === 1 &&
            /kept the next item from playing/.test(appliedDetails(episodes.w, 'next-stop')[0]), nextStopDetail(episodes));
        runs.forEach(t => t.w.close());
        const offs = await Promise.all(['audio', 'mix', 'video'].map(kind => nextStops('f=', kind)));
        for (const t of offs) { await t.ends(); await t.user(); await t.stop(); await t.fetch(); if (t.next === t.audio) { await t.probe(); } await t.load(); }
        check('next-stop: off: the next song plays after the Stop, and the episode after a Stop Jellyfin carried out (the bug the fix is for)', offs.every(t => t.startedItems().split(',').length === 2 && t.pm._currentPlayer === t.next) && offs[2].stops() === 1 && !offs[2].pm.playlist.length,
            offs.map(nextStopDetail).join(' | '));
    });
    test('next-stop', async check => {
        // Stop while the next item loads: the song's play probing its stream (no source yet, so Jellyfin hears nothing),
        // the episode's loading (Jellyfin stops it; its play, aborted, answers as if it played, htmlMediaHelper.js v12.4
        // lines 198-210, and onPlaybackStarted follows: the episode reported playing after the Stop, with nothing
        // loaded). Fixed: the stop carried out at once, the play's answer withheld, and the song stopped once its source
        // is set.
        const runs = await Promise.all(['audio', 'video', 'audio', 'video'].map((kind, i) => nextStops(i < 2 ? 'f=next-stop' : 'f=', kind)));
        for (const t of runs) { await t.ends(); await t.user(); await t.fetch(); await t.stop(); }
        const [song, episode, songOff, episodeOff] = runs;
        check('next-stop: Stop while the next song probes its stream: carried out at once', song.stops() === 1 && !song.pm.playlist.length && !song.pm._currentPlayer, nextStopDetail(song));
        await song.probe(); await song.load(); await songOff.probe(); await songOff.load();
        check('next-stop: ...its play\'s answer withheld (never reported playing), and the song its source let in torn down, Jellyfin stopped once', !song.src(song.audio) && song.startedItems() === 'song1' && !song.pm._currentPlayer && !song.pm.playlist.length && !song.spinner.shown && appliedCount(song.w, 'next-stop') === 1 && song.stops() === 1,
            nextStopDetail(song));
        check('next-stop: Stop while the next episode loads: Jellyfin\'s stop kept, the aborted play\'s answer withheld (not reported playing after the Stop), counted once', episode.stopped() && appliedCount(episode.w, 'next-stop') === 1 &&
            /loading at a Stop/.test(appliedDetails(episode.w, 'next-stop')[0]), nextStopDetail(episode));
        // The next song's file can't be played: its play fails once its source is set, which 12.4 reports as a start
        // before it handles the error (playbackmanager.js v12.4 lines 2774-2783).
        const [broken, brokenOff] = await Promise.all(['f=next-stop', 'f='].map(f => nextStops(f, 'audio')));
        for (const t of [broken, brokenOff]) {
            await t.ends(); await t.user(); await t.fetch(); await t.stop();
            t.media.playRejects = url => (/\/song2\//.test(url) ? 'NotSupportedError' : null);
            await t.probe();
        }
        check('next-stop: Stop while the next song probes its stream, its file then refused: the failed play\'s answer withheld (not reported playing after the Stop), counted once', broken.startedItems() === 'song1' && broken.stops() === 1 && !broken.pm._currentPlayer &&
            appliedCount(broken.w, 'next-stop') === 1 && brokenOff.startedItems() === 'song1,song2', [broken, brokenOff].map(nextStopDetail).join(' | '));
        check('next-stop: off: the song plays after the Stop, and the episode is reported playing after a Stop Jellyfin carried out, nothing loaded (the bug the fix is for)',
            songOff.startedItems() === 'song1,song2' && songOff.src(songOff.audio) && episodeOff.stops() === 1 && episodeOff.startedItems() === 'ep1,ep2' && episodeOff.pm._currentPlayer === episodeOff.video && !episodeOff.src(episodeOff.video),
            [songOff, episodeOff].map(nextStopDetail).join(' | '));
    });
    test('next-stop', async check => {
        // Stop while the next song probes its stream, then another song picked in the same player before that play
        // answers: the next song's answer still withheld, the picked song (its source set by then) left playing.
        const t = await nextStops('f=next-stop', 'audio');
        await t.ends(); await t.user(); await t.fetch(); await t.stop();
        await t.pick(songItem('song3')); await t.fetch();
        const both = t.audio.plays === 2; // the next song's play and the picked one's, each waiting for its probe
        await t.probe(); await t.load(); // the next song's answer, in the element both plays share
        const stream = () => t.audio.streamInfo && t.audio.streamInfo.item.Id;
        const withheld = t.startedItems() === 'song1' && !!t.src(t.audio) && stream() === 'song3'; // the element and the picked song's stream left to its play
        await t.probe(); await t.load();
        check('next-stop: another song picked after a Stop while the next one loaded: the next song\'s answer withheld, the picked song left playing', both && withheld && /\/song3\//.test(t.src(t.audio)) && stream() === 'song3' && t.startedItems() === 'song1,song3' &&
            t.pm._currentPlayer === t.audio && t.stops() === 1, `both ${both} withheld ${withheld} ${nextStopDetail(t)}`);
    });
    test('next-stop', async check => {
        // After a Stop in the gap, something else picked: the next item stays held. Its play coming after the pick isn't
        // started (Stop while the next song is fetched); one under way at the Stop (the song probing), answering once a
        // film picked plays in the video player, is withheld without touching the film: Jellyfin stopped once, the film's
        // queue kept, the song's media torn down. The held item picked again plays.
        const [late, under, again] = await Promise.all([1, 2, 3].map(() => nextStops('f=next-stop', 'audio')));
        await late.ends(); await late.user(); await late.stop(); late.pm.play({ items: [filmItem('film9')] }).catch(() => {}); await late.fetch();
        check('next-stop: something picked after a Stop while the next song was fetched: the song\'s play coming after not started', late.audio.plays === 0 && late.startedItems() === 'song1' && late.stops() === 1 && appliedCount(late.w, 'next-stop') === 1,
            nextStopDetail(late));
        await under.ends(); await under.user(); await under.fetch(); await under.stop();
        await under.pick(filmItem('film9')); await under.fetch(); await under.load();
        const filmPlays = under.startedItems() === 'song1,film9';
        await under.probe();
        const letIn = /\/song2\//.test(under.src(under.audio)); // the song's source, set at its probe's answer
        await under.load();
        check('next-stop: a film picked after a Stop while the next song loaded: the song withheld and torn down, the film left playing with its queue, Jellyfin stopped once',
            filmPlays && letIn && !under.src(under.audio) && /\/film9\//.test(under.src(under.video)) && under.pm._currentPlayer === under.video && under.pm.playlist.length === 1 && under.stops() === 1 && under.startedItems() === 'song1,film9',
            `film ${filmPlays} let in ${letIn} ${nextStopDetail(under)} video ${under.src(under.video)}`);
        await again.ends(); await again.user(); await again.stop(); again.pm.play({ items: [songItem('song2')] }).catch(() => {}); await again.fetch(); await again.probe(); await again.load();
        check('next-stop: the next song picked again after the Stop: it plays', again.audio.plays === 1 && again.startedItems() === 'song1,song2', nextStopDetail(again));
    });
    test('next-stop', async check => {
        // The withheld play's teardown failing (the player's stop and destroy throwing): its answer withheld all the same.
        // Another player's playbackstop naming nothing next as the Stop settles isn't Jellyfin stopping: the Stop is
        // carried out.
        const [failing, other] = await Promise.all([1, 2].map(() => nextStops('f=next-stop', 'audio')));
        await failing.ends(); await failing.user(); await failing.fetch(); await failing.stop();
        failing.audio.destroy = failing.audio.stop = () => { throw new Error('teardown failed'); };
        await failing.probe(); await failing.load();
        check('next-stop: the withheld play\'s teardown failing: not reported playing after the Stop', failing.startedItems() === 'song1', nextStopDetail(failing));
        await other.ends();
        await other.step(() => {
            other.pm.stop();
            other.w.Events.trigger(other.pm, 'playbackstop', [{ player: { id: 'remote', isLocalPlayer: false }, state: {}, nextItem: null }]);
        });
        await other.user();
        check('next-stop: another player\'s playbackstop naming nothing next as the Stop settles: the Stop still carried out', !other.pm.playlist.length && !other.pm._currentPlayer && other.audio.plays === 0 && appliedCount(other.w, 'next-stop') === 1,
            nextStopDetail(other));
    });
    test('next-stop', async check => {
        // A book in another plugin's player, then a song in Jellyfin's audio player: Stop while the song is fetched. With
        // that plugin's own fix (its player fires 'stopped' empty, as DogEar's does) Jellyfin stops, but the song's play
        // under way goes on: the song plays after the Stop. The fix holds the song (its play not started), and leaves the
        // other player alone: nothing handed to it, nothing judged. Without such a fix there, the Stop is that plugin's to
        // carry out: the song still held, the other player left as it is.
        const runs = await Promise.all([['f=next-stop', { bookHears: true }], ['f=', { bookHears: true }], ['f=&c=next-stop', {}]].map(([f, o]) => nextStops(f, 'book', o)));
        const [fixed, off, deaf] = runs;
        let handed = 0;
        for (const t of runs) { await t.ends(); await t.user(); }
        deaf.w.Events.on(deaf.book, 'stopped', () => { handed++; }); // from the Stop on
        for (const t of runs) { await t.stop(); await t.fetch(); }
        check('next-stop: a book in another plugin\'s player, Stop while the song next is fetched: Jellyfin stopped by that plugin, the song\'s play coming after not started, counted once', fixed.stopped() && fixed.audio.plays === 0 && appliedCount(fixed.w, 'next-stop') === 1,
            nextStopDetail(fixed));
        await off.probe(); await off.load();
        check('next-stop: off: the song plays after the Stop (the bug the fix is for)', off.startedItems() === 'book1,song1' && off.stops() === 1, nextStopDetail(off));
        check('next-stop: another plugin\'s player hearing nothing: the song still held, nothing handed to that player, only the song\'s play judged', deaf.audio.plays === 0 && !handed && deaf.pm._currentPlayer === deaf.book && checksOf(deaf) === 'next-stop:bug',
            `${nextStopDetail(deaf)} handed ${handed} ${checks(deaf.posts)}`);
    });
    test('next-stop', async check => {
        // A Stop just after a pick or Next, while playInternal checks the network (before onPlaybackChanging): Jellyfin
        // stops the song (its fade-out, then 'stopped'), and the new item's play that comes after (no player to stop by
        // then) isn't started. A film picked, the Stop's fade over before the checks end; Next (the same player) likewise;
        // and a film picked whose onPlaybackChanging comes during the Stop's fade-out and cuts it short (Jellyfin then
        // hears neither stop), the Stop carried out at that playbackstop. Off: the new item plays after the Stop.
        const o = { precheck: true };
        const runs = await Promise.all(['f=next-stop', 'f=next-stop', 'f=next-stop', 'f=', 'f=', 'f='].map(f => nextStops(f, 'audio', o)));
        const [film, next, cut, filmOff, nextOff, cutOff] = runs;
        for (const t of [film, filmOff]) { await t.pick(filmItem('film9')); await t.stop(); await t.fade(); await t.precheck(); await t.fetch(); }
        for (const t of [next, nextOff]) { await t.nextTrack(); await t.stop(); await t.fade(); await t.precheck(); await t.fetch(); }
        for (const t of [cut, cutOff]) { await t.pick(filmItem('film9')); await t.stop(); await t.precheck(); await t.fade(); await t.fetch(); }
        check('next-stop: Stop just after a film is picked, before Jellyfin stops the song: the song stopped as at any Stop, the film\'s play coming after not started (its stream let go, the spinner hidden), counted once',
            film.stopped() && film.video.plays === 0 && !film.video.streamInfo && appliedCount(film.w, 'next-stop') === 1 && /just after Next or a pick/.test(appliedDetails(film.w, 'next-stop')[0]), nextStopDetail(film));
        check('next-stop: ...the same after Next: the next song\'s play not started', next.stopped() && next.audio.plays === 0 && appliedCount(next.w, 'next-stop') === 1, nextStopDetail(next));
        check('next-stop: ...the film\'s onPlaybackChanging cutting the Stop\'s fade-out short: the Stop carried out at its playbackstop, the film not started, the song reported stopped once', cut.stopped() && cut.video.plays === 0 && cut.stoppedItems() === 'song1' && appliedCount(cut.w, 'next-stop') === 1,
            nextStopDetail(cut));
        await nextOff.probe(); await nextOff.load();
        for (const t of [filmOff, cutOff]) { await t.load(); }
        check('next-stop: off: the film, or the next song, plays after the Stop (the bug the fix is for)', filmOff.startedItems() === 'song1,film9' && nextOff.startedItems() === 'song1,song2' && cutOff.startedItems() === 'song1,film9',
            [filmOff, nextOff, cutOff].map(nextStopDetail).join(' | '));
    });
    test('next-stop', async check => {
        // A Stop while onPlaybackChanging fades the song out for a film picked (stop(true): another player next): passed
        // on, it cuts that fade-out short, neither stop ever settles and Jellyfin, deaf to the audio player until its own
        // stop ends, hears neither: the song left current, the queue kept, the spinner shown, the film never played. Fixed:
        // the Stop waits for that fade-out, then is carried out at the film's playbackstop, the film's play refused, and
        // playbackManager.stop's answer settles.
        const o = { precheck: true };
        const [fixed, off] = await Promise.all(['f=next-stop', 'f='].map(f => nextStops(f, 'audio', o)));
        // The Stop comes as the fade-out begins, no timer between them: the fade-out is 0.6 s of timers.
        for (const t of [fixed, off]) {
            await t.pick(filmItem('film9'));
            await t.atOnce(() => t.pm.release('precheck'));
            t.fading = t.audio._isFadingOut === true;
            await t.atOnce(() => { t.stopAnswer = t.pm.stop(); });
            t.atStop = t.fading && t.stops() === 0 && !!t.src(t.audio) && t.pm._currentPlayer === t.audio;
        }
        check('next-stop: Stop during the fade-out for a picked film: not passed on yet (the fade-out goes on)', fixed.atStop && off.fading, `fading ${fixed.fading} ${off.fading} ${nextStopDetail(fixed)}`);
        let answered = false;
        fixed.stopAnswer.then(() => { answered = true; });
        for (const t of [fixed, off]) { await t.fade(); }
        await fixed.fetch();
        check('next-stop: ...carried out once the fade-out ends: stopped as at any Stop, the song reported stopped once, the film not started, counted once, the Stop\'s answer settled',
            fixed.stopped() && fixed.stoppedItems() === 'song1' && fixed.video.plays === 0 && appliedCount(fixed.w, 'next-stop') === 1 && answered, `${nextStopDetail(fixed)} answered ${answered}`);
        await off.fetch();
        check('next-stop: off: the fade-out cut short, nothing more: the song current, the queue kept, the spinner shown, no stop reported, the film never played (the bug the fix is for)',
            off.pm._currentPlayer === off.audio && off.pm.playlist.length === 2 && off.spinner.shown && !off.stops() && !off.stoppedItems() && off.video.plays === 0, nextStopDetail(off));
    });
    test('next-stop', async check => {
        // Left alone: Next with no Stop (the next song plays; a Stop once it plays is Jellyfin's own); a pick after a Stop
        // in a move (the user's: that move dropped, its film plays). And a pick with nothing playing, once a Stop has
        // stopped the song: a first item, as on a fresh page, so a Stop while it is fetched keeps it from playing.
        const o = { precheck: true };
        const runs = await Promise.all([1, 2, 3].map(() => nextStops('f=&c=next-stop', 'audio', o)));
        const [plain, idle, again] = runs;
        await plain.nextTrack(); await plain.precheck(); await plain.fetch(); await plain.probe(); await plain.load(); await plain.stop(); await plain.fade();
        check('next-stop: Next, no Stop: the next song plays; a Stop once it plays is Jellyfin\'s own, nothing counted or judged', plain.startedItems() === 'song1,song2' && plain.stops() === 1 && !plain.src(plain.audio) && !appliedCount(plain.w, 'next-stop') && !checks(plain.posts).length,
            nextStopDetail(plain));
        await idle.stop(); await idle.fade();
        const quiet = idle.stops() === 1 && !appliedCount(idle.w, 'next-stop') && !checksOf(idle); // that Stop was Jellyfin's own
        await idle.pick(filmItem('film9')); await idle.stop(); await idle.precheck(); await idle.fetch();
        check('next-stop: a pick with nothing playing, once a song was stopped: a first item, as on a fresh page (its play not started after the Stop, the bug, counted once)', quiet && idle.startedItems() === 'song1' && idle.video.plays === 0 && !idle.pm._currentPlayer &&
            appliedCount(idle.w, 'next-stop') === 1 && checksOf(idle) === 'next-stop:bug', `quiet ${quiet} ${nextStopDetail(idle)} ${checksOf(idle)}`);
        await again.pick(filmItem('film9')); await again.stop(); await again.fade();
        again.pm.play({ items: [songItem('song3')] }).catch(() => {});
        await again.precheck(); await again.fetch(); await again.load();
        check('next-stop: a pick after a Stop in a move: the user\'s, that move dropped (its film plays), nothing counted', again.startedItems() === 'song1,film9' && !appliedCount(again.w, 'next-stop'), nextStopDetail(again));
    });
    test('next-stop', async check => {
        // Checking and watching: the bug reported, and repaired. A Stop Jellyfin carried out with nothing played after,
        // Stop before nextTrack: a clean pass once 10 s have gone by where the player held nothing (a song's end, the
        // audio player hearing the Stop as a Jellyfin without the bug would); two episodes (the video player hears a Stop
        // even empty) tell nothing.
        const runs = await Promise.all([['f=&c=next-stop', 'audio'], ['f=&w=next-stop', 'audio'], ['f=&c=next-stop', 'audio', { fixedStop: true }], ['f=&c=next-stop', 'video'],
            ['f=&c=next-stop', 'video'], ['f=&c=next-stop', 'audio', { fixedStop: true }]].map(([f, kind, o]) => nextStops(f, kind, o)));
        const [asked, watched, clean, episodes, late, live] = runs;
        for (const t of [asked, watched]) { await t.ends(); await t.user(); await t.stop(); await t.fetch(); }
        for (const t of [clean, episodes]) { await t.ends(); await t.stop(); await t.user(); }
        await late.ends(); await late.user(); await late.stop(); await late.fetch();
        // The next item a Live TV channel, its stream open on the server: left to play after the Stop.
        await live.ends(); await live.user(); await live.stop();
        const play = live.audio.play;
        live.audio.play = function (streamInfo) { streamInfo.liveStreamId = 'live1'; return play.apply(this, arguments); };
        await live.fetch();
        await wait(10100);
        check('next-stop check: the bug, once, and repaired', checksOf(asked) === 'next-stop:bug' && asked.stopped() && asked.next.plays === 0, `${checks(asked.posts)} ${nextStopDetail(asked)}`);
        check('next-stop watch: the bug reported, and the fix back on (repaired)', checksOf(watched) === 'next-stop:bug' && watched.stopped() && modeOf(watched.w, 'next-stop') === 'fix', checksOf(watched));
        check('next-stop check: Jellyfin carrying out a Stop the player held nothing for (a song\'s end), nothing played after: a clean pass, nothing counted', clean.stopped() && checksOf(clean) === 'next-stop:clean' && !appliedCount(clean.w, 'next-stop'), `${checks(clean.posts)} ${nextStopDetail(clean)}`);
        check('next-stop check: ...a Live TV channel next, left to play after it: no clean pass, nothing judged', live.audio.plays === 1 && !checks(live.posts).length, `${checks(live.posts)} ${nextStopDetail(live)}`);
        check('next-stop check: two episodes, the video player hearing the Stop even empty: no clean pass, nothing judged', episodes.stopped() && !checks(episodes.posts).length, `${checks(episodes.posts)} ${nextStopDetail(episodes)}`);
        check('next-stop check: Jellyfin carrying out the Stop, the next episode\'s play coming after: the bug, no clean pass', checksOf(late) === 'next-stop:bug' && late.stopped(), `${checks(late.posts)} ${nextStopDetail(late)}`);
    });
    test('next-stop', async check => {
        // Left alone: songs in another plugin's player (no gap opens, its play not wrapped: the Stop is Jellyfin's, and
        // the next song plays as Jellyfin has it), or in one of Jellyfin's with a queue of its own (handed the songs at
        // the pick, it moves on by itself: playbackManager stops nothing and announces nothing); a Stop once the next
        // song plays (the gap closed at playbackstart); a Stop with nothing next.
        const runs = await Promise.all([['audio', { other: true }], ['audio', { ownQueue: true }], ['audio'], ['audio']].map(([kind, o]) => nextStops('f=&c=next-stop', kind, o)));
        const [other, ownQueue, after, plain] = runs;
        await other.ends(); await other.stop(); await other.user(); await other.fetch(); await other.probe(); await other.load();
        await ownQueue.stop();
        const handed = ownQueue.audio.played.join(); // the list, at the pick: playbackManager goes on to nothing
        await ownQueue.step();
        check('next-stop: another plugin\'s player (its play not wrapped), or one with a queue of its own (handed the list): the Stop left to Jellyfin, nothing counted or judged', !Object.prototype.hasOwnProperty.call(other.audio, '__wcfNextPlay') && other.startedItems() === 'song1,song2' &&
            handed === 'song1,song2' && ownQueue.audio.plays === 0 && !ownQueue.pm.stops.length && [other, ownQueue].every(t => !appliedCount(t.w, 'next-stop') && !checks(t.posts).length), [other, ownQueue].map(t => `${nextStopDetail(t)} ${checks(t.posts)}`).join(' | ') + ' handed ' + handed);
        await after.ends(); await after.user(); await after.fetch(); await after.probe(); await after.load(); await after.stop(); await after.fade();
        check('next-stop: a Stop once the next song plays: Jellyfin\'s own, nothing counted or judged', after.startedItems() === 'song1,song2' && after.stops() === 1 && !after.src(after.audio) && !after.pm.playlist.length && !appliedCount(after.w, 'next-stop') && !checks(after.posts).length, nextStopDetail(after));
        await plain.stop(); await plain.fade();
        check('next-stop: a Stop while a song plays: Jellyfin\'s own, nothing counted or judged', plain.stops() === 1 && !plain.src(plain.audio) && !plain.pm.playlist.length && plain.stoppedItems() === 'song1' && !appliedCount(plain.w, 'next-stop') && !checks(plain.posts).length, nextStopDetail(plain));
    });
    test('next-stop', async check => {
        // Left alone: a playbackManager.stop naming a player that isn't current, jellyfin-web's own (remotecontrolautoplay's
        // of the local player a remote device took over from, a failed play's cleanup), not the user's Stop. In a gap (a
        // film ending, a song next: the audio player stopped, holding nothing, so Jellyfin hears nothing) and in a move (a
        // film picked during a song: the video player stopped before onPlaybackChanging): nothing held, counted or judged,
        // and the song, and the film, play.
        const [inGap, inMove] = await Promise.all([nextStops('f=&c=next-stop', 'mix'), nextStops('f=&c=next-stop', 'audio', { precheck: true })]);
        await inGap.ends();
        await inGap.step(() => { inGap.pm.stop(inGap.audio); });
        await inGap.user(); await inGap.fetch(); await inGap.probe(); await inGap.load();
        await inMove.pick(filmItem('film9'));
        await inMove.step(() => { inMove.pm.stop(inMove.video); });
        await inMove.precheck(); await inMove.fade(); await inMove.fetch(); await inMove.load();
        check('next-stop: a stop of a player that isn\'t current, in a gap: Jellyfin\'s own, the song next plays, nothing counted or judged', inGap.startedItems() === 'film1,song1' && inGap.pm._currentPlayer === inGap.audio &&
            !appliedCount(inGap.w, 'next-stop') && !checks(inGap.posts).length, `${nextStopDetail(inGap)} ${checks(inGap.posts)}`);
        check('next-stop: ...in a move: the film picked plays, nothing counted or judged', inMove.startedItems() === 'song1,film9' && inMove.pm._currentPlayer === inMove.video &&
            !appliedCount(inMove.w, 'next-stop') && !checks(inMove.posts).length, `${nextStopDetail(inMove)} ${checks(inMove.posts)}`);
    });
    // Player let go (nothing current, no playerchange) as onPlaybackChanging's stop leaves it holding nothing: DogEar
    // does that with its own, stale-player with Jellyfin's in the Android app.
    const letGoAtStop = (t, player) => t.w.Events.on(t.pm, 'playbackstop', (e, info) => { if (info.player === player && info.nextItem && !player.streamInfo) { t.pm._currentPlayer = null; } });
    test('next-stop', async check => {
        // A book in another plugin's player, then a song: that plugin lets its player go as onPlaybackChanging's stop
        // leaves it holding nothing, so the now-playing bar's Stop still names it. With none current, a stop naming the
        // player the gap began from is the user's: the song held, as for a Stop naming none.
        const t = await nextStops('f=next-stop', 'book', { bookHears: true });
        letGoAtStop(t, t.book);
        await t.ends(); await t.user();
        const letGo = t.pm._currentPlayer === null;
        await t.step(() => { t.pm.stop(t.book); });
        await t.fetch();
        check('next-stop: a book\'s player let go by its plugin, the bar\'s Stop naming it while the song next is fetched: the song\'s play not started, counted once', letGo && t.stopped() && t.audio.plays === 0 && appliedCount(t.w, 'next-stop') === 1,
            `let go ${letGo} ${nextStopDetail(t)}`);
    });
    test('next-stop', async check => {
        // Jellyfin's audio player let go (nothing current) as onPlaybackChanging's stop leaves it holding nothing, a film
        // picked (stale-player does that in the Android app), then a Stop naming no player while the film is fetched (the
        // app's notification): Jellyfin's stop given the player the gap began from, as the bar's Stop gives it, so it is
        // carried out at once, the film next in Jellyfin's video player or in the app's (handed the list, held too).
        const [web, own] = await Promise.all([false, true].map(async appVideo => {
            const t = await nextStops('f=next-stop', 'audio', { appVideo });
            letGoAtStop(t, t.audio);
            await t.pick(filmItem('film9')); await t.fade();
            const letGo = t.pm._currentPlayer === null;
            await t.stop();
            t.atStop = { letGo, stops: t.stops(), queue: t.pm.playlist.length, current: t.pm._currentPlayer && t.pm._currentPlayer.id };
            await t.fetch();
            return t;
        }));
        const atStopOk = t => t.atStop.letGo && t.atStop.stops === 1 && !t.atStop.queue && !t.atStop.current;
        check('next-stop: the audio player let go as a film was picked, a Stop naming no player while the film is fetched: carried out at once (Jellyfin\'s stop given the audio player), the film\'s play not started, counted once',
            atStopOk(web) && web.stopped() && web.video.plays === 0 && appliedCount(web.w, 'next-stop') === 1, `${JSON.stringify(web.atStop)} ${nextStopDetail(web)}`);
        check('next-stop: ...the film for the Android app\'s player (a queue of its own): carried out at once all the same, and the list it is handed after the Stop not played', atStopOk(own) && own.video.plays === 0 && appliedCount(own.w, 'next-stop') === 1, `${JSON.stringify(own.atStop)} ${nextStopDetail(own)}`);
    });
    test('next-stop', async check => {
        // The film handed to the Android app's player with no Stop: that ends its gap (the app's player never becomes current
        // nor announces playbackstart), so a Stop naming no player later, with none current (a theme song's stopIfPlaying,
        // a remote's Stop), is Jellyfin's own: nothing held, counted or judged.
        // And a Stop just after the film is picked (a move: the song still playing), which Jellyfin carries out: the list
        // it then hands the app's player isn't played.
        const [t, moved] = await Promise.all([nextStops('f=&c=next-stop', 'audio', { appVideo: true }), nextStops('f=next-stop', 'audio', { appVideo: true, precheck: true })]);
        letGoAtStop(t, t.audio);
        await t.pick(filmItem('film9')); await t.fade(); await t.fetch();
        const played = t.video.plays === 1 && t.exo.played.join() === 'film9';
        await t.stop();
        check('next-stop: the film handed to the Android app\'s player ends its gap: a Stop naming no player after is Jellyfin\'s own, nothing counted or judged', played && t.stops() === 0 && !appliedCount(t.w, 'next-stop') && !checks(t.posts).length,
            `played ${played} ${nextStopDetail(t)} ${checks(t.posts)}`);
        await moved.pick(filmItem('film9')); await moved.stop(); await moved.fade(); await moved.precheck(); await moved.fetch();
        check('next-stop: ...a Stop just after the film is picked: carried out, the list the app\'s player is handed after not played, counted once', moved.stopped() && moved.video.plays === 0 && appliedCount(moved.w, 'next-stop') === 1, nextStopDetail(moved));
    });

    // A Stop while a first item loads, with no player current (jellyfinPlayback: 12.4's playbackManager, a fresh page).
    // firstStop(fixes, opts): opts.film plays a film, else a song; opts.slow holds the element's load, so that the
    // player's play is under way until arrive(). fetched(): the server's answer before the player's play (the gate
    // playbackInfo, held from the start). startedItems(): the start reports' items. opts.converted: the songs are
    // converted ones, played through hls.js.
    const THEME_PLAY = { aspectRatio: 'cover', fullscreen: false, enableRemotePlayers: false }; // themeMediaPlayer.js playThemeMedia's options
    async function firstStop(fixes, opts = {}) {
        const t = await jellyfinPlayback(fixes, opts.converted ? { hls: true, head: () => Promise.resolve('application/x-mpegurl') } : {});
        t.pm.hold('playbackInfo');
        if (opts.slow) {
            t.media.defaultDuration = undefined;
        }
        t.item = opts.film ? filmItem('film1') : songItem('song1');
        t.pick = (item = t.item, more) => { const n = t.pm.held('playbackInfo'); t.pm.play(Object.assign({ items: [item] }, more)).catch(() => {}); return until(() => t.pm.held('playbackInfo') > n, 30000); };
        t.fetched = async () => { t.pm.release('playbackInfo'); await followed(); };
        t.element = () => Array.from(t.w.document.querySelectorAll('audio, video')).find(e => e.getAttribute('src')) || null;
        t.arrive = async () => { t.media.metadata(t.element(), 180); await followed(); };
        t.faded = async () => { await until(() => !t.element(), 30000); await followed(); }; // a Stop's fade-out over: the element emptied
        t.plays = () => { const el = t.element(); return !!el && !el.paused; };
        t.leftAlone = () => t.plays() && !appliedCount(t.w, 'next-stop') && !checksOf(t); // left to play, nothing counted or judged
        // Makes what the audio player (or player) is handed next a live stream's, as the server's PlaybackInfo does for a channel.
        // Called after the pick: over the fix's wrapper, put there at the pick.
        t.goLive = (player = t.audio) => { const play = player.play; player.play = function (streamInfo) { streamInfo.liveStreamId = 'live1'; return play.apply(this, arguments); }; };
        t.detail = () => `started ${t.startedItems()} plays ${t.plays()} current ${!!t.pm.getCurrentPlayer()} counted ${appliedCount(t.w, 'next-stop')} checks ${checksOf(t)} failed ${t.w.__webClientFixes.failed}`;
        return t;
    }
    test('next-stop', async check => {
        // Stop naming no player before the player's play: 12.4's stop has no player to act on, and the song plays.
        const [on, off, checked, watched, named, film] = await Promise.all(['f=next-stop', 'f=', 'f=&c=next-stop', 'f=&c=&w=next-stop', 'f=next-stop'].map(f => firstStop(f)).concat(firstStop('f=next-stop', { film: true })));
        for (const t of [on, off, checked, watched, film]) {
            await t.pick(); await t.pm.stop(); await t.fetched();
        }
        check('next-stop: a Stop while a first song is fetched, no player current: the song\'s play not started, nothing reported playing, counted once',
            !on.startedItems() && !on.plays() && !on.pm.getCurrentPlayer() && appliedCount(on.w, 'next-stop') === 1 && !on.w.__webClientFixes.failed.length, on.detail());
        check('next-stop: ...a first film, fetched: the same', !film.startedItems() && !film.plays() && appliedCount(film.w, 'next-stop') === 1, film.detail());
        check('next-stop: ...off: the song plays, as Jellyfin has it', off.startedItems() === 'song1' && off.plays() && !appliedCount(off.w, 'next-stop'), off.detail());
        check('next-stop: ...checking: the bug, and repaired', !checked.startedItems() && checksOf(checked) === 'next-stop:bug', checked.detail());
        check('next-stop: ...watching: the bug reported, and repaired from then on', !watched.startedItems() && checksOf(watched) === 'next-stop:bug' && appliedCount(watched.w, 'next-stop') === 1, watched.detail());
        // A stop naming a player (jellyfin-web's own clean-up of a player) isn't the user's.
        await named.pick(); await named.pm.stop(named.video); await named.fetched();
        check('next-stop: ...a stop naming a player: left to Jellyfin, the song plays, nothing counted', named.startedItems() === 'song1' && !appliedCount(named.w, 'next-stop'), named.detail());
    });
    test('next-stop', async check => {
        // Stop once the player's play is under way (its file slow to come): a song's answer withheld, its media torn
        // down. A film's is left to Jellyfin: its player asks for the video page as it begins to play, and that page,
        // with no player, would go Home or stay empty.
        const [song, film, off, clean] = await Promise.all([firstStop('f=next-stop', { slow: true }), firstStop('f=&c=next-stop', { slow: true, film: true }), firstStop('f=', { slow: true }), firstStop('f=&c=next-stop', { slow: true })]);
        for (const t of [song, film, off]) {
            await t.pick(); await t.fetched();
            t.under = !!t.element();
            await t.pm.stop(); await t.arrive();
        }
        check('next-stop: a Stop while a first song\'s file loads: not reported playing, its element emptied, counted once',
            song.under && !song.startedItems() && !song.element() && !song.pm.getCurrentPlayer() && appliedCount(song.w, 'next-stop') === 1, song.detail());
        check('next-stop: ...a first film\'s file: left to Jellyfin (the film plays), nothing counted or judged', film.under && film.startedItems() === 'film1' && film.leftAlone(), film.detail());
        check('next-stop: ...off: the song plays', off.under && off.startedItems() === 'song1' && off.plays(), off.detail());
        // No Stop: the first song plays, and a Stop once it plays is Jellyfin's own: nothing counted or judged.
        await clean.pick(); await clean.fetched(); await clean.arrive();
        const played = clean.startedItems() === 'song1' && clean.plays();
        await clean.pm.stop(); await clean.faded();
        check('next-stop: a first song with no Stop plays; a Stop once it plays is Jellyfin\'s: nothing counted or judged', played && !clean.plays() && !appliedCount(clean.w, 'next-stop') && !checksOf(clean), clean.detail());
    });
    test('next-stop', async check => {
        // The same with a converted song, which hls.js plays: ended with the song, first or after a film. Left on the
        // player, it takes the emptied element for an error and plays the song on, with no player for a Stop to reach
        // (seen live on 12.4: still sounding 20 s after the Stop).
        const [first, after] = await Promise.all([firstStop('f=next-stop', { slow: true, converted: true }), firstStop('f=next-stop', { slow: true, converted: true })]);
        await afterSong(after, filmItem('film0'));
        for (const t of [first, after]) {
            const n = t.Hls.instances.length;
            await t.pick(); await t.fetched();
            await until(() => t.Hls.instances.length > n && t.loading().length > 0, 30000);
            t.own = t.Hls.instances[n];
            const el = t.loading().pop();
            await t.pm.stop(); t.media.metadata(el, 180); await followed();
            t.left = () => `hls.js destroyed ${t.own.destroyed} on the player ${!!t.audio._hlsPlayer} asked ${t.own.calls} ${t.detail()}`;
        }
        const ended = t => t.own.destroyed && !t.audio._hlsPlayer && !t.element() && !t.pm.getCurrentPlayer() && appliedCount(t.w, 'next-stop') === 1 && !t.w.__webClientFixes.failed.length;
        check('next-stop: a Stop while a first converted song loads: its hls.js ended with it, counted once', ended(first) && !first.startedItems(), first.left());
        check('next-stop: ...a converted song picked over a film: the same', ended(after) && after.startedItems() === 'film0', after.left());
    });
    test('next-stop', async check => {
        // Next, Previous or a queue entry while a first song is fetched, before the Stop or after it: with no queue yet
        // (set as the song starts, playbackmanager.js v12.4 2369-2374) Jellyfin does nothing with it, and the Stop holds.
        const presses = [pm => pm.nextTrack(), pm => pm.previousTrack(), pm => pm.setCurrentPlaylistItem('none')];
        const runs = await Promise.all(presses.flatMap(press => [true, false].map(async before => {
            const t = await firstStop('f=next-stop');
            await t.pick();
            if (before) { press(t.pm); }
            await t.pm.stop();
            if (!before) { press(t.pm); }
            await t.fetched();
            return t;
        })));
        check('next-stop: Next, Previous or a queue entry pressed while a first song is fetched, before or after the Stop: not started, counted once',
            runs.every(t => !t.startedItems() && !t.plays() && appliedCount(t.w, 'next-stop') === 1 && !t.w.__webClientFixes.failed.length), runs.map(t => t.detail()).join(' | '));
    });
    test('next-stop', async check => {
        // A Stop while a song's file loads holds that load alone: an album played next that starts with the same song is
        // the user's, and plays (its first song known only once the server has answered). For a first song, and for one
        // picked over a film. And with a second Stop, before the album's song reaches its player, the load the first
        // Stop held is still torn down as it arrives.
        const album = async (t, song = 'song1') => {
            const n = t.pm.held('playbackInfo'), item = Object.assign(songItem('album1'), { IsFolder: true });
            t.pm.play({ items: [item] }).catch(() => {});
            Object.assign(item, { Id: song, IsFolder: false }); // the server's answer: the album's first song
            await followed(() => { while (t.pm.held('precheck')) { t.pm.release('precheck'); } }); // nextStops holds the pre-play checks
            await until(() => t.pm.held('playbackInfo') > n, 30000);
        };
        const [first, after, twice] = await Promise.all([1, 2, 3].map(() => firstStop('f=next-stop', { slow: true })));
        await afterSong(after, filmItem('film0'));
        for (const t of [first, after, twice]) {
            await t.pick(); await t.fetched();
            await until(() => t.loading().length > 0, 30000);
            const el = t.loading().pop();
            await t.pm.stop();
            await album(t);
            if (t === twice) { await t.pm.stop(); }
            await t.fetched();
            t.media.metadata(el, 180); await followed();
        }
        const plays = (t, items) => t.startedItems() === items && t.plays() && !!t.pm.getCurrentPlayer() && !t.w.__webClientFixes.failed.length;
        // Next while the next song's play waits for its HEAD request asks for that song again (the queue is still at the
        // one before): a Stop then holds that second play, as it does the first, whether it comes before or after
        // onPlaybackChanging's playbackstop for it (past the pre-play checks). And with a film picked after the Stop, the
        // film alone plays.
        const agains = await Promise.all([{}, { precheck: true }].map(o => nextStops('f=next-stop', 'audio', o))), other = await nextStops('f=next-stop', 'audio');
        await other.ends(); await other.user(); await other.fetch(); // its play under way
        await other.nextTrack(); await other.stop(); await other.pick(filmItem('film9')); await other.fetch(); await other.fetch(); await other.probe();
        if (other.next.plays > 1) { await other.probe(); }
        while (other.loading().length) { await other.load(); }
        check('next-stop: ...a film picked after that Stop: the film alone plays', other.startedItems() === 'song1,film9' && other.next.plays === 1, nextStopDetail(other));
        for (const t of agains) {
            const checked = async () => { if (t.pm.held('precheck')) { await t.precheck(); } };
            await t.ends(); await t.user(); await checked(); await t.fetch(); // its play under way
            t.once = t.next.plays === 1;
            await t.nextTrack(); await t.stop(); await checked(); await t.fetch(); await t.probe();
            if (t.next.plays > 1) { await t.probe(); }
            if (t.loading().length) { await t.load(); }
        }
        check('next-stop: Next while the next song\'s play is under way, then Stop: that song\'s second play held too', agains.every(t => t.once && t.next.plays === 1 && t.stopped()), agains.map(nextStopDetail).join(' | '));
        // The same second play under another entry of the queue than the first's: the next song picked on its album's page
        // (no entry of the queue yet), then Next; and its second entry in the queue chosen as the first one's loads.
        const [page, dup] = await Promise.all([1, 2].map(() => nextStops('f=next-stop', 'audio')));
        dup.pm.queue({ items: [songItem('song2')] });
        await dup.ends(); await dup.user();
        await page.pick(songItem('song2')); await page.fade();
        for (const t of [page, dup]) {
            await t.fetch();
            t.once = t.next.plays === 1;
            await (t === page ? t.nextTrack() : t.step(() => t.pm.setCurrentPlaylistItem(t.pm.playlist[2].PlaylistItemId)));
            t.asked = t.pm.held('playbackInfo') === 1;
            await t.stop(); await t.fetch(); await t.probe();
            if (t.next.plays > 1) { await t.probe(); }
            while (t.loading().length) { await t.load(); }
        }
        check('next-stop: ...the song picked on its page, then Next, then Stop: the queue\'s own play of it held too', page.once && page.asked && page.next.plays === 1 && page.stopped(), `${page.once} ${page.asked} ${page.next.plays} ${nextStopDetail(page)}`);
        // The album's queue is its own: its first song chosen again there plays, the load the Stop held still unanswered.
        const again = await nextStops('f=next-stop', 'audio');
        await again.ends(); await again.user(); await again.fetch(); await again.stop();
        await album(again, 'song2'); await again.fetch(); await again.probe(true); await again.load();
        again.once = again.startedItems();
        await again.step(() => again.pm.setCurrentPlaylistItem(again.pm.playlist[0].PlaylistItemId));
        await again.fade(); await again.fetch(); await again.probe(true); await again.load();
        check('next-stop: an album played after a Stop in its first song\'s load, that song chosen again in the album\'s queue: it plays', again.once === 'song1,song2' && again.startedItems() === 'song1,song2,song2' && !again.w.__webClientFixes.failed.length, `${again.once} ${again.next.plays} ${nextStopDetail(again)}`);
        check('next-stop: ...its second entry in the queue chosen, then Stop: the same', dup.once && dup.asked && dup.next.plays === 1 && dup.stopped(), `${dup.once} ${dup.asked} ${dup.next.plays} ${nextStopDetail(dup)}`);
        check('next-stop: an album played after a Stop in its first song\'s load: it plays', plays(first, 'song1'), first.detail());
        check('next-stop: ...that song picked over a film: the same', plays(after, 'film0,song1'), after.detail());
        check('next-stop: ...a second Stop before the album\'s song reaches its player: nothing plays, the first load torn down', !twice.startedItems() && !twice.plays() && !twice.element(), twice.detail());
    });
    test('next-stop', async check => {
        // A Stop holds every load under way, the one that answers last too: a song's HEAD request answered after the
        // later play's (Next as it loaded asked for the song again), or after another song's, picked and stopped as well.
        // Left alone, it plays with no player for a Stop to reach (seen live on 12.4). After a song the user picked and
        // left to play, it is Jellyfin's: ending it would end that song.
        const [again, other, left] = await Promise.all([1, 2, 3].map(() => nextStops('f=next-stop', 'audio')));
        const sounding = t => t.elements().some(el => el.getAttribute('src') && !el.paused);
        for (const t of [again, other, left]) {
            await t.ends(); await t.user(); await t.fetch(); // its play under way
            if (t === again) { await t.nextTrack(); await t.fetch(); }
            await t.stop();
            if (t !== again) { await t.pick(songItem('song3')); await t.fetch(); }
            if (t === other) { await t.stop(); }
            t.both = t.next.plays === 2;
            await t.probe(true);
            if (t.loading().length) { await t.load(); }
            t.before = t.startedItems();
            await t.probe();
            t.late = sounding(t) || t.loading().length > 0;
            if (t.loading().length) { await t.load(); }
        }
        const detail = t => `both ${t.both} before ${t.before} late ${t.late} sounding ${sounding(t)} ${nextStopDetail(t)}`;
        const silent = t => t.both && t.late && !sounding(t) && !t.src(t.audio) && t.startedItems() === 'song1' && !t.pm.getCurrentPlayer() && !t.w.__webClientFixes.failed.length;
        check('next-stop: Next while a song loads, then Stop, its first load answering last: ended too, nothing sounds', silent(again), detail(again));
        check('next-stop: ...another song picked and stopped as it loads, the first song\'s load answering last: the same', silent(other), detail(other));
        check('next-stop: ...that other song left to play: it isn\'t ended', left.both && left.before === 'song1,song3' && !!left.src(left.audio) && !!left.pm.getCurrentPlayer(), detail(left));
    });
    test('next-stop', async check => {
        // Something picked after the Stop is the user's: it plays. And a first play that fails without a word (its
        // PlaybackInfo refused) ends its move: a Stop after it holds nothing.
        const [picked, failed] = await Promise.all([firstStop('f=next-stop'), firstStop('f=next-stop')]);
        await picked.pick(); await picked.pm.stop();
        await picked.pick(songItem('song2'));
        await picked.fetched(); await picked.fetched();
        check('next-stop: a song picked after a Stop in a first song\'s load plays', picked.startedItems().split(',').indexOf('song2') >= 0 && picked.plays(), picked.detail());
        await failed.pick(); failed.pm.release('playbackInfo', new Error('refused')); await followed();
        await failed.pm.stop();
        await failed.pick(songItem('song2')); await failed.fetched();
        check('next-stop: a first play that failed, then a Stop, then a song picked: it plays, nothing counted', failed.startedItems() === 'song2' && !appliedCount(failed.w, 'next-stop'), failed.detail());
    });
    test('next-stop', async check => {
        // jellyfin-web's theme media stops by itself, naming no player (themeMediaPlayer's stopIfPlaying), on a page with
        // no theme once a theme has played: a Stop naming none can't be told from it. Once a theme has been played, a
        // first item is left to Jellyfin for as long as the page lasts.
        const t = await firstStop('f=&c=next-stop');
        await t.pick(songItem('theme1'), THEME_PLAY); await t.fetched();
        const themed = t.startedItems() === 'theme1';
        const first = await firstStop('f=&c=next-stop');
        await first.pick(songItem('theme1'), THEME_PLAY); await first.pm.stop(); await first.fetched();
        check('next-stop: a stop naming no player while a first theme is fetched: the theme is no first item to hold, left to play, nothing judged', first.startedItems() === 'theme1' && first.leftAlone(), first.detail());
        await t.pm.stop(); await t.faded(); // the theme stopped by the user: jellyfin-web still owes its own stop
        await t.pick(); await t.pm.stop(); await t.fetched();
        check('next-stop: once a theme has played, a stop naming no player while a first song loads may be jellyfin-web\'s own: the song left to play, nothing judged',
            themed && t.startedItems() === 'theme1,song1' && t.leftAlone(), t.detail());
        await t.pm.stop(); await t.faded();
        await t.pick(songItem('song2')); await t.pm.stop(); await t.fetched();
        check('next-stop: ...and after something else has started too (when jellyfin-web owes its stop can\'t be followed from outside)', t.startedItems() === 'theme1,song1,song2' && t.leftAlone(), t.detail());
    });

    test('next-stop', async check => {
        // A first Live TV channel: the server opened its stream before the player's play, and closes it only at a stop
        // report: left to play. And in a SyncPlay group, which waits for each member's start: left to play too.
        const [live, group] = await Promise.all([firstStop('f=&c=next-stop'), firstStop('f=&c=next-stop')]);
        await live.pick();
        live.goLive();
        await live.pm.stop(); await live.fetched();
        check('next-stop: a Stop while a first Live TV channel opens: left to play (its stream on the server is closed only by a stop report), nothing counted or judged',
            live.startedItems() === 'song1' && live.leftAlone(), live.detail());
        group.pm.syncPlayEnabled = true;
        await group.pick(); await group.pm.stop(); await group.fetched();
        check('next-stop: a Stop while a SyncPlay group\'s first item loads: left to play (the group waits for each member\'s start), nothing counted or judged',
            group.startedItems() === 'song1' && group.leftAlone(), group.detail());
    });
    // The same harness with a song playing first (not a first item): afterSong(t, item) plays it (song0, or a film) and waits for its start.
    const afterSong = async (t, item = songItem('song0')) => {
        t.pm.unhold('playbackInfo');
        t.pm.play({ items: [item] }).catch(() => {});
        await until(() => !!t.element(), 30000);
        await t.arrive();
        await until(() => t.startedItems() === item.Id, 30000);
        t.pm.hold('playbackInfo');
    };
    test('next-stop', async check => {
        // Next within a theme's own items: jellyfin-web's stop holds the next theme, as a user's Stop. And a film
        // picked while a theme video plays (in the video player, without the video page): left to Jellyfin once its
        // player's play is under way, as after an item in another player.
        const [next, film] = await Promise.all([firstStop('f=next-stop', { slow: true }), firstStop('f=&c=next-stop', { slow: true })]);
        await next.pick(songItem('theme1'), Object.assign({ items: [songItem('theme1'), songItem('theme2')] }, THEME_PLAY)); await next.fetched(); await next.arrive();
        await until(() => next.startedItems() === 'theme1', 30000);
        const n = next.pm.held('playbackInfo');
        next.pm.nextTrack();
        await until(() => next.pm.held('playbackInfo') > n, 30000);
        await next.pm.stop(); await next.fetched();
        check('next-stop: a stop naming no player after Next within a theme\'s items: the next theme not started', next.startedItems() === 'theme1' && appliedCount(next.w, 'next-stop') >= 1, next.detail());
        await film.pick(filmItem('themevideo'), THEME_PLAY); await film.fetched(); await film.arrive();
        await until(() => film.startedItems() === 'themevideo', 30000);
        await film.pick(filmItem('film1')); await film.fetched();
        await until(() => film.loading().length > 0, 30000);
        const el = film.loading().pop();
        await film.pm.stop(film.pm.getCurrentPlayer());
        if (el) { film.media.metadata(el, 180); }
        await followed();
        check('next-stop: a film picked while a theme video plays, the bar\'s Stop while its file loads: left to Jellyfin, nothing counted or judged', !!el && !appliedCount(film.w, 'next-stop') && !checksOf(film) && !film.w.__webClientFixes.failed.length, film.detail());
    });
    // The calls of a player's stop from here on.
    const countStops = player => {
        let n = 0;
        const stop = player.stop;
        player.stop = function () { n++; return stop.apply(this, arguments); };
        return () => n;
    };
    test('next-stop', async check => {
        // Something picked while a theme plays. bar: the now-playing bar's Stop, naming the player, is the user's. two:
        // a theme picked while one plays (the next page's theme): a stop naming no player is for both.
        const [bar, two] = await Promise.all([firstStop('f=next-stop'), firstStop('f=next-stop', { slow: true })]);
        for (const t of [bar, two]) {
            await t.pick(songItem('theme1'), THEME_PLAY); await t.fetched();
            if (t === two) { await t.arrive(); }
            await until(() => t.startedItems() === 'theme1', 30000);
        }
        await bar.pick();
        await bar.pm.stop(bar.pm.getCurrentPlayer());
        await bar.fetched(); await wait(20);
        check('next-stop: an item picked while a theme plays, a Stop naming the player (the bar\'s): the user\'s, the item not started', bar.startedItems() === 'theme1' && appliedCount(bar.w, 'next-stop') >= 1, bar.detail());
        await two.pick(songItem('theme2'), THEME_PLAY);
        await two.pm.stop(); await two.fetched(); await wait(20);
        check('next-stop: a theme picked while a theme plays, a stop naming no player: for both, the second not started', two.startedItems() === 'theme1' && appliedCount(two.w, 'next-stop') >= 1, two.detail());
    });
    test('next-stop', async check => {
        // jellyfin-web's own stop of its theme, naming no player, as the user leaves the theme's page before the item
        // picked there starts (themeMediaPlayer.js v12.4 54-60; seen live on 12.4: the film picked never played): not
        // held as the user's, whenever it comes. own: while the item is fetched. under: once it loads in the theme's
        // player. fade: while the theme fades out for a film (passed on, it would cut the fade short, and
        // onPlaybackChanging's stop would never end: answered with nothing done).
        const [own, under, twice, fade] = await Promise.all([firstStop('f=&c=next-stop')].concat([1, 2, 3].map(() => firstStop('f=&c=next-stop', { slow: true }))));
        for (const t of [own, under, twice, fade]) {
            await t.pick(songItem('theme1'), THEME_PLAY); await t.fetched();
            if (t !== own) { await t.arrive(); }
            await until(() => t.startedItems() === 'theme1', 30000);
        }
        await own.pick();
        await own.pm.stop();
        await own.fetched(); await wait(20);
        check('next-stop: a stop naming no player after an item was picked while a theme played (jellyfin-web\'s own, on leaving the theme\'s page): the item plays, nothing counted or judged',
            own.startedItems() === 'theme1,song1' && own.leftAlone(), own.detail());
        await under.pick(); await under.fetched();
        await until(() => under.loading().length > 0, 5000);
        const el = under.loading().pop();
        await under.pm.stop();
        if (el) { under.media.metadata(el, 180); }
        await until(() => under.startedItems() === 'theme1,song1', 3000);
        check('next-stop: ...while the item picked loads in the theme\'s player: the item plays, nothing counted or judged', !!el && under.startedItems() === 'theme1,song1' && under.leftAlone(), under.detail());
        await twice.pick(); await twice.fetched();
        await until(() => twice.loading().length > 0, 5000);
        await twice.pm.stop(); await twice.pm.stop();
        if (twice.loading().length) { twice.media.metadata(twice.loading().pop(), 180); }
        await wait(20);
        check('next-stop: ...a second one there: the user\'s, the song not started', twice.startedItems() === 'theme1' && !twice.plays() && appliedCount(twice.w, 'next-stop') === 1, twice.detail());
        const theme = fade.element();
        const stops = countStops(fade.audio);
        await fade.pick(filmItem('film1')); fade.pm.release('playbackInfo'); // a film: the audio player fades out only for another player's item
        await until(() => theme.volume < 1, 3000); // fading out, 0.7 s in all
        fade.fading = theme.volume < 1 && !theme.paused;
        await fade.pm.stop();
        const reached = stops(); // onPlaybackChanging's alone
        await until(() => fade.loading().length > 0, 3000);
        if (fade.loading().length) { fade.media.metadata(fade.loading().pop(), 180); }
        await until(() => fade.startedItems() === 'theme1,film1', 3000);
        check('next-stop: ...while the theme fades out for a film picked: not passed on to the player, the film plays, nothing counted or judged', fade.fading && reached === 1 && fade.startedItems() === 'theme1,film1' && !appliedCount(fade.w, 'next-stop') && !checksOf(fade), `${reached} ${fade.detail()}`);
    });
    test('next-stop', async check => {
        // The same stop once the item picked loads in the video player, which played the theme video: passed on, it ends
        // that load, whose play answers all the same (seen live on 12.4 with no plugin: the film never played, was
        // reported playing at 0:00, and lost its saved place). A film and a channel (its stream opened on the server).
        // off, watched: without the fix. again, named: more Stops while the film loads, naming no player or the player (the
        // user's: a remote's, the now-playing bar's). None reaches the load, so the film's place can't be lost.
        // group: a SyncPlay group's Stop names the player too, comes once, and is passed on.
        const [film, live, off, watched, again, named, group] = await Promise.all(['f=&c=next-stop', 'f=&c=next-stop', 'f=', 'f=&c=&w=next-stop', 'f=&c=next-stop', 'f=&c=next-stop', 'f=&c=next-stop'].map(f => firstStop(f, { slow: true })));
        for (const t of [film, live, off, watched, again, named, group]) {
            await t.pick(filmItem('themevideo'), THEME_PLAY); await t.fetched(); await t.arrive();
            await until(() => t.startedItems() === 'themevideo', 30000);
            await t.pick(filmItem('film1'));
            if (t === live) { t.goLive(t.video); }
            await t.fetched();
            await until(() => t.loading().length > 0, 30000);
            t.el = t.loading().pop();
            await t.pm.stop();
            if (t === again) { await t.pm.stop(); }
            if (t === named) { await t.pm.stop(t.video); }
            if (t === group) { t.pm.syncPlayEnabled = true; await t.pm.stop(t.video); }
            if (t.el) { t.media.metadata(t.el, 180); }
            await followed();
        }
        await Promise.all([film, live, again, named].map(t => until(() => t.startedItems() === 'themevideo,film1', 3000)));
        const alone = await firstStop('f=&c=next-stop', { slow: true }); // nothing picked over it: the stop is the theme's
        await alone.pick(filmItem('themevideo'), THEME_PLAY); await alone.fetched(); await alone.arrive();
        await until(() => alone.startedItems() === 'themevideo', 30000);
        const played = alone.plays();
        await alone.pm.stop(); await followed();
        check('next-stop: a stop naming no player with nothing picked over the theme video: the theme stopped, nothing counted or judged', played && !alone.plays() && !alone.pm.getCurrentPlayer() && !appliedCount(alone.w, 'next-stop') && !checksOf(alone), alone.detail());
        check('next-stop: a stop naming no player while a film loads over a theme video (jellyfin-web\'s own, on leaving the theme\'s page): the film plays, nothing counted or judged', !!film.el && film.startedItems() === 'themevideo,film1' && film.el.isConnected && film.leftAlone(), film.detail());
        check('next-stop: ...a channel: the same', !!live.el && live.startedItems() === 'themevideo,film1' && live.el.isConnected && live.leftAlone(), live.detail());
        await film.pm.stop(); await followed();
        check('next-stop: ...and the next Stop, once the film plays, stops it', !film.plays() && !film.pm.getCurrentPlayer() && !appliedCount(film.w, 'next-stop'), film.detail());
        for (const [t, what] of [[again, 'a second one'], [named, 'one naming the player (the bar\'s)']]) {
            check(`next-stop: ...${what} while the film still loads: the film plays all the same`, !!t.el && t.startedItems() === 'themevideo,film1' && t.el.isConnected && t.leftAlone(), t.detail());
        }
        check('next-stop: ...a SyncPlay group\'s Stop: passed on, the film not playing', !!group.el && !group.el.isConnected && !group.plays() && !appliedCount(group.w, 'next-stop'), group.detail());
        for (const [t, what] of [[off, 'off'], [watched, 'only watching for the bug']]) {
            check(`next-stop: ...${what}: the film reported started, its element out of the page (Jellyfin's bug)`, !!t.el && t.startedItems() === 'themevideo,film1' && !t.el.isConnected && !t.plays(), t.detail());
        }
    });
    test('next-stop', async check => {
        // ...and outside the fade it is passed on to Jellyfin's stop, like any stop that isn't the user's, so that the
        // stop wrappers beneath (another plugin's) get it.
        const t = await nextStops('f=&c=next-stop', 'audio', { themed: true }); // song1, playing, is a theme
        const stops = countStops(t.audio);
        await t.pick(songItem('song3'));
        const before = stops(); // onPlaybackChanging's
        await t.stop(); await t.fetch(); await t.probe(); await t.load();
        check('next-stop: a stop naming no player after a pick over a theme, the player holding nothing: passed on to Jellyfin\'s stop, the item picked plays, nothing counted or judged',
            before === 1 && stops() === 2 && t.startedItems() === 'song1,song3' && !appliedCount(t.w, 'next-stop') && !checks(t.posts).length, `${before} ${stops()} ${nextStopDetail(t)}`);
    });
    test('next-stop', async check => {
        // ...and when the theme reaches its own end between the pick and the pick's onPlaybackChanging (its playbackstop
        // names what is queued behind the theme, and comes first): the pick is still one made over a theme.
        const t = await nextStops('f=&c=next-stop', 'audio', { themed: true, precheck: true }); // song1, playing, is a theme; song2 behind it
        await t.pick(songItem('song3'));
        await t.ends(); await t.precheck();
        await t.stop(); await t.fetch();
        try { await t.probe(true); await t.load(); } catch (e) { /* held: no file asked for */ }
        check('next-stop: a stop naming no player after a pick over a theme that ended meanwhile: the item picked plays, nothing counted or judged',
            /(^|,)song3$/.test(t.startedItems()) && !appliedCount(t.w, 'next-stop') && !checks(t.posts).length, nextStopDetail(t));
    });
    test('next-stop', async check => {
        // A pick over a theme that fails without a playback event (nothing to play: playbackmanager.js v12.4 2337-2341)
        // is over once its play has answered: a Stop naming no player between two theme songs later is held as before.
        const t = await firstStop('f=next-stop');
        t.pm.play(Object.assign({ items: [songItem('theme1'), songItem('theme2'), songItem('theme3')] }, THEME_PLAY)).catch(() => {});
        await until(() => t.pm.held('playbackInfo') > 0, 30000);
        await t.fetched();
        await until(() => t.startedItems() === 'theme1', 30000);
        t.pm.play({ items: [] }).catch(() => {}); await followed();
        t.media.finish(t.element()); await followed();
        await until(() => t.pm.held('playbackInfo') > 0, 30000);
        await t.fetched();
        await until(() => t.startedItems() === 'theme1,theme2', 30000);
        t.media.finish(t.element()); await followed();
        await t.pm.stop();
        await wait(50);
        while (t.pm.held('playbackInfo')) { await t.fetched(); }
        await wait(50);
        check('next-stop: a pick over a theme that failed without a word, then a Stop naming no player between two later theme songs: the next one not started', t.startedItems() === 'theme1,theme2' && appliedCount(t.w, 'next-stop') >= 1, t.detail());
    });
    test('next-stop', async check => {
        // failed: two picks over a theme, the second with nothing to play: it answers at once, with no playback event
        // (playbackmanager.js v12.4 2337-2341), while the first still loads, and jellyfin-web still owes its theme a
        // stop. started: a pick over a theme has started (jellyfin-web owes none from then on: themeMediaPlayer.js
        // v12.4 135-141), so a Stop naming no player while the next pick is fetched is the user's.
        const [failed, started] = await Promise.all([firstStop('f=&c=next-stop'), firstStop('f=next-stop')]);
        for (const t of [failed, started]) {
            await t.pick(songItem('theme1'), THEME_PLAY); await t.fetched();
            await until(() => t.startedItems() === 'theme1', 30000);
        }
        failed.pm.hold('precheck'); // the first pick held before onPlaybackChanging
        failed.pm.play({ items: [failed.item] }).catch(() => {});
        await until(() => failed.pm.held('precheck') > 0, 30000);
        failed.pm.play({ items: [] }).catch(() => {}); await followed();
        failed.pm.release('precheck');
        await until(() => failed.pm.held('playbackInfo') > 0, 30000);
        await failed.pm.stop();
        await failed.fetched(); await wait(20);
        check('next-stop: a stop naming no player after a second pick over a theme failed without a word, the first still loading: the first plays, nothing counted or judged',
            failed.startedItems() === 'theme1,song1' && failed.leftAlone(), failed.detail());
        await started.pick(); await started.fetched();
        await until(() => started.startedItems() === 'theme1,song1', 30000);
        await started.pick(songItem('song2'));
        await started.pm.stop();
        await started.fetched(); await wait(20);
        check('next-stop: a pick over a theme has started, a Stop naming no player while the next pick is fetched: the user\'s, that pick not started',
            started.startedItems() === 'theme1,song1' && appliedCount(started.w, 'next-stop') >= 1, started.detail());
    });
    test('next-stop', async check => {
        // A theme ending into an item queued behind it (Add to queue, Play next): what is coming isn't a theme's, so a
        // stop naming no player in that gap may be jellyfin-web's own of its theme, and isn't held: passed on to
        // Jellyfin, the queued song plays, as without the fix.
        const t = await nextStops('f=&c=next-stop', 'audio', { themed: true }); // song1, playing, is a theme
        await t.ends(); await t.stop(); await t.user(); await t.fetch(); await t.probe(); await t.load();
        check('next-stop: a stop naming no player as a theme ends into a queued song: not held, the song plays, nothing counted or judged', t.startedItems() === 'song1,song2' && !appliedCount(t.w, 'next-stop') && !checks(t.posts).length, nextStopDetail(t));
        const fetched = await nextStops('f=&c=next-stop', 'audio', { themed: true });
        await fetched.ends(); await fetched.user(); await fetched.stop(); await fetched.fetch(); await fetched.probe(); await fetched.load();
        check('next-stop: ...a stop while the queued song is fetched: the same', fetched.startedItems() === 'song1,song2' && !appliedCount(fetched.w, 'next-stop') && !checks(fetched.posts).length, nextStopDetail(fetched));
    });
    test('next-stop', async check => {
        // A theme video asks for no video page (fullscreen false), so its play under way is withheld like a song's:
        // after a theme song (another player) and after a theme video.
        const [song, video] = await Promise.all([firstStop('f=next-stop', { slow: true }), firstStop('f=next-stop', { slow: true })]);
        for (const t of [song, video]) {
            const before = t === song ? songItem('theme1') : filmItem('themevideo1');
            await t.pick(before, THEME_PLAY); await t.fetched(); await t.arrive();
            await until(() => t.startedItems() === before.Id, 30000);
            await t.pick(filmItem('themevideo2'), THEME_PLAY); await t.fetched();
            await until(() => t.loading().length > 0, 30000);
            const el = t.loading().pop();
            await t.pm.stop();
            if (el) { t.media.metadata(el, 180); }
            await followed();
            t.el = el;
        }
        check('next-stop: a stop while a theme video loads after a theme song: withheld (not reported playing), counted once', !!song.el && song.startedItems() === 'theme1' && appliedCount(song.w, 'next-stop') === 1, song.detail());
        check('next-stop: ...after a theme video: withheld, counted once', !!video.el && video.startedItems() === 'themevideo1' && appliedCount(video.w, 'next-stop') === 1, video.detail());
    });
    test('next-stop', async check => {
        // A film after a film, in the same player (as an episode after another): its page is up already, so a Stop while
        // its file loads is still carried out, its play's answer withheld.
        const t = await firstStop('f=next-stop', { slow: true });
        await afterSong(t, filmItem('film0'));
        await t.pick(filmItem('film1')); await t.fetched();
        await until(() => t.loading().length > 0, 30000);
        const el = t.loading().pop();
        await t.pm.stop();
        t.media.metadata(el, 180); await followed();
        check('next-stop: a film picked while a film plays, Stop while its file loads: withheld (not reported playing), counted once', t.startedItems() === 'film0' && appliedCount(t.w, 'next-stop') === 1, t.detail());
    });
    test('next-stop', async check => {
        // Not a first item (a song plays): a film picked, Stop once its player's play is under way. Left to Jellyfin as
        // a first film is: withheld, its player has asked for the video page, which then stays empty (seen live on
        // 12.4). A song the same way is still withheld.
        const [film, song] = await Promise.all([firstStop('f=&c=next-stop', { slow: true }), firstStop('f=next-stop', { slow: true })]);
        for (const t of [film, song]) {
            await afterSong(t);
            await t.pick(t === film ? filmItem('film1') : songItem('song1')); await t.fetched();
            await until(() => t.loading().length > 0, 30000); // the song before fades out first (0.7 s)
            const el = t.loading().pop();
            t.under = !!el;
            await t.pm.stop();
            if (el) { t.media.metadata(el, 180); }
            await followed();
        }
        check('next-stop: a film picked while a song plays, Stop while its file loads: left to Jellyfin (the film plays), nothing counted or judged',
            film.under && film.startedItems() === 'song0,film1' && !appliedCount(film.w, 'next-stop') && !checksOf(film) && !film.w.__webClientFixes.failed.length, film.detail());
        check('next-stop: ...a song picked the same way: withheld, counted once', song.under && song.startedItems() === 'song0' && appliedCount(song.w, 'next-stop') === 1, song.detail());
    });
    test('next-stop', async check => {
        // Not a first item: a Live TV channel picked while a song plays, Stop before its play reaches the player. The
        // server opened its stream at the PlaybackInfo and closes it only at a stop report: refused, it stayed open on
        // the tuner (seen live on 12.4). Left to play; a song the same way is refused.
        const [live, song] = await Promise.all([firstStop('f=&c=next-stop'), firstStop('f=next-stop')]);
        for (const t of [live, song]) {
            await afterSong(t);
            await t.pick(songItem('song1'));
            if (t === live) {
                t.goLive();
            }
            await t.pm.stop(); await t.fetched();
        }
        check('next-stop: a Live TV channel picked while a song plays, Stop before it starts: left to play (its stream on the server is closed only by a stop report), nothing counted for its play',
            live.startedItems() === 'song0,song1' && live.plays() && !live.w.__webClientFixes.failed.length, live.detail());
        check('next-stop: ...a song picked the same way: not started', song.startedItems() === 'song0' && appliedCount(song.w, 'next-stop') >= 1, song.detail());
    });
    test('next-stop', async check => {
        // A held item's late play (a Stop in a gap, its next song's play already under way), coming after something
        // else was picked, is refused without ending that pick's first move: a Stop while the pick loads still holds it.
        const t = await firstStop('f=next-stop');
        t.pm.unhold('playbackInfo');
        t.pm.play({ items: [songItem('song1'), songItem('song2')] }).catch(() => {});
        await until(() => t.startedItems() === 'song1', 30000);
        t.pm.hold('playbackInfo');
        t.media.finish(t.element()); await until(() => t.pm.held('playbackInfo') > 0, 30000); // song2's play under way
        await t.pm.stop(); await followed();
        const stopped = !t.pm.getCurrentPlayer();
        await t.pick(songItem('song3')); // two wait now: song2's, then song3's
        await t.fetched(); // song2's play: held, refused
        await t.pm.stop(); await t.fetched(); // song3's, after a Stop of its own
        check('next-stop: a held item\'s late play doesn\'t end the first move of a pick since: a Stop while that pick loads holds it',
            stopped && t.startedItems() === 'song1' && !t.plays() && appliedCount(t.w, 'next-stop') === 2, 'stopped ' + stopped + ' ' + t.detail());
    });

    // ================================================================ early-tracks (not reported)
    // jellyfin-web 12.4's playbackManager and video player (jellyfinPlayback), the player registered once the fixes are
    // there: Alpha plays with its second audio track and its burned-in subtitles (audio 2, subtitles 4: the tracks that
    // play asked for, which onPlaybackStarted makes the player's), then Delta opens with its own (audio 1, no
    // subtitles) and loads, and a change of quality is made on the player meanwhile: changeStream calls the player's
    // getDeviceProfile and, as it answers, asks the server for the player's audio and subtitle tracks. asked: what
    // that request asked for; atOpen: the player's tracks as Delta's first stream was handed to it.
    // opts.first: Delta is the player's first item (no tracks before), opened with audio 2 and subtitles 4, as chosen
    // on the item page; opts.same: Delta opens with Alpha's tracks; opts.picked: the change is an audio track picked
    // (2); opts.set: a Jellyfin that gives the player Delta's tracks before the change (a stand-in: the test does);
    // opts.late: the change made once Delta has started; opts.other: another plugin's player.
    async function earlyTrackChanges(fixes, opts = {}) {
        const handed = [];
        let atOpen = null;
        const choices = player => [player.audioStreamIndex, player.subtitleStreamIndex, player.secondarySubtitleStreamIndex].join(' ');
        const t = await jellyfinPlayback(fixes, {
            profile: EITHER, registered: true, pm: { hold: ['changeInfo', 'stopEncoding'] },
            players: p => {
                const used = opts.other ? p.another('otherplayer', 'video') : p.video, play = used.play;
                used.play = function (streamInfo) {
                    handed.push(streamInfo);
                    atOpen = choices(used);
                    return play.apply(this, arguments);
                };
                return opts.other ? [used] : [p.audio, used];
            }
        });
        const pm = t.pm, player = pm.getPlayers().find(p => p.canPlayMediaType('Video'));
        // the tracks the server plays an item with: those remembered or chosen for it
        const film = (id, audio, subtitles) => Object.assign(twoTracks(id), { DefaultAudioStreamIndex: audio, DefaultSubtitleStreamIndex: subtitles });
        if (!opts.first) {
            t.media.defaultDuration = 600;
            pm.play({ items: [film('alpha', 2, 4)] });
            await t.started(0);
        }
        t.media.defaultDuration = undefined;
        pm.play({ items: [opts.first || opts.same ? film('delta', 2, 4) : film('delta', 1, -1)] });
        await until(() => handed.some(streamInfo => streamInfo.item.Id === 'delta'), 30000);
        await turns();
        const first = handed[handed.length - 1], opened = atOpen, starts = t.starts();
        const plays = async () => {
            t.media.metadata(t.lastElement(), 600);
            await until(() => t.starts() > starts, 30000);
            await turns();
        };
        if (opts.set) { Object.assign(player, { audioStreamIndex: first.mediaSource.DefaultAudioStreamIndex, subtitleStreamIndex: first.mediaSource.DefaultSubtitleStreamIndex, secondarySubtitleStreamIndex: first.mediaSource.DefaultSecondarySubtitleStreamIndex }); }
        if (opts.late) { await plays(); }
        const requests = pm.playbackInfos.length;
        if (opts.picked) { pm.setAudioStreamIndex(2, player); } else { pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }, player); }
        await turns();
        await t.answerChange();
        const asked = pm.playbackInfos.slice(requests).map(q => q.audioStreamIndex + ' ' + q.subtitleStreamIndex).join();
        if (!opts.late) { await plays(); }
        return Object.assign(t, { player, first, atOpen: opened, asked });
    }
    test('early-tracks', async check => {
        // A change as Delta opens after Alpha: fixed, it asks for Delta's tracks (Delta given them as its play began);
        // checking and watching, Jellyfin's tracks are the bug, put right before the change reads them; off, the change
        // asks for Alpha's (the bug the fix is for). The player's first item, its tracks chosen on the item page: the
        // change asks for them, not the server's defaults (none asked).
        const runs = await Promise.all([['f=early-tracks'], ['f=&c=early-tracks'], ['f=&w=early-tracks'], ['f='], ['f=early-tracks', { first: true }], ['f=', { first: true }], ['f=&c=early-tracks', { first: true }]].map(([f, o]) => earlyTrackChanges(f, o)));
        const [fixed, asked, watched, off, first, firstOff, firstAsked] = runs;
        check('early-tracks: a change as an item opens asks for its tracks, not the previous item\'s, counted once', fixed.asked === '1 -1' && appliedCount(fixed.w, 'early-tracks') === 1 &&
            /previous item's audio and subtitle tracks/.test(appliedDetails(fixed.w, 'early-tracks')[0]), `${fixed.asked} ${appliedCount(fixed.w, 'early-tracks')}`);
        check('early-tracks: ...given them as its play began (before onPlaybackStarted, which sets the same); checking and off, the player keeps the previous item\'s until then', fixed.atOpen === '1 -1 -1' && asked.atOpen === '2 4 -1' && off.atOpen === '2 4 -1',
            `${fixed.atOpen} | ${asked.atOpen} | ${off.atOpen}`);
        check('early-tracks check: the bug, once, and the change asks for the item\'s tracks', checksOf(asked) === 'early-tracks:bug' && asked.asked === '1 -1' && appliedCount(asked.w, 'early-tracks') === 1, `${checks(asked.posts)} ${asked.asked}`);
        check('early-tracks watch: the bug reported, the fix back on, and that change put right', checksOf(watched) === 'early-tracks:bug' && watched.asked === '1 -1' && modeOf(watched.w, 'early-tracks') === 'fix', `${checks(watched.posts)} ${watched.asked}`);
        check('early-tracks: off: the change asks for the previous item\'s tracks (the bug the fix is for)', off.asked === '2 4' && !checks(off.posts).length, off.asked);
        check('early-tracks: the player\'s first item: the change asks for the tracks chosen for it, not none', first.asked === '2 4' && firstOff.asked === 'undefined undefined', `${first.asked} | ${firstOff.asked}`);
        // no item has started on the player yet: its play and getDeviceProfile were wrapped as it was registered
        check('early-tracks check: the player\'s first item: the bug, and the change asks for its tracks', checksOf(firstAsked) === 'early-tracks:bug' && firstAsked.asked === '2 4', `${checksOf(firstAsked)} ${firstAsked.asked}`);
    });
    test('early-tracks', async check => {
        // Left alone: the same tracks on both items; a track picked as it loads (the change given it, the subtitles the
        // item's); a change once it has started; another plugin's player. Checking, Jellyfin setting the item's tracks
        // before the change: a clean pass.
        const runs = await Promise.all([['f=&c=early-tracks', { same: true }], ['f=early-tracks', { picked: true }], ['f=&c=early-tracks', { late: true }], ['f=early-tracks', { other: true }],
            ['f=&c=early-tracks', { set: true }]].map(([f, o]) => earlyTrackChanges(f, o)));
        const [same, picked, late, other, set] = runs;
        check('early-tracks: the same tracks on both items, or a change once the item has started: nothing counted or judged', [same, late].every(t => !appliedCount(t.w, 'early-tracks') && !checks(t.posts).length) && same.asked === '2 4' && late.asked === '1 -1',
            [same, late].map(t => `${t.asked} ${checks(t.posts)}`).join(' | '));
        check('early-tracks: a track picked as the item loads: the change asks for it, with the item\'s subtitles', picked.asked === '2 -1', picked.asked);
        check('early-tracks: another plugin\'s player: its play and getDeviceProfile left as they are', !Object.prototype.hasOwnProperty.call(other.player, '__wcfTracksPlay') && other.asked === '2 4' && !appliedCount(other.w, 'early-tracks'), other.asked);
        check('early-tracks check: Jellyfin giving the item its tracks before the change: a clean pass, nothing counted', checksOf(set) === 'early-tracks:clean' && set.asked === '1 -1' && !appliedCount(set.w, 'early-tracks'), checksOf(set));
    });

    // ================================================================ early-pause (not reported)
    // jellyfin-web 12.4's playbackManager and players (jellyfinPlayback) where a Pause meets an item on its way: the
    // audio and the video player, and book, another plugin's, which takes the items marked book; all registered once
    // the fixes are there. play(items) sets the queue and plays its first item; nextTrack, previousTrack and
    // setCurrentPlaylistItem play another of it. An item on its way waits for the server's answer (fetch(): then its
    // stream is its player's and handed to the player's play), then its element loads until load() lets it play, or
    // load('fail') has the browser refuse the source: a video's failed play is retried 100 ms later as a reload.
    // arrive(): both. ends(player): its item ends, as far as playbackManager's playbackstop; the next item waits for
    // user(). changes(player): a quality change while the item plays, as far as the reload handed to the player.
    // opts.refused: the browser refuses every play (NotAllowedError, which Jellyfin takes for a success, the element
    // left paused). opts.firefox: an element whose play fails isn't paused by it. opts.syncPlay: in a SyncPlay group.
    // opts.wrapped: 'before' or 'after', another plugin's wrappers of the three commands (marked __otherPause), put on
    // before the script finds playbackManager or after.
    // For the checks: pm.starts, each start as playbackManager announced it (the item, and paused or playing); on each
    // player, quiet (its element paused, or none), pauses (calls of its pause) and asked (the script's own calls of its
    // paused);
    // pm.pause answers 'paused', which Jellyfin's doesn't, to show the answer kept.
    const EARLY_COMMANDS = ['pause', 'unpause', 'playPause'];
    async function earlyPauses(fixes, opts = {}) {
        const sent = [], starts = [], handed = [];
        let book = null, elementOf = null;
        const other = (pm, name) => { const below = pm[name]; pm[name] = Object.assign(function () { sent.push(name); return below.apply(this, arguments); }, { __otherPause: true }); };
        const t = await jellyfinPlayback(fixes, {
            profile: EITHER, registered: true, pm: { hold: ['playbackInfo', 'user'], errorDelay: 100 },
            before: win => {
                // a play() ended by a pause() rejects, which Jellyfin's unpause leaves uncaught: a browser only logs it
                const play = win.HTMLMediaElement.prototype.play;
                win.HTMLMediaElement.prototype.play = function () { const answer = play.apply(this, arguments); answer.catch(() => {}); return answer; };
            },
            players: p => {
                book = p.another('otherplayer');
                book.canPlayItem = item => !!item.book;
                const list = [book, p.audio, p.video];
                list.forEach(player => {
                    const { play, pause, paused } = player;
                    Object.assign(player, { pauses: 0, asked: 0 });
                    player.play = function (streamInfo) { handed.push(streamInfo); return play.apply(this, arguments); };
                    player.pause = function () { player.pauses++; return pause.apply(this, arguments); };
                    // by the script itself (its code is eval'd in setup), not by Jellyfin, which asks for every state it reads
                    player.paused = function () { if (/eval at setup/.test(new Error().stack.split('\n')[2])) { player.asked++; } return paused.apply(this, arguments); };
                    Object.defineProperty(player, 'quiet', { get: () => { const el = elementOf(player); return !el || el.paused; } });
                });
                return list;
            },
            made: pm => {
                const pause = pm.pause;
                pm.pause = function () { pause.apply(this, arguments); return 'paused'; };
                if (opts.wrapped === 'before') { EARLY_COMMANDS.forEach(name => other(pm, name)); }
            }
        });
        const pm = t.pm, ev = t.w.Events;
        elementOf = player => (player === t.video ? t.doc.querySelector('video') : player._mediaElement);
        t.media.defaultDuration = undefined;
        if (opts.refused) { t.media.playRejects = 'NotAllowedError'; }
        if (opts.firefox) { t.media.pausesFailedPlay = false; }
        if (opts.syncPlay) { pm.syncPlayEnabled = true; }
        if (opts.wrapped === 'after') { EARLY_COMMANDS.forEach(name => other(pm, name)); }
        pm.starts = starts;
        ev.on(pm, 'playbackstart', (e, player, state) => starts.push(state.NowPlayingItem.Id + (state.PlayState.IsPaused ? ' paused' : ' playing')));
        let stops = 0;
        ev.on(pm, 'playbackstop', () => { stops++; });
        const song = n => songItem('song' + n), film = n => filmItem('film' + n);
        const playerFor = item => (item.book ? book : item.MediaType === 'Video' ? t.video : t.audio);
        const loading = t.loading;
        // act(), then until count() has grown, and what follows that with no timer.
        const more = async (count, act) => {
            const before = count();
            if (act) { act(); }
            await until(() => count() > before, 30000);
            await turns();
        };
        const handedCount = () => handed.length, stopCount = () => stops;
        const fetch = async () => {
            await until(() => pm.held('playbackInfo'), 30000);
            await more(handedCount, () => pm.release('playbackInfo'));
        };
        const load = async (how = 'ok') => {
            if (how === 'fail') { // the play refused at once: no timer passes before the retry's 100 ms begin
                loading().forEach(el => t.media.fail(el, 4));
                await turns();
                return;
            }
            loading().forEach(el => t.media.metadata(el, 180));
            await elementTurns();
        };
        const user = async () => { await until(() => pm.held('user'), 30000); pm.release('user'); await turns(); };
        const arrive = async () => { await fetch(); await load(); };
        const playing = async items => { pm.play({ items }); await arrive(); };
        const ends = player => more(stopCount, () => t.media.finish(elementOf(player)));
        const changes = player => more(handedCount, () => pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }, player));
        // ask(), then Jellyfin's stop of the player before (a few timers after the ask, the item still on its way): a
        // command after it finds that player with no stream.
        const gone = ask => more(stopCount, ask);
        const retried = () => more(handedCount);
        const count = () => appliedCount(t.w, 'early-pause');
        const entry = index => pm._playQueueManager.getPlaylist()[index].PlaylistItemId; // the queue's name for an item, which setCurrentPlaylistItem takes
        return Object.assign(t, { book, playerFor, sent, song, film, entry, fetch, load, user, playing, arrive, ends, changes, gone, retried, count });
    }
    // What the fix leaves as Jellyfin has it, each with the fix on and off.
    test('early-pause', async check => {
        const both = (name, play, ok, opts) => cases(check, f => earlyPauses(f, opts), play, [[name, [['early-pause']], ok], [name + ' (off)', ['f='], ok]], r => `${r.pm.starts} ${r.count()} ${r.answer} ${r.book.pauses}/${r.book.asked}`);
        await Promise.all([
            both('early-pause: no Pause: the item plays, its player never paused, nothing counted', async r => { r.pm.play({ items: [r.song(1)] }); await r.arrive(); },
                r => r.pm.starts.join() === 'song1 playing' && !r.audio.quiet && r.audio.pauses === 0 && r.count() === 0),
            both('early-pause: Play/Pause twice as a first item loads: it plays', async r => { r.pm.play({ items: [r.song(1)] }); r.pm.playPause(); r.pm.playPause(); await r.arrive(); },
                r => !r.audio.quiet && r.count() === 0),
            both('early-pause: a Pause, then Next, Previous or a pick from the queue: the new item plays', async r => {
                await r.playing([r.song(1), r.song(2), r.song(3)]);
                for (const ask of [() => r.pm.nextTrack(), () => r.pm.previousTrack(), () => r.pm.setCurrentPlaylistItem(r.entry(2))]) {
                    r.pm.pause();
                    ask();
                    await r.arrive();
                }
            }, r => r.pm.starts.join() === 'song1 playing,song2 playing,song1 playing,song3 playing' && r.count() === 0),
            both('early-pause: a paused song, Next, then the bar\'s button (it shows Play): the next song plays', async r => {
                await r.playing([r.song(1), r.song(2)]);
                r.pm.pause(r.audio);
                await r.gone(() => r.pm.nextTrack());
                r.pm.playPause(r.audio);
                await r.arrive();
            }, r => r.pm.starts[1] === 'song2 playing' && !r.audio.quiet && r.count() === 0),
            both('early-pause: the bar\'s button after a song\'s end (it shows Play): the next song plays', async r => {
                await r.playing([r.song(1), r.song(2)]);
                await r.ends(r.audio);
                r.pm.playPause(r.audio);
                await r.user();
                await r.arrive();
            }, r => r.pm.starts[1] === 'song2 playing' && !r.audio.quiet && r.count() === 0),
            both('early-pause: a quality change on a paused video: the reload plays as Jellyfin has it, not a start', async r => {
                await r.playing([r.film(1)]);
                r.pm.pause(r.video);
                await r.changes(r.video);
                await r.load();
            }, r => !r.video.quiet && r.video.pauses === 1 && r.count() === 0),
            both('early-pause: a play the browser refuses (the element paused): not paused again, nothing counted', async r => { r.pm.play({ items: [r.song(1)] }); r.pm.pause(); await r.arrive(); },
                r => r.pm.starts.join() === 'song1 paused' && r.audio.pauses === 0 && r.count() === 0, { refused: true }),
            both('early-pause: in a SyncPlay group: a Pause as an item loads is left to SyncPlay', async r => { r.pm.play({ items: [r.song(1)] }); r.pm.pause(); await r.arrive(); },
                r => !r.audio.quiet && r.audio.pauses === 0 && r.count() === 0, { syncPlay: true }),
            both('early-pause: a Pause naming another plugin\'s player, or another player than the current one: not for the item on its way', async r => {
                r.pm.play({ items: [r.song(1)] });
                r.pm.pause(r.book);
                await r.arrive();
                r.pm.play({ items: [r.film(1)] });
                r.pm.pause(r.video);
                await r.arrive();
            }, r => r.pm.starts.join() === 'song1 playing,film1 playing' && r.count() === 0),
            both('early-pause: another plugin\'s player current: its Pause reaches it as Jellyfin sends it, and it is never asked whether it is paused', async r => {
                await r.playing([Object.assign(r.song(1), { book: true }), r.song(2)]);
                r.answer = r.pm.pause();
                r.pm.playPause();
                r.pm.nextTrack();
                r.pm.pause();
                await r.arrive();
            }, r => r.answer === 'paused' && r.book.pauses === 2 && r.book.asked === 0 && r.pm.starts[1] === 'song2 playing' && r.count() === 0)
        ]);
    });
    test('early-pause', async check => {
        // Rules 3 and 4: a Pause as an item loads, by pause or by Play/Pause, naming no player or, with none current,
        // the item's own; before the item is fetched or after. The item comes paused, the start reported paused,
        // counted once, and plays on when Play is pressed. Off: it plays (the bug the fix is for).
        const first = async (fixes, press, late, item) => {
            const r = await earlyPauses(fixes), played = r[item || 'song'](1), player = r.playerFor(played);
            r.pm.play({ items: [played] });
            if (late) { await r.fetch(); }
            press(r);
            await (late ? r.load() : r.arrive());
            r.came = r.pm.starts.join() + (player.quiet ? ' quiet' : ' sounding') + ' ' + player.pauses + ' ' + r.count();
            r.pm.unpause();
            return Object.assign(r, { player });
        };
        const fix = ['early-pause'], paused = 'song1 paused quiet 1 1';
        const [byPause, byToggle, named, late, film, off] = await Promise.all([first(fix, r => r.pm.pause()), first(fix, r => r.pm.playPause()), first(fix, r => r.pm.pause(r.audio)),
            first(fix, r => r.pm.pause(), true), first(fix, r => r.pm.pause(), false, 'film'), first('f=', r => r.pm.pause())]);
        check('early-pause: a Pause as a first song loads: it comes paused, the start reported paused, counted once', byPause.came === paused && /Pause came while it was loading \(htmlaudioplayer\)/.test(appliedDetails(byPause.w, 'early-pause')[0]), byPause.came);
        check('early-pause: ...by Play/Pause, by a Pause naming the song\'s player, and once the song is fetched: the same', [byToggle, late].every(r => r.came === paused) && named.came === 'song1 paused quiet 2 1',
            [byToggle, named, late].map(r => r.came).join(' | '));
        check('early-pause: ...a video: the same', film.came === 'film1 paused quiet 1 1', film.came);
        check('early-pause: ...Play pressed then: it plays on', [byPause, byToggle, film].every(r => !r.player.quiet && r.count() === 1));
        check('early-pause: off: the Pause is lost and the song plays (the bug the fix is for)', off.came === 'song1 playing sounding 0 0', off.came);
    });
    test('early-pause', async check => {
        // Rule 1: an ask sets pausedBefore from the player with an item in hand (so the bar's button after Next on a
        // playing song is a Pause), leaves it when the current player holds none (a second Next, which Jellyfin drops),
        // and sets it to no with no player current (after a queue's end; after another plugin's player let go).
        // The second Next is held before playbackManager acts on it (its first wait): 12.4 then drops it by cancelling
        // what plays, the first Next's song with it (the ledger's web-second-play-lost), which would hide the rule.
        const run = async play => { const r = await earlyPauses(['early-pause']); await play(r); return r; };
        const lettingGo = async r => {
            await r.playing([r.song(1)]);
            r.pm.pause();
            await r.gone(() => r.pm.play({ items: [Object.assign(r.song(2), { book: true })] }));
            await r.arrive();
            await r.gone(() => r.pm.play({ items: [r.song(3)] }));
            r.pm._currentPlayer = null; // that plugin lets its player go at the stop for another player's item
            r.pm.playPause();
            await r.arrive();
        };
        const [next, button, second, ended, letGo] = await Promise.all([
            run(async r => { await r.playing([r.song(1), r.song(2)]); await r.gone(() => r.pm.nextTrack()); r.pm.pause(); await r.arrive(); }),
            run(async r => { await r.playing([r.song(1), r.song(2)]); await r.gone(() => r.pm.nextTrack()); r.pm.playPause(r.audio); await r.arrive(); }),
            run(async r => { await r.playing([r.song(1), r.song(2), r.song(3)]); await r.gone(() => r.pm.nextTrack()); r.pm.hold('precheck'); r.pm.nextTrack(); r.pm.playPause(r.audio); await r.arrive(); r.waits = r.pm.held('precheck'); }),
            run(async r => {
                await r.playing([r.song(1)]);
                r.pm.pause();
                await r.ends(r.audio);
                r.pm.play({ items: [r.song(2)] });
                r.pm.playPause();
                await r.arrive();
            }),
            run(lettingGo)
        ]);
        check('early-pause: Next on a playing song, then a Pause, or the bar\'s button (it shows Pause): the next song comes paused', [next, button].every(r => r.pm.starts[1] === 'song2 paused' && r.audio.quiet && r.count() === 1) &&
            button.audio.asked > 0, // the count that "never asked" rests on does see the script's own questions
            [next, button].map(r => `${r.pm.starts} ${r.audio.asked}`).join(' | '));
        check('early-pause: ...a second Next meanwhile, which Jellyfin drops: the button still counts as Pause', second.pm.starts.join() === 'song1 playing,song2 paused' && second.count() === 1 && second.waits === 1, `${second.pm.starts} ${second.count()} ${second.waits}`);
        check('early-pause: no player current (a paused song\'s queue ended; another plugin\'s player let go): Play/Pause for the item picked counts as Pause', ended.pm.starts[1] === 'song2 paused' && letGo.pm.starts[2] === 'song3 paused' &&
            letGo.book.asked === 0, `${ended.pm.starts} | ${letGo.pm.starts} | ${letGo.book.asked}`);
    });
    test('early-pause', async check => {
        // Rule 2: a Pause between an item's end and the next one, which Jellyfin's own nextTrack doesn't drop, nor the
        // second playbackstop when the next item plays in another player.
        const gap = async (fixes, items) => {
            const r = await earlyPauses(fixes), list = items(r), [from, to] = list.map(r.playerFor);
            await r.playing(list);
            await r.ends(from);
            r.pm.pause();
            await r.user();
            await r.arrive();
            return Object.assign(r, { to });
        };
        const songs = r => [r.song(1), r.song(2)], mixed = r => [r.song(1), r.film(2)];
        const [song, film, off] = await Promise.all([gap(['early-pause'], songs), gap(['early-pause'], mixed), gap('f=', songs)]);
        check('early-pause: a Pause between a song\'s end and the next song, or the next video: it comes paused, counted once', song.pm.starts[1] === 'song2 paused' && film.pm.starts[1] === 'film2 paused' && [song, film].every(r => r.to.quiet && r.count() === 1),
            song.pm.starts.join() + ' | ' + film.pm.starts.join());
        check('early-pause: ...off: the next song plays', off.pm.starts[1] === 'song2 playing' && !off.to.quiet, off.pm.starts.join());
    });
    test('early-pause', async check => {
        // Rule 5: a video's first play that fails pauses nothing and is reported as Jellyfin does; its retry is the
        // start. Until then the fix takes Play/Pause for Play (with or without a Pause pressed before, noPause): the
        // failed element is paused, and Jellyfin's state says so (shows, below), as seen live in Chromium. The press
        // asks the failed element to play, which it can't, and the retry plays.
        // Known (wcf-limit-early-pause-failed-play-firefox): Firefox leaves the failed element not paused (opts.firefox), so
        // the state says playing and the press is a Pause: it pauses the failed element, and the retry plays all the same.
        // A paused video whose quality is changed has its item in hand while it reloads: Next then, and the button (it
        // shows Pause) counts as Pause.
        const failing = async (fixes, press, { noPause, firefox } = {}) => {
            const r = await earlyPauses(fixes, { firefox });
            r.pm.play({ items: [r.film(1)] });
            if (!noPause) { r.pm.pause(); }
            await r.fetch();
            await r.load('fail');
            r.atFail = r.pm.starts.join() + ' ' + r.video.pauses + ' ' + r.count();
            r.shows = r.pm.getPlayerState(r.video).PlayState.IsPaused ? 'Play' : 'Pause';
            press(r);
            r.pressed = r.video.pauses;
            await r.retried(); // 100 ms later, as changeStream's reload
            await r.load();
            return r;
        };
        const press = r => r.pm.playPause(r.video);
        const [kept, off, toggled, alone, inFirefox, aloneInFirefox] = await Promise.all([failing(['early-pause'], () => {}), failing('f=', () => {}),
            failing(['early-pause'], press), failing(['early-pause'], press, { noPause: true }),
            failing(['early-pause'], press, { firefox: true }), failing(['early-pause'], press, { noPause: true, firefox: true })]);
        check('early-pause: a video\'s first play failing: nothing paused then; the retry comes paused, counted once', kept.atFail === 'film1 paused 0 0' && kept.video.quiet && kept.count() === 1, kept.atFail + ' ' + kept.count());
        const says = runs => runs.map(r => `${r.shows} ${r.pressed} ${r.video.quiet} ${r.count()}`).join(' | ');
        check('early-pause: ...Play/Pause before the retry (Jellyfin\'s state says paused, the press is Play): the retry plays', [toggled, alone].every(r => r.shows === 'Play' && r.pressed === 0 && !r.video.quiet && r.count() === 0), says([toggled, alone]));
        check('early-pause: ...the same in Firefox (the state says playing, and Jellyfin pauses the failed element): the retry plays', [inFirefox, aloneInFirefox].every(r => r.shows === 'Pause' && r.pressed === 1 && !r.video.quiet && r.count() === 0), says([inFirefox, aloneInFirefox]));
        check('early-pause: ...off: the retry plays', !off.video.quiet && off.video.pauses === 0);
        const reloading = await earlyPauses(['early-pause']);
        await reloading.playing([reloading.film(1), reloading.film(2)]);
        reloading.pm.pause(reloading.video);
        await reloading.changes(reloading.video);
        await reloading.gone(() => reloading.pm.nextTrack());
        reloading.pm.playPause(reloading.video);
        await reloading.arrive();
        check('early-pause: Next as a paused video reloads, then its button (it shows Pause): the next video comes paused', reloading.pm.starts[1] === 'film2 paused' && reloading.count() === 1, reloading.pm.starts.join());
    });
    test('early-pause', async check => {
        // Another plugin's wrappers of the three commands (marked, as DogEar's are), put on before the fix's or after:
        // each runs, the marks stay on top, the command goes on to Jellyfin with its answer, and the Pause counts.
        const wrapped = async how => {
            const r = await earlyPauses(['early-pause'], { wrapped: how });
            r.pm.play({ items: [r.song(1)] });
            r.answer = r.pm.pause();
            await r.arrive();
            return r;
        };
        const runs = await Promise.all([wrapped('before'), wrapped('after')]);
        check('early-pause: another plugin\'s wrappers of pause, unpause and playPause, before the fix\'s or after: both run, its marks on top, Jellyfin\'s answer kept, the song comes paused',
            runs.every(r => r.sent.join() === 'pause' && r.answer === 'paused' && EARLY_COMMANDS.every(n => r.pm[n].__otherPause === true) && r.pm.starts.join() === 'song1 paused' && r.count() === 1),
            runs.map(r => r.sent.join() + ' ' + r.pm.starts.join()).join(' | '));
        check('early-pause: ...each wrapped once by the script', runs.every(r => EARLY_COMMANDS.every(n => (r.pm[n].__wcfWraps || 1) === 1)));
    });

    test('early-pause', async check => {
        // Beside next-stop, which answers the same plays: a Pause, then a Stop, between a song's end and the next song.
        // The Stop is carried out as with next-stop alone, the next song's play never started, so nothing is paused.
        const runs = await Promise.all(['f=next-stop,early-pause', 'f=next-stop'].map(f => nextStops(f, 'audio')));
        for (const t of runs) {
            // the Pause passed on reaches the player still current, which holds nothing
            const pause = t.audio.pause;
            t.pauseSent = 0;
            t.audio.pause = function () { t.pauseSent++; return pause.apply(this, arguments); };
            await t.ends(); t.pm.pause(); await t.stop(); await t.user();
        }
        const [both, alone] = runs;
        check('early-pause: with next-stop on, a Pause then a Stop between two songs: stopped as with next-stop alone, nothing paused or failed', both.stopped() && alone.stopped() && both.pauseSent === 1 &&
            appliedCount(both.w, 'next-stop') === appliedCount(alone.w, 'next-stop') && !appliedCount(both.w, 'early-pause') && !both.w.__webClientFixes.failed.length, nextStopDetail(both) + ' ' + both.w.__webClientFixes.failed.join());
    });

    // ================================================================ playing-favorite (jellyfin #14981)
    // On the server alone (Web/PlayingFavorite.cs, tested in tests/Tests/Program.cs): the script has nothing for it.
    test('playing-favorite', async check => {
        let stubs = null;
        const s = await setup('f=playing-favorite&c=&w=', { before: win => { stubs = fakeRequests(win, () => ({ ok: true, status: 204 })); } });
        check('0.17.1 playing-favorite: on the server alone: on, the script leaves fetch and XMLHttpRequest alone', s.w.__webClientFixes.fixes['playing-favorite'] === true && s.w.fetch === stubs.fetchStub && s.w.XMLHttpRequest.prototype.open === stubs.openStub);
    });

    // ================================================================ audio-fade (not reported)
    // jellyfin-web 12.4's audio player under its playbackManager (jellyfinPlayback): the manager's stop is the player's
    // stop(true), which fades the volume out by 0.15 every 100 ms with _isFadingOut set, clearing it at the last step,
    // then puts the volume back and ends; a play over a song is onPlaybackChanging's stop(false), then the player's play,
    // and one of a film its stop(true), the film's play chained on it. Every stop begins with cancelFadeTimeout(). The
    // element's timeupdate and volumechange reach onTimeUpdate and onVolumeChange, which do nothing while the flag is
    // set. opts.fixed: a Jellyfin whose stop ends a fade it cuts (the flag cleared, the volume put back; 'flag': only
    // the flag cleared); opts.tv: no fade (supportsFade false); opts.id: another player, with the audio player's body,
    // the only one in the list.
    async function audioFades(fixes, opts = {}) {
        const t = await jellyfinPlayback(fixes, { tv: opts.tv, players: p => (opts.id ? [Object.assign(p.audio, { id: opts.id })] : [p.audio, p.video]) });
        const player = t.audio, STEP = 100;
        // The page's own element (the player takes one with this class), its volume's sets noted.
        const elem = t.w.document.createElement('audio'), volume = Object.getOwnPropertyDescriptor(t.w.HTMLMediaElement.prototype, 'volume');
        elem.className = 'mediaPlayerAudio';
        elem.sets = [];
        Object.defineProperty(elem, 'volume', { get: () => volume.get.call(elem), set: v => { elem.sets.push(v); volume.set.call(elem, v); }, configurable: true });
        t.w.document.body.appendChild(elem);
        if (opts.fixed) {
            const stop = player.stop;
            let from = null;
            player.stop = function (destroyPlayer) {
                if (player._isFadingOut) {
                    player._isFadingOut = false;
                    if (opts.fixed !== 'flag') { elem.volume = from; }
                }
                from = elem.volume;
                return stop.apply(this, arguments);
            };
        }
        const ownStop = player.stop, ownPlay = player.play;
        const counts = { timeupdates: 0, volumechanges: 0 };
        t.w.Events.on(player, 'timeupdate', () => { counts.timeupdates++; });
        t.w.Events.on(player, 'volumechange', () => { counts.volumechanges++; });
        // plays(id): playbackManager plays a song, over whatever plays, until it has started; ticks(s): the element
        // plays on to s seconds; midFade(): two and a half steps, into a fade begun just before.
        const plays = async id => {
            const before = t.starts();
            t.pm.play({ items: [songItem(id)] });
            await t.started(before);
        };
        const midFade = () => wait(STEP * 2 + STEP / 2);
        const ticks = to => t.media.advance(elem, to - elem.currentTime);
        // Stop, then a song played two steps into its fade.
        const quickChange = async () => {
            t.pm.stop();
            await midFade();
            await plays('song2');
        };
        // playbackManager's stop, its whole fade, and on until its promise settles and its stop is reported (a round
        // trip of its own).
        const fullStop = async () => {
            let done = false;
            const reported = t.stopReports().length;
            t.pm.stop().then(() => { done = true; });
            await wait(STEP * 20);
            await until(() => done && t.stopReports().length > reported, 30000);
        };
        return Object.assign(t, { player, elem, ownStop, ownPlay, counts, plays, ticks, midFade, quickChange, fullStop, saved: () => Number(t.deps.appSettings.get('volume') || 1), STEP });
    }
    test('audio-fade', async check => {
        const t = await audioFades(['audio-fade']);
        await t.plays('song1');
        t.ticks(30);
        await t.quickChange();
        const elem = t.elem;
        check('audio-fade: a stop cut short by another, then a play: the flag cleared, the volume back at 1', t.player._isFadingOut === false && elem.volume === 1 && elem.sets.slice(-1)[0] === 1, elem.sets.join());
        check('audio-fade: counted', appliedCount(t.w, 'audio-fade') === 1 && appliedDetails(t.w, 'audio-fade')[0] === 'let the audio player report its time again after a stop cut its fade-out short, and put its volume back', appliedDetails(t.w, 'audio-fade').join());
        check('audio-fade: song 1 reported at 30 s (onPlaybackChanging\'s stop)', t.stopReports().join() === '30', t.stopReports().join());
        const before = t.counts.timeupdates;
        t.ticks(5);
        await wait(10);
        check('audio-fade: song 2 reports its time (timeupdate), and the volume put back is saved', t.counts.timeupdates === before + 1 && t.player._currentTime === 5 && t.saved() === 1 && t.counts.volumechanges > 0, t.counts.timeupdates);
        await t.fullStop();
        check('audio-fade: song 2\'s stop, a full fade: reported at 5 s, the volume back at 1, nothing more done', t.stopReports().slice(-1)[0] === 5 && elem.volume === 1 && t.player._isFadingOut === false && appliedCount(t.w, 'audio-fade') === 1, t.stopReports().join());
        check('audio-fade: the player\'s stop wrapped (its own runs inside), its play left as Jellyfin\'s', t.player.stop !== t.ownStop && t.player.play === t.ownPlay);
    });
    test('audio-fade', async check => {
        // The fix failing after Jellyfin's stop (here the player refusing to have its flag cleared as the fix ends the
        // cut fade): the stop as Jellyfin left it (reported at 30 s, the flag still set, the volume where the fade was
        // cut), its answer Jellyfin's, nothing thrown, the failure listed.
        const t = await audioFades(['audio-fade']);
        let fading = false, held = false;
        Object.defineProperty(t.player, '_isFadingOut', { get: () => fading, set: v => { if (held && !v) { throw new Error('flag held'); } fading = v; }, configurable: true });
        await t.plays('song1');
        t.ticks(30);
        t.pm.stop();
        await t.midFade();
        held = true;
        let threw = null, answer = null;
        try { answer = t.player.stop(false); } catch (e) { threw = e; }
        held = false;
        const elem = t.elem, failed = t.w.__webClientFixes.failed;
        check('audio-fade: the fix failing after Jellyfin\'s stop: as Jellyfin left it, its answer passed on, nothing thrown, the failure listed', !threw && typeof (answer && answer.then) === 'function' && t.stopReports().join() === '30' && t.player._isFadingOut === true && elem.volume < 1 && !appliedCount(t.w, 'audio-fade') && failed.includes('could not hook the audio player\'s stop: flag held'), threw + ' ' + t.stopReports().join() + ' ' + t.player._isFadingOut + ' ' + elem.volume + ' ' + failed.join(' | '));
    });
    test('audio-fade', async check => {
        // The fix failing before Jellyfin's stop (here the player's element unreadable the first time the fix reads
        // it): Jellyfin's stop runs all the same (its fade begun, its answer passed on), nothing thrown, the failure
        // listed.
        const t = await audioFades(['audio-fade']);
        await t.plays('song1');
        t.ticks(30);
        const elem = t.elem;
        let armed = true;
        Object.defineProperty(t.player, '_mediaElement', { get: () => { if (armed) { armed = false; throw new Error('no element'); } return elem; }, set: () => {}, configurable: true });
        let threw = null, answer = null;
        try { answer = t.player.stop(true, true); } catch (e) { threw = e; }
        const failed = t.w.__webClientFixes.failed;
        check('audio-fade: the fix failing before Jellyfin\'s stop: Jellyfin\'s stop runs (its fade begun), its answer passed on, nothing thrown, the failure listed', !threw && typeof (answer && answer.then) === 'function' && t.player._isFadingOut === true && elem.volume < 1 && failed.includes('could not hook the audio player\'s stop: no element'), threw + ' ' + t.player._isFadingOut + ' ' + elem.volume + ' ' + failed.join(' | '));
    });
    test('audio-fade', async check => {
        // The fix failing as a second fade (a stop(true) cutting the first) ends (here the player's element unreadable
        // by then): Jellyfin's stop as it left it, the failure listed.
        const t = await audioFades(['audio-fade']);
        // Armed once Jellyfin's stop has settled, all its own reads done (the stop's report, the player's destroy):
        // heard under the fix's wrapper, so ahead of the fix's own callback.
        const stop = t.player.stop;
        let armed = false;
        t.player.stop = function () { const answer = stop.apply(this, arguments); answer.then(() => { armed = true; }); return answer; };
        await t.plays('song1');
        t.ticks(30);
        t.pm.stop();
        await t.midFade();
        let settled = false;
        t.pm.stop().then(() => { settled = true; });
        const elem = t.elem;
        Object.defineProperty(t.player, '_mediaElement', { get: () => { if (armed) { armed = false; throw new Error('no element'); } return elem; }, set: () => {}, configurable: true });
        await wait(t.STEP * 20);
        await until(() => settled);
        await wait(5);
        const failed = t.w.__webClientFixes.failed;
        check('audio-fade: the fix failing as a second fade ends: Jellyfin\'s stop settled, nothing counted, the failure listed', settled && !appliedCount(t.w, 'audio-fade') && failed.includes('could not hook the audio player\'s stop: no element'), settled + ' ' + failed.join(' | '));
    });
    test('audio-fade', async check => {
        const t = await audioFades([]);
        await t.plays('song1');
        t.ticks(30);
        await t.quickChange();
        const elem = t.elem, before = t.counts.timeupdates;
        t.ticks(5);
        await wait(10);
        check('audio-fade: off: stuck (12.4): the flag still set, the volume where the fade was cut, no timeupdate', t.player._isFadingOut === true && elem.volume > 0 && elem.volume < 1 && t.counts.timeupdates === before && t.player.stop === t.ownStop && t.player.play === t.ownPlay, elem.volume);
        await t.fullStop();
        check('audio-fade: off: song 2\'s stop is reported at 0 s', t.stopReports().slice(-1)[0] === 0, t.stopReports().join());
    });
    test('audio-fade', async check => {
        // Checking: 12.4, a Jellyfin that ends a fade its stop cuts, and one that only clears the flag.
        const runs = await Promise.all([audioFades('f=&c=audio-fade'), audioFades('f=&c=audio-fade', { fixed: true }), audioFades('f=&c=audio-fade', { fixed: 'flag' })]);
        const [buggy, fixed, half] = runs;
        await Promise.all(runs.map(async t => { await t.plays('song1'); t.ticks(30); await t.quickChange(); t.ticks(5); }));
        check('audio-fade check: 12.4: the bug, and repaired (flag cleared, volume back, time reported)', checksOf(buggy) === 'audio-fade:bug' && buggy.player._isFadingOut === false && buggy.elem.volume === 1 && buggy.player._currentTime === 5 && appliedCount(buggy.w, 'audio-fade') === 1, checksOf(buggy));
        check('audio-fade check: a Jellyfin that ends the cut fade itself: a clean pass, nothing done', checksOf(fixed) === 'audio-fade:clean' && fixed.player._isFadingOut === false && fixed.elem.volume === 1 && !appliedCount(fixed.w, 'audio-fade'), checksOf(fixed));
        check('audio-fade check: a Jellyfin that clears the flag but leaves the volume cut: the bug, the volume put back', checksOf(half) === 'audio-fade:bug' && half.elem.volume === 1 && half.player._currentTime === 5 && appliedDetails(half.w, 'audio-fade').join() === 'put the audio player\'s volume back after a stop cut its fade-out short', checksOf(half) + ' ' + appliedDetails(half.w, 'audio-fade').join());
    });
    test('audio-fade', async check => {
        const runs = await Promise.all([audioFades('f=&w=audio-fade'), audioFades('f=&w=audio-fade', { fixed: true })]);
        const [buggy, fixed] = runs;
        await Promise.all(runs.map(async t => { await t.plays('song1'); await t.quickChange(); t.ticks(5); }));
        check('audio-fade watch: 12.4: the bug reported, the fix back on, that stop repaired', checksOf(buggy) === 'audio-fade:bug' && modeOf(buggy.w, 'audio-fade') === 'fix' && buggy.player._isFadingOut === false && buggy.elem.volume === 1, checksOf(buggy));
        check('audio-fade watch: a Jellyfin without the bug: nothing reported, still watching', !fixed.posts.length && modeOf(fixed.w, 'audio-fade') === 'watch' && !appliedCount(fixed.w, 'audio-fade'));
    });
    test('audio-fade', async check => {
        // A full fade (the stop left alone), and a stop without one (onPlaybackChanging's, from one item to the next),
        // checking: neither is the situation, so nothing is done or reported.
        const runs = await Promise.all([audioFades('f=&c=audio-fade'), audioFades('f=&c=audio-fade')]);
        const [full, plain] = runs;
        await full.plays('song1');
        full.ticks(30);
        full.elem.volume = 0.5;
        await wait(5);
        await full.fullStop();
        check('audio-fade: a full fade: Jellyfin puts the volume back (0.5) and reports 30 s, untouched', full.elem.volume === 0.5 && full.player._isFadingOut === false && full.stopReports().join() === '30' && full.saved() === 0.5, full.elem.sets.join());
        await plain.plays('song1');
        plain.ticks(12);
        await plain.plays('song2');
        plain.ticks(1);
        check('audio-fade: a stop without a fade: reported at 12 s, the next item\'s time reported, untouched', plain.stopReports().join() === '12' && plain.player._currentTime === 1 && plain.elem.sets.join() === '1');
        check('audio-fade: neither stepped in nor checked', runs.every(t => !appliedCount(t.w, 'audio-fade') && !checks(t.posts).length));
    });
    test('audio-fade', async check => {
        // A second stop(true) cutting the fade (Stop twice; something played on another player), then the next item plays:
        // Jellyfin fades out again from the cut level and puts that back (unsaved: its stop lets the player go, the
        // element's events unbound, before the element's volumechange comes). On, the first fade's volume is put back
        // once the second ends. Off, on, checking 12.4 and a Jellyfin that ends the cut fade, watching 12.4, and on with
        // the second stop in the first fade's last step (from 0.15 or less, Jellyfin's second fade has a single step).
        // Either way the first stop's promise never settles (see the next test).
        const runs = await Promise.all([audioFades([]), audioFades(['audio-fade']), audioFades('f=&c=audio-fade'), audioFades('f=&c=audio-fade', { fixed: true }), audioFades('f=&w=audio-fade'), audioFades(['audio-fade'])]);
        const [off, on, buggy, fixed, watched, late] = runs;
        await Promise.all(runs.map(async t => {
            await t.plays('song1');
            t.ticks(30);
            t.settled = [false, false];
            t.pm.stop().then(() => { t.settled[0] = true; });
            if (t === late) {
                while (t.elem.volume > 0.15) { await sleep(t.STEP / 4); }
            } else {
                await t.midFade();
            }
            t.cutAt = t.elem.volume;
            t.pm.stop().then(() => { t.settled[1] = true; });
            await wait(t.STEP * 20);
            await until(() => t.settled[1]);
            await t.plays('song2');
            t.ticks(4);
            await wait(10);
        }));
        const v = t => t.elem.volume;
        check('audio-fade: off: song 2 plays at the cut level, not saved (the player let go before the element says so); one stop report (30 s)', v(off) > 0 && v(off) < 1 && off.saved() === 1 && off.player._currentTime === 4 && off.stopReports().join() === '30' && off.settled.join() === 'false,true', v(off) + ' ' + off.settled + ' saved ' + off.saved() + ' time ' + off.player._currentTime + ' reports ' + off.stopReports().join());
        check('audio-fade: on: the first fade\'s volume put back once the second ends: song 2 plays at 1, saved; one stop report', v(on) === 1 && on.saved() === 1 && on.player._currentTime === 4 && on.stopReports().join() === '30' && on.settled.join() === 'false,true' && appliedDetails(on.w, 'audio-fade').join() === 'put the audio player\'s volume back after a stop cut its fade-out short', v(on) + ' ' + on.settled + ' ' + appliedDetails(on.w, 'audio-fade').join());
        check('audio-fade: on: cut in the first fade\'s last step (a one-step second fade): put back all the same', late.cutAt > 0 && late.cutAt <= 0.15 && v(late) === 1 && late.saved() === 1 && appliedCount(late.w, 'audio-fade') === 1, late.cutAt + ' ' + v(late));
        check('audio-fade check: 12.4: the bug, the volume put back; a Jellyfin that ends the cut fade: a clean pass', checksOf(buggy) === 'audio-fade:bug' && v(buggy) === 1 && buggy.saved() === 1 && checksOf(fixed) === 'audio-fade:clean' && v(fixed) === 1 && !appliedCount(fixed.w, 'audio-fade'), checksOf(buggy) + ' ' + checksOf(fixed));
        check('audio-fade watch: 12.4: the bug reported, the fix back on, the volume put back', checksOf(watched) === 'audio-fade:bug' && modeOf(watched.w, 'audio-fade') === 'fix' && v(watched) === 1 && watched.saved() === 1, checksOf(watched) + ' ' + v(watched));
    });
    test('audio-fade', async check => {
        // The stop whose fade a stop(false) cuts (playbackManager.stop's promise: player.stop(true, true)) stays unsettled,
        // on and checking as off: in 12.4 that is what drops what the new play superseded (a player switch's play, which
        // playAfterBitrateDetect chains on onPlaybackChanging's stop; remotecontrolautoplay's transfer to a remote player,
        // on playbackManager.stop's), so settling it would let that go ahead too: two items playing, or a Stopped one
        // starting. Then Stop twice and the cut: neither settles, and the volume from before both is put back.
        const runs = await Promise.all([audioFades(['audio-fade']), audioFades('f=&c=audio-fade'), audioFades([]), audioFades(['audio-fade'])]);
        const [on, checked, off, twice] = runs;
        await Promise.all(runs.map(async t => {
            await t.plays('song1');
            t.settled = [];
            t.pm.stop().then(() => { t.settled.push(1); }, () => { t.settled.push('failed'); });
            await t.midFade();
            if (t === twice) {
                t.pm.stop().then(() => { t.settled.push(2); }, () => { t.settled.push('failed'); }); // cut at once
            }
            await t.plays('song2');
            await wait(t.STEP * 20);
        }));
        check('audio-fade: on, checking and off: the cut stop\'s promise never settles', [on, checked, off].every(t => !t.settled.length), [on, checked, off].map(t => t.settled.join()).join(' | '));
        check('audio-fade: on and checking: the cut repaired all the same', [on, checked].every(t => t.player._isFadingOut === false && t.elem.volume === 1 && appliedCount(t.w, 'audio-fade') === 1));
        check('audio-fade: Stop twice, then the cut: neither settles, the volume back at 1 (the first fade\'s)', !twice.settled.length && twice.elem.volume === 1 && twice.player._isFadingOut === false && appliedCount(twice.w, 'audio-fade') === 1, twice.settled.join() + ' ' + twice.elem.volume);
    });
    test('audio-fade', async check => {
        // Audio playing, a video picked (onPlaybackChanging switching players: stop(true), the video's play chained on its
        // promise), then a song within the fade (onPlaybackChanging for the same player: stop(false)): the switch stays
        // dropped, as in 12.4, and the flag and the volume are put right for the song.
        const runs = await Promise.all([audioFades(['audio-fade']), audioFades([])]);
        const [on, off] = runs;
        await Promise.all(runs.map(async t => {
            await t.plays('song1');
            t.ticks(20);
            t.pm.play({ items: [filmItem('film1')] });
            await t.midFade();
            await t.plays('song2');
            t.ticks(3);
            await wait(t.STEP * 20);
        }));
        check('audio-fade: a switch cut by a song: the video never plays (on, as off)', [on, off].every(t => t.pm.streamInfos.every(si => si.item.MediaType === 'Audio')), [on, off].map(t => t.pm.streamInfos.map(si => si.item.Id).join()).join(' | '));
        check('audio-fade: the song: the flag cleared, its time reported, the volume back at 1, saved', on.player._isFadingOut === false && on.player._currentTime === 3 && on.elem.volume === 1 && on.saved() === 1 && appliedDetails(on.w, 'audio-fade').join() === 'let the audio player report its time again after a stop cut its fade-out short, and put its volume back', appliedDetails(on.w, 'audio-fade').join());
        check('audio-fade: off: the song stuck (12.4)', off.player._isFadingOut === true && off.player._currentTime !== 3 && off.elem.volume < 1);
    });
    test('audio-fade', async check => {
        // A fade the fix didn't see (Jellyfin's own stop, as if begun before the page hooked the player), cut by a stop:
        // that stop finds the flag set and clears it, leaving the volume, which isn't known; checking, that is the bug.
        const runs = await Promise.all([audioFades(['audio-fade']), audioFades('f=&c=audio-fade')]);
        await Promise.all(runs.map(async t => {
            await t.plays('song1');
            t.ownStop(true, true);
            await t.midFade();
            // The level at the cut itself: the play's stop comes a few turns into it, and a step of the fade may run first.
            t.w.Events.on(t.player, 'stopped', () => { if (t.cutAt === undefined) { t.cutAt = t.elem.volume; } });
            await t.plays('song2');
            t.ticks(3);
        }));
        check('audio-fade: a fade the fix didn\'t see, cut: the flag cleared at that stop, the next item\'s time reported, the volume left', runs.every(t => t.player._isFadingOut === false && t.player._currentTime === 3 && t.cutAt < 1 && t.elem.volume === t.cutAt && appliedDetails(t.w, 'audio-fade').join() === 'let the audio player report its time again after a stop cut its fade-out short'), runs.map(t => `${t.cutAt} ${t.elem.volume} ${appliedDetails(t.w, 'audio-fade').join()}`).join(' | '));
        check('audio-fade check: that is the bug', checksOf(runs[1]) === 'audio-fade:bug' && !checks(runs[0].posts).length);
    });
    test('audio-fade', async check => {
        // Other players (the video player, a remote one), a TV (no fade), and jellyfin-web's internals differing (a
        // player without stop, playbackstart without a player): Jellyfin's own run as they are.
        const runs = await Promise.all([audioFades(['audio-fade'], { id: 'htmlvideoplayer' }), audioFades(['audio-fade'], { id: 'chromecast' }), audioFades(['audio-fade'], { tv: true })]);
        const [video, remote, tv] = runs;
        await Promise.all(runs.map(async t => { await t.plays('song1'); t.ticks(8); await t.quickChange(); t.ticks(2); }));
        check('audio-fade: other players: their stop and play untouched, stuck as Jellyfin leaves them', [video, remote].every(t => t.player.stop === t.ownStop && t.player.play === t.ownPlay && t.player._isFadingOut === true && !appliedCount(t.w, 'audio-fade')));
        check('audio-fade: a TV (no fade): wrapped, nothing to do', tv.player.stop !== tv.ownStop && !tv.player._isFadingOut && tv.player._currentTime === 2 && tv.stopReports().join() === '8' && !appliedCount(tv.w, 'audio-fade'), tv.stopReports().join());
        const odd = await audioFades(['audio-fade']);
        let heard = 0;
        odd.w.Events.on(odd.pm, 'playbackstart', () => { heard++; });
        odd.w.Events.trigger(odd.pm, 'playbackstart', []);
        const noStop = { id: 'htmlaudioplayer', play() {} };
        odd.w.Events.trigger(odd.pm, 'playbackstart', [noStop, {}]);
        check('audio-fade: playbackstart without a player, or a player without stop: left alone', heard === 2 && !noStop.__wcfFade && Object.keys(noStop).join() === 'id,play');
    });

    // ================================================================ still-watching (jellyfin-web #8492)
    // jellyfin-web 12.4's playbackManager and video player (jellyfinPlayback) with a stand-in for its Still Watching
    // Prompt, as far as a skip goes. index.jsx sets window.Events after this script has started (opts.eventsFirst:
    // before), then loads the plugins: pluginManager registers each (its 'registered'), the players, then "Playback
    // validation" and Still Watching. The plugin (plugins/stillWatching/plugin.ts, its methods on the prototype) starts
    // its session over for a first item (isFirstItem); asks before an episode once the session has lasted the set time
    // and the set number of episodes has played (or the user has been idle that long, opts.idle); on Continue (at once,
    // here) starts over. Its setting is the device's '<user id>-stillWatchingPrompt' (opts.prompt; none: off).
    // playbackManager, found as a component subscribes to it (opts.unseen: never), asks the interceptors before each
    // play, a first item unless nextTrack or previousTrack says what played before. At an episode's end its
    // 'playbackstop' names the next item in its state (NextItem), and it plays on only with "Play next episode
    // automatically" on (opts.autoplay false: off; opts.getCurrentUser: what the fix gets when it asks for the user).
    // Eight episodes queued (opts.type: items of another type). heard: what each interceptor was given; asked: the
    // episodes the plugin asked about; played(): the items handed to the player; lastFirst(): whether Jellyfin's own
    // play options called the last start a first item. The plugin's clock is the test's (tick).
    const PROMPTS = { short: [2, 1], default: [3, 1.5], long: [5, 2.5], veryLong: [8, 4] }; // [episodes, hours]: constants.ts
    async function stillWatching(fixes, opts = {}) {
        const HOUR = 3600000;
        let clock = 1800000000000, lastFirst = null;
        const now = () => clock;
        const heard = [], asked = [];
        const autoplay = opts.autoplay !== false;
        const user = { Configuration: { EnableNextEpisodeAutoPlay: autoplay } };
        const t = await jellyfinPlayback(fixes, {
            eventsLate: !opts.eventsFirst, unseen: opts.unseen, registered: true, pm: { nextEpisodeAutoPlay: autoplay, hold: ['user'] },
            before: win => {
                win.Date.now = now;
                win.ApiClient.getCurrentUserId = () => 'user1';
                win.ApiClient.getCurrentUser = opts.getCurrentUser || (() => Promise.resolve(user));
                if (opts.prompt) { win.localStorage.setItem('user1-stillWatchingPrompt', opts.prompt); }
            }
        });
        const { w, pm } = t;
        class StillWatchingPlugin {
            constructor() { this.name = 'Still Watching'; this.id = 'still-watching'; this.type = 'preplayintercept'; this.priority = 10; this.playedItems = new Set(); }
            resetSession() { this.sessionStartTime = new w.Date(now()); this.playedItems.clear(); }
            intercept({ isFirstItem, item }) {
                heard.push(item.Id + (isFirstItem ? ':first' : ''));
                if (isFirstItem) { this.resetSession(); }
                const option = w.localStorage.getItem('user1-stillWatchingPrompt') || 'disabled';
                if (option === 'disabled' || item.Type !== 'Episode') { return Promise.resolve(); }
                const duration = PROMPTS[option][1] * HOUR, session = this.sessionStartTime ? now() - this.sessionStartTime.getTime() : 0;
                if (session >= duration && ((opts.idle || 0) >= duration || this.playedItems.size >= PROMPTS[option][0])) {
                    asked.push(item.Id);
                    return Promise.resolve().then(() => { this.resetSession(); this.playedItems.add(item.Id); });
                }
                this.playedItems.add(item.Id);
                return Promise.resolve();
            }
        }
        const plugin = new StillWatchingPlugin();
        const validation = { name: 'Playback validation', type: 'preplayintercept', id: 'playaccessvalidation', priority: -2, intercept(o) { heard.push('validation' + (o.isFirstItem ? ':first' : '')); return Promise.resolve(); } };
        [validation, plugin].forEach(p => t.pluginManager.register(p));
        // the player's own event (not playbackManager's, which opts.unseen leaves unheard)
        w.Events.on(t.video, 'playbackstart', (e, state) => { lastFirst = state.IsFirstItem; });
        // 12.4 goes on to the next episode within the stop's own turn when it has the user at hand (playbackmanager.js
        // v12.4 3597-3599): the fake's round trip for the user is answered as soon as the stop's listeners have heard it,
        // with no timer between (held from the start: pm's hold option), so that a fix marking the automatic Next later
        // than that is seen.
        w.Events.on(t.video, 'playbackstop', () => { w.queueMicrotask(() => { if (pm.held('user')) { pm.release('user'); } }); });
        const episodes = [1, 2, 3, 4, 5, 6, 7, 8].map(n => Object.assign(filmItem('e' + n), { Type: opts.type || 'Episode' }));
        const stops = () => pm.stops.length;
        // The episode playing ends: with autoplay on, until the next one has started; else until its stop has been
        // handled, the user asked for and nothing played.
        const playOn = async () => {
            const before = t.starts(), stopped = stops();
            t.media.finish(w.document.querySelector('video'));
            if (!autoplay) {
                await until(() => stops() > stopped, 30000);
                await settle();
            } else {
                await t.started(before);
            }
        };
        // n episodes played one after another (the first started, then each playing on at the end of the one before),
        // then hours on into the last.
        const watch = async (n, hours) => {
            pm.play({ items: episodes });
            await t.started(0);
            for (let k = 1; k < n; k++) { await playOn(); }
            clock += hours * HOUR;
        };
        // The user's nextTrack, previousTrack, or setCurrentPlaylistItem of the queue's nth entry.
        const skip = async (how = 'nextTrack', n) => {
            const before = t.starts();
            pm[how](n ? pm.playlist[n - 1].PlaylistItemId : undefined);
            await t.started(before);
        };
        const count = () => appliedCount(w, 'still-watching');
        return Object.assign(t, { plugin, StillWatchingPlugin, heard, asked, watch, playOn, skip, count, tick: ms => { clock += ms; }, lastFirst: () => lastFirst });
    }
    test('still-watching', async check => {
        const sw = await stillWatching(['still-watching'], { prompt: 'default' });
        check('0.18.2 still-watching: the plugin taken as pluginManager registers it, its intercept wrapped on the instance', sw.plugin.intercept !== sw.StillWatchingPlugin.prototype.intercept && sw.w.__webClientFixes.found.stillWatching === true);
        await sw.watch(3, 2);
        check('0.18.2 still-watching: (Jellyfin: three episodes played on by themselves, no question yet)', sw.played().join() === 'e1,e2,e3' && !sw.asked.length && sw.heard.join() === 'validation:first,e1:first,validation,e2,validation,e3', sw.heard.join());
        await sw.skip();
        check('0.18.2 still-watching: Next asked for while an episode plays (a button, a key, a media key, the app\'s notification, a remote control alike): the plugin hears the episode as a new start and doesn\'t ask', sw.played().join() === 'e1,e2,e3,e4' && !sw.asked.length && sw.heard.slice(-1)[0] === 'e4:first', sw.heard.join());
        check('0.18.2 still-watching: ...only the plugin\'s copy says so: Jellyfin\'s play options and the other interceptor keep it false', sw.lastFirst() === false && sw.heard.slice(-2)[0] === 'validation');
        check('0.18.2 still-watching: counted, with what the plugin had counted', sw.count() === 1 && /^started Still Watching's count over at an episode the user chose, instead of asking \(it had counted 3 episodes in 120 min\)$/.test(appliedDetails(sw.w, 'still-watching')[0]), appliedDetails(sw.w, 'still-watching').join());
        // From there, episodes playing on by themselves (each 40 minutes on) are counted, and asked about once due.
        for (let k = 0; k < 3; k++) {
            sw.tick(2400000);
            await sw.playOn();
        }
        check('0.18.2 still-watching: from there, episodes playing on by themselves are counted, and asked about once due', sw.asked.join() === 'e7' && sw.heard.slice(-1)[0] === 'e7' && sw.count() === 1, sw.heard.join());
        await wait(20);
        check('0.18.2 still-watching: nothing told the server beyond the count (not checked)', !checks(sw.posts).length);
    });
    test('still-watching', async check => {
        const sw = await stillWatching(['still-watching'], { prompt: 'default' });
        await sw.watch(3, 2);
        await sw.playOn();
        check('0.18.2 still-watching: an episode playing on by itself once due: asked, as Jellyfin does', sw.asked.join() === 'e4' && sw.heard.slice(-1)[0] === 'e4' && sw.count() === 0, sw.heard.join());
        await sw.playOn();
        await sw.playOn();
        sw.tick(2 * 3600000);
        await sw.skip();
        check('0.18.2 still-watching: ...and the user\'s Next once due again: not asked', sw.asked.join() === 'e4' && sw.heard.slice(-1)[0] === 'e7:first' && sw.count() === 1, sw.heard.join());
    });
    test('still-watching', async check => {
        // "Play next episode automatically" off: an episode's end names the next one all the same, but nothing plays on;
        // the user's Next on the ended episode's page is theirs.
        const sw = await stillWatching(['still-watching'], { prompt: 'short', autoplay: false });
        await sw.watch(1, 0);
        for (let k = 0; k < 3; k++) {
            sw.tick(2400000);
            await sw.playOn();
            await sw.skip();
        }
        check('0.18.2 still-watching: autoplay off: each Next after an episode\'s end the user\'s, not asked', sw.played().join() === 'e1,e2,e3,e4' && sw.heard.filter(h => /^e/.test(h)).join() === 'e1:first,e2:first,e3:first,e4:first' && !sw.asked.length && sw.count() === 3, sw.heard.join());
    });
    test('still-watching', async check => {
        const sw = await stillWatching(['still-watching'], { prompt: 'default' });
        await sw.watch(4, 2);
        await sw.skip('previousTrack');
        check('0.18.2 still-watching: Previous: not asked', sw.played().slice(-1)[0] === 'e3' && sw.heard.slice(-1)[0] === 'e3:first' && !sw.asked.length && sw.count() === 1, sw.heard.join());
        sw.tick(2 * 3600000);
        await sw.skip('setCurrentPlaylistItem', 6);
        check('0.18.2 still-watching: a pick from the queue is a first item already (no previous source): left to Jellyfin, not counted', sw.played().slice(-1)[0] === 'e6' && sw.heard.slice(-1)[0] === 'e6:first' && !sw.asked.length && sw.count() === 1, sw.heard.join());
    });
    test('still-watching', async check => {
        // The prompt off (the default: no setting, or Disabled), an item the plugin doesn't ask about: nothing done.
        const runs = await Promise.all([stillWatching(['still-watching']), stillWatching(['still-watching'], { prompt: 'disabled' }), stillWatching(['still-watching'], { prompt: 'default', type: 'Movie' })]);
        for (const sw of runs) {
            await sw.watch(3, 2);
            await sw.skip();
        }
        check('0.18.2 still-watching: the prompt off, or not an episode: the plugin hears the play as Jellyfin sends it, nothing counted', runs.every(sw => sw.heard.slice(-1)[0] === 'e4' && !sw.asked.length && sw.count() === 0), runs.map(sw => sw.heard.join()).join(' | '));
    });
    test('still-watching', async check => {
        const sw = await stillWatching(['still-watching'], { prompt: 'default', eventsFirst: true, idle: 2 * 3600000 });
        await sw.watch(2, 2);
        await sw.skip();
        check('0.18.2 still-watching: window.Events set before this script: the plugin hooked all the same; and asked for having been idle: the user\'s Next not asked about either', sw.heard.slice(-1)[0] === 'e3:first' && !sw.asked.length && sw.count() === 1, sw.heard.join());
    });
    test('still-watching', async check => {
        // Where the automatic advance can't be told: playbackManager never found (its stops unheard), or the user not
        // to be had at a stop (the mark kept): Jellyfin's own judgement, and playbackManager goes on.
        const [unseen, noUser] = await Promise.all([stillWatching(['still-watching'], { prompt: 'default', unseen: true }),
            stillWatching(['still-watching'], { prompt: 'default', getCurrentUser: () => { throw new Error('no user'); } })]);
        await unseen.watch(3, 2);
        await unseen.skip();
        await noUser.watch(3, 2);
        await noUser.playOn();
        check('0.18.2 still-watching: playbackManager not found: the user\'s Next left to Jellyfin (asked), nothing counted', unseen.asked.join() === 'e4' && unseen.count() === 0, unseen.heard.join());
        check('0.18.2 still-watching: no user at a stop: the episode playing on still plays and is still asked about', noUser.played().join() === 'e1,e2,e3,e4' && noUser.asked.join() === 'e4' && noUser.count() === 0, noUser.heard.join());
        check('still-watching: ...the user\'s call throwing (a step the fix takes) listed', noUser.w.__webClientFixes.failed.includes('could not hook the user at a stop: no user'), noUser.w.__webClientFixes.failed.join(' | '));
    });
    test('still-watching', async check => {
        // The fix failing as it judges a play (here the episode's Type failing the first time it is read, the fix's
        // read): the plugin hears the play as Jellyfin sends it (no first item) and asks, as Jellyfin has it, nothing
        // thrown, the failure listed.
        const sw = await stillWatching(['still-watching'], { prompt: 'default' });
        await sw.watch(3, 2);
        let reads = 0;
        const item = { Id: 'e9', MediaType: 'Video', get Type() { if (!reads++) { throw new Error('no type'); } return 'Episode'; } };
        let threw = null;
        try { await sw.plugin.intercept({ isFirstItem: false, item }); } catch (e) { threw = e; }
        const failed = sw.w.__webClientFixes.failed;
        check('still-watching: the fix failing on a play: the plugin hears it as Jellyfin sends it and asks, nothing thrown, the failure listed', !threw && sw.heard.slice(-1)[0] === 'e9' && sw.asked.join() === 'e9' && sw.count() === 0 && failed.includes('could not hook Still Watching: no type'), threw + ' ' + sw.heard.join() + ' ' + failed.join(' | '));
    });
    test('still-watching', async check => {
        // The fix failing as it copies an episode's options the user chose (here a field that can't be read the first
        // time): the plugin hears the play as Jellyfin sends it (no first item) and asks, nothing thrown, the failure
        // listed.
        const sw = await stillWatching(['still-watching'], { prompt: 'default' });
        await sw.watch(3, 2);
        let reads = 0;
        const options = { isFirstItem: false, item: { Id: 'e9', Type: 'Episode', MediaType: 'Video' }, get odd() { if (!reads++) { throw new Error('no copy'); } return 1; } };
        let threw = null;
        try { await sw.plugin.intercept(options); } catch (e) { threw = e; }
        const failed = sw.w.__webClientFixes.failed;
        check('still-watching: the fix failing as it copies the options: the plugin hears it as Jellyfin sends it and asks, nothing thrown, the failure listed', !threw && sw.heard.slice(-1)[0] === 'e9' && sw.asked.join() === 'e9' && failed.includes('could not hook Still Watching: no copy'), threw + ' ' + sw.heard.join() + ' ' + failed.join(' | '));
    });
    test('still-watching', async check => {
        // The fix failing as it words what it did (here the plugin's count unreadable to it), the copy not yet handed
        // over: the plugin hears the play as Jellyfin sends it and asks, nothing counted, the failure listed.
        const sw = await stillWatching(['still-watching'], { prompt: 'default' });
        await sw.watch(3, 2);
        const items = sw.plugin.playedItems;
        let reads = 0; // the fix's read first, then the plugin's own
        Object.defineProperty(sw.plugin, 'playedItems', { get: () => { if (!reads++) { throw new Error('no count'); } return items; }, configurable: true });
        let threw = null;
        try { await sw.plugin.intercept({ isFirstItem: false, item: { Id: 'e9', Type: 'Episode', MediaType: 'Video' } }); } catch (e) { threw = e; }
        const failed = sw.w.__webClientFixes.failed;
        check('still-watching: the fix failing as it words the count: the play as Jellyfin sends it, asked, nothing counted, the failure listed', !threw && sw.asked.join() === 'e9' && sw.count() === 0 && failed.includes('could not hook Still Watching: no count'), threw + ' ' + sw.asked.join() + ' ' + sw.count() + ' ' + failed.join(' | '));
    });
    test('still-watching', async check => {
        // The fix failing as it looks for the episode playbackManager plays by itself (here a stop's next item
        // unreadable): nothing thrown into the stop, the failure listed, and the user's Next after it still the user's.
        const sw = await stillWatching(['still-watching'], { prompt: 'default' });
        await sw.watch(3, 2);
        const threw = throws(() => sw.w.Events.trigger(sw.pm, 'playbackstop', [{ player: {}, state: { get NextItem() { throw new Error('no next'); } } }]));
        await sw.skip();
        const failed = sw.w.__webClientFixes.failed;
        check('still-watching: the fix failing on a stop\'s next item: nothing thrown, the failure listed, the Next after it still the user\'s', !threw && sw.heard.slice(-1)[0] === 'e4:first' && failed.includes('could not hook a listener of playbackstop: no next'), threw + ' ' + sw.heard.join() + ' ' + failed.join(' | '));
    });
    test('still-watching', async check => {
        // Off: the bug, left as Jellyfin has it. Checking and watching (modes the server never sends it in: not checked):
        // checking repairs as always, watching leaves it; neither reports anything.
        const runs = await Promise.all([stillWatching([], { prompt: 'default' }), stillWatching('f=&c=still-watching', { prompt: 'default' }), stillWatching('f=&w=still-watching', { prompt: 'default' })]);
        for (const sw of runs) {
            await sw.watch(3, 2);
            await sw.skip();
        }
        await wait(20);
        const [off, asked, watched] = runs;
        check('0.18.2 still-watching: off: the plugin left alone, and it asks about the episode the user chose (the bug)', off.plugin.intercept === off.StillWatchingPlugin.prototype.intercept && off.asked.join() === 'e4' && !off.w.__webClientFixes.found.stillWatching);
        check('0.18.2 still-watching: checking: repaired, nothing reported; watching: left as it is, nothing reported, still watching', asked.heard.slice(-1)[0] === 'e4:first' && !asked.asked.length && !checks(asked.posts).length &&
            watched.asked.join() === 'e4' && !checks(watched.posts).length && modeOf(watched.w, 'still-watching') === 'watch', checks(asked.posts).concat(checks(watched.posts)).join());
    });

    // ================================================================ server-name (jellyfin-web #8753)
    // jellyfin-web 12.4's query cache (jellyfinQueries): a refused fetch marks its query stale, then the 401 handler's
    // setQueryData(key, null) stores a manual 'success' stamped now and no longer marked stale (opts.unauthorized: what a
    // Jellyfin with another handler does instead; opts.queries: more default query options). saved(): what the persister
    // writes to IndexedDB (dehydrate: the successes, state as it is, isInvalidated included), which reload() restores.
    // Signing out and back in with the modern layout's toolbar mounted throughout. show(): ServerButton.tsx with
    // useSystemInfo, enabled while there's an api (its token), fetching ['SystemInfo'] when stale, showing
    // `systemInfo?.ServerName || 'Jellyfin'`; the server answers GET /System/Info for the token it holds, and refuses
    // others with opts.refusal (401). signOut(): Dashboard.logout: the server revokes the token, the cache is cleared,
    // and the toolbar renders once more with the old api (the query it builds anew is fetched) before it is disabled.
    const SYSTEM_INFO = ['SystemInfo'];
    async function signInAgain(fixes, opts = {}) {
        let clock = 5000000;
        const s = await setup(fixes, { react: true, before: win => { win.Date.now = () => clock; } });
        const client = jellyfinQueries(s.w, { unauthorized: opts.unauthorized, queries: opts.queries }), { dehydrate } = coreOf.get(client);
        const original = { setQueryData: client.setQueryData, fetchQuery: client.fetchQuery, invalidateQueries: client.invalidateQueries, cancelQueries: client.cancelQueries };
        renderReact(s.w, client);
        await wait(20);
        const server = { token: null, requests: 0 };
        let api = null;
        const getInfo = token => () => {
            server.requests++;
            return token === server.token ? Promise.resolve({ ServerName: 'Living Room', Version: '12.4.0' }) : Promise.reject({ response: { status: opts.refusal || 401 } });
        };
        const show = async (c = client, token = api) => {
            if (token) { await c.fetchQuery({ queryKey: SYSTEM_INFO, queryFn: getInfo(token) }).catch(() => {}); }
            await wait(0);
            const q = c.getQueryCache().find({ queryKey: SYSTEM_INFO });
            return (q && q.state.data && q.state.data.ServerName) || 'Jellyfin';
        };
        const signIn = token => { server.token = api = token; return show(); };
        const signOut = async () => {
            server.token = null;
            client.clear();
            await show();
            api = null;
        };
        const systemInfo = () => client.getQueryCache().find({ queryKey: SYSTEM_INFO });
        const saved = () => dehydrate(client).queries;
        const reload = token => { // the page reloaded: the cache as saved, the toolbar mounting signed in
            const c = jellyfinQueries(s.w);
            restoreQueries(c, saved());
            server.token = token;
            return show(c, token);
        };
        // Signed in, signed out, and in again 5 s later: the name the toolbar shows then.
        const cycle = async () => {
            await signIn('t1');
            await signOut();
            await wait(0);
            clock += 5000;
            return signIn('t2');
        };
        // A fetch however fresh the answer (an observer refetching).
        const fetch = (key, queryFn) => client.fetchQuery({ queryKey: key, queryFn, staleTime: 0 });
        return Object.assign(s, { client, original, server, signIn, signOut, show, saved, reload, systemInfo, cycle, fetch, tick: ms => { clock += ms; } });
    }
    // Jellyfins that handle a refused query their own way, and another refusal than 401 (retried twice, as jellyfin-web
    // retries it, but at once rather than 1 s and 2 s apart).
    const REFUSALS = {
        'left failed': { unauthorized: () => {} },
        'null marked stale by Jellyfin': { unauthorized: (c, key) => { c.setQueryData(key, null); c.getQueryCache().find({ queryKey: key }).invalidate(); } },
        'null stamped old': { unauthorized: (c, key) => c.setQueryData(key, null, { updatedAt: 0 }) },
        'removed': { unauthorized: (c, key) => c.removeQueries({ queryKey: key }) },
        'refused with 500': { refusal: 500, queries: { retryDelay: 0 } }
    };
    test('server-name', async check => {
        const n = await signInAgain(['server-name']);
        check('0.16 server-name: signed in, the toolbar shows the server\'s name', await n.signIn('t1') === 'Living Room' && n.server.requests === 1);
        n.tick(1000);
        await n.signOut();
        await wait(0);
        const q = n.systemInfo();
        check('0.16 server-name: signing out: the toolbar\'s fetch with the revoked token is refused (401)', n.server.requests === 2 && q.state.errorUpdatedAt > 0);
        check('0.16 server-name: ...Jellyfin\'s null stays, marked stale', q.state.status === 'success' && q.state.data === null && q.state.isInvalidated === true, JSON.stringify(q.state));
        check('0.16 server-name: ...counted, naming the query', appliedCount(n.w, 'server-name') === 1 && /^SystemInfo: /.test(logDetail(n.w, 0)), JSON.stringify(n.w.__webClientFixes.log));
        check('0.16 server-name: ...saved stale, so a reload within the minute fetches it', n.saved().some(d => d.queryKey[0] === 'SystemInfo' && d.state.data === null && d.state.isInvalidated) && await n.reload('t2') === 'Living Room');
        n.tick(5000);
        check('0.16 server-name: signing back in within the minute fetches the server\'s name again', await n.signIn('t3') === 'Living Room' && n.server.requests === 4, String(n.server.requests));
        check('0.16 server-name: nothing of jellyfin-web\'s wrapped: the query cache\'s events are listened to', Object.keys(n.original).every(k => n.client[k] === n.original[k]) && n.client.getQueryCache().listeners.size === 1);
    });
    test('server-name', async check => {
        const n = await signInAgain([]);
        await n.signIn('t1');
        n.tick(1000);
        await n.signOut();
        await wait(0);
        check('0.16 server-name: off: the query cache isn\'t listened to', n.client.getQueryCache().listeners.size === 0);
        check('0.16 server-name: off: the null is saved as a fresh answer, and a reload within the minute shows "Jellyfin" (the bug the fix is for)', n.saved().some(d => d.queryKey[0] === 'SystemInfo' && d.state.data === null && !d.state.isInvalidated) && await n.reload('t2') === 'Jellyfin');
        n.tick(5000);
        check('0.16 server-name: off: signing back in shows "Jellyfin", nothing fetched (the bug)', await n.signIn('t3') === 'Jellyfin' && n.server.requests === 2, String(n.server.requests));
    });
    test('server-name', async check => {
        // No bug to repair: another refusal (500); a Jellyfin that leaves the refused query failed, or writes its null
        // and marks it stale itself, or stamps it old. Each still fetches the name at the next sign-in.
        const runs = await Promise.all(['refused with 500', 'left failed', 'null marked stale by Jellyfin', 'null stamped old'].map(async name => {
            const n = await signInAgain(['server-name'], REFUSALS[name]);
            n.name = await n.cycle();
            return n;
        }));
        check('0.16 server-name: without the bug: nothing done', runs.every(n => appliedCount(n.w, 'server-name') === 0), runs.map(n => appliedCount(n.w, 'server-name')).join());
        check('0.16 server-name: ...and the name comes back by itself', runs.every(n => n.name === 'Living Room'), runs.map(n => n.name).join());
    });
    test('server-name', async check => {
        // Any query refused while signing out, not only SystemInfo: the user's libraries (/UserViews) too. A successful
        // fetch, and a malformed event, are let be.
        const n = await signInAgain(['server-name']);
        const views = ['User', 'f00d0000-0000-0000-0000-000000000001', 'Views'];
        await n.fetch(views, () => Promise.resolve({ Items: [{ Id: 'films' }] }));
        await n.fetch(views, () => Promise.reject({ status: 401 })).catch(() => {});
        await wait(0);
        const q = n.client.getQueryCache().find({ queryKey: views });
        check('0.16 server-name: a user-scoped query refused (401 in .status): marked stale too, named without the id', q.state.data === null && q.state.isInvalidated && /^User Views: /.test(logDetail(n.w, 0)), JSON.stringify(n.w.__webClientFixes.log));
        let threw = null;
        try {
            n.client.getQueryCache().listeners.forEach(l => l({ type: 'updated', action: { type: 'error', error: { statusCode: 401 } }, query: {} }));
            n.client.getQueryCache().listeners.forEach(l => l(null));
            await wait(0);
        } catch (e) { threw = e; }
        check('0.16 server-name: a malformed event: nothing thrown into jellyfin-web, nothing done', !threw && appliedCount(n.w, 'server-name') === 1, String(threw));
    });
    test('server-name', async check => {
        // Checking after an upgrade: jellyfin-web 12.4, and Jellyfins that handle the refusal differently.
        const variants = Object.assign({ '12.4': {} }, REFUSALS);
        const names = Object.keys(variants);
        const runs = await Promise.all(names.map(async name => {
            const n = await signInAgain('f=&c=server-name', variants[name]);
            n.name = await n.cycle();
            return n;
        }));
        const told = runs.map(n => checksOf(n));
        const byName = name => told[names.indexOf(name)];
        check('0.16 server-name check: 12.4\'s fresh null is the bug, and repaired', byName('12.4') === 'server-name:bug' && runs[names.indexOf('12.4')].name === 'Living Room' && appliedCount(runs[names.indexOf('12.4')].w, 'server-name') === 1, told.join(' / '));
        check('0.16 server-name check: a refused query Jellyfin leaves stale (failed, marked stale, stamped old) is a clean pass', ['left failed', 'null marked stale by Jellyfin', 'null stamped old'].every(name => byName(name) === 'server-name:clean'), told.join(' / '));
        check('0.16 server-name check: one Jellyfin\'s handler removes (the fix its comment intends) is a clean pass too', byName('removed') === 'server-name:clean', told.join(' / '));
        check('0.16 server-name check: another refusal tells nothing', byName('refused with 500') === '', told.join(' / '));
        runs.forEach(n => n.w.close());
        // A refusal heard for a query the cache no longer holds (cleared before it): nothing to tell from.
        const gone = await signInAgain('f=&c=server-name');
        gone.client.getQueryCache().listeners.forEach(l => l({ type: 'updated', action: { type: 'error', error: { status: 401 } }, query: { queryKey: ['Gone'], queryHash: '["Gone"]', state: { status: 'error', errorUpdatedAt: 1 } } }));
        await wait(0);
        check('0.16 server-name check: a query refused after leaving the cache tells nothing', checksOf(gone) === '', checksOf(gone));
    });
    test('server-name', async check => {
        // The refusal comes once the sign-out is done: it is the word of the user who signed out, sent when they sign
        // back in, though nothing else of theirs was told on the page.
        const n = await signInAgain('f=&c=server-name', REFUSALS['left failed']), api = n.w.ApiClient;
        n.w.Events = jellyfinEvents();
        const user = id => { api.getCurrentUserId = () => id; api.accessToken = () => id; if (id) { n.w.Events.trigger({}, 'localusersignedin', [{ Id: id }]); } };
        user('kid');
        await n.signIn('t1');
        n.tick(1000);
        user(null);
        await n.signOut();
        await wait(1000);
        const signedOut = checksOf(n);
        user('kid');
        await wait(5000);
        check('said: server-name: a clean pass seen just after a sign-out is the word of who signed out: sent once they are back', signedOut === '' && checksOf(n) === 'server-name:clean', signedOut + ' ' + checksOf(n));
    });
    test('server-name', async check => {
        const runs = await Promise.all([signInAgain('f=&w=server-name', { unauthorized: () => {} }), signInAgain('f=&w=server-name')]);
        const [fixed, buggy] = runs;
        for (const n of runs) {
            n.name = await n.cycle();
        }
        check('0.16 server-name watch: a Jellyfin without the bug: nothing reported, nothing done, still watching', !fixed.posts.length && modeOf(fixed.w, 'server-name') === 'watch' && appliedCount(fixed.w, 'server-name') === 0 && fixed.name === 'Living Room');
        check('0.16 server-name watch: the bug reported, the fix back on, and the null marked stale', checksOf(buggy) === 'server-name:bug' && modeOf(buggy.w, 'server-name') === 'fix' && appliedCount(buggy.w, 'server-name') === 1 && buggy.name === 'Living Room', checksOf(buggy));
    });

    test('server-name', async check => {
        // The fix failing as it marks the refused query stale (here the query refusing it): Jellyfin's null as it left
        // it, the failure listed.
        const n = await signInAgain(['server-name']);
        await n.signIn('t1');
        n.client.getQueryCache().subscribe(e => { if (e.type === 'added') { e.query.invalidate = () => { throw new Error('no invalidate'); }; } });
        n.tick(1000);
        await n.signOut();
        await wait(0);
        const q = n.systemInfo(), failed = n.w.__webClientFixes.failed;
        check('server-name: the fix failing as it marks the refused query stale: Jellyfin\'s null left fresh, nothing counted, the failure listed', q.state.data === null && !q.state.isInvalidated && !appliedCount(n.w, 'server-name') && failed.includes('could not hook the query cache: no invalidate'), JSON.stringify(q.state) + ' ' + failed.join(' | '));
    });

    // ================================================================ ui-language (jellyfin #18516, jellyfin-web #8708)
    // A browser in English (navigator.languages en-US, en) whose Jellyfin display language is another (opts.lang, put on
    // <html lang> as globalize does; null: not set yet). The server socket is @jellyfin/sdk 1.0.2's WebSocketService
    // (jellyfin-web 12.x), cut down to its socket's life and run in the page, so `WebSocket` there is the page's, as in a
    // browser: initSocket opens ws(s)://<server>/socket?ApiKey=<token>, and updateUrl (what Api.update runs when
    // jellyfin-web's LANGUAGE_CHANGE updates the SDK) closes it and opens it again. The API client's requests go through
    // fetch with its own headers (Authorization: MediaBrowser ...). opts.server: the API client's serverAddress();
    // opts.status(url): the status the server answers a request with (200; a 403 says ParentalControl).
    const MB_AUTH = 'MediaBrowser Client="Jellyfin Web", Device="Firefox", DeviceId="d1", Version="12.4.0", Token="token"';
    const MB_TOKEN = 'MediaBrowser Token="token"'; // a plugin script's own fetch: the token alone
    async function uiPage(fixes, opts = {}) {
        const sockets = [], requests = [];
        let SocketStub = null, fetchStub = null;
        const s = await setup(fixes, {
            before: win => {
                Object.defineProperty(win.navigator, 'languages', { get: () => opts.browser || ['en-US', 'en'], configurable: true });
                Object.defineProperty(win.navigator, 'language', { get: () => (opts.browser || ['en-US'])[0], configurable: true });
                SocketStub = class WebSocket {
                    constructor(url, protocols) { this.url = url; this.protocols = protocols; this.readyState = 0; sockets.push(this); }
                    close() { this.readyState = 3; }
                };
                Object.assign(SocketStub, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
                win.WebSocket = SocketStub;
                fetchStub = win.fetch = (input, init) => {
                    requests.push({ input, init });
                    const status = opts.status ? opts.status(String(input)) : 200; // 403: refused by the access schedule
                    return Promise.resolve({ ok: status < 300, status, headers: { get: n => (status === 403 && /^x-application-error-code$/i.test(n) ? 'ParentalControl' : null) } });
                };
                if (opts.server) { win.ApiClient.serverAddress = () => opts.server; }
                if (opts.lang !== null) { win.document.documentElement.setAttribute('lang', opts.lang || 'fr'); }
            }
        });
        s.w.eval(`window.__sdkSocket = function (uri) {
            var svc = { url: new URL(uri.replace(/^http/, 'ws')) };
            svc.initSocket = function () {
                svc.socket = new WebSocket(svc.url.toString());
                svc.sawConstants = svc.socket.readyState === WebSocket.CONNECTING && WebSocket.OPEN === 1 && WebSocket.CLOSED === 3;
                svc.isSocket = svc.socket instanceof WebSocket;
            };
            svc.updateUrl = function (u) {
                if (svc.socket) { svc.socket.close(); }
                svc.url = new URL(u.replace(/^http/, 'ws'));
                svc.initSocket();
            };
            return svc;
        };`);
        const server = opts.server || 'http://srv';
        // The SDK's socket, opened (as a subscribe does once a token is set).
        const sdkSocket = () => { const svc = s.w.__sdkSocket(server + '/socket?ApiKey=token'); svc.initSocket(); return svc; };
        // The API client's fetch: a plain object of headers, Authorization first (setRequestHeaders), then accept.
        const apiFetch = (path, extra) => {
            const headers = Object.assign({ Authorization: MB_AUTH, accept: 'application/json' }, extra || {});
            return s.w.fetch(server + path, { headers, method: 'GET', credentials: 'same-origin' }).then(() => headers);
        };
        const sentLanguage = r => (r.init && r.init.headers ? (typeof r.init.headers.get === 'function' ? r.init.headers.get('accept-language')
            : (Array.isArray(r.init.headers) ? r.init.headers : Object.entries(r.init.headers)).filter(p => p[0].toLowerCase() === 'accept-language').map(p => p[1])[0]) : undefined) || null;
        const setLang = lang => s.doc.documentElement.setAttribute('lang', lang);
        return Object.assign(s, { sockets, requests, SocketStub, fetchStub, sdkSocket, apiFetch, sentLanguage, setLang, count: () => appliedCount(s.w, 'ui-language') });
    }
    test('ui-language', async check => {
        const p = await uiPage(['ui-language']);
        const h = new p.w.Headers({ Authorization: MB_AUTH }), pairs = [['Authorization', MB_AUTH]];
        await p.w.fetch('http://srv/Items/i1', { headers: h });
        await p.w.fetch('http://srv/Items/i2', { headers: pairs });
        check('0.17 ui-language: the caller\'s Headers object and pairs left as they were, copies sent in the display language', !h.has('accept-language') && pairs.length === 1 && p.sentLanguage(p.requests[0]) === 'fr' && p.sentLanguage(p.requests[1]) === 'fr');
    });
    test('ui-language', async check => {
        const p = await uiPage(['ui-language']);
        const svc = p.sdkSocket();
        check('0.17 ui-language: the SDK\'s socket opens in the display language', p.sockets.length === 1 && p.sockets[0].url === 'ws://srv/socket?ApiKey=token&ui-culture=fr', p.sockets.map(x => x.url).join());
        check('0.17 ui-language: ...still the page\'s WebSocket: instanceof, its constants and prototype', svc.isSocket && svc.sawConstants && p.w.WebSocket !== p.SocketStub &&
            p.w.WebSocket.prototype === p.SocketStub.prototype && p.w.WebSocket.OPEN === 1 && p.sockets[0] instanceof p.w.WebSocket && p.w.WebSocket.name === 'WebSocket');
        const own = await p.apiFetch('/Users/u1/Items/i1');
        await p.apiFetch('/Items/i1/PlaybackInfo');
        check('0.17 ui-language: the API client\'s requests carry the display language, as the SDK\'s do', p.requests.length === 2 && p.requests.every(r => p.sentLanguage(r) === 'fr'), p.requests.map(p.sentLanguage).join());
        check('0.17 ui-language: ...in a copy: the API client\'s headers left as they were, the rest sent as given', !('Accept-Language' in own) && p.requests[0].init.headers !== own &&
            p.requests[0].init.headers.Authorization === MB_AUTH && p.requests[0].init.headers.accept === 'application/json' && p.requests[0].init.method === 'GET' && p.requests[0].init.credentials === 'same-origin');
        check('0.17 ui-language: counted for the socket, and once for the page\'s requests', p.count() === 2 && /server socket in the display language \(fr\)/.test(logDetail(p.w, 0)) &&
            /requests in the display language \(fr\)/.test(logDetail(p.w, 1)), JSON.stringify(p.w.__webClientFixes.log));
    });
    test('ui-language', async check => {
        // The server's address typed in with its default port: the SDK's socket address has it without (new URL), the API
        // client's requests with it.
        const p = await uiPage(['ui-language'], { server: 'http://srv:80' });
        p.sdkSocket();
        await p.apiFetch('/Items/i1');
        check('0.17 ui-language: the server\'s address with its default port: the socket and the requests still in the display language', p.sockets[0].url === 'ws://srv/socket?ApiKey=token&ui-culture=fr' && p.sentLanguage(p.requests[0]) === 'fr', `${p.sockets[0].url} ${p.sentLanguage(p.requests[0])}`);
    });
    test('ui-language', async check => {
        const p = await uiPage(['ui-language']);
        const odd = { headers: new p.w.Set([['Authorization', MB_AUTH]]) };
        await p.w.fetch('http://srv/Items/i2', odd);
        check('0.17 ui-language: headers of a kind a copy would lose (a Set of pairs): the request sent as it is', p.requests[0].init === odd);
    });
    test('ui-language', async check => {
        // A display language with a region: Accept-Language as the SDK writes it; headers given as Headers, as pairs, or none.
        const p = await uiPage(['ui-language'], { lang: 'pt-br' });
        await p.w.fetch('http://srv/Items/i1', { headers: new p.w.Headers({ Authorization: MB_AUTH }) });
        await p.w.fetch('http://srv/Items/i2', { headers: [['Authorization', MB_AUTH]] });
        await p.w.fetch(new p.w.URL('http://srv/Items/i3'));
        await p.w.fetch('/Items/i4');
        check('0.17 ui-language: "pt-br,pt", whatever form the headers come in (Headers, pairs, none, a URL object, a relative address)', p.requests.length === 4 && p.requests.every(r => p.sentLanguage(r) === 'pt-br,pt'),
            p.requests.map(p.sentLanguage).join(' | '));
        check('0.17 ui-language: ...the other headers kept', p.requests[0].init.headers.get('authorization') === MB_AUTH && p.requests[1].init.headers.length === 2 && p.requests[1].init.headers[0][1] === MB_AUTH);
    });
    test('ui-language', async check => {
        const p = await uiPage(['ui-language']);
        const inits = [{ headers: { 'accept-language': 'de' } }, { headers: { Authorization: MB_AUTH } }, { headers: { Authorization: MB_AUTH } }, undefined];
        await p.w.fetch('http://srv/Items/i1', inits[0]); // the SDK's own, or a page's that chose one
        await p.w.fetch('config.json', inits[1]); // the web client's own files
        await p.w.fetch('http://elsewhere/Items', inits[2]); // another server
        const req = new Request('http://srv/Items/i2'); // jsdom has no Request: Node's
        await p.w.fetch(req);
        check('0.17 ui-language: left alone: a request with a language, the web client\'s files, another server, a Request object', p.requests.length === 4 &&
            p.requests[0].init === inits[0] && p.requests[1].init === inits[1] && p.requests[2].init === inits[2] && p.requests[3].input === req && p.requests[3].init === undefined && p.count() === 0,
            p.requests.map(r => r.input + ' ' + p.sentLanguage(r)).join(' | '));
        p.w.eval('new WebSocket("ws://srv/socket?ApiKey=token&ui-culture=de"); new WebSocket("ws://elsewhere/socket?ApiKey=t"); new WebSocket("ws://srv/web/socket")');
        check('0.17 ui-language: ...and a socket with a culture, elsewhere, or not the server\'s /socket', p.sockets.map(x => x.url).join() === 'ws://srv/socket?ApiKey=token&ui-culture=de,ws://elsewhere/socket?ApiKey=t,ws://srv/web/socket' && p.count() === 0);
    });
    test('ui-language', async check => {
        // An init whose members aren't all its own (a Request passed as the init, an object built on another): a copy of
        // its own members would send a POST as a GET, without its body.
        const p = await uiPage(['ui-language']);
        const built = Object.create({ method: 'POST', body: '{"Name":"x"}' });
        built.headers = { Authorization: MB_AUTH };
        const req = new Request('http://srv/Items/i2', { method: 'POST', body: '{}' }); // Node's, as above
        await p.w.fetch('http://srv/Items/i1', built);
        await p.w.fetch('http://srv/Items/i2', req);
        check('0.17 ui-language: an init with members it inherits (method, body), or a Request as the init, goes as it is', p.requests.length === 2 &&
            p.requests[0].init === built && p.requests[0].init.method === 'POST' && p.requests[1].init === req && p.count() === 0,
            p.requests.map(r => (r.init && r.init.method) + ' ' + p.sentLanguage(r)).join(' | '));
    });
    test('ui-language', async check => {
        // The browser's own language, as for everyone who hasn't picked one (globalize's default is navigator.language),
        // and the moment before jellyfin-web has set one: nothing touched.
        const runs = await Promise.all([uiPage(['ui-language'], { lang: 'en-us' }), uiPage(['ui-language'], { lang: 'de-de', browser: ['de-DE', 'de', 'en'] }), uiPage(['ui-language'], { lang: null })]);
        for (const p of runs) {
            p.sdkSocket();
            const init = { headers: { Authorization: MB_AUTH } };
            await p.w.fetch('http://srv/Items/i1', init);
            p.ok = p.sockets[0].url === 'ws://srv/socket?ApiKey=token' && p.requests[0].init === init && p.count() === 0;
        }
        check('0.17 ui-language: the display language the browser\'s own (en-us; de-de in German): socket and requests as they were', runs[0].ok && runs[1].ok, runs.map(p => p.sockets[0].url).join());
        check('0.17 ui-language: no display language set yet: as they were', runs[2].ok);
    });
    test('ui-language', async check => {
        const p = await uiPage([]);
        p.sdkSocket();
        await p.apiFetch('/Items/i1');
        check('0.17 ui-language: off: WebSocket and fetch left alone, the socket in the browser\'s language (the bug)', p.w.WebSocket === p.SocketStub && p.w.fetch === p.fetchStub &&
            p.sockets[0].url === 'ws://srv/socket?ApiKey=token' && p.sentLanguage(p.requests[0]) === null);
    });
    test('ui-language', async check => {
        // The display language changed in Settings: globalize sets <html lang>, then LANGUAGE_CHANGE updates the SDK, whose
        // update() reopens the socket (updateUrl). The new one is in the new language; back to the browser's, it has none.
        const p = await uiPage(['ui-language']);
        const svc = p.sdkSocket();
        p.setLang('de');
        svc.updateUrl('http://srv/socket?ApiKey=token');
        p.setLang('en-us');
        svc.updateUrl('http://srv/socket?ApiKey=token');
        p.setLang('ja');
        svc.initSocket(); // a reconnect after the connection dropped
        check('0.17 ui-language: each socket jellyfin-web opens is in the display language of that moment', p.sockets.map(x => x.url.replace('ws://srv/socket?ApiKey=token', '')).join() === '&ui-culture=fr,&ui-culture=de,,&ui-culture=ja' &&
            p.sockets.slice(0, 2).every(x => x.readyState === 3), p.sockets.map(x => x.url).join(' | '));
        await p.apiFetch('/Items/i1');
        p.setLang('fr');
        await p.apiFetch('/Items/i1');
        await p.apiFetch('/Items/i2');
        check('0.17 ui-language: requests follow it too, counted once a page for each language', p.requests.map(p.sentLanguage).join() === 'ja,fr,fr' && p.count() === 5, p.count());
    });
    test('ui-language', async check => {
        // A server with a base URL (the API client's address), and jellyfin-apiclient's own socket form.
        const p = await uiPage(['ui-language'], { server: 'http://srv/jellyfin/' });
        p.w.eval('new WebSocket("ws://srv/jellyfin/socket?api_key=token&deviceId=d1"); new WebSocket("ws://srv/socket?ApiKey=token"); new WebSocket("ws://srv/jellyfin/socket")');
        check('0.17 ui-language: under the server\'s base URL, in either form (?api_key=&deviceId=, none); outside it left alone',
            p.sockets.map(x => x.url).join() === 'ws://srv/jellyfin/socket?api_key=token&deviceId=d1&ui-culture=fr,ws://srv/socket?ApiKey=token,ws://srv/jellyfin/socket?ui-culture=fr', p.sockets.map(x => x.url).join(' | '));
        await p.apiFetch('/Items/i1');
        await p.w.fetch('http://srv/jellyfin/web/ConfigurationPage?name=x', { headers: { Authorization: MB_AUTH } });
        check('0.17 ui-language: ...and its API requests, not its /web/ files', p.sentLanguage(p.requests[0]) === 'fr' && p.sentLanguage(p.requests[1]) === null);
    });
    test('ui-language', async check => {
        // Checking: 12.4 (no language on the socket or the API client's requests) is the bug, and repaired.
        const p = await uiPage('f=&c=ui-language');
        p.sdkSocket();
        await p.apiFetch('/Items/i1');
        await wait(0);
        check('0.17 ui-language check: 12.4: the bug, told once, and repaired', checksOf(p) === 'ui-language:bug' && p.sockets[0].url === 'ws://srv/socket?ApiKey=token&ui-culture=fr' &&
            p.sentLanguage(p.requests[0]) === 'fr', checksOf(p));
        p.w.close();
        // A Jellyfin that sends the language itself: a clean pass, and left as it is.
        const fixed = await uiPage('f=&c=ui-language');
        fixed.w.eval('new WebSocket("ws://srv/socket?ApiKey=token&ui-culture=fr")');
        const init = { headers: { Authorization: MB_AUTH, 'Accept-Language': 'fr' } };
        await fixed.w.fetch('http://srv/Items/i1', init);
        await wait(0);
        check('0.17 ui-language check: a Jellyfin sending the display language: a clean pass, nothing changed', checksOf(fixed) === 'ui-language:clean' && fixed.sockets[0].url === 'ws://srv/socket?ApiKey=token&ui-culture=fr' &&
            fixed.requests[0].init === init && fixed.count() === 0, checksOf(fixed));
    });
    test('ui-language', async check => {
        // Checking: requests that aren't the API client's (a plugin script's own fetch: no Authorization, or the token
        // alone, as DogEar's cover upload and Server Control Interface's requests carry it) are repaired but tell
        // nothing, with a language of their own or without; nor does anything while the two languages agree.
        const p = await uiPage('f=&c=ui-language');
        await p.w.fetch('http://srv/Plugins/x/Configuration');
        const own = { headers: { Authorization: MB_TOKEN, 'Accept-Language': 'fr' } };
        await p.w.fetch('http://srv/Audiobooks/Cover', own);
        await p.w.fetch('http://srv/Audiobooks/Cover', { headers: { Authorization: MB_TOKEN } });
        await p.w.fetch('http://srv/ServerControl/Sessions', { headers: [['accept', 'application/json'], ['authorization', MB_TOKEN.toLowerCase()]] });
        const same = await uiPage('f=&c=ui-language', { lang: 'en-us' });
        same.sdkSocket();
        await same.apiFetch('/Items/i1');
        await wait(0);
        check('0.17 ui-language check: another request: repaired, nothing told', checksOf(p) === '' && p.sentLanguage(p.requests[0]) === 'fr' && p.count() === 1);
        check('ui-language check: a plugin\'s fetch with the token alone: nothing told; repaired where it has no language', checksOf(p) === '' && p.requests[1].init === own &&
            p.sentLanguage(p.requests[2]) === 'fr' && p.sentLanguage(p.requests[3]) === 'fr' && p.count() === 1, checksOf(p));
        check('0.17 ui-language check: the languages agree: nothing told or changed', checksOf(same) === '' && same.sockets[0].url === 'ws://srv/socket?ApiKey=token' && same.count() === 0);
    });
    test('ui-language', async check => {
        // Watching (off): a Jellyfin that sends the language: nothing told or changed, still watching; another request
        // isn't touched either until the bug shows.
        const fixed = await uiPage('f=&w=ui-language');
        fixed.w.eval('new WebSocket("ws://srv/socket?ApiKey=token&culture=fr")');
        await fixed.apiFetch('/Items/i1', { 'Accept-Language': 'fr' });
        const init = {}, tokenOnly = { headers: { Authorization: MB_TOKEN } };
        await fixed.w.fetch('http://srv/Plugins/x/Configuration', init);
        await wait(0);
        check('0.17 ui-language watch: a Jellyfin without the bug: nothing told or changed, still watching', !fixed.posts.length && modeOf(fixed.w, 'ui-language') === 'watch' &&
            fixed.sockets[0].url === 'ws://srv/socket?ApiKey=token&culture=fr' && fixed.requests[1].init === init && fixed.count() === 0);
        await fixed.w.fetch('http://srv/Audiobooks/Cover', tokenOnly);
        await wait(0);
        check('ui-language watch: a plugin\'s fetch with the token alone: nothing told or changed, still watching', !fixed.posts.length && modeOf(fixed.w, 'ui-language') === 'watch' && fixed.requests[2].init === tokenOnly && fixed.count() === 0);
        fixed.w.close();
        // 12.4: the socket without a language is the bug: told, the fix back on, and that very socket repaired.
        const p = await uiPage('f=&w=ui-language');
        p.sdkSocket();
        await p.apiFetch('/Items/i1');
        await wait(0);
        check('0.17 ui-language watch: the bug told, the fix back on, that socket and later requests in the display language', checksOf(p) === 'ui-language:bug' && modeOf(p.w, 'ui-language') === 'fix' &&
            p.sockets[0].url === 'ws://srv/socket?ApiKey=token&ui-culture=fr' && p.sentLanguage(p.requests[0]) === 'fr' && p.count() === 2, checksOf(p));
    });
    test('ui-language', async check => {
        // One fetch wrapper for every fix: with parental-refusal on too (it hears the answers), a refused request goes in
        // the display language and parental-refusal still hears the refusal (and signs out).
        const p = await uiPage(['ui-language', 'parental-refusal'], { server: 'http://srv', status: url => (/\/Users\/Me$/.test(url) ? 403 : 200) });
        p.w.Events = jellyfinEvents(); // set by jellyfin-web's init, after this script
        await p.apiFetch('/Users/Me');
        await wait(20);
        check('0.17 ui-language: one fetch wrapper: parental-refusal still hears the refusal, sent in the display language', appliedCount(p.w, 'parental-refusal') === 1 && p.requests.length === 1 && p.sentLanguage(p.requests[0]) === 'fr', `${appliedCount(p.w, 'parental-refusal')} ${p.requests.map(r => r.input).join(' | ')}`);
    });
    test('ui-language', async check => {
        // A fix failing on a fetch (ui-language reading a request that throws when read) or on its answer
        // (parental-refusal reading ApiClient, here throwing): the request still goes and is answered, each failure listed.
        const p = await uiPage(['ui-language', 'parental-refusal'], { server: 'http://srv', status: url => (/\/Users\/Me$/.test(url) ? 403 : 200) });
        p.w.Events = jellyfinEvents();
        const odd = { get href() { throw new Error('no href'); }, toString() { return 'http://srv/System/Info'; } };
        const sent = await p.w.fetch(odd).then(() => 'answered', e => 'failed: ' + e.message);
        await p.apiFetch('/System/Info'); // ui-language's first applied (and its report, which reads ApiClient) before
        await wait(20);
        Object.defineProperty(p.w, 'ApiClient', { get() { throw new Error('no client'); }, configurable: true });
        await p.apiFetch('/Users/Me');
        await wait(20);
        const failed = p.w.__webClientFixes.failed;
        check('ui-language: a fix failing on a fetch or on its answer: the requests still sent and answered, each failure listed and nothing else', sent === 'answered' && p.requests.length === 3 && failed.join(' | ') === 'could not hook a fetch: no href | could not hook a request\'s answer: no client', sent + ' ' + p.requests.length + ' ' + failed.join(' | '));
    });
    test('ui-language', async check => {
        // A socket opened with an address that can't be read as text: the caller's error, not the fix's (the browser's
        // WebSocket gets it as given, and fails on it the same way): nothing listed. Then the fix failing on a socket
        // (here the browser's languages unreadable): the socket opened as asked, nothing thrown, the failure listed.
        const p = await uiPage(['ui-language']);
        const odd = { toString() { throw new Error('no address'); } };
        let oddThrew = null;
        try { new p.w.WebSocket(odd); } catch (e) { oddThrew = e; }
        const failed = p.w.__webClientFixes.failed;
        check('ui-language: a socket address that can\'t be read: handed to the browser\'s WebSocket as given, nothing listed', !oddThrew && p.sockets.length === 1 && p.sockets[0].url === odd && !failed.length, oddThrew + ' ' + p.sockets.length + ' ' + failed.join(' | '));
        Object.defineProperty(p.w.navigator, 'languages', { get: () => { throw new Error('no languages'); }, configurable: true });
        let threw = null;
        try { p.sdkSocket(); } catch (e) { threw = e; }
        check('ui-language: the fix failing on a socket: opened as asked, nothing thrown, the failure listed', !threw && p.sockets.length === 2 && p.sockets[1].url === 'ws://srv/socket?ApiKey=token' && failed.join(' | ') === 'could not hook a socket opening: no languages', threw + ' ' + p.sockets.map(x => String(x.url === odd ? 'odd' : x.url)).join() + ' ' + failed.join(' | '));
    });

    // ================================================================ movie-posters (jellyfin-web #8485)
    // The modern layout's library page (ItemsView.tsx) with LibraryProvider's one observer (queryHook): go(id, type,
    // image) renders the provider on a library's view, as a tab, a library or the view's settings change (view type
    // 'movies': a movies library's Movies tab; image: the image type in its settings, none by default; go(): off the
    // library pages). opts.view: its first render's view (the provider mounting; lib1's Movies tab by default);
    // opts.noProvider: no LibraryProvider (Jellyfin's legacy app: the legacy and TV layouts). draw(shape, ratios) gives
    // the provider those items as its query's answer (it renders them; o.noAnswer: it doesn't) and puts in the cards
    // setCardData gave that shape (one per item, its id in data-id), sending each the animationstart the script's style
    // animations would: jsdom runs no animations, so a card gets one where a rule of the script's with an animation
    // matches it. card.scss's own sizes are on the page, so the padders' computed padding is the cascade's.
    const moviesPage = async (fixes, opts = {}) => {
        const s = await setup(fixes, {
            hash: '#/movies?topParentId=lib1&collectionType=movies',
            before: win => {
                win.document.body.innerHTML = '<div id="reactRoot"></div><div class="itemsContainer vertical-wrap"></div>';
                const st = win.document.createElement('style');
                st.textContent = '.cardPadder-square { padding-bottom: 100%; } .cardPadder-portrait { padding-bottom: 150%; } .squareCard { width: 50%; } .portraitCard { width: 33.333333333333333%; }';
                win.document.head.appendChild(st);
                win.document.documentElement.classList.add('layout-desktop');
            }
        });
        const { w, doc } = s;
        const client = jellyfinQueries(w);
        renderReact(w, client);
        await wait(20);
        let view = opts.view || ['lib1', 'movies'], hook = null;
        const render = () => {
            const [id, type, image] = view;
            const settings = Object.assign(viewDefaults(), image ? { ImageType: image } : {});
            hook.render({ queryKey: ['User', 'u1', 'Items', id, 'ViewByType', type, { itemType: ['Movie'], libraryViewSettings: settings }], queryFn: () => new Promise(() => {}), enabled: !!type });
        };
        if (!opts.noProvider) {
            hook = queryHook(client, render);
            render();
        }
        const grid = doc.querySelector('.itemsContainer');
        const animate = card => {
            const rules = [...fixStyles(doc).join('\n').matchAll(/^([^{}\n]+) \{ animation: ([\w-]+) 1ms; \}$/gm)];
            const rule = rules.find(r => card.matches(r[1]));
            if (rule) {
                const e = new w.Event('animationstart', { bubbles: true });
                Object.defineProperty(e, 'animationName', { value: rule[2] });
                card.dispatchEvent(e);
            }
        };
        const draw = async (shape, ratios, o = {}) => {
            const items = ratios.map((r, i) => ({ Id: 'm' + (i + 1), Type: 'Movie', PrimaryImageAspectRatio: r || undefined }));
            if (hook && !o.noAnswer) {
                hook.observer().getCurrentQuery().setData({ Items: items, TotalRecordCount: items.length });
            }
            grid.innerHTML = items.map(it => '<div class="card ' + shape + 'Card card-hoverable card-withuserdata" data-id="' + it.Id + '" data-type="' + (o.type || 'Movie') + '">' +
                '<div class="cardBox cardBox-bottompadded"><div class="cardScalable"><div class="cardPadder cardPadder-' + shape + '"></div></div></div></div>').join('');
            grid.querySelectorAll('.card').forEach(animate);
            await wait(5);
        };
        const go = (id = null, type = undefined, image = undefined) => {
            view = [id, type, image];
            render();
        };
        const html = () => doc.documentElement.classList;
        const padding = () => w.getComputedStyle(grid.querySelector('.cardPadder')).paddingBottom;
        const count = () => appliedCount(w, 'movie-posters');
        return Object.assign(s, { client, grid, animate, draw, go, html, padding, count });
    };
    test('movie-posters', async check => {
        const m = await moviesPage(['movie-posters']);
        const st = fixStyles(m.doc).join('\n');
        const squares = '.wcf-movie-posters.wcf-movies-tab .card.squareCard[data-type="Movie"]';
        check('movie-posters: the rules: a poster\'s padder for square Movie cards on the tab, and under 31.25em a poster\'s width', st.includes(squares + ' .cardPadder-square { padding-bottom: 150%; }') &&
            st.includes('@media not all and (min-width: 31.25em) { ' + squares + ' { width: 33.333333333333333%; } }'), st);
        check('movie-posters: square Movie cards noticed through an animation of the tab\'s; poster cards only while checking', /\.wcf-movies-tab \.card\.squareCard\[data-type="Movie"\] \{ animation: wcf-movie-drawn 1ms; \}/.test(st) && !/portraitCard/.test(st), st);
        check('movie-posters: LibraryProvider on a movies library\'s Movies tab, no image type in its settings (Primary): both classes on <html>, as its observer is found', m.html().contains('wcf-movie-posters') && m.html().contains('wcf-movies-tab'), m.html().value);
        await m.draw('square', [1, 1, 0.667]);
        check('movie-posters: Jellyfin\'s square cards get a poster\'s padder', m.padding() === '150%', m.padding());
        check('movie-posters: counted once for the batch, nothing told (fix mode)', m.count() === 1 && appliedDetails(m.w, 'movie-posters')[0] === 'drew 3 movies on the Movies tab as posters, not squares' && !checks(m.posts).length, JSON.stringify(m.w.__webClientFixes.log));
        await m.draw('square', [1]);
        check('movie-posters: each batch counts (another page of the library)', m.count() === 2 && appliedDetails(m.w, 'movie-posters')[1] === 'drew 1 movie on the Movies tab as posters, not squares', appliedDetails(m.w, 'movie-posters').join('|'));
        await m.draw('portrait', [0.667, 0.667]);
        check('movie-posters: poster cards: nothing to do, nothing counted', m.padding() === '150%' && m.count() === 2);
        await m.draw('square', [1, 1], { type: 'BoxSet' });
        check('movie-posters: square cards of anything but movies are left alone', m.padding() === '100%' && m.count() === 2, m.padding());
    });
    test('movie-posters', async check => {
        // Moving around: LibraryProvider renders each page's view, and the class follows it before React draws the cards.
        const m = await moviesPage(['movie-posters'], { view: [null, undefined] });
        check('movie-posters: elsewhere (home): the tab class off', !m.html().contains('wcf-movies-tab') && m.html().contains('wcf-movie-posters'));
        m.go('lib1', 'movies');
        check('movie-posters: the provider rendering the Movies tab puts it on, before the cards are drawn', m.html().contains('wcf-movies-tab'));
        await m.draw('square', [1, 1]);
        check('movie-posters: ...and its square cards get posters', m.padding() === '150%' && m.count() === 1, m.padding());
        m.go('lib1', 'collections');
        check('movie-posters: another tab (Collections): off', !m.html().contains('wcf-movies-tab'));
        await m.draw('square', [1, 1]);
        check('movie-posters: ...its square movie cards left alone, not counted', m.padding() === '100%' && m.count() === 1, m.padding());
        m.go('lib1', 'movies');
        check('movie-posters: the Movies tab again: on', m.html().contains('wcf-movies-tab'));
        m.go('lib2', 'series');
        check('movie-posters: a shows library\'s page: off', !m.html().contains('wcf-movies-tab'));
        m.go('lib3', 'favorites');
        check('movie-posters: a movies library\'s Favorites tab: off', !m.html().contains('wcf-movies-tab'));
        m.go('lib1', 'movies', 'Disc');
        check('movie-posters: into a Movies tab, a first render with the settings of the page before (Disc): off, as ItemsView draws that render', !m.html().contains('wcf-movies-tab'));
        m.go('lib1', 'movies');
        check('movie-posters: ...then with its own (Primary): on', m.html().contains('wcf-movies-tab'));
    });
    test('movie-posters', async check => {
        // The image type in the view's settings: Auto only for Primary, or none in them.
        const m = await moviesPage(['movie-posters'], { view: ['lib1', 'movies', 'Disc'] });
        check('movie-posters: the Disc image type (squares on purpose): off', !m.html().contains('wcf-movies-tab'));
        await m.draw('square', [1, 1]);
        check('movie-posters: ...its squares left alone', m.padding() === '100%' && m.count() === 0, m.padding());
        m.go('lib1', 'movies', 'Primary');
        check('movie-posters: Primary chosen: on with the render that has it, before React draws it', m.html().contains('wcf-movies-tab'));
        m.go('lib1', 'movies', 'Thumb');
        check('movie-posters: Thumb: off', !m.html().contains('wcf-movies-tab'));
        m.go('lib1', 'movies');
        check('movie-posters: settings without an image type: on', m.html().contains('wcf-movies-tab'));
        const stillOn = ['Banner', 'Logo'].filter(t => { m.go('lib1', 'movies', t); return m.html().contains('wcf-movies-tab'); });
        check('movie-posters: Banner and Logo: off', !stillOn.length, stillOn.join());
    });
    test('movie-posters', async check => {
        // Jellyfin's legacy app (the legacy and TV layouts, whose Movies grid is always posters) has no LibraryProvider.
        const m = await moviesPage(['movie-posters'], { noProvider: true });
        check('movie-posters: no LibraryProvider (the legacy and TV layouts), even at #/movies: the tab class never on', !m.html().contains('wcf-movies-tab') && m.html().contains('wcf-movie-posters'));
        await m.draw('square', [1]);
        check('movie-posters: ...square cards there left alone', m.padding() === '100%' && m.count() === 0, m.padding());
    });
    test('movie-posters', async check => {
        // With library-flash on too, on the library page (libraryPage, in the shared helpers): one hook on
        // LibraryProvider's renders serves both.
        const p = await libraryPage(['library-flash', 'movie-posters']);
        await backToSorted(p);
        const tab = () => p.w.document.documentElement.classList.contains('wcf-movies-tab');
        check('movie-posters: with library-flash on too, both hear LibraryProvider\'s renders: the flash repaired, the Movies tab noted', p.shows.join() === 'spinner,fedcba' && appliedCount(p.w, 'library-flash') === 1 && tab(), p.shows.join());
        await p.go();
        check('movie-posters: ...and the class off on the home screen', !tab());
        p.w.close();
        // The provider on the Movies tab, its observer subscribed before the query cache was found: told as each fix
        // hooks it, the first or not.
        const late = await libraryPage(['library-flash', 'movie-posters'], { start: ['X', 'movies'], late: true });
        check('movie-posters: the provider on the Movies tab before the cache was found: the class on as it is found', late.w.document.documentElement.classList.contains('wcf-movies-tab'));
    });
    test('movie-posters', async check => {
        const m = await moviesPage(['letter-bar']);
        check('movie-posters: off: no rules, no classes', !fixStyles(m.doc).join('\n').includes('movie') && !m.html().contains('wcf-movies-tab') && !m.html().contains('wcf-movie-posters'));
        await m.draw('square', [1, 1]);
        check('movie-posters: off: Jellyfin\'s squares stay', m.padding() === '100%' && m.count() === 0);
    });
    test('movie-posters', async check => {
        // Checking. The bug: square cards (reported, and drawn as posters as always).
        const m = await moviesPage('f=&c=movie-posters');
        const st = fixStyles(m.doc).join('\n');
        check('movie-posters check: poster cards noticed too, under the same animation', /\.wcf-movies-tab \.card\.portraitCard\[data-type="Movie"\] \{ animation: wcf-movie-drawn 1ms; \}/.test(st) && st.match(/@keyframes/g).length === 1, st);
        await m.draw('square', [1, 1, 0.667]);
        check('movie-posters check: square cards are the bug, and repaired', checksOf(m) === 'movie-posters:bug' && m.padding() === '150%' && m.count() === 1, checksOf(m));
    });
    test('movie-posters', async check => {
        // Checking, Jellyfin drawing posters: a clean pass only where its Auto shape (setCardData, from the median of the
        // items' ratios as getPrimaryImageAspectRatio snaps it) would have made squares.
        const cases = [
            ['median 1 (two square pictures, one poster)', [1, 1, 0.667], true],
            ['no ratios at all (Auto falls back to squares)', [0, 0], true],
            ['median 0.82, over 0.8', [0.82], true],
            ['median 1.16, between the square and 4:3 snaps', [1.16], true],
            ['an even count: the middle two averaged, 0.83', [0.667, 1], true],
            ['median 2:3 (ordinary posters)', [0.667, 0.667, 1], false],
            ['median 0.81, snapped to 2:3', [0.81], false],
            ['median 1.2, snapped to 4:3 (backdrops)', [1.2], false]
        ];
        const runs = await Promise.all(cases.map(() => moviesPage('f=&c=movie-posters')));
        await Promise.all(runs.map((m, i) => m.draw('portrait', cases[i][1])));
        const wrong = cases.filter((c, i) => checksOf(runs[i]) !== (c[2] ? 'movie-posters:clean' : '') || runs[i].count() !== 0).map(c => c[0]);
        check('movie-posters check: poster cards: a clean pass exactly where Auto gives squares', !wrong.length, wrong.join(' | '));
        const other = await moviesPage('f=&c=movie-posters');
        await other.draw('portrait', [1, 1], { noAnswer: true });
        check('movie-posters check: poster cards that aren\'t the items LibraryProvider rendered: nothing told', !checks(other.posts).length);
    });
    test('movie-posters', async check => {
        // Checking, with a legacy page viewContainer keeps hidden (a collection's movies) in the document: its Movie
        // cards tell nothing (code review).
        const m = await moviesPage('f=&c=movie-posters');
        m.doc.body.insertAdjacentHTML('beforeend', '<div class="page hide"><div class="card portraitCard" data-id="x9" data-type="Movie"></div><div class="card squareCard" data-id="x8" data-type="Movie"></div></div>');
        await m.draw('portrait', [1, 1]);
        check('movie-posters check: a hidden page\'s Movie cards left out: Jellyfin\'s posters a clean pass, its squares no bug', checksOf(m) === 'movie-posters:clean' && m.count() === 0, checksOf(m));
    });
    test('movie-posters', async check => {
        const m = await moviesPage('f=&w=movie-posters');
        check('movie-posters watch: the tab watched, the rule off', m.html().contains('wcf-movies-tab') && !m.html().contains('wcf-movie-posters') && !/portraitCard/.test(fixStyles(m.doc).join('\n')));
        await m.draw('portrait', [0.667]);
        check('movie-posters watch: poster cards tell nothing', !m.posts.length);
        await m.draw('square', [1, 1]);
        check('movie-posters watch: square cards: the bug reported, the rule on from then, counted', checksOf(m) === 'movie-posters:bug' && modeOf(m.w, 'movie-posters') === 'fix' &&
            m.html().contains('wcf-movie-posters') && m.padding() === '150%' && m.count() === 1, checksOf(m));
    });

    // ================================================================ cast-repair (jellyfin-android #1842, jellyfin-web #35)
    // castWorld (the shared helpers), in Chrome on a computer unless opts.app: picked, then something plays on
    // it; then Disconnect, and the Chromecast plays on (its progress still reaches Jellyfin's cast player).
    const castDisconnected = async (fixes, opts = {}) => {
        const c = await castWorld(fixes, Object.assign({ app: false }, opts));
        await c.playing();
        c.disconnect();
        c.receiver.progress(80);
        await wait(10);
        return c;
    };
    test('cast-repair', async check => {
        const c = await castDisconnected(['cast-repair']);
        check('0.17 cast-repair: Disconnect: this device\'s player again, the Chromecast still connected and playing on', c.pm.getCurrentPlayer() === null && c.world.bar === null && c.cast.deviceState === 1 && c.cast.session.status === 'connected' && c.player.currentTime() === 80000);
        check('0.17 cast-repair: ...nothing done yet: the first pick, with no session from before, was Jellyfin\'s own', c.count('cast-repair') === 0 && c.world.requests === 1);
        await c.pick();
        check('0.17 cast-repair: picking the Chromecast again takes it back: the player again, no refusal', c.pm.getCurrentPlayer() === c.player && c.world.pairErrors === 0);
        check('0.17 cast-repair: ...the same session, no device list (requestSession) shown', c.world.requests === 1 && c.cast.session === c.world.sessions[0]);
        check('0.17 cast-repair: ...the playing bar shows what plays, where it is', c.world.bar === 'Episode 1' && c.player.currentTime() === 80000, String(c.world.bar));
        check('0.17 cast-repair: ...counted', c.count('cast-repair') === 1 && c.details('cast-repair')[0] === 'took the Chromecast back as the player: its session from before was still connected', JSON.stringify(c.details('cast-repair')));
        c.receiver.progress(90);
        await wait(10);
        check('0.17 cast-repair: ...and it is followed as before', c.player.currentTime() === 90000 && c.world.bar === 'Episode 1');
    });
    test('cast-repair', async check => {
        const c = await castDisconnected([]);
        await c.pick();
        check('0.17 cast-repair: off: picking the Chromecast again is refused, nothing happens (the bug)', c.pm.getCurrentPlayer() === null && c.world.pairErrors === 1 && c.world.requests === 1 && c.world.bar === null);
        check('0.17 cast-repair: off: nothing hooked', !Object.prototype.hasOwnProperty.call(c.player, 'tryPair'));
    });
    test('cast-repair', async check => {
        const c = await castDisconnected(['cast-repair']);
        c.world.sessions[0].status = 'stopped'; // ended without the cast player hearing of it
        await c.pick();
        check('0.17 cast-repair: a session that ended meanwhile is cleared and a Chromecast asked for again', c.world.requests === 2 && c.cast.session === c.world.sessions[1] && c.cast.deviceState === 1);
        check('0.17 cast-repair: ...paired as a new connection: the player, identified', c.pm.getCurrentPlayer() === c.player && c.world.pairErrors === 0 && c.identifies() === 2 && c.world.activations === 0);
        check('0.17 cast-repair: ...counted', c.count('cast-repair') === 1 && c.details('cast-repair')[0] === 'cleared a Chromecast session that had ended, and asked for a Chromecast again', JSON.stringify(c.details('cast-repair')));
    });
    test('cast-repair', async check => {
        const c = await castDisconnected(['cast-repair']);
        c.world.sessions[0].status = 'stopped';
        c.world.noChoice = true; // the device list closed without a Chromecast picked
        await c.pick();
        check('0.17 cast-repair: ...and no Chromecast chosen then: Jellyfin\'s refusal as before', c.pm.getCurrentPlayer() === null && c.world.pairErrors === 1 && c.cast.deviceState === 3);
    });
    test('cast-repair', async check => {
        const c = await castWorld('f=&c=cast-repair', { app: false });
        await c.pick();
        check('0.17 cast-repair check: a pick with no session from before tells nothing', checksOf(c) === '' && c.pm.getCurrentPlayer() === c.player);
        await c.pick(); // as auto-cast does at start-up, with the Chromecast the player already
        check('0.17 cast-repair check: ...nor one with the Chromecast the player already: Jellyfin\'s refusal left alone', checksOf(c) === '' && c.world.pairErrors === 1 && c.count('cast-repair') === 0 && c.pm.getCurrentPlayer() === c.player);
        c.receiver.play(EPISODE);
        await wait(10);
        await settle();
        c.disconnect();
        await c.pick();
        check('0.17 cast-repair check: 12.4 refusing the pick after Disconnect is the bug (and answered)', checksOf(c) === 'cast-repair:bug' && c.pm.getCurrentPlayer() === c.player && c.world.bar === 'Episode 1', checksOf(c));
        check('0.17 cast-repair check: ...saying the session was still connected', /still connected$/.test(c.w.__webClientFixes.checks[0].detail), c.w.__webClientFixes.checks[0].detail);
    });
    test('cast-repair', async check => {
        const runs = await Promise.all([castDisconnected('f=&c=cast-repair', { jellyfin: { pair: 'rejoins' } }), castDisconnected('f=&c=cast-repair', { jellyfin: { pair: 'asks' } })]);
        for (const c of runs) {
            await c.pick();
        }
        const [rejoins, asks] = runs;
        check('0.17 cast-repair check: a Jellyfin taking the session back by itself is a clean pass, left alone', checksOf(rejoins) === 'cast-repair:clean' && rejoins.count('cast-repair') === 0 && rejoins.pm.getCurrentPlayer() === rejoins.player, checksOf(rejoins));
        check('0.17 cast-repair check: so is one asking for a Chromecast (the device list)', checksOf(asks) === 'cast-repair:clean' && asks.count('cast-repair') === 0 && asks.world.requests === 2 && asks.pm.getCurrentPlayer() === asks.player, checksOf(asks));
        check('0.17 cast-repair check: ...Jellyfin\'s launchApp its own again', runs.every(c => !Object.prototype.hasOwnProperty.call(c.cast, 'launchApp')));
    });
    test('cast-repair', async check => {
        const runs = await Promise.all([castDisconnected('f=&w=cast-repair'), castDisconnected('f=&w=cast-repair', { jellyfin: { pair: 'rejoins' } })]);
        for (const c of runs) {
            await c.pick();
        }
        const [buggy, fixed] = runs;
        check('0.17 cast-repair watch: the refusal reported, the fix back on, and that pick answered', checksOf(buggy) === 'cast-repair:bug' && modeOf(buggy.w, 'cast-repair') === 'fix' && buggy.pm.getCurrentPlayer() === buggy.player && buggy.count('cast-repair') === 1, checksOf(buggy));
        check('0.17 cast-repair watch: a Jellyfin without the bug: nothing reported, nothing done, still watching', !fixed.posts.length && modeOf(fixed.w, 'cast-repair') === 'watch' && fixed.count('cast-repair') === 0 && fixed.pm.getCurrentPlayer() === fixed.player);
    });
    test('cast-repair', async check => {
        const c = await castDisconnected(['cast-repair'], { app: true });
        check('0.17 cast-repair: in the Android app (its bridge, playbackManager from the app too): Disconnect leaves the session connected', c.w.__webClientFixes.found.playbackManager && c.pm.getCurrentPlayer() === null && c.cast.deviceState === 1);
        await c.pick();
        check('0.17 cast-repair: ...and picking the Chromecast again takes it back', c.pm.getCurrentPlayer() === c.player && c.world.bar === 'Episode 1' && c.world.pairErrors === 0 && c.count('cast-repair') === 1);
    });
    test('cast-repair', async check => {
        // 12.4 in the app without the fixes: after Disconnect, the next playbackstart's reconnect makes the Chromecast the
        // player again, and its Identify then hides the bar
        const off = await castDisconnected([], { app: true });
        const closed = off.world.closed;
        off.receiver.play(EPISODE);
        await wait(10);
        await settle();
        check('0.17 cast fixes: off, in the app: a reconnect after Disconnect takes the Chromecast back as the player, with no playing bar', off.pm.getCurrentPlayer() === off.player && off.world.bar === null && off.world.closed === closed + 1, closed + ' ' + off.world.closed);
        off.w.close();
        const c = await castDisconnected(['cast-rejoin', 'cast-repair'], { app: true });
        c.receiver.play(EPISODE); // a pause and resume on the TV, after Disconnect
        await wait(10);
        await settle();
        check('0.17 cast fixes: both, in the app: a reconnect after Disconnect leaves Disconnect be', c.pm.getCurrentPlayer() === null && c.count('cast-rejoin') === 2 && c.world.closed === 0);
        await c.pick();
        check('0.17 cast fixes: ...picking the Chromecast takes it back, with the playing bar', c.pm.getCurrentPlayer() === c.player && c.world.bar === 'Episode 1' && c.count('cast-repair') === 1);
        c.receiver.play(EPISODE);
        await wait(10);
        await settle();
        check('0.17 cast fixes: ...and the next reconnect keeps it', c.pm.getCurrentPlayer() === c.player && c.world.bar === 'Episode 1' && c.world.closed === 0 && c.count('cast-rejoin') === 3 && c.identifies() === 1);
    });
    test('cast-repair', async check => {
        const c = await castWorld(['cast-repair'], { app: false });
        const wrapped = c.player.tryPair;
        const bare = { tryPair() {} }, bareTry = bare.tryPair;
        const errors = []; // a listener's failure doesn't reach dispatchEvent's caller: the window's error event hears it
        c.w.addEventListener('error', e => errors.push(String(e.error || e.message)));
        c.doc.dispatchEvent(new c.w.CustomEvent('chromecastloaded'));
        c.doc.dispatchEvent(new c.w.CustomEvent('chromecastloaded', { detail: { player: bare } }));
        check('0.17 cast-repair: a chromecastloaded without a cast player: nothing failed, nothing hooked', errors.length === 0 && bare.tryPair === bareTry && !('__wcfRepair' in bare) && c.w.__webClientFixes.found.castPlayer === true, errors.join());
        const second = { _castPlayer: { deviceState: 0 }, tryPair: () => Promise.resolve() };
        c.doc.dispatchEvent(new c.w.CustomEvent('chromecastloaded', { detail: { player: second } }));
        c.doc.dispatchEvent(new c.w.CustomEvent('chromecastloaded', { detail: { player: c.player } }));
        check('0.17 cast-repair: each cast player (one a sign-in) hooked once', Object.prototype.hasOwnProperty.call(second, '__wcfRepair') && c.player.tryPair === wrapped && c.player.__wcfRepair === true);
    });

    test('cast-repair', async check => {
        const c = await castDisconnected('f=&c=cast-repair', { jellyfin: { pair: 'asks' } });
        c.world.noChoice = true;
        await c.pick();
        check('0.17 cast-repair check: Jellyfin asks for a Chromecast, the list closed with none picked: a clean pass, its refusal left alone', checksOf(c) === 'cast-repair:clean' && c.count('cast-repair') === 0 && c.pm.getCurrentPlayer() === null, `${checks(c.posts)} ${c.count('cast-repair')}`);
    });

    // ================================================================ parental-refusal (jellyfin #17740, jellyfin-web #4447)
    // A user whose access schedule has ended, on a library page: the server refuses every request with 403, marked
    // X-Application-Error-Code: ParentalControl by the fix's server part (opts.code: another code, or none). jellyfin-web
    // 12.4: appRouter.onRequestFail on the API client's requestfail, which jellyfin-apiclient raises for its own
    // requests (fetch) through its own copy of Events; the SDK's requests (XMLHttpRequest) raise nothing, unless
    // opts.sdkAnswers (a jellyfin-web that answers them itself, as axios settles). The router's message timer is handed
    // its method unbound, so the browser calls it on window, unless opts.boundMessage.
    const ACCESS_RESTRICTED = 'Access is currently restricted. Please try again later.';
    const SIGN_IN_PAGES = ['/addserver', '/selectserver', '/login', '/forgotpassword', '/forgotpasswordpin', '/wizardremoteaccess', '/wizardfinish', '/wizardlibrary', '/wizardsettings', '/wizardstart', '/wizarduser'];
    const refusedKid = async (fixes, opts = {}) => {
        const k = { told: 0, shown: [], alerts: [] };
        const coded = { 'x-application-error-code': opts.code === undefined ? 'ParentalControl' : opts.code };
        let stubs = null;
        const s = await setup(fixes, {
            hash: opts.hash || '#/movies',
            before: win => {
                stubs = fakeRequests(win, (method, url) => {
                    if (/\/WebClientFixes\//.test(url) || opts.allowed) { return { ok: true, status: 204 }; }
                    return { ok: false, status: 403, headers: opts.code === null ? {} : coded };
                });
                Object.assign(win.ApiClient, { serverAddress: () => opts.server || 'http://srv', serverId: () => 'srv1' });
            }
        });
        const w = s.w;
        w.Events = jellyfinEvents(); // set by jellyfin-web's init, after this script
        const apiclientEvents = jellyfinEvents(); // jellyfin-apiclient's own copy: the same _callbacks
        const router = {
            forcedLogoutMsg: null, msgTimeout: null,
            onForcedLogoutMessageTimeout() { const msg = this.forcedLogoutMsg; this.forcedLogoutMsg = null; if (msg) { k.alerts.push(msg); } },
            showForcedLogoutMessage(msg) {
                this.forcedLogoutMsg = msg;
                if (this.msgTimeout) { w.clearTimeout(this.msgTimeout); }
                this.msgTimeout = w.setTimeout(() => router.onForcedLogoutMessageTimeout.call(opts.boundMessage ? router : w), 100);
            },
            showLocalLogin(serverId) { k.shown.push(serverId); w.setTimeout(() => { w.location.hash = '#/login?serverid=' + serverId; }, 0); },
            onRequestFail(_e, data) {
                if (data.status === 403 && data.errorCode === 'ParentalControl') {
                    k.told++;
                    if (!SIGN_IN_PAGES.includes(w.location.hash.replace(/^#!?/, '').split('?')[0])) {
                        router.showForcedLogoutMessage(ACCESS_RESTRICTED);
                        router.showLocalLogin(this.serverId());
                    }
                }
            }
        };
        w.Emby = { Page: router };
        w.Events.on(w.ApiClient, 'requestfail', router.onRequestFail);
        // jellyfin-apiclient's fetchWithFailover: a refused answer raises requestfail as the promise settles.
        k.apiRequest = path => w.fetch('http://srv' + path, { method: 'POST' }).then(r => {
            if (r.status >= 400) {
                apiclientEvents.trigger(w.ApiClient, 'requestfail', [{ url: 'http://srv' + path, status: r.status, errorCode: r.headers.get('X-Application-Error-Code') }]);
            }
        });
        k.sdkRequest = url => {
            const x = new w.XMLHttpRequest();
            x.open('GET', /^http/.test(url) ? url : 'http://srv' + url);
            if (opts.sdkAnswers) {
                x.addEventListener('loadend', () => {
                    if (x.status === 403) { w.Events.trigger(w.ApiClient, 'requestfail', [{ url, status: 403, errorCode: x.getResponseHeader('X-Application-Error-Code') }]); }
                });
            }
            x.send();
        };
        k.route = () => w.location.hash.replace(/^#!?/, '').split('?')[0];
        k.count = () => appliedCount(w, 'parental-refusal');
        k.details = () => appliedDetails(w, 'parental-refusal');
        return Object.assign(k, s, stubs);
    };
    test('parental-refusal', async check => {
        const k = await refusedKid(['parental-refusal']);
        k.sdkRequest('/Items?ParentId=films&Recursive=true');
        await wait(20);
        await until(() => k.told === 1 && k.route() === '/login');
        check('0.17 parental-refusal: an SDK request refused by the schedule (ParentalControl): told to jellyfin-web, which signs out to the sign-in page', k.told === 1 && k.shown.join() === 'srv1' && k.route() === '/login', `${k.told} ${k.shown} ${k.route()}`);
        check('0.17 parental-refusal: ...the router\'s message function wrapped on the router before it was told', k.w.Emby.Page.__wcfMessage === true);
        await wait(300);
        await until(() => k.alerts.length > 0);
        check('0.17 parental-refusal: ...then jellyfin-web\'s message, through its own function, as its timer fires', k.alerts.join() === ACCESS_RESTRICTED && k.w.Emby.Page.forcedLogoutMsg === null, k.alerts.join());
        check('0.17 parental-refusal: counted twice, saying what', k.count() === 2 && k.details()[0] === 'signed out: the access schedule refused GET /Items' && /message, which it never showed$/.test(k.details()[1]), JSON.stringify(k.details()));
    });
    test('parental-refusal', async check => {
        // The server's address typed in with its port (connectionManager keeps an address with a protocol as it is), and
        // the SDK's request to it (axios: baseURL and the path, as strings).
        const k = await refusedKid(['parental-refusal'], { server: 'http://SRV:80' });
        k.sdkRequest('http://SRV:80/Items?ParentId=films');
        await wait(20);
        await until(() => k.told === 1 && k.route() === '/login');
        check('0.17 parental-refusal: the server\'s address with its default port: still this server\'s refusal, told', k.told === 1 && k.route() === '/login', `${k.told} ${k.route()}`);
    });
    test('parental-refusal', async check => {
        // Switched off: jellyfin-web 12.4 as it is. The SDK's refusal says nothing; the API client's signs out, without the message.
        const k = await refusedKid([]);
        check('0.17 parental-refusal: off: fetch and XMLHttpRequest left alone', k.w.fetch === k.fetchStub && k.w.XMLHttpRequest.prototype.open === k.openStub);
        k.sdkRequest('/Items');
        await wait(400);
        check('0.17 parental-refusal: off: an SDK refusal leaves the page as it is (the bug)', k.told === 0 && k.route() === '/movies');
        await k.apiRequest('/Sessions/Capabilities/Full');
        await wait(400);
        check('0.17 parental-refusal: off: the API client\'s own refusal signs out, with no message (the bug)', k.told === 1 && k.route() === '/login' && k.alerts.length === 0);
    });
    test('parental-refusal', async check => {
        // The API client's own refusal: jellyfin-web told already, so not told again; its message is shown.
        const k = await refusedKid(['parental-refusal']);
        await k.apiRequest('/Sessions/Capabilities/Full');
        await wait(400);
        check('0.17 parental-refusal: the API client\'s own refusal: jellyfin-web signs out by itself, told once', k.told === 1 && k.shown.length === 1 && k.route() === '/login', `${k.told} ${k.shown}`);
        check('0.17 parental-refusal: ...and its message shown, counted once', k.alerts.join() === ACCESS_RESTRICTED && k.count() === 1, `${k.alerts} ${k.count()}`);
    });
    test('parental-refusal', async check => {
        // A page's requests refused together: one sign-out, one message.
        const runs = await Promise.all([refusedKid(['parental-refusal']), refusedKid(['parental-refusal'])]);
        const [sdkOnly, mixed] = runs;
        ['/UserViews', '/Items', '/Users/Me'].forEach(p => sdkOnly.sdkRequest(p));
        ['/UserViews', '/Items'].forEach(p => mixed.sdkRequest(p));
        await mixed.apiRequest('/Sessions/Capabilities/Full');
        await wait(400);
        check('0.17 parental-refusal: three SDK refusals at once: told once, signed out once, one message', sdkOnly.told === 1 && sdkOnly.shown.length === 1 && sdkOnly.alerts.length === 1 && sdkOnly.count() === 2, `${sdkOnly.told} ${sdkOnly.shown.length} ${sdkOnly.alerts.length} ${sdkOnly.count()}`);
        check('0.17 parental-refusal: SDK refusals with the API client\'s own: jellyfin-web\'s telling is the one', mixed.told === 1 && mixed.shown.length === 1 && mixed.alerts.length === 1 && mixed.count() === 1, `${mixed.told} ${mixed.shown.length} ${mixed.alerts.length} ${mixed.count()}`);
    });
    test('parental-refusal', async check => {
        // Nothing to do: another refusal (no code, another code), another server, an accepted request, the sign-in page.
        const runs = await Promise.all([refusedKid(['parental-refusal'], { code: null }), refusedKid(['parental-refusal'], { code: 'Other' }), refusedKid(['parental-refusal']),
            refusedKid(['parental-refusal'], { allowed: true }), refusedKid(['parental-refusal'], { hash: '#/login?serverid=srv1' })]);
        const [plain, other, elsewhere, allowed, signIn] = runs;
        [plain, other, allowed, signIn].forEach(k => k.sdkRequest('/Items'));
        elsewhere.sdkRequest('http://other/Items');
        await wait(400);
        const left = k => k.told === 0 && k.count() === 0 && k.alerts.length === 0;
        check('0.17 parental-refusal: a 403 without ParentalControl, or with another code: left alone', left(plain) && left(other) && plain.route() === '/movies');
        check('0.17 parental-refusal: another server\'s refusal: left alone', left(elsewhere) && elsewhere.route() === '/movies');
        check('0.17 parental-refusal: an accepted request: left alone', left(allowed));
        check('0.17 parental-refusal: on the sign-in page: not told (jellyfin-web ignores it there)', left(signIn) && signIn.route() === '/login');
    });
    test('parental-refusal', async check => {
        // Back on a page after the sign-out (Back, a bookmark): signed out again, once the page's burst is past.
        const k = await refusedKid(['parental-refusal']);
        k.sdkRequest('/Items');
        await wait(400);
        k.w.location.hash = '#/home';
        k.sdkRequest('/Users/Me');
        await wait(20);
        check('0.17 parental-refusal: back on a page at once: the same burst, not told again', k.told === 1 && k.route() === '/home');
        await wait(2000);
        k.sdkRequest('/UserViews');
        await wait(400);
        check('0.17 parental-refusal: ...2 s on: signed out again, with the message', k.told === 2 && k.shown.length === 2 && k.route() === '/login' && k.alerts.length === 2, `${k.told} ${k.shown.length} ${k.route()} ${k.alerts.length}`);
    });
    test('parental-refusal', async check => {
        // A jellyfin-web that answers SDK refusals and shows its message itself: nothing done.
        const k = await refusedKid(['parental-refusal'], { sdkAnswers: true, boundMessage: true });
        k.sdkRequest('/Items');
        await wait(400);
        check('0.17 parental-refusal: a jellyfin-web that answers SDK refusals and shows its message: told once (by itself), nothing done', k.told === 1 && k.shown.length === 1 && k.alerts.join() === ACCESS_RESTRICTED && k.count() === 0, `${k.told} ${k.alerts} ${k.count()}`);
    });
    test('parental-refusal', async check => {
        // Checking: 12.4 (the bug, repaired after jellyfin-web's second), a jellyfin-web that answers both, and one that
        // answers SDK refusals but still never shows its message.
        const runs = await Promise.all([refusedKid('f=&c=parental-refusal'), refusedKid('f=&c=parental-refusal', { sdkAnswers: true, boundMessage: true }),
            refusedKid('f=&c=parental-refusal', { sdkAnswers: true })]);
        const [buggy, fixed, messageOnly] = runs;
        runs.forEach(k => k.sdkRequest('/Items'));
        await wait(500);
        check('0.17 parental-refusal check: jellyfin-web gets a second to answer an SDK refusal itself', buggy.told === 0 && buggy.route() === '/movies' && !checks(buggy.posts).length);
        await wait(1000);
        check('0.17 parental-refusal check: 12.4: the bug (reported once), and repaired: signed out, with the message', checksOf(buggy) === 'parental-refusal:bug' && buggy.told === 1 && buggy.route() === '/login' && buggy.alerts.length === 1 && buggy.count() === 2, `${checks(buggy.posts)} ${buggy.told} ${buggy.alerts.length}`);
        check('0.17 parental-refusal check: a jellyfin-web that answers both: nothing told, nothing done (clean passes come from the server)', !checks(fixed.posts).length && fixed.told === 1 && fixed.alerts.length === 1 && fixed.count() === 0, checksOf(fixed));
        check('0.17 parental-refusal check: one that still never shows its message: the bug, and the message shown', checksOf(messageOnly) === 'parental-refusal:bug' && messageOnly.told === 1 && messageOnly.alerts.length === 1 && messageOnly.count() === 1, `${checks(messageOnly.posts)} ${messageOnly.count()}`);
    });
    test('parental-refusal', async check => {
        const runs = await Promise.all([refusedKid('f=&w=parental-refusal'), refusedKid('f=&w=parental-refusal', { sdkAnswers: true, boundMessage: true })]);
        const [buggy, fixed] = runs;
        runs.forEach(k => k.sdkRequest('/Items'));
        await wait(1500);
        check('0.17 parental-refusal watch: a jellyfin-web without the bug: nothing reported, nothing done, still watching', !fixed.posts.length && modeOf(fixed.w, 'parental-refusal') === 'watch' && fixed.count() === 0 && fixed.told === 1 && fixed.alerts.length === 1);
        check('0.17 parental-refusal watch: 12.4: the bug reported, the fix back on, signed out with the message', checksOf(buggy) === 'parental-refusal:bug' && modeOf(buggy.w, 'parental-refusal') === 'fix' && buggy.told === 1 && buggy.route() === '/login' && buggy.alerts.length === 1, checksOf(buggy));
    });

    // ================================================================ keep-sign-in (jellyfin-web #8905)
    // jellyfin-web's check of the saved sign-in as it starts (connectionManager.js validateAuthentication, through
    // utils/fetch.js ajax): a GET of <server>/System/Info with the SDK's Authorization header; ajax rejects for a status
    // of 400 or more and for a body that isn't JSON, and the check's error handler clears the saved token, whatever the
    // failure. Then the connection manager announces 'connected'.
    const SIGNED_IN = 'MediaBrowser Client="Jellyfin%20Web", Device="Firefox", DeviceId="d1", Version="12.4.0", Token="tok"';
    // A page whose fetch answers from answers, one a try (the last one repeating): { status, headers, body }, 'error' for
    // a network failure, or a function giving the promise (one answered later). waits: the fix's waits asked for (the
    // page's timers of 1 to 30 s); advance() lets the clock run until each has run or been cleared, those they set
    // included. fetch is set before the script, as browsers have it, or after (late: jellyfin-web's polyfill on old TVs).
    async function signInPage(fixes, answers, opts = {}) {
        const tries = [], timers = [];
        const fakeFetch = win => (url, init = {}) => {
            tries.push({ url: String(url), init });
            const a = answers.length > 1 ? answers.shift() : answers[0];
            if (typeof a === 'function') { return a(); }
            if (a === 'error') { return Promise.reject(new win.TypeError('NetworkError when attempting to fetch resource.')); }
            const headers = a.headers || {};
            return Promise.resolve({ status: a.status, ok: a.status >= 200 && a.status < 300, headers: { get: n => headers[n.toLowerCase()] || null },
                json: () => Promise.resolve().then(() => JSON.parse(a.body === undefined ? '{"Id":"s1"}' : a.body)) });
        };
        const s = await setup(fixes, {
            before: win => {
                noteTimers(win, timers, ms => ms >= 1000 && ms <= 30000);
                if (!opts.late) { win.fetch = fakeFetch(win); }
            }
        });
        if (opts.late) { s.w.fetch = fakeFetch(s.w); }
        s.w.Events = jellyfinEvents(); // as jellyfin-web starts
        const manager = { connectToServer() {} };
        const server = { Id: 's1', UserId: 'u1', AccessToken: 'tok' };
        const page = {
            w: s.w, tries, server, manager,
            get waits() { return timers.map(t => t.ms); },
            advance: () => runAll(timers),
            count: () => appliedCount(s.w, 'keep-sign-in'),
            // validateAuthentication as 12.4 has it; outcome() is its result once settled ('kept', 'erased'), null till then
            check(url = 'http://srv/System/Info', init) {
                let outcome = null;
                s.w.fetch(url, init || { headers: { Authorization: SIGNED_IN, accept: 'application/json' }, method: 'GET', credentials: 'same-origin' })
                    .then(r => (r.status < 400 ? r.json() : Promise.reject(r)))
                    .then(() => { outcome = 'kept'; }, () => { server.UserId = null; server.AccessToken = null; outcome = 'erased'; });
                return () => outcome;
            },
            connected: () => s.w.Events.trigger(manager, 'connected', [{ State: 3 }])
        };
        return page;
    }

    test('keep-sign-in', async check => {
        const p = await signInPage(['keep-sign-in'], [{ status: 503 }, { status: 503 }, { status: 200 }]);
        const outcome = p.check();
        await wait(5);
        check('keep-sign-in: a 503 to the check at start-up is held: jellyfin-web hasn\'t heard, the token is still there', p.tries.length === 1 && outcome() === null && p.server.AccessToken === 'tok', `${p.tries.length} ${outcome()}`);
        await p.advance();
        check('keep-sign-in: ...asked again after 1 s and 2 s; the 200 goes to jellyfin-web, which keeps the sign-in', p.tries.length === 3 && outcome() === 'kept' && p.server.AccessToken === 'tok' && p.waits.join() === '1000,2000', `${p.tries.length} ${outcome()} ${p.waits}`);
        check('keep-sign-in: ...the same request each time', p.tries.every(t => t.url === 'http://srv/System/Info' && t.init === p.tries[0].init));
        check('keep-sign-in: ...counted once, saying what failed', p.count() === 1 && /failed \(503\), and the server answered try 3/.test(appliedDetails(p.w, 'keep-sign-in')[0]), appliedDetails(p.w, 'keep-sign-in').join());
        let heard = 0;
        p.w.Events.on(p.manager, 'connected', () => heard++);
        p.connected();
        check('keep-sign-in: ...and the connection manager\'s connected still goes to jellyfin-web\'s listeners', heard === 1);
    });
    test('keep-sign-in', async check => {
        // Switched off, with another fix wrapping fetch: jellyfin-web hears the 503 at once and forgets the sign-in.
        const p = await signInPage(['parental-refusal'], [{ status: 503 }, { status: 200 }]);
        const outcome = p.check();
        await wait(30);
        check('keep-sign-in off: the 503 reaches jellyfin-web, which forgets the sign-in, as 12.4 does', p.tries.length === 1 && outcome() === 'erased' && p.server.AccessToken === null && p.count() === 0, `${p.tries.length} ${outcome()}`);
    });
    test('keep-sign-in', async check => {
        // Network failures (the connection dropping, a proxy closing it), and a healthy server.
        const [p, healthy] = await Promise.all([signInPage(['keep-sign-in'], ['error', 'error', { status: 200 }]), signInPage(['keep-sign-in'], [{ status: 200 }])]);
        const outcome = p.check(), fine = healthy.check();
        await wait(5);
        await Promise.all([p.advance(), healthy.advance()]);
        check('keep-sign-in: network failures are asked again too, and the sign-in kept', p.tries.length === 3 && outcome() === 'kept' && p.waits.join() === '1000,2000' && p.count() === 1 &&
            /NetworkError/.test(appliedDetails(p.w, 'keep-sign-in')[0]), `${p.tries.length} ${outcome()} ${p.waits}`);
        check('keep-sign-in: a server that answers: once, at once, nothing counted', healthy.tries.length === 1 && fine() === 'kept' && !healthy.waits.length && healthy.count() === 0);
    });
    test('keep-sign-in', async check => {
        // The server's own answers go to jellyfin-web as they come: a refused token, any other 4xx, a 200 that isn't JSON.
        const answers = [{ status: 401 }, { status: 403 }, { status: 404 }, { status: 200, body: '<!doctype html><title>Sign in</title>' }];
        const pages = await Promise.all(answers.map(a => signInPage(['keep-sign-in'], [a, { status: 200 }])));
        const outcomes = pages.map(p => p.check());
        await wait(30);
        check('keep-sign-in: 401, 403, another 4xx and a 200 that isn\'t JSON reach jellyfin-web at once, as they came (it forgets the sign-in, as 12.4 does)',
            pages.every((p, i) => p.tries.length === 1 && outcomes[i]() === 'erased' && !p.waits.length && p.count() === 0), pages.map((p, i) => p.tries.length + ':' + outcomes[i]()).join());
    });
    test('keep-sign-in', async check => {
        // Retry-After: Jellyfin's start-up server sends "005"; a date; one shorter than the fix's own wait; one past 90 s.
        const soon = new Date(Date.now() + 10000).toUTCString();
        const [secs, date, short, past] = await Promise.all([
            signInPage(['keep-sign-in'], [{ status: 503, headers: { 'retry-after': '005' } }, { status: 200 }]),
            signInPage(['keep-sign-in'], [{ status: 503, headers: { 'retry-after': soon } }, { status: 200 }]),
            signInPage(['keep-sign-in'], [{ status: 429, headers: { 'retry-after': '0' } }, { status: 200 }]),
            signInPage(['keep-sign-in'], [{ status: 503, headers: { 'retry-after': '120' } }, { status: 200 }])]);
        const outcomes = [secs, date, short, past].map(p => p.check());
        await wait(5);
        await Promise.all([secs, date, short, past].map(p => p.advance()));
        check('keep-sign-in: Retry-After in seconds is waited for', secs.waits.join() === '5000' && outcomes[0]() === 'kept', secs.waits.join());
        check('keep-sign-in: ...and as a date', date.waits.length === 1 && date.waits[0] > 8000 && date.waits[0] <= 10000 && outcomes[1]() === 'kept', date.waits.join());
        check('keep-sign-in: ...one shorter than the fix\'s own wait (a 429) still waits 1 s', short.waits.join() === '1000' && outcomes[2]() === 'kept', short.waits.join());
        check('keep-sign-in: ...one past 90 s: the answer goes to jellyfin-web at once', past.tries.length === 1 && !past.waits.length && outcomes[3]() === 'erased', `${past.tries.length} ${outcomes[3]()}`);
    });
    test('keep-sign-in', async check => {
        // A server that never answers: asked again for up to 90 s, then jellyfin-web gets the last answer, as 12.4 does.
        const p = await signInPage(['keep-sign-in'], [{ status: 502 }]);
        const outcome = p.check();
        await wait(5);
        await p.advance();
        check('keep-sign-in: ...until the next try would come after 90 s: the last 502 goes to jellyfin-web, which forgets the sign-in', outcome() === 'erased' && p.tries.length === 9 &&
            p.waits.join() === '1000,2000,4000,8000,16000,16000,16000,16000' && p.count() === 0, `${outcome()} ${p.tries.length} ${p.waits}`);
        await wait(20);
        check('keep-sign-in: ...and isn\'t asked again', p.tries.length === 9);
    });
    test('keep-sign-in', async check => {
        // The page going (a reload): a failure held or arriving after pagehide never reaches jellyfin-web.
        let abort;
        const [held, inFlight] = await Promise.all([signInPage(['keep-sign-in'], [{ status: 503 }, { status: 200 }]),
            signInPage(['keep-sign-in'], [() => new Promise((resolve, reject) => { abort = reject; })])]);
        const heldOutcome = held.check(), inFlightOutcome = inFlight.check();
        await wait(5);
        [held, inFlight].forEach(p => p.w.dispatchEvent(new p.w.PageTransitionEvent('pagehide', { persisted: false })));
        abort(new inFlight.w.TypeError('NetworkError when attempting to fetch resource.')); // Firefox, as a reload aborts it
        await wait(5);
        await Promise.all([held.advance(), inFlight.advance()]);
        check('keep-sign-in: after pagehide, a held 503 isn\'t asked again nor answered: the sign-in stays saved', held.tries.length === 1 && heldOutcome() === null && held.server.AccessToken === 'tok', `${held.tries.length} ${heldOutcome()}`);
        check('keep-sign-in: ...nor a request aborted as the page goes', inFlight.tries.length === 1 && inFlightOutcome() === null && inFlight.server.AccessToken === 'tok' && !inFlight.waits.length, `${inFlight.tries.length} ${inFlightOutcome()}`);
        // Back from the back-forward cache, it asks again at once.
        held.w.dispatchEvent(new held.w.PageTransitionEvent('pageshow', { persisted: true }));
        await wait(20);
        check('keep-sign-in: ...back from the back-forward cache (pageshow, persisted), asked again at once and answered', held.tries.length === 2 && heldOutcome() === 'kept', `${held.tries.length} ${heldOutcome()}`);
    });
    test('keep-sign-in', async check => {
        // Only that check: once jellyfin-web is connected, other /System/Info requests (the dashboard's,
        // apiClient.getSystemInfo) are its own; before it, requests without a saved token, other paths, other methods.
        const p = await signInPage(['keep-sign-in'], [{ status: 503 }]);
        const init = auth => ({ headers: { Authorization: auth, accept: 'application/json' }, method: 'GET', credentials: 'same-origin' });
        const others = [p.check('http://srv/System/Info', init(SIGNED_IN.replace('Token="tok"', 'Token=""'))), p.check('http://srv/System/Info/Public'),
            p.check('http://srv/System/Info', Object.assign(init(SIGNED_IN), { method: 'POST' })), p.check('http://srv/System/Info/Storage', init(SIGNED_IN)),
            p.check(new p.w.URL('http://srv/System/Info'), init(SIGNED_IN))];
        await wait(20);
        check('keep-sign-in: before connected, a check without a token, /System/Info/Public, a POST, another path and a URL object go as they are', others.every(o => o() === 'erased') && p.tries.length === 5 && !p.waits.length, others.map(o => o()).join());
        p.w.close();
        const q = await signInPage(['keep-sign-in'], [{ status: 503 }]);
        q.w.Events.trigger({}, 'connected', []); // another object's
        const stillHeld = q.check();
        await wait(5);
        check('keep-sign-in: a connected from another object doesn\'t end it', stillHeld() === null && q.tries.length === 1);
        q.connected();
        const after = q.check('http://srv:8096/System/Info');
        await wait(5);
        check('keep-sign-in: once the connection manager announced connected, /System/Info with the token goes as it is', after() === 'erased' && q.tries.filter(t => t.url === 'http://srv:8096/System/Info').length === 1, after());
    });
    test('keep-sign-in', async check => {
        // jellyfin-web's fetch polyfill (old TVs' Chrome), set after the script: wrapped as it is set, and held all the same.
        const p = await signInPage(['keep-sign-in'], ['error', { status: 200 }], { late: true });
        const outcome = p.check();
        await wait(5);
        await p.advance();
        check('keep-sign-in: fetch set after the script (the polyfill): the failure held, asked again, the sign-in kept', p.tries.length === 2 && outcome() === 'kept' && p.count() === 1, `${p.tries.length} ${outcome()}`);
    });
    // A run that stops before its end (a block awaiting what never comes, with no timer left to wait for) would exit 0
    // with no summary: build.sh fails that too, but this says which blocks were still running, and a run by hand exits 1.
    const mine = tests.filter((t, i) => parts.mine(i));
    const unfinished = new Set(mine.map(t => t.name));
    process.on('beforeExit', () => {
        fail++;
        console.log('FAIL the run reaches its end: it stopped in ' + [...unfinished].join(', '));
        console.log(`\n${pass} passed, ${fail} failed`);
        process.exit(1);
    });
    // A promise rejected with nothing to catch it (a throw in a callback of the script's, a fake's or a test's) is a
    // failed check, and the run goes on: Node would end the run there, with the checks after it never run. A test of an
    // older script (WCF_SCRIPT) meets these most.
    process.on('unhandledRejection', e => {
        fail++;
        console.log('FAIL a promise rejected with nothing to catch it: ' + String((e && e.stack) || e).replace(/\n/g, '\\n'));
    });
    // Started one at a time, with the timers due let run between them: on real time (VCLOCK_OFF=1) building every
    // block's first window takes seconds, and no timer of a block started early would fire until the last one had begun.
    const running = [];
    for (const t of mine) {
        const windows = [];
        running.push(opened.run(windows, () => t.fn(checker(t.name))).catch(e => {
            fail++;
            console.log('FAIL [' + t.name + '] threw: ' + ((e && e.stack) || e));
        }).finally(() => { unfinished.delete(t.name); windows.forEach(w => w.close()); }));
        await new Promise(r => setImmediate(r));
    }
    await Promise.all(running);
    await new Promise(r => setImmediate(r)); // a rejection the last block's last steps left is counted too
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
