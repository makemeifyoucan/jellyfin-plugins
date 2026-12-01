'use strict';
// Web Client Fixes: device script tests in jsdom.
//   npm ci (once, at the repository root), then: node tests/js/fixes.test.js
// (or point NODE_PATH at any node_modules folder that has jsdom)
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const SCRIPT = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.WebClientFixes/Web/fixes.js'), 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL ' + name + (detail !== undefined ? ' ' + detail : '')); }
}

// jellyfin-web's Events (src/utils/events.ts): listeners in obj._callbacks[type], called in a plain loop.
function jellyfinEvents() {
    const getCb = (obj, type) => { obj._callbacks = obj._callbacks || {}; return (obj._callbacks[type] = obj._callbacks[type] || []); };
    return {
        on(obj, type, fn) { getCb(obj, type).push(fn); },
        off(obj, type, fn) { const c = getCb(obj, type); const i = c.indexOf(fn); if (i >= 0) { c.splice(i, 1); } },
        trigger(obj, type, args = []) { const a = [{ type }, ...args]; getCb(obj, type).slice(0).forEach(fn => fn.apply(obj, a)); }
    };
}

// A minimal Web Audio context: the prototype method is what jellyfin-web (and DogEar's voice boost) call.
function webAudio(w) {
    class Ctx {
        constructor() { this.state = 'running'; this.resumes = 0; }
        createMediaElementSource(el) { return { el, connect() {} }; }
        resume() { this.resumes++; this.state = 'running'; return Promise.resolve(); }
    }
    w.AudioContext = Ctx;
    return Ctx;
}

async function setup(fixes, opts = {}) {
    const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'http://srv/web/index.html' + (opts.hash || '#/home'), runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
    const posts = [];
    w.console.info = () => {};
    w.console.error = () => {};
    if (opts.audio !== false) { webAudio(w); }
    if (opts.apiClient !== false) {
        w.ApiClient = {
            accessToken: () => 'token', getUrl: p => 'http://srv/' + p,
            ajax(req) { posts.push({ url: req.url, body: JSON.parse(req.data) }); return Promise.resolve(); }
        };
    }
    if (opts.before) { opts.before(w); }
    // The injected tag, as the plugin writes it (outside-only: not run by jsdom; the code is evaluated below).
    const tag = w.document.createElement('script');
    tag.setAttribute('src', '../WebClientFixes/fixes.js?v=1.0.0.0&f=' + fixes.join(','));
    w.document.head.appendChild(tag);
    w.eval(SCRIPT);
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
    const audioPlayer = { name: 'Html Audio Player', id: 'htmlaudioplayer', isLocalPlayer: true };
    return {
        plays: [], swallowed: 0, _loaded: false,
        _currentPlayer: audioPlayer,
        currentItem(p) { return p === audioPlayer && this._loaded ? { Id: 'x' } : null; },
        play(o) {
            if (this._currentPlayer && !this.currentItem(this._currentPlayer)) { this.swallowed++; return Promise.resolve(); }
            this.plays.push(o);
            this._currentPlayer = audioPlayer;
            this._loaded = true;
            return Promise.resolve();
        }
    };
}

(async () => {
    // ================================================================ nothing switched on: nothing touched
    {
        const before = jellyfinEvents();
        const origTrigger = before.trigger;
        const { w } = await setup([], { before: win => { win.Events = before; } });
        const proto = w.AudioContext.prototype.createMediaElementSource;
        await wait(500);
        check('off: Events left alone', w.Events.trigger === origTrigger);
        check('off: Web Audio left alone', w.AudioContext.prototype.createMediaElementSource === proto && !w.AudioContext.prototype.__wcfHooked);
        check('off: API for other plugins still there', typeof w.__webClientFixes.wakeAudio === 'function' && w.__webClientFixes.wakeAudio('x') === false);
        w.close();
    }

    // ================================================================ stale-player (#8900)
    {
        const pm = buggyPm();
        const { w, posts } = await setup(['stale-player'], { before: win => { win.NavigationHelper = { playbackManager: pm }; } });
        await wait(300);
        pm.play({ ids: ['a'] });
        check('stale: leftover cleared before play, so it plays', pm.plays.length === 1 && pm.swallowed === 0);
        check('stale: counted', w.__webClientFixes.applied['stale-player'] === 1 && /before play \(Html Audio Player\)/.test(w.__webClientFixes.log[0].detail));
        await wait(50);
        check('stale: reported to the server', posts.length === 1 && posts[0].url === 'http://srv/WebClientFixes/Applied' && posts[0].body.Fix === 'stale-player');
        pm._loaded = false; // leftover again
        pm.play({ ids: ['b'] });
        await wait(50);
        check('stale: second repair within a minute not reported again', pm.plays.length === 2 && w.__webClientFixes.applied['stale-player'] === 2 && posts.length === 1);
        w.close();
    }
    {
        const pm = buggyPm();
        const { w } = await setup(['stale-player']);
        await wait(700);
        w.NavigationHelper = { playbackManager: pm }; // the app's native plugins load after this script
        await wait(4600);
        check('stale: playbackManager handed out later is found; leftover cleared when idle', pm._currentPlayer === null && w.__webClientFixes.applied['stale-player'] === 1);
        w.close();
    }
    {
        const pm = buggyPm();
        pm._loaded = true;
        const { w } = await setup(['stale-player'], { before: win => { win.NavigationHelper = { playbackManager: pm }; } });
        await wait(4600);
        check('stale: a player with something loaded is left alone', pm._currentPlayer !== null && !w.__webClientFixes.applied['stale-player']);
        w.close();
    }
    {
        const pm = buggyPm();
        const { w } = await setup(['stale-player'], { before: win => { win.NavigationHelper = { playbackManager: pm }; } });
        addMedia(w, 'audio');
        await wait(4600);
        check('stale: not cleared while an element has media loaded', pm._currentPlayer !== null);
        w.close();
    }
    {
        const pm = buggyPm();
        const play = pm.play;
        const { w } = await setup(['wake-audio'], { before: win => { win.NavigationHelper = { playbackManager: pm }; } });
        await wait(500);
        check('stale switched off: playbackManager untouched', pm.play === play && pm._currentPlayer !== null);
        w.close();
    }

    // ================================================================ nowplaying-stop
    const stopSetup = async (hash, opts = {}) => {
        const events = jellyfinEvents();
        let backs = 0;
        const env = await setup(['nowplaying-stop'], { hash, before: win => { if (!opts.lateEvents) { win.Events = events; } win.Emby = { Page: { back() { backs++; return Promise.resolve(); } } }; } });
        if (opts.lateEvents) { await wait(600); env.w.Events = events; }
        await wait(300);
        return Object.assign(env, { events, backs: () => backs });
    };
    {
        const s = await stopSetup('#/queue');
        const player = {}, ran = [];
        s.events.on(player, 'playbackstop', () => ran.push('bar'));
        // like remotecontrol.js in the phone layout: fails before its appRouter.back()
        s.events.on(player, 'playbackstop', (e, state) => { ran.push('nowplaying'); if (!state.NextMediaType) { const item = undefined; return item.Type; } });
        s.events.on(player, 'playbackstop', () => ran.push('after'));
        let threw = false;
        try { s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]); } catch (e) { threw = true; }
        check('stop: a failing listener no longer stops the rest (or playbackManager\'s clean-up)', !threw && ran.join(',') === 'bar,nowplaying,after', ran.join(','));
        check('stop: Now Playing closed as it meant to', s.backs() === 1);
        check('stop: counted and noted', s.w.__webClientFixes.applied['nowplaying-stop'] === 1 && /closed Now Playing/.test(s.w.__webClientFixes.log[0].detail));
        await wait(50);
        check('stop: reported', s.posts.some(p => p.body.Fix === 'nowplaying-stop'));
        check('stop: Audiobooks (now DogEar) from before 1.8 sees the guard and stands down', s.w.Events.trigger.__abpGuarded === true);
        s.w.close();
    }
    {
        const s = await stopSetup('#/queue');
        const player = {};
        s.events.on(player, 'playbackstop', () => { s.w.Emby.Page.back(); }); // a listener already went back
        s.events.on(player, 'playbackstop', () => { throw new Error('x'); });
        s.events.trigger(player, 'playbackstop', [{}]);
        check('stop: no second back when a listener already went back', s.backs() === 1);
        s.w.close();
    }
    {
        const s = await stopSetup('#/queue');
        const player = {};
        s.events.on(player, 'playbackstop', () => { throw new Error('x'); });
        s.events.trigger(player, 'playbackstop', [{ NextMediaType: 'Audio' }]);
        check('stop: next item coming: stays on Now Playing', s.backs() === 0);
        s.w.close();
    }
    {
        const s = await stopSetup('#/home');
        const player = {};
        s.events.on(player, 'playbackstop', () => { throw new Error('x'); });
        s.events.trigger(player, 'playbackstop', [{}]);
        check('stop: away from Now Playing: no back', s.backs() === 0 && s.w.__webClientFixes.applied['nowplaying-stop'] === 1);
        s.w.close();
    }
    {
        const s = await stopSetup('#/queue', { lateEvents: true });
        const player = {};
        s.events.on(player, 'timeupdate', () => { throw new Error('x'); });
        let otherThrew = false;
        try { s.events.trigger(player, 'timeupdate'); } catch (e) { otherThrew = true; }
        check('stop: Events set after this script are guarded too; other events dispatched as Jellyfin does', s.w.Events.trigger.__wcfGuarded && otherThrew);
        const okPlayer = {}, seen = [];
        s.events.on(okPlayer, 'playbackstop', (e, st) => seen.push(e.type + ':' + st.x));
        s.events.trigger(okPlayer, 'playbackstop', [{ x: 1 }]);
        s.events.trigger({}, 'playbackstop', []);
        check('stop: normal stops unchanged (same arguments), no back, nothing counted', seen.join() === 'playbackstop:1' && s.backs() === 0 && !s.w.__webClientFixes.applied['nowplaying-stop']);
        s.w.close();
    }

    // ================================================================ wake-audio
    {
        const { w, posts } = await setup(['wake-audio']);
        const a = addMedia(w, 'audio');
        const ctx = new w.AudioContext(); // what jellyfin-web's player does with normalization on
        ctx.createMediaElementSource(a);
        ctx.state = 'suspended';
        a.dispatchEvent(new w.Event('play')); // media events don't bubble: caught in the capture phase
        await wait(20);
        check('wake: woken when media plays', ctx.state === 'running' && ctx.resumes === 1);
        check('wake: counted and reported', w.__webClientFixes.applied['wake-audio'] === 1 && /play \(was suspended\)/.test(w.__webClientFixes.log[0].detail) && posts.some(p => p.body.Fix === 'wake-audio'));
        ctx.state = 'suspended'; // Android takes it again while playing
        await wait(3500);
        check('wake: woken while playing (checked every second, at most every 3 s)', ctx.state === 'running' && ctx.resumes === 2);
        a.__paused = true;
        ctx.state = 'suspended';
        await wait(3500);
        check('wake: left asleep while nothing plays', ctx.state === 'suspended');
        check('wake: other plugins can ask (DogEar before starting a book)', w.__webClientFixes.wakeAudio('play pressed') === true && ctx.state === 'running');
        check('wake: context states for diagnostics', w.__webClientFixes.contextStates() === 'running');
        w.close();
    }
    {
        const { w } = await setup(['wake-audio']);
        const a = addMedia(w, 'audio');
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
        w.close();
    }
    {
        // Another plugin wrapping the same method after this one (DogEar's voice boost): both run, its result returned.
        const { w } = await setup(['wake-audio']);
        const inner = w.AudioContext.prototype.createMediaElementSource;
        w.AudioContext.prototype.createMediaElementSource = function (el) { const s = inner.call(this, el); s.boosted = true; return s; };
        const a = addMedia(w, 'audio');
        const ctx = new w.AudioContext();
        const src = ctx.createMediaElementSource(a);
        ctx.state = 'suspended';
        check('wake: works under another wrapper', src.boosted === true && w.__webClientFixes.wakeAudio('x') === true);
        w.close();
    }
    {
        // ...and before it: a wrapper installed earlier keeps working too.
        const { w } = await setup(['wake-audio'], {
            before: win => {
                const inner = win.AudioContext.prototype.createMediaElementSource;
                win.AudioContext.prototype.createMediaElementSource = function (el) { const s = inner.call(this, el); s.boosted = true; return s; };
            }
        });
        const ctx = new w.AudioContext();
        const src = ctx.createMediaElementSource(addMedia(w, 'audio'));
        check('wake: works over an earlier wrapper', src.boosted === true && w.__webClientFixes.contextStates() === 'running');
        w.close();
    }
    {
        // Reports wait for the sign-in.
        const { w, posts } = await setup(['wake-audio'], { apiClient: false });
        const ctx = new w.AudioContext();
        ctx.createMediaElementSource(addMedia(w, 'audio'));
        ctx.state = 'suspended';
        w.__webClientFixes.wakeAudio('x');
        await wait(50);
        check('report: none before Jellyfin has signed in', posts.length === 0 && w.__webClientFixes.applied['wake-audio'] === 1);
        const later = [];
        w.ApiClient = { accessToken: () => 't', getUrl: p => p, ajax(r) { later.push(JSON.parse(r.data)); return Promise.resolve(); } };
        await wait(2200);
        check('report: sent once signed in', later.length === 1 && later[0].Fix === 'wake-audio' && /x \(was suspended\)/.test(later[0].Detail));
        w.close();
    }

    // ================================================================ native-subtitles (#6728, #8621)
    const UA = {
        chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
        edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 Edg/157.0.0.0',
        firefox: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:150.0) Gecko/20100101 Firefox/150.0',
        safari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15',
        android: 'Mozilla/5.0 (Linux; Android 16; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36',
        webview: 'Mozilla/5.0 (Linux; Android 16; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.0.0 Mobile Safari/537.36',
        webos: 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Safari/537.36'
    };
    const KEY = 'u1-localplayersubtitleappearance3';
    const subsSetup = async (ua, fixes = ['native-subtitles']) => {
        const env = await setup(fixes, { before: win => { Object.defineProperty(win.navigator, 'userAgent', { get: () => ua, configurable: true }); } });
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
    {
        const s = await subsSetup(UA.chrome);
        s.w.localStorage.setItem(KEY, JSON.stringify({ subtitleStyling: 'Auto', textSize: 'larger', verticalPosition: -4 }));
        check('subs: outside the player Auto stays Auto', s.styling() === 'Auto' && !s.w.__webClientFixes.applied['native-subtitles']);
        const player = s.openPlayer();
        const during = JSON.parse(s.read());
        check('subs: in the player Auto reads as Custom on desktop Chrome, other settings kept', during.subtitleStyling === 'Custom' && during.textSize === 'larger' && during.verticalPosition === -4);
        s.read(); s.read();
        check('subs: counted once per video', s.w.__webClientFixes.applied['native-subtitles'] === 1 && /Auto: Jellyfin's subtitle element \(Chrome 157\)/.test(s.w.__webClientFixes.log[0].detail));
        await wait(50);
        check('subs: reported', s.posts.some(p => p.body.Fix === 'native-subtitles'));
        check('subs: the stored setting is never changed', JSON.parse(s.w.localStorage[KEY]).subtitleStyling === 'Auto');
        player.remove();
        check('subs: player closed: Auto again', s.styling() === 'Auto');
        s.openPlayer();
        s.read();
        check('subs: a new video counts again', s.w.__webClientFixes.applied['native-subtitles'] === 2);
        s.w.close();
    }
    {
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
        s.w.close();
    }
    {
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
        s.w.close();
    }
    {
        const s = await subsSetup(UA.edge);
        s.openPlayer();
        check('subs: Edge (Chromium) switched too', s.styling() === 'Custom' && /\(Edge 157\)/.test(s.w.__webClientFixes.log[0].detail));
        s.w.close();
    }
    for (const name of ['firefox', 'safari', 'android', 'webview', 'webos']) {
        const s = await subsSetup(UA[name]);
        s.openPlayer();
        check('subs: ' + name + ' not switched (Jellyfin picks there already, or not affected)', s.styling() === 'Auto' && !s.w.__webClientFixes.applied['native-subtitles']);
        s.w.close();
    }
    {
        const s = await subsSetup(UA.chrome, ['wake-audio']);
        s.openPlayer();
        check('subs switched off: localStorage untouched', !s.w.Storage.prototype.getItem.__wcfSubtitles && s.read() === null);
        s.w.close();
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
