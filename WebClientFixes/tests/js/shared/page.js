// ================================================================ shared: the page (setup), events, media, requests
'use strict';
const { JSDOM } = require('jsdom');
const { opened, SCRIPT } = require('./run');
const { currentPm, htmlAudioPlayer } = require('./players');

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

// jellyfin-web's viewManager (dispatchViewEvent): a view event from a view, bubbling (viewbeforehide cancelable). more: of its detail.
const viewEvent = (view, name, more) => view.dispatchEvent(new view.ownerDocument.defaultView.CustomEvent(name, { detail: Object.assign({ type: view.getAttribute('data-type'), properties: [] }, more), bubbles: true, cancelable: name === 'viewbeforehide' }));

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
            accessToken: () => 'token', getCurrentUserId: () => 'user', getUrl: (p, query) => 'http://srv/' + p + (query ? '?' + new URLSearchParams(query) : ''),
            getCurrentUser: () => Promise.resolve({ Configuration: { EnableNextEpisodeAutoPlay: true } }),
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
    // (with a v the address has no ?v=, as on a page sent while Jellyfin starts)
    if (opts.data) {
        tag.setAttribute('src', '../WebClientFixes/fixes.js' + ('v' in opts.data ? '' : '?v=0.14.0.0'));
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

// An XMLHttpRequest answered by hand, once, with done(status, text); aborted, it is never answered and its fail() is
// called, which the test sets. A class per page: the script wraps its open().
const handAnsweredXhr = () => class XMLHttpRequest {
    constructor() { this.on = {}; this.status = 0; this.readyState = 1; }
    open(method, url) { this.url = url; }
    addEventListener(type, fn) { (this.on[type] = this.on[type] || []).push(fn); }
    get responseText() { return this.text; }
    abort() { this.aborted = true; this.fail(); }
    done(status, text) { if (this.aborted) { return; } this.readyState = 4; this.status = status; this.text = text; ['load', 'loadend'].forEach(t => (this.on[t] || []).forEach(fn => fn.call(this))); }
};

// The page hidden, or shown.
function hidePage(w, hidden) {
    Object.defineProperty(w.document, 'hidden', { value: hidden, configurable: true });
    w.document.dispatchEvent(new w.Event('visibilitychange'));
}

module.exports = { UA, hidePage, jellyfinEvents, viewEvent, setup, addMedia, buggyPm, fakeRequests, xhrFetch, handAnsweredXhr };
