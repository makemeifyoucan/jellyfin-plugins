'use strict';
// DogEar's audio player inside jellyfin-web (Web/player.js) on its own, in jsdom: a browser's media element and
// jellyfin-web's playbackManager are faked by fake-jellyfin.js.
// npm ci (once, at the repository root), then: node tests/js/player.test.js
// First, before jsdom: every timer, Date.now and performance.now of the run, the windows' included, run on a virtual
// clock (virtual-clock.js says how; VCLOCK_OFF=1 runs on real time). setup()'s own clock (t.clock) still holds its
// window's Date.now and performance.now, and the timers of a second or more.
const virtualClock = require('../../../tools/virtual-clock');
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const { installFakeMedia, makePlaybackManager, makeDeps, makeEvents, eventsOf } = require('../../../tools/fake-jellyfin');
const { takesAny } = require('../../../tools/fake-jellyfin-streams');
const { checks } = require('../../../tools/checks');
const { ownPlayers, leftEmpty, playsSong } = require('./own-players');

// DOGEAR_WEB=<folder>: the scripts of another version, to see a new test fail on the code before its fix.
const SRC = fs.readFileSync(path.join(process.env.DOGEAR_WEB || path.join(__dirname, '../../Jellyfin.Plugin.DogEar/Web'), 'player.js'), 'utf8');
const TICKS = 10000000;
const MIN = 60 * TICKS;
const S = TICKS;

// A passing check is progress for the clock (tools/checks.js says why).
const { check, run } = checks({ onPass: () => virtualClock.progress() });
// Lets queued media events and the fake server's round trips run: each turn is one setTimeout(0).
const turns = async (n = 40) => { for (let i = 0; i < n; i++) { await new Promise(r => setTimeout(r, 0)); } };
// Jellyfin's own audio player fades a song out before another player's item, or a Stop (0.6 s): past it.
const faded = async () => { await new Promise(r => setTimeout(r, 700)); await turns(); };
const near = (a, b, tolerance = 10) => typeof a === 'number' && Math.abs(a - b) <= tolerance;
const last = list => list[list.length - 1];
// The player's log lines of one event (DogEar's diagnostics).
const logged = (t, event) => t.rec.logs.filter(l => l.event === 'player ' + event);

function book(id, minutes, extra) {
    return Object.assign({ Id: id, Name: 'File ' + id, Type: 'AudioBook', MediaType: 'Audio', ServerId: 'srv1', RunTimeTicks: minutes * MIN, Container: 'm4b', AudioCodec: 'aac' }, extra || {});
}
// A song: Jellyfin's own player's item.
const song = id => ({ Id: id, Name: 'Song ' + id, Type: 'Audio', MediaType: 'Audio', ServerId: 'srv1' });
const isStatic = url => /[?&]Static=true/.test(url);
const idOf = url => (/\/Audio\/([^/]+)\//i.exec(url) || [])[1];
// A remote source's own site (another origin than the page's, http://srv): give it to an IsRemote item's Path.
const REMOTE_SITE = 'https://books.example.com/';

// A Chromium-like profile, as jellyfin-web's browserDeviceProfile builds it (the parts that matter here).
function browserProfile() {
    const audio = c => ({ Container: c, Type: 'Audio' });
    return {
        MaxStreamingBitrate: 120000000, MaxStaticBitrate: 100000000, MusicStreamingTranscodingBitrate: 384000,
        DirectPlayProfiles: [
            { Container: 'webm', Type: 'Video', VideoCodec: 'vp8,vp9,av1', AudioCodec: 'vorbis,opus' },
            { Container: 'mp4,m4v', Type: 'Video', VideoCodec: 'h264,vp9,av1', AudioCodec: 'aac,mp3,opus,flac' },
            audio('opus'), { Container: 'webm', AudioCodec: 'opus', Type: 'Audio' }, audio('mp3'), audio('aac'),
            { Container: 'm4a', AudioCodec: 'aac', Type: 'Audio' }, { Container: 'm4b', AudioCodec: 'aac', Type: 'Audio' },
            audio('flac'), audio('webma'), audio('wav'), audio('ogg')
        ],
        TranscodingProfiles: [
            { Container: 'mp4', Type: 'Audio', AudioCodec: 'aac', Context: 'Streaming', Protocol: 'hls', MaxAudioChannels: '2', MinSegments: '1', BreakOnNonKeyFrames: true },
            { Container: 'aac', Type: 'Audio', AudioCodec: 'aac', Context: 'Streaming', Protocol: 'http', MaxAudioChannels: '2' },
            { Container: 'mp3', Type: 'Audio', AudioCodec: 'mp3', Context: 'Streaming', Protocol: 'http', MaxAudioChannels: '2' },
            { Container: 'opus', Type: 'Audio', AudioCodec: 'opus', Context: 'Static', Protocol: 'http', MaxAudioChannels: '2' },
            { Container: 'mp3', Type: 'Audio', AudioCodec: 'mp3', Context: 'Static', Protocol: 'http', MaxAudioChannels: '2' },
            { Container: 'mp4', Type: 'Video', AudioCodec: 'aac,opus', VideoCodec: 'h264', Context: 'Streaming', Protocol: 'hls', MaxAudioChannels: '2' },
            { Container: 'ts', Type: 'Video', AudioCodec: 'aac,mp3', VideoCodec: 'h264', Context: 'Streaming', Protocol: 'hls', MaxAudioChannels: '2' }
        ],
        ContainerProfiles: [], CodecProfiles: [{ Type: 'Video', Codec: 'h264', Conditions: [] }],
        SubtitleProfiles: [{ Format: 'vtt', Method: 'External' }]
    };
}
// The desktop app's profile, made for its mpv player: every audio file plays as it is.
function desktopProfile() {
    return {
        MaxStreamingBitrate: 120000000, MaxStaticBitrate: 100000000, MusicStreamingTranscodingBitrate: 1280000,
        DirectPlayProfiles: [{ Type: 'Video' }, { Type: 'Audio' }, { Type: 'Photo' }],
        TranscodingProfiles: [
            { Type: 'Video', Container: 'ts', AudioCodec: 'aac,mp3,ac3,opus,flac', VideoCodec: 'h264,hevc', Context: 'Streaming', Protocol: 'hls', MaxAudioChannels: '6' },
            { Type: 'Audio' }
        ],
        ContainerProfiles: [], CodecProfiles: [], SubtitleProfiles: [{ Format: 'srt', Method: 'External' }]
    };
}
// What an element answers to canPlayType: Qt's official builds (no AAC), or a browser with it.
const QT_NO_AAC = ['audio/mpeg', 'audio/flac', 'audio/wav', 'audio/mp4; codecs="flac"', 'audio/mp4; codecs="opus"',
    'audio/ogg; codecs="opus"', 'audio/ogg; codecs="vorbis"', 'audio/webm; codecs="opus"'];
const WITH_AAC = QT_NO_AAC.concat(['audio/mp4; codecs="mp4a.40.2"', 'audio/mp4; codecs="mp4a.6B"', 'audio/aac']);
const MATROSKA = ['mp4a.40.2', 'mp4a.6B', 'flac', 'opus', 'vorbis'].map(c => 'audio/x-matroska; codecs="' + c + '"'); // Chromium's
function answerCanPlayType(w, types) {
    w.HTMLMediaElement.prototype.canPlayType = type => (types.includes(type) ? 'probably' : '');
}

// How Jellyfin plays a file for a player with a profile: as it is, remuxed (into MPEG-TS, which no audio element plays)
// or converted (StreamBuilder.cs v12.4 lines 2304-2337), the remux only where the player supports it (playbackmanager.js
// v12.4 lines 489-494, MediaInfoHelper.cs v12.4 line 234, StreamBuilder.cs line 485).
function serverPlays(player, profile, container, codec) {
    const audio = profile.DirectPlayProfiles.filter(x => x.Type === 'Audio');
    if (audio.some(x => takesAny(x.Container, container) && takesAny(x.AudioCodec, codec))) { return 'as it is'; }
    const remux = !player.supportsPlayMethod || player.supportsPlayMethod('DirectStream');
    return remux && audio.some(x => x.AudioCodec === codec || x.Container === codec) ? 'remuxed' : 'converted';
}

// A jellyfin-web page with player.js registered as pluginManager does it, and playbackManager attached.
// o: items (id → item: file lengths default to RunTimeTicks; transcodes have no known length), durationOf(url, id)
// (seconds, null: unknown until media.metadata), profile, settings, features, userAgent, android (the app's
// NativeInterface on the page), own (Jellyfin's own players beside DogEar's: own-players.js), pm (playbackManager
// options), beforeLoad(w), declines (DogEar doesn't take a break of the stream, so it is jellyfin-web's, as in a SyncPlay
// group). t.clock(ms) moves Date.now on and runs the timers of a second or more that fall due (shorter
// ones run as usual).
async function setup(o = {}) {
    const { w, errors } = newPage();
    if (o.userAgent) {
        Object.defineProperty(w.navigator, 'userAgent', { value: o.userAgent, configurable: true });
    }
    const media = installFakeMedia(w);
    const items = o.items || {};
    media.durations = url => {
        const id = idOf(url);
        if (o.durationOf) {
            const d = o.durationOf(url, id);
            if (d !== undefined) {
                return d === null ? undefined : d;
            }
        }
        return isStatic(url) ? (items[id] ? items[id].RunTimeTicks / TICKS : 1800) : Infinity;
    };
    answerCanPlayType(w, WITH_AAC);
    const rec = { rateChosen: [], ended: [], logs: [], ready: [], rewindAsked: [], seeked: [], sought: [], lost: [], ends: [], declines: !!o.declines };
    const hub = w.__dogearPlayer = {
        // DogEar asks for the break (rec.declines: it doesn't). ended: the file is at its end, and its server answers at once
        // (rec.away: it doesn't, until the test's own hub.askAgain).
        streamLost: ({ left, ended }) => {
            (ended ? rec.ends : rec.lost).push(left);
            if (ended && !rec.away && !rec.declines) { hub.askAgain(); }
            return !rec.declines;
        },
        rateChosen: r => rec.rateChosen.push(r),
        ended: info => rec.ended.push(info),
        seeked: info => rec.seeked.push(info),
        sought: ticks => rec.sought.push(ticks),
        log: (event, data) => rec.logs.push({ event, data }),
        ready: p => rec.ready.push(p),
        // DogEar's smart rewind settings: 3 s after 5 s away, 10 s after a minute
        rewindSeconds: away => { rec.rewindAsked.push(away); return away >= 60000 ? 10 : away >= 5000 ? 3 : 0; }
    };
    let now = 1700000000000;
    const started = now;
    w.Date.now = () => now;
    w.performance.now = () => now - started; // the page's running time moves with the fake clock too (hub.clock reads both)
    // Timers of a second or more wait for the fake clock (t.clock), so no test waits for them.
    const held = [];
    const realSetTimeout = w.setTimeout, realClearTimeout = w.clearTimeout;
    w.setTimeout = function (fn, ms, ...args) {
        if (ms >= 1000) {
            const h = { due: now + ms, fn: () => fn(...args) };
            held.push(h);
            return h;
        }
        return realSetTimeout.call(w, fn, ms, ...args);
    };
    w.clearTimeout = function (h) {
        const i = held.indexOf(h);
        if (i >= 0) {
            held.splice(i, 1);
        } else {
            realClearTimeout.call(w, h);
        }
    };
    const clock = ms => {
        const until = now + ms;
        for (;;) {
            held.sort((a, b) => a.due - b.due);
            if (!held.length || held[0].due > until) {
                break;
            }
            const h = held.shift();
            now = Math.max(now, h.due);
            h.fn();
        }
        now = until;
    };
    if (o.android) {
        w.NativeInterface = {}; // the Android app's bridge
    }
    if (o.beforeLoad) {
        o.beforeLoad(w);
    }
    w.eval(SRC);
    const Player = await w.DogEarPlayer();
    const deps = makeDeps(w, null, { profile: 'profile' in o ? o.profile : browserProfile(), settings: o.settings, features: o.features });
    const player = new Player(deps);
    // skips: the fake's fastForward and rewind, which player.js wraps.
    const own = o.own ? ownPlayers(w, deps, media) : null;
    const pm = makePlaybackManager(w, own ? null : player, Object.assign({ errorDelay: 0, skips: true },
        own ? { players: [player, ...own.all] } : null, o.pm));
    deps.playbackManager = pm;
    return {
        w, media, hub, rec, player, own, pm, deps, errors, Player,
        el: () => hub.element(),
        clock,
        later: ms => { now += ms; }, // the clock alone, as for a page the phone froze: its timers run late
        audio: media.audio,
        close: () => w.close()
    };
}
// A page at jellyfin-web's address. errors: what it threw.
function newPage() {
    const errors = [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', e => errors.push(String(e && (e.stack || e.message || e))));
    const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', { url: 'http://srv/web/index.html', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole });
    return { w: dom.window, errors };
}
// The page's XMLHttpRequest, answering a turn later with config(url): { status, body }, or null for a failed request.
// asked: each request's url and headers.
function answerRequests(w, config, asked) {
    w.XMLHttpRequest = function () {
        const xhr = this, headers = {};
        let url = null;
        xhr.open = (method, u) => { url = u; };
        xhr.setRequestHeader = (name, value) => { headers[name] = value; };
        xhr.send = () => setTimeout(() => {
            asked.push({ url, headers });
            const a = config(url);
            if (!a) {
                xhr.onerror();
                return;
            }
            xhr.status = a.status;
            xhr.responseText = a.body;
            xhr.onload();
        }, 0);
    };
}
// A function of player.js's: made in the page (these tests' own come from Node), from source in its text.
const playerJs = fn => typeof fn === 'function' && !(fn instanceof Function) && SRC.includes(Function.prototype.toString.call(fn));
// Events.trigger's chain, followed with an accessor as scripts put wrappers on it and take them off (set it back to a
// function before theirs): ofPlayer(), player.js's functions in it now; most, the most at any moment.
function followTrigger(Events) {
    let value = Events.trigger;
    const layers = [];
    const chain = { most: 0, ofPlayer: () => layers.filter(l => playerJs(l.fn)).length };
    Object.defineProperty(Events, 'trigger', {
        configurable: true, enumerable: true, get: () => value,
        set(fn) {
            const back = layers.map(l => l.found).lastIndexOf(fn);
            if (back >= 0) {
                layers.length = back;
            } else {
                layers.push({ fn, found: value });
            }
            value = fn;
            chain.most = Math.max(chain.most, chain.ofPlayer());
        }
    });
    return chain;
}
// Another script's wrapper on Events.trigger. keepMarks: given the marks of the function it wraps, as Web Client Fixes'
// wrappers are (fixes.js keepMarks: its own enumerable properties holding a plain value).
// Its seen, when set, is called with each event first.
function wrapTrigger(Events, keepMarks) {
    const inner = Events.trigger;
    const wrapper = function () {
        if (wrapper.seen) {
            wrapper.seen.apply(this, arguments);
        }
        return inner.apply(this, arguments);
    };
    if (keepMarks) {
        Object.keys(inner).forEach(key => {
            const d = Object.getOwnPropertyDescriptor(inner, key);
            if ('value' in d && (d.value === null || (typeof d.value !== 'object' && typeof d.value !== 'function'))) {
                Object.defineProperty(wrapper, key, d);
            }
        });
    }
    Events.trigger = wrapper;
    return wrapper;
}
// jellyfin-web's start, as far as its plugins go (index.jsx init and loadPlugins, pluginManager.loadPlugin): player.js
// is on the page first; window.Events is set as jellyfin-web's script runs (its load event comes after); then, a few
// requests later, every name on the plugin list is loaded at once, each from window, made with jellyfin-web's parts and
// registered ('registered' triggered on pluginManager). OtherPlugin stands for the rest (the Android app's are on window
// too). o: config (the server's answer to a request, see answerRequests: config.json without the player by default),
// eventsFirst (window.Events there before player.js runs), wrapFirst (another plugin's wrapper on Events.trigger from the
// moment window.Events is set, as Web Client Fixes puts its own), eventsLate (ms before window.Events is set), wrapAfter ('keepMarks' or 'plain': another plugin's
// wrapper on it once player.js has found window.Events, before the plugins load), depsEvents (the Events object the
// player is made with, window.Events by default), fail (a name whose loading fails). chain: Events.trigger's, followed.
async function startLikeJellyfin(list, o = {}) {
    const { w, errors } = newPage();
    installFakeMedia(w);
    const rec = { logs: [], ready: [], plugins: [] }, asked = [];
    const hub = w.__dogearPlayer = { log: (event, data) => rec.logs.push({ event, data }), ready: p => rec.ready.push(p), plugins: m => rec.plugins.push(m) };
    answerRequests(w, o.config || (() => ({ status: 200, body: '{"plugins":["OtherPlugin"]}' })), asked);
    w.OtherPlugin = () => Promise.resolve(function OtherPlugin() { this.id = 'other'; this.type = 'general'; });
    let Events = o.eventsFirst ? eventsOf(w) : null;
    let chain = Events && followTrigger(Events), beneath = null;
    w.eval(SRC);
    await turns(3);
    if (o.eventsLate) {
        await new Promise(r => setTimeout(r, o.eventsLate)); // jellyfin-web's script added this long after (the Android app)
    }
    if (!Events) {
        Events = eventsOf(w); // as jellyfin-web's script runs (index.jsx init)
        chain = followTrigger(Events);
        if (o.wrapFirst) {
            beneath = wrapTrigger(Events, false);
        }
        const script = w.document.createElement('script');
        w.document.head.appendChild(script);
        script.dispatchEvent(new w.Event('load')); // once it has run
    }
    await turns(3); // jellyfin-web's requests before its plugins (translations, fonts, config.json)
    if (o.wrapAfter) {
        wrapTrigger(Events, o.wrapAfter === 'keepMarks');
    }
    const loads = [], afterRegistered = [], afterAsked = [];
    const pluginManager = {
        plugins: [],
        async loadPlugin(spec) {
            loads.push(spec);
            if (spec === o.fail) {
                throw new Error('no ' + spec);
            }
            const definition = await w[spec];
            const PluginClass = await definition();
            if (spec === 'DogEarPlayer') {
                afterAsked.push(w.Events.trigger);
            }
            const deps = makeDeps(w, null, { profile: browserProfile() });
            deps.events = o.depsEvents || deps.events;
            const plugin = new PluginClass(deps);
            if (this.plugins.some(p => p.id === plugin.id)) {
                return spec;
            }
            this.plugins.push(plugin);
            Events.trigger(this, 'registered', [plugin]);
            afterRegistered.push(Events.trigger);
            return spec;
        }
    };
    await Promise.all(list.map(spec => pluginManager.loadPlugin(spec)));
    await turns(10);
    return { w, hub, rec, Events, chain, pluginManager, loads, afterRegistered, afterAsked, asked, errors, beneath, close: () => w.close() };
}
const reportsOf = (t, kind, itemId) => t.pm.reports.filter(r => r.kind === kind && (!itemId || r.ItemId === itemId));
const lastProgress = t => last(reportsOf(t, 'progress'));
function done(t, name) {
    check(name + ': nothing thrown in the page', t.errors.length === 0, t.errors);
    t.close();
}

run(async () => {
    // ---------------------------------------------------------------- registration
    {
        const t = await setup();
        const p = t.player;
        check('registration: window.DogEarPlayer resolves to the class', typeof t.Player === 'function' && p instanceof t.Player);
        check('registration: name', typeof p.name === 'string' && p.name.length > 0, p.name);
        check('registration: id dogearplayer', p.id === 'dogearplayer');
        check('registration: type mediaplayer', p.type === 'mediaplayer');
        check('registration: priority -0.5 (ahead of Jellyfin\'s audio player, 1, and mpv, 0)', p.priority === -0.5);
        check('registration: a local player', p.isLocalPlayer === true);
        check('registration: asks the server how to stream each file', p.useServerPlaybackInfoForAudio === true);
        const unbound = p.canPlayMediaType;
        check('registration: canPlayMediaType works unbound (createTarget maps it)',
            JSON.stringify(['Audio', 'Video', 'Photo', 'Book'].map(unbound)) === '[true,false,false,false]' && unbound('audio') === true && unbound(undefined) === false);
        check('registration: canPlayItem only for audiobooks', p.canPlayItem({ Type: 'AudioBook' }) === true
            && p.canPlayItem({ Type: 'Audio' }) === false && p.canPlayItem({ Type: 'Episode' }) === false && p.canPlayItem(null) === false);
        check('registration: no audio track choice', p.canSetAudioStreamIndex() === false);
        check('registration: setSubtitleStreamIndex exists', typeof p.setSubtitleStreamIndex === 'function');
        const rates = p.getSupportedPlaybackRates();
        check('registration: playback rates are {name, id}', Array.isArray(rates) && rates.length > 3
            && rates.every(r => typeof r.name === 'string' && typeof r.id === 'number' && r.id > 0) && rates.some(r => r.id === 1), rates);
        check('registration: supports PlaybackRate only', p.supports('PlaybackRate') === true && p.supports('SetAspectRatio') === false);
        check('registration: no trailers, instant mix, shuffle, seekRelative or own playlist',
            ['playTrailers', 'instantMix', 'shuffle', 'seekRelative', 'getPlaylist'].every(k => p[k] === undefined));
        check('registration: idle: currentSrc() null, paused() false, currentTime() 0',
            p.currentSrc() === null && p.paused() === false && p.currentTime() === 0);
        check('registration: idle: volume 100, not muted, no buffered ranges',
            p.getVolume() === 100 && p.isMuted() === false && JSON.stringify(p.getBufferedRanges()) === '[]');
        check('registration: hub.ready gets the player', t.rec.ready.length === 1 && t.rec.ready[0] === p);
        check('registration: hub.player and hub.speeds', t.hub.player === p && Array.isArray(t.hub.speeds) && t.hub.speeds.includes(1));
        check('registration: idle hub: item, position null; no element yet; no seek on its way', t.hub.item() === null && t.hub.position() === null && t.hub.element() === null && t.hub.seeking() === false);
        const first = t.w.DogEarPlayer;
        t.w.eval(SRC);
        check('registration: loading the script again keeps the first', t.w.DogEarPlayer === first);
        done(t, 'registration');
    }

    // ---------------------------------------------------------------- left out of jellyfin-web's plugin list
    for (const list of [['DogEarPlayer', 'OtherPlugin'], ['OtherPlugin', 'DogEarPlayer']]) {
        const t = await startLikeJellyfin(list);
        const name = 'on the list (' + list.join(', ') + ')';
        const players = t.pluginManager.plugins.filter(p => p.id === 'dogearplayer');
        check(name + ': made once, by jellyfin-web', players.length === 1 && t.hub.player === players[0] && t.rec.ready.length === 1
            && JSON.stringify(t.loads) === JSON.stringify(list), t.loads);
        check(name + ': nothing added, config.json not read', t.hub.added === undefined && t.asked.length === 0, t.hub.added);
        check(name + ': Events.trigger wrapped once, the watch\'s wrapper the stop guard\'s once the player is asked for and made',
            playerJs(t.afterAsked[0]) && t.Events.trigger === t.afterAsked[0] && t.Events.trigger.__dogearStop === true && t.chain.most === 1);
        check(name + ': pluginManager handed to DogEar once', t.rec.plugins.length === 1 && t.rec.plugins[0] === t.pluginManager, t.rec.plugins.length);
        const Player = await t.w.DogEarPlayer();
        check(name + ': made again, the one there is the answer', new Player(makeDeps(t.w, null, {})) === t.hub.player && t.rec.ready.length === 1);
        check(name + ': nothing thrown in the page', t.errors.length === 0, t.errors);
        t.close();
    }
    {
        const t = await startLikeJellyfin(['DogEarPlayer', 'OtherPlugin'], { wrapFirst: true });
        check('on the list, another plugin\'s wrapper on Events.trigger first: DogEar\'s one wrapper on top of it, kept once the player is asked for',
            playerJs(t.afterAsked[0]) && t.Events.trigger === t.afterAsked[0] && t.chain.most === 1 && !t.hub.added && t.errors.length === 0, t.errors);
        t.close();
    }
    for (const late of [55000, 65000]) {
        // window.Events looked for a minute (LOOK_FOR_MS; dogear-task-tests-timer-gaps): jellyfin-web's script 55 s
        // late is still seen, 65 s late isn't.
        const t = await startLikeJellyfin(['OtherPlugin'], { eventsLate: late });
        const added = t.pluginManager.plugins.some(p => p.id === 'dogearplayer');
        check(`left out, jellyfin-web's script ${late / 1000} s late: the player ${late < 60000 ? 'adds' : 'no longer adds'} itself`, added === late < 60000 && t.errors.length === 0,
            { loads: t.loads, errors: t.errors });
        t.close();
    }
    {
        const t = await startLikeJellyfin(['DogEarPlayer', 'OtherPlugin'], { eventsLate: 65000 });
        check('on the list, jellyfin-web\'s script 65 s late: pluginManager handed to DogEar once', t.rec.plugins.length === 1 && t.rec.plugins[0] === t.pluginManager && t.errors.length === 0,
            { handed: t.rec.plugins.length, errors: t.errors });
        t.close();
    }
    for (const how of ['', 'eventsFirst', 'wrapFirst']) {
        const t = await startLikeJellyfin(['OtherPlugin'], { [how]: true });
        const name = 'left out' + ({ eventsFirst: ' (window.Events there before player.js)', wrapFirst: ' (another plugin\'s wrapper on Events.trigger first)' }[how] || '');
        const players = t.pluginManager.plugins.filter(p => p.id === 'dogearplayer');
        check(name + ': the player adds itself, loaded the way jellyfin-web loads its own', players.length === 1 && t.hub.player === players[0]
            && t.rec.ready.length === 1 && JSON.stringify(t.loads) === '["OtherPlugin","DogEarPlayer"]', t.loads);
        check(name + ': with jellyfin-web\'s parts', t.hub.deps && typeof t.hub.deps.appHost.getDeviceProfile === 'function' && t.hub.deps.events === t.Events);
        check(name + ': why, for the diagnostics, with config.json read again the way jellyfin-web reads it',
            t.hub.added === 'jellyfin-web\'s plugin list didn\'t name it; config.json read again: 200, doesn\'t name it'
            && JSON.stringify(t.asked) === '[{"url":"config.json","headers":{"Cache-Control":"no-store"}}]', { added: t.hub.added, asked: t.asked });
        check(name + ': Events.trigger wrapped once, the watch\'s wrapper kept once the first plugin is registered, for the stop guard',
            playerJs(t.afterRegistered[0]) && t.Events.trigger === t.afterRegistered[0] && t.chain.most === 1);
        t.Events.trigger(t.pluginManager, 'registered', [{ id: 'late' }]);
        await turns(10);
        check(name + ': pluginManager handed to DogEar once', t.rec.plugins.length === 1 && t.rec.plugins[0] === t.pluginManager, t.rec.plugins.length);
        check(name + ': added once', t.loads.filter(n => n === 'DogEarPlayer').length === 1, t.loads);
        check(name + ': nothing thrown in the page', t.errors.length === 0, t.errors);
        t.close();
    }
    // The stop guard of the player made in t, on the Events object given: a 'playbackstop' listener that throws neither
    // stops the listeners after it nor escapes the trigger; its error goes to the console.
    async function guardHolds(t, events, player) {
        let after = 0, escaped = null;
        events.on(player, 'playbackstop', () => { throw new Error('a playbackstop listener failing'); });
        events.on(player, 'playbackstop', () => { after++; });
        try {
            events.trigger(player, 'playbackstop', [{}]);
        } catch (e) {
            escaped = e;
        }
        await turns(2);
        const held = escaped === null && after === 1 && t.errors.length === 1 && /a playbackstop listener failing/.test(t.errors[0]);
        return { held, escaped: String(escaped), errors: t.errors.splice(0) };
    }
    {
        // Another plugin's wrapper on Events.trigger beneath DogEar's: it sees this player's 'playbackstop' too, once, as
        // it sees every event; and its own failure neither escapes into jellyfin-web nor keeps the listeners changed.
        const t = await startLikeJellyfin(['OtherPlugin'], { wrapFirst: true });
        const player = t.hub.player, heard = [];
        t.Events.on(player, 'playbackstop', () => heard.push('listener'));
        t.beneath.seen = (obj, type, args) => { if (type === 'playbackstop') { heard.push('beneath ' + (obj === player) + ' ' + args[0].n); } };
        t.Events.trigger(player, 'playbackstop', [{ n: 7 }]);
        check('another plugin\'s wrapper beneath the stop guard sees the player\'s stop, once', heard.join() === 'beneath true 7,listener', heard.join());
        const list = player._callbacks.playbackstop, was = list.slice();
        t.beneath.seen = (obj, type) => { if (type === 'playbackstop') { throw new Error('a wrapper beneath failing'); } };
        let escaped = null;
        try {
            t.Events.trigger(player, 'playbackstop', [{}]);
        } catch (e) {
            escaped = e;
        }
        await turns(2);
        check('... failing itself: nothing escapes, the failure on the console, the listeners as they were', escaped === null
            && t.errors.splice(0).join().includes('a wrapper beneath failing') && player._callbacks.playbackstop === list && list.every((fn, i) => fn === was[i]) && list.length === was.length, String(escaped));
        t.close();
    }
    // The watch on from the moment player.js runs (window.Events there), then another plugin's wrapper on top of it
    // before jellyfin-web asks for the player (Web Client Fixes', which keeps the marks of the function it wraps, or
    // one that doesn't): the stop guard, set up as the player is made, is a job of the watch's wrapper, not a second
    // one.
    for (const [onList, wrapAfter] of [true, false].flatMap(on => ['keepMarks', 'plain'].map(wrap => [on, wrap]))) {
        const t = await startLikeJellyfin(onList ? ['DogEarPlayer', 'OtherPlugin'] : ['OtherPlugin'], { eventsFirst: true, wrapAfter });
        const player = t.hub.player;
        const name = (onList ? 'on the list' : 'left out') + ', another plugin\'s wrapper on Events.trigger over the watch ('
            + (wrapAfter === 'keepMarks' ? 'keeping its marks' : 'keeping none') + ')';
        check(name + ': the player made once' + (onList ? ', by jellyfin-web' : ', added by the watch through it'), !!player
            && t.pluginManager.plugins.filter(p => p.id === 'dogearplayer').length === 1 && (onList ? !t.hub.added : !!t.hub.added), t.hub.added);
        check(name + ': one function of player.js\'s in Events.trigger\'s chain at every moment', t.chain.most === 1 && t.chain.ofPlayer() === 1,
            { most: t.chain.most, now: t.chain.ofPlayer() });
        const guard = await guardHolds(t, t.Events, player);
        check(name + ': the stop guard through it: nothing escapes, the listener after the failing one runs, the failure on the console',
            guard.held, guard);
        const other = {}, heard = [];
        t.Events.on(other, 'something', (e, a) => heard.push(e.type + ' ' + a));
        t.Events.trigger(other, 'something', [1]);
        check(name + ': every other event goes on at once', JSON.stringify(heard) === '["something 1"]', heard);
        check(name + ': nothing thrown in the page', t.errors.length === 0, t.errors);
        t.close();
    }
    {
        // A page whose parts hand the player another Events object than window.Events: one wrapper on each, the stop
        // guard on the player's.
        const depsEvents = makeEvents();
        const depsChain = followTrigger(depsEvents);
        const t = await startLikeJellyfin(['OtherPlugin'], { eventsFirst: true, wrapAfter: 'plain', depsEvents });
        const player = t.hub.player;
        check('another Events object for the player: one function of player.js\'s in each one\'s chain at every moment', !!player && t.hub.deps.events === depsEvents
            && t.chain.most === 1 && depsChain.most === 1 && depsChain.ofPlayer() === 1, { window: t.chain.most, deps: depsChain.most });
        const guard = await guardHolds(t, depsEvents, player);
        check('another Events object for the player: the stop guard on it', guard.held, guard);
        done(t, 'another Events object for the player');
    }
    {
        // The player made with another Events object holding window.Events' functions, its trigger the watch's wrapper
        // (a second copy of player.js stops at its start: 'loading the script again keeps the first'): the mark on that
        // wrapper says it is this script's, so no second one goes on, and the stop guard is a job of it.
        const t = await startLikeJellyfin([], { eventsFirst: true });
        const Player = await t.w.DogEarPlayer();
        const deps = makeDeps(t.w, null, {});
        const watched = t.Events.trigger;
        deps.events = { on: t.Events.on, off: t.Events.off, trigger: watched };
        const player = new Player(deps);
        check('another Events object holding the watch\'s wrapper: no second wrapper on it, one function of player.js\'s in the chain',
            playerJs(watched) && deps.events.trigger === watched && t.Events.trigger === watched && t.chain.most === 1);
        const guard = await guardHolds(t, deps.events, player);
        check('another Events object holding the watch\'s wrapper: the stop guard through it', guard.held, guard);
        done(t, 'another Events object holding the watch\'s wrapper');
    }
    {
        const answer = (status, body) => () => ({ status, body });
        let t = await startLikeJellyfin(['OtherPlugin'], { config: answer(200, '{"plugins":["DogEarPlayer"]}') });
        check('left out: config.json that names it now', /config\.json read again: 200, names it$/.test(t.hub.added), t.hub.added);
        t.close();
        t = await startLikeJellyfin(['OtherPlugin'], { config: answer(502, '<html>Bad gateway</html>') });
        check('left out: config.json not JSON, and how long', /config\.json read again: 502, not JSON \(24 characters\)$/.test(t.hub.added), t.hub.added);
        t.close();
        t = await startLikeJellyfin(['OtherPlugin'], { config: answer(200, '') });
        check('left out: config.json empty', /config\.json read again: 200, not JSON \(0 characters\)$/.test(t.hub.added), t.hub.added);
        t.close();
        t = await startLikeJellyfin(['OtherPlugin'], { config: () => null });
        check('left out: config.json failing', /config\.json read again: failed$/.test(t.hub.added) && t.hub.player, t.hub.added);
        check('left out: nothing thrown in the page (config.json failing)', t.errors.length === 0, t.errors);
        t.close();
        t = await startLikeJellyfin(['OtherPlugin'], { fail: 'DogEarPlayer' });
        check('left out: adding it failing is said too', !t.hub.player && /; adding it failed: no DogEarPlayer/.test(t.hub.added), t.hub.added);
        check('left out: nothing thrown in the page (failed)', t.errors.length === 0, t.errors);
        t.close();
    }

    // ---------------------------------------------------------------- device profile
    {
        const t = await setup();
        const item = book('a1', 30);
        const base = browserProfile();
        const before = JSON.stringify(base);
        t.deps.appHost.getDeviceProfile = () => Promise.resolve(base);
        const p = await t.player.getDeviceProfile(item);
        check('profile (browser): the base object is not changed', JSON.stringify(base) === before && p !== base);
        check('profile (browser): the base\'s DirectPlayProfiles first, in order, then MP4 audio in every codec the element plays there',
            JSON.stringify(p.DirectPlayProfiles.slice(0, base.DirectPlayProfiles.length)) === JSON.stringify(base.DirectPlayProfiles)
            && JSON.stringify(p.DirectPlayProfiles.slice(base.DirectPlayProfiles.length)) === JSON.stringify([{ Container: 'mp4,m4a,m4b,mov', AudioCodec: 'aac,mp3,flac,opus', Type: 'Audio' }]),
            p.DirectPlayProfiles.slice(base.DirectPlayProfiles.length));
        check('profile (browser): no HLS for audio', !p.TranscodingProfiles.some(x => x.Type === 'Audio' && x.Protocol === 'hls'));
        check('profile (browser): the http audio and every video transcoding profile kept, in order',
            JSON.stringify(p.TranscodingProfiles) === JSON.stringify(base.TranscodingProfiles.filter(x => !(x.Type === 'Audio' && x.Protocol === 'hls'))));
        check('profile (browser): the rest kept', p.MaxStreamingBitrate === base.MaxStreamingBitrate && JSON.stringify(p.CodecProfiles) === JSON.stringify(base.CodecProfiles));

        // An mka book, and an mp3 one with "Always remux MP3" (browserDeviceProfile.js v12.4 lines 810-833: mp3 in ts alone).
        const inMka = profile => ['aac', 'mp3', 'flac', 'opus', 'vorbis'].map(c => serverPlays(t.player, profile, 'mka', c));
        check('profile (browser): an mka file the element doesn\'t play is converted, never remuxed', inMka(p).every(x => x === 'converted'), inMka(p));
        answerCanPlayType(t.w, WITH_AAC.concat(MATROSKA));
        const refused = inMka(await t.player.getDeviceProfile(item));
        check('profile (Firefox, whose Matroska jellyfin-web refuses): an mka file is converted', refused.every(x => x === 'converted'), refused);
        const chrome = browserProfile();
        chrome.DirectPlayProfiles.push({ Container: 'mkv', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac,mp3,opus,flac' });
        t.deps.appHost.getDeviceProfile = () => Promise.resolve(chrome);
        const chromium = inMka(await t.player.getDeviceProfile(item));
        check('profile (browser that plays Matroska): an mka file plays as it is', chromium.every(x => x === 'as it is'), chromium);
        t.deps.appHost.getDeviceProfile = () => Promise.resolve(Object.assign({}, chrome, { DirectPlayProfiles: chrome.DirectPlayProfiles
            .filter(x => x.Type !== 'Audio' || !/opus/.test(x.Container + x.AudioCodec)) }));
        const xbox = await t.player.getDeviceProfile(item);
        const byCodec = [['mka', 'opus'], ['m4b', 'opus'], ['mka', 'aac'], ['m4b', 'flac']].map(f => serverPlays(t.player, xbox, ...f)).join();
        check('profile (Xbox, whose Opus jellyfin-web refuses): Opus files are converted, the others play', byCodec === 'converted,converted,as it is,as it is', byCodec);
        // Safari 17 plays Opus in MP4 and not in Ogg: jellyfin-web names it in MP4 alone (lines 516, 861-867), and not at
        // all where it doesn't see Safari 17 (Jellyfin opened from an iPhone's Home Screen).
        answerCanPlayType(t.w, WITH_AAC.filter(x => x !== 'audio/ogg; codecs="opus"'));
        for (const [where, named] of [['Safari 17', [{ Container: 'mp4', AudioCodec: 'opus', Type: 'Audio' }]], ['from the Home Screen', []]]) {
            const iphone = browserProfile();
            iphone.DirectPlayProfiles = iphone.DirectPlayProfiles.filter(x => !/opus/.test(x.Container + x.AudioCodec)).concat(named);
            t.deps.appHost.getDeviceProfile = () => Promise.resolve(iphone);
            const how = serverPlays(t.player, await t.player.getDeviceProfile(item), 'm4b', 'opus');
            check('profile (iPhone, ' + where + '): an Opus m4b plays as it is', how === 'as it is', how);
        }
        const remuxMp3 = browserProfile();
        remuxMp3.DirectPlayProfiles = remuxMp3.DirectPlayProfiles.map(x => (x.Container === 'mp3' ? { Container: 'ts', AudioCodec: 'mp3', Type: 'Audio' } : x));
        t.deps.appHost.getDeviceProfile = () => Promise.resolve(remuxMp3);
        const always = serverPlays(t.player, await t.player.getDeviceProfile(item), 'mp3', 'mp3');
        check('profile (browser, "Always remux MP3"): an mp3 file is converted, not remuxed', always === 'converted', always);

        const hlsOnly = browserProfile();
        hlsOnly.TranscodingProfiles = hlsOnly.TranscodingProfiles.filter(x => x.Protocol === 'hls');
        t.deps.appHost.getDeviceProfile = () => Promise.resolve(hlsOnly);
        const p2 = await t.player.getDeviceProfile(item);
        const audioTp = p2.TranscodingProfiles.filter(x => x.Type === 'Audio');
        check('profile (HLS-only audio transcoding): gets http ones', audioTp.length === 2 && audioTp.every(x => x.Protocol === 'http' && x.Container === 'aac')
            && audioTp.some(x => x.Context === 'Streaming') && audioTp.some(x => x.Context === 'Static'), audioTp);
        check('profile (HLS-only audio transcoding): video HLS kept', p2.TranscodingProfiles.filter(x => x.Type === 'Video').length === 2);

        const desk = desktopProfile();
        const deskBefore = JSON.stringify(desk);
        t.deps.appHost.getDeviceProfile = () => Promise.resolve(desk);
        answerCanPlayType(t.w, QT_NO_AAC);
        const q = await t.player.getDeviceProfile(item);
        const qAudio = q.DirectPlayProfiles.filter(x => x.Type === 'Audio');
        const qTp = q.TranscodingProfiles.filter(x => x.Type === 'Audio');
        check('profile (desktop, Qt without AAC): base not changed', JSON.stringify(desk) === deskBefore);
        check('profile (desktop, Qt without AAC): every audio profile names its container', qAudio.length > 0 && qAudio.every(x => x.Container), qAudio);
        check('profile (desktop, Qt without AAC): no AAC anywhere', !qAudio.some(x => /aac/.test(x.Container + ',' + (x.AudioCodec || ''))), qAudio);
        check('profile (desktop, Qt without AAC): m4b only with the codecs it decodes',
            qAudio.some(x => /m4b/.test(x.Container) && x.AudioCodec === 'flac,opus'), qAudio);
        check('profile (desktop, Qt without AAC): mp3, flac, ogg, webm, wav from canPlayType',
            ['mp3', 'flac', 'ogg,oga', 'webm', 'wav'].every(c => qAudio.some(x => x.Container === c)), qAudio.map(x => x.Container));
        check('profile (desktop, Qt without AAC): transcodes to mp3 over http', qTp.length === 2 && qTp.every(x => x.Container === 'mp3' && x.AudioCodec === 'mp3' && x.Protocol === 'http'), qTp);
        const misnamed = serverPlays(t.player, q, 'mp3', 'aac');
        check('profile (desktop, Qt without AAC): AAC in an .mp3 file is converted', misnamed === 'converted', misnamed);
        check('profile (desktop): video and photo profiles kept', q.DirectPlayProfiles.some(x => x.Type === 'Video' && !x.Container)
            && q.DirectPlayProfiles.some(x => x.Type === 'Photo') && q.TranscodingProfiles.some(x => x.Type === 'Video' && x.Protocol === 'hls'));
        check('profile (desktop): the container-less audio transcoding profile is gone', !q.TranscodingProfiles.some(x => x.Type === 'Audio' && !x.Container));

        answerCanPlayType(t.w, WITH_AAC);
        const r = await t.player.getDeviceProfile(item);
        const rAudio = r.DirectPlayProfiles.filter(x => x.Type === 'Audio');
        const rTp = r.TranscodingProfiles.filter(x => x.Type === 'Audio');
        check('profile (desktop, with AAC): m4b with aac', rAudio.some(x => /m4b/.test(x.Container) && x.AudioCodec === 'aac,mp3,flac,opus'), rAudio);
        check('profile (desktop, with AAC): an aac container', rAudio.some(x => x.Container === 'aac'));
        check('profile (desktop, with AAC): transcodes to aac over http', rTp.length === 2 && rTp.every(x => x.Container === 'aac' && x.Protocol === 'http'), rTp);

        t.deps.appHost.getDeviceProfile = undefined;
        const own = await t.player.getDeviceProfile(item);
        check('profile (no appHost profile): one from the element', own.DirectPlayProfiles.some(x => x.Type === 'Audio' && /m4b/.test(x.Container))
            && own.TranscodingProfiles.length === 2 && own.MaxStreamingBitrate > 0);
        done(t, 'profile');
    }
    {
        // End to end: what the "server" makes of the player's profile.
        const wma = book('w1', 30, { Container: 'wma', AudioCodec: 'wmav2' });
        const t = await setup({ items: { w1: wma } });
        await t.pm.play({ items: [wma] });
        await turns();
        const si = t.pm.streamInfos[0];
        check('profile (browser): a file the browser can\'t play transcodes progressively, not as HLS',
            si.playMethod === 'Transcode' && /\/stream\.aac\?/.test(si.url) && !/m3u8/.test(si.url), si.url);
        done(t, 'profile end to end');
    }
    {
        // An Opus m4b (what Combine or convert makes): jellyfin-web's profile takes m4b only in AAC.
        const opus = book('o1', 30, { Container: 'm4b', AudioCodec: 'opus' });
        const t = await setup({ items: { o1: opus } });
        await t.pm.play({ items: [opus] });
        await turns();
        const si = t.pm.streamInfos[0];
        check('profile (browser): an Opus m4b plays directly where the element plays Opus in MP4', si.playMethod === 'DirectPlay' && isStatic(si.url), si.url);
        done(t, 'profile opus m4b');
    }
    {
        const aac = book('a1', 30);
        const t = await setup({ items: { a1: aac }, profile: desktopProfile() });
        answerCanPlayType(t.w, QT_NO_AAC);
        await t.pm.play({ items: [aac] });
        await turns();
        const si = t.pm.streamInfos[0];
        check('profile (desktop, Qt without AAC): an AAC audiobook transcodes to mp3', si.playMethod === 'Transcode' && /\/stream\.mp3\?/.test(si.url), si.url);
        done(t, 'profile desktop end to end');
    }

    // ---------------------------------------------------------------- direct play
    {
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, durationOf: (url, id) => (id === 'a1' && isStatic(url) ? null : undefined) });
        const positions = [];
        t.media.onevent = () => { const pos = t.hub.position(); if (pos != null) { positions.push(pos); } };
        const playing = t.pm.play({ items: [A, B], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        const si = t.pm.streamInfos[0];
        check('direct: jellyfin-web gives a direct play stream from 10:00', si && si.playMethod === 'DirectPlay' && si.transcodingOffsetTicks === 0 && si.playerStartPositionTicks === 10 * MIN, si && si.url);
        check('direct: the element is in the page, hidden', el && el.parentNode === t.w.document.body && el.classList.contains('hide'));
        check('direct: the URL carries the start as a hint (#t=)', el && /#t=600$/.test(el.getAttribute('src')), el && el.getAttribute('src'));
        check('direct: before the duration is known, position() is the start', t.hub.position() === 10 * MIN, t.hub.position());
        check('direct: before the duration is known, currentTime() is the start', t.player.currentTime() === 600000, t.player.currentTime());
        check('direct: currentSrc() is the stream\'s URL', t.player.currentSrc() === si.url);
        t.media.metadata(el, 1800);
        await playing;
        await turns();
        check('direct: the element goes to the start once its duration is known', el.currentTime === 600, el.currentTime);
        check('direct: position() never reported anything before the start', positions.length > 3 && positions.every(p => p >= 10 * MIN - 10), positions.slice(0, 8));
        const start = reportsOf(t, 'start')[0];
        check('direct: the start report says 10:00', start && start.PositionTicks === 10 * MIN && start.PlayMethod === 'DirectPlay', start && start.PositionTicks);
        check('direct: the start report can seek', start && start.CanSeek === true);
        t.media.advance(el, 5);
        check('direct: currentTime() is the stream\'s time (the file\'s)', t.player.currentTime() === 605000, t.player.currentTime());
        check('direct: progress reports carry the file position', lastProgress(t) && lastProgress(t).PositionTicks === 605 * S && lastProgress(t).event === 'timeupdate', lastProgress(t));
        check('direct: seekable()', t.player.seekable() === true);
        check('direct: duration() is the file\'s run time', t.player.duration() === 30 * 60000);
        t.pm.seek(20 * MIN);
        check('direct: pm.seek sets the element\'s time', el.currentTime === 1200 && t.pm.nativeSeeks.length === 1 && t.pm.changes.length === 0, el.currentTime);
        await turns();
        check('direct: pm.seek lands there', t.hub.position() === 20 * MIN && t.pm.streamInfos.length === 1, t.hub.position());
        t.media.advance(el, 1);
        check('direct: a progress report after the seek', lastProgress(t).PositionTicks === 1201 * S, lastProgress(t).PositionTicks);
        t.media.setBuffered(el, [[600, 700], [1190, 1260]]);
        check('direct: buffered ranges in file ticks', JSON.stringify(t.player.getBufferedRanges()) === JSON.stringify([{ start: 600 * S, end: 700 * S }, { start: 1190 * S, end: 1260 * S }]), t.player.getBufferedRanges());
        check('direct: pm.isPlaying', t.pm.isPlaying() === true && t.pm.getCurrentPlayer() === t.player);
        check('direct: the queue is the two files', t.pm.playlist.length === 2 && t.pm.index === 0);
        done(t, 'direct');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        t.media.honorFragment = true;
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        const seeks = t.media.log.filter(e => e.el === el && e.type === 'seeking').length;
        check('direct (a browser that takes #t=): starts there, without a second seek', el.currentTime === 600 && seeks === 1, { t: el.currentTime, seeks });
        check('direct (a browser that takes #t=): start report', reportsOf(t, 'start')[0].PositionTicks === 10 * MIN);
        done(t, 'direct #t=');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A] });
        await turns();
        const el = t.el();
        check('direct from the beginning: no #t=, at 0', !/#t=/.test(el.getAttribute('src')) && el.currentTime === 0 && t.hub.position() === 0);
        check('direct from the beginning: playing', el.paused === false && t.player.paused() === false && reportsOf(t, 'start')[0].IsPaused === false);
        done(t, 'direct from 0');
    }

    // ---------------------------------------------------------------- a direct play's break: the same file loaded again
    // (dogear-idea-player-reloads-direct-stream)
    // A file played directly from 10:00 for `played` seconds. t.away: loads fail (the server away). t.loads: each load's
    // address since the first. t.breaks(): the stream breaks off, and what follows settles.
    const directPlay = async (played = 90, item = {}, o = {}) => {
        const A = Object.assign(book('a1', 30), item), B = book('b2', 20);
        const t = await setup(Object.assign({ items: { a1: A, b2: B } }, o));
        await t.pm.play({ items: [A, B], startPositionTicks: 10 * MIN });
        await turns();
        t.media.advance(t.el(), played);
        t.loads = [];
        t.media.fails = url => {
            if (url.startsWith('data:')) { return 4; } // see "a stream gone silent"
            t.loads.push(url);
            return t.away ? 4 : 0;
        };
        const breaks = async () => { t.media.fail(t.el(), 2); await turns(); };
        return Object.assign(t, { A, B, breaks, at: () => t.hub.position() / S });
    };
    {
        const t = await directPlay();
        const id = t.player.playSessionId(), src = t.pm.streamInfos[0].url;
        t.hub.setRate(1.5);
        await t.breaks();
        check('direct, a break: the same file is loaded again at once where it broke off, and plays on; jellyfin-web isn\'t told', t.loads.length === 1
            && t.loads[0].split('#')[0] === src && t.at() === 690 && t.player.paused() === false && t.hub.brokeOff() === false && t.pm.errors.length === 0
            && t.pm.streamInfos.length === 1 && t.rec.lost.length === 1, { loads: t.loads, at: t.at(), errors: t.pm.errors });
        check('direct, a break: ...at its speed, as the same play', t.el().playbackRate === 1.5 && t.player.playSessionId() === id && reportsOf(t, 'stopped').length === 0
            && reportsOf(t, 'start').length === 1, { rate: t.el().playbackRate });
        t.pm.seek(20 * MIN);
        await turns();
        check('direct, a break: a seek after it is the element\'s own', t.at() === 1200 && t.pm.streamInfos.length === 1 && t.loads.length === 1, { at: t.at(), loads: t.loads.length });
        t.media.finish(t.el());
        await turns();
        check('direct, a break: the file\'s end is its end, and the next file plays', t.rec.ended.length === 1 && t.rec.ended[0].full === true && t.hub.item() === t.B, t.rec.ended);
        done(t, 'direct, a break');
    }
    {
        // At the file's very start (sought): loaded again from there, not from where the stream had started.
        const t = await directPlay();
        t.pm.seek(0);
        await t.breaks();
        check('direct, a break at the file\'s very start: loaded again from there', t.loads.length === 1 && !/#t=/.test(t.loads[0]) && t.at() === 0 && t.player.paused() === false,
            { loads: t.loads, at: t.at() });
        done(t, 'direct, a break at the start');
    }
    {
        // The server away: no more than the one load at the break, then one at each ask. The third ask in a row is
        // jellyfin-web's, which converts.
        const t = await directPlay();
        t.away = true;
        await t.breaks();
        const once = t.loads.length, kept = t.hub.brokeOff() === true && t.hub.item() === t.A && t.at() === 690;
        t.clock(60000);
        await turns();
        check('direct, a break with the server away: one load at the break, none until an ask', once === 1 && kept && t.loads.length === 1 && t.pm.errors.length === 0,
            { once, kept, loads: t.loads.length, at: t.at() });
        for (let i = 0; i < 2; i++) {
            t.hub.askAgain();
            await turns();
        }
        const twice = t.loads.length === 3 && t.pm.errors.length === 0 && t.loads.every(u => isStatic(u));
        t.away = false;
        t.hub.askAgain();
        await turns();
        check('direct, a break: loaded again at two asks, and the third is jellyfin-web\'s, which converts it from there', twice && t.pm.errors.length === 1
            && t.pm.errors[0].retried === true && last(t.pm.streamInfos).playMethod === 'Transcode' && t.at() === 690 && t.player.paused() === false,
        { twice, errors: t.pm.errors, at: t.at() });
        done(t, 'direct, a break, the server away');
    }
    {
        // No conversion for this user: the file is loaded again at every ask, and the book is never stopped.
        const t = await directPlay(90, { SupportsTranscoding: false });
        t.away = true;
        await t.breaks();
        for (let i = 0; i < 5; i++) {
            t.hub.askAgain();
            await turns();
        }
        const kept = t.pm.errors.length === 0 && t.hub.item() === t.A && t.loads.length === 6;
        t.away = false;
        t.hub.askAgain();
        await turns();
        check('direct, a break, a user who may not convert: loaded again at every ask, and it plays on', kept && t.at() === 690 && t.player.paused() === false
            && t.pm.errors.length === 0, { kept, loads: t.loads.length, at: t.at() });
        done(t, 'direct, a break, no conversion');
    }
    for (const [played, to] of [[30], [90], [70, 5], [10, 20]]) {
        // Broken off again: after a minute played, a new break, loaded again at once; sooner, only at the next ask. A seek
        // (to: a minute of the file) between the two isn't time played: one back hides none, and one on makes none.
        const t = await directPlay(), from = to ? to * 60 : 690, atOnce = played >= 60;
        await t.breaks();
        if (to) {
            t.pm.seek(to * MIN);
            await turns();
        }
        t.media.advance(t.el(), played);
        await t.breaks();
        const more = t.loads.length - 1;
        t.hub.askAgain();
        await turns();
        check(`direct, a second break ${played} s after the first${to ? `, with a seek to ${to}:00 between` : ''}: ${atOnce ? 'loaded again at once' : 'loaded again at the next ask'}`,
            more === (atOnce ? 1 : 0) && t.at() === from + played && t.player.paused() === false && t.pm.errors.length === 0, { more, at: t.at() });
        done(t, 'direct, a second break');
    }
    {
        // A Seek command that names no place (a remote client's: the server leaves it out, and jellyfin-web passes on
        // undefined): nothing moves, and what the player counts by its place stays right.
        const t = await directPlay();
        await t.breaks();
        let threw = null;
        try {
            t.player.currentTime(NaN);
        } catch (e) {
            threw = String(e);
        }
        const still = t.at() === 690 && !t.hub.seeking();
        t.media.advance(t.el(), 70);
        await t.breaks();
        check('direct, a seek to no place: ignored, and a break a minute on is loaded again at once', threw === null && still && t.loads.length === 2 && t.at() === 760,
            { threw, still, loads: t.loads.length, at: t.at() });
        done(t, 'direct, a seek to no place');
    }
    for (const how of ['its error first', 'its play() refused first']) {
        // DogEar no longer takes the break (a SyncPlay group joined since) as a Play loads the file again, refused: it is
        // jellyfin-web's then, or nobody would ask again.
        const t = await directPlay();
        t.away = true;
        t.pm.pause();
        await turns();
        await t.breaks();
        t.rec.declines = true;
        t.media.playRejects = how === 'its error first' ? null : 'NotSupportedError';
        t.clock(20000);
        const before = t.pm.errors.length;
        t.pm.unpause();
        await turns();
        check(`direct, a paused book's break, DogEar out of it since, Play, the file refused (${how}): told to jellyfin-web`, before === 0 && t.pm.errors.length >= 1
            && t.pm.errors[0].type === 'NETWORK_ERROR' && t.loads.filter(isStatic).length === 2, { before, errors: t.pm.errors, loads: t.loads.length });
        done(t, 'direct, a break nobody takes');
    }
    {
        // Firefox answers play() before there is sound: a file refused then is still the break, loaded again at the asks.
        const t = await directPlay();
        await t.breaks();
        t.rec.lost.length = 0;
        t.media.state(t.el()).readyState = 0;
        t.hub.element().dispatchEvent(new t.w.Event('emptied'));
        t.clock(3000);
        t.media.fail(t.el(), 4);
        await turns();
        check('direct, loaded again and refused once its play() was answered: still a break, not jellyfin-web\'s', t.pm.errors.length === 0 && t.rec.lost.length === 1
            && t.hub.brokeOff() === true && t.loads.length === 1, { errors: t.pm.errors, lost: t.rec.lost });
        done(t, 'direct, refused after its play()');
    }
    {
        // The book paused as its stream breaks: loaded again, and it stays paused; Play plays it from there.
        const t = await directPlay();
        t.pm.pause();
        await turns();
        await t.breaks();
        const quiet = t.player.paused() === true && t.el().paused === true && t.loads.length === 1 && t.at() === 690;
        t.pm.unpause();
        await turns();
        check('direct, a paused book\'s break: loaded again and still paused, and Play plays it from there', quiet && t.player.paused() === false && t.el().paused === false
            && t.at() === 690 && t.pm.errors.length === 0, { quiet, paused: t.player.paused(), at: t.at() });
        done(t, 'direct, a paused book\'s break');
    }
    for (const how of ['a Stop', 'another file']) {
        // While the file is loaded again (its length not known yet): a Stop, or a start of another file, ends that.
        let slow = false;
        const t = await directPlay(90, {}, { durationOf: (url, id) => (slow && id === 'a1' ? null : undefined) });
        slow = true;
        await t.breaks();
        const loading = t.loads.length === 1 && t.hub.brokeOff() === false && t.at() === 690;
        if (how === 'a Stop') {
            t.pm.stop();
        } else {
            t.pm.play({ items: [t.B] });
        }
        await turns(80);
        check(`direct, ${how} while the file is loaded again: ${how === 'a Stop' ? 'the book is stopped where it was' : 'the other file plays'}`, loading
            && near(reportsOf(t, 'stopped', 'a1')[0].PositionTicks, 690 * S) && (how === 'a Stop' ? t.hub.item() === null && t.player.streamInfo === null
            : t.hub.item() === t.B && t.player.paused() === false && t.player.streamInfo === last(t.pm.streamInfos)) && t.loads.filter(u => idOf(u) === 'a1').length === 1,
        { loading, item: t.hub.item(), loads: t.loads.length });
        done(t, 'direct, loaded again, then ' + how);
    }
    {
        // A place picked while the file is broken off, the server away: that is where it is loaded.
        const t = await directPlay();
        t.away = true;
        await t.breaks();
        t.pm.seek(20 * MIN);
        await turns();
        t.clock(20000);
        t.away = false;
        t.hub.askAgain();
        await turns();
        check('direct, a break, a place picked with the server away: loaded again there', t.at() === 1200 && t.player.paused() === false && t.hub.seeking() === false,
            { at: t.at(), seeking: t.hub.seeking(), streams: t.pm.streamInfos.length });
        done(t, 'direct, a break, a place picked');
    }
    {
        // Places picked between the asks, each a new direct stream: still the asks in a row, so the third converts.
        const t = await directPlay();
        t.away = true;
        await t.breaks();
        for (let i = 1; i < 3; i++) {
            t.pm.seek((20 + i) * MIN);
            await turns();
            t.clock(20000);
            t.hub.askAgain();
            await turns();
        }
        const direct = t.pm.streamInfos.every(s => s.playMethod !== 'Transcode');
        t.away = false;
        t.hub.askAgain();
        await turns();
        check('direct, a break, places picked with the server away: the third ask converts all the same', direct && last(t.pm.streamInfos).playMethod === 'Transcode'
            && near(t.at(), 22 * 60, 1) && t.player.paused() === false, { direct, methods: t.pm.streamInfos.map(s => s.playMethod), at: t.at(), loads: t.loads.length });
        done(t, 'direct, a break, places picked');
    }
    {
        // ...but a new direct stream that played ends the row: a break in it is a new one.
        const t = await directPlay();
        t.away = true;
        await t.breaks();
        for (let i = 0; i < 2; i++) {
            t.hub.askAgain();
            await turns();
        }
        t.away = false;
        t.pm.seek(20 * MIN);
        await turns();
        t.clock(20000);
        t.hub.askAgain();
        await turns();
        const there = t.pm.streamInfos.length, before = t.loads.length;
        t.media.advance(t.el(), 40);
        await t.breaks();
        check('direct, a break, a place picked and played for 40 s, then another break: loaded again at once, directly', t.at() === 1240 && t.loads.length === before + 1
            && t.player.paused() === false && t.pm.streamInfos.length === there && t.pm.streamInfos.every(s => s.playMethod !== 'Transcode'),
        { at: t.at(), loads: t.loads.length - before, methods: t.pm.streamInfos.map(s => s.playMethod) });
        done(t, 'direct, a break, a place played');
    }
    {
        // A file that can't be decoded where it is loaded again: jellyfin-web's, which converts it.
        const t = await directPlay();
        t.media.playRejects = url => (isStatic(url) ? 'MediaDecodeError' : null);
        await t.breaks();
        check('direct, loaded again and not decoded: jellyfin-web converts it', t.pm.errors.length === 1 && t.pm.errors[0].type === 'MEDIA_DECODE_ERROR'
            && last(t.pm.streamInfos).playMethod === 'Transcode' && t.player.paused() === false, { errors: t.pm.errors });
        done(t, 'direct, loaded again, not decoded');
    }
    // ---------------------------------------------------------------- a stream gone silent (dogear-bug-silent-connection)
    // The connection gone without closing: no error comes, and the element asks for data for good (networkState 2), with
    // `event`, the one that tells it. t.silent(event); t.wait(s): the clock moves on, and what follows settles.
    const canGoSilent = t => Object.assign(t, {
        silent: event => { t.media.state(t.el()).networkState = 2; t.el().dispatchEvent(new t.w.Event(event)); },
        wait: async s => { t.clock(s * 1000); await turns(); },
        cuts: () => logged(t, 'stream silent').length
    });
    for (const event of ['waiting', 'stalled']) {
        // Firefox can send 'stalled' alone, its readyState still 4 (seen live).
        const t = canGoSilent(await directPlay());
        const id = t.player.playSessionId();
        t.silent(event);
        await t.wait(14);
        const before = t.cuts() === 0 && t.loads.length === 0 && t.player.paused() === false;
        await t.wait(2);
        check(`direct, gone silent ('${event}'): after 15 s the file is loaded again from there, the same play, and jellyfin-web isn't told`, before && t.cuts() === 1
            && t.loads.length === 1 && t.at() === 690 && t.player.paused() === false && t.pm.errors.length === 0 && t.player.playSessionId() === id
            && t.rec.lost.length === 1, { before, loads: t.loads, at: t.at(), errors: t.pm.errors });
        await t.wait(120);
        check(`direct, gone silent ('${event}'): ...and that is all`, t.cuts() === 1 && t.loads.length === 1 && t.hub.brokeOff() === false, { cuts: t.cuts(), loads: t.loads.length });
        done(t, 'direct, gone silent');
    }
    {
        // The load after it gets no data either (a server that takes the connection and says nothing): each is cut, the
        // place kept, and DogEar's ask loads it once more.
        let hangs = false;
        const t = canGoSilent(await directPlay(90, {}, { durationOf: (url, id) => (id === 'a1' && hangs ? null : undefined) }));
        hangs = true;
        t.silent('waiting');
        await t.wait(16);
        const again = t.loads.length === 1 && t.cuts() === 1;
        await t.wait(20);
        const kept = t.cuts() === 2 && t.hub.brokeOff() === true && t.at() === 690 && t.loads.length === 1 && t.pm.errors.length === 0;
        t.hub.askAgain();
        await turns();
        await t.wait(20);
        const twice = t.cuts() === 3 && t.loads.length === 2 && t.at() === 690;
        hangs = false;
        t.hub.askAgain();
        await turns();
        check('direct, gone silent, and silent as it is loaded again: cut each time, and at the asks it comes back in its place', again && kept && twice
            && t.at() === 690 && t.player.paused() === false && t.pm.errors.length === 0, { again, kept, twice, at: t.at(), errors: t.pm.errors });
        done(t, 'direct, silent again');
    }
    // A converted book, 90 s into a stream from 10:00; t.o.hangs: a new stream gets no data.
    const convertedPlay = async () => {
        const A = book('a1', 30);
        const o = { hangs: false };
        const t = canGoSilent(await setup({ items: { a1: A }, durationOf: () => (o.hangs ? null : undefined), pm: { answer: () => ({ method: 'Transcode' }) } }));
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        t.media.advance(t.el(), 90);
        t.media.fails = url => (url.startsWith('data:') ? 4 : 0);
        return Object.assign(t, { o, at: () => t.hub.position() / S });
    };
    {
        const t = await convertedPlay();
        t.silent('waiting');
        await t.wait(16);
        check('converted, gone silent: after 15 s jellyfin-web is asked for a new stream from there, and it plays on', t.cuts() === 1 && t.pm.errors.length === 1
            && t.pm.errors[0].retried === true && t.pm.streamInfos.length === 2 && near(t.at(), 690, 1) && t.player.paused() === false,
        { errors: t.pm.errors, at: t.at(), streams: t.pm.streamInfos.length });
        done(t, 'converted, gone silent');
    }
    {
        // A new conversion's first data can take ffmpeg a while: a minute, not 15 s.
        const t = await convertedPlay();
        t.o.hangs = true;
        t.pm.seek(20 * MIN);
        await turns();
        t.silent('waiting');
        await t.wait(58);
        const waited = t.cuts() === 0 && t.at() === 1200;
        await t.wait(4);
        const cut = t.cuts() === 1 && t.hub.brokeOff() === true && t.at() === 1200 && t.rec.lost.length === 1;
        t.o.hangs = false;
        t.hub.askAgain();
        await turns();
        check('converted, a new stream with no data at all: given a minute, then a break, and at DogEar\'s ask it plays from there', waited && cut
            && t.at() === 1200 && t.player.paused() === false, { waited, cut, at: t.at(), lost: t.rec.lost.length, errors: t.pm.errors });
        done(t, 'converted, silent as it starts');
    }
    for (const paused of [false, true]) {
        // ffmpeg's first bytes can be the header alone: the stream has its length then, and hasn't played yet.
        const t = await convertedPlay();
        if (paused) {
            t.pm.pause();
        }
        t.o.hangs = true;
        t.pm.seek(20 * MIN);
        await turns();
        t.media.state(t.el()).readyState = 1;
        t.el().dispatchEvent(new t.w.Event('loadedmetadata'));
        if (paused) {
            t.pm.unpause();
        }
        await turns();
        t.silent('waiting');
        await t.wait(58);
        check(`converted, a new stream${paused ? ' asked for while paused' : ''} with its header only: given its minute`, t.cuts() === 0 && t.at() === 1200, { cuts: t.cuts(), at: t.at() });
        done(t, 'converted, silent after its header');
    }
    {
        // Cut, and jellyfin-web's new stream on its way: a Pause and a Play soon after wait for that one.
        const t = await convertedPlay();
        t.silent('waiting');
        t.pm.hold('changeInfo');
        await t.wait(16);
        const asked = t.pm.errors.length;
        t.pm.pause();
        await t.wait(3);
        t.pm.unpause();
        await turns();
        const more = t.pm.errors.length - asked;
        t.pm.release('changeInfo');
        await turns();
        check('converted, gone silent and asked for again, then Pause and Play: that stream is waited for, not asked for twice', asked === 1 && more === 0
            && t.pm.streamInfos.length === 2 && near(t.at(), 690, 1) && t.player.paused() === false, { asked, more, streams: t.pm.streamInfos.length, at: t.at() });
        done(t, 'converted, silent, paused, played');
    }
    {
        // The same started while the book is paused: its play() is nobody's then, and Play is what waits for it.
        const t = await convertedPlay();
        t.pm.pause();
        t.o.hangs = true;
        t.pm.seek(20 * MIN);
        await turns();
        t.pm.unpause();
        await turns();
        t.silent('waiting');
        await t.wait(58);
        const waited = t.cuts() === 0 && t.at() === 1200;
        await t.wait(4);
        check('converted, a new stream with no data at all, asked for while paused: given its minute too', waited && t.cuts() === 1 && t.at() === 1200,
            { waited, cuts: t.cuts(), at: t.at() });
        check('converted, a new stream with no data at all, asked for while paused: its cut is a break as any other, so jellyfin-web is asked at once', t.pm.errors.length === 1, t.pm.errors);
        done(t, 'converted, silent as it starts, paused');
    }
    for (const [method, start] of [['direct', async () => canGoSilent(await directPlay())], ['converted', convertedPlay]]) {
        // A page the phone froze in the silence: hours on, the book may have gone on elsewhere. Nothing is loaded until
        // DogEar has asked, and the break is as old as the silence.
        const t = await start();
        t.silent('waiting');
        const at = t.hub.clock();
        await t.wait(11);
        t.later(3 * 3600000);
        await t.wait(5);
        const lost = t.rec.lost;
        check(`${method}, gone silent, the page frozen for hours: nothing is loaded, and the break is told as of the silence`, t.cuts() === 1 && t.pm.streamInfos.length === 1
            && (t.loads || []).length === 0 && t.pm.errors.length === 0 && t.hub.brokeOff() === true && lost.length === 1 && near(lost[0], at, 100), { lost, at, streams: t.pm.streamInfos.length });
        t.hub.askAgain();
        await turns();
        check(`${method}, gone silent, the page frozen for hours: DogEar's ask brings it back in its place`, near(t.at(), 690, 1) && t.player.paused() === false, { at: t.at() });
        done(t, method + ', silent, frozen');
    }
    {
        // Found late, nothing is loaded at once; the third ask in a row is jellyfin-web's all the same.
        const t = canGoSilent(await directPlay());
        t.silent('waiting');
        await t.wait(11);
        t.later(5 * 60000);
        t.away = true;
        await t.wait(5);
        for (let i = 0; i < 2; i++) {
            t.hub.askAgain();
            await turns();
        }
        const direct = t.cuts() === 1 && t.loads.length === 2 && t.pm.errors.length === 0;
        t.away = false;
        t.hub.askAgain();
        await turns();
        check('direct, gone silent, found late, the file refused then: the third ask converts it', direct && t.pm.errors.length === 1 && last(t.pm.streamInfos).playMethod === 'Transcode'
            && near(t.at(), 690, 1) && t.player.paused() === false, { direct, loads: t.loads.length, errors: t.pm.errors, at: t.at() });
        done(t, 'direct, silent, found late, refused');
    }
    {
        // The source taken away pauses the element before its failure comes: no pause of the listener's.
        const t = canGoSilent(await directPlay());
        const seen = [];
        let pauses = 0;
        t.el().addEventListener('emptied', () => { if (t.cuts()) { seen.push(t.player.paused()); } });
        t.hub.deps.events.on(t.player, 'pause', () => { pauses++; });
        t.silent('waiting');
        await t.wait(16);
        check('direct, gone silent: the book is shown as playing all through its cut', t.cuts() === 1 && seen.length > 0 && !seen.includes(true) && pauses === 0, { seen, pauses });
        done(t, 'direct, silent, shown as playing');
    }
    for (const [what, set, live] of [
        ['a slow connection, its data still coming', t => t.el().dispatchEvent(new t.w.Event('progress'))],
        ['nothing asked for (the browser has data enough)', t => { t.media.state(t.el()).networkState = 1; }],
        ['paused', t => { if (!t.player.paused()) { t.pm.pause(); } }],
        ['in a SyncPlay group', t => { t.pm.syncPlayEnabled = true; }],
        ['still playing what it had loaded', t => t.media.advance(t.el(), 4), true]
    ]) {
        const t = canGoSilent(await directPlay());
        t.silent('stalled');
        for (let i = 0; i < 30; i++) {
            set(t);
            await t.wait(4);
        }
        check(`direct, silent, ${what}: left alone`, t.cuts() === 0 && t.loads.length === 0 && t.hub.item() === t.A && t.pm.errors.length === 0, { cuts: t.cuts(), loads: t.loads.length });
        if (live) {
            await t.wait(20);
            check(`direct, silent, ${what}: loaded again once that has run out`, t.cuts() === 1 && t.loads.length === 1 && t.at() === 690 + 120, { cuts: t.cuts(), at: t.at() });
        }
        done(t, 'direct, silent, ' + what);
    }
    {
        // Paused in the silence, and played again: looked at from the Play on, whether or not the element tells again.
        const t = canGoSilent(await directPlay());
        t.silent('stalled');
        await t.wait(6);
        t.pm.pause();
        await t.wait(60);
        const quiet = t.cuts() === 0;
        t.media.state(t.el()).networkState = 2;
        t.pm.unpause();
        await turns();
        await t.wait(16);
        check('direct, gone silent, paused, then Play: loaded again 15 s after the Play', quiet && t.cuts() === 1 && t.loads.length === 1 && t.player.paused() === false,
            { quiet, cuts: t.cuts(), loads: t.loads.length });
        done(t, 'direct, silent, paused, played');
    }
    for (const how of ['a Stop', 'the next file']) {
        const t = canGoSilent(await directPlay());
        t.silent('stalled');
        await t.wait(11);
        if (how === 'a Stop') {
            t.pm.stop();
        } else {
            t.pm.nextTrack();
        }
        await turns(80);
        await t.wait(60);
        check(`direct, silent, then ${how}: nothing is loaded again`, t.cuts() === 0 && t.loads.filter(u => idOf(u) === 'a1').length === 0
            && t.hub.item() === (how === 'a Stop' ? null : t.B), { cuts: t.cuts(), loads: t.loads });
        done(t, 'direct, silent, then ' + how);
    }
    // ---------------------------------------------------------------- the play session id
    {
        // A file played directly has no play session id of jellyfin-web's (`playbackmanager.js` 12.4 line 2942), and two
        // tabs of one browser are one session to Jellyfin: the player gives each start an id that names its page, so the
        // server can tell which tab a report is from (dogear-bug-two-tabs-same-book). Asked of the player as jellyfin-web
        // does (lines 773-784), which the fake does with its own players beside it.
        const A1 = book('a1', 30), A2 = book('a2', 30), made = /^dogear-([a-z0-9]+)-(\d+)$/;
        const t = await setup({ items: { a1: A1, a2: A2 }, own: true, durationOf: (url, id) => (id === 'a2' ? null : undefined) });
        const idsOf = (itemId, kind) => [...new Set(t.pm.reports.filter(r => r.ItemId === itemId && (!kind || r.kind === kind)).map(r => r.PlaySessionId))];
        const before = t.player.playSessionId();
        await t.pm.play({ items: [A1, A2] });
        await turns(80);
        t.media.advance(t.el(), 5);
        t.clock(10000);
        await turns();
        const first = idsOf('a1');
        check('play session id: none while the player holds nothing', before === null, before);
        check('play session id: a file played directly reports one of the player\'s, naming its page, at its start and after',
            first.length === 1 && made.test(first[0]) && reportsOf(t, 'progress', 'a1').length > 0, { first, reports: t.pm.reports.length });
        // The next file isn't seekable as it loads (its length isn't known yet): a seek then has jellyfin-web change its
        // stream, which is no new start.
        t.pm.nextTrack();
        await turns(80);
        t.pm.seek(10 * MIN);
        await new Promise(r => setTimeout(r, 300));
        await turns(80);
        t.media.metadata(t.el(), 1800);
        await turns(80);
        t.clock(10000);
        await turns();
        const second = idsOf('a2'), streams = t.pm.streamInfos.filter(s => s.item === A2);
        check('play session id: the file\'s Stop carries the same one', idsOf('a1', 'stopped').join() === first.join(), idsOf('a1', 'stopped'));
        check('play session id: the next file\'s start has another, of the same page', reportsOf(t, 'start', 'a2').length === 1 && second.length === 1 && made.test(second[0])
            && second[0] !== first[0] && made.exec(second[0])[1] === made.exec(first[0])[1], { first, second });
        check('play session id: a change of the file\'s stream keeps it', streams.length === 2 && streams[1].resetSubtitleOffset === false
            && reportsOf(t, 'progress', 'a2').length > 0 && near(lastProgress(t).PositionTicks, 10 * MIN, 15 * S), { streams: streams.length, second, at: lastProgress(t).PositionTicks / S });
        t.pm.stop();
        await turns(80);
        check('play session id: the stopped file\'s too, and the player still answers it for jellyfin-web\'s reports', idsOf('a2', 'stopped').join() === second.join(), idsOf('a2', 'stopped'));
        const other = await setup({ items: { a1: A1 }, own: true });
        await other.pm.play({ items: [A1] });
        await turns(80);
        const elsewhere = reportsOf(other, 'start', 'a1').map(r => r.PlaySessionId);
        check('play session id: another page names another', elsewhere.length === 1 && made.test(elsewhere[0]) && made.exec(elsewhere[0])[1] !== made.exec(first[0])[1], { first, elsewhere });
        check('play session id: the page it names is hub.page, for what audiobooks.js asks the server',
            t.hub.page === made.exec(first[0])[1] && other.hub.page === made.exec(elsewhere[0])[1], { page: t.hub.page, other: other.hub.page });
        done(other, 'play session id, another page');
        done(t, 'play session id');
    }
    {
        // A change of a directly played file's stream (a seek while it loads, its length not known yet) doesn't wait for
        // jellyfin-web's stop of the play's transcodes (`playbackmanager.js` 12.4 lines 1788-1797): it has none, and
        // had no such request before the player gave its play an id. Review round 3.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, own: true, durationOf: () => null, pm: { hold: ['stopEncoding'] } });
        t.pm.play({ items: [A] }); // its promise waits for the file to play
        await turns(80);
        t.pm.seek(10 * MIN);
        await new Promise(r => setTimeout(r, 300));
        await turns(80);
        const streams = t.pm.streamInfos.filter(s => s.item === A), waits = t.pm.held('stopEncoding');
        check('play session id: a change of a directly played file\'s stream doesn\'t wait for a stop of transcodes', waits === 0 && streams.length === 2
            && streams[1].resetSubtitleOffset === false && t.player.currentSrc() === streams[1].url, { waits, streams: streams.length });
        t.media.metadata(t.el(), 1800);
        await turns(80);
        t.clock(10000);
        await turns();
        const ids = [...new Set(t.pm.reports.map(r => r.PlaySessionId))], at = (lastProgress(t) || {}).PositionTicks;
        check('play session id: ...and its reports go on with the play\'s id, from the place sought', ids.length === 1 && /^dogear-/.test(ids[0])
            && near(at, 10 * MIN, 15 * S) && t.player.isChangingStream === false && t.pm.held('stopEncoding') === 0, { ids, at: at / S, changing: t.player.isChangingStream });
        done(t, 'play session id, a direct change of stream');
    }
    {
        // The server not answering such a stop (away for a moment): a change of a direct play's stream doesn't need it.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, own: true, durationOf: () => null });
        const asked = [];
        t.deps.ServerConnections.stopEncoding = id => { asked.push(id); return t.w.Promise.reject(new t.w.TypeError('Failed to fetch')); };
        t.pm.play({ items: [A] });
        await turns(80);
        t.pm.seek(10 * MIN);
        await new Promise(r => setTimeout(r, 300));
        await turns(80);
        check('play session id: a change of a directly played file\'s stream, stops of transcodes failing: none is sent, and it comes', asked.length === 0
            && t.pm.streamInfos.length === 2 && t.player.currentSrc() === t.pm.streamInfos[1].url, { asked, streams: t.pm.streamInfos.length });
        done(t, 'play session id, a stop that fails');
    }
    {
        // Two changes of a directly played file's stream asked at once, both with the play's own id (line 1723): its
        // retry after an error, and a seek on the failed element. The retry lands as a transcode; the seek's change,
        // landing over it, doesn't wait for a stop of transcodes either, as it didn't without an id. Review round 4.
        const A = book('a1', 30), g = gatedProfile();
        const t = await setup({ items: { a1: A }, own: true, profile: g.profile, pm: { hold: ['stopEncoding'] } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns(80);
        t.rec.declines = true; // jellyfin-web's own retry
        t.media.fail(t.el(), 2);
        await turns(80);
        t.pm.seek(15 * MIN);
        await turns(80);
        const asked = t.pm.changes.length;
        g.release();
        await new Promise(r => setTimeout(r, 300));
        await turns(80);
        const streams = t.pm.streamInfos.filter(s => s.item === A), waits = t.pm.held('stopEncoding');
        check('play session id: two changes asked of a direct play, the first landing as a transcode: the second doesn\'t wait for a stop of transcodes',
            asked === 2 && waits === 0 && streams.length === 3 && streams[1].playMethod === 'Transcode' && t.player.currentSrc() === streams[2].url
            && t.hub.position() === 15 * MIN, { asked, waits, streams: streams.length, at: t.hub.position() / MIN });
        done(t, 'play session id, two changes at once');
    }
    {
        // The retry alone: it lands as a transcode at once, and a seek in that transcode, asked with the transcode's id,
        // still waits for its stop, which the server needs.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, own: true, pm: { hold: ['stopEncoding'] } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns(80);
        t.rec.declines = true; // jellyfin-web's own retry
        t.media.fail(t.el(), 2);
        await new Promise(r => setTimeout(r, 300));
        await turns(80);
        const retried = t.pm.streamInfos.length === 2 && t.pm.streamInfos[1].playMethod === 'Transcode' && t.pm.held('stopEncoding') === 0
            && t.player.currentSrc() === t.pm.streamInfos[1].url;
        t.media.advance(t.el(), 0.5);
        t.pm.seek(20 * MIN);
        await new Promise(r => setTimeout(r, 300));
        await turns(80);
        check('play session id: a direct play\'s retry comes as a transcode at once, and a seek in it still waits for the transcode\'s stop',
            retried && t.pm.held('stopEncoding') === 1 && t.pm.streamInfos.length === 2, { retried, waits: t.pm.held('stopEncoding'), streams: t.pm.streamInfos.map(s => s.playMethod) });
        t.pm.unhold('stopEncoding');
        t.pm.release('stopEncoding');
        await turns(80);
        check('play session id: ...and comes once it is answered', t.pm.streamInfos.length === 3 && t.player.currentSrc() === t.pm.streamInfos[2].url, t.pm.streamInfos.length);
        done(t, 'play session id, a retry then a seek');
    }
    {
        // A direct play's retry and a seek on the failed element are asked at once; the retry lands as a transcode and the
        // seek's stream never comes. A seek in that transcode lands while the first seek is still on its way: the
        // request names the play to stop, so the transcode is stopped first, whichever of the two seeks lands.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, own: true, pm: { hold: ['stopEncoding', 'changeInfo'] } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns(80);
        t.rec.declines = true; // jellyfin-web's own retry
        t.media.fail(t.el(), 2);
        await turns(80);
        t.pm.seek(15 * MIN);
        await new Promise(r => setTimeout(r, 300));
        await turns(80);
        const asked = t.pm.held('changeInfo');
        t.pm.release('changeInfo');
        await new Promise(r => setTimeout(r, 300));
        await turns(80);
        const retried = t.pm.streamInfos.length === 2 && t.pm.streamInfos[1].playMethod === 'Transcode' && t.pm.held('changeInfo') === 1;
        t.pm.unhold('changeInfo');
        t.media.advance(t.el(), 0.5);
        t.pm.seek(20 * MIN);
        await new Promise(r => setTimeout(r, 300));
        await turns(80);
        check('play session id: a seek in a retry\'s transcode, landing while a direct play\'s seek is still on its way, waits for the transcode\'s stop',
            asked === 2 && retried && t.pm.changes.length === 3 && t.pm.streamInfos.length === 2 && t.pm.held('stopEncoding') === 1,
            { asked, retried, changes: t.pm.changes.length, streams: t.pm.streamInfos.length, waits: t.pm.held('stopEncoding'), at: t.hub.position() / MIN });
        t.pm.unhold('stopEncoding');
        t.pm.release('stopEncoding');
        await turns(80);
        check('play session id: ...and lands once it is answered', t.pm.streamInfos.length === 3 && t.hub.position() === 20 * MIN && !t.pm.encodingStops.some(id => /^dogear-/.test(id)),
            { streams: t.pm.streamInfos.length, at: t.hub.position() / MIN, stops: t.pm.encodingStops });
        done(t, 'play session id, a seek in a retry\'s transcode');
    }
    {
        // A transcode has the id the server gave its stream, which the server stops it by (PlaystateController.cs 12.4
        // lines 252-255): the player answers that one, the new stream's after a seek.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, own: true, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A] });
        await turns(80);
        const stream = t.pm.streamInfos[0].playSessionId;
        t.media.advance(t.el(), 5);
        t.clock(10000);
        await turns();
        const reported = [...new Set(t.pm.reports.map(r => r.PlaySessionId))];
        check('play session id: a transcode reports its stream\'s own', /^ps\d+$/.test(stream) && reported.join() === stream && t.player.playSessionId() === stream, { stream, reported });
        t.pm.seek(20 * MIN);
        await new Promise(r => setTimeout(r, 300));
        await turns(80);
        const after = last(t.pm.streamInfos).playSessionId;
        t.pm.stop();
        await turns(80);
        check('play session id: ...and its new stream\'s after a seek, at its Stop too', t.pm.streamInfos.length === 2 && /^ps\d+$/.test(after) && after !== stream
            && reportsOf(t, 'stopped', 'a1').map(r => r.PlaySessionId).join() === after, { stream, after, stopped: reportsOf(t, 'stopped', 'a1').map(r => r.PlaySessionId) });
        done(t, 'play session id, a transcode');
    }
    // ---------------------------------------------------------------- transcodes
    {
        // A transcode started at 10:00 whose clock starts at 0 (relative); the seek's new stream has an absolute clock.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        t.media.starts = url => (/StartTimeTicks=12000000000/.test(url) ? 1200 : 0);
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        const si = t.pm.streamInfos[0];
        check('transcode: jellyfin-web adds the start as transcodingOffsetTicks', si.playMethod === 'Transcode' && si.transcodingOffsetTicks === 10 * MIN && si.playerStartPositionTicks === 10 * MIN);
        check('transcode: a progressive stream from 10:00', /\/stream\.aac\?/.test(si.url) && /StartTimeTicks=6000000000/.test(si.url) && !/#t=/.test(el.getAttribute('src')), si.url);
        check('transcode: position() is the start before the stream has moved', t.hub.position() === 10 * MIN);
        check('transcode: the start report says 10:00', reportsOf(t, 'start')[0].PositionTicks === 10 * MIN, reportsOf(t, 'start')[0].PositionTicks);
        check('transcode: currentTime() is the stream\'s time', t.player.currentTime() === 0, t.player.currentTime());
        t.media.advance(el, 0.2);
        check('transcode: still the start under 300 ms in', t.hub.position() === 10 * MIN && !t.rec.logs.some(l => l.event === 'player stream clock'));
        t.media.advance(el, 0.3);
        check('transcode (relative clock): position() is start + stream time', near(t.hub.position(), 600.5 * S), t.hub.position());
        check('transcode (relative clock): the progress report too', near(lastProgress(t).PositionTicks, 600.5 * S), lastProgress(t).PositionTicks);
        check('transcode (relative clock): decided once', t.rec.logs.filter(l => l.event === 'player stream clock').length === 1
            && t.rec.logs.find(l => l.event === 'player stream clock').data.absolute === false);
        t.media.advance(el, 399.5);
        check('transcode (relative clock): still relative 400 s in (past half the start)', near(t.hub.position(), 1000 * S) && near(lastProgress(t).PositionTicks, 1000 * S), t.hub.position());
        check('transcode: not seekable()', t.player.seekable() === false);
        t.media.setBuffered(el, [[0, 430]]);
        check('transcode (relative clock): buffered ranges in file ticks', JSON.stringify(t.player.getBufferedRanges()) === JSON.stringify([{ start: 600 * S, end: 1030 * S }]), t.player.getBufferedRanges());
        t.pm.seek(20 * MIN);
        check('transcode: pm.seek asks for a new stream', t.pm.nativeSeeks.length === 0 && t.pm.changes.length === 1 && t.pm.changes[0].ticks === 20 * MIN);
        await turns();
        const si2 = t.pm.streamInfos[1];
        check('transcode: the new stream is a transcode from 20:00', si2 && si2.playMethod === 'Transcode' && si2.transcodingOffsetTicks === 20 * MIN
            && /StartTimeTicks=12000000000/.test(si2.url) && t.player.currentSrc() === si2.url, si2 && si2.url);
        check('transcode (absolute clock on the new stream): decided again', near(t.hub.position(), 20 * MIN), t.hub.position());
        t.media.advance(el, 10);
        check('transcode (absolute clock): position() is the stream time', near(t.hub.position(), 1210 * S), t.hub.position());
        check('transcode (absolute clock): the progress report too', near(lastProgress(t).PositionTicks, 1210 * S), lastProgress(t).PositionTicks);
        check('transcode: no stop report for a stream change', reportsOf(t, 'stopped').length === 0);
        done(t, 'transcode relative');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        t.media.starts = url => (isStatic(url) ? 0 : 600);
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        check('transcode (absolute clock): the element starts at 600', el.currentTime === 600);
        check('transcode (absolute clock): position() 10:00 and the start report', t.hub.position() === 10 * MIN && reportsOf(t, 'start')[0].PositionTicks === 10 * MIN, reportsOf(t, 'start')[0].PositionTicks);
        t.media.advance(el, 30);
        check('transcode (absolute clock): 30 s on', t.hub.position() === 630 * S && lastProgress(t).PositionTicks === 630 * S, lastProgress(t).PositionTicks);
        t.media.setBuffered(el, [[600, 650]]);
        check('transcode (absolute clock): buffered ranges not shifted', JSON.stringify(t.player.getBufferedRanges()) === JSON.stringify([{ start: 600 * S, end: 650 * S }]), t.player.getBufferedRanges());
        done(t, 'transcode absolute');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => ({ method: 'Transcode', copyTimestamps: true }) } });
        t.media.starts = url => (isStatic(url) ? 0 : 600);
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        const si = t.pm.streamInfos[0];
        check('copytimestamps: no offset from jellyfin-web', /CopyTimestamps=true/.test(si.url) && si.transcodingOffsetTicks === 0);
        check('copytimestamps: start at 10:00', t.hub.position() === 10 * MIN && reportsOf(t, 'start')[0].PositionTicks === 10 * MIN, reportsOf(t, 'start')[0].PositionTicks);
        check('copytimestamps: currentTime() is the file time', t.player.currentTime() === 600000);
        t.media.advance(el, 30);
        check('copytimestamps: 30 s on', lastProgress(t).PositionTicks === 630 * S, lastProgress(t).PositionTicks);
        done(t, 'copytimestamps');
    }

    {
        // A seek before the first stream plays (a slow transcode start; a skip right after pressing play while another
        // book played, so this player is current: with none, jellyfin-web's seek throws): the new stream's load makes
        // the first play() reject with AbortError, which the player resolves, and jellyfin-web then runs
        // onPlaybackStarted for the first streamInfo, keeping its transcodingOffsetTicks (10:00, not 20:00).
        const A = book('a1', 30), Z = book('z0', 30);
        const t = await setup({ items: { a1: A, z0: Z }, pm: { answer: () => 'Transcode' }, durationOf: url => (/StartTimeTicks=6000000000&/.test(url) ? null : undefined) });
        await t.pm.play({ items: [Z] });
        await turns();
        t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        t.pm.seek(20 * MIN);
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 9.5);
        check('seek before the first stream plays: the element plays the new stream', el.currentSrc === t.pm.streamInfos[2].url && near(t.hub.position(), 1210 * S), t.hub.position());
        check('seek before the first stream plays: progress reports follow the new stream', near(lastProgress(t).PositionTicks, 1210 * S),
            { reported: lastProgress(t).PositionTicks / MIN, offsetKept: t.player.streamInfo.transcodingOffsetTicks / MIN });
        done(t, 'seek before playing');
    }

    // ---------------------------------------------------------------- where a seek lands
    // From the moment a seek is asked the player is where it goes (hub.position; hub.seeking), until it lands: at the
    // element's 'seeked' in direct play, at the play() of jellyfin-web's new stream from there in a transcode (which fires
    // no 'seeking'). DogEar hears of each seek as it lands (hub.seeked: from where, to where).
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 5);
        check('seek (direct): the start at a place is no seek of the listener\'s', t.rec.seeked.length === 0 && t.hub.seeking() === false, t.rec.seeked);
        t.pm.seek(20 * MIN); // Jellyfin's slider: changeStream sets currentTime(ms)
        check('seek (direct): on its way from the moment it is asked, the player where it goes', t.hub.seeking() === true && t.hub.position() === 20 * MIN && t.rec.seeked.length === 0,
            { seeking: t.hub.seeking(), pos: t.hub.position(), seeked: t.rec.seeked });
        await turns();
        check('seek (direct): lands at the element\'s seeked, heard once', t.hub.seeking() === false && t.hub.position() === 20 * MIN
            && JSON.stringify(t.rec.seeked) === JSON.stringify([{ from: 605 * S, to: 20 * MIN }]), t.rec.seeked);
        t.hub.seek(25 * MIN); // DogEar's own
        check('seek (direct): DogEar\'s own, on its way', t.hub.seeking() === true && t.hub.position() === 25 * MIN);
        await turns();
        check('seek (direct): DogEar\'s own lands', t.hub.seeking() === false && t.rec.seeked.length === 2 && t.rec.seeked[1].from === 20 * MIN && t.rec.seeked[1].to === 25 * MIN, t.rec.seeked);
        check('seek (direct): each landing logged', logged(t, 'seeked').length === 2 && logged(t, 'seeked')[0].data.toS === 1200, logged(t, 'seeked'));
        done(t, 'seek lands direct');
    }
    {
        // Jellyfin's slider in a transcode: a new stream from there, which jellyfin-web asks the server for (a round trip
        // each way here) while the old stream plays on.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode', delay: 30 } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await new Promise(r => setTimeout(r, 200));
        await turns();
        const el = t.el(), old = t.player.currentSrc();
        t.media.advance(el, 0.5);
        t.media.advance(el, 29.5);
        t.pm.seek(20 * MIN);
        t.media.advance(el, 1); // the old stream plays on meanwhile
        check('seek (transcode): while the old stream plays on, the player is where the seek goes', t.player.currentSrc() === old && t.hub.seeking() === true
            && t.hub.position() === 20 * MIN && t.rec.seeked.length === 0, { pos: t.hub.position(), seeked: t.rec.seeked });
        for (let i = 0; i < 40 && t.pm.streamInfos.length < 2; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        await turns();
        check('seek (transcode): lands with the new stream\'s play(), heard once', t.player.currentSrc() === t.pm.streamInfos[1].url && t.hub.seeking() === false
            && t.rec.seeked.length === 1 && near(t.rec.seeked[0].from, 630 * S) && t.rec.seeked[0].to === 20 * MIN, t.rec.seeked);
        check('seek (transcode): the element made no seek of its own (no seeking)', !t.media.log.some(e => e.el === el && e.type === 'seeking'));
        t.media.advance(el, 0.5);
        t.media.advance(el, 9.5);
        check('seek (transcode): then the new stream\'s place', near(t.hub.position(), 1210 * S), t.hub.position());
        done(t, 'seek lands transcode');
    }
    {
        // Two seeks before either new stream plays: the first one's stream leaves the second on its way.
        const A = book('a1', 30), g = gatedProfile();
        const t = await setup({ items: { a1: A }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 29.5);
        t.pm.seek(20 * MIN);
        t.pm.seek(25 * MIN);
        let between = null;
        t.player.play = (play => function (streamInfo) {
            const r = play.apply(this, arguments);
            if (streamInfo.playerStartPositionTicks === 20 * MIN) {
                between = { seeking: t.hub.seeking(), pos: t.hub.position(), heard: t.rec.seeked.length };
            }
            return r;
        })(t.player.play);
        g.release();
        await turns();
        check('two seeks (transcode): the first one\'s stream leaves the second on its way', !!between && between.seeking === true && between.pos === 25 * MIN && between.heard === 0, between);
        check('two seeks (transcode): the second lands with its own stream, heard once, from where the first was asked', t.pm.streamInfos.length === 3 && t.hub.seeking() === false
            && t.rec.seeked.length === 1 && near(t.rec.seeked[0].from, 630 * S) && t.rec.seeked[0].to === 25 * MIN, t.rec.seeked);
        done(t, 'two seeks');
    }
    {
        // A seek whose new stream is late (the server slow to answer), then comes.
        const A = book('a1', 30), g = gatedProfile();
        const t = await setup({ items: { a1: A }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 29.5);
        t.pm.seek(20 * MIN);
        await turns();
        t.clock(14000);
        t.media.advance(el, 14);
        check('a seek that doesn\'t land: on its way for 15 s', t.hub.seeking() === true && t.hub.position() === 20 * MIN);
        t.clock(1000);
        t.media.advance(el, 1);
        check('a seek that doesn\'t land: then late, the player where its stream is', t.hub.seeking() === false && near(t.hub.position(), 645 * S)
            && logged(t, 'seek late').length === 1 && t.rec.seeked.length === 0, { pos: t.hub.position(), logs: logged(t, 'seek late') });
        g.release();
        await turns();
        check('a seek that doesn\'t land: lands still when its stream comes, heard once', t.pm.streamInfos.length === 2 && t.hub.seeking() === false
            && t.rec.seeked.length === 1 && near(t.rec.seeked[0].from, 630 * S) && t.rec.seeked[0].to === 20 * MIN, t.rec.seeked);
        done(t, 'seek late');
    }
    {
        // A seek asked before the element knows the file (nothing seekable yet; DogEar's own here, as a chapter picked
        // right after a start): jellyfin-web gets a new stream from there (changeStream). The element's own way to the old
        // stream's start meanwhile is no landing of it.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, durationOf: (url, id) => (isStatic(url) ? null : undefined), pm: { delay: 300 } }); // each server round trip
        t.pm.play({ items: [A], startPositionTicks: 10 * MIN }).catch(() => {});
        for (let i = 0; i < 100 && !t.pm.streamInfos.length; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        const el = t.el();
        check('seek before the metadata: the element can\'t seek yet', !!el && t.player.seekable() === false);
        t.hub.seek(20 * MIN);
        t.media.metadata(el, 1800);
        await turns();
        check('seek before the metadata: the old stream goes to its start, the seek still on its way', el.currentTime === 600 && t.hub.seeking() === true
            && t.hub.position() === 20 * MIN && t.rec.seeked.length === 0, { t: el.currentTime, seeked: t.rec.seeked });
        for (let i = 0; i < 100 && t.pm.streamInfos.length < 2; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        await turns();
        check('seek before the metadata: lands with the new stream from there, heard once', t.pm.streamInfos.length === 2 && t.hub.seeking() === false
            && JSON.stringify(t.rec.seeked) === JSON.stringify([{ from: 10 * MIN, to: 20 * MIN }]), t.rec.seeked);
        done(t, 'seek before metadata');
    }
    // A transcode of a1 (30 min, b2 after it) from `from` minutes, played `played` s, then a seek to `to` minutes whose new
    // stream waits for g.release().
    async function seekWithStreamHeld(from, played, to) {
        const A = book('a1', 30), B = book('b2', 20), g = gatedProfile();
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A, B], startPositionTicks: from * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, played - 0.5);
        t.pm.seek(to * MIN);
        await turns();
        return { t, el, A, B, g };
    }
    // The old stream running out before a seek's new stream comes (jellyfin-web sets isChangingStream only once the
    // server has answered for it): no end of the file, until the seek is late.
    for (const how of ['at the file\'s end', 'cut short']) {
        // A seek back from near the end, or a stream cut short meanwhile: neither is the end, nor an error to retry.
        const { t, el, A, g } = await seekWithStreamHeld(how === 'cut short' ? 10 : 25, 270, 20);
        t.media.finish(el);
        await turns();
        check(`seek (transcode), the old stream ${how} before the new one: no end, no error, the player where the seek goes`, t.rec.ended.length === 0
            && reportsOf(t, 'stopped').length === 0 && t.pm.stops.length === 0 && t.pm.errors.length === 0 && t.player.isChangingStream === false
            && t.hub.seeking() === true && t.hub.position() === 20 * MIN && logged(t, 'end before a seek\'s stream').length === 1,
        { ended: t.rec.ended, errors: t.pm.errors, pos: t.hub.position() });
        g.release();
        await turns();
        const si = t.pm.streamInfos[1];
        check(`seek (transcode), the old stream ${how} before the new one: the seek lands with the new stream, which plays`, t.pm.streamInfos.length === 2
            && si.item === A && si.playerStartPositionTicks === 20 * MIN && t.player.currentSrc() === si.url && t.player.paused() === false
            && t.rec.seeked.length === 1 && t.rec.seeked[0].to === 20 * MIN, { streams: t.pm.streamInfos.length, seeked: t.rec.seeked });
        t.media.advance(el, 0.5);
        t.media.advance(el, 9.5);
        check(`seek (transcode), the old stream ${how} before the new one: on from there in the same file`, near(t.hub.position(), 1210 * S)
            && t.hub.item() === A && t.rec.ended.length === 0 && reportsOf(t, 'stopped').length === 0, { pos: t.hub.position(), ended: t.rec.ended });
        done(t, `seek: old stream ${how}`);
    }
    for (const how of ['play', 'playPause']) {
        // Play while the old stream, run out, waits for a seek's new stream (it shows paused, as the 'pause' before
        // 'ended' always leaves it): the old stream isn't replayed from its start; the new stream's play lands the seek.
        const { t, el, A, g } = await seekWithStreamHeld(25, 270, 20);
        t.media.finish(el);
        await turns();
        const before = el.currentTime;
        if (how === 'play') {
            t.pm.unpause();
        } else {
            t.pm.playPause();
        }
        await turns();
        check(`${how} while a run-out stream waits for a seek's new one: the old stream isn't replayed`, before > 0 && el.currentTime === before && el.paused === true
            && t.hub.position() === 20 * MIN && t.hub.seeking() === true && t.rec.ended.length === 0 && logged(t, 'play before the new stream').length === 1,
        { before, now: el.currentTime, paused: el.paused, pos: t.hub.position() });
        g.release();
        await turns();
        const si = t.pm.streamInfos[1];
        check(`${how} while a run-out stream waits for a seek's new one: the seek lands with the new stream, which plays`, t.pm.streamInfos.length === 2
            && si.item === A && si.playerStartPositionTicks === 20 * MIN && t.player.currentSrc() === si.url && t.player.paused() === false
            && t.rec.seeked.length === 1 && t.rec.seeked[0].to === 20 * MIN, { streams: t.pm.streamInfos.length, seeked: t.rec.seeked });
        done(t, `seek: ${how} while the end waits`);
    }
    {
        // Play once the seek is late but before waitsForSeek's timer runs (a hidden page's timers come late): the old
        // stream isn't replayed either; the timer then ends the file.
        const { t, el, B } = await seekWithStreamHeld(25, 270, 20);
        t.media.finish(el);
        await turns();
        const before = el.currentTime, now = t.w.Date.now;
        t.w.Date.now = () => now() + 15300;
        t.pm.unpause();
        await turns();
        t.w.Date.now = now;
        check('play once the seek is late, its timer not run yet: the old stream isn\'t replayed', before > 0 && el.currentTime === before
            && el.ended === true && t.rec.ended.length === 0 && logged(t, 'play before the new stream').length === 1,
        { before, now: el.currentTime, ended: t.rec.ended });
        t.clock(15300);
        await turns();
        check('play once the seek is late, its timer not run yet: then the timer ends the file, and the next plays', t.rec.ended.length === 1
            && t.pm.streamInfos.length === 2 && t.pm.streamInfos[1].item === B, { ended: t.rec.ended, streams: t.pm.streamInfos.length });
        done(t, 'seek: play late, before the timer');
    }
    {
        // No new stream comes (the server never answers): once the seek is late, the end is the old stream's after all.
        const { t, el, B, g } = await seekWithStreamHeld(25, 270, 20);
        t.media.finish(el);
        t.clock(14000);
        await turns();
        check('the old stream at its end, no new stream: no end while the seek is on its way', t.rec.ended.length === 0 && reportsOf(t, 'stopped').length === 0
            && t.hub.seeking() === true, t.rec.ended);
        t.clock(1000);
        const stop = reportsOf(t, 'stopped', 'a1');
        check('the old stream at its end, no new stream: once the seek is late, the end of the file', logged(t, 'seek late').length === 1 && t.rec.ended.length === 1
            && t.rec.ended[0].full === true && t.rec.ended[0].ticks === 30 * MIN && stop.length === 1 && stop[0].PositionTicks === 30 * MIN
            && t.pm.stops.length === 1 && t.pm.stops[0].nextItem === B, { ended: t.rec.ended, stop: stop.map(r => r.PositionTicks) });
        await turns();
        check('the old stream at its end, no new stream: then the next file plays', t.pm.streamInfos.length === 2 && t.pm.streamInfos[1].item === B
            && t.player.currentSrc() === t.pm.streamInfos[1].url);
        g.release();
        await turns();
        check('the old stream at its end, no new stream: coming after all, it isn\'t played', t.pm.streamInfos.length === 3 && t.hub.item() === B
            && t.player.currentSrc() === t.pm.streamInfos[1].url && t.rec.seeked.length === 0 && t.rec.ended.length === 1, t.pm.streamInfos.map(s => s.item.Id));
        done(t, 'seek: old stream ended, no new stream');
    }
    {
        // The old stream failing (the old transcode stopped) before the new one comes: no error for jellyfin-web to retry
        // from the old place; the seek lands with the new stream.
        const { t, el, A, g } = await seekWithStreamHeld(10, 270, 20);
        t.media.fail(el, 2);
        await turns();
        check('seek (transcode), the old stream failing before the new one: no error, the player where the seek goes', t.pm.errors.length === 0
            && t.rec.ended.length === 0 && reportsOf(t, 'stopped').length === 0 && t.hub.position() === 20 * MIN
            && logged(t, 'error before a seek\'s stream').length === 1, { errors: t.pm.errors, pos: t.hub.position() });
        g.release();
        await turns();
        check('seek (transcode), the old stream failing before the new one: the seek lands with the new stream, which plays', t.pm.streamInfos.length === 2
            && t.pm.streamInfos[1].item === A && t.player.currentSrc() === t.pm.streamInfos[1].url && t.rec.seeked.length === 1 && t.rec.seeked[0].to === 20 * MIN
            && t.pm.errors.length === 0, { streams: t.pm.streamInfos.length, seeked: t.rec.seeked });
        t.clock(15000);
        check('seek (transcode), the old stream failing before the new one: nothing more once the seek would have been late', t.pm.errors.length === 0
            && t.rec.ended.length === 0, t.pm.errors);
        done(t, 'seek: old stream failed');
    }
    {
        // No new stream comes: once the seek is late, the old stream's error is jellyfin-web's to answer after all.
        const { t, el } = await seekWithStreamHeld(10, 270, 20);
        t.media.fail(el, 2);
        t.clock(14000);
        await turns();
        check('the old stream failing, no new stream: no error while the seek is on its way', t.pm.errors.length === 0, t.pm.errors);
        t.clock(1000);
        check('the old stream failing, no new stream: once the seek is late, the error', logged(t, 'seek late').length === 1 && t.pm.errors.length === 1
            && t.pm.errors[0].type === 'NETWORK_ERROR', t.pm.errors);
        done(t, 'seek: old stream failed, no new stream');
    }
    {
        // A second seek while the end waits: it waits for the second one, late 15 s after it was asked.
        const { t, el, B, g } = await seekWithStreamHeld(25, 270, 20);
        t.media.finish(el);
        t.clock(5000);
        t.pm.seek(22 * MIN);
        t.clock(10000);
        await turns();
        check('a second seek while the end waits: no end when the first is late', t.rec.ended.length === 0 && t.hub.seeking() === true
            && t.hub.position() === 22 * MIN, { ended: t.rec.ended, pos: t.hub.position() });
        t.clock(5000);
        check('a second seek while the end waits: the end once it is late too', t.rec.ended.length === 1 && t.rec.ended[0].full === true
            && reportsOf(t, 'stopped', 'a1').length === 1, t.rec.ended);
        g.release();
        await turns();
        check('a second seek while the end waits: neither stream is played after it', t.pm.streamInfos.length === 4 && t.hub.item() === B
            && t.rec.seeked.length === 0, t.pm.streamInfos.map(s => s.item.Id));
        done(t, 'seek: second seek while the end waits');
    }
    {
        // A Stop while the end waits: heard as ever, and no end; the seek's stream, coming after, isn't played.
        const { t, el, B, g } = await seekWithStreamHeld(25, 270, 20);
        t.media.finish(el);
        await turns();
        await t.pm.stop();
        check('a Stop while the end waits: heard, not an end', t.rec.ended.length === 0 && reportsOf(t, 'stopped', 'a1').length === 1 && t.pm.stops.length === 1
            && t.pm.stops[0].nextItem === null && t.pm.getCurrentPlayer() === null && t.hub.item() === null && t.hub.seeking() === false, t.rec.ended);
        t.clock(15000);
        g.release();
        await turns();
        check('a Stop while the end waits: nothing after it', t.rec.ended.length === 0 && t.pm.stops.length === 1 && t.pm.streamInfos.length === 2
            && el.getAttribute('src') === null && t.hub.item() === null && t.rec.seeked.length === 0, { ended: t.rec.ended, streams: t.pm.streamInfos.length });
        done(t, 'seek: stop while the end waits');
    }
    {
        // A seek to the file's end while the end waits: its new stream ends at once, and that is the end.
        const { t, el, B, g } = await seekWithStreamHeld(25, 240, 30);
        t.media.finish(el);
        await turns();
        const waited = t.rec.ended.length === 0;
        g.release();
        await turns();
        t.media.finish(el);
        check('a seek to the end while the end waits: the new stream\'s end is the end of the file', waited && t.rec.seeked.length === 1
            && t.rec.seeked[0].to === 30 * MIN && t.rec.ended.length === 1 && t.rec.ended[0].full === true && t.rec.ended[0].ticks === 30 * MIN
            && t.pm.stops.length === 1 && t.pm.stops[0].nextItem === B, { waited, seeked: t.rec.seeked, ended: t.rec.ended });
        await turns();
        check('a seek to the end while the end waits: then the next file plays', last(t.pm.streamInfos).item === B && t.hub.item() === B);
        done(t, 'seek: to the end while the end waits');
    }
    {
        // Direct play: a seek asked before the element could seek goes through a new stream too, and the file running out
        // before it comes waits for it the same way.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, durationOf: (url, id) => (isStatic(url) ? null : undefined), pm: { delay: 300 } });
        t.pm.play({ items: [A, B], startPositionTicks: 29 * MIN }).catch(() => {});
        for (let i = 0; i < 100 && !t.pm.streamInfos.length; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        const el = t.el();
        t.hub.seek(20 * MIN);
        t.media.metadata(el, 1800);
        await turns();
        t.media.finish(el);
        check('direct, a seek through a new stream: the file running out before it is no end', t.rec.ended.length === 0 && reportsOf(t, 'stopped').length === 0
            && t.hub.position() === 20 * MIN, t.rec.ended);
        for (let i = 0; i < 100 && t.pm.streamInfos.length < 2; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        await turns();
        check('direct, a seek through a new stream: lands with it, in the same file', t.pm.streamInfos.length === 2 && t.pm.streamInfos[1].item === A
            && t.rec.seeked.length === 1 && t.rec.seeked[0].to === 20 * MIN && t.rec.ended.length === 0 && t.hub.item() === A, t.rec.seeked);
        done(t, 'seek: direct through a new stream, file ran out');
    }
    {
        // The element's own seek to the end (direct play) brings no new stream: the end it runs into is the file's.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B } });
        await t.pm.play({ items: [A, B], startPositionTicks: 29 * MIN });
        await turns();
        const el = t.el();
        t.pm.seek(30 * MIN);
        t.media.finish(el); // before the element's 'seeked'
        check('direct, the element\'s own seek to the end: the end of the file', t.rec.ended.length === 1 && t.rec.ended[0].full === true
            && t.rec.ended[0].ticks === 30 * MIN && logged(t, 'end before a seek\'s stream').length === 0, t.rec.ended);
        await turns();
        check('direct, the element\'s own seek to the end: the next file plays', last(t.pm.streamInfos).item === B);
        done(t, 'seek: direct to the end');
    }
    // The position jellyfin-web reads (currentTime, its getCurrentTicks: `playbackmanager.js`, 12.4 line 2277) is where a
    // seek on its way goes too. Its fast-forward and rewind go on from there where DogEar leaves them to it (seekRelative,
    // line 1681).
    {
        const A = book('a1', 30), g = gatedProfile();
        const t = await setup({ items: { a1: A }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 29.5);
        t.pm.seekRelative(30 * S);
        const between = t.pm.getCurrentTicks();
        t.pm.seekRelative(30 * S);
        check('two skips in a transcode within the server\'s round trip: the second goes on from where the first goes', between === 660 * S
            && JSON.stringify(t.pm.changes.map(c => c.ticks / S)) === '[660,690]', { between: between / S, changes: t.pm.changes.map(c => c.ticks / S) });
        g.release();
        await turns();
        check('two skips in a transcode within the server\'s round trip: lands where the second goes', t.hub.position() === 690 * S
            && t.pm.getCurrentTicks() === 690 * S && last(t.rec.seeked).to === 690 * S, { pos: t.hub.position() / S, seeked: t.rec.seeked.map(s => s.to / S) });
        done(t, 'seek: two skips on their way');
    }
    // Jellyfin's fast-forward and rewind ask DogEar first (hub.skipAsked), and are Jellyfin's when it takes neither.
    for (const [what, answer, at] of [['DogEar takes them', () => true, 600], ['DogEar lets them be', () => false, 630], ['no DogEar on the page', undefined, 630]]) {
        const A = book('a1', 30), t = await setup({ items: { a1: A } }), asked = [];
        t.hub.skipAsked = answer && (way => { asked.push(way); return answer(); });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        t.pm.fastForward();
        await turns();
        const forward = t.el().currentTime;
        t.pm.rewind();
        await turns();
        check(`Jellyfin's fast-forward and rewind, ${what}`, asked.join() === (answer ? '1,-1' : '') && near(forward, at, 1)
            && near(t.el().currentTime, at === 600 ? 600 : 620, 1), { asked, forward, back: t.el().currentTime });
        done(t, 'seek: Jellyfin\'s skips, ' + what);
    }
    {
        const { t } = await seekWithStreamHeld(10, 30, 20);
        await t.pm.stop();
        const stop = reportsOf(t, 'stopped', 'a1');
        check('a Stop before a seek\'s stream comes (transcode): reported where the seek goes', stop.length === 1 && stop[0].PositionTicks === 20 * MIN,
            stop.map(r => r.PositionTicks / S));
        done(t, 'seek: stop before its stream');
    }

    // ---------------------------------------------------------------- ends
    {
        // A transcode that ends a minute short of the run time: the whole file.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A, B], startPositionTicks: 25 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 239.5);
        check('end (transcode): at 29:00', near(t.hub.position(), 29 * MIN));
        t.media.finish(el);
        check('end (transcode, a minute short): hub.ended, full, at the run time',
            t.rec.ended.length === 1 && t.rec.ended[0].itemId === 'a1' && t.rec.ended[0].full === true && t.rec.ended[0].ticks === 30 * MIN, t.rec.ended);
        const stop = reportsOf(t, 'stopped', 'a1');
        check('end (transcode): the stop report says the whole run time', stop.length === 1 && stop[0].PositionTicks === 30 * MIN, stop.map(r => r.PositionTicks));
        check('end (transcode): playbackstop names the next file', t.pm.stops.length === 1 && t.pm.stops[0].nextItem === B);
        check('end (transcode): no error', t.pm.errors.length === 0);
        await turns();
        check('end (transcode): the next file plays', t.pm.streamInfos.length === 2 && t.pm.streamInfos[1].item === B && t.player.currentSrc() === t.pm.streamInfos[1].url);
        const stops = reportsOf(t, 'stopped', 'a1');
        check('end: jellyfin-web\'s second stop report (starting the next file) says where it stopped too',
            stops.length === 2 && stops[1].via === 'changing' && stops[1].PositionTicks === 30 * MIN, stops.map(r => [r.via, r.PositionTicks]));
        check('end: the next file\'s start report', reportsOf(t, 'start', 'b2').length === 1 && reportsOf(t, 'start', 'b2')[0].PositionTicks === 0);
        check('end: the next file starts from its beginning, unpaused', t.hub.position() === 0 && t.player.paused() === false);
        done(t, 'end transcode');
    }
    {
        // Direct play of a file 3 minutes shorter than Jellyfin measured.
        const A = book('a1', 33), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, durationOf: (url, id) => (id === 'a1' && isStatic(url) ? 1800 : undefined) });
        await t.pm.play({ items: [A, B] });
        await turns();
        const el = t.el();
        check('end (direct): hub.fileLength() is the element\'s', t.hub.fileLength() === 1800 * S);
        t.media.advance(el, 1000);
        t.media.finish(el);
        check('end (direct, at the element\'s real duration): full', t.rec.ended.length === 1 && t.rec.ended[0].full === true && t.rec.ended[0].ticks === 33 * MIN, t.rec.ended);
        check('end (direct): the stop report says the run time', reportsOf(t, 'stopped', 'a1')[0].PositionTicks === 33 * MIN, reportsOf(t, 'stopped', 'a1')[0].PositionTicks);
        check('end (direct): no error', t.pm.errors.length === 0);
        await turns();
        check('end (direct): the next file plays', t.pm.streamInfos.length === 2 && t.pm.streamInfos[1].item === B);
        done(t, 'end direct');
    }
    // A transcode of the first of two books, cut 10 minutes short.
    async function cutShort(pm, profile) {
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup(Object.assign({ items: { a1: A, b2: B }, pm: Object.assign({ answer: () => 'Transcode' }, pm) }, profile && { profile }));
        await t.pm.play({ items: [A, B] });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 1199.5);
        t.media.finish(el);
        return { t, el, A, B };
    }
    {
        // Retried from there; cut short again at the same place: the end.
        const { t, el, B } = await cutShort();
        check('cut short: not an end', t.rec.ended.length === 0 && reportsOf(t, 'stopped').length === 0, t.rec.ended);
        check('cut short: an error to jellyfin-web, which retries from 20:00', t.pm.errors.length === 1 && t.pm.errors[0].type === 'NETWORK_ERROR'
            && t.pm.errors[0].retried === true && t.pm.errors[0].ticks === 20 * MIN, t.pm.errors);
        await turns();
        const si = t.pm.streamInfos[1];
        check('cut short: a new transcode from 20:00', si && si.playMethod === 'Transcode' && si.playerStartPositionTicks === 20 * MIN && t.pm.changes[0].params.EnableDirectPlay === false, si && si.url);
        check('cut short: the profile is asked for again as a retry', t.deps.appHost.profileCalls.some(c => c.options && c.options.isRetry === true));
        check('cut short: playing again from 20:00', t.player.currentSrc() === si.url && t.hub.position() === 20 * MIN && t.player.paused() === false);
        t.media.advance(el, 0.5);
        t.media.finish(el);
        check('cut short again at the same place: the end of the file, not full',
            t.rec.ended.length === 1 && t.rec.ended[0].full === false && near(t.rec.ended[0].ticks, 20 * MIN + 0.5 * S), t.rec.ended);
        check('cut short again: no second retry', t.pm.errors.length === 1);
        check('cut short again: the stop report says where', near(reportsOf(t, 'stopped', 'a1')[0].PositionTicks, 20 * MIN + 0.5 * S), reportsOf(t, 'stopped', 'a1').map(r => r.PositionTicks));
        await turns();
        check('cut short again: the next file plays', last(t.pm.streamInfos).item === B);
        done(t, 'cut short');
    }
    for (const declines of [false, true]) {
        // The same end with the server away (rec.away): jellyfin-web hears of it at DogEar's ask, as it was found to be then:
        // read once more, the stream would be cut short a third time. A Play that DogEar doesn't ask for tells it too.
        const { t, el, A, B } = await cutShort();
        await turns();
        t.media.advance(el, 0.5);
        t.rec.away = true;
        t.media.finish(el);
        await turns();
        const how = declines ? 'a Play DogEar doesn\'t ask for' : 'DogEar\'s ask';
        check(`cut short again with the server away (${how}): the end waits`, t.rec.ends.length === 1 && t.rec.ended.length === 0 && t.hub.item() === A && t.hub.brokeOff() === true
            && t.pm.stops.length === 0, { ends: t.rec.ends, ended: t.rec.ended });
        if (declines) {
            t.rec.declines = true;
            t.pm.unpause();
        } else {
            t.hub.askAgain();
        }
        await turns();
        check(`cut short again with the server away (${how}): then it is the end, as found, and the next file plays`, t.rec.ended.length === 1 && t.rec.ended[0].full === false
            && near(t.rec.ended[0].ticks, 20 * MIN + 0.5 * S) && t.pm.errors.length === 1 && last(t.pm.streamInfos).item === B, { ended: t.rec.ended, errors: t.pm.errors.length });
        done(t, 'cut short again, the server away, ' + how);
    }
    // A transcode cut 10 minutes short, its retry held back before the server answers for it (or at
    // hold, one of the fake's steps).
    async function cutShortWithRetryHeld(hold) {
        const g = gatedProfile();
        const { t, el } = await cutShort({ hold }, hold ? undefined : g.profile);
        await turns();
        return { t, el, g };
    }
    {
        // Play while the retry is on its way (the button shows Play: an element at its end is paused): the old stream
        // isn't played again from its start; the retry plays on from there.
        const { t, el, g } = await cutShortWithRetryHeld();
        const at = el.currentTime;
        t.pm.unpause();
        await turns();
        check('cut short, Play before the retry\'s stream: the old stream isn\'t replayed', el.ended === true && el.currentTime === at && t.hub.position() === 20 * MIN
            && t.pm.errors.length === 1, { ended: el.ended, at: el.currentTime, errors: t.pm.errors.length });
        g.release();
        await turns();
        check('cut short, Play before the retry\'s stream: it then plays from 20:00', t.pm.streamInfos.length === 2 && t.player.currentSrc() === t.pm.streamInfos[1].url
            && t.hub.position() === 20 * MIN && t.player.paused() === false && t.rec.ended.length === 0, { pos: t.hub.position(), paused: t.player.paused() });
        done(t, 'cut short, play before the retry');
    }
    {
        // The retry stuck in jellyfin-web's change of stream (the old transcode's stop never answered, which leaves
        // isChangingStream set): Play waits for it in its first 15 s, then asks again, from 20:00.
        const { t, el } = await cutShortWithRetryHeld(['stopEncoding']);
        const changing = t.player.isChangingStream === true && t.pm.held('stopEncoding') === 1;
        t.pm.unpause();
        await turns();
        check('cut short, Play during the change of stream: the old stream isn\'t replayed, nor retried again', changing && el.ended === true && t.pm.changes.length === 1,
            { changing, ended: el.ended, changes: t.pm.changes.length });
        t.clock(16000);
        t.pm.unpause();
        await turns();
        check('cut short, the change of stream stuck: Play 15 s on asks again, from 20:00', t.pm.changes.length === 2 && t.pm.held('stopEncoding') === 2 && el.ended === true, t.pm.changes.length);
        t.pm.unhold('stopEncoding');
        t.pm.release('stopEncoding');
        await turns();
        check('cut short, the change of stream stuck: it plays from 20:00', t.player.paused() === false && t.hub.position() === 20 * MIN && t.rec.ended.length === 0,
            { paused: t.player.paused(), pos: t.hub.position() });
        done(t, 'cut short, a change stuck');
    }
    {
        // A seek whose change of stream is stuck, the old stream then played on to the file's end: Play there waits for
        // endAfterChange, which ends the file; the place sought long ago isn't asked for again.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, pm: { answer: () => 'Transcode', hold: ['stopEncoding'] } });
        await t.pm.play({ items: [A, B], startPositionTicks: 25 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.pm.seek(5 * MIN);
        await turns();
        t.clock(20000);
        t.media.advance(el, 299.5);
        t.media.finish(el);
        await turns();
        const asked = t.pm.changes.length;
        t.pm.unpause();
        await turns();
        check('a seek stuck long ago, the old stream at the file\'s end: Play doesn\'t go back to its place', asked === 1 && t.pm.changes.length === 1 && el.ended === true,
            { asked, changes: t.pm.changes.length, ended: el.ended });
        t.clock(15000);
        check('a seek stuck long ago, the old stream at the file\'s end: the file ends', t.rec.ended.length === 1 && t.rec.ended[0].full === true, t.rec.ended);
        t.pm.unhold('stopEncoding');
        t.pm.release('stopEncoding');
        await turns();
        done(t, 'stuck seek, the end');
    }
    {
        // The device's clock set back an hour as the stream is cut: the 15 s stay 15 s (hub.clock).
        const { t, el, g } = await cutShortWithRetryHeld();
        const now = t.w.Date.now;
        t.w.Date.now = () => now() - 3600000;
        t.clock(1000);
        t.pm.unpause();
        t.clock(16000);
        t.pm.unpause();
        await turns();
        check('cut short, the clock set back: Play still asks again once the retry is late', t.pm.changes.length === 2 && el.ended === true, t.pm.changes.length);
        g.release();
        await turns();
        done(t, 'cut short, the clock set back');
    }
    {
        // The file's start picked so, in a file whose stream started elsewhere: jellyfin-web takes a place of 0 for none
        // (`getCurrentTicks(player) || streamInfo.playerStartPositionTicks`, playbackmanager.js 12.4 line 3513).
        const A = book('a1', 30), g = gatedProfile();
        const t = await setup({ items: { a1: A }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 599.5);
        t.media.finish(el);
        await turns();
        t.pm.seek(0);
        await turns();
        t.clock(16000);
        t.pm.unpause();
        await turns();
        g.release();
        await turns();
        check('cut short, then the file\'s start picked, both late: Play plays from the start', near(t.hub.position(), 0, 10 * TICKS / 1000) && t.player.paused() === false
            && el.ended === false && last(t.pm.changes).ticks <= TICKS / 1000, { pos: t.hub.position(), paused: t.player.paused(), changes: t.pm.changes.map(c => c.ticks) });
        done(t, 'cut short, the start picked');
    }
    {
        // A place picked once the stream was cut, its stream late too: Play asks for it again, not for the cut.
        const { t, el, g } = await cutShortWithRetryHeld();
        t.pm.seek(5 * MIN);
        await turns();
        t.clock(16000);
        t.pm.unpause();
        await turns();
        g.release();
        await turns();
        check('cut short, then a place picked, both late: Play plays from the place', t.hub.position() === 5 * MIN && t.player.paused() === false && el.ended === false
            && t.rec.ended.length === 0, { pos: t.hub.position(), paused: t.player.paused() });
        done(t, 'cut short, a place picked');
    }
    {
        // No retry comes (the server never answers): Play, once it is late, asks for one again.
        const { t, el, g } = await cutShortWithRetryHeld();
        t.clock(14000);
        t.pm.unpause();
        await turns();
        check('cut short, no retry comes: Play in its first 15 s asks for no other', t.pm.errors.length === 1 && el.ended === true, t.pm.errors.length);
        t.clock(1000);
        t.pm.unpause();
        t.pm.unpause();
        await turns();
        check('cut short, no retry comes: then Play asks again, once, from 20:00, as a retry of this player\'s own (no seek, which SyncPlay would send its group)', t.pm.changes.length === 2
            && t.pm.errors.length === 2 && t.pm.errors[1].ticks === 20 * MIN && t.hub.position() === 20 * MIN && el.ended === true && t.rec.ended.length === 0, t.pm.changes);
        g.release();
        await turns();
        check('cut short, no retry comes: once the server answers, one of the two plays from 20:00', t.player.currentSrc() === t.pm.streamInfos[1].url && t.hub.position() === 20 * MIN
            && t.player.paused() === false && t.rec.ended.length === 0, { pos: t.hub.position() });
        done(t, 'cut short, no retry');
    }
    for (const how of ['a Play', 'a Play, then a Pause']) {
        // The network drops as the book plays: no retry comes, and Play is pressed 8 s on. It counts once the retry is late,
        // unless the listener paused again.
        const { t, el } = await cutShortWithRetryHeld();
        t.clock(8000);
        t.pm.unpause();
        if (how !== 'a Play') {
            t.pm.pause();
        }
        await turns();
        const asked = t.pm.changes.length;
        t.clock(7000);
        await turns();
        const plays = how === 'a Play' ? 1 : 0;
        check(`cut short, no retry comes, ${how} in its first 15 s: ${plays ? 'the stream is asked for again' : 'nothing more'} once they are over`, asked === 1 && t.pm.changes.length === 1 + plays
            && el.ended === true && t.rec.ended.length === 0, { asked, changes: t.pm.changes.length });
        done(t, 'cut short, ' + how);
    }
    {
        // Resumed at 20:00 in direct play, then moved to the file's start as its stream breaks: the retry starts there, not
        // where the stream had started.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, declines: true });
        await t.pm.play({ items: [A], startPositionTicks: 20 * MIN });
        await turns();
        t.media.advance(t.el(), 5);
        t.pm.seek(0);
        t.media.fail(t.el(), 2);
        await turns();
        check('a stream that fails at the file\'s very start: retried from there, not from where it had started', t.pm.errors.length === 1 && last(t.pm.changes).ticks <= TICKS / 1000,
            t.pm.changes.map(c => c.ticks));
        done(t, 'failed at the start');
    }
    {
        // A short file (its opening, its credits): two minutes short is more than the whole of it, so a fifth counts.
        const A = book('a1', 1.5), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A, B] });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 9.5);
        t.media.finish(el);
        check('cut short (a 90 s file, at 0:10): not an end, retried from there', t.rec.ended.length === 0 && t.pm.errors.length === 1
            && t.pm.errors[0].retried === true && t.pm.errors[0].ticks === 10 * S, { ended: t.rec.ended, errors: t.pm.errors });
        await turns();
        t.media.advance(el, 0.5);
        t.media.advance(el, 64.5);
        t.media.finish(el);
        check('end (a 90 s file, 15 s short): the whole file', t.rec.ended.length === 1 && t.rec.ended[0].full === true && t.rec.ended[0].ticks === 90 * S, t.rec.ended);
        done(t, 'cut short, a short file');
    }
    {
        // A last file measured too long (a VBR MP3, 5:00 measured as 6:30): a transcode ends twice at the same place,
        // and the book is over, as on the server.
        const A = book('a1', 6.5);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A] });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 299.5);
        t.media.finish(el);
        check('end (measured 90 s too long): retried once', t.rec.ended.length === 0 && t.pm.errors.length === 1, t.rec.ended);
        await turns();
        t.media.advance(el, 0.5);
        t.media.finish(el);
        check('end (measured 90 s too long): there again, the whole file', t.rec.ended.length === 1 && t.rec.ended[0].full === true && t.rec.ended[0].ticks === 390 * S, t.rec.ended);
        done(t, 'measured too long');
    }
    {
        // A transcode really cut twice near a last file's end, its retry playing 8 s between: not the end, retried again.
        const A = book('a1', 5);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A] });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 199.5);
        t.media.finish(el);
        await turns();
        t.media.advance(el, 0.5);
        t.media.advance(el, 7.5);
        t.media.finish(el);
        await turns();
        check('cut short twice, 8 s apart: no end of the file, retried from there', t.rec.ended.length === 0 && t.pm.errors.length === 2 && t.hub.position() === 208 * S
            && t.player.paused() === false, { ended: t.rec.ended, errors: t.pm.errors, pos: t.hub.position() });
        done(t, 'cut short twice');
    }
    {
        // Measured 70 s too long (5:00, really 3:50): the retry finds nothing at all (an empty stream, which the element
        // refuses), and the file is over all the same.
        const A = book('a1', 5), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A, B] });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 229.5);
        t.media.playRejects = url => (idOf(url) === 'a1' ? 'NotSupportedError' : null);
        t.media.finish(el);
        await turns();
        check('end (measured 70 s too long), the retry an empty stream: the whole file, no error', t.rec.ended.length === 1 && t.rec.ended[0].full === true && t.pm.errors.length === 1,
            { ended: t.rec.ended, errors: t.pm.errors });
        check('end (measured 70 s too long), the retry an empty stream: the next file plays', last(t.pm.streamInfos).item === B && t.player.paused() === false && t.hub.item() === B
            && reportsOf(t, 'stopped', 'a1').length >= 1);
        done(t, 'measured too long, an empty retry');
    }
    {
        // Cut in a short file's second half, and the retry's stream breaks off before it plays: no empty stream, so not the
        // file's end. Nor is jellyfin-web answered: it would retry at once, twice, and then stop the book (seen live). It
        // is a break, DogEar's to ask for again (hub.streamLost), and Play 15 s on asks too.
        const A = book('a1', 5), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A, B] });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 189.5);
        let broke = 0;
        t.media.fails = () => (broke++ ? 0 : 2); // a browser that calls it a network error
        t.media.finish(el);
        await turns();
        check('cut short, the retry\'s stream broken off before it plays: no end of the file, and jellyfin-web isn\'t told, which would retry at once', broke === 1
            && t.rec.ended.length === 0 && t.pm.errors.length === 1 && t.hub.item() === A && t.hub.position() === 190 * S && t.hub.brokeOff() === true
            && t.player.isChangingStream === false, { broke, ended: t.rec.ended, errors: t.pm.errors.length, pos: t.hub.position(), brokeOff: t.hub.brokeOff() });
        check('cut short, the retry\'s stream broken off before it plays: DogEar is told of both breaks', t.rec.lost.length === 2, t.rec.lost.length);
        t.clock(16000);
        t.pm.unpause();
        await turns();
        check('cut short, the retry\'s stream broken off before it plays: Play 15 s on asks again, and it plays from there', broke === 2 && t.pm.errors.length === 2
            && t.rec.ended.length === 0 && t.hub.item() === A && t.hub.position() === 190 * S && t.player.paused() === false, { broke, errors: t.pm.errors, pos: t.hub.position() });
        done(t, 'cut short, a retry broken off');
    }
    {
        // Cut far from the end, and every new stream fails as it starts, as Chromium reports one cut off or refused there
        // (not supported): no end of the file, the book isn't stopped, and each ask made later (a Play here) is retried:
        // jellyfin-web's two retries, counted in the stream's address, are not used up by a lost connection.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A, B] });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 1199.5);
        t.media.playRejects = 'NotSupportedError';
        t.media.finish(el);
        await turns();
        check('cut short, the retry fails as it starts: no end of the file, jellyfin-web isn\'t told, and the book isn\'t stopped', t.rec.ended.length === 0
            && t.pm.errors.length === 1 && t.pm.errors[0].retried === true && t.hub.item() === A && reportsOf(t, 'stopped').length === 0 && t.pm.messages.length === 0,
        { ended: t.rec.ended, errors: t.pm.errors, messages: t.pm.messages });
        for (let i = 0; i < 4; i++) {
            t.clock(16000);
            t.pm.unpause();
            await turns();
        }
        check('cut short, every new stream fails as it starts: each Play 15 s on is retried, none of jellyfin-web\'s two used up', t.pm.errors.length === 5
            && t.pm.errors.every(e => e.retried === true) && t.hub.item() === A && reportsOf(t, 'stopped').length === 0 && t.rec.ended.length === 0, { errors: t.pm.errors });
        t.media.playRejects = null;
        t.clock(16000);
        t.pm.unpause();
        await turns();
        check('cut short, every new stream fails as it starts: it plays from 20:00 once one comes', t.player.paused() === false && t.hub.position() === 20 * MIN
            && t.hub.brokeOff() === false && t.rec.ended.length === 0, { pos: t.hub.position(), paused: t.player.paused() });
        done(t, 'cut short, a failed retry');
    }
    {
        // A new stream that fails to decode as it starts is the file's matter, not the connection's: jellyfin-web is told,
        // as ever. So is a first stream's failure, of a file that never played here, which DogEar isn't told of.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A] });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 1199.5);
        t.media.playRejects = 'MediaDecodeError';
        t.media.finish(el);
        await turns();
        check('cut short, the retry fails to decode as it starts: jellyfin-web is told, as ever', t.pm.errors.length === 3 && t.pm.errors[1].retried === true, t.pm.errors);
        done(t, 'cut short, a retry that fails to decode');
        const u = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        u.media.playRejects = 'NotSupportedError';
        await u.pm.play({ items: [A] }).catch(() => {});
        await turns();
        check('a first stream that fails as it starts, of a file never heard here: jellyfin-web is told, DogEar isn\'t', u.pm.errors.length >= 1 && u.rec.lost.length === 0,
            { errors: u.pm.errors, lost: u.rec.lost.length });
        done(u, 'a first stream fails');
    }
    {
        // Cut far from the end, the retry's request never answered (the server away), and the stream asked for 15 s on
        // ends at once: the server may be away again, so it is a break, not the file's end, which would skip the rest.
        // The retry that follows it counts as any other: ending at once too, it is the file's end.
        const { t, el, g } = await cutShortWithRetryHeld();
        t.clock(16000);
        t.pm.unpause();
        await turns();
        g.release();
        await turns();
        const plays = t.player.paused() === false && t.hub.position() === 20 * MIN, errors = t.pm.errors.length;
        t.media.advance(el, 0.5);
        t.media.finish(el);
        await turns();
        check('cut short, asked for again 15 s on, and that stream ends at once: a break, not the file\'s end', plays && t.rec.ended.length === 0
            && t.pm.errors.length === errors + 1 && last(t.pm.errors).retried === true && t.hub.item() !== null, { plays, ended: t.rec.ended, errors: t.pm.errors.length - errors });
        t.media.advance(el, 0.5);
        t.media.finish(el);
        await turns();
        check('cut short, asked for again, that stream ends at once, and so does its retry: the file\'s end', t.rec.ended.length === 1 && t.rec.ended[0].full === false,
            t.rec.ended);
        done(t, 'cut short, a stream asked for again ends at once');
    }
    for (const how of ['a Pause', 'the new stream']) {
        // DogEar asks for a stream that broke off (hub.lost): the player says it plays, so that a press on any control is a
        // Pause. jellyfin-web is told as that changes: a Play as the asking starts, and nothing more as the stream comes.
        const { t, el, g } = await cutShortWithRetryHeld();
        const paused = t.player.paused(), events = [];
        ['pause', 'unpause'].forEach(type => t.deps.events.on(t.player, type, () => events.push(type)));
        t.hub.lost(true);
        check(`a stream that broke off, DogEar asking (${how}): the player says it plays, and tells jellyfin-web so`, paused === true && t.player.paused() === false
            && el.paused === true && events.join() === 'unpause', { paused, now: t.player.paused(), events });
        if (how === 'a Pause') {
            t.hub.pauseAsked = () => t.hub.lost(false); // as audiobooks.js does: a Pause ends its asking
            t.pm.playPause();
            await turns();
            check('a stream that broke off, DogEar asking: a press is a Pause, which the player keeps', t.player.paused() === true && t.hub.brokeOff() === false
                && events.join() === 'unpause,pause', { paused: t.player.paused(), events });
            g.release();
            await turns();
            check('a stream that broke off, DogEar asking, a Pause: the stream comes paused', t.player.paused() === true && t.hub.position() === 20 * MIN, t.player.paused());
        } else {
            g.release();
            await turns();
            t.hub.lost(false);
            check('a stream that broke off, DogEar asking: the stream comes and plays, and no Pause is told as the asking ends', t.player.paused() === false
                && !events.includes('pause'), { paused: t.player.paused(), events });
        }
        done(t, 'a stream that broke off, shown as playing, ' + how);
    }
    {
        // The asking given up on, the stream still broken off: the player says paused again, and tells jellyfin-web.
        const { t } = await cutShortWithRetryHeld();
        const events = [];
        ['pause', 'unpause'].forEach(type => t.deps.events.on(t.player, type, () => events.push(type)));
        t.hub.lost(true);
        t.hub.lost(false);
        check('a stream that broke off, DogEar\'s asking over: the player says paused again, and tells jellyfin-web', t.player.paused() === true
            && events.join() === 'unpause,pause', events);
        done(t, 'a stream that broke off, the asking over');
    }
    {
        // Outside that asking the element's pause is told as ever, also one a play has overtaken by the time it comes.
        const { t, el, g } = await cutShortWithRetryHeld();
        g.release();
        await turns();
        const events = [];
        ['pause', 'unpause'].forEach(type => t.deps.events.on(t.player, type, () => events.push(type)));
        el.pause();
        el.play();
        await turns();
        check('a pause the element fires once it plays again is still told to jellyfin-web', el.paused === false && events[0] === 'pause', events);
        done(t, 'a pause overtaken by a play');
    }
    {
        // A Pause on a stream that broke off (the listener's, or DogEar's as it gives up asking): the book was left as the
        // stream broke, so that a Play soon after still asks where the book is (hub.playAsked).
        const { t } = await cutShortWithRetryHeld();
        const broke = t.w.Date.now();
        t.clock(40000);
        t.player.pause();
        await turns();
        check('a Pause on a stream that broke off: the book was left as it broke, not at the Pause', t.hub.leftAt() > 0 && t.hub.leftAt() <= broke
            && t.w.Date.now() - broke >= 40000, { leftAt: t.hub.leftAt(), broke, now: t.w.Date.now() });
        done(t, 'a Pause on a stream that broke off');
    }
    {
        // Three breaks in a row, each after under a minute of play: jellyfin-web's two retries are used up, and its
        // answer to a third error is to stop the book. It isn't told: DogEar is, and its ask starts the retries over.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        let stops = 0;
        t.deps.events.on(t.pm, 'playbackerror', () => { stops++; });
        await t.pm.play({ items: [A] });
        await turns();
        for (let i = 0; i < 3; i++) {
            t.media.advance(t.el(), 30);
            t.media.fail(t.el(), 2);
            await turns();
        }
        check('three breaks, each under a minute of play: the third isn\'t told to jellyfin-web, which would stop the book; DogEar is told', stops === 0
            && t.pm.errors.length === 2 && t.hub.item() === A && t.hub.brokeOff() === true && t.rec.lost.length === 3,
        { stops, errors: t.pm.errors.length, item: !!t.hub.item(), lost: t.rec.lost.length });
        t.hub.askAgain();
        await turns();
        check('three breaks, each under a minute of play: DogEar\'s ask starts jellyfin-web\'s retries over, and the book plays', stops === 0
            && t.pm.errors.length === 3 && t.hub.brokeOff() === false && t.player.paused() === false && !/allowaudiostreamcopy=false/i.test(t.el().src),
        { stops, errors: t.pm.errors.length, src: t.el().src.slice(-80) });
        done(t, 'three breaks under a minute each');
    }
    for (const how of ['three breaks, each under a minute of play', 'cut short, and the retry fails as it starts']) {
        // The same two when DogEar doesn't ask for the break (a SyncPlay group, a book its page doesn't follow, no
        // page): the player keeps nothing from jellyfin-web, which stops the book with its error, as without DogEar's
        // asking. Nothing else would ever ask.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        let stops = 0;
        t.deps.events.on(t.pm, 'playbackerror', () => { stops++; });
        t.rec.declines = true;
        await t.pm.play({ items: [A] });
        await turns();
        if (how === 'three breaks, each under a minute of play') {
            for (let i = 0; i < 3; i++) {
                t.media.advance(t.el(), 30);
                t.media.fail(t.el(), 2);
                await turns();
            }
        } else {
            t.media.advance(t.el(), 0.5);
            t.media.advance(t.el(), 1199.5);
            t.media.playRejects = 'NotSupportedError';
            t.media.finish(t.el());
            await turns();
        }
        check(`${how}, a break DogEar doesn't ask for: jellyfin-web is told, and stops the book with its error`, stops === 1 && t.pm.errors.length === 3
            && t.rec.lost.length > 0, { stops, errors: t.pm.errors.length, lost: t.rec.lost.length });
        done(t, how + ', a break DogEar doesn\'t ask for');
    }
    for (const method of ['Transcode', 'DirectPlay']) {
        // jellyfin-web's two retries, over many runs of breaks in a random order (a stream that breaks as it plays, after
        // under or over a minute; one cut short; new streams that play, fail as they start, or play only as a full
        // conversion; DogEar's asks). Whatever the order: jellyfin-web never stops the book, and once the server sends
        // what the device plays only as a full conversion, the book plays within two asks, or five for a file played
        // directly, which is loaded again first (loadAgain).
        const bad = [], direct = method === 'DirectPlay';
        for (let seed = 1; seed <= 120; seed++) {
            let n = seed * 7919; // r: 0 to 1 from n's high bits (its low ones are lost in doubles: virtual-clock.js)
            const r = () => { n = (n * 1103515245 + 12345) & 0x7fffffff; return n / 0x7fffffff; };
            const A = book('a1', 600), trace = [];
            const t = await setup({ items: { a1: A }, pm: { answer: (item, asked) => (direct && asked.enableDirectPlay !== false ? 'DirectPlay' : 'Transcode') } });
            let stops = 0, plays = 'all';
            t.deps.events.on(t.pm, 'playbackerror', () => { stops++; });
            t.media.playRejects = url => (plays === 'all' || (plays === 'full' && /allowaudiostreamcopy=false/i.test(url)) ? null : 'NotSupportedError');
            await t.pm.play({ items: [A] });
            await turns();
            const ask = async () => { trace.push('ask'); t.hub.askAgain(); await turns(); };
            for (let i = 0; i < 12 && !stops; i++) {
                plays = ['all', 'none', 'full'][Math.floor(r() * 3)];
                if (t.hub.brokeOff()) {
                    await ask();
                } else if (t.hub.item() && !t.el().paused) {
                    const s = r() < 0.6 ? 20 : 90, how = direct || r() < 0.7 ? 'fail' : 'finish';
                    trace.push(`${plays}:${how}@${s}`);
                    t.media.advance(t.el(), 0.5); // the stream's clock is known from its first moment
                    t.media.advance(t.el(), s - 0.5);
                    if (how === 'fail') {
                        t.media.fail(t.el(), 2);
                    } else {
                        t.media.finish(t.el());
                    }
                    await turns();
                }
            }
            plays = 'full';
            for (let i = 0; i < (direct ? 5 : 2) && t.hub.brokeOff(); i++) {
                await ask();
            }
            if (stops || t.hub.item() !== A || t.hub.brokeOff() || t.player.paused()) {
                bad.push({ seed, stops, brokeOff: t.hub.brokeOff(), paused: t.player.paused(), ended: t.rec.ended.length, trace: trace.join(' ') });
            }
            t.w.close();
        }
        check(`jellyfin-web's two retries, 120 random runs of breaks and asks (${method}): the book is never stopped, and plays within ${direct ? 'five' : 'two'} asks`, bad.length === 0, bad.slice(0, 3));
    }
    {
        // When the sound stopped (told to DogEar with each break): a new stream that fails before it starts leaves that
        // as it was, but not a break long healed. An hour after one, a seek's new stream fails as it starts.
        const { t, g } = await cutShortWithRetryHeld();
        const first = t.rec.lost[0];
        g.release();
        await turns();
        t.clock(3600000);
        t.media.playRejects = 'NotSupportedError';
        t.pm.seek(10 * MIN);
        await turns();
        const last = t.rec.lost[t.rec.lost.length - 1];
        check('a break long healed, then a seek whose stream fails as it starts: the sound stopped now, not at the old break', t.rec.lost.length === 2
            && first > 0 && last >= first + 3600000, { first, last, told: t.rec.lost.length });
        done(t, 'a seek fails after a healed break');
    }
    {
        // DogEar's own ask (hub.askAgain) is made as it comes, with no wait of 15 s: its server has answered. None after a
        // Pause, nor once a stream plays.
        const { t, g } = await cutShortWithRetryHeld();
        t.clock(1000);
        const asked = t.hub.askAgain();
        await turns();
        check('a stream that broke off: DogEar\'s ask is made at once', asked === true && t.pm.errors.length === 2 && last(t.pm.errors).retried === true, t.pm.errors);
        t.pm.pause();
        t.hub.askAgain();
        await turns();
        check('a stream that broke off: no ask after a Pause', t.pm.errors.length === 2, t.pm.errors.length);
        t.pm.unpause();
        g.release();
        await turns();
        const errors = t.pm.errors.length;
        t.hub.askAgain();
        await turns();
        check('a stream that broke off: no ask once a stream plays', t.player.paused() === false && t.pm.errors.length === errors, { paused: t.player.paused(), errors: t.pm.errors.length - errors });
        done(t, 'a stream that broke off, DogEar asks');
    }
    {
        // Stopped after a cut and started again there: a new start, no retry of the old stream, so another cut is retried
        // too rather than taken for the file's end.
        const { t, el } = await cutShortWithRetryHeld();
        await t.pm.stop();
        await turns();
        await t.pm.play({ items: [book('a1', 30)], startPositionTicks: 20 * MIN });
        await turns();
        const errors = t.pm.errors.length;
        t.media.advance(el, 0.5);
        t.media.advance(el, 5.5);
        t.media.finish(el);
        check('cut short, stopped, started there again and cut again: retried, no end', t.rec.ended.length === 0 && t.pm.errors.length === errors + 1
            && last(t.pm.errors).retried === true, { ended: t.rec.ended, errors: t.pm.errors });
        await turns();
        done(t, 'cut short, started again');
    }
    for (const how of ['Pause', 'the TV remote\'s Pause key']) {
        // The old stream has run out (its element paused, as at any end), its replacement on its way: a Pause is kept.
        const { t, g } = await cutShortWithRetryHeld();
        if (how === 'Pause') {
            t.pm.pause();
        } else {
            pauseKey(t.w, { code: '' });
        }
        await turns();
        g.release();
        await turns();
        check('cut short, ' + how + ' before the retry\'s stream: it comes paused, at 20:00', t.pm.streamInfos.length === 2 && t.player.paused() === true && t.hub.position() === 20 * MIN,
            { paused: t.player.paused(), pos: t.hub.position() });
        t.pm.unpause();
        await turns();
        check('cut short, ' + how + ' before the retry\'s stream: Play plays it', t.player.paused() === false && t.pm.errors.length === 1);
        done(t, 'cut short, ' + how);
    }
    // ---------------------------------------------------------------- stop
    {
        // jellyfin-web's cancelPlayback destroys the player with no stop first (`playbackmanager.js` 12.4 lines 2419-2428):
        // the progress it goes on reporting says where the book was.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        t.media.advance(t.el(), 5);
        t.player.destroy();
        check('destroyed while playing: its place stays where it was', t.player.currentTime() === 605000, t.player.currentTime());
        await turns();
        check('destroyed while playing: ...and once the element is empty', t.player.currentTime() === 605000 && t.hub.item() === null, t.player.currentTime());
        done(t, 'destroyed while playing');
    }
    {
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B } });
        await t.pm.play({ items: [A, B], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 30);
        let stopped = 0;
        const during = [];
        t.deps.events.on(t.player, 'stopped', () => stopped++);
        t.deps.events.on(t.pm, 'playbackstop', () => during.push({ position: t.hub.position(), item: t.hub.item() && t.hub.item().Id }));
        const logged = t.media.log.length;
        await t.pm.stop();
        const stop = reportsOf(t, 'stopped', 'a1');
        check('stop (direct): the stop report says where it stopped', stop.length === 1 && stop[0].PositionTicks === 10.5 * MIN, stop.map(r => r.PositionTicks));
        check('stop: one stopped event, not an end', stopped === 1 && t.rec.ended.length === 0);
        check('stop: hub.position() while jellyfin-web handles the stop is where it stopped (or null), not 0',
            during.length === 1 && (during[0].position === null || during[0].position === 10.5 * MIN), during);
        check('stop: currentSrc() null, paused() false', t.player.currentSrc() === null && t.player.paused() === false);
        check('stop: jellyfin-web sees nothing playing', t.pm.isPlaying() === false && t.pm.getCurrentPlayer() === null);
        check('stop: the element is emptied', el.getAttribute('src') === null && el.currentSrc === '');
        check('stop: hub idle', t.hub.item() === null && t.hub.position() === null && t.hub.fileLength() === 0);
        await turns();
        const after = t.media.log.slice(logged).filter(e => e.el === el).map(e => e.type);
        // 'pause' is queued, then dropped by the load that empties the element, as in browsers: 'emptied' is the one
        check('stop: Jellyfin\'s Stop (stop and destroy) lets the element fire emptied', after.includes('emptied'), after);
        check('stop: the next file doesn\'t start', t.pm.streamInfos.length === 1);
        check('stop: no pause report after the stop', !t.pm.reports.some(r => r.kind === 'progress' && r.event === 'pause'));
        done(t, 'stop direct');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 59.5);
        await t.pm.stop();
        check('stop (transcode): the stop report says where it stopped', reportsOf(t, 'stopped', 'a1')[0].PositionTicks === 11 * MIN, reportsOf(t, 'stopped', 'a1')[0].PositionTicks);
        done(t, 'stop transcode');
    }
    {
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        t.media.advance(t.el(), 60);
        await t.pm.play({ items: [B] });
        await turns();
        const stops = reportsOf(t, 'stopped', 'a1');
        check('another file while one plays: one stop report, where it was', stops.length === 1 && stops[0].via === 'changing' && stops[0].PositionTicks === 11 * MIN, stops.map(r => [r.via, r.PositionTicks]));
        check('another file while one plays: playbackstop names it', t.pm.stops.length === 1 && t.pm.stops[0].nextItem === B);
        check('another file while one plays: it plays from its start', t.pm.streamInfos[1].item === B && t.hub.position() === 0 && reportsOf(t, 'start', 'b2').length === 1);
        done(t, 'stop by playing another');
    }

    // ---------------------------------------------------------------- errors
    // Chromium pauses an element whose stream fails: 'error', the play rejected, then 'pause' (seen live, 24 Dec). The
    // element is made first (setMute), so that its first stream's error is met too.
    function pausedByErrors(t) {
        t.player.setMute(false);
        t.el().addEventListener('error', () => Promise.resolve().then(() => t.el().pause()));
    }
    {
        // The pause a failed stream brings isn't the listener's: jellyfin-web's retry plays.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        pausedByErrors(t);
        t.media.playRejects = url => (isStatic(url) ? 'NotSupportedError' : null);
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        check('a first stream that fails, paused by the browser: the retry plays', last(t.pm.streamInfos).playMethod === 'Transcode'
            && t.player.paused() === false && t.hub.position() === 10 * MIN, { method: last(t.pm.streamInfos).playMethod, paused: t.player.paused() });
        t.media.advance(t.el(), 0.5);
        t.media.advance(t.el(), 59.5);
        t.media.fail(t.el(), 2);
        await turns();
        check('a stream that fails as it plays, paused by the browser: the retry plays', t.pm.streamInfos.length === 3 && t.player.paused() === false
            && t.hub.position() === 11 * MIN && t.rec.rewindAsked.length === 0, { streams: t.pm.streamInfos.length, paused: t.player.paused() });
        done(t, 'paused by an error');
    }
    {
        // The listener's own Pause, as the retry is on its way or before the error: the retry comes paused.
        const A = book('a1', 30), g = gatedProfile();
        const t = await setup({ items: { a1: A }, profile: g.profile, declines: true });
        pausedByErrors(t);
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        t.media.fail(t.el(), 2);
        await turns();
        t.pm.pause();
        g.release();
        await turns();
        check('a stream that fails, then a Pause: the retry comes paused', t.pm.streamInfos.length === 2 && t.player.paused() === true && t.hub.position() === 10 * MIN,
            { streams: t.pm.streamInfos.length, paused: t.player.paused() });
        t.pm.unpause();
        await turns();
        check('a stream that fails, then a Pause: Play plays it', t.player.paused() === false);
        done(t, 'an error, then a Pause');
    }
    for (const started of [true, false]) {
        // The connection lost for good: jellyfin-web's retry gets no stream (its request fails, with no handler:
        // playbackmanager.js 12.4 line 1757). play() on an element that failed loads nothing: Play asks again.
        const A = book('a1', 30), g = gatedProfile(), name = started ? 'a stream lost' : 'a start lost';
        const t = await setup({ items: { a1: A }, profile: g.profile, declines: true });
        pausedByErrors(t);
        t.media.playRejects = started ? null : 'NotSupportedError';
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        if (started) {
            t.media.advance(el, 60);
            t.media.fail(el, 2);
            await turns();
        }
        t.media.playRejects = null;
        const at = started ? 11 * MIN : 10 * MIN, loads = t.media.loads.length;
        t.clock(14000);
        t.pm.unpause();
        await turns();
        check(name + ', no retry comes: Play in its first 15 s asks for no other', t.pm.changes.length === 1 && t.media.loads.length === loads, t.pm.changes.length);
        t.clock(2000);
        t.pm.unpause();
        await turns();
        g.release();
        await turns();
        check(name + ', no retry comes: then Play asks again, and it plays from there', t.pm.changes.length === 2 && !el.error && t.player.paused() === false && t.hub.position() === at
            && t.rec.ended.length === 0, { changes: t.pm.changes.length, paused: t.player.paused(), pos: t.hub.position() });
        done(t, name);
    }
    {
        // A seek there asks for a new stream from its place: the failed element can't seek.
        const A = book('a1', 30), g = gatedProfile();
        const t = await setup({ items: { a1: A }, profile: g.profile, declines: true });
        pausedByErrors(t);
        await t.pm.play({ items: [A] });
        await turns();
        t.media.advance(t.el(), 60);
        t.media.fail(t.el(), 2);
        await turns();
        const asked = t.pm.changes.length;
        t.pm.seek(5 * MIN);
        await turns();
        check('a stream lost: a seek asks for a new one', t.pm.changes.length === asked + 1 && last(t.pm.changes).ticks === 5 * MIN, t.pm.changes);
        g.release();
        await turns();
        check('a stream lost: it plays from the place sought', t.player.paused() === false && t.hub.position() === 5 * MIN && !t.el().error, { pos: t.hub.position() });
        done(t, 'a stream lost, a seek');
    }
    {
        // jellyfin-web allows two retries a stream, counted in its URL (onPlaybackError, playbackmanager.js 12.4 lines
        // 3496-3530): a long file whose stream breaks a third time, an hour on, plays on too.
        for (const method of ['DirectPlay', 'Transcode']) {
            const A = book('a1', 600);
            const t = await setup({ items: { a1: A }, declines: true, pm: method === 'Transcode' ? { answer: () => 'Transcode' } : {} });
            pausedByErrors(t);
            await t.pm.play({ items: [A] });
            await turns();
            for (let i = 1; i <= 4; i++) {
                t.media.advance(t.el(), 0.5);
                t.media.advance(t.el(), 3599.5);
                t.media.fail(t.el(), 2);
                await turns();
            }
            check('four breaks an hour apart (' + method + '): each is retried', t.pm.errors.length === 4 && t.pm.errors.every(e => e.retried) && t.player.paused() === false
                && t.hub.position() === 240 * MIN, { errors: t.pm.errors, pos: t.hub.position() });
            done(t, 'four breaks, ' + method);
        }
        const A = book('a1', 600);
        const t = await setup({ items: { a1: A } });
        t.media.playRejects = 'NotSupportedError';
        await t.pm.play({ items: [A] });
        await turns();
        check('a file that never plays: two retries, then its error', t.pm.errors.length === 3 && last(t.pm.errors).retried === false && t.hub.item() === null, t.pm.errors);
        done(t, 'never plays');
    }

    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        t.media.playRejects = url => (isStatic(url) ? 'NotSupportedError' : null);
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        check('NotSupportedError: the element fired its own error (code 4)', t.media.log.some(e => e.el === el && e.type === 'error'));
        check('NotSupportedError: play() rejected, and the error was reported once', t.pm.errors.length === 1 && t.pm.errors[0].type === 'MEDIA_NOT_SUPPORTED', t.pm.errors);
        check('NotSupportedError: jellyfin-web retries with a transcode from the start position', t.pm.errors[0].retried === true && t.pm.errors[0].ticks === 10 * MIN
            && last(t.pm.streamInfos).playMethod === 'Transcode' && last(t.pm.streamInfos).playerStartPositionTicks === 10 * MIN, t.pm.errors);
        check('NotSupportedError: the transcode plays', t.player.currentSrc() === last(t.pm.streamInfos).url && t.player.paused() === false && t.hub.position() === 10 * MIN);
        done(t, 'NotSupportedError');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, declines: true });
        t.media.playRejects = 'NotAllowedError';
        await t.pm.play({ items: [A] });
        await turns();
        const el = t.el();
        check('NotAllowedError: play() resolves (the listener can press play)', reportsOf(t, 'start').length === 1 && t.pm.errors.length === 0);
        check('NotAllowedError: paused, waiting for a tap', el.paused === true && t.player.paused() === true);
        t.media.playRejects = null;
        t.pm.unpause();
        await turns();
        check('NotAllowedError: a tap plays it', el.paused === false && lastProgress(t).event === 'unpause');
        t.media.fail(el, 2);
        check('NotAllowedError: element errors are reported after that', t.pm.errors.length === 1 && t.pm.errors[0].type === 'NETWORK_ERROR');
        await turns(); // jellyfin-web's retry, before the page goes
        done(t, 'NotAllowedError');
    }
    {
        const A = book('a1', 30, { SupportsTranscoding: false });
        const t = await setup({ items: { a1: A }, declines: true });
        for (const [code, type] of [[2, 'NETWORK_ERROR'], [3, 'MEDIA_DECODE_ERROR'], [4, 'MEDIA_NOT_SUPPORTED']]) {
            const before = t.pm.errors.length;
            await t.pm.play({ items: [A], startPositionTicks: 5 * MIN });
            await turns();
            t.media.advance(t.el(), 10);
            t.media.fail(t.el(), code);
            const e = t.pm.errors[before];
            check('error code ' + code + ' after the start: ' + type, t.pm.errors.length === before + 1 && e.type === type && e.retried === false, t.pm.errors.slice(before));
            check('error code ' + code + ': jellyfin-web stops, reporting where', last(t.pm.messages) === 'PlaybackError.' + type
                && last(reportsOf(t, 'stopped')).PositionTicks === 5 * MIN + 10 * S && t.player.currentSrc() === null, last(reportsOf(t, 'stopped')));
            await turns();
        }
        await t.pm.play({ items: [A] });
        await turns();
        const before = t.pm.errors.length;
        t.media.fail(t.el(), 1);
        check('error code 1 (aborted) is ignored', t.pm.errors.length === before && t.player.currentSrc() !== null);
        await t.pm.stop();
        t.media.fail(t.el(), 2);
        check('errors while idle are ignored', t.pm.errors.length === before);
        done(t, 'error codes');
    }
    {
        // A decode error after the metadata, before it plays: browsers fire 'error' (code 3) but don't reject play()
        // (only a source that can't play at all, code 4, rejects it), so the start jellyfin-web waits on never settles.
        const A = book('a1', 30, { SupportsTranscoding: false });
        const t = await setup({ items: { a1: A }, durationOf: (url, id) => (id === 'a1' ? null : undefined) });
        let settled = false;
        t.pm.play({ items: [A] }).then(() => { settled = true; });
        await turns();
        const el = t.el();
        t.media.metadata(el, 1800, true);
        await turns();
        check('error before it plays: the element has its metadata, play() pending', el.readyState === 1 && !settled && t.pm.streamInfos.length === 1);
        t.media.fail(el, 3);
        await turns();
        check('error before it plays (code 3): jellyfin-web hears of it (not left waiting on play())', settled && t.pm.errors.length === 1, { settled, errors: t.pm.errors });
        done(t, 'error before playing');
    }

    // ---------------------------------------------------------------- speed
    {
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B } });
        await t.pm.play({ items: [A, B] });
        await turns();
        const el = t.el();
        t.pm.setPlaybackRate('1.5');
        check('speed: setPlaybackRate (a string) sets the element\'s rate', el.playbackRate === 1.5 && el.defaultPlaybackRate === 1.5 && t.player.getPlaybackRate() === 1.5);
        check('speed: pitch kept', el.preservesPitch === true);
        check('speed: hub.rateChosen told', JSON.stringify(t.rec.rateChosen) === '[1.5]', t.rec.rateChosen);
        t.media.advance(el, 1);
        check('speed: reported', lastProgress(t).PlaybackRate === 1.5);
        t.pm.increasePlaybackRate();
        check('speed: Jellyfin\'s speed up key', t.player.getPlaybackRate() === 1.75 && el.playbackRate === 1.75);
        t.pm.decreasePlaybackRate();
        check('speed: and down', t.player.getPlaybackRate() === 1.5 && el.playbackRate === 1.5);
        t.player.setPlaybackRate(0);
        t.player.setPlaybackRate('fast');
        check('speed: nonsense ignored', t.player.getPlaybackRate() === 1.5 && t.rec.rateChosen.length === 3);
        t.media.finish(el);
        await turns();
        check('speed: kept for the next file', t.pm.streamInfos[1].item === B && el.playbackRate === 1.5 && el.preservesPitch === true, el.playbackRate);
        t.hub.setRate(1.25);
        check('speed: hub.setRate sets it without rateChosen', el.playbackRate === 1.25 && t.player.getPlaybackRate() === 1.25 && t.hub.rate() === 1.25 && t.rec.rateChosen.length === 3);
        done(t, 'speed');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A] });
        await turns();
        const el = t.el();
        t.pm.setPlaybackRate(2);
        t.media.advance(el, 0.5);
        t.pm.seek(10 * MIN);
        await turns();
        check('speed: kept through a transcode reload', t.pm.streamInfos.length === 2 && el.playbackRate === 2 && el.defaultPlaybackRate === 2, el.playbackRate);
        done(t, 'speed transcode');
    }

    // ---------------------------------------------------------------- volume
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, settings: { volume: 0.25 } });
        await t.pm.play({ items: [A] });
        await turns();
        const el = t.el();
        check('volume: the saved volume is applied to the element', el.volume === 0.25 && t.player.getVolume() === 63, [el.volume, t.player.getVolume()]);
        let changes = 0;
        t.deps.events.on(t.player, 'volumechange', () => changes++);
        t.pm.setVolume(50);
        check('volume: setVolume(50) uses the cubic curve', el.volume === 0.125, el.volume);
        check('volume: saved', t.deps.appSettings.get('volume') === '0.125', t.deps.appSettings.get('volume'));
        check('volume: one volumechange to jellyfin-web', changes === 1 && reportsOf(t, 'progress').filter(r => r.event === 'volumechange').length === 1);
        check('volume: getVolume round-trips', t.player.getVolume() === 50);
        await turns();
        check('volume: the element\'s own volumechange isn\'t passed on', changes === 1);
        t.hub.setGain(0.5);
        await turns();
        check('volume: hub.setGain(0.5) halves the element\'s volume', el.volume === 0.0625, el.volume);
        check('volume: the fade isn\'t reported or saved, and getVolume is unchanged', changes === 1 && t.deps.appSettings.get('volume') === '0.125' && t.player.getVolume() === 50);
        t.pm.setVolume(100);
        check('volume: a volume change during a fade keeps the fade', el.volume === 0.5 && t.player.getVolume() === 100, el.volume);
        t.hub.setGain(1);
        check('volume: the fade undone', el.volume === 1);
        t.pm.setMute(true);
        check('volume: setMute mutes and fires volumechange', el.muted === true && t.player.isMuted() === true && changes === 3 && lastProgress(t).IsMuted === true);
        t.pm.setMute(false);
        check('volume: unmute', el.muted === false && changes === 4);
        t.pm.setVolume(0);
        check('volume: 0 isn\'t saved (the next start would be silent)', el.volume === 0 && t.deps.appSettings.get('volume') === '1');
        done(t, 'volume');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, settings: { volume: 0.25 }, features: ['physicalvolumecontrol'] });
        await t.pm.play({ items: [A] });
        await turns();
        check('volume: not restored where the volume is the device\'s', t.el().volume === 1 && t.player.getVolume() === 100);
        done(t, 'volume physical');
    }

    // ---------------------------------------------------------------- smart rewind
    {
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B } });
        await t.pm.play({ items: [A, B], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 60);
        t.pm.pause();
        await turns();
        check('rewind: paused', el.paused === true && t.player.paused() === true && lastProgress(t).event === 'pause' && lastProgress(t).IsPaused === true);
        t.clock(120000);
        t.pm.unpause();
        await turns();
        check('rewind: after 2 minutes away, asks DogEar how far', JSON.stringify(t.rec.rewindAsked) === '[120000]', t.rec.rewindAsked);
        check('rewind: goes back 10 s and plays on', el.currentTime === 650 && el.paused === false && t.hub.position() === 650 * S, el.currentTime);
        t.pm.pause();
        await turns();
        t.clock(2000);
        t.pm.unpause();
        await turns();
        check('rewind: not after a short pause', el.currentTime === 650 && t.rec.rewindAsked.length === 2, el.currentTime);
        t.pm.pause();
        await turns();
        t.clock(120000);
        t.pm.seek(12 * MIN);
        await turns();
        t.pm.unpause();
        await turns();
        check('rewind: none after a seek made while paused', el.currentTime === 720 && t.rec.rewindAsked.length === 2, { t: el.currentTime, asked: t.rec.rewindAsked });
        t.pm.pause();
        await turns();
        t.clock(120000);
        el.currentTime = 840; // the Plasma extension's slider moves the element alone
        await turns();
        t.pm.unpause();
        await turns();
        check('rewind: none after the element was moved while paused', el.currentTime === 840 && t.rec.rewindAsked.length === 2, { t: el.currentTime, asked: t.rec.rewindAsked });
        t.pm.pause();
        await turns();
        t.clock(300000);
        await t.pm.play({ items: [B] });
        await turns();
        check('rewind: none at the start of a new file', t.rec.rewindAsked.length === 2 && t.hub.position() === 0 && el.currentTime === 0, { asked: t.rec.rewindAsked, t: el.currentTime });
        t.media.advance(el, 100);
        t.media.finish(el);
        await turns();
        check('rewind: none after a file ends', t.rec.rewindAsked.length === 2);
        done(t, 'rewind direct');
    }
    {
        // Paused as the file loads: nothing was heard, and the server's plan has stepped the start back already.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, durationOf: (url, id) => (id === 'a1' && isStatic(url) ? null : undefined) });
        t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.player.pause(); // as jellyfin-web's pause does (the fake's acts only once a play has landed)
        await turns();
        t.media.metadata(el, 1800);
        await turns();
        check('rewind (paused before the start): at the start', el.currentTime === 600 && el.paused === true, { t: el.currentTime, paused: el.paused });
        t.clock(120000);
        t.player.unpause();
        await turns();
        check('rewind (paused before the start): Play starts where asked, no rewind from a place never heard', t.rec.rewindAsked.length === 0
            && el.currentTime === 600 && el.paused === false, { asked: t.rec.rewindAsked, t: el.currentTime });
        t.pm.pause();
        await turns();
        t.clock(120000);
        t.pm.unpause();
        await turns();
        check('rewind (paused before the start): a pause once it has played counts', JSON.stringify(t.rec.rewindAsked) === '[120000]' && el.currentTime === 590, { asked: t.rec.rewindAsked, t: el.currentTime });
        done(t, 'rewind paused before the start');
    }
    {
        // ... the file's first stream refused before it played, and jellyfin-web's retry the one paused as it loads.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, durationOf: () => null });
        t.media.playRejects = url => (isStatic(url) ? 'NotSupportedError' : null);
        t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el(), retried = t.pm.streamInfos.length === 2 && last(t.pm.streamInfos).playMethod === 'Transcode';
        t.player.pause();
        await turns();
        t.media.metadata(el, Infinity);
        await turns();
        t.clock(120000);
        t.player.unpause();
        await turns();
        check('rewind (paused as the first stream\'s retry loads): none, nothing heard yet', retried && el.paused === false && t.rec.rewindAsked.length === 0, { retried, asked: t.rec.rewindAsked });
        done(t, 'rewind paused in a retry');
    }
    for (const honors of [false, true]) {
        // Paused, its stream fails and jellyfin-web sets another, a direct one this time: the element's own seek to the
        // start (this player's, or the browser's for the URL's #t=) is no seek of the listener's, so the break since the
        // pause still counts.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => (A.SupportsTranscoding === false ? 'DirectPlay' : 'Transcode') } });
        t.media.honorFragment = honors;
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.pm.pause();
        await turns();
        t.clock(60000);
        A.SupportsTranscoding = false; // the server's answer from now on
        t.media.fail(el, 2);
        await turns();
        const change = last(t.pm.streamInfos), at = t.hub.position();
        t.clock(60000);
        t.pm.unpause();
        await turns();
        check('rewind (a new direct stream while paused' + (honors ? ', a browser that takes #t=' : '') + '): the break counts from the pause', t.pm.streamInfos.length === 2 && change.playMethod === 'DirectPlay'
            && near(at, 10 * MIN + 0.5 * S) && JSON.stringify(t.rec.rewindAsked) === '[120000]' && near(t.hub.position(), at - 10 * S),
        { asked: t.rec.rewindAsked, method: change.playMethod, at: at / S, now: t.hub.position() / S });
        done(t, 'rewind direct stream while paused');
    }
    {
        // Play after a pause: DogEar may take it (hub.playAsked), and gives it back (hub.resume) or not.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el(), asked = [];
        let take = true, pauses = 0;
        t.hub.playAsked = at => { asked.push(at); return take; };
        t.hub.pauseAsked = () => { pauses++; };
        t.pm.pause();
        await turns();
        const since = t.hub.leftAt();
        t.clock(60000);
        t.pm.unpause();
        await turns();
        check('a Play DogEar takes: stays paused, told since when', el.paused === true && t.player.paused() === true
            && asked.length === 1 && asked[0] === since && since > 0 && t.hub.leftAt() === since && pauses === 1, { asked, pauses });
        t.hub.playOn();
        await turns();
        check('a Play DogEar takes: given back, it plays, with smart rewind', el.paused === false && el.currentTime === 590 && t.hub.leftAt() === 0, el.currentTime);
        t.pm.pause();
        await turns();
        take = false;
        t.pm.unpause();
        await turns();
        check('a Play DogEar doesn\'t take plays at once', el.paused === false && asked.length === 2, asked);
        t.pm.pause();
        await turns();
        t.clock(5000);
        t.pm.seek(12 * MIN);
        await turns();
        const picked = t.hub.leftAt();
        t.clock(60000);
        t.pm.unpause();
        await turns();
        check('a place picked while paused: asked since then', el.paused === false && asked.length === 3 && asked[2] === picked && picked > asked[1], asked);
        t.pm.pause();
        await turns();
        const paused = t.hub.leftAt();
        t.clock(60000);
        el.currentTime = 840; // the Plasma extension's slider moves the element alone
        await turns();
        check('... and one picked with KDE Plasma\'s slider', paused > 0 && t.hub.leftAt() === paused + 60000, { paused, now: t.hub.leftAt() });
        t.pm.pause();
        await turns();
        t.hub.playAsked = () => { throw new Error('playAsked broke'); };
        t.pm.unpause();
        await turns();
        check('a failing hub.playAsked: plays on', el.paused === false && t.errors.splice(0).length === 1);
        done(t, 'a Play DogEar takes');
    }
    {
        // Paused before the start was heard: a pause to ask about all the same.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, durationOf: (url, id) => (id === 'a1' && isStatic(url) ? null : undefined) });
        const asked = [];
        t.hub.playAsked = at => { asked.push(at); return false; };
        t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        t.player.pause();
        await turns();
        t.media.metadata(t.el(), 1800);
        t.clock(60000);
        t.player.unpause();
        await turns();
        check('paused before the start was heard: Play is asked about', asked.length === 1 && asked[0] > 0 && !t.el().paused, asked);
        t.player.unpause();
        check('a Play of a book already playing isn\'t asked about', asked.length === 1);
        done(t, 'a Play DogEar takes, paused before the start');
    }
    {
        // A failure in DogEar's own answers stays out of the player: Play is still told, the speed still set.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        t.hub.rewindSeconds = () => { throw new Error('rewind broke'); };
        t.hub.rateChosen = () => { throw new Error('rate broke'); };
        t.pm.pause();
        await turns();
        t.clock(120000);
        t.pm.unpause();
        await turns();
        check('a failing hub.rewindSeconds: plays on, and Play is told to jellyfin-web', t.el().paused === false && t.hub.position() === 10 * MIN
            && lastProgress(t).event === 'unpause' && lastProgress(t).IsPaused === false, lastProgress(t));
        let threw = null;
        try {
            t.player.setPlaybackRate(1.5);
        } catch (e) {
            threw = e.message;
        }
        await turns();
        check('a failing hub.rateChosen: the speed set, nothing thrown into jellyfin-web', threw === null && t.el().playbackRate === 1.5, threw);
        t.hub.ready = () => { throw new Error('ready broke'); };
        t.hub.player = threw = null; // made once a page: as if not yet
        try {
            void new t.Player(t.deps);
        } catch (e) {
            threw = e.message;
        }
        await turns();
        check('a failing hub.ready: the player is made all the same', threw === null, threw);
        const broke = ['rewind', 'rate', 'ready'].filter(n => t.errors.some(e => e.includes(n + ' broke')));
        check('...each failure told to the console', broke.length === 3 && t.errors.length === 3, t.errors.map(e => e.slice(0, 60)));
        t.close();
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 59.5);
        t.pm.pause();
        await turns();
        t.clock(120000);
        t.pm.unpause();
        await turns();
        const change = t.pm.changes[0];
        check('rewind (transcode): asks jellyfin-web for a stream 10 s back', change && change.ticks === 650 * S && last(t.pm.streamInfos).playerStartPositionTicks === 650 * S, change && change.ticks);
        check('rewind (transcode): playing from there', t.hub.position() === 650 * S && t.player.paused() === false, t.hub.position());
        check('rewind (transcode): not told as a seek of the listener\'s', t.rec.sought.length === 0, t.rec.sought);
        t.pm.seek(20 * MIN);
        check('a seek of jellyfin-web\'s (transcode): told as the listener\'s, with its place', t.rec.sought.join() === String(20 * MIN), t.rec.sought);
        await turns();
        done(t, 'rewind transcode');
    }
    {
        // A seek asked while paused in a transcode (a new stream from there, which fires no 'seeking'), and Play pressed
        // before that stream comes: the listener picked the place, so no rewind replaces the seek.
        const A = book('a1', 60), g = gatedProfile();
        const t = await setup({ items: { a1: A }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 0.5);
        t.pm.pause();
        await turns();
        t.clock(120000);
        t.pm.seek(25 * MIN);
        t.pm.unpause();
        await turns();
        g.release();
        await turns();
        check('rewind (transcode): none after a seek asked while paused, its stream still on its way at Play', t.rec.rewindAsked.length === 0
            && t.pm.changes.length === 1 && last(t.pm.streamInfos).playerStartPositionTicks === 25 * MIN && t.hub.position() === 25 * MIN
            && t.rec.seeked.length === 1 && t.rec.seeked[0].to === 25 * MIN, { asked: t.rec.rewindAsked, changes: t.pm.changes.map(c => c.ticks / S) });
        done(t, 'rewind transcode, seek while paused');
    }
    {
        // A seek asked just before a pause, its stream still on its way when Play is pressed 6 s later: the rewind (3 s)
        // goes back from where the seek goes, not from the old stream's place.
        const A = book('a1', 60), g = gatedProfile();
        const t = await setup({ items: { a1: A }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 0.5);
        t.pm.seek(25 * MIN);
        t.pm.pause();
        await turns();
        t.clock(6000);
        t.pm.unpause();
        await turns();
        g.release();
        await turns();
        check('rewind (transcode): after a pause with a seek on its way, back from where the seek goes', JSON.stringify(t.rec.rewindAsked) === '[6000]'
            && JSON.stringify(t.pm.changes.map(c => c.ticks / S)) === '[1500,1497]' && t.hub.position() === 1497 * S,
        { asked: t.rec.rewindAsked, changes: t.pm.changes.map(c => c.ticks / S), pos: t.hub.position() / S });
        done(t, 'rewind transcode, seek before the pause');
    }

    // ---------------------------------------------------------------- crossOrigin
    {
        const A = book('a1', 30), R = book('r1', 30, { IsRemote: true, Path: REMOTE_SITE + 'r1.m4b' }), C = book('c1', 30);
        const S1 = book('s1', 30, { IsRemote: true });
        const t = await setup({ items: { a1: A, r1: R, c1: C, s1: S1 } });
        await t.pm.play({ items: [A] });
        await turns();
        const el = t.el();
        check('crossOrigin: anonymous for the server\'s own files', el.getAttribute('crossorigin') === 'anonymous');
        await t.pm.play({ items: [R] });
        await turns();
        check('crossOrigin: none for a remote source played from its own site', t.pm.streamInfos[1].mediaSource.IsRemote === true
            && t.pm.streamInfos[1].url === REMOTE_SITE + 'r1.m4b' && el.getAttribute('crossorigin') === null);
        await t.pm.play({ items: [C] });
        await turns();
        check('crossOrigin: anonymous again after it', el.getAttribute('crossorigin') === 'anonymous');
        await t.pm.play({ items: [S1] });
        await turns();
        check('crossOrigin: anonymous for a remote source the server streams (the page\'s origin)', t.pm.streamInfos[3].mediaSource.IsRemote === true
            && t.pm.streamInfos[3].url.indexOf('http://srv/') === 0 && el.getAttribute('crossorigin') === 'anonymous');
        done(t, 'crossOrigin');
    }

    // ---------------------------------------------------------------- for DogEar (the hub)
    {
        const A = book('a1', 30), T = book('t1', 30);
        const t = await setup({ items: { a1: A, t1: T }, pm: { answer: item => (item.Id === 't1' ? 'Transcode' : undefined) } });
        check('hub: no voice boost before there is an element', t.hub.boost(true, true) === false);
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        check('hub: item() and element()', t.hub.item() === A && el && el.tagName === 'AUDIO');
        check('hub: position() and fileLength()', t.hub.position() === 10 * MIN && t.hub.fileLength() === 1800 * S);
        t.hub.seek(15 * MIN);
        check('hub: seek() in direct play moves the element', el.currentTime === 900 && t.pm.changes.length === 0);
        await turns();
        check('hub: seek() lands', t.hub.position() === 15 * MIN);
        await t.pm.play({ items: [T], startPositionTicks: 10 * MIN });
        await turns();
        t.media.advance(el, 0.5);
        t.hub.seek(20 * MIN);
        await turns();
        check('hub: seek() in a transcode asks jellyfin-web for a new stream', t.pm.changes.length === 1 && t.pm.changes[0].ticks === 20 * MIN && t.hub.position() === 20 * MIN);
        check('hub: fileLength() 0 for a transcode', t.hub.fileLength() === 0);
        check('hub: log() hook gets the player\'s events', t.rec.logs.some(l => l.event === 'player play'));
        done(t, 'hub');
    }
    {
        // hub.clock(): the page's clock for every time the two scripts take and compare (dogear-limit-clock-deadlines):
        // Date.now() plus how far the device's clock has gone back so far. It never goes back, moves on at the real
        // rate after a set back, and passes a jump forward through.
        let back = 0;
        const t = await setup({ beforeLoad: w => { const real = w.Date.now; w.Date.now = () => Math.floor(real()) - back; } });
        const start = t.w.Date.now();
        const clock = () => (typeof t.hub.clock === 'function' ? t.hub.clock() : NaN); // a FAIL, not a crash, without it
        const c0 = clock();
        t.clock(5000);
        const c1 = clock();
        back = 10 * 60000; // set back 10 min
        const c2 = clock();
        t.clock(3000);
        const c3 = clock();
        back += 60000; // and another minute
        const c4 = clock();
        t.clock(2000);
        const c5 = clock();
        back -= 20 * 60000; // forward 20 min
        const c6 = clock();
        t.clock(1000);
        const c7 = clock();
        check('hub.clock: Date.now() until the device\'s clock goes back', c0 === start && c1 === start + 5000, { c0, c1, start });
        check('hub.clock: a set back doesn\'t take it back, and it moves on at the real rate from there', c2 === c1 && c3 === c1 + 3000, { c1, c2, c3 });
        check('hub.clock: set backs add up', c4 === c3 && c5 === c3 + 2000, { c3, c4, c5 });
        check('hub.clock: a jump forward passes through', c6 === c5 + 20 * 60000 && c7 === c6 + 1000, { c5, c6, c7 });
        check('hub.clock: the same function before the player is made and after, as the player\'s answers change', typeof t.hub.clock === 'function'
            && (t.w.eval(SRC), true) && clock() === c7);
        // Nobody reads it while a book just plays: the time since the last reading still counts when the device's
        // clock is set back in it (by performance.now, which a set back doesn't move).
        t.clock(10 * 60000);
        back += 9 * 60000;
        const c8 = clock();
        t.clock(1000);
        const c9 = clock();
        back += 60 * 60000;
        t.clock(4000);
        const c10 = clock();
        check('hub.clock: the time that passed unread before a set back isn\'t lost', c8 === c7 + 10 * 60000 && c9 === c8 + 1000 && c10 === c9 + 4000, { c7, c8, c9, c10 });
        // Date.now() counts whole milliseconds and performance.now() fractions: read often, at any moments, the clock
        // still runs at the real rate (one that took the longer of the two at each reading would run ahead).
        t.clock(0.1);
        const c11 = clock();
        for (let i = 0; i < 1000; i++) {
            t.clock(0.8);
            clock();
            t.clock(0.2);
            clock();
        }
        const c12 = clock();
        check('hub.clock: read twice a millisecond for a second, it has moved on a second', Math.abs(c12 - c11 - 1000) <= 1, c12 - c11);
        done(t, 'hub.clock');
    }
    {
        // hub.changing: until when jellyfin-web may still be changing items (0: it isn't), which DogEar asks when its book's
        // player is empty (between two items, or stopped): from playbackManager.play until it settles, and from a stop
        // that names a next item until playbackstart, playbackcancelled or playbackerror; 15 s at most. Watched from this
        // player's first play on.
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20);
        const t = await setup({ items: { a1: A, b2: B, c3: C }, pm: { answer: item => { if (item.Id === 'c3') { throw new Error('PlaybackInfo failed'); } } } });
        check('changing: nothing before the first play', t.hub.changing() === 0);
        await t.pm.play({ items: [A, B] });
        await turns();
        check('changing: not once the item plays', t.hub.item() === A && t.hub.changing() === 0);
        t.media.finish(t.el());
        check('changing: from a stop that names the next file, 15 s at most', t.hub.item() === null && t.pm.stops.length === 1 && t.pm.stops[0].nextItem === B
            && t.hub.changing() === t.w.Date.now() + 15000, t.hub.changing() - t.w.Date.now());
        await turns();
        check('changing: until the next file starts', t.hub.item() === B && t.hub.changing() === 0);
        const replacing = t.pm.play({ items: [A, C] });
        check('changing: while a play is under way, the old item still loaded', t.hub.item() === B && t.hub.changing() > t.w.Date.now());
        await replacing;
        await turns();
        check('changing: not once it has started', t.hub.item() === A && t.hub.changing() === 0);
        let cancelled = 0;
        t.deps.events.on(t.pm, 'playbackcancelled', () => { cancelled++; });
        t.media.finish(t.el());
        check('changing: a stop that names a next file that will fail', t.hub.item() === null && t.hub.changing() > t.w.Date.now());
        await turns();
        check('changing: not once it failed (playbackcancelled)', cancelled === 1 && t.hub.item() === null && t.hub.changing() === 0);
        t.deps.events.trigger(t.pm, 'playbackstop', [{ player: t.player, nextItem: B }]);
        t.clock(14000);
        check('changing: a stop that names a next item that never comes', t.hub.changing() === t.w.Date.now() + 1000, t.hub.changing() - t.w.Date.now());
        t.clock(1000);
        check('changing: given up 15 s after that stop', t.hub.changing() === 0);
        done(t, 'changing');
    }
    {
        // ... a play that fails before it stops anything (its items not fetched: playbackManager.play rejects,
        // `playbackmanager.js` 12.4 lines 2134-2142) is under way until it fails, and no longer then.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A] });
        await turns();
        const p = t.pm.play({ ids: ['gone'], serverId: 'srv1' });
        const during = t.hub.changing();
        let failed = false;
        await p.catch(() => { failed = true; });
        check('changing: a play that fails before its stop, until it fails', during > t.w.Date.now() && failed && t.hub.changing() === 0
            && t.hub.item() === A && t.el().paused === false, { during: during - t.w.Date.now(), failed, changing: t.hub.changing() });
        done(t, 'changing, a play that fails');
    }
    for (const [settles, when] of [['fails', 'after'], ['fails', 'before'], ['opens an ebook', 'after']]) {
        // A play asked of playbackManager by id (it fetches the items first: `playbackmanager.js` 12.4 lines 2134-2142) as
        // a file ends: that stop names the next file, and jellyfin-web goes on with nextTrack once it has the user
        // (3580-3599; its checks held here). The play then fails before it stops anything, or settles with no event of
        // its own (an ebook's reader: playOther, 2343-2345 and 2290-2298): it announced no change of item, and the
        // file's stays under way (DogEar hears no stop) until the next file plays. (An ebook opened before that Next
        // begins still ends the file's change: its play can't be told from one that announced it.)
        const A1 = book('a1', 30), A2 = book('a2', 30);
        const t = await setup({ items: { a1: A1, a2: A2 }, pm: { delay: 50 } });
        const play = t.pm.play, nextTrack = t.pm.nextTrack;
        let settle = null, next = null;
        t.pm.play = function (o) {
            return !o.ids ? play.apply(this, arguments) : new t.w.Promise((resolve, reject) => {
                settle = settles === 'fails' ? () => reject(new Error('network')) : resolve;
            });
        };
        t.pm.nextTrack = () => { next = () => nextTrack.call(t.pm); };
        await t.pm.play({ items: [A1, A2] });
        await turns(80);
        const el = t.el();
        t.media.advance(el, 1799);
        await turns();
        t.pm.play({ ids: ['b1'], serverId: 'srv1' }).catch(() => {});
        t.clock(10);
        t.deps.events.on(t.pm, 'playbackstop', () => t.clock(100)); // the user fetched before nextTrack
        t.media.finish(el);
        for (let i = 0; i < 100 && when === 'after' && !next; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        const before = t.hub.item() === null && t.hub.changing() > 0 && !next === (when === 'before');
        settle();
        for (let i = 0; i < 10; i++) {
            await null; // the play settled, before jellyfin-web's next step
        }
        const settled = { item: t.hub.item(), changing: t.hub.changing() };
        const kept = settled.item === null && settled.changing > 0 && !next === (when === 'before');
        for (let i = 0; i < 100 && !next; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        next();
        for (let i = 0; i < 100 && !reportsOf(t, 'start', 'a2').length; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        await turns();
        check(`A play by id ${settles === 'fails' ? 'that fails' : 'that opens an ebook'} ${when} the file's end has begun Next: the change of item stays under way until the next file plays`,
            before && kept && t.hub.item() === A2 && el.paused === false && reportsOf(t, 'start', 'a2').length === 1 && t.hub.changing() === 0 && !logged(t, 'let go of the leftover player').length,
        { before, kept, settled: { item: settled.item && settled.item.Id, changing: settled.changing }, item: t.hub.item() && t.hub.item().Id,
            changing: t.hub.changing(), letGos: logged(t, 'let go of the leftover player').length });
        done(t, `a play by id that ${settles} ${when} the file's end has begun next`);
    }
    {
        // ... or Next while the play is under way: its stop names the next file, which waits for the server, and Next
        // again does nothing (jellyfin-web reads the item of a player that holds none: lines 3614-3617, 743-744). The play
        // then fails: that first Next's change of item stays under way until its file plays.
        const A1 = book('a1', 30), A2 = book('a2', 30), A3 = book('a3', 30), g = gatedProfile(item => !!item && item.Id === 'a2');
        const t = await setup({ items: { a1: A1, a2: A2, a3: A3 }, profile: g.profile, pm: { delay: 50 } });
        const play = t.pm.play;
        let fail = null;
        t.pm.play = function (o) {
            return !o.ids ? play.apply(this, arguments) : new t.w.Promise((resolve, reject) => { fail = () => reject(new Error('network')); });
        };
        await t.pm.play({ items: [A1, A2, A3] });
        await turns(80);
        const el = t.el();
        t.media.advance(el, 5);
        t.pm.play({ ids: ['b1'], serverId: 'srv1' }).catch(() => {});
        t.clock(10);
        t.pm.nextTrack();
        for (let i = 0; i < 100 && !t.pm.stops.length; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        t.clock(100);
        const between = t.hub.item() === null && t.hub.changing() > 0;
        t.pm.nextTrack();
        t.clock(100);
        fail();
        for (let i = 0; i < 100 && !t.pm.failedPlays.length; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        const failed = { item: t.hub.item(), changing: t.hub.changing() };
        const kept = failed.item === null && failed.changing > 0 && t.pm.failedPlays.length === 1;
        g.release();
        for (let i = 0; i < 100 && !reportsOf(t, 'start', 'a2').length; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        await turns();
        check('A play by id, Next, Next again (nothing), then the play fails: the change of item stays under way until the next file plays', between && kept
            && t.hub.item() === A2 && el.paused === false && t.hub.changing() === 0 && !logged(t, 'let go of the leftover player').length,
        { between, kept, failed: { item: failed.item && failed.item.Id, changing: failed.changing }, failedPlays: t.pm.failedPlays.length,
            item: t.hub.item() && t.hub.item().Id, changing: t.hub.changing(), letGos: logged(t, 'let go of the leftover player').length });
        done(t, 'a play by id, next, next, then it fails');
    }
    {
        // hub.started: how each stream's start went, once its play() has settled (DogEar times its starts from Play by it,
        // and sends a book again only when it never reached the player).
        const A = book('a1', 30), R = book('r1', 30), F = book('f1', 30), P = book('p1', 30), Q = book('q1', 30);
        const t = await setup({ items: { a1: A, r1: R, f1: F, p1: P, q1: Q }, durationOf: (url, id) => (id === 'p1' || id === 'q1' ? null : undefined) });
        const starts = [];
        t.hub.started = info => starts.push(info.itemId + ' ' + info.outcome);
        await t.pm.play({ items: [A] });
        await turns();
        check('started: told once it plays', starts.join() === 'a1 started', starts);
        t.media.playRejects = 'NotAllowedError';
        await t.pm.play({ items: [R] });
        await turns();
        check('started: refused (it waits for a tap)', starts.slice(1).join() === 'r1 refused' && t.el().paused, starts);
        t.media.playRejects = url => (idOf(url) === 'f1' && isStatic(url) ? 'NotSupportedError' : null);
        await t.pm.play({ items: [F] });
        await turns();
        check('started: failed, then the transcode jellyfin-web tries instead starts', starts.slice(2).join() === 'f1 failed,f1 started'
            && t.pm.errors.length === 1 && t.pm.errors[0].retried === true, starts);
        t.media.playRejects = null;
        t.pm.play({ items: [P] }); // settles once the player's play() has
        await turns();
        t.player.pause(); // before it could play (its metadata isn't in yet)
        await turns();
        check('started: interrupted by a pause before it played', starts.slice(4).join() === 'p1 interrupted', starts);
        t.pm.play({ items: [Q] });
        await turns();
        await t.pm.stop();
        await turns();
        check('started: interrupted by a stop before it played', starts.slice(5).join() === 'q1 interrupted', starts);
        const of = [];
        t.hub.started = info => { starts.push(info.itemId + ' ' + info.outcome); of.push(info.start); };
        const before = t.hub.starts();
        t.pm.play({ items: [P] }); // its metadata not in yet
        await turns();
        t.clock(5);
        await t.pm.play({ items: [A] }); // replaced before it played: jellyfin-web stops it first
        await turns();
        check('started: each told with its start\'s number (a replaced one with its own, older one)', starts.slice(6).join() === 'p1 interrupted,a1 started'
            && of[0] === before + 1 && of[1] === before + 2, { starts: starts.slice(6), of, before });
        done(t, 'started');
    }
    {
        const A = book('a1', 30), B = book('b2', 30);
        const t = await setup({ items: { a1: A, b2: B } });
        t.audio.initialState = 'suspended';
        await t.pm.play({ items: [A] });
        await turns();
        check('boost: available', t.hub.boostAvailable() === true);
        check('boost: off with no sound path is fine', t.hub.boost(false, false) === true && t.audio.contexts.length === 0);
        check('boost: not without a tap the first time, and no AudioContext made', t.hub.boost(true, false) === false && t.audio.contexts.length === 0 && t.hub.boostOn() === false && t.hub.contextState() === 'none');
        check('boost: from a tap: on', t.hub.boost(true, true) === true && t.hub.boostOn() === true);
        check('boost: one sound path through AudioContext\'s createMediaElementSource', t.audio.contexts.length === 1 && t.audio.sources === 1 && t.audio.sourceNodes[0].mediaElement === t.el());
        check('boost: a suspended context is resumed', t.audio.resumes === 1 && t.hub.contextState() === 'running');
        const source = t.audio.sourceNodes[0];
        check('boost: the compressor is in', JSON.stringify(t.audio.route(source)) === JSON.stringify(['source', 'gain', 'compressor', 'gain', 'gain', 'gain', 'destination']), t.audio.route(source));
        check('boost: off takes it out', t.hub.boost(false) === true && t.hub.boostOn() === false
            && JSON.stringify(t.audio.route(source)) === JSON.stringify(['source', 'gain', 'gain', 'gain', 'destination']), t.audio.route(source));
        check('boost: the path stays', t.audio.sources === 1 && t.audio.contexts.length === 1);
        check('boost: on again without a tap', t.hub.boost(true, false) === true && t.hub.boostOn() === true && t.audio.sources === 1
            && t.audio.route(source).includes('compressor'));
        await t.pm.play({ items: [B] });
        await turns();
        check('boost: the next file keeps the path and the boost', t.audio.sources === 1 && t.audio.contexts.length === 1 && t.audio.route(source).includes('compressor') && t.hub.boostOn() === true);
        done(t, 'boost');
    }
    {
        const t = await setup({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1', items: { a1: book('a1', 30) } });
        await t.pm.play({ items: [book('a1', 30)] });
        await turns();
        check('boost (iOS): not available', t.hub.boostAvailable() === false && t.hub.boost(true, true) === false && t.audio.contexts.length === 0);
        done(t, 'boost iOS');
    }
    {
        const t = await setup({ beforeLoad: w => { delete w.AudioContext; } });
        await t.pm.play({ items: [book('a1', 30)] });
        await turns();
        check('boost (no Web Audio): not available', t.hub.boostAvailable() === false && t.hub.boost(true, true) === false);
        done(t, 'boost no Web Audio');
    }
    {
        // A remote source played from its own site loads without CORS (see crossOrigin), and Web Audio gets silence from
        // media fetched so: no sound path is built for it, as for the Android app's route. The next file of the server's
        // asks for CORS, and has it.
        const R = book('r1', 30, { IsRemote: true, Path: REMOTE_SITE + 'r1.m4b' }), A = book('a1', 30);
        const t = await setup({ items: { r1: R, a1: A } });
        await t.pm.play({ items: [R] });
        await turns();
        check('boost (a remote source from its own site, no CORS): refused, no sound path built', t.el().getAttribute('src') === REMOTE_SITE + 'r1.m4b'
            && t.el().getAttribute('crossorigin') === null && t.hub.boost(true, true) === false && t.hub.boostOn() === false && t.audio.sources === 0
            && t.el().getAttribute('crossorigin') === null, { sources: t.audio.sources, on: t.hub.boostOn() });
        await t.pm.play({ items: [A] });
        await turns();
        check('boost (a remote source from its own site, no CORS): the next file of the server\'s has it', t.hub.boost(true, true) === true && t.hub.boostOn() === true && t.audio.sources === 1);
        done(t, 'boost remote source');
    }
    {
        // A remote source the server streams (one the browser can't play as it is, or whose site needs headers: a
        // transcode or the server's stream, `playbackmanager.js` 12.4 lines 610-630 and 2884-2905) comes from the page's
        // own origin: it keeps CORS, and the voice boost works on it.
        const R = book('r1', 30, { IsRemote: true }), T = book('t1', 30, { IsRemote: true, Path: REMOTE_SITE + 't1.m4b' });
        const t = await setup({ items: { r1: R, t1: T }, pm: { answer: item => (item.Id === 't1' ? 'Transcode' : null) } });
        await t.pm.play({ items: [T] });
        await turns();
        check('boost (a remote source the server transcodes): CORS kept', /^http:\/\/srv\/audio\/t1\//i.test(t.el().getAttribute('src'))
            && t.el().getAttribute('crossorigin') === 'anonymous', t.el().getAttribute('crossorigin'));
        await t.pm.play({ items: [R] });
        await turns();
        const streamed = t.el().getAttribute('src').indexOf('http://srv/Audio/r1/') === 0 && t.el().getAttribute('crossorigin') === 'anonymous';
        check('boost (a remote source the server streams): a sound path, the boost on', streamed && t.hub.boost(true, true) === true && t.hub.boostOn() === true
            && t.audio.sources === 1, { streamed, sources: t.audio.sources, on: t.hub.boostOn() });
        done(t, 'boost remote source, the server\'s stream');
    }
    {
        // Safari ignores an element's volume once it is routed into Web Audio: the volume goes on the path too.
        const t = await setup({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15' });
        await t.pm.play({ items: [book('a1', 30)] });
        await turns();
        check('boost (Safari): available on a Mac', t.hub.boostAvailable() === true && t.hub.boost(true, true) === true);
        const volumeNode = t.audio.sourceNodes[0].out[0].out[0].out[0].out[0].out[0]; // source, input, compressor, make-up, output, volume
        t.pm.setVolume(50);
        check('boost (Safari): the volume on the path', volumeNode && volumeNode.kind === 'gain' && volumeNode.gain.value === 0.125, volumeNode && volumeNode.gain.value);
        t.hub.setGain(0.5);
        check('boost (Safari): the fade on the path', volumeNode.gain.value === 0.0625);
        t.pm.setMute(true);
        check('boost (Safari): muted on the path', volumeNode.gain.value === 0);
        done(t, 'boost Safari');
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: the sound path's sleep
    const click = (w, target) => (target || w.document.body).dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
    {
        // Android suspends the context when something else takes the audio, and never wakes it.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A] });
        await turns();
        t.hub.boost(true, true);
        const ctx = t.audio.contexts[0];
        const resumes = t.audio.resumes;
        t.audio.sleep(ctx);
        await turns();
        check('sleep: woken when its context falls asleep while the element plays', ctx.state === 'running' && t.audio.resumes === resumes + 1
            && logged(t, 'sound path woken').some(l => l.data.reason === 'asleep while playing'), logged(t, 'sound path woken'));
        t.audio.sleep(ctx);
        await turns();
        check('sleep: not again within 3 s (a context the system keeps taking makes no loop)', ctx.state === 'suspended' && t.audio.resumes === resumes + 1);
        t.clock(3000);
        await turns();
        check('sleep: woken once the 3 s are up', ctx.state === 'running' && t.audio.resumes === resumes + 2);
        t.audio.resumeRefused = true;
        t.clock(5000);
        t.audio.sleep(ctx);
        await turns();
        check('sleep: a resume Android refuses leaves it asleep', ctx.state === 'suspended');
        t.audio.resumeRefused = false;
        click(t.w);
        await turns();
        check('sleep: woken at the next tap', ctx.state === 'running' && logged(t, 'sound path woken').some(l => l.data.reason === 'tap'));
        const afterTap = t.audio.resumes;
        click(t.w);
        await turns();
        check('sleep: a tap once awake does nothing', t.audio.resumes === afterTap);
        t.player.pause();
        await turns();
        t.clock(5000);
        t.audio.sleep(ctx);
        await turns();
        check('sleep: left asleep while paused', ctx.state === 'suspended' && t.audio.resumes === afterTap);
        t.player.unpause();
        await turns();
        check('sleep: woken when the element plays again', ctx.state === 'running' && logged(t, 'sound path woken').some(l => l.data.reason === 'play'));
        t.audio.resumeRefused = true;
        t.clock(5000);
        t.audio.sleep(ctx);
        await turns();
        t.audio.resumeRefused = false;
        t.w.document.dispatchEvent(new t.w.Event('visibilitychange'));
        await turns();
        check('sleep: woken when the page comes back to the front', ctx.state === 'running' && logged(t, 'sound path woken').some(l => l.data.reason === 'back in front'));
        check('sleep: hub.wake() false while awake', t.hub.wake('play pressed') === false);
        ctx.suspend();
        check('sleep: hub.wake() wakes it (DogEar\'s Play, while the tap counts)', t.hub.wake('play pressed') === true && ctx.state === 'running');
        done(t, 'sleep');
    }
    // A book playing through its sound path for a minute.
    const playingRouted = async () => {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A] });
        await turns();
        t.hub.boost(true, true);
        t.clock(60000);
        return { t, ctx: t.audio.contexts[0] };
    };
    // The sound path's context taken by the system, `times` times, one each `ms`.
    const takenAgain = async (t, ctx, times, ms) => {
        for (let i = 0; i < times; i++) {
            t.audio.sleep(ctx);
            await turns();
            t.clock(ms);
            await turns();
        }
    };
    // Woken by a fresh pair's first wake, and taken again: the rest after that pair is 20 s.
    const nextRestIs20s = async (t, ctx, name) => {
        const woken = ctx.state;
        await takenAgain(t, ctx, 2, 4000);
        t.audio.sleep(ctx);
        t.clock(11000);
        await turns();
        const resting = ctx.state;
        t.clock(9000);
        await turns();
        check(name, woken === 'running' && resting === 'suspended' && ctx.state === 'running', { woken, resting, now: ctx.state });
    };
    {
        // A context that wakes each time and is taken again (another app holds the audio).
        const { t, ctx } = await playingRouted();
        const r0 = t.audio.resumes;
        await takenAgain(t, ctx, 8, 3000);
        check('sleep: a context taken again after each wake: two wakes, then a fresh pair 10 s after the last', t.audio.resumes === r0 + 4, t.audio.resumes - r0);
        await takenAgain(t, ctx, 32, 3000);
        // In those 2 minutes: at 0, 3, 13, 16, 36, 39, 79 and 82 s.
        check('sleep: ...then after 20 s, 40 s: a long call isn\'t fought over', t.audio.resumes === r0 + 8, t.audio.resumes - r0);
        // Minutes of quiet, and three short sounds: the rest is 10 s again, not a minute.
        t.w.document.dispatchEvent(new t.w.Event('visibilitychange'));
        await turns();
        t.clock(300000);
        await takenAgain(t, ctx, 3, 4000);
        const quiet = ctx.state;
        t.clock(3000);
        await turns();
        check('sleep: ...and from 10 s again after minutes of quiet', quiet === 'suspended' && ctx.state === 'running', { quiet, now: ctx.state });
        done(t, 'sleep taken again and again');
    }
    {
        // Three short sounds of another app, 4 s apart, the phone locked: woken after the third too.
        const { t, ctx } = await playingRouted();
        await takenAgain(t, ctx, 3, 4000);
        const third = ctx.state;
        click(t.w); // the next tap wakes it before then
        await turns();
        const tapped = ctx.state;
        t.audio.sleep(ctx);
        await turns();
        t.clock(10000);
        await turns();
        check('sleep: taken three times in 10 s: the next tap wakes it, or else 10 s after the last wake', third === 'suspended' && tapped === 'running' && ctx.state === 'running', { third, tapped, now: ctx.state });
        t.clock(11000);
        t.audio.sleep(ctx);
        await turns();
        check('sleep: ...and awake for a while, it is woken again at once', ctx.state === 'running');
        done(t, 'sleep taken again');
    }
    {
        // A long call, the phone's timers 12 s late: the rests grow all the same.
        const { t, ctx } = await playingRouted();
        const now = t.w.Date.now;
        let late = 0;
        t.w.Date.now = () => now.call(t.w.Date) + late;
        await takenAgain(t, ctx, 3, 4000); // both wakes spent, the last one 8 s ago
        late = 12000;
        t.clock(6000);
        await turns();
        await nextRestIs20s(t, ctx, 'sleep: taken again and again, its timers late: the second rest is 20 s');
        t.w.Date.now = now;
        done(t, 'sleep taken again late');
    }
    {
        // A long call: a tap late in a rest, which Android refuses, begins the rest again.
        const { t, ctx } = await playingRouted();
        await takenAgain(t, ctx, 3, 4000); // both wakes spent, the last one 8 s ago
        t.audio.resumeRefused = true;
        click(t.w);
        await turns();
        t.audio.resumeRefused = false;
        const r0 = t.audio.resumes;
        t.clock(9000);
        await turns();
        const resting = t.audio.resumes - r0;
        t.clock(1000);
        await turns();
        check('sleep: a refused tap in a rest begins it again: no wake for 10 s, then one', resting === 0 && t.audio.resumes === r0 + 1 && ctx.state === 'running', { resting, after: t.audio.resumes - r0 });
        done(t, 'sleep tap in a rest');
    }
    {
        // A long call, the phone asleep: its word that the last wake took, and that the call took the sound path again,
        // comes 12 s later. The next rest is longer all the same.
        const { t, ctx } = await playingRouted();
        const now = t.w.Date.now;
        let late = 0;
        t.w.Date.now = () => now.call(t.w.Date) + late;
        await takenAgain(t, ctx, 1, 4000);
        const heard = ctx.listeners;
        const tell = () => heard.forEach(fn => fn.call(ctx, { type: 'statechange' }));
        ctx.listeners = [];
        t.audio.sleep(ctx);
        tell(); // the second wake, unheard
        await turns();
        t.audio.sleep(ctx);
        ctx.listeners = heard;
        late = 12000;
        tell();
        tell();
        await turns();
        t.clock(1);
        await turns();
        await nextRestIs20s(t, ctx, 'sleep: taken again, the word of it late: the next rest is 20 s');
        t.w.Date.now = now;
        done(t, 'sleep word late');
    }
    {
        // The boost turned on in a context the browser won't run: no unhandled rejection.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A] });
        await turns();
        t.hub.boost(true, true);
        t.hub.boost(false, true);
        const ctx = t.audio.contexts[0];
        ctx.resume = () => t.w.Promise.reject(new Error('resume refused'));
        t.player.pause();
        await turns();
        t.audio.sleep(ctx);
        const on = t.hub.boost(true, true);
        await turns();
        check('boost: on, its resume refused', on === true && t.hub.boostOn() === true); // an unhandled rejection is a FAIL of its own (tools/checks.js)
        done(t, 'boost resume refused');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A] });
        await turns();
        check('sleep: hub.wake() false without a sound path', t.hub.wake('play pressed') === false && t.audio.resumes === 0);
        done(t, 'sleep no path');
    }
    // A's file plays with its sound path, and is paused while a call takes the audio, which Android then keeps asleep,
    // saying yes to each resume. Returns the record of what the player tells DogEar of each start.
    const callWhilePaused = async (t, A) => {
        const starts = [];
        t.hub.started = info => starts.push(info.itemId + ' ' + info.outcome);
        await t.pm.play({ items: [A] });
        await turns();
        t.hub.boost(true, true);
        t.player.pause();
        await turns();
        t.audio.sleep(t.audio.contexts[0]);
        t.audio.resumeRefused = true;
        t.clock(5000);
        return starts;
    };
    {
        // Resumed after the call (the app plays it on) into the context Android keeps asleep.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        const starts = await callWhilePaused(t, A);
        const ctx = t.audio.contexts[0];
        const r0 = t.audio.resumes;
        t.player.unpause();
        await turns();
        check('sleep: playing on into a sleeping context: woken as it plays', t.audio.resumes === r0 + 1 && ctx.state === 'suspended');
        t.clock(2900);
        check('sleep: ...not again within 3 s', t.audio.resumes === r0 + 1);
        t.clock(100);
        check('sleep: ...again 3 s on, while it stays asleep', t.audio.resumes === r0 + 2);
        t.el().dispatchEvent(new t.w.Event('waiting')); // it buffers, and plays on
        t.el().dispatchEvent(new t.w.Event('playing'));
        t.clock(3000);
        check('sleep: ...and once more, a buffering on the way not counting as a new play', t.audio.resumes === r0 + 3);
        t.clock(9000);
        check('sleep: ...then no more (the next tap tries)', t.audio.resumes === r0 + 3 && logged(t, 'sound path still asleep').length === 1);
        check('sleep: not a start, so DogEar isn\'t told', starts.join() === 'a1 started', starts);
        t.audio.resumeRefused = false;
        click(t.w);
        await turns();
        check('sleep: the next tap wakes it', ctx.state === 'running');
        done(t, 'sleep playing on');
    }
    {
        // A book started into a sleeping context (a call took the audio while it was paused): DogEar is told it started,
        // and that it stayed asleep once the wakes are spent; not when one of them takes.
        const A = book('a1', 30), B = book('b2', 30), C = book('c3', 30);
        const t = await setup({ items: { a1: A, b2: B, c3: C } });
        const starts = await callWhilePaused(t, A);
        const ctx = t.audio.contexts[0];
        await t.pm.play({ items: [B] });
        await turns();
        check('asleep start: told it started, the sound path asleep', starts.slice(1).join() === 'b2 started' && ctx.state === 'suspended', starts);
        t.clock(6000);
        check('asleep start: not told before its wakes are spent', starts.slice(1).join() === 'b2 started', starts);
        t.clock(3000);
        check('asleep start: told it stayed asleep', starts.slice(1).join() === 'b2 started,b2 asleep', starts);
        t.clock(9000);
        check('asleep start: once', starts.slice(1).join() === 'b2 started,b2 asleep', starts);
        t.player.pause();
        await turns();
        t.clock(5000);
        await t.pm.play({ items: [C] });
        await turns();
        t.audio.resumeRefused = false;
        t.clock(3000);
        check('asleep start: woken 3 s on', ctx.state === 'running');
        t.clock(9000);
        check('asleep start: not told of a sleep that a wake ended', starts.slice(3).join() === 'c3 started', starts);
        done(t, 'asleep start');
    }
    {
        // Asleep, the element may not get going at all (its clock still, its play() unsettled): told all the same.
        const A = book('a1', 30), B = book('b2', 30);
        const t = await setup({ items: { a1: A, b2: B }, durationOf: (url, id) => (id === 'b2' ? null : undefined) });
        const starts = await callWhilePaused(t, A);
        t.pm.play({ items: [B] }); // settles once the player's play() has
        await turns();
        check('asleep start, play() pending: nothing told yet', starts.slice(1).join() === '' && t.hub.item() === B, starts);
        t.clock(9000);
        check('asleep start, play() pending: told it stayed asleep once the wakes are spent', starts.slice(1).join() === 'b2 asleep', starts);
        done(t, 'asleep start pending');
    }
    {
        // Timers that run late (a phone asleep): still two wakes, then DogEar is told.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B } });
        const starts = await callWhilePaused(t, A);
        await t.pm.play({ items: [B] });
        await turns();
        const r0 = t.audio.resumes, now = t.w.Date.now;
        let late = 0;
        t.w.Date.now = () => now.call(t.w.Date) + late;
        for (let i = 0; i < 6; i++) {
            late += 12000;
            t.clock(3000);
            await turns();
        }
        check('asleep start, its timers 12 s late: told it stayed asleep, after two more wakes', starts.slice(1).join() === 'b2 started,b2 asleep' && t.audio.resumes === r0 + 2, { starts, wakes: t.audio.resumes - r0 });
        t.w.Date.now = now;
        done(t, 'asleep start late');
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: the Android app's audio output
    {
        const A = book('a1', 30), R = book('r1', 30, { IsRemote: true, Path: REMOTE_SITE + 'r1.m4b' });
        const t = await setup({ items: { a1: A, r1: R }, android: true });
        await t.pm.play({ items: [A] });
        await turns();
        const el = t.el();
        check('app route: the element goes through Web Audio once it plays', t.audio.contexts.length === 1 && t.audio.sources === 1
            && t.audio.sourceNodes[0].mediaElement === el && logged(t, 'routed for the low-latency output').length === 1);
        check('app route: straight through (the boost off)', JSON.stringify(t.audio.route(t.audio.sourceNodes[0])) === JSON.stringify(['source', 'gain', 'gain', 'gain', 'destination'])
            && t.hub.boostOn() === false && t.hub.contextState() === 'running', t.audio.route(t.audio.sourceNodes[0]));
        check('app route: the voice boost then needs no tap and makes no new context', t.hub.boost(true, false) === true && t.hub.boostOn() === true
            && t.audio.contexts.length === 1 && t.audio.sources === 1);
        await t.pm.play({ items: [R] });
        await turns();
        check('app route: once routed, a remote source asks for CORS too (else it would reach the path as silence)', el.getAttribute('crossorigin') === 'anonymous');
        done(t, 'app route');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A] });
        await turns();
        check('app route: not in a browser', t.audio.contexts.length === 0 && t.audio.sources === 0);
        done(t, 'app route browser');
    }
    {
        // A context made without a tap that doesn't run yet: built at the next tap that runs it.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, android: true });
        t.audio.initialState = 'suspended';
        t.audio.resumeRefused = true;
        await t.pm.play({ items: [A] });
        await turns();
        check('app route: not built in a context that doesn\'t run', t.audio.contexts.length === 1 && t.audio.sources === 0);
        t.audio.resumeRefused = false;
        click(t.w);
        await turns();
        check('app route: built once a tap runs it', t.audio.sources === 1 && t.hub.contextState() === 'running');
        t.media.advance(t.el(), 1);
        await t.pm.stop();
        await t.pm.play({ items: [A] });
        await turns();
        check('app route: once only', t.audio.contexts.length === 1 && t.audio.sources === 1);
        done(t, 'app route suspended');
    }
    {
        const R = book('r1', 30, { IsRemote: true, Path: REMOTE_SITE + 'r1.m4b' }), A = book('a1', 30);
        const t = await setup({ items: { r1: R, a1: A }, android: true });
        await t.pm.play({ items: [R] });
        await turns();
        check('app route: not for a remote source fetched without CORS', t.el().getAttribute('crossorigin') === null && t.audio.contexts.length === 0);
        await t.pm.play({ items: [A] });
        await turns();
        check('app route: routed with the next file of the server\'s', t.audio.sources === 1);
        done(t, 'app route remote');
    }
    {
        // A remote source the server streams comes from the page's origin, with CORS: routed as the server's own files.
        const R = book('r1', 30, { IsRemote: true });
        const t = await setup({ items: { r1: R }, android: true });
        await t.pm.play({ items: [R] });
        await turns();
        check('app route: a remote source the server streams is routed', t.el().getAttribute('crossorigin') === 'anonymous' && t.audio.sources === 1,
            { crossorigin: t.el().getAttribute('crossorigin'), sources: t.audio.sources });
        done(t, 'app route remote, the server\'s stream');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, android: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });
        await t.pm.play({ items: [A] });
        await turns();
        check('app route: never where Web Audio is off limits (iOS)', t.audio.contexts.length === 0);
        done(t, 'app route iOS');
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: a book started without a tap
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, android: true });
        t.media.playRejects = 'NotAllowedError';
        await t.pm.play({ items: [A] });
        await turns();
        const el = t.el();
        check('app autoplay: refused, it waits paused', el.paused === true && t.hub.item() === A && t.pm.errors.length === 0);
        t.media.playRejects = null;
        const button = t.w.document.createElement('button');
        t.w.document.body.appendChild(button);
        click(t.w, button);
        await turns();
        check('app autoplay: a tap on a control is the control\'s', el.paused === true);
        const key = new t.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
        t.w.document.body.dispatchEvent(key);
        await turns();
        check('app autoplay: nor does a key that goes back start it', el.paused === true);
        const div = t.w.document.createElement('div');
        t.w.document.body.appendChild(div);
        click(t.w, div);
        await turns();
        check('app autoplay: the next tap elsewhere starts it', el.paused === false && logged(t, 'started at a tap').length === 1);
        click(t.w, div);
        await turns();
        check('app autoplay: once', logged(t, 'started at a tap').length === 1);
        done(t, 'app autoplay');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, android: true });
        t.media.playRejects = 'NotAllowedError';
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        t.media.playRejects = null;
        click(t.w);
        await turns();
        check('app autoplay: not once it was stopped', t.el().paused === true && t.hub.item() === null && logged(t, 'started at a tap').length === 0);
        done(t, 'app autoplay stopped');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        t.media.playRejects = 'NotAllowedError';
        await t.pm.play({ items: [A] });
        await turns();
        t.media.playRejects = null;
        click(t.w);
        await turns();
        check('app autoplay: a browser leaves it to the listener\'s Play', t.el().paused === true);
        done(t, 'app autoplay browser');
    }

    {
        // Started by a button instead, and paused later: the tap that was awaited is forgotten.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, android: true });
        t.media.playRejects = 'NotAllowedError';
        await t.pm.play({ items: [A] });
        await turns();
        t.media.playRejects = null;
        t.pm.unpause();
        await turns();
        const played = !t.el().paused;
        t.pm.pause();
        await turns();
        click(t.w);
        await turns();
        check('app autoplay: played by its button and paused, a tap doesn\'t start it again', played && t.el().paused === true && logged(t, 'started at a tap').length === 0,
            { played, paused: t.el().paused });
        done(t, 'app autoplay, paused later');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, android: true });
        t.media.playRejects = 'NotAllowedError';
        await t.pm.play({ items: [A] });
        await turns();
        t.media.playRejects = null;
        t.pm.pause();
        click(t.w);
        await turns();
        check('app autoplay: paused while it waits, a tap doesn\'t start it', t.el().paused === true);
        done(t, 'app autoplay, paused as it waits');
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: a leftover player after a video
    const video = id => ({ Id: id, Name: 'Video', Type: 'Episode', MediaType: 'Video', ServerId: 'srv1', RunTimeTicks: 20 * MIN });
    const letGos = t => logged(t, 'let go of the leftover player').map(l => l.data);
    // A play whose PlaybackInfo the server refuses.
    const playRefused = async (t, item) => {
        t.pm.hold('playbackInfo');
        const play = t.pm.play({ items: [item] });
        await turns();
        t.pm.release('playbackInfo', new Error('refused by the server'));
        t.pm.unhold('playbackInfo');
        await play;
        await turns();
    };
    {
        // The Android app: a video started while a book plays goes to the app's own player, which never becomes current;
        // jellyfin-web's change of item stops this player first, and announces it, naming the video. The book is the first
        // play since the page loaded, when playbackManager has no _currentPlayer yet.
        const A = book('a1', 30), B = book('b2', 20), V = video('v1');
        const t = await setup({ items: { a1: A, b2: B }, own: true, android: true });
        check('leftover: a fresh page\'s playbackManager has no current player yet', !('_currentPlayer' in t.pm));
        await t.pm.play({ items: [A] });
        await turns();
        t.media.advance(t.el(), 5);
        let atStop = null;
        t.deps.events.on(t.pm, 'playbackstop', (e, info) => {
            if (info.nextItem === V) {
                atStop = { current: t.pm.getCurrentPlayer() && (t.pm.getCurrentPlayer().id || 'a player'), item: t.hub.item(), letGos: letGos(t) };
            }
        });
        await t.pm.play({ items: [V] });
        await turns();
        check('leftover: let go at the stop that names the video, which would leave it current with nothing loaded (jellyfin-web #8900)',
            !!atStop && atStop.current === null && atStop.item === null && atStop.letGos.length === 1 && atStop.letGos[0] === 'stopped for another player', atStop);
        check('leftover: the video plays in the app\'s player, this one stopped', t.own.plays.join() === 'v1' && t.hub.item() === null && t.pm.getCurrentPlayer() === null);
        const changes = [];
        t.deps.events.on(t.pm, 'playerchange', (e, now, target, before) => changes.push([now === t.player ? 'dogear' : now, before]));
        await t.pm.play({ items: [B] });
        await turns();
        check('leftover: the next book plays', t.pm.failedPlays.length === 0 && t.hub.item() === B && t.el().paused === false && letGos(t).length === 1, t.pm.failedPlays);
        check('leftover: ...its player announced as current again: let go with its target, as jellyfin-web lets a player go',
            JSON.stringify(changes) === JSON.stringify([['dogear', null]]), changes);
        done(t, 'leftover video');
    }
    {
        // ... that video's play settles with no event of jellyfin-web's (the app's player keeps its own playlist): the
        // change of item its stop announced is over as it settles, not 15 s on.
        const A = book('a1', 30), V = video('v1');
        const t = await setup({ items: { a1: A }, own: true, android: true });
        await t.pm.play({ items: [A] });
        await turns();
        t.media.advance(t.el(), 5);
        let atStop = 0, events = 0;
        t.deps.events.on(t.pm, 'playbackstop', (e, info) => {
            atStop = info.nextItem === V ? t.hub.changing() : atStop;
        });
        ['playbackstart', 'playbackcancelled', 'playbackerror'].forEach(type => t.deps.events.on(t.pm, type, () => { events++; }));
        await t.pm.play({ items: [V] });
        check('leftover: the video\'s play settles with no event of its own: the change of item its stop announced is over then',
            atStop > t.w.Date.now() && events === 0 && t.own.plays.join() === 'v1' && t.hub.item() === null && t.hub.changing() === 0,
        { atStop: atStop - t.w.Date.now(), events, plays: t.own.plays, changing: t.hub.changing() });
        done(t, 'leftover video, its play settled');
    }
    {
        // A video queued after the book's file (with the user's autoplay on): jellyfin-web stops the file naming the video
        // while it still holds the file (not left over), then again as it goes on (naming the queue's entry), and its
        // change of item stops this player once more, naming the video, the file let go of: let go there. In a browser
        // Jellyfin's video player then plays the video. The Android app's is given no items (`playbackmanager.js`: 12.4
        // lines 2714 and 2493; only the play that set the queue has them, 2366), so the play fails, and jellyfin-web gives
        // it up.
        for (const { where, android, then, plays, current, failed, changes } of [
            { where: 'a browser', android: false, then: 'and Jellyfin\'s video player plays it, the one player change',
                plays: 'v1', current: 'htmlvideoplayer', failed: '', changes: [['htmlvideoplayer', null]] },
            { where: 'the Android app', android: true, then: 'given up, the player change cancelPlayback would have announced is, once; nothing plays or is current',
                plays: '', current: null, failed: 'v1', changes: [[null, 'dogearplayer'], 'cancelled'] }
        ]) {
            const A = book('a1', 30), V = video('v1');
            const t = await setup({ items: { a1: A }, own: true, android });
            await t.pm.play({ items: [A, V] });
            await turns();
            const atStops = [], changed = [];
            t.deps.events.on(t.pm, 'playbackstop', (e, info) => {
                const next = info.nextItem === V ? 'video' : info.nextItem && info.nextItem.item === V ? 'entry' : info.nextItem;
                atStops.push({ next, current: t.pm.getCurrentPlayer() === t.player, letGos: letGos(t).length });
            });
            t.deps.events.on(t.pm, 'playerchange', (e, now, target, before) => changed.push([now && now.id, before && before.id]));
            t.deps.events.on(t.pm, 'playbackcancelled', () => changed.push('cancelled'));
            t.media.finish(t.el());
            await turns();
            check(`leftover: a video queued after a file, in ${where}: let go only at the stop that leaves it with nothing loaded`,
                JSON.stringify(atStops) === JSON.stringify([{ next: 'video', current: true, letGos: 0 }, { next: 'entry', current: true, letGos: 0 }, { next: 'video', current: false, letGos: 1 }]), atStops);
            const now = { plays: t.own.plays.join(), current: (t.pm.getCurrentPlayer() || { id: null }).id, failed: t.pm.failedPlays.map(f => f.itemId).join(), changes: changed };
            check('leftover: ...' + then, JSON.stringify(now) === JSON.stringify({ plays, current, failed, changes }) && t.hub.item() === null && t.hub.changing() === 0,
                Object.assign(now, { changing: t.hub.changing() }));
            done(t, 'leftover queued video, in ' + where);
        }
    }
    {
        // A change to another book: at its stop this player is current with nothing loaded too, the next item not set yet;
        // it plays that item, so it isn't let go then. A play asked for at that moment (a second tap) would throw on the
        // empty player once the first one's file, the older, is left unplayed (see "the newest start wins"): it lets
        // the player go, and the book plays.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B } });
        await t.pm.play({ items: [A] });
        await turns();
        let during = null;
        t.deps.events.on(t.pm, 'playbackstop', (e, info) => {
            if (during === null) {
                during = { next: info.nextItem && info.nextItem.Id, looks: t.pm.getCurrentPlayer() === t.player && t.hub.item() === null && t.pm.currentItem(t.player) === null,
                    letGos: letGos(t).length };
                t.pm.play({ items: [B] });
                during.kept = t.pm.getCurrentPlayer() === t.player;
            }
        });
        t.pm.play({ items: [B] }); // the older of the two: its play() is left unanswered, and it never settles
        await turns(20);
        check('leftover: a change to another book isn\'t let go at its stop; a play asked for then lets it go', !!during && during.next === 'b2' && during.looks && !during.kept
            && during.letGos === 0 && letGos(t).length === 1, during);
        check('leftover: and the new book plays, started once', t.pm.getCurrentPlayer() === t.player && t.hub.item() === B && t.el().paused === false
            && reportsOf(t, 'start', 'b2').length === 1 && t.pm.failedPlays.length === 0, { starts: reportsOf(t, 'start', 'b2').length, failed: t.pm.failedPlays.length });
        await t.pm.stop();
        check('leftover: nothing to do after a plain stop', t.pm.getCurrentPlayer() === null && letGos(t).length === 1);
        done(t, 'leftover change');
    }
    {
        // A file played to its end with the next one queued: jellyfin-web goes on with nextTrack (not play), and its change
        // of item stops this player again, naming the next file, with nothing loaded: never let go.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B } });
        await t.pm.play({ items: [A, B] });
        await turns();
        const atStops = [];
        t.deps.events.on(t.pm, 'playbackstop', (e, info) => {
            atStops.push({ next: info.nextItem && info.nextItem.Id, holds: !!t.pm.currentItem(t.player) });
        });
        t.media.finish(t.el());
        await turns();
        check('leftover: never let go between a file played to its end and the next', JSON.stringify(atStops) === JSON.stringify([{ next: 'b2', holds: true }, { next: 'b2', holds: false }])
            && t.hub.item() === B && t.pm.getCurrentPlayer() === t.player && letGos(t).length === 0, atStops);
        done(t, 'leftover next file');
    }
    {
        // A player left over some other way (set up by hand here) is let go before the next play, which would fail inside
        // jellyfin-web; not at another player's stop, and not while the change of item that stop named may be under way.
        const A = book('a1', 30), B = book('b2', 20), V = video('v1');
        const t = await setup({ items: { a1: A, b2: B } });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        await turns();
        t.pm._currentPlayer = t.player;
        t.deps.events.trigger(t.pm, 'playbackstop', [{ player: { id: 'other' }, nextItem: V }]);
        check('leftover: not let go at another player\'s stop', t.pm.getCurrentPlayer() === t.player && letGos(t).length === 0);
        t.clock(15000); // that change never came: given up
        await t.pm.play({ items: [B] });
        await turns();
        check('leftover: let go before the next play (which would fail inside jellyfin-web)', t.pm.failedPlays.length === 0 && t.hub.item() === B
            && letGos(t).length === 1 && letGos(t)[0] === 'before play', t.pm.failedPlays);
        done(t, 'leftover before play');
    }
    {
        // A video in Jellyfin's own player (a browser), which the server refuses, picked while a book plays: this player is
        // let go at the stop that names it, and playbackManager gives up on the video (cancelPlayback), finding no player
        // current. The player change it would have announced (removeCurrentPlayer), which the now-playing bar and the
        // media session follow, is announced once; another refused play with nothing current announces nothing.
        const A = book('a1', 30), B = book('b2', 20), V = video('v1');
        const t = await setup({ items: { a1: A, b2: B }, own: true });
        const changes = [];
        t.deps.events.on(t.pm, 'playerchange', (e, ...args) => changes.push(args.map(p => p && (p === t.player ? 'dogear' : p.id || 'a player'))));
        await t.pm.play({ items: [A] });
        await turns();
        changes.length = 0;
        let cancelled = 0;
        t.deps.events.on(t.pm, 'playbackcancelled', () => { cancelled++; });
        await playRefused(t, V);
        check('leftover: let go, then the video refused: the player change cancelPlayback would have announced',
            cancelled === 1 && letGos(t).join() === 'stopped for another player' && JSON.stringify(changes) === JSON.stringify([[null, null, 'dogear']])
            && t.pm.getCurrentPlayer() === null && t.own.plays.length === 0 && t.hub.changing() === 0, { cancelled, changes, letGos: letGos(t) });
        await playRefused(t, video('v2'));
        check('leftover: ...once: another refused play, with nothing current, announces nothing', cancelled === 2 && changes.length === 1, changes);
        await t.pm.play({ items: [B] });
        await turns();
        check('leftover: ...and the next book plays, its player change announced (the bar comes back)', t.hub.item() === B
            && t.el().paused === false && t.pm.getCurrentPlayer() === t.player && changes.length === 2 && JSON.stringify(changes[1]) === JSON.stringify(['dogear', null, null]), changes);
        done(t, 'leftover refused video');
    }
    {
        // ... with a 'playerchange' listener that throws: 'playbackcancelled' still reaches the listeners after this
        // player's, as jellyfin-web's trigger has no catch (`utils/events.ts` 12.4 line 41).
        const A = book('a1', 30), V = video('v1');
        const t = await setup({ items: { a1: A }, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        let threw = 0, cancelled = 0;
        t.deps.events.on(t.pm, 'playerchange', () => { threw++; throw new Error('listener broke'); });
        t.deps.events.on(t.pm, 'playbackcancelled', () => { cancelled++; });
        await playRefused(t, V);
        check('leftover: a listener that throws on that player change keeps no other from the cancelled play', threw === 1 && cancelled === 1, { threw, cancelled });
        done(t, 'leftover refused video, a listener throws');
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: a stop between two items
    // A file played to its end with the next one queued: jellyfin-web names it in its stop, keeps this player current and
    // plays it a moment later (onPlaybackStopped: getCurrentUser, then nextTrack, PlaybackInfo, play). A Stop in that time
    // finds the player holding nothing. gatedNext: the next file's profile waits for a promise the test releases (its
    // PlaybackInfo, and so its play(), are on their way until then).
    const gatedNext = id => gatedProfile(item => !!item && item.Id === id);
    const stopsBetween = t => logged(t, 'stop between two items').length;
    {
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B } });
        await t.pm.play({ items: [A, B] });
        await turns();
        t.media.finish(t.el());
        const between = t.hub.item() === null && t.pm.stops.length === 1 && t.pm.stops[0].nextItem === B && t.hub.changing() > 0 && t.pm.getCurrentPlayer() === t.player;
        let changingAtStop = null;
        t.deps.events.on(t.pm, 'playbackstop', () => { changingAtStop = t.hub.changing(); });
        await t.pm.stop(); // before jellyfin-web's nextTrack has run
        check('stop between two files, before nextTrack: heard, a stop with nothing next', between && t.pm.stops.length === 2 && t.pm.stops[1].nextItem === null
            && stopsBetween(t) === 1, { between, stops: t.pm.stops.map(s => s.nextItem && s.nextItem.Id) });
        check('...: the change of item over at that stop (DogEar hears a stop, not a change)', changingAtStop === 0 && t.hub.changing() === 0, changingAtStop);
        check('...: jellyfin-web stops as for any Stop: its queue reset, no player current', t.pm.playlist.length === 0 && t.pm.getCurrentPlayer() === null);
        const ends = reportsOf(t, 'stopped', 'a1');
        check('...: the stop reported again where the file ended', ends.length === 2 && ends.every(r => r.PositionTicks === 30 * MIN), ends.map(r => r.PositionTicks));
        await turns();
        check('...: the next file isn\'t played', t.pm.streamInfos.length === 1 && t.hub.item() === null && reportsOf(t, 'start', 'b2').length === 0
            && t.el().getAttribute('src') === null, t.pm.streamInfos.map(s => s.item.Id));
        t.clock(15000);
        await t.pm.play({ items: [B] }); // the very entry jellyfin-web had queued, once no play of that change can be on its way
        await turns();
        check('...: that file asked for later plays', t.hub.item() === B && t.el().paused === false && reportsOf(t, 'start', 'b2').length === 1);
        done(t, 'stop between files before nextTrack');
    }
    {
        // ... with a stream change of the file that ended on its way (a transcode's seek just before its end, or a skip
        // back in the gap): jellyfin-web has set isChangingStream, which leaves a stop unheard too.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B } });
        await t.pm.play({ items: [A, B] });
        await turns();
        t.media.finish(t.el());
        t.player.isChangingStream = true;
        await t.pm.stop();
        check('stop between two files during a stream change of the ended one: heard all the same', t.pm.stops.length === 2 && t.pm.stops[1].nextItem === null
            && t.player.isChangingStream === false && t.pm.getCurrentPlayer() === null, t.pm.stops.map(s => s.nextItem && s.nextItem.Id));
        done(t, 'stop between files during a stream change');
    }
    {
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile });
        let hidden = 0, started = 0;
        t.deps.loading.hide = () => { hidden++; };
        await t.pm.play({ items: [A, B] });
        await turns();
        t.media.finish(t.el());
        await turns();
        // jellyfin-web's nextTrack is under way: onPlaybackChanging has stopped this player (its own stop, no Stop) and
        // named the next file again; its PlaybackInfo waits.
        const underWay = t.pm.stops.length === 2 && t.pm.stops[1].nextItem === B && t.pm.streamInfos.length === 1 && t.hub.changing() > 0 && stopsBetween(t) === 0;
        await t.pm.stop();
        check('stop while the next file is on its way: heard, a stop with nothing next', underWay && t.pm.stops.length === 3 && t.pm.stops[2].nextItem === null
            && t.pm.getCurrentPlayer() === null && t.hub.changing() === 0, { underWay, stops: t.pm.stops.map(s => s.nextItem && s.nextItem.Id) });
        const n = t.pm.reports.length;
        t.deps.events.on(t.pm, 'playbackstart', () => { started++; });
        g.release();
        await turns();
        check('...: the next file, arriving, isn\'t played', t.pm.streamInfos.length === 2 && t.pm.streamInfos[1].item === B && t.el().getAttribute('src') === null
            && t.hub.item() === null && logged(t, 'play after a stop between two items: not played').length === 1, t.pm.streamInfos.map(s => s.item.Id));
        check('...: nor answered: no start, nothing reported, jellyfin-web holds no stream and no player', started === 0 && t.pm.reports.length === n
            && t.player.streamInfo === null && t.pm.getCurrentPlayer() === null, { started, reports: t.pm.reports.slice(n) });
        check('...: the loading spinner jellyfin-web shows for it hidden', hidden === 1, hidden);
        check('...: the change of item stays over', t.hub.changing() === 0);
        await t.pm.play({ items: [B] });
        await turns();
        check('...: a play asked for afterwards plays', t.hub.item() === B && t.el().paused === false && reportsOf(t, 'start', 'b2').length === 1);
        done(t, 'stop between files after nextTrack');
    }
    {
        // Another play asked for while the next file is still on its way plays, and the next file, arriving after it,
        // still isn't played.
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B, c3: C }, profile: g.profile });
        await t.pm.play({ items: [A, B] });
        await turns();
        t.media.finish(t.el());
        await turns();
        await t.pm.stop();
        await t.pm.play({ items: [C] });
        await turns();
        const playing = t.hub.item() === C && t.el().paused === false && stopsBetween(t) === 1;
        g.release();
        await turns();
        check('stop between files, then another play before the next file arrives: that play plays, the next file doesn\'t', playing && t.hub.item() === C
            && t.el().paused === false && t.player.streamInfo.item === C && t.pm.getCurrentPlayer() === t.player && reportsOf(t, 'start', 'c3').length === 1
            && reportsOf(t, 'start', 'b2').length === 0 && logged(t, 'play after a stop between two items: not played').length === 1,
        { playing, item: t.hub.item() && t.hub.item().Id, starts: t.pm.reports.filter(r => r.kind === 'start').map(r => r.ItemId) });
        done(t, 'play after a stop between files');
    }
    // A Stop while a move is on its way: a play asked of playbackManager, Next, Previous or a queue entry. Each runs
    // playInternal: its pre-play and network checks (here a server round trip after the call), then onPlaybackChanging
    // (the file playing stopped, the new one named), then the PlaybackInfo wait (gatedNext holds it), then play().
    const notPlayed = t => logged(t, 'play after a stop between two items: not played').length;
    {
        // After onPlaybackChanging: the player holds nothing, and the new file waits for its PlaybackInfo.
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile });
        let hidden = 0, started = 0;
        t.deps.loading.hide = () => { hidden++; };
        await t.pm.play({ items: [A] });
        await turns();
        t.pm.play({ items: [B] });
        await turns();
        const between = t.hub.item() === null && t.pm.stops.length === 1 && t.pm.stops[0].nextItem === B && t.hub.changing() > 0 && t.pm.getCurrentPlayer() === t.player;
        let changingAtStop = null;
        t.deps.events.on(t.pm, 'playbackstop', () => { changingAtStop = t.hub.changing(); });
        t.deps.events.on(t.pm, 'playbackstart', () => { started++; });
        await t.pm.stop();
        check('a Stop while a play waits for its PlaybackInfo: heard, a stop with nothing next', between && t.pm.stops.length === 2 && t.pm.stops[1].nextItem === null
            && stopsBetween(t) === 1 && reportsOf(t, 'stopped', 'a1').length === 1, { between, stops: t.pm.stops.map(s => s.nextItem && s.nextItem.Id) });
        check('...: the change over at that stop, jellyfin-web stopped as for any Stop (its queue reset, no player current)', changingAtStop === 0 && t.hub.changing() === 0
            && t.pm.playlist.length === 0 && t.pm.getCurrentPlayer() === null, changingAtStop);
        const n = t.pm.reports.length;
        g.release();
        await turns();
        check('...: the file arriving isn\'t played, nor answered (no start, nothing reported, no stream held, no player)', t.pm.streamInfos.length === 2
            && t.pm.streamInfos[1].item === B && t.el().getAttribute('src') === null && t.hub.item() === null && notPlayed(t) === 1 && started === 0
            && t.pm.reports.length === n && t.player.streamInfo === null && t.pm.getCurrentPlayer() === null, { started, reports: t.pm.reports.slice(n) });
        check('...: the loading spinner jellyfin-web shows for it hidden', hidden === 1, hidden);
        await t.pm.play({ items: [B] });
        await turns();
        check('...: a play asked for afterwards plays', t.hub.item() === B && t.el().paused === false && reportsOf(t, 'start', 'b2').length === 1);
        done(t, 'stop during a play');
    }
    {
        // Two plays asked one after the other from idle, the second's PlaybackInfo slower: the first one's play(), coming
        // while the newer play is under way, isn't played (see "the newest start wins"), which doesn't end the second
        // one's move: a Stop then still holds the second back.
        const A0 = book('a0', 30), A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a0: A0, a1: A, b2: B }, profile: g.profile });
        await t.pm.play({ items: [A0] });
        await turns();
        await t.pm.stop();
        t.pm.play({ items: [A] });
        t.pm.play({ items: [B] });
        await turns();
        const first = t.hub.item() === null && t.pm.getCurrentPlayer() === null && logged(t, 'a newer start since: not played').length === 1
            && reportsOf(t, 'start', 'a1').length === 0;
        await t.pm.stop();
        g.release();
        await turns();
        check('two plays from idle, the first one\'s play() first: not played; then a Stop: the second, arriving, isn\'t played either', first && t.hub.item() === null
            && t.el().getAttribute('src') === null && reportsOf(t, 'start', 'b2').length === 0 && notPlayed(t) === 1 && t.pm.getCurrentPlayer() === null,
        { first, item: t.hub.item() && t.hub.item().Id, starts: t.pm.reports.filter(r => r.kind === 'start').map(r => r.ItemId) });
        done(t, 'stop after the first of two plays');
    }
    {
        // Next pressed while a play asked of playbackManager loads (its metadata not in yet): Next stops that play's file
        // (onPlaybackChanging), and jellyfin-web reports its start all the same (the play() interrupted, resolved). That
        // start, while its play is still under way, doesn't end Next's move either: a Stop then holds the next file back.
        const A1 = book('a1', 30), A2 = book('a2', 30), B = book('b2', 20), g = gatedNext('a2');
        const t = await setup({ items: { a1: A1, a2: A2, b2: B }, profile: g.profile, durationOf: (url, id) => (id === 'b2' ? null : undefined) });
        await t.pm.play({ items: [A1, A2] });
        await turns();
        t.pm.play({ items: [B] });
        await turns();
        const loading = t.hub.item() === B && t.el().readyState === 0;
        t.pm.nextTrack();
        await turns();
        const startedB = reportsOf(t, 'start', 'b2').length === 1 && t.hub.item() === null;
        await t.pm.stop();
        g.release();
        await turns();
        check('Next while a play loads, a Stop after that play\'s start: the next file, arriving, isn\'t played', loading && startedB
            && t.hub.item() === null && reportsOf(t, 'start', 'a2').length === 0 && notPlayed(t) === 1 && t.pm.getCurrentPlayer() === null,
        { loading, startedB, item: t.hub.item() && t.hub.item().Id, starts: t.pm.reports.filter(r => r.kind === 'start').map(r => r.ItemId) });
        done(t, 'stop after Next while a play loads');
    }
    {
        // Two plays from idle, both waiting for the device's profile, and a Stop; then the server refuses the first one
        // (onPlaybackRejection, cancelPlayback's 'playbackcancelled': `playbackmanager.js` 12.4 lines 2407-2410 and
        // 2419-2437). That older play's cancel doesn't free the move the Stop ended: the second, arriving, isn't played.
        const A0 = book('a0', 30), A = book('a1', 30), B = book('b2', 20);
        let refuseA, releaseB;
        const gA = new Promise((resolve, reject) => { refuseA = reject; }), gB = new Promise(resolve => { releaseB = resolve; });
        gA.catch(() => {});
        const t = await setup({ items: { a0: A0, a1: A, b2: B }, profile: item => (item && item.Id === 'a1' ? gA.then(() => browserProfile())
            : item && item.Id === 'b2' ? gB.then(() => browserProfile()) : browserProfile()) });
        await t.pm.play({ items: [A0] });
        await turns();
        await t.pm.stop();
        t.pm.play({ items: [A] });
        t.pm.play({ items: [B] });
        await turns();
        await t.pm.stop();
        refuseA(new Error('refused'));
        await turns();
        const cancelled = t.pm.failedPlays.length === 1 && t.pm.failedPlays[0].itemId === 'a1';
        releaseB();
        await turns();
        check('two plays from idle, a Stop, then the first one cancelled: the second, arriving, isn\'t played', cancelled && t.hub.item() === null
            && reportsOf(t, 'start', 'b2').length === 0 && notPlayed(t) === 1 && t.pm.getCurrentPlayer() === null,
        { cancelled, item: t.hub.item() && t.hub.item().Id, starts: t.pm.reports.filter(r => r.kind === 'start').map(r => r.ItemId) });
        done(t, 'stop, then an older play cancelled');
    }
    {
        // Before onPlaybackChanging (jellyfin-web still fetching the items, checking the network): the file playing is
        // stopped as at any Stop, and the new one, coming after, isn't played. A play asked for after the Stop is the
        // listener's, and plays, before the one the Stop overtook arrives or after; of two asked after it, the newer
        // one plays, and the older one, coming later, isn't played (see "the newest start wins").
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20), g = gatedNext('c3');
        const t = await setup({ items: { a1: A, b2: B, c3: C }, profile: g.profile });
        await t.pm.play({ items: [A] });
        await turns();
        t.media.advance(t.el(), 60);
        t.pm.play({ items: [B] });
        await t.pm.stop();
        const ends = reportsOf(t, 'stopped', 'a1');
        check('a Stop just after a play is asked, before the file playing is stopped for it: stopped as at any Stop', t.pm.stops.length === 1 && t.pm.stops[0].nextItem === null
            && ends.length === 1 && near(ends[0].PositionTicks / 10000, 60000, 300) && t.pm.getCurrentPlayer() === null && stopsBetween(t) === 0, ends);
        await turns();
        check('...: the new file, coming after, isn\'t played', t.pm.streamInfos.length === 2 && t.pm.streamInfos[1].item === B && t.hub.item() === null
            && t.el().getAttribute('src') === null && reportsOf(t, 'start', 'b2').length === 0 && notPlayed(t) === 1 && t.pm.getCurrentPlayer() === null);
        t.pm.play({ items: [C] }); // waits for its PlaybackInfo
        await turns();
        await t.pm.play({ items: [A] });
        await turns();
        const first = t.hub.item() === A && t.el().paused === false;
        g.release();
        await turns();
        check('...: of two plays asked for after it, the newer plays, and the older, arriving later, isn\'t played', first && t.hub.item() === A && t.el().paused === false
            && reportsOf(t, 'start', 'c3').length === 0 && logged(t, 'a newer start since: not played').length === 1 && notPlayed(t) === 1,
        { first, item: t.hub.item() && t.hub.item().Id });
        done(t, 'stop before a play stops the file playing');
    }
    // Next, Previous, a queue entry: the same, before onPlaybackChanging (Next also after it, the next file's PlaybackInfo
    // held: as between two files).
    for (const [how, when] of [['nextTrack', 'before'], ['nextTrack', 'after'], ['previousTrack', 'before'], ['setCurrentPlaylistItem', 'before']]) {
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20), target = how === 'previousTrack' ? A : C, g = gatedNext(target.Id);
        const t = await setup({ items: { a1: A, b2: B, c3: C }, profile: g.profile });
        let hidden = 0;
        t.deps.loading.hide = () => { hidden++; };
        await t.pm.play({ items: [A, B, C], startIndex: 1 });
        await turns();
        if (how === 'setCurrentPlaylistItem') {
            t.pm.setCurrentPlaylistItem(C.PlaylistItemId);
        } else {
            t.pm[how]();
        }
        if (when === 'after') {
            await turns();
        }
        const onItsWay = when === 'before' ? t.hub.item() === B : t.hub.item() === null && t.pm.stops.length === 1 && t.pm.stops[0].nextItem === target;
        await t.pm.stop();
        g.release();
        await turns();
        check(`a Stop ${when === 'before' ? 'just after ' + how : 'while ' + how + ' waits for its PlaybackInfo'}: the book stopped, the queue reset, the file it moved to not played`,
            onItsWay && last(t.pm.stops).nextItem === null && t.pm.playlist.length === 0 && t.pm.getCurrentPlayer() === null && t.hub.item() === null
            && t.el().getAttribute('src') === null && reportsOf(t, 'start', target.Id).length === 0 && notPlayed(t) === 1 && hidden === 1 && stopsBetween(t) === (when === 'before' ? 0 : 1),
        { onItsWay, stops: t.pm.stops.map(s => s.nextItem && s.nextItem.Id), streams: t.pm.streamInfos.map(s => s.item.Id), hidden });
        done(t, `stop ${when} ${how}`);
    }
    {
        // Once the file has reached the player, before it plays (its metadata not in yet): stopped, and the play() the
        // stop interrupted isn't answered (jellyfin-web would report a start after the Stop, and have the file current).
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, durationOf: (url, id) => (id === 'b2' ? null : undefined) });
        const starts = [];
        t.hub.started = info => starts.push(info.itemId + ' ' + info.outcome);
        await t.pm.play({ items: [A] });
        await turns();
        t.pm.play({ items: [B] });
        await turns();
        const loading = t.hub.item() === B && t.el().readyState === 0 && reportsOf(t, 'start', 'b2').length === 0;
        await t.pm.stop();
        await turns();
        check('a Stop as the file loads in the player: stopped, its play() not answered (no start reported after the Stop)', loading && t.pm.getCurrentPlayer() === null
            && last(t.pm.stops).nextItem === null && reportsOf(t, 'start', 'b2').length === 0 && t.hub.item() === null && notPlayed(t) === 1
            && starts.join() === 'a1 started,b2 interrupted', { loading, starts, current: !!t.pm.getCurrentPlayer() });
        done(t, 'stop as the file loads');
    }
    {
        // ... from idle (a book played and stopped earlier on the page): no player is current until the file's play()
        // settles, so jellyfin-web's Stop would call nobody (`playbackmanager.js` stop, 12.4 line 4066; a player becomes
        // current only as its start is reported, line 3366): the Stop goes to this player all the same.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, durationOf: (url, id) => (id === 'b2' ? null : undefined) });
        const starts = [];
        t.hub.started = info => starts.push(info.itemId + ' ' + info.outcome);
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        t.pm.play({ items: [B] });
        await turns();
        const loading = t.hub.item() === B && t.el().readyState === 0 && t.pm.getCurrentPlayer() === null;
        await t.pm.stop();
        if (t.el().getAttribute('src') !== null) {
            t.media.metadata(t.el(), 1200); // the file loads, if it still may
        }
        await turns();
        check('a Stop as the file loads from idle (no player current): stopped, its play() not answered', loading && t.pm.getCurrentPlayer() === null
            && t.pm.stops.length === 2 && last(t.pm.stops).nextItem === null && reportsOf(t, 'start', 'b2').length === 0 && t.hub.item() === null
            && t.el().paused === true && notPlayed(t) === 1 && starts.join() === 'a1 started,b2 interrupted',
        { loading, starts, stops: t.pm.stops.length, current: !!t.pm.getCurrentPlayer() });
        done(t, 'stop as the file loads from idle');
    }
    {
        // A Stop with no change of item on its way: stopped as ever, and the next play plays.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B } });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        check('a Stop with nothing on its way: stopped as ever', t.pm.stops.length === 1 && t.pm.stops[0].nextItem === null && t.pm.getCurrentPlayer() === null
            && stopsBetween(t) === 0 && t.hub.changing() === 0);
        await t.pm.play({ items: [B] });
        await turns();
        check('...: the next play plays', t.hub.item() === B && t.el().paused === false && notPlayed(t) === 0);
        done(t, 'stop with nothing on its way');
    }
    // A move to another player, a video in Jellyfin's own: the video goes on as Jellyfin has it (Web Client Fixes' to
    // hold back), nothing of this player's to refuse. A Stop before onPlaybackChanging stops the book. After it, while the
    // video waits for its PlaybackInfo, this player has let go (its stop named an item it doesn't play: see "a leftover
    // player after a video") and no player is current: a Stop naming none, or this player (the now-playing bar's), goes
    // to this player all the same, and Jellyfin stops as for any Stop: its queue reset, a stop with nothing next. Once
    // the video plays, a stop naming this player isn't a Stop of what plays.
    for (const { when, after, bar } of [{ when: 'just after a video is picked', after: false, bar: false },
        { when: 'while the video waits for its PlaybackInfo', after: true, bar: false },
        { when: 'from the bar while the video waits for its PlaybackInfo', after: true, bar: true }]) {
        const A = book('a1', 30), V = { Id: 'v1', Name: 'Video', Type: 'Movie', MediaType: 'Video', ServerId: 'srv1' }, g = gatedNext('v1');
        const t = await setup({ items: { a1: A }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        t.pm.play({ items: [V] });
        if (after) {
            await turns();
        }
        const onItsWay = after ? t.hub.item() === null && t.pm.stops.length === 1 && t.pm.stops[0].nextItem === V && t.pm.getCurrentPlayer() === null : t.hub.item() === A;
        await (bar ? t.pm.stop(t.player) : t.pm.stop());
        const stops = t.pm.stops.map(s => s.nextItem && s.nextItem.Id);
        const stopped = t.pm.getCurrentPlayer() === null && t.hub.changing() === 0 && (after
            ? stops.join() === 'v1,' && t.pm.playlist.length === 0 && stopsBetween(t) === 1
            : stops.join() === '' && stopsBetween(t) === 0);
        g.release();
        await turns();
        check(`a Stop ${when}: the book stopped${after ? ' and Jellyfin told (its queue reset, a stop with nothing next)' : ''}, the video left to Jellyfin`, onItsWay && stopped
            && t.own.plays.join() === 'v1' && t.pm.getCurrentPlayer() === t.own.video && notPlayed(t) === 0 && t.hub.item() === null
            && reportsOf(t, 'stopped', 'a1').length === 1, { onItsWay, stopped, plays: t.own.plays, stops });
        if (bar) {
            await t.pm.stop(t.player);
            check('...: once the video plays, a stop naming this player isn\'t a Stop of what plays', t.pm.getCurrentPlayer() === t.own.video
                && !!t.pm.currentItem(t.own.video) && stopsBetween(t) === 1 && t.pm.stops.length === 2);
        }
        done(t, `stop ${after ? 'during' : 'before'} a video${bar ? ', from the bar' : ''}`);
    }
    {
        // A stop of a player that isn't current (jellyfin-web leaving it for a remote device, a play that failed) isn't a
        // Stop of what plays: a change on its way to this player goes on.
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        t.pm.play({ items: [B] });
        await turns();
        const between = t.hub.item() === null && t.pm.getCurrentPlayer() === t.player;
        await t.pm.stop(t.own.audio);
        g.release();
        await turns();
        check('a stop of a player that isn\'t current while a play waits for its PlaybackInfo: the play goes on', between && t.hub.item() === B && t.el().paused === false
            && reportsOf(t, 'start', 'b2').length === 1 && notPlayed(t) === 0 && stopsBetween(t) === 0 && t.hub.lastStop() === 0, { between, item: t.hub.item() && t.hub.item().Id });
        done(t, 'stop of another player');
    }
    // A Stop naming this player while its file is on its way and no player is current (jellyfin-web makes a player
    // current once its play() resolved: playbackmanager.js 12.4 line 3366, from 2770). The now-playing bar and the
    // media session name the player they follow (nowPlayingBar.js line 167, mediaSessionSubscriber.ts line 81), and
    // still follow this one after it was let go as a leftover, which announces no player change. It is the Stop naming
    // none: before play() arrives the move is over and the file isn't played when it comes; while the file loads it is
    // stopped, its play() not answered (no start reported, and Jellyfin told the stop). leftover: this player left current with nothing loaded, by hand (no route to
    // it is known), and let go before the play.
    for (const leftover of [false, true]) {
        for (const when of ['before play() arrives', 'while the file loads']) {
            const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2'), loads = when === 'while the file loads';
            const t = await setup({ items: { a1: A, b2: B }, profile: loads ? undefined : g.profile, durationOf: (url, id) => (loads && id === 'b2' ? null : undefined) });
            await t.pm.play({ items: [A] });
            await turns();
            await t.pm.stop();
            await turns();
            t.clock(20000);
            if (leftover) {
                t.pm._currentPlayer = t.player;
            }
            t.pm.play({ items: [B] }).catch(() => {});
            await turns();
            const coming = t.pm.getCurrentPlayer() === null && (loads ? t.hub.item() === B && !!t.el().getAttribute('src') : t.hub.item() === null);
            await t.pm.stop(t.player);
            g.release();
            await turns();
            if (loads) {
                t.media.metadata(t.el(), 1200);
                await turns();
            }
            t.clock(2000);
            await turns();
            check(`a Stop naming this player ${when}, no player current${leftover ? ' (a leftover let go before the play)' : ''}: the file isn't played, no start reported, no player left current`,
                coming && t.hub.item() === null && !t.el().getAttribute('src') && t.pm.getCurrentPlayer() === null && reportsOf(t, 'start', 'b2').length === 0
                && reportsOf(t, 'stopped', 'b2').length === (loads ? 1 : 0) && notPlayed(t) === 1 && t.hub.lastStop() > 0,
                { coming, item: t.hub.item() && t.hub.item().Id, src: t.el().getAttribute('src'), starts: reportsOf(t, 'start', 'b2').length, stops: reportsOf(t, 'stopped', 'b2').length, notPlayed: notPlayed(t) });
            done(t, `stop naming this player ${when}${leftover ? ', leftover' : ''}`);
        }
    }
    {
        // A stop naming this player while another player is current (Jellyfin's own, left with nothing loaded as a
        // book's file comes after a song) isn't the user's Stop: nothing that follows the current player names this one
        // then. The book goes on.
        const B = book('b2', 20), S = song('s1'), g = gatedNext('b2');
        const t = await setup({ items: { a1: book('a1', 30), b2: B }, profile: g.profile, own: true });
        await t.pm.play({ items: [book('a1', 30)] }); // this player's first play: it watches playbackManager from here
        await turns();
        await t.pm.play({ items: [S] });
        await turns();
        t.pm.play({ items: [B] }).catch(() => {});
        await faded();
        const coming = leftEmpty(t) && t.hub.item() === null;
        await t.pm.stop(t.player);
        g.release();
        await turns();
        check('a stop naming this player while Jellyfin\'s own is current, left with nothing loaded as the book\'s file comes: not a Stop, the book plays', coming
            && t.hub.item() === B && t.el().paused === false && reportsOf(t, 'start', 'b2').length === 1 && notPlayed(t) === 0 && t.hub.lastStop() === 0,
        { coming, item: t.hub.item() && t.hub.item().Id, cur: t.pm.getCurrentPlayer() && t.pm.getCurrentPlayer().id });
        done(t, 'stop naming this player, another current');
    }
    // A song in Jellyfin's own player ends with a book's file queued after it: jellyfin-web names the file, then goes on
    // to it (nextTrack), stopping its own player (onPlaybackChanging), and waits for the file's PlaybackInfo. A Stop then
    // goes to Jellyfin's player, still current, which has nothing left to stop (so Jellyfin doesn't hear it: Web Client
    // Fixes' to repair), and this player's stop is never called; before nextTrack has run, Jellyfin keeps its queue too,
    // and goes on all the same. Either way the book's file, arriving, isn't played, and the change is over with it.
    for (const when of ['before nextTrack', 'PlaybackInfo on its way']) {
        const A = book('a1', 30), B = book('b2', 20), S = song('s1'), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] }); // this player's first play: it watches playbackManager from here
        await turns();
        await t.pm.play({ items: [S, B] });
        await turns();
        const songOn = playsSong(t, 's1') && t.hub.item() === null;
        t.own.end();
        if (when !== 'before nextTrack') {
            await turns();
        }
        const named = t.pm.stops.filter(s => s.nextItem === B).length;
        const stopCalls = [];
        const ownStop = t.player.stop;
        t.player.stop = function () { stopCalls.push(arguments); return ownStop.apply(this, arguments); };
        await t.pm.stop();
        g.release();
        await turns();
        check(`a song, then a book's file: a Stop that goes to Jellyfin's player (${when}): the file, arriving, isn't played`, songOn && named === (when === 'before nextTrack' ? 1 : 2)
            && stopCalls.length === 0 && t.pm.streamInfos.map(i => i.item.Id).join() === 'a1,s1,b2' && t.pm.streamInfos[2].item === B && t.hub.item() === null && t.el().getAttribute('src') === null
            && reportsOf(t, 'start', 'b2').length === 0 && notPlayed(t) === 1 && t.hub.changing() === 0,
        { songOn, named, stopCalls: stopCalls.length, streams: t.pm.streamInfos.map(s => s.item.Id), changing: t.hub.changing() });
        done(t, `song then book: stop ${when}`);
    }
    {
        // The Stop with the PlaybackInfo on its way, then, within 15 s, another song that moves on to a book: that
        // change of item (onPlaybackChanging) leaves Jellyfin's player current with nothing loaded again, for the new
        // book's start to replace. The stopped start's play() comes first, and isn't played; Jellyfin's player stays
        // current until the new book's start replaces it, as the newer play is past its onPlaybackChanging (the root
        // CLAUDE.md). Before, letGoOther dropped it there: a playerchange with no player, the now-playing bar gone
        // until the new book started (dogear-bug-letgo-during-newer-move). The new book is another book: a newer change
        // to the same book isn't told apart from the refused play's own (a limit, player.js unanswered).
        const B = book('b2', 20), B3 = book('b3', 20);
        let asked = 0;
        const gates = [];
        const held = [0, 1].map(() => new Promise(r => gates.push(r)));
        const profile = item => (item && ['b2', 'b3'].includes(item.Id) ? held[Math.min(asked++, 1)].then(() => browserProfile()) : browserProfile());
        const t = await setup({ items: { a1: book('a1', 30), b2: B, b3: B3 }, profile, own: true });
        await t.pm.play({ items: [book('a1', 30)] }); // this player's first play: it watches playbackManager from here
        await turns();
        await t.pm.play({ items: [song('s1'), B] });
        await turns();
        t.own.end();
        await turns();
        await t.pm.stop();
        await turns();
        const droppedAtStop = t.pm.getCurrentPlayer() === null;
        t.clock(3000);
        await turns();
        await t.pm.play({ items: [song('s2'), B3] });
        await turns();
        t.own.end();
        await turns();
        const newerOnItsWay = leftEmpty(t) && t.hub.changing() > 0 && asked === 2;
        const changes = [];
        t.deps.events.on(t.pm, 'playerchange', (e, player, target, previous) => changes.push([player && player.id, previous && previous.id]));
        gates[0]();
        await turns();
        const kept = t.pm.getCurrentPlayer() === t.own.audio && notPlayed(t) === 1;
        gates[1]();
        await turns();
        check('a song\'s book start stopped, then another song moves on to a book: the stopped start\'s play(), coming during that change, '
            + 'isn\'t played, and Jellyfin\'s player stays current until the new book\'s start replaces it', droppedAtStop && newerOnItsWay && kept
            && t.hub.item() === B3 && t.pm.getCurrentPlayer() === t.player && reportsOf(t, 'start', 'b3').length === 1
            && reportsOf(t, 'start', 'b2').length === 0
            && JSON.stringify(changes) === JSON.stringify([['dogearplayer', 'htmlaudioplayer']]),
        { droppedAtStop, newerOnItsWay, kept, item: t.hub.item() && t.hub.item().Id, changes, notPlayed: notPlayed(t) });
        done(t, 'song then book: stop, then another song and book');
    }
    for (const picked of ['a song', 'a book']) {
        // A song ends with a book queued, and Stop comes before nextTrack: jellyfin-web goes on to the book all the same,
        // its onPlaybackChanging leaving Jellyfin's player current with nothing loaded, the book's PlaybackInfo on its
        // way. Something else is picked at once, and the book's play() comes (not played) before that newer play
        // reaches its own onPlaybackChanging. The newer play is under way but past no stop: Jellyfin's player is
        // dropped all the same, or the newer play would throw there on it (line 3617), and every later play with it.
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20), D = book('d4', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B, c3: C, d4: D }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.play({ items: [song('s1'), B] });
        await turns();
        t.own.end();
        await t.pm.stop(); // before nextTrack
        await turns();
        const between = leftEmpty(t) && t.hub.changing() > 0;
        t.pm.play({ items: [picked === 'a song' ? song('s2') : C] });
        g.release();
        await turns();
        const plays = picked === 'a song' ? t.own.plays.join() === 's1,s2' : t.hub.item() === C && t.pm.getCurrentPlayer() === t.player;
        t.clock(20000);
        await turns();
        await t.pm.play({ items: [D] });
        await turns();
        const later = t.hub.item() === D;
        await t.pm.play({ items: [song('s9')] });
        await turns();
        check(`a song ends with a book queued, Stop before nextTrack, then ${picked} picked, the book's play() coming first: `
            + `it isn't played, ${picked} plays, and later plays play`, between && notPlayed(t) === 1 && plays && later
            && t.own.plays.slice(-1)[0] === 's9' && t.pm.failedPlays.length === 0,
        { between, notPlayed: notPlayed(t), plays, later, jellyfin: t.own.plays, failed: t.pm.failedPlays });
        done(t, 'song then book: stop before nextTrack, then ' + picked);
    }
    {
        // A song ends with a book queued, and Stop comes as the song stops for the book (its playbackstop, after
        // nextTrack): the book's change of item goes on, and its play() is handed a copy of the book jellyfin-web named
        // (getItemOfMediaSource, for a book with alternate versions: `playbackmanager.js` 12.4 lines 2988-3008). The
        // play() isn't played; the change that named the book is over with it, by Id, so Jellyfin's player is dropped and
        // later plays play. Compared as objects, the copy left the change under way: the player stayed current with
        // nothing loaded, and the next play threw at line 3617 (review round 2 of dogear-bug-letgo-during-newer-move).
        const B = book('b2', 20), D = book('d4', 20);
        const t = await setup({ items: { a1: book('a1', 30), b2: B, d4: D }, own: true });
        await t.pm.play({ items: [book('a1', 30)] });
        await turns();
        const ownPlay = t.player.play;
        t.player.play = function (streamInfo) {
            if (streamInfo && streamInfo.item && streamInfo.item.Id === 'b2') {
                streamInfo.item = Object.assign({}, streamInfo.item);
            }
            return ownPlay.apply(this, arguments);
        };
        let stopped = false;
        t.deps.events.on(t.pm, 'playbackstop', (e, info) => {
            if (!stopped && info && info.nextItem && info.nextItem.item) {
                stopped = true;
                t.pm.stop();
            }
        });
        await t.pm.play({ items: [song('s1'), B] });
        await turns();
        t.own.end();
        await turns();
        t.clock(20000);
        await turns();
        await t.pm.play({ items: [song('s9')] });
        await turns();
        await t.pm.play({ items: [D] });
        await turns();
        check('a song ends with a book queued, Stop as the song stops for it, the book\'s play() handed a copy of the book: '
            + 'it isn\'t played, and later plays play', stopped && notPlayed(t) === 1 && last(t.own.plays) === 's9'
            && t.hub.item() === D && t.pm.getCurrentPlayer() === t.player && t.pm.failedPlays.length === 0,
        { stopped, notPlayed: notPlayed(t), jellyfin: t.own.plays, failed: t.pm.failedPlays, item: t.hub.item() && t.hub.item().Id });
        done(t, 'song then book: stop as the song stops, play() given a copy');
    }
    {
        // A song picked while a book's file loads after a song (its play() has come), and Stop at once: the song's play
        // is on its way, bound for Jellyfin's own player, which is still current with nothing loaded. The Stop goes to
        // this player, and that player is dropped there, though a play is bound for it: left current, the song's
        // change of item would throw at currentItem(activePlayer).ServerId (`playbackmanager.js` 12.4 line 3617), the
        // song would be lost, and every later play with it. Kept on purpose (dogear-bug-letgo-during-newer-move).
        const B = book('b2', 20);
        const t = await setup({ items: { a1: book('a1', 30), b2: B }, own: true, durationOf: (url, itemId) => (itemId === 'b2' ? null : undefined) });
        await t.pm.play({ items: [book('a1', 30)] });
        await turns();
        await t.pm.play({ items: [song('s1'), B] });
        await turns();
        t.own.end();
        await turns();
        const loading = t.hub.item() === B && leftEmpty(t);
        const picked = t.pm.play({ items: [song('s2')] });
        await t.pm.stop();
        const dropped = t.pm.getCurrentPlayer() === null;
        await picked;
        await turns();
        await t.pm.play({ items: [song('s3')] });
        await turns();
        check('a song picked while a book\'s file loads after a song, Stop at once: Jellyfin\'s player dropped at the Stop, so the song '
            + 'and a later one play', loading && dropped && t.own.plays.join() === 's1,s2,s3' && t.pm.failedPlays.length === 0
            && reportsOf(t, 'start', 'b2').length === 0,
        { loading, dropped, jellyfin: t.own.plays, failed: t.pm.failedPlays });
        done(t, 'song then book: a song picked, then Stop');
    }
    {
        // A book picked while a song plays, then a song picked before jellyfin-web goes on with the book (its network
        // checks: playInternal, lines 2385-2410). The book's change stops the song with Jellyfin's fade-out, 0.6 s
        // (htmlAudioPlayer/plugin.js 12.4 lines 236-268: stop(true), not on a TV), and asks this player's profile, which
        // notes the latest move, the song's, as this player's. The song's change comes during the fade: its stop(false)
        // cancels it (cancelFadeTimeout, so the book's change never goes on) and empties Jellyfin's player. A Stop then,
        // before the song's play() comes: the song's play, past its onPlaybackChanging, is bound for that player, so it
        // isn't dropped (root CLAUDE.md, One plugin per conversation; dogear-bug-drop-during-fade-song). Jellyfin's
        // player gives its volume back only once a fade ends: still down at the song's change, the fade was cut short.
        const B = book('b2', 20), S2 = song('s2');
        const t = await setup({ items: { a1: book('a1', 30), b2: B }, own: true, pm: { delay: 50 } });
        const own = t.own.audio, changes = [];
        let atStop = null;
        await t.pm.play({ items: [book('a1', 30)] }); // this player's first play: it watches playbackManager from here
        await turns(80);
        await t.pm.play({ items: [song('s1')] });
        await turns(80);
        const before = own.getVolume();
        t.deps.events.on(t.pm, 'playerchange', (e, player) => changes.push(player ? player.id : null));
        t.deps.events.on(t.pm, 'playbackstop', (e, info) => {
            if (info.nextItem === S2 && !atStop) {
                atStop = { emptied: leftEmpty(t), cutShort: own.getVolume() < before, plays: t.own.plays.join() };
                t.pm.stop(); // before the song's play() comes (that player holds nothing: no fade)
                atStop.current = t.pm.getCurrentPlayer() === own;
            }
        });
        t.pm.play({ items: [B] }).catch(() => {});
        await new Promise(r => setTimeout(r, 20));
        t.pm.play({ items: [S2] }).catch(() => {});
        await new Promise(r => setTimeout(r, 1500));
        await turns(80);
        check('a book, then a song picked before the book goes on, the song\'s change during the book\'s fade-out, then Stop: Jellyfin\'s player, '
            + 'which the song\'s play is bound for, isn\'t dropped', !!atStop && atStop.emptied && atStop.cutShort && atStop.plays === 's1' && atStop.current
            && changes.length === 0 && logged(t, 'let go of a player left with nothing loaded').length === 0 && t.own.plays.join() === 's1,s2'
            && t.pm.getCurrentPlayer() === own && t.hub.item() === null && t.pm.failedPlays.length === 0,
        { atStop, changes, jellyfin: t.own.plays, failed: t.pm.failedPlays, letGo: logged(t, 'let go of a player left with nothing loaded').length });
        done(t, 'book, song during its fade-out, then Stop');
    }
    // What a Stop's ended change keeps (stopEnded) must not reach a later play of the same file (review round 1).
    for (const how of ['Next', 'the file\'s end']) {
        // A Stop between two files, before nextTrack: the queue is reset, so the stopped play never comes. The book is
        // started again within the 15 s (its items fetched anew), and jellyfin-web moves on to the second file: it plays.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B } });
        await t.pm.play({ items: [A, B] });
        await turns();
        t.media.finish(t.el());
        await t.pm.stop();
        await turns();
        t.clock(3000);
        const B2 = Object.assign({}, B);
        await t.pm.play({ items: [Object.assign({}, A), B2] });
        await turns();
        t.clock(3000);
        how === 'Next' ? t.pm.nextTrack() : t.media.finish(t.el());
        await turns();
        check(`a Stop between two files, the book started again, then ${how} within 15 s: the second file plays`, t.hub.item() === B2 && t.el().paused === false
            && notPlayed(t) === 0 && reportsOf(t, 'start', 'b2').length === 1, { item: t.hub.item() && t.hub.item().Id, notPlayed: notPlayed(t) });
        done(t, 'stop between files, started again, then ' + how);
    }
    for (const change of ['a seek in its transcode', 'its retry after a decode error']) {
        // The same Stop, then the second file started again, and a change of its stream within the 15 s: the seek's
        // new stream, or jellyfin-web's transcode after an error, plays. A change of stream isn't a play a Stop overtook.
        const A = book('a1', 30), B = book('b2', 20), seek = change.startsWith('a seek');
        const t = await setup({ items: { a1: A, b2: B }, pm: { answer: item => (seek && item.Id === 'b2' ? 'Transcode' : null) } });
        await t.pm.play({ items: [A, B] });
        await turns();
        t.media.finish(t.el());
        await t.pm.stop();
        await turns();
        t.clock(3000);
        const B2 = Object.assign({}, B);
        await t.pm.play({ items: [B2] });
        await turns();
        const el = t.el(), src = el.getAttribute('src');
        t.media.advance(el, 5);
        t.clock(3000);
        if (seek) {
            t.pm.seek(10 * MIN);
            await turns();
        } else {
            t.media.fail(el, 3);
            await new Promise(r => setTimeout(r, 300));
            await turns();
        }
        check(`a Stop between two files, the second file started again, then ${change} within 15 s: the new stream plays`, t.hub.item() === B2 && notPlayed(t) === 0
            && el.getAttribute('src') !== src && !t.player.isChangingStream, { item: t.hub.item() && t.hub.item().Id, notPlayed: notPlayed(t),
            changed: el.getAttribute('src') !== src, changing: t.player.isChangingStream });
        done(t, 'stop between files, started again, then ' + change);
    }
    {
        // Two Stops in one change of item (a song's move on to a book: before nextTrack, then while the book's
        // PlaybackInfo is on its way; jellyfin-web names the book again as it goes on): one play() comes, and is
        // refused. The book picked again afterwards, the same object, plays.
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.play({ items: [song('s1'), B] });
        await turns();
        t.own.end();
        await t.pm.stop();
        await turns();
        await t.pm.stop();
        await turns();
        g.release();
        await turns();
        const refused = notPlayed(t) === 1 && t.hub.item() === null;
        t.clock(3000);
        t.pm.play({ items: [B] }).catch(() => {});
        await faded();
        check('two Stops in one change of item, its play() refused, then the book picked again (the same object): it plays', refused && notPlayed(t) === 1
            && t.hub.item() === B && t.el().paused === false, { refused, notPlayed: notPlayed(t), item: t.hub.item() && t.hub.item().Id });
        done(t, 'two stops in one change, then the book again');
    }
    {
        // ... and the second Stop renews the 15 s: the book's play(), coming over 15 s after the first Stop (the move
        // forgotten by then), isn't played (review round 2).
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.play({ items: [song('s1'), B] });
        await turns();
        t.own.end();
        await t.pm.stop();
        await turns();
        t.clock(10000);
        await t.pm.stop();
        await turns();
        t.clock(5200);
        g.release();
        await turns();
        check('two Stops in one change of item, 10 s apart, the book\'s play() 15.2 s after the first: it isn\'t played', notPlayed(t) === 1 && t.hub.item() === null
            && reportsOf(t, 'start', 'b2').length === 0, { notPlayed: notPlayed(t), item: t.hub.item() && t.hub.item().Id });
        done(t, 'two stops in one change, 10 s apart');
    }
    for (const when of ['its stopped play() still on its way', 'its stopped play() refused already']) {
        // A song ends with a book queued, Stop before nextTrack, and the book picked again within the 15 s: a new play,
        // whose item is fetched anew (the same Id, another object). The stopped play() isn't played; the pick's is.
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.play({ items: [song('s1'), B] });
        await turns();
        t.own.end();
        await t.pm.stop(); // before nextTrack
        await turns();
        if (when.endsWith('already')) {
            g.release();
            await turns();
        }
        const refused = notPlayed(t);
        t.clock(3000);
        const again = Object.assign({}, B);
        t.pm.play({ items: [again] });
        g.release();
        await turns();
        check(`a song ends with a book queued, Stop before nextTrack, then the book picked again, ${when}: the pick plays`, refused === (when.endsWith('already') ? 1 : 0)
            && notPlayed(t) === 1 && t.hub.item() === again && t.pm.getCurrentPlayer() === t.player && t.el().paused === false && reportsOf(t, 'start', 'b2').length === 1
            && t.pm.failedPlays.length === 0, { refused, notPlayed: notPlayed(t), item: t.hub.item() && t.hub.item().Id, again: t.hub.item() === again, failed: t.pm.failedPlays });
        done(t, 'song then book: stop before nextTrack, then the book again, ' + when);
    }
    {
        // The same Stop before nextTrack, and the book's play() is handed a copy of the book jellyfin-web named
        // (getItemOfMediaSource: lines 2988-3008). No move is under way at the Stop, so only the item its stop named
        // tells the play: by Id, the copy isn't played. Told as an object, it played
        // (dogear-bug-stopended-item-identity).
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        const ownPlay = t.player.play;
        let copies = 0;
        t.player.play = function (streamInfo) {
            if (streamInfo && streamInfo.item === B) {
                streamInfo.item = Object.assign({}, B);
                copies++;
            }
            return ownPlay.apply(this, arguments);
        };
        await t.pm.play({ items: [song('s1'), B] });
        await turns();
        t.own.end();
        await t.pm.stop(); // before nextTrack
        g.release();
        await turns();
        t.clock(2000);
        await turns();
        check('a song ends with a book queued, Stop before nextTrack, the book\'s play() handed a copy of the book: it isn\'t played', copies === 1 && notPlayed(t) === 1
            && t.hub.item() === null && t.el().getAttribute('src') === null && reportsOf(t, 'start', 'b2').length === 0 && t.pm.getCurrentPlayer() === null,
        { copies, notPlayed: notPlayed(t), item: t.hub.item() && t.hub.item().Id, starts: reportsOf(t, 'start', 'b2').length });
        done(t, 'song then book: stop before nextTrack, play() given a copy');
    }
    // Two Stops within 15 s, each ending a change of item to a book whose PlaybackInfo is slow: both books are kept
    // from playing. One was remembered, the last, so the first stopped book played (dogear-bug-stopended-one-item). The
    // second song's book is another book, or the same book again (each Stop's play() is refused once).
    for (const same of [false, true]) {
        const B = book('b2', 20), B3 = same ? B : book('b3', 20);
        let asked = 0;
        const gates = [];
        const held = [0, 1].map(() => new Promise(r => gates.push(r)));
        const profile = item => (item && ['b2', 'b3'].includes(item.Id) ? held[Math.min(asked++, 1)].then(() => browserProfile()) : browserProfile());
        const t = await setup({ items: { a1: book('a1', 30), b2: B, b3: B3 }, profile, own: true });
        await t.pm.play({ items: [book('a1', 30)] });
        await turns();
        await t.pm.play({ items: [song('s1'), B] });
        await turns();
        t.own.end();
        await turns();
        await t.pm.stop(); // the first book's PlaybackInfo on its way
        await turns();
        t.clock(3000);
        await t.pm.play({ items: [song('s2'), B3] });
        await turns();
        t.own.end();
        await t.pm.stop(); // before nextTrack to the second
        await turns();
        const both = asked === 2 && t.hub.item() === null;
        gates[0]();
        await turns();
        const first = notPlayed(t) === 1 && t.hub.item() === null;
        gates[1]();
        await turns();
        t.clock(2000);
        await turns();
        check(`two Stops within 15 s, each of a song's move on to a book (${same ? 'the same book twice' : 'two books'}): neither book plays`, both && first
            && notPlayed(t) === 2 && t.hub.item() === null && !reportsOf(t, 'start').some(r => ['b2', 'b3'].includes(r.ItemId)) && t.el().getAttribute('src') === null,
        { both, first, notPlayed: notPlayed(t), item: t.hub.item() && t.hub.item().Id, starts: reportsOf(t, 'start').map(r => r.ItemId) });
        done(t, 'song then book: two Stops, ' + (same ? 'the same book' : 'two books'));
    }
    {
        // A song ends with a book queued, and Stop comes as jellyfin-web goes on to the book: the song's second stop,
        // which names the queue's entry, { item, index }, not the item (lines 3600-3606). Then a song is picked: a newer
        // move, so the stopped move no longer holds the book's play back (the song itself is lost on Jellyfin's player,
        // emptied for the book meanwhile: line 3617, Jellyfin's bug). The book, arriving, isn't played. Kept as the
        // entry, what the stop named never matched the play's item, and the book played.
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        let entry = null;
        t.deps.events.on(t.pm, 'playbackstop', (e, info) => {
            if (!entry && info && info.nextItem && info.nextItem.item) {
                entry = info.nextItem;
                t.pm.stop();
            }
        });
        await t.pm.play({ items: [song('s1'), B] });
        await turns();
        t.own.end();
        await turns();
        await t.pm.play({ items: [song('s2')] }).catch(() => {});
        await turns();
        const picked = t.pm.failedPlays.length === 1 && t.own.plays.join() === 's1';
        g.release();
        await turns();
        check('a song ends with a book queued, Stop at its second stop (naming the queue\'s entry), then a song picked: the book, arriving, isn\'t played', !!entry
            && entry.item === B && picked && notPlayed(t) === 1 && t.hub.item() === null && reportsOf(t, 'start', 'b2').length === 0,
        { entry: !!entry && entry.item === B, picked, failed: t.pm.failedPlays.length, notPlayed: notPlayed(t), item: t.hub.item() && t.hub.item().Id });
        done(t, 'song then book: stop at the entry\'s stop, then a song');
    }
    {
        // A stop that names nothing between the change's stop and the Stop (another player's, here made by hand: none
        // is known in jellyfin-web's own sequences) doesn't make the Stop forget the book the change named.
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.play({ items: [song('s1'), B] });
        await turns();
        t.own.end();
        t.deps.events.trigger(t.pm, 'playbackstop', [{ player: {}, state: {}, nextItem: null }]);
        await t.pm.stop(); // before nextTrack
        g.release();
        await turns();
        check('a song ends with a book queued, a stop naming nothing, then Stop before nextTrack: the book isn\'t played', notPlayed(t) === 1 && t.hub.item() === null
            && reportsOf(t, 'start', 'b2').length === 0, { notPlayed: notPlayed(t), item: t.hub.item() && t.hub.item().Id });
        done(t, 'song then book: a stop naming nothing, then stop');
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: a stop during a stream change
    // The seek's new stream waits for the profile (a promise the test releases): the stop lands before jellyfin-web sets
    // isChangingStream, while it is set, or while the new stream's play() is pending. gated: which profiles wait (by
    // default a stream change's, asked with options).
    function gatedProfile(gated) {
        let release;
        const gate = new Promise(r => { release = r; });
        const waits = gated || ((item, options) => !!options);
        return { gate, release: () => release(), profile: (item, options) => (waits(item, options) ? gate.then(() => browserProfile()) : browserProfile()) };
    }
    const progressAfter = (t, n) => t.pm.reports.slice(n).filter(r => r.kind === 'progress');
    {
        const A = book('a1', 30), g = gatedProfile();
        const t = await setup({ items: { a1: A }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 29.5);
        t.pm.seek(20 * MIN);
        await t.pm.stop();
        const n = t.pm.reports.length;
        check('stop before the stream change: heard', reportsOf(t, 'stopped', 'a1').length === 1 && t.pm.stops.length === 1);
        check('stop before the stream change: the seek is no longer on its way', t.hub.seeking() === false && t.hub.position() === null);
        g.release();
        await turns();
        check('stop before the stream change: the new stream isn\'t played', t.pm.streamInfos.length === 2 && el.getAttribute('src') === null
            && t.hub.item() === null && logged(t, 'stream change after a stop: not played').length === 1);
        check('stop before the stream change: nothing reported after the stop', progressAfter(t, n).length === 0 && t.player.isChangingStream === false, progressAfter(t, n));
        check('stop before the stream change: jellyfin-web holds no stream', t.player.streamInfo === null && t.pm.getCurrentPlayer() === null);
        check('stop before the stream change: the seek never landed', t.rec.seeked.length === 0 && t.hub.seeking() === false, t.rec.seeked);
        done(t, 'stop before change');
    }
    {
        // A seek near the end of a transcoded file whose stream comes once the file has run out and ended (the seek
        // late), before jellyfin-web's nextTrack (its getCurrentUser, held here): jellyfin-web still holds the ended
        // file's stream for the next file's start (`playbackmanager.js` 12.4 lines 3585-3589), which reads
        // currentItem(activePlayer).ServerId (3617). The refused change gives that stream back, and the next file plays.
        const A1 = book('a1', 30), A2 = book('a2', 30), g = gatedProfile();
        const t = await setup({ items: { a1: A1, a2: A2 }, profile: g.profile, pm: { answer: () => 'Transcode', hold: ['user'] } });
        await t.pm.play({ items: [A1, A2], startPositionTicks: 29 * MIN });
        await turns();
        const el = t.el(), ended = t.pm.streamInfos[0];
        t.media.advance(el, 0.5);
        t.media.advance(el, 30);
        t.pm.seek(28 * MIN);
        await turns();
        t.media.finish(el, 60);
        await turns();
        t.clock(16000);
        await turns();
        const between = t.hub.item() === null && t.pm.held('user') === 1 && t.player.streamInfo === ended;
        g.release();
        await turns();
        const given = t.player.streamInfo === ended && logged(t, 'stream change after a stop: not played').length === 1;
        t.pm.release('user');
        await turns(80);
        check('a seek\'s stream arriving between two files: refused, the ended file\'s stream given back, and the next file plays', between && given
            && t.hub.item() === A2 && t.pm.failedPlays.length === 0 && reportsOf(t, 'start', 'a2').length === 1 && t.pm.getCurrentPlayer() === t.player,
        { between, given, item: t.hub.item() && t.hub.item().Id, failed: t.pm.failedPlays, starts: reportsOf(t, 'start').map(r => r.ItemId) });
        done(t, 'stale change between files');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode', delay: 30 } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 29.5);
        t.pm.seek(20 * MIN);
        for (let i = 0; i < 500 && !t.player.isChangingStream; i++) {
            await new Promise(r => setTimeout(r, 0));
        }
        const changing = t.player.isChangingStream === true && t.pm.streamInfos.length === 1;
        t.media.finish(el);
        check('stop during the stream change: an end of the old stream meanwhile is no end', changing && t.rec.ended.length === 0 && t.pm.errors.length === 0
            && logged(t, 'end during a stream change').length === 1);
        await t.pm.stop();
        const n = t.pm.reports.length;
        check('stop during the stream change: heard (jellyfin-web would ignore it)', reportsOf(t, 'stopped', 'a1').length === 1 && t.pm.stops.length === 1
            && t.pm.getCurrentPlayer() === null && logged(t, 'stop during a stream change').length === 1, reportsOf(t, 'stopped', 'a1'));
        await turns(100);
        await new Promise(r => setTimeout(r, 100));
        await turns();
        check('stop during the stream change: the new stream isn\'t played', t.pm.streamInfos.length === 2 && el.getAttribute('src') === null && t.hub.item() === null);
        check('stop during the stream change: nothing reported after the stop', progressAfter(t, n).length === 0 && t.pm.reports.length === n, t.pm.reports.slice(n));
        done(t, 'stop during change');
    }
    {
        // Whole-plugin review before 0.10.0.0: the old stream ends while jellyfin-web changes it, and no new stream comes
        // (its stopActiveEncodings never answers, or rejects: playbackmanager.js 12.4 lines 1788-1791 leave
        // isChangingStream set). Once a seek would be late, the file's end is heard. Found, the book stayed at the
        // file's end for good.
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode', hold: ['stopEncoding'] } });
        await t.pm.play({ items: [A], startPositionTicks: 29 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 30);
        t.pm.seek(28 * MIN);
        for (let i = 0; i < 500 && !t.player.isChangingStream; i++) {
            await new Promise(r => setTimeout(r, 0));
        }
        const changing = t.player.isChangingStream === true && t.pm.held('stopEncoding') === 1;
        t.media.finish(el, 60);
        await turns();
        const skipped = t.rec.ended.length === 0 && logged(t, 'end during a stream change').length === 1;
        t.clock(16000);
        await turns();
        check('end during a stream change that never comes: heard once a seek would be late', changing && skipped && t.rec.ended.length === 1
            && reportsOf(t, 'stopped', 'a1').length === 1 && t.player.isChangingStream === false,
        { changing, skipped, ended: t.rec.ended.length, stopped: reportsOf(t, 'stopped', 'a1').length, flag: t.player.isChangingStream });
        t.pm.release('stopEncoding');
        await turns(40);
        check('end during a stream change that never comes: the late stream isn\'t played', el.getAttribute('src') === null && t.hub.item() === null);
        done(t, 'end during a change that never comes');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' }, durationOf: url => (/StartTimeTicks=12000000000&/.test(url) ? null : undefined) });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 29.5);
        t.pm.seek(20 * MIN);
        await turns();
        const pending = t.pm.streamInfos.length === 2 && t.player.isChangingStream === true && t.player.currentSrc() === t.pm.streamInfos[1].url;
        await t.pm.stop();
        const n = t.pm.reports.length;
        await turns();
        check('stop while the new stream starts: heard', pending && reportsOf(t, 'stopped', 'a1').length === 1 && t.pm.stops.length === 1 && t.pm.getCurrentPlayer() === null,
            { pending, stops: reportsOf(t, 'stopped', 'a1').length });
        check('stop while the new stream starts: it plays nothing more, reports nothing more', el.getAttribute('src') === null && t.hub.item() === null
            && t.pm.reports.length === n && t.player.isChangingStream === false, t.pm.reports.slice(n));
        done(t, 'stop while change starts');
    }
    {
        // A seek's new stream that lands once another file plays (the next one started meanwhile).
        const A = book('a1', 30), B = book('b2', 20), g = gatedProfile();
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.pm.seek(20 * MIN);
        await t.pm.play({ items: [B] });
        await turns();
        const bSrc = el.getAttribute('src'), bInfo = t.player.streamInfo;
        g.release();
        await turns();
        check('a stream change for another file: not played', el.getAttribute('src') === bSrc && t.hub.item() === B && t.player.currentSrc() === bInfo.url);
        check('a stream change for another file: jellyfin-web holds the file playing again', t.player.streamInfo === bInfo);
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        check('a stream change for another file: the reports follow the file playing', lastProgress(t).ItemId === 'b2' && near(lastProgress(t).PositionTicks, 5 * S), lastProgress(t));
        done(t, 'change for another file');
    }
    {
        // A seek's stream change that lands once the same file has started again after a Stop (the book played again,
        // its item fetched again): jellyfin-web builds the change from the item of the play it was asked under, and plays
        // it whatever happened since (`playbackmanager.js` changeStream, setSrcIntoPlayer: 12.4 lines 1725, 1763, 1808).
        const A = book('a1', 60), g = gatedProfile();
        const t = await setup({ items: { a1: A }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [Object.assign({}, A)], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        t.pm.seek(30 * MIN);
        await t.pm.stop();
        await t.pm.play({ items: [Object.assign({}, A)], startPositionTicks: 10 * MIN });
        await turns();
        const again = t.player.streamInfo, src = el.getAttribute('src');
        g.release();
        await turns();
        check('a stream change of an earlier start of the same file: not played', t.pm.streamInfos.length === 3 && el.getAttribute('src') === src
            && t.player.streamInfo === again && t.hub.position() === 10 * MIN && t.rec.seeked.length === 0
            && logged(t, 'stream change of an earlier start or seek: not played').length === 1, { pos: t.hub.position() / S, seeked: t.rec.seeked });
        done(t, 'change of an earlier start of the file');
    }
    {
        // Two seeks, the first one's server slower: the second lands with its stream, and the first one's stream, coming
        // after that, isn't played (the place the listener picked last stays).
        const A = book('a1', 30);
        let changes = 0;
        const g = gatedProfile((item, options) => !!options && ++changes === 1);
        const t = await setup({ items: { a1: A }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        t.pm.seek(20 * MIN);
        t.pm.seek(25 * MIN);
        await turns();
        const landed = t.pm.streamInfos.length === 2 && t.player.currentSrc() === t.pm.streamInfos[1].url && t.rec.seeked.length === 1;
        g.release();
        await turns();
        check('an older seek\'s stream change, after a newer seek has landed: not played', landed && t.pm.streamInfos.length === 3
            && t.player.currentSrc() === t.pm.streamInfos[1].url && t.player.streamInfo === t.pm.streamInfos[1] && t.hub.position() === 25 * MIN
            && t.rec.seeked.length === 1 && logged(t, 'stream change of an earlier start or seek: not played').length === 1,
        { landed, pos: t.hub.position() / S, seeked: t.rec.seeked.map(s => s.to / S) });
        done(t, 'older seek\'s change after a newer one landed');
    }
    {
        // Three seeks, the last back to the first one's place, the server slow for all three: the first one's stream lands
        // the last seek; the second one's and the third one's, coming after, aren't played (the place stays, and isn't
        // started again).
        const A = book('a1', 60), gates = [];
        const profile = (item, options) => (options ? new Promise(r => gates.push(r)).then(() => browserProfile()) : browserProfile());
        const t = await setup({ items: { a1: A }, profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        t.pm.seek(20 * MIN);
        t.pm.seek(25 * MIN);
        t.pm.seek(20 * MIN);
        await turns();
        gates[0]();
        await turns();
        const first = t.pm.streamInfos[1];
        const landed = gates.length === 3 && t.player.currentSrc() === first.url && JSON.stringify(t.rec.seeked.map(x => x.to / S)) === '[1200]';
        gates[1]();
        await turns();
        gates[2]();
        await turns();
        check('three seeks, the last back to the first one\'s place: its stream lands the last, the others\' aren\'t played', landed && t.pm.streamInfos.length === 4
            && t.player.currentSrc() === first.url && t.player.streamInfo === first && t.hub.position() === 20 * MIN && t.rec.seeked.length === 1
            && logged(t, 'stream change of an earlier start or seek: not played').length === 2,
        { landed, src: t.pm.streamInfos.indexOf(t.player.streamInfo), pos: t.hub.position() / S, seeked: t.rec.seeked.map(x => x.to / S),
            logs: t.rec.logs.filter(l => /not played/.test(l.event)).map(l => l.event) });
        done(t, 'three seeks');
    }
    {
        // ... and the same after a Stop and a new start with the same item object, as Jellyfin's item page starts a
        // single-file book every time (`itemDetails/index.js` playItem, 12.4 lines 1974-1977).
        const A = book('a1', 60), g = gatedProfile();
        const t = await setup({ items: { a1: A }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        t.pm.seek(30 * MIN);
        await t.pm.stop();
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const again = t.player.streamInfo, src = el.getAttribute('src');
        g.release();
        await turns();
        check('a stream change of an earlier start of the file, the same item object: not played', again.item === A && t.pm.streamInfos.length === 3
            && el.getAttribute('src') === src && t.player.streamInfo === again && t.hub.position() === 10 * MIN && t.rec.seeked.length === 0
            && logged(t, 'stream change of an earlier start or seek: not played').length === 1, { pos: t.hub.position() / S, seeked: t.rec.seeked.map(s => s.to / S) });
        done(t, 'change of an earlier start, same item');
    }
    {
        // ... with a seek of the new start's own on its way (a stream change of the same item asked under it, elsewhere):
        // the earlier start's stream still isn't played, and the new seek's is.
        const A = book('a1', 60), gates = [];
        const profile = (item, options) => (options ? new Promise(r => gates.push(r)).then(() => browserProfile()) : browserProfile());
        const t = await setup({ items: { a1: A }, profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        t.pm.seek(30 * MIN);
        await t.pm.stop();
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        t.pm.seek(40 * MIN);
        await turns();
        const again = t.player.streamInfo;
        gates[0]();
        await turns();
        const refused = gates.length === 2 && t.pm.streamInfos.length === 3 && t.player.streamInfo === again && t.hub.position() === 40 * MIN;
        gates[1]();
        await turns();
        const change = last(t.pm.streamInfos);
        check('a stream change of an earlier start of the file, the same item object, a newer seek on its way: not played, the seek\'s is', refused
            && t.pm.streamInfos.length === 4 && change.playerStartPositionTicks === 40 * MIN && el.getAttribute('src') === change.url && t.player.streamInfo === change
            && t.hub.position() === 40 * MIN && logged(t, 'stream change of an earlier start or seek: not played').length === 1,
        { refused, streams: t.pm.streamInfos.length, pos: t.hub.position() / S, logs: t.rec.logs.filter(l => /not played/.test(l.event)).map(l => l.event) });
        done(t, 'change of an earlier start, same item, newer seek');
    }
    for (const more of [0, 1]) {
        // Twenty-five seeks, the server slow for all of them (a seek key held in a transcode): the player keeps only 20
        // superseded notes, but every live one. The tenth one's stream plays; the third one's, coming after it, isn't
        // played (its note kept, superseded by the tenth's), nor after one more seek (live notes after the superseded
        // ones don't count among the 20).
        const A = book('a1', 60), gates = [];
        const profile = (item, options) => (options ? new Promise(r => gates.push(r)).then(() => browserProfile()) : browserProfile());
        const t = await setup({ items: { a1: A }, profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 1 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        for (let i = 1; i <= 25; i++) {
            t.pm.seek((1 + i) * MIN);
        }
        await turns();
        gates[9]();
        await turns();
        const tenth = last(t.pm.streamInfos);
        const played = gates.length === 25 && tenth.playerStartPositionTicks === 11 * MIN && t.player.currentSrc() === tenth.url;
        if (more) {
            t.pm.seek(27 * MIN);
            await turns();
        }
        gates[2]();
        await turns();
        check(`twenty-five seeks${more ? ', one more once the tenth one\'s stream plays' : ''}, the third one's stream coming after the tenth one's: not played`, played
            && t.pm.streamInfos.length === 3 && t.player.currentSrc() === tenth.url && t.player.streamInfo === tenth && t.hub.position() === (26 + more) * MIN
            && logged(t, 'stream change of an earlier start or seek: not played').length === 1,
        { played, src: t.pm.streamInfos.indexOf(t.player.streamInfo), pos: t.hub.position() / S,
            logs: t.rec.logs.filter(l => /not played/.test(l.event)).map(l => l.event) });
        done(t, `twenty-five seeks${more ? ', one more' : ''}`);
    }
    {
        // A retry after an error (jellyfin-web's onPlaybackError: a transcode from where the player is, `playbackmanager.js`
        // 12.4 lines 3513-3518) near the place of an older seek that landed, a newer one having landed since: it plays.
        const A = book('a1', 60);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        t.pm.seek(20 * MIN);
        await turns();
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        t.pm.seekRelative(-30 * S);
        await turns();
        t.media.advance(el, 0.5);
        t.media.advance(el, 24.5);
        const at = t.pm.getCurrentTicks();
        t.media.fail(el, 2);
        await turns();
        const retry = last(t.pm.streamInfos);
        check('a retry near an older landed seek\'s place, after a newer one landed: played', at === 20 * MIN && t.pm.errors.length === 1
            && t.pm.errors[0].retried === true && retry.playerStartPositionTicks === 20 * MIN && el.getAttribute('src') === retry.url
            && t.player.streamInfo === retry && t.hub.position() === 20 * MIN && logged(t, 'stream change of an earlier start or seek: not played').length === 0
            && logged(t, 'an older seek\'s stream change: not played').length === 0,
        { at: at / S, errors: t.pm.errors, played: el.getAttribute('src') === retry.url, logs: t.rec.logs.filter(l => /not played/.test(l.event)).map(l => l.event) });
        done(t, 'retry near an older seek');
    }
    {
        // A retry after an error (its stream slow) and a seek meanwhile, whose stream plays first: the retry's, coming after
        // it, isn't played (the seek's stream replaced the one that failed).
        const A = book('a1', 60), g = gatedProfile((item, options) => !!options && options.isRetry);
        const t = await setup({ items: { a1: A }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        t.media.fail(el, 2);
        await turns();
        const asked = t.pm.errors.length === 1 && t.pm.errors[0].retried === true;
        t.pm.seek(20 * MIN);
        await turns();
        const seek = last(t.pm.streamInfos);
        const landed = seek.playerStartPositionTicks === 20 * MIN && el.getAttribute('src') === seek.url && t.rec.seeked.length === 1;
        g.release();
        await turns();
        check('a retry whose stream comes once a newer seek\'s has played: not played', asked && landed && t.pm.streamInfos.length === 3
            && el.getAttribute('src') === seek.url && t.player.streamInfo === seek && t.hub.position() === 20 * MIN
            && logged(t, 'stream change of an earlier start or seek: not played').length === 1,
        { asked, landed, streams: t.pm.streamInfos.length, pos: t.hub.position() / S, logs: t.rec.logs.filter(l => /not played/.test(l.event)).map(l => l.event) });
        done(t, 'retry after a newer seek');
    }
    {
        // A seek between two files (the now-playing bar's slider): jellyfin-web still holds the file that ended
        // (onPlaybackStopped keeps it when an item is next, `playbackmanager.js` 12.4 lines 3584-3588) and builds the
        // stream change from it. Its stream, coming once the next file plays, isn't played.
        const A1 = book('a1', 30), A2 = book('a2', 30), g = gatedProfile((item, options) => !!options && item.Id === 'a1');
        const t = await setup({ items: { a1: A1, a2: A2 }, profile: g.profile });
        await t.pm.play({ items: [A1, A2] });
        await turns();
        const el = t.el();
        t.media.advance(el, 5);
        t.media.finish(el);
        t.pm.seek(10 * MIN);
        await turns();
        const next = t.pm.changes.length === 1 && t.pm.streamInfos.length === 2 && t.hub.item() === A2 && el.paused === false;
        g.release();
        await turns();
        check('a seek between two files, its stream coming once the next file plays: not played', next && t.pm.streamInfos.length === 3
            && t.pm.streamInfos[2].item === A1 && t.hub.item() === A2 && el.getAttribute('src') === t.pm.streamInfos[1].url
            && t.player.streamInfo === t.pm.streamInfos[1] && el.paused === false && logged(t, 'stream change of an earlier start or seek: not played').length === 1,
        { next, streams: t.pm.streamInfos.map(i => i.item.Id), item: t.hub.item() && t.hub.item().Id, logs: t.rec.logs.filter(l => /not played/.test(l.event)).map(l => l.event) });
        done(t, 'seek between files');
    }
    {
        // A file whose direct play fails here, its retry (a transcode from 0) slow, and Next meanwhile; the next file's
        // direct play fails too. The first file's retry, coming first, isn't played in place of the next file (jellyfin-web
        // builds it from the first file's item, `playbackmanager.js` 12.4 lines 1725 and 1763): the next file's retry is.
        const A1 = book('a1', 30), A2 = book('a2', 30), A3 = book('a3', 30);
        const g1 = gatedProfile((item, options) => !!options && item.Id === 'a1'), g2 = gatedProfile((item, options) => !!options && item.Id === 'a2');
        const t = await setup({ items: { a1: A1, a2: A2, a3: A3 }, profile: (item, options) => (item && item.Id === 'a2' ? g2 : g1).profile(item, options) });
        t.media.playRejects = url => (isStatic(url) ? 'NotSupportedError' : null);
        t.pm.play({ items: [A1, A2, A3] });
        await turns(80);
        t.pm.nextTrack();
        await turns(80);
        const both = t.pm.errors.length === 2 && t.pm.errors.every(e => e.retried) && t.hub.item() === A2;
        g1.release();
        await turns(80);
        const refused = t.hub.item() === A2 && t.pm.streamInfos.length === 3;
        g2.release();
        await turns(80);
        const retry = last(t.pm.streamInfos), stale = logged(t, 'stream change of an earlier start or seek: not played');
        check('a late retry of the file before, once the next one has started: not played, the next one\'s retry is', both && refused
            && t.pm.streamInfos.length === 4 && retry.item === A2 && retry.playMethod === 'Transcode' && t.el().getAttribute('src') === retry.url
            && t.player.streamInfo === retry && t.hub.item() === A2 && t.pm.index === 1 && stale.length === 1 && stale[0].data.item === 'a1',
        { both, refused, item: t.hub.item() && t.hub.item().Id, streams: t.pm.streamInfos.map(i => i.item.Id + ' ' + i.playMethod), stale: stale.map(l => l.data) });
        done(t, 'late retry of the file before');
    }
    {
        // SyncPlay swaps playbackManager.seek as a group is joined and puts back the one it kept as it is left
        // (syncPlay/ui/players/NoActivePlayer.js 12.4 lines 33-40 and 91): with this player's first play in a group, its
        // wrapper goes as the group is left. A seek it misses is noted where the player was: its stream still plays.
        const A = book('a1', 60);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        const original = t.pm.seek;
        t.pm.seek = function seekRequest(ticks, player) { return original.call(t.pm, ticks, player); }; // localBindToPlayer
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        t.pm.seek = original; // localUnbindFromPlayer
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        t.pm.seek(20 * MIN);
        await turns();
        const change = last(t.pm.streamInfos);
        check('a seek playbackManager.seek\'s wrapper missed (SyncPlay left): its stream plays', t.pm.streamInfos.length === 2
            && change.playerStartPositionTicks === 20 * MIN && el.getAttribute('src') === change.url && t.player.streamInfo === change
            && t.hub.position() === 20 * MIN && logged(t, 'stream change of an earlier start or seek: not played').length === 0,
        { played: el.getAttribute('src') === change.url, pos: t.hub.position() / S, logs: t.rec.logs.filter(l => /not played/.test(l.event)).map(l => l.event) });
        done(t, 'seek the wrapper missed');
    }
    {
        // More seeks than the notes the player keeps of superseded changes (20), SyncPlay left as above: none is the
        // wrapper's, so none lands and each one's note, where the player was, stays live; each stream still plays.
        const A = book('a1', 60);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' } });
        const original = t.pm.seek;
        t.pm.seek = function seekRequest(ticks, player) { return original.call(t.pm, ticks, player); }; // localBindToPlayer
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        t.pm.seek = original; // localUnbindFromPlayer
        const el = t.el(), played = [];
        for (let i = 1; i <= 25; i++) {
            t.media.advance(el, 0.5);
            t.media.advance(el, 4.5);
            t.pm.seek((10 + i) * MIN);
            await turns();
            const change = last(t.pm.streamInfos);
            played.push(change.playerStartPositionTicks === (10 + i) * MIN && el.getAttribute('src') === change.url && t.player.streamInfo === change);
        }
        check('twenty-five seeks playbackManager.seek\'s wrapper missed (SyncPlay left), one after another: each one\'s stream plays',
            played.every(Boolean) && t.pm.streamInfos.length === 26 && logged(t, 'stream change of an earlier start or seek: not played').length === 0,
        { played: played.map(p => (p ? 1 : 0)).join(''), streams: t.pm.streamInfos.length });
        done(t, 'twenty-five seeks the wrapper missed');
    }
    {
        // Direct play fails mid-file (a network error) and jellyfin-web asks a transcode from there, which is slow; the
        // listener taps back 30 s meanwhile. The failed element can't take it (Chromium 158 fires 'seeking' and never
        // 'seeked'): a stream from the place picked is asked for, plays, and isn't replaced by the older retry.
        const A = book('a1', 30), g = gatedProfile((item, options) => !!options && options.isRetry);
        const t = await setup({ items: { a1: A }, profile: g.profile, declines: true });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 60);
        await turns();
        t.media.fail(el, 2);
        await turns();
        const asked = t.pm.errors.length === 1 && t.pm.errors[0].retried === true && t.player.seekable() === false;
        t.hub.seek(t.hub.position() - 30 * S);
        await turns();
        const landed = JSON.stringify(t.rec.seeked.map(x => x.to / S)) === '[630]', picked = t.pm.streamInfos[1];
        g.release();
        await turns();
        check('direct: a place picked while a failed stream\'s retry is on its way: played from there, the retry isn\'t', asked && landed
            && picked.playerStartPositionTicks === 10.5 * MIN && t.player.streamInfo === picked && el.getAttribute('src').indexOf(picked.url) === 0
            && logged(t, 'stream change of an earlier start or seek: not played').length === 1,
        { asked, landed, src: el.getAttribute('src'), logs: t.rec.logs.filter(l => /not played/.test(l.event)).map(l => l.event) });
        done(t, 'a seek before a retry');
    }
    {
        // Two starts of the same book in a row (a double tap on play: the items fetched twice), and a seek while the second
        // loads: the first play(), interrupted, resolves, and jellyfin-web holds the first one's stream as this player's
        // (onPlaybackStarted, `playbackmanager.js` 12.4 lines 2770-2773 and 3366-3370), and builds the change from its
        // item (line 1725). The change is asked under the start loaded: it plays.
        const A = book('a1', 60);
        const t = await setup({ items: { a1: A }, pm: { answer: () => 'Transcode' }, durationOf: () => null });
        t.pm.play({ items: [Object.assign({}, A)], startPositionTicks: 10 * MIN });
        t.pm.play({ items: [Object.assign({}, A)], startPositionTicks: 10 * MIN });
        await turns();
        const held = t.pm.getCurrentPlayer() === t.player && t.player.streamInfo === t.pm.streamInfos[0] && t.hub.item() === t.pm.streamInfos[1].item;
        t.pm.seek(20 * MIN);
        await turns();
        const change = last(t.pm.streamInfos);
        t.clock(16000);
        check('a seek while the second of two starts of a book loads: played, lands there', held && t.pm.streamInfos.length === 3
            && change.playerStartPositionTicks === 20 * MIN && t.player.currentSrc() === change.url && t.hub.position() === 20 * MIN
            && JSON.stringify(t.rec.seeked.map(s => s.to / S)) === '[1200]' && logged(t, 'stream change after a stop: not played').length === 0
            && logged(t, 'stream change of an earlier start or seek: not played').length === 0,
        { held, streams: t.pm.streamInfos.length, pos: t.hub.position() / S, seeked: t.rec.seeked.map(s => s.to / S), logs: t.rec.logs.filter(l => /not played/.test(l.event)).map(l => l.event) });
        done(t, 'seek during a double start');
    }
    {
        // Direct play: a seek asked before the element could seek gets a new stream from there; the element's own seek,
        // once it can, lands first: the first seek's stream, coming after, isn't played.
        const A = book('a1', 30);
        let changes = 0;
        const g = gatedProfile((item, options) => !!options && ++changes === 1);
        const t = await setup({ items: { a1: A }, profile: g.profile, durationOf: (url, id) => (isStatic(url) ? null : undefined) });
        t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        for (let i = 0; i < 100 && !t.pm.streamInfos.length; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        const el = t.el();
        t.hub.seek(20 * MIN);
        t.media.metadata(el, 1800);
        await turns();
        const own = t.player.seekable() === true;
        t.hub.seek(25 * MIN);
        await turns();
        const landed = el.currentTime === 1500 && t.rec.seeked.length === 1 && t.rec.seeked[0].to === 25 * MIN;
        g.release();
        await turns();
        check('direct: a change asked before the element could seek, then the element\'s own seek landed: not played', own && landed
            && t.pm.streamInfos.length === 2 && el.getAttribute('src') === t.pm.streamInfos[0].url + '#t=600' && t.hub.position() === 25 * MIN
            && t.rec.seeked.length === 1 && t.rec.logs.filter(l => /stream change: not played$|stream change of an earlier start or seek: not played$/.test(l.event)).length === 1,
        { own, landed, src: el.getAttribute('src'), pos: t.hub.position() / S, seeked: t.rec.seeked.map(s => s.to / S) });
        done(t, 'direct: own seek after a change');
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: a pause between two files
    // Jellyfin's own Pause between two files of a book (the now-playing bar, the lock screen, a headset: playPause reads
    // paused() and calls pause(), `playbackmanager.js` 12.4 lines 4088-4112), the next file's PlaybackInfo on its way.
    // tick: ms the clock moves before the file's end and after it, as on a device (Date.now stands still otherwise).
    async function pauseBetweenFiles(tick = 0) {
        const A1 = book('a1', 30), A2 = book('a2', 30), g = gatedNext('a2');
        const t = await setup({ items: { a1: A1, a2: A2 }, profile: g.profile });
        await t.pm.play({ items: [A1, A2] });
        await turns();
        const el = t.el(), told = [];
        t.media.advance(el, 5);
        t.clock(tick);
        t.media.finish(el);
        await turns();
        t.clock(tick);
        const between = t.hub.item() === null && t.hub.changing() > 0 && t.pm.getCurrentPlayer() === t.player;
        t.deps.events.on(t.player, 'pause', () => told.push('pause'));
        t.deps.events.on(t.player, 'unpause', () => told.push('unpause'));
        t.pm.playPause();
        return { t, el, g, A2, told, between, paused: t.player.paused(), plays: () => t.media.log.filter(e => e.el === el && e.type === 'play').length };
    }
    {
        const { t, el, g, A2, told, between, paused, plays } = await pauseBetweenFiles();
        const before = plays();
        g.release();
        await turns();
        const start = reportsOf(t, 'start', 'a2');
        check('Jellyfin\'s Pause between two files: kept, the next file starts paused, with no sound', between && paused === true && told.join() === 'pause'
            && t.hub.item() === A2 && el.paused === true && plays() === before && t.player.paused() === true && start.length === 1 && start[0].IsPaused === true,
        { between, paused, told, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, plays: plays() - before, start });
        t.pm.playPause();
        await turns();
        check('Jellyfin\'s Pause between two files: Play then plays it', el.paused === false && t.player.paused() === false && plays() === before + 1);
        done(t, 'pause between files');
    }
    {
        // ... and the next file's direct play fails to load (an error once it has started paused): jellyfin-web's retry,
        // a stream change of that file, starts paused too.
        const { t, el, g, A2, plays } = await pauseBetweenFiles();
        const before = plays();
        t.media.fails = url => (isStatic(url) && idOf(url) === 'a2' ? 4 : 0);
        g.release();
        await turns(80);
        const retry = last(t.pm.streamInfos);
        check('Jellyfin\'s Pause between two files, then the next file\'s retry: still paused, with no sound', t.pm.errors.length === 1
            && t.pm.errors[0].retried === true && retry.item === A2 && retry.playMethod === 'Transcode' && el.getAttribute('src') === retry.url
            && el.paused === true && t.player.paused() === true && plays() === before,
        { errors: t.pm.errors, method: retry.playMethod, elPaused: el.paused, paused: t.player.paused(), plays: plays() - before });
        t.pm.playPause();
        await turns();
        check('Jellyfin\'s Pause between two files, then the next file\'s retry: Play then plays it', el.paused === false && plays() === before + 1);
        done(t, 'pause between files, then a retry');
    }
    {
        // ... and a seek in the next file before Play (a transcode: a stream change from there) leaves it paused, as the
        // element's own seek does in direct play.
        const A1 = book('a1', 30), A2 = book('a2', 30), g = gatedNext('a2');
        const t = await setup({ items: { a1: A1, a2: A2 }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A1, A2] });
        await turns();
        const el = t.el(), plays = () => t.media.log.filter(e => e.el === el && e.type === 'play').length;
        t.media.advance(el, 0.5);
        t.media.finish(el, 1800);
        await turns();
        t.pm.playPause();
        const before = plays();
        g.release();
        await turns();
        const started = t.hub.item() === A2 && el.paused === true && t.player.paused() === true;
        t.pm.seek(10 * MIN);
        await turns();
        const change = last(t.pm.streamInfos);
        check('Jellyfin\'s Pause between two files, then a seek in the next file before Play (a transcode): still paused', started && change.item === A2
            && change.playerStartPositionTicks === 10 * MIN && el.getAttribute('src') === change.url && el.paused === true && t.player.paused() === true
            && plays() === before && t.hub.position() === 10 * MIN, { started, played: el.getAttribute('src') === change.url, elPaused: el.paused, plays: plays() - before });
        done(t, 'pause between files, then a seek');
    }
    // A Pause of the stream playing, in a transcode: a seek's new stream (a drag of the slider, a skip), or smart
    // rewind's, comes paused, as Jellyfin's own audio player doesn't (htmlAudioPlayer/plugin.js 12.4 line 210 plays
    // every new source): its play() would undo the Pause (dogear-bug-pause-lost-at-stream-change).
    async function pausedTranscode(g) {
        const A = book('a1', 60);
        const t = await setup({ items: { a1: A }, profile: g ? g.profile : undefined, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 5);
        return { t, el, plays: () => t.media.log.filter(e => e.el === el && e.type === 'play').length };
    }
    const pausedState = (t, el) => ({ elPaused: el.paused, paused: t.player.paused(), src: el.getAttribute('src') === last(t.pm.streamInfos).url, changes: t.pm.changes.length });
    {
        const { t, el, plays } = await pausedTranscode();
        t.pm.pause();
        await turns();
        const before = plays();
        t.pm.seek(25 * MIN);
        await turns(80);
        check('a Pause, then a seek in a transcode: the new stream comes paused', t.pm.changes.length === 1 && el.getAttribute('src') === last(t.pm.streamInfos).url
            && el.paused === true && t.player.paused() === true && plays() === before && t.hub.position() === 25 * MIN, pausedState(t, el));
        t.pm.unpause();
        await turns();
        check('a Pause, then a seek in a transcode: Play plays it from there, with no rewind', el.paused === false && t.rec.rewindAsked.length === 0
            && t.pm.changes.length === 1 && t.hub.position() === 25 * MIN, { elPaused: el.paused, asked: t.rec.rewindAsked, changes: t.pm.changes.length });
        done(t, 'pause, then a seek in a transcode');
    }
    {
        const g = gatedProfile();
        const { t, el, plays } = await pausedTranscode(g);
        t.pm.seek(25 * MIN);
        await turns();
        t.pm.pause();
        await turns();
        const before = plays();
        g.release();
        await turns(80);
        check('a seek, then a Pause before its stream comes (a transcode): the stream comes paused', el.getAttribute('src') === last(t.pm.streamInfos).url
            && el.paused === true && t.player.paused() === true && plays() === before && t.hub.position() === 25 * MIN, pausedState(t, el));
        done(t, 'seek, then a pause in a transcode');
    }
    {
        const g = gatedProfile();
        const { t, el, plays } = await pausedTranscode(g);
        t.pm.pause();
        await turns();
        t.clock(120000);
        t.pm.unpause();
        await turns();
        const rewound = t.rec.rewindAsked.length === 1 && t.pm.changes.length === 1;
        t.pm.pause();
        await turns();
        const before = plays();
        g.release();
        await turns(80);
        check('a Pause, Play (smart rewind\'s new stream), Pause again before it comes (a transcode): the stream comes paused', rewound
            && el.getAttribute('src') === last(t.pm.streamInfos).url && el.paused === true && t.player.paused() === true && plays() === before, pausedState(t, el));
        done(t, 'rewind, then a pause in a transcode');
    }
    {
        // ... and Play pressed while that stream is on its way plays it.
        const g = gatedProfile();
        const { t, el } = await pausedTranscode(g);
        t.pm.pause();
        await turns();
        t.pm.seek(25 * MIN);
        await turns();
        t.pm.unpause();
        await turns();
        g.release();
        await turns(80);
        check('a Pause, a seek, then Play before its stream comes (a transcode): the stream plays', el.getAttribute('src') === last(t.pm.streamInfos).url
            && el.paused === false && t.player.paused() === false, pausedState(t, el));
        done(t, 'pause, seek, then play in a transcode');
    }
    {
        const { t, el, g, A2, told, plays } = await pauseBetweenFiles();
        t.pm.playPause();
        const back = t.player.paused() === false;
        g.release();
        await turns();
        check('Jellyfin\'s Pause, then Play, between two files: the next file plays', back && told.slice(0, 2).join() === 'pause,unpause' && t.hub.item() === A2
            && el.paused === false && plays() === 2 && reportsOf(t, 'start', 'a2')[0].IsPaused === false, { back, told, elPaused: el.paused });
        done(t, 'pause and play between files');
    }
    {
        const { t, el, g, A2 } = await pauseBetweenFiles();
        await t.pm.stop();
        const forgotten = t.player.paused() === false;
        g.release();
        await turns();
        const refused = t.hub.item() === null && t.player.paused() === false;
        await t.pm.play({ items: [A2] });
        await turns();
        check('Jellyfin\'s Pause between two files, then a Stop: forgotten, the next play plays', forgotten && refused && t.hub.item() === A2
            && el.paused === false && t.player.paused() === false, { forgotten, refused, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused });
        done(t, 'pause between files, then stop');
    }
    // ... and when the change of item ends otherwise, playbackManager says so: 'playbackstart' (its next item started in
    // another player) or 'playbackcancelled' (given up on: cancelPlayback).
    for (const type of ['playbackstart', 'playbackcancelled']) {
        const { t, el, g, A2 } = await pauseBetweenFiles();
        t.deps.events.trigger(t.pm, type, []);
        const forgotten = t.player.paused() === false;
        g.release();
        await turns();
        check(`Jellyfin's Pause between two files, then playbackManager's '${type}': forgotten, the next file plays`, forgotten && t.hub.item() === A2
            && el.paused === false && t.player.paused() === false, { forgotten, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused });
        done(t, `pause between files, then ${type}`);
    }
    // ... or 'playbackerror' (failed: onPlaybackError), which names no player. jellyfin-web fires it only after a play()
    // of the item that failed: from that player's 'error', or 100 ms after its play() was rejected (`playbackmanager.js`
    // 12.4 lines 2770-2783 and 3496-3531). The clock moves here, as on a device: with Date.now frozen, a file's end and
    // the move after it fall in the same ms, and an error before the move's play() looked like the move's own
    // (dogear-bug-pause-between-files-error-kept).
    {
        // The next file's play() comes, kept paused, and the file fails for good (no transcode to try): the move's own
        // error. The Pause is forgotten, and the next play plays.
        const A1 = book('a1', 30, { SupportsTranscoding: false }), A2 = book('a2', 30, { SupportsTranscoding: false }), C = book('c3', 10), g = gatedNext('a2');
        const t = await setup({ items: { a1: A1, a2: A2, c3: C }, profile: g.profile, durationOf: (url, itemId) => (itemId === 'a2' ? null : undefined) });
        await t.pm.play({ items: [A1, A2] });
        await turns();
        const el = t.el();
        t.media.advance(el, 5);
        t.clock(5);
        t.media.finish(el);
        await turns();
        t.clock(5);
        t.pm.playPause();
        const paused = t.player.paused() === true;
        g.release();
        await turns();
        t.clock(5);
        const loading = t.hub.item() === A2 && el.paused === true && t.player.paused() === true;
        t.media.fail(el, 2);
        await new Promise(r => setTimeout(r, 400));
        const failed = JSON.stringify(t.pm.errors) === JSON.stringify([{ type: 'NETWORK_ERROR', retried: false, ticks: null }]) && t.hub.item() === null
            && t.player.paused() === false;
        t.clock(5);
        await t.pm.play({ items: [C] });
        await turns();
        check('Jellyfin\'s Pause between two files, then the next file fails for good as it loads (\'playbackerror\'): forgotten, the next play plays',
            paused && loading && failed && t.hub.item() === C && el.paused === false && t.player.paused() === false,
        { paused, loading, failed, errors: t.pm.errors, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused });
        done(t, 'pause between files, then the next file fails');
    }
    {
        // A 'playbackerror' before the next file's play() has come isn't the move's: an older start's, or another
        // player's. The move and its Pause stay, and the next file starts paused.
        const { t, el, g, A2 } = await pauseBetweenFiles(5);
        t.deps.events.trigger(t.pm, 'playbackerror', []);
        const kept = t.player.paused() === true;
        g.release();
        await turns();
        check('Jellyfin\'s Pause between two files, then a \'playbackerror\' before the next file\'s play() has come: not the move\'s, the Pause stays and the '
            + 'next file starts paused', kept && t.hub.item() === A2 && el.paused === true && t.player.paused() === true,
        { kept, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused });
        done(t, 'pause between files, then another start\'s error');
    }
    {
        // A Pause before Next: Next plays the next file, as Jellyfin's own players do.
        const A1 = book('a1', 30), A2 = book('a2', 30);
        const t = await setup({ items: { a1: A1, a2: A2 } });
        await t.pm.play({ items: [A1, A2] });
        await turns();
        const el = t.el();
        t.media.advance(el, 5);
        t.pm.playPause();
        await turns();
        const paused = el.paused === true && t.player.paused() === true;
        t.pm.nextTrack();
        await turns();
        const start = reportsOf(t, 'start', 'a2');
        check('Jellyfin\'s Pause, then Next: the next file plays', paused && t.hub.item() === A2 && el.paused === false && t.player.paused() === false
            && start.length === 1 && start[0].IsPaused === false, { paused, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, start });
        done(t, 'pause, then next');
    }
    {
        // A Pause after Next, while jellyfin-web is still checking the network before it stops the file playing
        // (playInternal: its interceptors and bitrate test, `playbackmanager.js` 12.4 lines 2385-2410): that file pauses,
        // and the next file starts paused.
        const A1 = book('a1', 30), A2 = book('a2', 30);
        const t = await setup({ items: { a1: A1, a2: A2 }, pm: { delay: 50 } });
        await t.pm.play({ items: [A1, A2] });
        await turns(80);
        const el = t.el(), plays = () => t.media.log.filter(e => e.el === el && e.type === 'play').length;
        t.media.advance(el, 5);
        const before = plays();
        t.pm.nextTrack();
        t.pm.playPause();
        const pausedOld = el.paused === true && t.hub.item() === A1;
        await new Promise(r => setTimeout(r, 1000));
        await turns(80);
        const start = reportsOf(t, 'start', 'a2');
        check('Jellyfin\'s Pause after Next, before the file playing is stopped: the next file starts paused, with no sound', pausedOld
            && t.hub.item() === A2 && el.paused === true && t.player.paused() === true && plays() === before && start.length === 1 && start[0].IsPaused === true,
        { pausedOld, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, plays: plays() - before, start });
        t.pm.playPause();
        await turns();
        check('Jellyfin\'s Pause after Next, before the file playing is stopped: Play then plays it', el.paused === false && t.player.paused() === false);
        done(t, 'pause after next');
    }
    {
        // A Pause between two files, and the change of item over unseen: jellyfin-web never goes on (onPlaybackStopped's
        // nextTrack waits for getCurrentUser, `playbackmanager.js` 12.4 lines 3597-3610). The Pause goes with the change,
        // and Next, later, plays the next file, with nothing reading paused() meanwhile (jellyfin-web's progress timer
        // stopped at the stop, line 3541, and its bar reads it at its events).
        const A1 = book('a1', 30), A2 = book('a2', 30);
        const t = await setup({ items: { a1: A1, a2: A2 } });
        await t.pm.play({ items: [A1, A2] });
        await turns();
        const el = t.el(), next = t.pm.nextTrack;
        t.pm.nextTrack = () => {}; // getCurrentUser failed
        t.media.advance(el, 5);
        t.media.finish(el);
        await turns();
        t.pm.playPause();
        const kept = t.player.paused() === true && t.hub.changing() > 0;
        t.clock(16000);
        const over = t.hub.changing() === 0;
        t.pm.nextTrack = next;
        t.pm.nextTrack();
        await turns();
        check('Jellyfin\'s Pause between two files, the change over unseen: forgotten, Next later plays the next file', kept && over && t.hub.item() === A2
            && el.paused === false && t.player.paused() === false, { kept, over, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused });
        done(t, 'pause between files, change over unseen');
    }
    {
        // A Pause between two files before jellyfin-web goes on to the next one (its nextTrack waits for getCurrentUser,
        // held here): that nextTrack, a move begun while the change is under way, keeps it.
        const A1 = book('a1', 30), A2 = book('a2', 30);
        const t = await setup({ items: { a1: A1, a2: A2 } });
        await t.pm.play({ items: [A1, A2] });
        await turns();
        const el = t.el(), next = t.pm.nextTrack, plays = () => t.media.log.filter(e => e.el === el && e.type === 'play').length;
        let goOn = null;
        t.pm.nextTrack = () => { goOn = next; };
        t.media.advance(el, 5);
        t.media.finish(el);
        await turns();
        t.pm.playPause();
        const kept = goOn !== null && t.hub.item() === null && t.hub.changing() > 0, before = plays();
        t.pm.nextTrack = next;
        goOn.call(t.pm);
        await turns();
        const start = reportsOf(t, 'start', 'a2');
        check('Jellyfin\'s Pause between two files, before jellyfin-web goes on to the next one: the next file starts paused, with no sound', kept
            && t.hub.item() === A2 && el.paused === true && t.player.paused() === true && plays() === before && start.length === 1 && start[0].IsPaused === true,
        { kept, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, plays: plays() - before, start });
        done(t, 'pause between files, before jellyfin-web goes on');
    }
    {
        // A Pause after Next, 5 s into the file, whose item another player plays (a song, in Jellyfin's own player): that
        // player's start ends the move, and the Pause with it.
        const A1 = book('a1', 30), A2 = book('a2', 30), S = song('s1');
        const t = await setup({ items: { a1: A1, a2: A2 }, own: true });
        await t.pm.play({ items: [A1, S, A2] });
        await turns();
        const el = t.el();
        t.media.advance(el, 5);
        t.clock(5000);
        t.pm.nextTrack();
        t.pm.playPause();
        const pausedOld = el.paused === true;
        await turns();
        const songOn = playsSong(t, 's1'), forgotten = t.player.paused() === false;
        t.own.end();
        await turns();
        check('Jellyfin\'s Pause after Next, its item a song in Jellyfin\'s own player: forgotten as the song starts, the book\'s file after it plays', pausedOld
            && songOn && forgotten && t.hub.item() === A2 && el.paused === false && t.player.paused() === false,
        { pausedOld, songOn, forgotten, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused });
        done(t, 'pause after next to a song');
    }
    {
        // A Pause after Next is the move's: a newer move, or its end, forgets it. Next on a book's last chapter, its end
        // credits skipped, with another book queued after it: DogEar's hook of nextTrack (audiobooks.js nextChapter,
        // creditsEnd, handOver; under this player's wrapper, which goes on top at its first play) pauses the book
        // through the player, then goes on to the queue's entry (setCurrentPlaylistItem). The queued book plays.
        const A = book('a1', 30), B = book('b1', 30);
        const t = await setup({ items: { a1: A, b1: B } });
        const nextTrack = t.pm.nextTrack;
        let pausedOld = false;
        t.pm.nextTrack = function () {
            if (t.hub.item() !== A) {
                return nextTrack.apply(this, arguments);
            }
            return t.pm.getPlaylist().then(list => {
                t.player.pause();
                pausedOld = t.el().paused === true;
                t.pm.setCurrentPlaylistItem(list[1].PlaylistItemId);
            });
        };
        await t.pm.play({ items: [A, B] });
        await turns();
        const el = t.el();
        t.media.advance(el, 1700);
        t.pm.nextTrack();
        await turns();
        const start = reportsOf(t, 'start', 'b1');
        check('Next into a book\'s skipped end credits, a book queued after it: DogEar pauses the book and hands over, the queued book plays', pausedOld
            && t.hub.item() === B && el.paused === false && t.player.paused() === false && start.length === 1 && start[0].IsPaused === false,
        { pausedOld, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, start: start.map(r => r.IsPaused) });
        done(t, 'pause in a move, a newer move');
    }
    {
        // Next that DogEar's hook makes a chapter's start (a seek, a transcode here), then Pause: no file comes. Paused
        // there, a seek 20 s on plays the file again (a transcode's new stream plays, as in Jellyfin's own player), and
        // at its end the next file plays.
        const A1 = book('a1', 30), A2 = book('a2', 30);
        const t = await setup({ items: { a1: A1, a2: A2 }, pm: { answer: () => 'Transcode' } });
        const nextTrack = t.pm.nextTrack;
        t.pm.nextTrack = function () {
            return t.hub.item() ? t.pm.seek(t.pm.getCurrentTicks() + 5 * MIN) : nextTrack.apply(this, arguments);
        };
        await t.pm.play({ items: [A1, A2] });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 59.5);
        t.pm.nextTrack();
        await turns();
        t.pm.playPause();
        await turns();
        const paused = el.paused === true && t.hub.position() === 6 * MIN;
        t.clock(20000);
        t.pm.seek(29 * MIN);
        await turns();
        if (el.paused) {
            t.pm.playPause();
            await turns();
        }
        t.media.advance(el, 0.5);
        t.media.finish(el, 60);
        await turns();
        const start = reportsOf(t, 'start', 'a2');
        check('Next that DogEar makes a chapter\'s start, then Pause, and a seek 20 s later: at this file\'s end the next file plays', paused && t.hub.item() === A2
            && el.paused === false && t.player.paused() === false && start.length === 1 && start[0].IsPaused === false,
        { paused, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, start: start.map(r => r.IsPaused) });
        done(t, 'pause in a move that brings no file, its end');
    }
    for (const after of [5000, 60000]) {
        // Next on the queue's last file (nothing next: jellyfin-web does nothing), then Pause, then Previous: it plays.
        const A1 = book('a1', 30), A2 = book('a2', 30);
        const t = await setup({ items: { a1: A1, a2: A2 } });
        await t.pm.play({ items: [A1, A2], startIndex: 1 });
        await turns();
        const el = t.el();
        t.media.advance(el, 5);
        t.pm.nextTrack();
        t.pm.playPause();
        await turns();
        const paused = t.hub.item() === A2 && el.paused === true;
        t.clock(after);
        t.pm.previousTrack();
        await turns();
        const start = reportsOf(t, 'start', 'a1');
        check(`Next on the queue's last file, Pause, then Previous ${after / 1000} s later: the file before plays`, paused && t.hub.item() === A1
            && el.paused === false && t.player.paused() === false && start.length === 1 && start[0].IsPaused === false,
        { paused, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, start: start.map(r => r.IsPaused) });
        done(t, `pause after next on the last file, previous ${after / 1000} s later`);
    }
    // Next pressed again while the next file loads (its play() pending: jellyfin-web's queue moves only as it starts, so
    // that Next brings the same file), then Pause: the start that loads, interrupted, settles, and jellyfin-web reports it
    // (onPlaybackStarted, `playbackmanager.js` 12.4 lines 2770-2778). That older start leaves the newer move be, and its
    // Pause.
    async function pauseAfterNextWhileLoading(extra) {
        const A1 = book('a1', 30), A2 = book('a2', 30, extra);
        const t = await setup({ items: { a1: A1, a2: A2 }, durationOf: (url, id) => (id === 'a2' ? null : undefined), pm: { delay: 50 } });
        await t.pm.play({ items: [A1, A2] });
        await turns(80);
        const el = t.el();
        t.media.advance(el, 5);
        t.pm.nextTrack();
        for (let i = 0; i < 100 && t.hub.item() !== A2; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        t.clock(500);
        const loading = t.hub.item() === A2 && reportsOf(t, 'start', 'a2').length === 0;
        t.pm.nextTrack();
        t.pm.playPause();
        for (let i = 0; i < 20; i++) {
            await null; // the start's report, with no timer run (Next's own stop is one away)
        }
        return { t, el, A2, loading };
    }
    {
        const { t, el, A2, loading } = await pauseAfterNextWhileLoading();
        await turns();
        await new Promise(r => setTimeout(r, 400));
        t.media.metadata(el, 1800);
        await turns();
        const start = reportsOf(t, 'start', 'a2');
        check('Jellyfin\'s Pause after Next pressed while the next file loads: that start, reported, is older; the file Next brings starts paused', loading
            && t.hub.item() === A2 && el.paused === true && t.player.paused() === true && start.length === 2 && start[1].IsPaused === true,
        { loading, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, start: start.map(r => r.IsPaused) });
        done(t, 'pause after next while the next file loads');
    }
    {
        // ... then Stop: it ends that move (see "a stop between two items"), and the file Next brings isn't played.
        const { t, el, loading } = await pauseAfterNextWhileLoading();
        const reported = reportsOf(t, 'start', 'a2').length === 1;
        await t.pm.stop();
        await new Promise(r => setTimeout(r, 400));
        t.media.metadata(el, 1800);
        await turns();
        check('Jellyfin\'s Pause after Next pressed while the next file loads, then Stop: the file Next brings isn\'t played', loading && reported
            && t.pm.streamInfos.length === 3 && t.hub.item() === null && el.getAttribute('src') === null && notPlayed(t) === 1
            && reportsOf(t, 'start', 'a2').length === 1, { loading, reported, streams: t.pm.streamInfos.length, item: t.hub.item() && t.hub.item().Id,
            notPlayed: notPlayed(t), starts: reportsOf(t, 'start', 'a2').length });
        done(t, 'pause after next while the next file loads, then stop');
    }
    {
        // ... then that file fails for good (direct play, no transcode allowed: jellyfin-web fires 'playbackerror', which
        // names no player, and stops, `playbackmanager.js` 12.4 lines 3484-3487 and 3529-3531) before Next stops it: that
        // error is the older start's too. Next goes on (the queue reset leaves its item be), and the file starts paused.
        const { t, el, A2, loading } = await pauseAfterNextWhileLoading({ SupportsTranscoding: false });
        const reported = reportsOf(t, 'start', 'a2').length === 1;
        t.media.fail(el, 2); // its 'error', and jellyfin-web's answer, at once
        const failed = JSON.stringify(t.pm.errors) === JSON.stringify([{ type: 'NETWORK_ERROR', retried: false, ticks: null }]) && t.hub.item() === null;
        await new Promise(r => setTimeout(r, 400));
        t.media.metadata(el, 1800);
        await turns();
        const start = reportsOf(t, 'start', 'a2');
        check('Jellyfin\'s Pause after Next pressed while the next file loads, then that file fails for good: an older start\'s error; the file Next brings starts paused',
            loading && reported && failed && t.hub.item() === A2 && el.paused === true && t.player.paused() === true && start.length === 2 && start[1].IsPaused === true,
        { loading, reported, failed, errors: t.pm.errors, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, start: start.map(r => r.IsPaused) });
        done(t, 'pause after next while the next file loads, then it fails');
    }
    {
        // ... a transcode, with a seek of the file loading asked before Next: its stream plays after Next (jellyfin-web
        // still checks the network for Next, held here: the queue's entry chosen as Next is pressed, played later),
        // cutting that start short, which jellyfin-web then reports. A stream change's play() reports no start
        // (setSrcIntoPlayer, `playbackmanager.js` 12.4 lines 1808-1821), so that start is still older than Next, and
        // Pause, then the file Next brings, starts paused.
        const A1 = book('a1', 30), A2 = book('a2', 30), g = gatedProfile();
        const t = await setup({ items: { a1: A1, a2: A2 }, profile: g.profile, durationOf: (url, id) => (id === 'a2' ? null : undefined),
            pm: { answer: () => 'Transcode' } });
        const nextTrack = t.pm.nextTrack, setItem = t.pm.setCurrentPlaylistItem;
        let goOn = null;
        t.pm.nextTrack = function () {
            if (t.hub.item() !== A2) {
                return nextTrack.apply(this, arguments);
            }
            const id = t.pm.playlist[t.pm.index + 1].PlaylistItemId;
            goOn = () => setItem.call(t.pm, id);
            return undefined;
        };
        await t.pm.play({ items: [A1, A2] });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        t.pm.nextTrack();
        await turns();
        t.clock(500);
        const loading = t.hub.item() === A2 && reportsOf(t, 'start', 'a2').length === 0;
        t.pm.seek(10 * MIN);
        await turns();
        t.clock(100);
        t.pm.nextTrack();
        t.clock(100);
        g.release();
        await turns();
        const change = last(t.pm.streamInfos);
        const reported = change.item === A2 && change.resetSubtitleOffset === false && t.player.currentSrc() === change.url && reportsOf(t, 'start', 'a2').length === 1
            && goOn !== null;
        t.pm.playPause();
        await turns();
        goOn();
        await turns();
        t.media.metadata(el, 1800);
        await turns();
        const start = reportsOf(t, 'start', 'a2');
        check('Jellyfin\'s Pause after Next pressed while the next file loads, its seek\'s stream played since Next: that start, reported, is older; the file Next brings starts paused',
            loading && reported && t.hub.item() === A2 && t.player.currentSrc() !== change.url && el.paused === true && t.player.paused() === true
            && start.length === 2 && start[1].IsPaused === true,
        { loading, reported, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, start: start.map(r => r.IsPaused) });
        done(t, 'pause after next while the next file loads, its seek\'s stream since');
    }
    for (const loading of ['the next file', 'a start of DogEar\'s']) {
        // Next while a file loads, without a Pause: Next stops it (onPlaybackChanging) before it has started, and that
        // older start, reported after, leaves the change Next began under way (as does the settling of DogEar's
        // playbackManager.play), so a Pause while its PlaybackInfo is on its way is one between two files, kept and told.
        const A1 = book('a1', 30), A2 = book('a2', 30), A3 = book('a3', 30), B = book('b1', 30);
        let hold = false;
        const g = gatedProfile((item, options) => hold && !options);
        const t = await setup({ items: { a1: A1, a2: A2, a3: A3, b1: B }, profile: g.profile, durationOf: (url, id) => (id === 'a2' || id === 'b1' ? null : undefined), pm: { delay: 50 } });
        await t.pm.play({ items: [A1, A2, A3] });
        await turns(80);
        const el = t.el(), told = [];
        t.media.advance(el, 5);
        const first = loading === 'the next file' ? A2 : B;
        if (first === A2) {
            t.pm.nextTrack();
        } else {
            t.pm.play({ items: [B] });
        }
        for (let i = 0; i < 100 && t.hub.item() !== first; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        t.clock(500);
        hold = true;
        t.pm.nextTrack();
        await new Promise(r => setTimeout(r, 400));
        await turns();
        const between = t.hub.item() === null && reportsOf(t, 'start', first.Id).length === 1 && t.hub.changing() > 0;
        t.deps.events.on(t.player, 'pause', () => told.push('pause'));
        t.pm.playPause();
        await turns();
        g.release();
        await turns(80);
        const start = reportsOf(t, 'start', 'a2');
        check(`Next while ${loading} loads, then Jellyfin's Pause before the file Next brings: between two files, kept and told`, between && told.join() === 'pause'
            && t.hub.item() === A2 && el.paused === true && t.player.paused() === true && start[start.length - 1].IsPaused === true,
        { between, changing: t.hub.changing(), told, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, start: start.map(r => r.IsPaused) });
        done(t, `next while ${loading} loads, then pause`);
    }
    for (const then of ['Next, which DogEar makes a seek in that file', 'Previous, jellyfin-web\'s queue still at the file before']) {
        // Next while the next file loads, then a move that brings no file: DogEar's hook of nextTrack makes it a seek to a
        // chapter in the file loading (a new stream, its server slow here), or jellyfin-web's Previous does nothing (its
        // queue moves only as a file starts: `playbackmanager.js` 12.4 lines 2369-2372, 3235-3261). That file's start,
        // reported, is older than the move, but the change of item it lands was announced before the move began: over
        // as the file starts, not 15 s on (DogEar holds the media controls and its reports while a change is under way).
        const A1 = book('a1', 30), A2 = book('a2', 30), g = gatedProfile();
        const t = await setup({ items: { a1: A1, a2: A2 }, profile: g.profile, durationOf: (url, id) => (id === 'a2' ? null : undefined), pm: { delay: 50 } });
        const nextTrack = t.pm.nextTrack;
        t.pm.nextTrack = function () {
            return t.hub.item() === A2 ? t.pm.seek(10 * MIN) : nextTrack.apply(this, arguments);
        };
        await t.pm.play({ items: [A1, A2] });
        await turns(80);
        const el = t.el();
        t.media.advance(el, 5);
        t.pm.nextTrack();
        for (let i = 0; i < 100 && t.hub.item() !== A2; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        t.clock(500);
        const loading = t.hub.item() === A2 && reportsOf(t, 'start', 'a2').length === 0 && t.hub.changing() > 0;
        if (then.startsWith('Next')) {
            t.pm.nextTrack();
        } else {
            t.pm.previousTrack();
        }
        await turns(80);
        t.clock(500);
        t.media.metadata(el, 1800);
        await turns(80);
        const started = reportsOf(t, 'start', 'a2').length === 1 && el.paused === false, changing = t.hub.changing();
        g.release();
        await turns(80);
        const seeked = then.startsWith('Next') ? t.rec.seeked.length === 1 && t.hub.position() === 10 * MIN : t.rec.seeked.length === 0;
        check(`Next while the next file loads, then ${then}: no file comes, and the change of item is over as that file starts`, loading && started
            && changing === 0 && seeked && t.hub.item() === A2 && t.hub.changing() === 0 && t.pm.streamInfos.filter(s => s.item === A2 && s.resetSubtitleOffset !== false).length === 1,
        { loading, started, changingS: changing && (changing - t.w.Date.now()) / 1000, seeked: t.rec.seeked.length, pos: t.hub.position() / S });
        done(t, `next while the next file loads, then ${then}`);
    }
    {
        // A start of DogEar's (playbackManager.play) loading, then Next with nothing next (jellyfin-web's queue is the old
        // one until the new start): that start is older than Next, but the change of item it lands was announced before
        // Next. Over as it starts, and as its playbackManager.play settles.
        const A1 = book('a1', 30), B = book('b1', 30);
        const t = await setup({ items: { a1: A1, b1: B }, durationOf: (url, id) => (id === 'b1' ? null : undefined), pm: { delay: 50 } });
        await t.pm.play({ items: [A1] });
        await turns(80);
        const el = t.el();
        t.media.advance(el, 5);
        let settled = false;
        t.pm.play({ items: [B] }).then(() => { settled = true; });
        for (let i = 0; i < 100 && t.hub.item() !== B; i++) {
            await new Promise(r => setTimeout(r, 20));
        }
        t.clock(500);
        const loading = t.hub.item() === B && reportsOf(t, 'start', 'b1').length === 0 && t.hub.changing() > 0 && !settled;
        t.pm.nextTrack();
        await turns(80);
        t.clock(500);
        t.media.metadata(el, 1800);
        await turns(80);
        const changing = t.hub.changing();
        check('A start of DogEar\'s loading, then Next with nothing next: the change of item is over as that start lands', loading && settled
            && reportsOf(t, 'start', 'b1').length === 1 && t.hub.item() === B && el.paused === false && changing === 0 && t.pm.streamInfos.length === 2,
        { loading, settled, starts: reportsOf(t, 'start', 'b1').length, paused: el.paused, changingS: changing && (changing - t.w.Date.now()) / 1000 });
        done(t, 'a start of DogEar\'s loading, then next with nothing next');
    }
    {
        // A Pause after Next, and the file playing's seek (a transcode): its stream comes while jellyfin-web still checks
        // the network for Next (held here), before it stops that file. It plays paused too, and the next file starts paused.
        const A1 = book('a1', 30), A2 = book('a2', 30), g = gatedProfile();
        const t = await setup({ items: { a1: A1, a2: A2 }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        const nextTrack = t.pm.nextTrack;
        let goOn = null;
        t.pm.nextTrack = (...args) => { goOn = () => nextTrack.apply(t.pm, args); };
        await t.pm.play({ items: [A1, A2], startPositionTicks: 10 * MIN });
        await turns();
        const el = t.el(), plays = () => t.media.log.filter(e => e.el === el && e.type === 'play').length;
        t.media.advance(el, 0.5);
        t.media.advance(el, 4.5);
        t.pm.seek(20 * MIN);
        await turns();
        t.pm.nextTrack();
        t.pm.playPause();
        await turns();
        const pausedOld = el.paused === true && t.hub.item() === A1 && goOn !== null, before = plays();
        g.release();
        await turns();
        const change = last(t.pm.streamInfos);
        const changed = change.item === A1 && change.playerStartPositionTicks === 20 * MIN && el.getAttribute('src') === change.url && t.rec.seeked.length === 1;
        const silent = el.paused === true && plays() === before;
        goOn();
        await turns();
        const start = reportsOf(t, 'start', 'a2');
        check('Jellyfin\'s Pause after Next, then a seek\'s stream of the file playing before it is stopped: it plays paused, and so does the next file', pausedOld
            && changed && silent && t.hub.item() === A2 && el.paused === true && t.player.paused() === true && plays() === before
            && start.length === 1 && start[0].IsPaused === true,
        { pausedOld, changed, silent, item: t.hub.item() && t.hub.item().Id, plays: plays() - before, start: start.map(r => r.IsPaused) });
        done(t, 'pause after next, then a seek\'s stream');
    }
    // A file paused (or playing: pause false), then a move to another file: Next, the queue's next entry picked, or a
    // new play (DogEar's own start in another file of the book is one: audiobooks.js startMove, which keeps the Pause
    // itself and pauses the file as it comes). jellyfin-web stops the file for it (onPlaybackChanging,
    // `playbackmanager.js` 12.4 line 2646), and this player holds nothing until the next file's PlaybackInfo has come
    // (gatedNext). told: the pause and unpause events this player fires from then on.
    const movesOn = [
        ['Next', t => t.pm.nextTrack()],
        ['a new play of the next file', (t, A2) => { t.pm.play({ items: [A2] }); }],
        ['the queue\'s next entry picked', t => t.pm.getPlaylist().then(list => t.pm.setCurrentPlaylistItem(list[1].PlaylistItemId))]
    ];
    async function moveBetweenFiles(move, pause = true) {
        const A1 = book('a1', 30), A2 = book('a2', 30), g = gatedNext('a2');
        const t = await setup({ items: { a1: A1, a2: A2 }, profile: g.profile });
        await t.pm.play({ items: [A1, A2] });
        await turns();
        const el = t.el(), told = [];
        t.media.advance(el, 5);
        if (pause) {
            t.pm.playPause();
            await turns();
        }
        const was = el.paused === pause && t.player.paused() === pause;
        move(t, A2);
        await turns();
        const between = was && t.hub.item() === null && t.hub.changing() > 0 && t.pm.getCurrentPlayer() === t.player;
        t.deps.events.on(t.player, 'pause', () => told.push('pause'));
        t.deps.events.on(t.player, 'unpause', () => told.push('unpause'));
        return { t, el, g, A2, told, between, plays: () => t.media.log.filter(e => e.el === el && e.type === 'play').length };
    }
    for (const [how, move] of movesOn) {
        // Nothing pressed meanwhile: the next file plays, as after Jellyfin's own players' Next (this player never starts
        // it paused for a Pause of the file before the move).
        const { t, el, g, A2, between, plays } = await moveBetweenFiles(move);
        const before = plays();
        g.release();
        await turns();
        const start = reportsOf(t, 'start', 'a2');
        check(`a paused file, then ${how}, nothing pressed between the two files: the next file plays`, between && t.hub.item() === A2 && el.paused === false
            && t.player.paused() === false && plays() === before + 1 && start.length === 1 && start[0].IsPaused === false,
        { between, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, plays: plays() - before, start: start.map(r => r.IsPaused) });
        done(t, `paused, then ${how}`);
    }
    {
        // Jellyfin's Pause there (the lock screen's, a headset's: pause(), line 4108) is kept for the next file.
        const { t, el, g, A2, told, between, plays } = await moveBetweenFiles(movesOn[0][1]);
        const before = plays();
        t.pm.pause();
        const kept = t.player.paused() === true;
        g.release();
        await turns();
        check('a paused file, then Next, then Jellyfin\'s Pause between the two files: kept, the next file starts paused', between && kept && told.join() === 'pause'
            && t.hub.item() === A2 && el.paused === true && t.player.paused() === true && plays() === before, { between, kept, told, elPaused: el.paused, plays: plays() - before });
        done(t, 'paused, then Next, then Pause');
    }
    {
        // A file playing as the move comes: not paused between the two files, so the bar's button there is a Pause.
        const { t, el, g, A2, told, between, plays } = await moveBetweenFiles(movesOn[0][1], false);
        const playing = t.player.paused() === false, before = plays();
        t.pm.playPause();
        g.release();
        await turns();
        check('a file playing, then Next: not paused between the two files, and the bar\'s button there is a Pause, kept', between && playing && told.join() === 'pause'
            && t.hub.item() === A2 && el.paused === true && t.player.paused() === true && plays() === before, { between, playing, told, elPaused: el.paused, plays: plays() - before });
        done(t, 'playing, then Next, then the bar\'s button');
    }
    {
        // A paused file stopped by a Stop, not a move: this player, holding nothing, isn't paused.
        const A1 = book('a1', 30), A2 = book('a2', 30);
        const t = await setup({ items: { a1: A1, a2: A2 } });
        await t.pm.play({ items: [A1, A2] });
        await turns();
        t.media.advance(t.el(), 5);
        t.pm.playPause();
        await turns();
        const paused = t.player.paused() === true;
        await t.pm.stop();
        await turns();
        check('a paused file, then a Stop: holding nothing, the player isn\'t paused', paused && t.hub.item() === null && t.player.paused() === false,
            { paused, item: t.hub.item() && t.hub.item().Id, after: t.player.paused() });
        done(t, 'paused, then Stop');
    }
    {
        // ... nor as its next play's file comes, with nothing read meanwhile: Jellyfin's Pause there (the bar's button,
        // passed on naming this player: "a pause as a file comes") is a Pause, kept.
        const A1 = book('a1', 30), A2 = book('a2', 30), g = gatedNext('a2');
        const t = await setup({ items: { a1: A1, a2: A2 }, profile: g.profile });
        await t.pm.play({ items: [A1] });
        await turns();
        const el = t.el(), plays = () => t.media.log.filter(e => e.el === el && e.type === 'play').length;
        t.media.advance(el, 5);
        t.pm.playPause();
        await turns();
        await t.pm.stop();
        await turns();
        t.pm.play({ items: [A2] });
        await turns();
        const coming = t.hub.item() === null && t.pm.getCurrentPlayer() === null, before = plays();
        t.pm.playPause();
        const kept = t.player.paused() === true;
        g.release();
        await turns();
        check('a paused file, a Stop, then a new play: the bar\'s button while its file comes is a Pause, kept', coming && kept && t.hub.item() === A2
            && el.paused === true && plays() === before, { coming, kept, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, plays: plays() - before });
        done(t, 'paused, Stop, a new play, then the bar\'s button');
    }
    // dogear-bug-play-between-files-after-paused-move: between the two files this player is paused, as the file the
    // move stopped was (the bar and the lock screen still show Play), so Jellyfin's Play there is a Play and is told
    // ('unpause': DogEar, which keeps the Pause of its own start in another file, hears it and lets the file play).
    for (const [how, move] of movesOn) {
        for (const press of ['playPause', 'unpause']) {
            const { t, el, g, A2, told, between, plays } = await moveBetweenFiles(move);
            const shown = t.player.paused() === true && t.pm.paused() === true, before = plays();
            t.pm[press]();
            const taken = t.player.paused() === false;
            g.release();
            await turns();
            check(`a paused file, then ${how}: paused between the two files, and Jellyfin's ${press}() there is a Play, told; the next file plays`, between && shown
                && taken && told[0] === 'unpause' && !told.includes('pause') && t.hub.item() === A2 && el.paused === false && plays() === before + 1,
            { between, shown, taken, told, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused, plays: plays() - before });
            done(t, `paused, then ${how}, then ${press}()`);
        }
    }
    for (const how of ['cut short, then paused by the listener', 'failed']) {
        // The stream had run out or failed, its replacement on its way: only the listener's Pause leaves the player paused
        // between the two files, not the element's own at its end, nor Chromium's at its failure.
        const A1 = book('a1', 30), A2 = book('a2', 30), g = gatedProfile((item, options) => !!options || item.Id === 'a2'), cut = how !== 'failed';
        const t = await setup({ items: { a1: A1, a2: A2 }, profile: g.profile, pm: { answer: () => 'Transcode' } });
        await t.pm.play({ items: [A1, A2] });
        await turns();
        const el = t.el();
        t.media.advance(el, 0.5);
        t.media.advance(el, 1199.5);
        if (cut) {
            t.media.finish(el);
            await turns();
            t.pm.pause();
        } else {
            t.media.fail(el, 2);
            el.pause(); // as Chromium does
        }
        await turns();
        const before = el.paused;
        t.pm.nextTrack();
        await turns();
        check(`a stream ${how}, then Next: ${cut ? '' : 'not '}paused between the two files`, before && t.hub.item() === null && t.hub.changing() > 0 && t.player.paused() === cut,
            { before, item: t.hub.item() && t.hub.item().Id, changing: t.hub.changing(), paused: t.player.paused() });
        g.release();
        await turns();
        done(t, `${how}, then Next`);
    }
    {
        // The bar's button twice there: a Play, then a Pause, which is kept for the next file.
        const { t, el, g, A2, told, between, plays } = await moveBetweenFiles(movesOn[0][1]);
        const before = plays();
        t.pm.playPause();
        t.pm.playPause();
        const kept = t.player.paused() === true;
        g.release();
        await turns();
        check('a paused file, then Next, then the bar\'s button twice between the two files: a Play, then a Pause, kept: the next file starts paused', between && kept
            && told.join() === 'unpause,pause' && t.hub.item() === A2 && el.paused === true && plays() === before, { between, kept, told, elPaused: el.paused, plays: plays() - before });
        done(t, 'paused, then Next, then the bar\'s button twice');
    }
    for (const type of ['playbackcancelled', 'playbackerror']) {
        // The file's start given up on (cancelPlayback): not paused. An error isn't its own, as its play() hasn't come: it
        // follows an older start's (12.4 line 3529), so the player stays paused until the file plays.
        const { t, g, between } = await moveBetweenFiles(movesOn[0][1]);
        const shown = t.player.paused() === true;
        t.deps.events.trigger(t.pm, type, []);
        const after = t.player.paused(), error = type === 'playbackerror';
        g.release();
        await turns();
        check(`a paused file, then Next, then playbackManager's '${type}': the player ${error ? 'stays' : 'isn\'t'} paused`, between && shown && after === error
            && t.player.paused() === false, { between, shown, after, later: t.player.paused() });
        done(t, `paused, then Next, then ${type}`);
    }
    {
        // A Stop between the two files ends the move: not paused, and nothing plays.
        const { t, g, between } = await moveBetweenFiles(movesOn[0][1]);
        const shown = t.player.paused() === true;
        await t.pm.stop();
        const after = t.player.paused();
        g.release();
        await turns();
        check('a paused file, then Next, then a Stop between the two files: the player isn\'t paused, and nothing plays', between && shown && after === false
            && t.hub.item() === null && t.player.paused() === false, { between, shown, after, item: t.hub.item() && t.hub.item().Id });
        done(t, 'paused, then Next, then Stop');
    }
    {
        // A file that plays to its end pauses its element itself: that isn't a Pause. With a move still noted (a Next
        // that audiobooks.js's wrapper, inside this one, kept for a chapter skip in the file), the player isn't paused
        // between the two files, and the bar's button there is a Pause, kept (review round 1).
        const A1 = book('a1', 30), A2 = book('a2', 30), g = gatedNext('a2');
        const t = await setup({ items: { a1: A1, a2: A2 }, profile: g.profile });
        const inner = t.pm.nextTrack, told = [];
        let skip = false;
        t.pm.nextTrack = function () { return skip ? undefined : inner.apply(this, arguments); };
        await t.pm.play({ items: [A1, A2] });
        await turns();
        const el = t.el();
        t.media.advance(el, 5);
        skip = true;
        t.pm.nextTrack();
        skip = false;
        t.clock(5000);
        t.media.finish(el);
        await turns();
        const between = t.hub.item() === null && t.player.paused() === false;
        t.deps.events.on(t.player, 'pause', () => told.push('pause'));
        t.deps.events.on(t.player, 'unpause', () => told.push('unpause'));
        t.pm.playPause();
        g.release();
        await turns();
        check('a file played to its end with a move noted: not paused between the files, and the bar\'s button is a Pause, kept', between && told.join() === 'pause'
            && t.hub.item() === A2 && el.paused === true, { between, told, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused });
        done(t, 'a file\'s end with a move noted');
    }
    {
        // The next file on its way for over 15 s (a slow server): still paused, until it plays.
        const { t, g, between } = await moveBetweenFiles(movesOn[0][1]);
        const shown = t.player.paused() === true;
        t.clock(16000);
        const over = t.hub.changing() === 0, after = t.player.paused();
        g.release();
        await turns();
        check('a paused file, then Next, its file over 15 s on its way: the player stays paused until it plays', between && shown && over && after === true
            && t.player.paused() === false, { between, shown, over, after, later: t.player.paused() });
        done(t, 'paused, then Next, a slow file');
    }
    {
        // The move's item plays in another player (a song, in Jellyfin's own): paused while it loads, not once it plays.
        const A1 = book('a1', 30), S1 = song('s1'), g = gatedNext('s1');
        const t = await setup({ items: { a1: A1 }, profile: g.profile, own: true });
        await t.pm.play({ items: [A1, S1] });
        await turns();
        t.media.advance(t.el(), 5);
        t.pm.playPause();
        await turns();
        t.pm.nextTrack();
        await turns();
        const shown = t.hub.item() === null && t.own.plays.length === 0 && t.player.paused() === true;
        g.release();
        await turns();
        check('a paused file, then Next to a song in Jellyfin\'s own player: paused while the song loads, not once it plays', shown && playsSong(t, 's1')
            && t.player.paused() === false, { shown, song: t.own.plays, after: t.player.paused() });
        done(t, 'paused, then Next to a song');
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: a Stop or a Pause as a book's file comes
    // jellyfin-web 12.4 sends a Stop or a Pause to the player named, or to the current one (`playbackmanager.js` stop,
    // pause, unpause, playPause: lines 4066, 4088-4118). While a book's file is on its way to this player, none is
    // current (from idle), or Jellyfin's own player is, stopped for the book with nothing loaded (after a song: 3627,
    // until the book's start is reported, 3366). These tests hold what must stay as it is around that: where a call
    // goes when this player has nothing on its way, when Jellyfin's player still holds a song, when another device or a
    // player with a queue of its own is current, and the limits that remain.
    // who: the current player. A song being stopped is told from one that plays, as it plays on while it fades out.
    const who = t => {
        const p = t.pm.getCurrentPlayer();
        return !p ? null : p === t.player ? 'dogear' : p.id !== 'htmlaudioplayer' ? 'other' : t.own && t.own.fading ? 'jellyfin, fading out' : 'jellyfin';
    };
    const heldFile = (...ids) => (url, itemId) => (ids.includes(itemId) ? null : undefined); // those files load until media.metadata
    // The element's next play() held until the test resolves it, as an element emptied just as it became ready does
    // (Chromium): resolve() answers it, restore() gives the element its own play() back.
    const heldPlay = t => {
        const el = t.el(), real = el.play, held = { resolve: null, reject: null, restore: () => { el.play = real; } };
        el.play = () => new Promise((r, j) => { held.resolve = r; held.reject = j; });
        return held;
    };
    // This player's 'pause', 'unpause' and 'stopped' from here on.
    const ownEvents = t => {
        const list = [];
        ['pause', 'unpause', 'stopped'].forEach(type => t.deps.events.on(t.player, type, () => list.push(type)));
        return list;
    };
    // A first book, played and stopped: DogEar's player watches playbackManager from its first start on a page.
    const watched = async t => {
        await t.pm.play({ items: [book('w0', 30)] });
        await turns();
        await t.pm.stop();
        await turns();
    };
    // Another device's player (jellyfin-web's cast menu), a local one with a queue of its own, or a local one playing an
    // item of its own: what each is asked.
    const otherPlayer = (id, kind) => {
        const asked = [];
        const p = { id, name: id, isLocalPlayer: kind !== 'remote', asked, canPlayMediaType: () => false, paused: () => false, isPlaying: () => true };
        ['pause', 'unpause', 'playPause', 'stop'].forEach(name => { p[name] = () => { asked.push(name); return Promise.resolve(); }; });
        if (kind === 'queue') {
            p.getPlaylist = () => Promise.resolve([]);
        }
        if (kind === 'playing') {
            p.currentItem = () => song('v1');
        }
        return p;
    };
    // A second play begun while a book's file loads after a song: jellyfin-web 12.4 may lose it (throw or reject). It
    // comes a moment after the book's play, as on any device: the window's clock is frozen otherwise, and a play
    // settling in the same millisecond as the book's change would end that change, which no device does.
    const playLost = (t, item) => {
        t.clock(5);
        try {
            const p = t.pm.play({ items: [item] });
            if (p && p.catch) {
                p.catch(() => {});
            }
        } catch (e) { /* lost, as jellyfin-web loses it */ }
    };
    const calls = [['pause()', pm => pm.pause()], ['unpause()', pm => pm.unpause()], ['playPause()', pm => pm.playPause()]];
    for (const named of [false, true]) {
        // A book plays here: Pause, Play and play/pause, naming no player or this one, each reach it once.
        const A = book('a1', 30);
        const t = await setup({ items: { w0: book('w0', 30), a1: A } });
        await watched(t);
        await t.pm.play({ items: [A] });
        await turns();
        const events = ownEvents(t), states = [];
        for (const [, call] of calls) {
            named ? call({ pause: () => t.pm.pause(t.player), unpause: () => t.pm.unpause(t.player), playPause: () => t.pm.playPause(t.player) }) : call(t.pm);
            await turns();
            states.push(t.el().paused);
        }
        check(`a book plays here: Pause, Play and play/pause naming ${named ? 'this player' : 'none'} each reach it once`,
            states.join() === 'true,false,true' && events.join() === 'pause,unpause,pause' && who(t) === 'dogear', { states, events });
        done(t, 'pause: a book plays here');
    }
    for (const how of ['pause()', 'unpause()', 'playPause()', 'stop()']) {
        // A song plays in Jellyfin's player, nothing of this player's on its way: the call is the song's.
        const t = await setup({ items: { w0: book('w0', 30) }, own: true });
        await watched(t);
        await t.pm.play({ items: [song('s1')] });
        await turns();
        const events = ownEvents(t), before = who(t);
        if (how === 'unpause()') {
            t.pm.pause();
            await turns();
        }
        await t.pm[how.slice(0, -2)]();
        await turns();
        const jf = t.own.audio;
        const outcome = how === 'stop()' ? who(t) === null && !t.pm.currentItem(jf) : who(t) === 'jellyfin' && jf.paused() === (how !== 'unpause()');
        check(`a song plays in Jellyfin's player, nothing of DogEar's on its way: ${how} goes to it, and this player fires nothing`,
            before === 'jellyfin' && outcome && events.length === 0, { before, cur: who(t), jfPaused: jf.paused(), events });
        done(t, 'pause: a song plays');
    }
    for (const how of ['pause()', 'playPause()']) {
        // A book's file loads from idle, then a song plays in Jellyfin's player meanwhile: the book's load ends as the
        // song's start is reported (dogear-bug-loading-book-plays-with-song, see the tests of "a start elsewhere as a
        // file loads"), with nothing fired, so a Pause is the song's.
        const B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, durationOf: heldFile('b2') });
        await watched(t);
        t.pm.play({ items: [B] });
        await turns();
        const loading = t.hub.item() === B && t.el().readyState === 0 && who(t) === null;
        const events = ownEvents(t);
        await t.pm.play({ items: [song('s1')] });
        await turns();
        const songOn = playsSong(t, 's1');
        how === 'pause()' ? t.pm.pause() : t.pm.playPause();
        await turns();
        check(`a book loads from idle, a song plays meanwhile: the book's load has ended, and ${how} pauses the song`,
            loading && songOn && t.own.audio.paused() === true && t.hub.item() === null && t.el().getAttribute('src') === null
            && events.length === 0, { loading, songOn, jfPaused: t.own.audio.paused(), item: t.hub.item(), events });
        done(t, 'pause: a song while a book loads');
    }
    for (const how of ['pause()', 'playPause()']) {
        // A song ends with a book queued after it; before nextTrack runs Jellyfin's player still holds the song's
        // stream (onPlaybackStopped keeps it when an item is next, 3584-3588), so a Pause is its own: the book then plays.
        const B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true });
        await watched(t);
        await t.pm.play({ items: [song('s1'), B] });
        await turns();
        const events = ownEvents(t);
        t.own.end();
        const held = who(t) === 'jellyfin' && !!t.pm.currentItem(t.own.audio);
        how === 'pause()' ? t.pm.pause() : t.pm.playPause(t.own.audio);
        await turns(10);
        check(`a song ends with a book queued, ${how} before nextTrack: not the book's, which plays`,
            held && t.hub.item() === B && t.el().paused === false && !events.includes('pause') && reportsOf(t, 'start', 'b2').length === 1,
            { held, item: t.hub.item() && t.hub.item().Id, elPaused: t.el().paused, events });
        done(t, 'pause: a song ends with a book queued');
    }
    const others = [['another device', 'remote'], ['a local player with a queue of its own', 'queue'],
        ['a local player playing an item of its own', 'playing']];
    for (const afterSong of [false, true]) {
        for (const [what, kind] of others) {
            // A book's file loads (from idle, or after a song: Jellyfin's player is left current with nothing loaded),
            // then another player is made current: Pause, Play, play/pause and Stop are that player's, and it stays current.
            const B = book('b2', 20), other = otherPlayer(kind, kind);
            const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, durationOf: heldFile('b2') });
            t.pm.attach(other); // one of playbackManager's players
            await watched(t);
            if (afterSong) {
                await t.pm.play({ items: [song('s1')] });
                await turns();
            }
            t.pm.play({ items: [B] });
            await faded();
            const loading = t.hub.item() === B && t.el().readyState === 0 && who(t) === (afterSong ? 'jellyfin' : null);
            if (kind === 'remote') {
                t.pm.setActivePlayer(other, { id: 'remote1', deviceName: 'TV', supportedCommands: [] });
            } else {
                t.pm._currentPlayer = other; // put there by hand, as a plugin's player might be
            }
            const events = ownEvents(t);
            t.pm.pause();
            t.pm.unpause();
            t.pm.playPause();
            await t.pm.stop();
            await turns();
            check(`a book loads ${afterSong ? 'after a song' : 'from idle'}, ${what} made current: Pause, Play, play/pause and Stop go to it, and it stays current`,
                loading && other.asked.join() === 'pause,unpause,playPause,stop' && t.pm._currentPlayer === other && events.length === 0
                && t.el().getAttribute('src') !== null, { loading, asked: other.asked, events, src: t.el().getAttribute('src') });
            done(t, 'pause: another player current while a book loads');
        }
    }
    {
        // Pause, Play, play/pause and Stop naming a player that is neither current nor this one, while a book's file
        // loads after a song: each goes on as it came (to that player), and the book keeps loading.
        const B = book('b2', 20), other = otherPlayer('elsewhere', 'remote');
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, durationOf: heldFile('b2') });
        t.pm.attach(other);
        await watched(t);
        await t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.play({ items: [B] });
        await faded();
        const events = ownEvents(t), loading = t.hub.item() === B && t.el().readyState === 0;
        t.pm.pause(other);
        t.pm.unpause(other);
        t.pm.playPause(other);
        await t.pm.stop(other);
        await turns();
        check('a book loads after a song, Pause, Play, play/pause and Stop naming a third player: that player\'s, the book keeps loading',
            loading && other.asked.join() === 'pause,unpause,playPause,stop' && events.length === 0 && t.el().getAttribute('src') !== null && t.hub.item() === B,
            { loading, asked: other.asked, events });
        done(t, 'pause and stop: naming a third player while a book loads');
    }
    // Decision 5's state: a book's file loads from idle, a song plays with a queue of three, and the song moves to its
    // next one with that song's profile held, so for a moment Jellyfin's player is current holding nothing (3627 until
    // 2770). The book's load ended as the first song started (see "a start elsewhere as a file loads"), so this is that
    // player's own move with nothing of DogEar's on its way: a Stop or a Pause goes to it, and the song's queue keeps its
    // length. Also with the move older than 15 s.
    const songMove = async () => {
        const B = book('b2', 20), g = gatedProfile(item => !!item && item.Id === 's2');
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, durationOf: heldFile('b2'), profile: g.profile });
        await watched(t);
        t.pm.play({ items: [B] });
        await turns();
        const loading = t.hub.item() === B && t.el().readyState === 0 && who(t) === null;
        const events = ownEvents(t);
        await t.pm.play({ items: [song('s1'), song('s2'), song('s3')] });
        await turns();
        t.pm.nextTrack();
        await turns();
        const moving = loading && leftEmpty(t) && t.pm.playlist.length === 3;
        return { t, g, B, events, moving };
    };
    const songCalls = [['stop()', pm => pm.stop()], ['stop(current)', pm => pm.stop(pm.getCurrentPlayer())], ['pause()', pm => pm.pause()],
        ['playPause(current)', pm => pm.playPause(pm.getCurrentPlayer())]];
    for (const aged of [false, true]) {
        for (const [how, call] of songCalls) {
            const { t, g, B, events, moving } = await songMove();
            if (aged) {
                t.clock(16000);
                await turns();
            }
            await call(t.pm);
            await turns();
            const after = { cur: who(t), events: events.slice(), src: t.el().getAttribute('src') !== null, elPaused: t.el().paused, queue: t.pm.playlist.length };
            g.release();
            await turns();
            check(`a song moves to its next one after a book's load from idle ended for it${aged ? ', the move older than 15 s' : ''}: ${how} is the song's `
                + 'player\'s, the queue keeps its length, and the next song plays',
                moving && after.cur === 'jellyfin' && after.events.length === 0 && !after.src && after.queue === 3
                && t.hub.item() === null && t.own.plays.join() === 's1,s2' && who(t) === 'jellyfin' && reportsOf(t, 'start', 'b2').length === 0,
                { moving, after, ownPlays: t.own.plays, cur: who(t) });
            done(t, 'stop and pause: a song\'s move while a book loads');
        }
    }
    for (const moveBy of ['nextTrack', 'a play of another song']) {
        for (const named of [false, true]) {
            // The same from a song still playing: a move begins (Next with nothing next, or another song picked, its
            // profile held) and Stop is pressed at once. The Stop is the song's, and this player fires nothing.
            const B = book('b2', 20), g = gatedProfile(item => !!item && item.Id === 's2');
            const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, durationOf: heldFile('b2'), profile: g.profile });
            await watched(t);
            t.pm.play({ items: [B] });
            await turns();
            const events = ownEvents(t);
            await t.pm.play({ items: [song('s1')] });
            await turns();
            const songOn = playsSong(t, 's1');
            moveBy === 'nextTrack' ? t.pm.nextTrack() : t.pm.play({ items: [song('s2')] });
            // not awaited: another song's change stops the player during this Stop's fade, whose promise then never settles
            named ? t.pm.stop(t.own.audio) : t.pm.stop();
            await faded();
            check(`a book's load from idle ended for a song, then ${moveBy} and Stop ${named ? 'naming the current player' : 'naming none'} at once: the song's Stop`,
                songOn && events.length === 0 && t.el().getAttribute('src') === null && t.hub.item() === null, { songOn, events, item: t.hub.item() && t.hub.item().Id });
            g.release();
            await turns();
            done(t, 'stop: a song\'s move while a book loads');
        }
    }

    {
        // A book's file loads after a song, the book is sought (DogEar's seek, a change of stream asked of this player
        // before its element can seek) and Pause comes at once: the Pause reaches the book (see "a pause as a file
        // comes"), and the stream sought comes paused, at the place sought (dogear-bug-pause-lost-at-stream-change).
        // Play then plays it from there.
        const B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, durationOf: heldFile('b2') });
        await watched(t);
        await t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.play({ items: [B] });
        await faded();
        t.hub.seek(5 * MIN);
        t.pm.pause();
        await turns();
        t.media.metadata(t.el(), 1200);
        await turns();
        const kept = who(t) === 'dogear' && t.hub.item() === B && t.el().paused === true && t.player.paused() === true && t.hub.position() === 5 * MIN;
        t.pm.unpause();
        await turns();
        t.media.advance(t.el(), 30);
        await turns();
        check('a book loads after a song, a seek, then Pause at once: once its file comes it stays paused at the place sought; Play plays it from there',
            kept && t.el().paused === false && Math.round(t.el().currentTime) === 330,
            { kept, cur: who(t), paused: t.el().paused, time: t.el().currentTime });
        done(t, 'pause: at once after a seek of a loading book');
    }
    {
        // Decision 5's state, a Stop that goes to Jellyfin's player, then DogEar's seek: the book's load ended as the
        // first song started, so the seek finds no book and nothing of it plays once its file would have come
        // (dogear-bug-seek-after-stop-unreported: the book, sought, played along with the next song, no start
        // reported). The next song still starts in Jellyfin's player.
        let release3;
        const gate3 = new Promise(r => { release3 = r; });
        const B = book('b2', 20), g = gatedProfile(item => !!item && item.Id === 's2');
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, durationOf: heldFile('b2'),
            profile: (item, options) => (item && item.Id === 's3' ? gate3.then(() => browserProfile()) : g.profile(item, options)) });
        await watched(t);
        t.pm.play({ items: [B] });
        await turns();
        await t.pm.play({ items: [song('s1'), song('s2'), song('s3')] });
        await turns();
        t.pm.nextTrack();
        await turns();
        const events = ownEvents(t);
        await t.pm.stop();
        await turns();
        t.hub.seek(5 * MIN);
        await turns();
        g.release();
        await turns();
        t.clock(2000);
        await turns();
        check('a song\'s move after a book\'s load from idle ended for it, Stop, then DogEar\'s seek: the next song starts in Jellyfin\'s player, nothing of the book plays',
            who(t) === 'jellyfin' && t.own.plays.join() === 's1,s2' && events.length === 0 && t.hub.item() === null && t.el().getAttribute('src') === null
            && t.el().paused && reportsOf(t, 'start', 'b2').length + reportsOf(t, 'progress', 'b2').length === 0,
            { cur: who(t), ownPlays: t.own.plays, events, src: t.el().getAttribute('src') });
        release3();
        await turns();
        done(t, 'stop: a seek after a Stop during a song\'s move');
    }

    // ---------------------------------------------------------------- a start elsewhere as a file loads

    // The book picked again a second later, its file coming this time.
    const pickedAgain = async (t, B) => {
        t.clock(1000);
        const again = t.pm.play({ items: [B] });
        await faded(); // a song may play
        t.media.metadata(t.el(), 1200);
        await again;
        await turns();
    };
    for (const order of ['the song picked after the book', 'the song picked before the book, its profile held']) {
        // A book's file loads from idle (no player current), and a song starts in Jellyfin's player: the book's load
        // ends as the song's start is reported, with nothing fired and its play() left unanswered, so the two never
        // play together (dogear-bug-loading-book-plays-with-song: the book played along, its start made this player
        // current, and the song played on out of reach). Whichever was picked first: what a play started isn't taken
        // back, and Jellyfin's player, still current, isn't this script's to stop.
        const B = book('b2', 20), g = gatedProfile(item => !!item && item.Id === 's1'), told = [];
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, durationOf: heldFile('b2'), profile: g.profile });
        await watched(t);
        const started = t.hub.started;
        t.hub.started = info => { told.push(info.itemId + ' ' + info.outcome); return started && started(info); };
        const first = order.startsWith('the song picked after');
        let songPlay, bookSettled = false;
        if (!first) {
            songPlay = t.pm.play({ items: [song('s1')] });
            await turns();
        }
        t.pm.play({ items: [B] }).then(() => { bookSettled = true; }, () => { bookSettled = true; });
        await turns();
        const loading = t.hub.item() === B && t.el().readyState === 0 && who(t) === null;
        const events = ownEvents(t);
        if (first) {
            songPlay = t.pm.play({ items: [song('s1')] });
            await turns();
        }
        g.release();
        await songPlay;
        await turns();
        const jf = t.own.audio;
        const ended = { item: t.hub.item(), src: t.el().getAttribute('src'), elPaused: t.el().paused, held: t.player.streamInfo || null, told: told.slice(),
            changing: !!t.hub.changing(), fired: events.length };
        t.clock(2000);
        await turns();
        check(`a book loads from idle, a song starts in Jellyfin's player (${order}): the book's load ends, unanswered, and the song alone plays`,
            loading && ended.item === null && ended.src === null && ended.elPaused && ended.held === null && ended.told.join() === 'b2 interrupted' && !ended.changing
            && events.length === 0 && !bookSettled && who(t) === 'jellyfin' && t.pm.currentItem(jf).Id === 's1' && !jf.paused()
            && reportsOf(t, 'start', 'b2').length === 0 && reportsOf(t, 'stopped', 'b2').length === 0 && t.pm.playlist.length === 1,
            { loading, ended, events, bookSettled, cur: who(t), reports: t.pm.reports.map(r => r.kind + ' ' + r.ItemId), queue: t.pm.playlist.length });
        // Stop is the song's, and the book picked again plays here
        await t.pm.stop();
        await turns();
        const stopped = who(t) === null && !t.pm.currentItem(jf);
        await pickedAgain(t, B);
        check(`a book's load ended for a song (${order}): Stop stops the song, and the book picked again plays`,
            stopped && who(t) === 'dogear' && t.hub.item() === B && t.el().paused === false && reportsOf(t, 'start', 'b2').length === 1,
            { stopped, cur: who(t), elPaused: t.el().paused });
        done(t, 'a start elsewhere as a file loads');
    }
    {
        // The song starts before the book's play() arrives (a book waits for the server's PlaybackInfo and a song doesn't,
        // so a song picked just after a book often starts first): the play() finds Jellyfin's player current and holding
        // the song, and isn't played or answered (review round 1: the file loaded and played over the song).
        const B = book('b2', 20), g = gatedProfile(item => !!item && item.Id === 'b2');
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, profile: g.profile });
        await watched(t);
        let settled = false;
        t.pm.play({ items: [B] }).then(() => { settled = true; }, () => { settled = true; });
        await turns();
        const events = ownEvents(t), waiting = t.hub.item() === null && who(t) === null;
        await t.pm.play({ items: [song('s1')] });
        await turns();
        g.release();
        await turns(10);
        t.clock(2000);
        await turns();
        const jf = t.own.audio;
        check('a book picked from idle, a song picked after it starts first, then the book\'s play() arrives: not played, the song alone plays',
            waiting && t.hub.item() === null && t.el().getAttribute('src') === null && !settled && events.length === 0 && !t.hub.changing()
            && who(t) === 'jellyfin' && t.pm.currentItem(jf).Id === 's1' && !jf.paused() && reportsOf(t, 'start', 'b2').length === 0,
            { waiting, item: t.hub.item() && t.hub.item().Id, settled, events, changing: !!t.hub.changing(), cur: who(t) });
        done(t, 'a start elsewhere: before the book\'s play() arrives');
    }
    {
        // The song picked before jellyfin-web asks the book's profile (the latest move is the song's by then): the
        // book's own play, not the song's, is the one that ends as the book gives way, so no change of item stays
        // under way (review round 2: the song's move was ended, and the book's play stayed under way for 15 s).
        const B = book('b2', 20), g = gatedProfile(item => !!item && item.Id === 'b2'), told = [];
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, profile: g.profile });
        await watched(t);
        t.hub.started = info => { told.push(info.itemId + ' ' + info.outcome); };
        t.pm.play({ items: [B] });
        const songPlay = t.pm.play({ items: [song('s1')] });
        await songPlay;
        await turns();
        const songOn = who(t) === 'jellyfin' && t.hub.item() === null;
        g.release();
        await turns(10);
        check('a book and at once a song picked from idle, the song starts first: the book\'s play() isn\'t played, and no change stays under way',
            songOn && t.hub.item() === null && who(t) === 'jellyfin' && !t.hub.changing() && told.join() === '' // an older start's isn't DogEar's watched one
            && reportsOf(t, 'start', 'b2').length === 0, { songOn, cur: who(t), changing: !!t.hub.changing(), told });
        done(t, 'a start elsewhere: the song picked before the book\'s profile');
    }
    {
        // A limit, pinned: a song picked first, still waiting as a book picked after it plays. The song's start,
        // reported later for Jellyfin's player, leaves both playing: that player isn't this script's to stop, and the
        // book, the newer, plays on (dogear-bug-song-then-book-both-play; wcf-bug-older-song-over-marked-play).
        const B = book('b2', 20), g = gatedProfile(item => !!item && item.Id === 's1');
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, profile: g.profile });
        await watched(t);
        const songPlay = t.pm.play({ items: [song('s1')] });
        await turns();
        await t.pm.play({ items: [B] });
        await turns();
        const plays = who(t) === 'dogear' && t.hub.item() === B && !t.el().paused;
        g.release();
        await songPlay;
        await turns(20);
        check('a book plays, then an older song\'s start is reported for Jellyfin\'s player: the book plays on, its stream kept',
            plays && t.hub.item() === B && !t.el().paused && t.player.streamInfo && t.player.streamInfo.item === B && reportsOf(t, 'start', 'b2').length === 1
            && reportsOf(t, 'stopped', 'b2').length === 0 && reportsOf(t, 'start', 's1').length === 1,
            { plays, item: t.hub.item() && t.hub.item().Id, cur: who(t), reports: t.pm.reports.map(r => r.kind + ' ' + r.ItemId) });
        done(t, 'the newest start wins: an older song over a playing book');
    }
    for (const how of ['plays', 'fails']) {
        // A book's file loads from idle, and a song is picked that waits for the server past its stop, which stops
        // nothing with no player current (3366, 3617). Once the book's file is ready, or fails, the song is the newer
        // play: the book isn't started, or both would play (dogear-bug-older-book-over-newer-song).
        const B = book('b2', 20), g = gatedProfile(item => !!item && item.Id === 's1'), told = [];
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, durationOf: heldFile('b2'), profile: g.profile });
        await watched(t);
        t.hub.started = info => { told.push(info.itemId + ' ' + info.outcome); };
        t.pm.play({ items: [B] });
        await turns();
        const loading = t.hub.item() === B && who(t) === null;
        const songPlay = t.pm.play({ items: [song('s1')] });
        await turns();
        how === 'plays' ? t.media.metadata(t.el(), 1200) : t.media.fail(t.el(), 4);
        await turns(20);
        const given = t.hub.item() === null && t.el().paused && t.el().getAttribute('src') === null && who(t) === null
            && told.join() === 'b2 passed over' && logged(t, 'a newer start since: not played').length === 1;
        g.release();
        await songPlay;
        t.clock(2000);
        await turns(20);
        check(`a book loads from idle, a song picked then is slower, and the book's file ${how}: the book isn't started, and the song plays`,
            loading && given && playsSong(t, 's1') && t.hub.item() === null && !t.hub.changing()
            && t.pm.reports.filter(r => r.ItemId === 'b2').length === 0,
            { loading, given, cur: who(t), told, changing: !!t.hub.changing(), reports: t.pm.reports.map(r => r.kind + ' ' + r.ItemId) });
        done(t, 'the newest start wins: a slow song picked as a book loads, whose file ' + how);
    }
    {
        // The same with the song's play over before the book's file is ready (its checks refused it): the book plays.
        const B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, durationOf: heldFile('b2') });
        await watched(t);
        t.pm.play({ items: [B] });
        await turns();
        await t.pm.play({ ids: [] }).catch(() => {});
        await turns();
        t.media.metadata(t.el(), 1200);
        await turns(20);
        check('a book loads from idle, a play asked then is over with nothing started: the book plays',
            t.hub.item() === B && !t.el().paused && who(t) === 'dogear' && reportsOf(t, 'start', 'b2').length === 1,
            { item: t.hub.item() && t.hub.item().Id, cur: who(t), reports: t.pm.reports.map(r => r.kind + ' ' + r.ItemId) });
        done(t, 'the newest start wins: a play that started nothing as a book loads');
    }
    {
        // A book plays, another loads, and a song is picked that hasn't come to its stop: this player is current, so
        // the song's stop will end the book, which plays until then.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, own: true, durationOf: heldFile('b2') });
        await t.pm.play({ items: [A] });
        await turns();
        t.pm.play({ items: [B] });
        await turns();
        t.pm.hold('precheck');
        const songPlay = t.pm.play({ items: [song('s1')] });
        await turns();
        t.media.metadata(t.el(), 1200);
        await turns(20);
        const plays = t.hub.item() === B && !t.el().paused && who(t) === 'dogear';
        t.pm.unhold('precheck');
        t.pm.release('precheck');
        await songPlay;
        t.clock(2000);
        await turns(20);
        check('a book plays, another loads, a song picked then hasn\'t come to its stop: the book plays until the song stops it',
            plays && playsSong(t, 's1') && t.hub.item() === null && t.pm.failedPlays.length === 0 && reportsOf(t, 'stopped', 'b2').length === 1,
            { plays, cur: who(t), failed: t.pm.failedPlays, reports: t.pm.reports.map(r => r.kind + ' ' + r.ItemId) });
        done(t, 'the newest start wins: a song picked as another book loads');
    }
    for (const twice of [false, true]) {
        // Another book picked by its id (a card on Jellyfin's pages), also by a double tap: it is no pick for another player once its start asks
        // for this player's profile, so the first one plays until the second one's file replaces it.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), a1: A, b2: B }, own: true, durationOf: heldFile('a1'), pm: { library: { b2: B } } });
        await watched(t);
        t.pm.play({ items: [A] });
        await turns();
        t.pm.hold('playbackInfo');
        t.pm.play({ ids: ['b2'], serverId: 'srv1' });
        await turns(20);
        if (twice) {
            t.pm.play({ ids: ['b2'], serverId: 'srv1' });
            await turns(20);
        }
        t.media.metadata(t.el(), 1800);
        await turns(20);
        const plays = t.hub.item() === A && !t.el().paused;
        t.pm.unhold('playbackInfo');
        t.pm.release('playbackInfo');
        await turns(30);
        if (twice) {
            t.pm.release('playbackInfo'); // the second tap's
            await turns(30);
        }
        check(`a book loads from idle, another picked by its id${twice ? ' twice' : ''} is slower: the first plays until the second's file comes`,
            plays && t.hub.item() && t.hub.item().Id === 'b2' && !t.el().paused && who(t) === 'dogear',
            { plays, item: t.hub.item() && t.hub.item().Id, cur: who(t), failed: t.pm.failedPlays, logs: t.rec.logs.map(l => l.event).filter(e => /not played|let go/.test(e)) });
        done(t, 'the newest start wins: a book picked by its id as another loads' + (twice ? ', twice' : ''));
    }
    for (const between of ['a book picked between them asks for its profile', 'an older play is cancelled']) {
        // A slow song picked as a book loads is told by itself, not as the latest move (filesAsked's notes are): what
        // another play does while the song is on its way doesn't make it one for this player.
        const A = book('a1', 30), B = book('b2', 20), other = /^a book/.test(between);
        const t = await setup({ items: { w0: book('w0', 30), a1: A, b2: B }, own: true, durationOf: heldFile('a1') });
        await watched(t);
        t.pm.play({ items: [A] });
        await turns();
        t.pm.hold('playbackInfo');
        if (other) {
            t.pm.hold('precheck');
            t.pm.play({ items: [B] });
            await turns();
            t.pm.unhold('precheck');
        }
        t.pm.play({ items: [song('s1')] });
        await turns();
        other ? t.pm.release('precheck') : t.deps.events.trigger(t.pm, 'playbackcancelled');
        await turns();
        t.media.metadata(t.el(), 1800);
        await turns(20);
        const given = t.hub.item() === null && who(t) === null && t.el().paused;
        t.pm.unhold('playbackInfo');
        t.pm.release('playbackInfo');
        t.clock(2000);
        await turns(20);
        check(`a book loads from idle, a slow song is picked, and ${between}: the book isn't started, and the song plays alone`,
            given && playsSong(t, 's1') && t.hub.item() === null, { given, cur: who(t), item: t.hub.item() && t.hub.item().Id });
        done(t, 'the newest start wins: a slow song, and ' + between);
    }
    {
        // Two books picked one after the other while a third plays, the second before jellyfin-web stops the one
        // playing for the first: left current with nothing loaded, this player would have the second play throw
        // (onPlaybackChanging, 12.4 line 3617) and the first, the older, play. It is let go at that stop, so the
        // second plays, and the first one's file, coming, isn't played.
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20);
        const t = await setup({ items: { a1: A, b2: B, c3: C } });
        await t.pm.play({ items: [A] });
        await turns();
        t.pm.play({ items: [B] });
        t.pm.play({ items: [C] });
        await turns(20);
        check('two books picked at once while another plays: the player is let go at its stop, the newer one plays, and the older isn\'t played',
            t.hub.item() === C && !t.el().paused && t.pm.getCurrentPlayer() === t.player && t.pm.failedPlays.length === 0
            && reportsOf(t, 'start', 'b2').length === 0 && reportsOf(t, 'start', 'c3').length === 1 && reportsOf(t, 'stopped', 'a1').length === 1
            && logged(t, 'a newer start since: not played').length === 1 && logged(t, 'let go of the leftover player').length === 1,
            { item: t.hub.item() && t.hub.item().Id, failed: t.pm.failedPlays.length, starts: reportsOf(t, 'start').map(r => r.ItemId),
                logs: t.rec.logs.map(l => l.event).filter(e => /not played|let go/.test(e)) });
        done(t, 'the newest start wins: two picks as another book plays');
    }
    {
        // After a song, a book picked, then another before the first one's file comes: Jellyfin's player, stopped for
        // the first and left current with nothing loaded, would have the second play throw (12.4 line 3617) once the
        // first one's file, the older, is left unplayed. It is let go then, and the second book plays.
        const B = book('b2', 20), C = book('c3', 20);
        const t = await setup({ items: { w0: book('w0', 30), b2: B, c3: C }, own: true });
        await watched(t);
        await t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.hold('playbackInfo');
        t.pm.play({ items: [B] });
        await faded();
        await turns();
        const left = who(t) === 'jellyfin' && !t.pm.currentItem(t.own.audio);
        t.pm.hold('precheck');
        t.pm.play({ items: [C] });
        await turns();
        t.pm.release('playbackInfo');
        await turns(10);
        const lost = t.hub.item() === null && who(t) === null && logged(t, 'a newer start since: not played').length === 1;
        t.pm.unhold('precheck');
        t.pm.release('precheck');
        await turns(10);
        t.pm.unhold('playbackInfo');
        t.pm.release('playbackInfo');
        await turns(20);
        check('a book picked after a song, then another before its file comes: Jellyfin\'s player left empty is let go, and the newer book plays',
            left && lost && t.hub.item() === C && !t.el().paused && who(t) === 'dogear' && t.pm.failedPlays.length === 0
            && reportsOf(t, 'start', 'b2').length === 0 && reportsOf(t, 'start', 'c3').length === 1,
            { left, lost, item: t.hub.item() && t.hub.item().Id, cur: who(t), failed: t.pm.failedPlays.length, starts: reportsOf(t, 'start').map(r => r.ItemId),
                logs: t.rec.logs.map(l => l.event).filter(e => /not played|let go/.test(e)) });
        done(t, 'the newest start wins: two books after a song');
    }
    {
        // An older play that comes to its stop only once the newer book plays (it fetches its items first) stops that
        // book: its own file is then played, or nothing would play (what played no longer does).
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), a1: A, b2: B } });
        await watched(t);
        t.pm.hold('precheck');
        t.pm.play({ items: [A] });
        await turns();
        t.pm.unhold('precheck');
        await t.pm.play({ items: [B] });
        await turns();
        t.media.advance(t.el(), 60);
        const plays = t.hub.item() === B && !t.el().paused && t.pm.getCurrentPlayer() === t.player;
        t.pm.release('precheck');
        await turns(40);
        check('a book plays, then an older play stops it for its own file: that file plays',
            plays && t.hub.item() === A && !t.el().paused && t.pm.getCurrentPlayer() === t.player && reportsOf(t, 'start', 'a1').length === 1
            && reportsOf(t, 'stopped', 'b2').length === 1 && logged(t, 'a newer start since: not played').length === 0 && t.pm.failedPlays.length === 0,
            { plays, item: t.hub.item() && t.hub.item().Id, failed: t.pm.failedPlays.length,
                reports: t.pm.reports.map(r => r.kind + ' ' + r.ItemId), logs: t.rec.logs.map(l => l.event).filter(e => /not played|let go/.test(e)) });
        done(t, 'the newest start wins: an older play stops the newer book');
    }
    {
        // A theme song (themeMediaPlayer's play, the only one with enableRemotePlayers false) is no pick of the
        // listener's: asked after a book that still loads (a page opened meanwhile), it is no newer play, and the
        // book's file, coming before the theme starts, plays.
        const B = book('b2', 20), g = gatedProfile(item => !!item && item.Id === 's1');
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, profile: g.profile });
        await watched(t);
        t.pm.hold('playbackInfo');
        t.pm.play({ items: [B] });
        await turns();
        t.pm.play({ items: [song('s1')], fullscreen: false, enableRemotePlayers: false });
        await turns();
        t.pm.unhold('playbackInfo');
        t.pm.release('playbackInfo');
        await turns(20);
        check('a book picked from idle, a theme song asked before its file comes: the file is played',
            who(t) === 'dogear' && t.hub.item() === B && !t.el().paused && reportsOf(t, 'start', 'b2').length === 1
            && logged(t, 'a newer start since: not played').length === 0,
            { cur: who(t), item: t.hub.item() && t.hub.item().Id, reports: t.pm.reports.map(r => r.kind + ' ' + r.ItemId) });
        done(t, 'the newest start wins: a theme song after a book');
    }
    {
        // A song picked as the book's next file loads: this player, current with nothing loaded for the queue's own
        // move (no numbered play's), isn't let go for the pick, or the song would start in Jellyfin's player and the
        // next file here, both playing. The pick throws in jellyfin-web (12.4 line 3617), as with no plugin.
        const A = book('a1', 30), A2 = book('a2', 30);
        const t = await setup({ items: { a1: A, a2: A2 }, own: true });
        await t.pm.play({ items: [A, A2] });
        await turns();
        t.pm.hold('playbackInfo');
        t.pm.nextTrack();
        await turns();
        const between = who(t) === 'dogear' && t.hub.item() === null;
        t.pm.play({ items: [song('s1')] }).catch(() => {});
        await turns();
        t.pm.unhold('playbackInfo');
        t.pm.release('playbackInfo');
        await turns(20);
        check('a song picked as the book\'s next file loads: the player isn\'t let go, and the next file alone plays',
            between && who(t) === 'dogear' && t.hub.item() === A2 && !t.el().paused && reportsOf(t, 'start', 's1').length === 0
            && !t.pm.currentItem(t.own.audio) && logged(t, 'let go of the leftover player').length === 0,
            { between, cur: who(t), item: t.hub.item() && t.hub.item().Id, starts: reportsOf(t, 'start').map(r => r.ItemId),
                logs: t.rec.logs.map(l => l.event).filter(e => /not played|let go/.test(e)) });
        done(t, 'the newest start wins: a song picked as the next file loads');
    }
    {
        // An older book's play that comes to its stop only once a newer song plays in Jellyfin's player stops the
        // song: its file is then played, or nothing would play.
        const B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true });
        await watched(t);
        t.pm.hold('precheck');
        t.pm.play({ items: [B] });
        await turns();
        t.pm.unhold('precheck');
        await t.pm.play({ items: [song('s1')] });
        await turns();
        const songOn = playsSong(t, 's1');
        t.pm.release('precheck');
        await turns();
        await faded();
        await turns(40);
        check('a book picked, then a song that plays before the book\'s play stops it: the book\'s file plays',
            songOn && who(t) === 'dogear' && t.hub.item() === B && !t.el().paused && reportsOf(t, 'stopped', 's1').length === 1
            && reportsOf(t, 'start', 'b2').length === 1 && logged(t, 'a newer start since: not played').length === 0,
            { songOn, cur: who(t), item: t.hub.item() && t.hub.item().Id, reports: t.pm.reports.map(r => r.kind + ' ' + r.ItemId),
                logs: t.rec.logs.map(l => l.event).filter(e => /not played|let go/.test(e)) });
        done(t, 'the newest start wins: an older book stops the newer song');
    }
    {
        // This player, let go at its stop for an older play, with the newer play then given up on (its PlaybackInfo
        // fails: cancelPlayback, 12.4 line 2419, announces no player change): the change is announced here, or the
        // now-playing bar and Android's notification would stay on the book stopped.
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20), gone = [];
        const t = await setup({ items: { a1: A, b2: B, c3: C } });
        await t.pm.play({ items: [A] });
        await turns();
        t.deps.events.on(t.pm, 'playerchange', (e, now, target, was) => { gone.push((now ? 'a player' : 'none') + (was === t.player ? ' after dogear' : '')); });
        t.pm.hold('precheck');
        t.pm.play({ items: [B] });
        t.pm.play({ items: [C] }).catch(() => {});
        await turns();
        t.pm.hold('playbackInfo');
        t.pm.unhold('precheck');
        t.pm.release('precheck');
        await turns(10);
        const letGo = logged(t, 'let go of the leftover player').length === 1 && t.pm.getCurrentPlayer() !== t.player;
        t.pm.release('precheck');
        await turns(10);
        t.pm.release('playbackInfo');
        await turns(10);
        const before = gone.length;
        t.pm.release('playbackInfo', new Error('no PlaybackInfo'));
        await turns(20);
        check('two books picked as another plays, the newer one\'s PlaybackInfo fails: the player let go for it is announced gone',
            letGo && before === 0 && gone.join() === 'none after dogear' && t.hub.item() === null && reportsOf(t, 'start', 'b2').length === 0
            && logged(t, 'player change announced after a cancelled play').length === 1,
            { letGo, before, gone, item: t.hub.item() && t.hub.item().Id, logs: t.rec.logs.map(l => l.event).filter(e => /not played|let go|announced/.test(e)) });
        done(t, 'the newest start wins: the newer play fails after the player was let go');
    }
    {
        // A Stop of the newer book doesn't make room for an older pick still on its way: its file, coming after, isn't
        // played (only a stop for a numbered play's item means that play takes over what played).
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), a1: A, b2: B } });
        await watched(t);
        t.pm.hold('precheck');
        t.pm.play({ items: [A] });
        await turns();
        t.pm.unhold('precheck');
        await t.pm.play({ items: [B] });
        await turns();
        const plays = t.hub.item() === B && !t.el().paused;
        await t.pm.stop();
        await turns();
        const stopped = t.hub.item() === null;
        t.pm.release('precheck');
        await turns(40);
        check('a book plays, Stop, then an older pick\'s file comes: it isn\'t played',
            plays && stopped && t.hub.item() === null && reportsOf(t, 'start', 'a1').length === 0 && logged(t, 'a newer start since: not played').length === 1,
            { plays, stopped, item: t.hub.item() && t.hub.item().Id, starts: reportsOf(t, 'start').map(r => r.ItemId),
                logs: t.rec.logs.map(l => l.event).filter(e => /not played|let go/.test(e)) });
        done(t, 'the newest start wins: a Stop, then an older pick\'s file');
    }
    {
        // Nor does the queue's own move to the newer book's next file: an older pick's file, coming after it, isn't
        // played over that file.
        const A = book('a1', 30), B = book('b2', 20), B3 = book('b3', 20);
        const t = await setup({ items: { w0: book('w0', 30), a1: A, b2: B, b3: B3 } });
        await watched(t);
        t.pm.hold('playbackInfo');
        t.pm.play({ items: [A] });
        await turns();
        t.pm.unhold('playbackInfo');
        await t.pm.play({ items: [B, B3] });
        await turns();
        t.pm.nextTrack();
        await turns(40);
        const next = t.hub.item() === B3 && !t.el().paused;
        t.pm.release('playbackInfo');
        await turns(40);
        check('a book plays, Next, then an older pick\'s file comes: it isn\'t played over the next file',
            next && t.hub.item() === B3 && !t.el().paused && reportsOf(t, 'start', 'a1').length === 0 && reportsOf(t, 'stopped', 'b3').length === 0
            && logged(t, 'a newer start since: not played').length === 1,
            { next, item: t.hub.item() && t.hub.item().Id, starts: reportsOf(t, 'start').map(r => r.ItemId),
                logs: t.rec.logs.map(l => l.event).filter(e => /not played|let go/.test(e)) });
        done(t, 'the newest start wins: Next, then an older pick\'s file');
    }
    {
        // A limit, pinned: a file handed to a play that named a folder, an album or a playlist doesn't name it, and
        // is of no play known. It is played, as with no numbers, even as the older. The fake's library answers the
        // folder's id with the file.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), a1: A, b2: B }, pm: { library: { fo1: A } } });
        await watched(t);
        t.pm.hold('playbackInfo');
        t.pm.play({ ids: ['fo1'], serverId: 'srv1' });
        await turns();
        t.pm.unhold('playbackInfo');
        await t.pm.play({ items: [B] });
        await turns();
        const plays = t.hub.item() === B && !t.el().paused;
        t.pm.release('playbackInfo');
        await turns(40);
        check('a folder picked, then a book that plays first: the folder\'s file, of no play known, is played (a limit)',
            plays && t.hub.item() && t.hub.item().Id === 'a1' && !t.el().paused && logged(t, 'a newer start since: not played').length === 0,
            { plays, item: t.hub.item() && t.hub.item().Id, starts: reportsOf(t, 'start').map(r => r.ItemId) });
        done(t, 'the newest start wins: a folder\'s file is of no play known');
    }
    {
        // Limits, pinned: a theme song is Jellyfin's player's, and what it started or stopped isn't taken back. One
        // that starts as a book's file loads ends the load, as any player's start does...
        const B = book('b2', 20), told = [];
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, durationOf: heldFile('b2') });
        await watched(t);
        t.hub.started = info => { told.push(info.itemId + ' ' + info.outcome); };
        t.pm.play({ items: [B] });
        await turns();
        const loading = t.hub.item() === B && who(t) === null;
        await t.pm.play({ items: [song('s1')], fullscreen: false, enableRemotePlayers: false });
        await turns();
        t.clock(2000);
        await turns(20);
        check('a book loads from idle, a theme song starts: the book\'s load ends, DogEar is told, and the theme plays on (a limit)',
            loading && t.hub.item() === null && playsSong(t, 's1') && told.join() === 'b2 interrupted' && reportsOf(t, 'start', 'b2').length === 0
            && logged(t, 'another player started as the file loaded: not played').length === 1,
            { loading, item: t.hub.item() && t.hub.item().Id, cur: who(t), told, starts: reportsOf(t, 'start').map(r => r.ItemId) });
        done(t, 'the newest start wins: a theme song starts as a book loads');
    }
    {
        // ... and one asked as a book loads, whose play comes to its stop only once the book plays, stops the book.
        const B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true });
        await watched(t);
        t.pm.hold('playbackInfo');
        t.pm.play({ items: [B] });
        await turns();
        t.pm.hold('precheck');
        t.pm.play({ items: [song('s1')], fullscreen: false, enableRemotePlayers: false });
        await turns();
        t.pm.unhold('playbackInfo');
        t.pm.release('playbackInfo');
        await turns(20);
        const bookOn = who(t) === 'dogear' && t.hub.item() === B && !t.el().paused;
        t.pm.unhold('precheck');
        t.pm.release('precheck');
        await turns(20);
        await faded();
        await turns(40);
        check('a book plays, then a theme song asked as it loaded comes to its stop: the book is stopped for it (a limit)',
            bookOn && t.hub.item() === null && playsSong(t, 's1') && reportsOf(t, 'stopped', 'b2').length === 1,
            { bookOn, item: t.hub.item() && t.hub.item().Id, cur: who(t), stops: reportsOf(t, 'stopped').map(r => r.ItemId) });
        done(t, 'the newest start wins: a theme song stops the book it was asked before');
    }
    {
        // This player, let go at its stop for an older play, then a Stop before either file comes: with no player
        // current, jellyfin-web's stop would find nobody, and the bar and the notification would stay on the book
        // stopped. The Stop goes to this player, whose stop is reported with nothing next (the bar hides at that, as
        // after a let-go for another player's item), and neither file is played.
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20), stops = [];
        const t = await setup({ items: { a1: A, b2: B, c3: C } });
        await t.pm.play({ items: [A] });
        await turns();
        t.deps.events.on(t.pm, 'playbackstop', (e, info) => { stops.push(info && info.nextItem ? 'next' : 'end'); });
        t.pm.hold('precheck');
        t.pm.play({ items: [B] });
        t.pm.play({ items: [C] }).catch(() => {});
        await turns();
        t.pm.hold('playbackInfo');
        t.pm.unhold('precheck');
        t.pm.release('precheck');
        await turns(10);
        const letGo = logged(t, 'let go of the leftover player').length === 1 && t.pm.getCurrentPlayer() !== t.player;
        t.pm.release('precheck');
        await turns(10);
        await t.pm.stop();
        await turns(10);
        t.pm.unhold('playbackInfo');
        while (t.pm.held('playbackInfo')) {
            t.pm.release('playbackInfo');
            await turns(10);
        }
        await turns(20);
        check('two books picked as another plays, then Stop before either file comes: the stop is reported, and nothing plays',
            letGo && stops.join() === 'next,end' && t.hub.item() === null
            && reportsOf(t, 'start', 'b2').length === 0 && reportsOf(t, 'start', 'c3').length === 0,
            { letGo, stops, item: t.hub.item() && t.hub.item().Id, starts: reportsOf(t, 'start').map(r => r.ItemId),
                logs: t.rec.logs.map(l => l.event).filter(e => /not played|let go|announced/.test(e)) });
        done(t, 'the newest start wins: a Stop after the player was let go');
    }
    {
        // Two starts of DogEar's for one file (two chapters picked quickly in a one-file book): the older one's
        // play(), not played, doesn't end the note that the file is coming, which is the newer one's. A Pause
        // pressed before that one's play() comes is still the file's, and it comes paused.
        const B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), b2: B } });
        await watched(t);
        t.pm.hold('playbackInfo');
        t.pm.play({ items: [B], aspectRatio: 'dogear-1-1', startPositionTicks: MIN });
        await turns();
        t.pm.play({ items: [B], aspectRatio: 'dogear-2-2', startPositionTicks: 5 * MIN });
        await turns();
        t.pm.release('playbackInfo');
        await turns(10);
        const lost = logged(t, 'a newer start since: not played').length === 1 && t.hub.item() === null;
        t.pm.pause();
        await turns();
        t.pm.unhold('playbackInfo');
        t.pm.release('playbackInfo');
        await turns(20);
        check('two starts of one file, the older one\'s play() not played, then Pause before the newer one\'s comes: it comes paused',
            lost && t.hub.item() === B && t.el().paused && near(t.el().currentTime, 300, 2),
            { lost, item: t.hub.item() && t.hub.item().Id, paused: t.el().paused, at: t.el().currentTime });
        done(t, 'the newest start wins: a Pause between two starts of one file');
    }
    {
        // A song names its album (jellyfin-server 12.4 DtoService.cs lines 1310-1315): the start of an album's first
        // song in Jellyfin's player is the album's play's, the newer, having reached a player. An older book's file,
        // coming once that player holds nothing (between two songs; here as the song ends), isn't played.
        const A = book('a1', 30), S = Object.assign(song('s1'), { AlbumId: 'al1' });
        const t = await setup({ items: { w0: book('w0', 30), a1: A }, own: true, pm: { library: { al1: S } } });
        await watched(t);
        t.pm.hold('playbackInfo');
        t.pm.play({ items: [A] });
        await turns();
        t.pm.unhold('playbackInfo');
        await t.pm.play({ ids: ['al1'], serverId: 'srv1' });
        await turns();
        const songOn = playsSong(t, 's1');
        t.own.end();
        await turns(10);
        t.pm.release('playbackInfo');
        await turns(20);
        check('a book picked, then an album whose song plays in Jellyfin\'s player and ends, then the book\'s file comes: it isn\'t played',
            songOn && t.hub.item() === null && reportsOf(t, 'start', 'a1').length === 0 && logged(t, 'a newer start since: not played').length === 1,
            { songOn, item: t.hub.item() && t.hub.item().Id, starts: reportsOf(t, 'start').map(r => r.ItemId),
                logs: t.rec.logs.map(l => l.event).filter(e => /not played|let go/.test(e)) });
        done(t, 'the newest start wins: an album of songs after a book');
    }
    {
        // A file of no play known (asked over 15 s before), refused as another player plays: the note that it is
        // coming, its own play's, ends with it. Left, a Pause with nothing playing would be taken for that file's.
        const B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true });
        await watched(t);
        t.pm.hold('playbackInfo');
        t.pm.play({ items: [B] });
        await turns();
        t.pm.unhold('playbackInfo');
        t.clock(16000);
        await turns();
        await t.pm.play({ items: [song('s1')] });
        await turns();
        const songOn = playsSong(t, 's1');
        t.pm.release('playbackInfo');
        await turns(20);
        const refused = logged(t, 'another player plays as the file comes: not played').length === 1;
        t.own.end();
        await turns(10);
        t.clock(16000);
        await turns();
        t.pm.pause();
        await turns();
        check('a book asked long ago is refused as a song plays: its file is no longer noted as coming, and a Pause later isn\'t kept for it',
            songOn && refused && t.hub.item() === null && !t.hub.changing() && t.player.paused() === false,
            { songOn, refused, item: t.hub.item() && t.hub.item().Id, changing: !!t.hub.changing(), paused: t.player.paused() });
        done(t, 'the newest start wins: a refused file of no play known');
    }
    {
        // A folder's file (of no play known) loads from idle, the folder is picked again, and a song's start ends the
        // first load: the note that the file is coming is the second start's, and stays. A Pause pressed once the
        // song has ended is the file's, which comes paused.
        const A = book('a1', 30);
        const t = await setup({ items: { w0: book('w0', 30), a1: A }, own: true, durationOf: heldFile('a1'), pm: { library: { fo1: A } } });
        await watched(t);
        t.pm.play({ ids: ['fo1'], serverId: 'srv1' });
        await turns();
        const loading = !!t.hub.item() && t.hub.item().Id === 'a1' && who(t) === null;
        t.pm.hold('precheck');
        t.pm.play({ items: [song('s1')] }).catch(() => {});
        await turns();
        t.pm.unhold('precheck');
        t.pm.hold('playbackInfo');
        t.pm.play({ ids: ['fo1'], serverId: 'srv1' });
        await turns();
        t.pm.unhold('playbackInfo');
        t.pm.release('precheck');
        await turns(20);
        const songOn = playsSong(t, 's1'), gave = logged(t, 'another player started as the file loaded: not played').length;
        t.own.end();
        await turns(10);
        t.pm.pause();
        await turns();
        const pausedBefore = t.player.paused();
        t.pm.release('playbackInfo');
        await turns(20);
        t.media.metadata(t.el(), 1800);
        await turns(20);
        check('a folder\'s file loads, the folder is picked again, a song\'s start ends the first load: a Pause is kept for the second start',
            loading && songOn && gave === 1 && pausedBefore && t.hub.item() && t.hub.item().Id === 'a1' && t.el().paused,
            { loading, songOn, gave, pausedBefore, item: t.hub.item() && t.hub.item().Id, elPaused: t.el().paused });
        done(t, 'the newest start wins: a second start of a file whose first load gave way');
    }
    {
        // A folder picked twice (both files of no play known), the first file refused as a song plays: one of the
        // two starts that asked for the file has come, and the file is still coming for the other.
        const A = book('a1', 30);
        const t = await setup({ items: { w0: book('w0', 30), a1: A }, own: true, pm: { library: { fo1: A } } });
        await watched(t);
        t.pm.hold('playbackInfo');
        t.pm.play({ ids: ['fo1'], serverId: 'srv1' });
        await turns();
        t.pm.play({ ids: ['fo1'], serverId: 'srv1' });
        await turns();
        t.pm.unhold('playbackInfo');
        await t.pm.play({ items: [song('s1')] });
        await turns();
        const songOn = playsSong(t, 's1');
        t.pm.release('playbackInfo');
        await turns(20);
        const refused = logged(t, 'another player plays as the file comes: not played').length;
        t.own.end();
        await turns(10);
        t.pm.pause();
        await turns();
        const pausedBefore = t.player.paused();
        t.pm.release('playbackInfo');
        await turns(40);
        check('a folder picked twice, the first file refused as a song plays: a Pause is kept for the second',
            songOn && refused === 1 && pausedBefore && t.hub.item() && t.hub.item().Id === 'a1' && t.el().paused,
            { songOn, refused, pausedBefore, item: t.hub.item() && t.hub.item().Id, elPaused: t.el().paused });
        done(t, 'the newest start wins: a file asked for twice, the first refused');
    }
    for (const how of ['its item given', 'its id given']) {
        // An e-book or photos opened after a book's pick are handed to their own player, and nothing is stopped for
        // them (playOther, `playbackmanager.js` 12.4 lines 2343 and 2290-2298): no play the book's file loses to. The
        // fake has no such player: the play is held, and its options given the items as playOther gives them.
        const B = book('b2', 20), E = { Id: 'e1', Name: 'E-book', Type: 'Book', MediaType: 'Book', ServerId: 'srv1' };
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, pm: { library: { e1: E } } });
        await watched(t);
        t.pm.hold('playbackInfo');
        t.pm.play({ items: [B] });
        await turns();
        t.pm.hold('precheck');
        const o = how === 'its item given' ? { items: [E] } : { ids: ['e1'], serverId: 'srv1' };
        t.pm.play(o);
        o.items = [E];
        await turns();
        t.pm.unhold('playbackInfo');
        t.pm.release('playbackInfo');
        await turns(20);
        check('a book picked, then an e-book opened (' + how + ') before the book\'s file comes: the book plays',
            t.hub.item() === B && !t.el().paused && t.pm.getCurrentPlayer() === t.player && reportsOf(t, 'start', 'b2').length === 1
            && logged(t, 'a newer start since: not played').length === 0,
            { item: t.hub.item() && t.hub.item().Id, starts: reportsOf(t, 'start').map(r => r.ItemId),
                logs: t.rec.logs.map(l => l.event).filter(e => /not played|let go/.test(e)) });
        done(t, 'the newest start wins: an e-book opened after a book, ' + how);
    }
    {
        // A change of the stream of a file whose start jellyfin-web has reported (a seek of a file still loading:
        // the first play(), replaced, is answered) isn't a start on its way: a start reported for another local
        // player, made current by hand and holding an item, leaves it (review round 2: it was emptied with no stop).
        const B = book('b2', 20), other = otherPlayer('playing', 'playing');
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, durationOf: heldFile('b2') });
        await watched(t);
        t.pm.play({ items: [B] });
        await turns();
        t.hub.seek(5 * MIN);
        await turns(10);
        const changed = who(t) === 'dogear' && t.hub.item() === B && t.el().readyState === 0;
        t.pm._currentPlayer = other;
        t.deps.events.trigger(t.pm, 'playbackstart', [other, {}]);
        await turns();
        check('a seek of a book still loading (its start reported), then a start reported for another local player made current: the book\'s stream is left',
            changed && t.hub.item() === B && t.el().getAttribute('src') !== null, { changed, item: t.hub.item() && t.hub.item().Id, src: t.el().getAttribute('src') });
        t.pm._currentPlayer = t.player;
        done(t, 'a start elsewhere: a change of stream');
    }
    {
        // A file whose play() failed has had its start reported too (jellyfin-web reports one for a failed play(),
        // 12.4 lines 2775-2778, then retries by a change of stream): it isn't a start on its way either (review
        // round 3: it was emptied with no stop while its retry was on its way).
        const B = book('b2', 20), other = otherPlayer('playing', 'playing');
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, durationOf: heldFile('b2') });
        await watched(t);
        t.pm.play({ items: [B] });
        await turns();
        t.media.fail(t.el(), 4);
        for (let i = 0; i < 50 && who(t) !== 'dogear'; i++) {
            await Promise.resolve(); // up to the failed play()'s reported start, before jellyfin-web's retry comes
        }
        const reported = who(t) === 'dogear' && t.hub.item() === B && reportsOf(t, 'start', 'b2').length === 1 && t.pm.streamInfos.length === 2;
        t.pm._currentPlayer = other;
        t.deps.events.trigger(t.pm, 'playbackstart', [other, {}]);
        await turns();
        check('a book\'s play() fails (its start reported), then a start reported for another local player made current: the book\'s stream is left',
            reported && t.hub.item() === B, { reported, item: t.hub.item() && t.hub.item().Id });
        t.pm._currentPlayer = t.player;
        done(t, 'a start elsewhere: a play() that failed');
    }
    {
        // A second book picked as the first one's load gives way keeps its own move: a Stop before its play() arrives
        // still keeps it from playing (review round 1: the give-way forgot every play under way and the latest move).
        const A = book('a1', 20), B = book('b2', 20), g = gatedProfile(item => !!item && item.Id === 's1'), gb = gatedProfile(item => !!item && item.Id === 'b2');
        const t = await setup({ items: { w0: book('w0', 30), a1: A, b2: B }, own: true, durationOf: heldFile('a1'),
            profile: (item, options) => (item && item.Id === 'b2' ? gb.profile(item, options) : g.profile(item, options)) });
        await watched(t);
        t.pm.play({ items: [A] });
        await turns();
        const loading = t.hub.item() === A && who(t) === null;
        const songPlay = t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.play({ items: [B] });
        await faded();
        g.release();
        await songPlay;
        await turns();
        const gave = t.hub.item() === null && who(t) === 'jellyfin', changing = !!t.hub.changing();
        await t.pm.stop();
        await turns();
        gb.release();
        await turns(10);
        t.clock(2000);
        await turns();
        check('a book\'s load gives way to a song while a second book is on its way, then Stop: the second book\'s move is kept, and it doesn\'t play',
            loading && gave && changing && t.hub.item() === null && who(t) === null && reportsOf(t, 'start', 'b2').length === 0,
            { loading, gave, changing, item: t.hub.item() && t.hub.item().Id, cur: who(t) });
        done(t, 'a start elsewhere: a second book on its way');
    }
    {
        // From idle, a second book picked while the first one's file still loads (a wrong tap put right): the second's
        // play() replaces the first one's source, and the first one's play(), aborted, isn't answered: jellyfin-web would
        // report its start, at the place the player then holds (the second book's), and the server would save the first
        // book there (dogear-bug-second-start-reports-first). The second book plays and is reported, and no play is
        // left under way.
        const A = book('a1', 300), B = book('b2', 300);
        const t = await setup({ items: { a1: A, b2: B }, durationOf: (url, id) => (id === 'a1' ? null : undefined) });
        t.pm.play({ items: [A], startPositionTicks: 2 * MIN });
        await turns();
        const loading = t.hub.item() === A && t.pm.getCurrentPlayer() == null;
        await t.pm.play({ items: [B], startPositionTicks: 100 * MIN });
        await turns(80);
        t.media.advance(t.el(), 5);
        await turns();
        check('a second book picked from idle as the first one\'s file loads: nothing is reported for the first; the second plays', loading
            && t.pm.reports.filter(r => r.ItemId === 'a1').length === 0 && reportsOf(t, 'start', 'b2').length === 1 && reportsOf(t, 'start', 'b2')[0].PositionTicks === 100 * MIN
            && t.hub.item() === B && t.el().paused === false && t.pm.getCurrentPlayer() === t.player && t.player.streamInfo === last(t.pm.streamInfos)
            && !t.hub.changing() && notPlayed(t) === 0,
        { loading, reports: t.pm.reports.map(r => r.kind + ' ' + r.ItemId + ' ' + r.PositionTicks / MIN), item: t.hub.item() && t.hub.item().Id, changing: t.hub.changing() });
        done(t, 'a second book from idle as the first loads');
    }
    // ... and A, B, then A again from idle, the third pick still waiting for the server when B's play() comes: B's
    // isn't played, with a newer play under way (see "the newest start wins"), and A's first load goes on. The third
    // pick is still under way, so a Stop before its play() comes keeps it back. watch: DogEar's start before, else
    // the page's first play is A's.
    for (const watch of [true, false]) {
        const A = book('a1', 300), B = book('b2', 300), first = watch ? 'after a start' : 'the page\'s first';
        const t = await setup({ items: { w0: book('w0', 30), a1: A, b2: B }, durationOf: (url, id) => (id === 'a1' ? null : undefined) });
        if (watch) {
            await watched(t);
            t.clock(16000);
        }
        t.pm.hold('playbackInfo');
        t.pm.play({ items: [A], startPositionTicks: 2 * MIN });
        await turns();
        t.pm.release('playbackInfo');
        await turns();
        const loading = t.hub.item() === A && t.pm.getCurrentPlayer() == null;
        t.clock(100);
        t.pm.play({ items: [B], startPositionTicks: 100 * MIN });
        t.clock(100);
        t.pm.play({ items: [Object.assign({}, A)], startPositionTicks: 2 * MIN });
        await turns();
        t.pm.release('playbackInfo');
        await turns(80);
        const bLost = t.hub.item() === A && t.pm.reports.filter(r => r.ItemId === 'a1' || r.ItemId === 'b2').length === 0
            && logged(t, 'a newer start since: not played').length === 1;
        const under = !!t.hub.changing();
        await t.pm.stop();
        t.pm.release('playbackInfo');
        await turns(80);
        check(`A, B, then A again from idle (${first}), B's play() coming as A's file loads: not played; then Stop before the third pick's play() comes: it isn't played`,
            loading && bLost && under && t.hub.item() === null && t.el().getAttribute('src') === null && reportsOf(t, 'start', 'a1').length === 0 && notPlayed(t) === 2, // A's load, and the third pick's
            { loading, bLost, under, item: t.hub.item() && t.hub.item().Id, notPlayed: notPlayed(t), reports: t.pm.reports.map(r => r.kind + ' ' + r.ItemId) });
        done(t, 'a second book from idle, then the first again');
    }
    {
        // ... and a book picked, stopped before its play() came (that play left unanswered, never settled), picked again,
        // then another book as its file loads: the play settled is the one that asked for the file, the newest one asked
        // before its play() came, so no play is left under way once the other book plays.
        const A = book('a1', 300), B = book('b2', 300);
        const t = await setup({ items: { w0: book('w0', 30), a1: A, b2: B }, durationOf: (url, id) => (id === 'a1' ? null : undefined) });
        await watched(t);
        t.clock(16000);
        t.pm.hold('playbackInfo');
        t.pm.play({ items: [A], startPositionTicks: 2 * MIN });
        await turns();
        await t.pm.stop();
        t.pm.release('playbackInfo');
        await turns();
        const refused = notPlayed(t) === 1 && t.hub.item() === null;
        t.clock(2000);
        t.pm.play({ items: [Object.assign({}, A)], startPositionTicks: 2 * MIN });
        await turns();
        t.pm.release('playbackInfo');
        await turns();
        const loading = t.hub.item() && t.hub.item().Id === 'a1';
        t.clock(100);
        t.pm.play({ items: [B], startPositionTicks: 100 * MIN });
        await turns();
        t.pm.release('playbackInfo');
        await turns(80);
        check('a book stopped before its play() came, picked again, then another book as its file loads: no play is left under way once that one plays',
            refused && loading && t.hub.item() === B && !t.hub.changing() && reportsOf(t, 'start', 'a1').length === 0,
            { refused, loading, item: t.hub.item() && t.hub.item().Id, changing: t.hub.changing() });
        done(t, 'a book stopped, picked again, then another');
    }
    {
        // ... and A, B, then A again from idle, the third pick's play() coming before the first one's (its server answer
        // first), then B's: not played, the third pick being newer, whose file loads on; the first is still on its
        // way. A Stop then ends every start asked for, that one too.
        const A = book('a1', 300), B = book('b2', 300), A3 = Object.assign({}, A), gates = {};
        const gate = key => new Promise(r => { gates[key] = r; });
        const waits = { a1: gate('a1'), b2: gate('b2') };
        const profile = (item, options) => (!options && (item === A || item === B) ? waits[item.Id].then(() => browserProfile()) : browserProfile());
        const t = await setup({ items: { w0: book('w0', 30), a1: A, b2: B }, profile, durationOf: (url, id) => (id === 'a1' ? null : undefined) });
        await watched(t);
        t.clock(16000);
        t.pm.play({ items: [A], startPositionTicks: 2 * MIN });
        t.clock(100);
        t.pm.play({ items: [B], startPositionTicks: 100 * MIN });
        t.clock(100);
        t.pm.play({ items: [A3], startPositionTicks: 2 * MIN });
        await turns();
        const loading = t.hub.item() === A3 && t.pm.getCurrentPlayer() == null;
        gates.b2();
        await turns(80);
        const bLost = t.hub.item() === A3 && !!t.hub.changing() && logged(t, 'a newer start since: not played').length === 1;
        await t.pm.stop();
        gates.a1();
        await turns(80);
        check('A, B, then A again from idle, the third pick\'s play() first, then B\'s: not played; then Stop: the first pick, still on its way, isn\'t played',
            loading && bLost && t.hub.item() === null && t.el().getAttribute('src') === null && notPlayed(t) === 2, // the third pick's load, and the first's
            { loading, bLost, isA: t.hub.item() === A, starts: reportsOf(t, 'start').map(r => r.ItemId), notPlayed: notPlayed(t) });
        done(t, 'a second book from idle, the first again, out of order');
    }
    {
        // ... and with this player current (another book playing), jellyfin-web stops the first one's start before the
        // second's (onPlaybackChanging): the first one's start is reported at its own place, as before.
        const Z = book('z0', 300), A = book('a1', 300), B = book('b2', 300);
        const t = await setup({ items: { z0: Z, a1: A, b2: B }, durationOf: (url, id) => (id === 'a1' ? null : undefined) });
        await t.pm.play({ items: [Z] });
        await turns();
        t.media.advance(t.el(), 5);
        t.pm.play({ items: [A], startPositionTicks: 2 * MIN });
        await turns();
        await t.pm.play({ items: [B], startPositionTicks: 100 * MIN });
        await turns(80);
        const startA = reportsOf(t, 'start', 'a1');
        check('a second book picked as the first one\'s file loads, with a book playing before: the first one\'s start is reported at its own place, then the second\'s',
            startA.length === 1 && startA[0].PositionTicks === 2 * MIN && reportsOf(t, 'start', 'b2').length === 1 && t.hub.item() === B,
        { reports: t.pm.reports.filter(r => r.ItemId !== 'z0').map(r => r.kind + ' ' + r.ItemId + ' ' + r.PositionTicks / MIN) });
        done(t, 'a second book after a book as the first loads');
    }
    {
        // An element that had just become ready resolves its play() as it is emptied (Chromium, seen in round 1's probe),
        // where one still loading rejects it: the play() that gave way is left unanswered either way.
        const B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, durationOf: heldFile('b2') });
        await watched(t);
        const held = heldPlay(t);
        t.pm.play({ items: [B] });
        await turns();
        held.restore();
        const loading = t.hub.item() === B && who(t) === null && !!held.resolve;
        await t.pm.play({ items: [song('s1')] });
        await turns();
        held.resolve();
        await turns(10);
        check('a book\'s load gives way to a song and the emptied element resolves its play(): no start reported for the book, Jellyfin\'s player stays current',
            loading && t.hub.item() === null && who(t) === 'jellyfin' && reportsOf(t, 'start', 'b2').length === 0,
            { loading, cur: who(t), starts: reportsOf(t, 'start').map(r => r.ItemId) });
        done(t, 'a start elsewhere: a play() resolved as the element is emptied');
    }
    {
        // The book picked again while the song still plays: jellyfin-web stops the song for it, and it plays alone.
        const B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, own: true, durationOf: heldFile('b2') });
        await watched(t);
        t.pm.play({ items: [B] });
        await turns();
        await t.pm.play({ items: [song('s1')] });
        await turns();
        const ended = t.hub.item() === null && who(t) === 'jellyfin';
        await pickedAgain(t, B);
        check('a book\'s load ended for a song, the book picked again as the song plays: the song is stopped and the book plays',
            ended && who(t) === 'dogear' && t.hub.item() === B && t.el().paused === false && !t.pm.currentItem(t.own.audio)
            && reportsOf(t, 'start', 'b2').length === 1, { ended, cur: who(t), elPaused: t.el().paused });
        done(t, 'a start elsewhere: the book picked again');
    }
    for (const [what, kind, current] of [['another device', 'remote', true], ['a local player that isn\'t the current one', 'playing', false]]) {
        // Only a local player's start, that player now current, ends the load: a start reported for another device's
        // player, or for a player that isn't current, leaves the book loading, and it plays once its file comes.
        const B = book('b2', 20), other = otherPlayer(kind, kind);
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, durationOf: heldFile('b2') });
        await watched(t);
        const play = t.pm.play({ items: [B] });
        await turns();
        const loading = t.hub.item() === B && t.el().readyState === 0 && who(t) === null;
        if (current) {
            t.pm._currentPlayer = other;
        }
        t.deps.events.trigger(t.pm, 'playbackstart', [other, {}]);
        await turns();
        const kept = t.hub.item() === B && t.el().getAttribute('src') !== null;
        t.pm._currentPlayer = null;
        t.media.metadata(t.el(), 1200);
        await play;
        await turns();
        check(`a book loads from idle, a start reported for ${what}: the book keeps loading, and plays`,
            loading && kept && who(t) === 'dogear' && t.el().paused === false && reportsOf(t, 'start', 'b2').length === 1,
            { loading, kept, cur: who(t), elPaused: t.el().paused });
        done(t, 'a start elsewhere: not a local current player\'s');
    }
    {
        // A book that plays isn't a load: a start reported for another local player made current by hand leaves it.
        const B = book('b2', 20), other = otherPlayer('playing', 'playing');
        const t = await setup({ items: { w0: book('w0', 30), b2: B } });
        await watched(t);
        await t.pm.play({ items: [B] });
        await turns();
        const events = ownEvents(t);
        t.pm._currentPlayer = other;
        t.deps.events.trigger(t.pm, 'playbackstart', [other, {}]);
        await turns();
        check('a book plays, a start reported for another local player made current: the book plays on, nothing fired',
            t.hub.item() === B && t.el().paused === false && events.length === 0, { item: t.hub.item() && t.hub.item().Id, events });
        t.pm._currentPlayer = t.player;
        done(t, 'a start elsewhere: a book that plays');
    }
    {
        // A player current with an item and nothing loaded doesn't play: a song picked and stopped as it loaded, whose
        // aborted play() a browser may resolve (htmlMediaHelper.js 12.4 lines 204-207), so its start is reported after
        // the stop. A book's play() arriving then is played.
        const B = book('b2', 20), other = otherPlayer('stopped', 'playing'), g = gatedNext('b2');
        other.isPlaying = () => false;
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, profile: g.profile });
        await watched(t);
        t.pm.play({ items: [B] });
        await turns();
        t.pm._currentPlayer = other;
        g.release();
        await turns();
        check('a book\'s play() arrives, another local player current with an item and nothing loaded: the book plays',
            who(t) === 'dogear' && t.hub.item() === B && t.el().paused === false && reportsOf(t, 'start', 'b2').length === 1,
            { cur: who(t), item: t.hub.item() && t.hub.item().Id, starts: reportsOf(t, 'start', 'b2').length });
        done(t, 'a start elsewhere: a player that doesn\'t play');
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: a Stop before a book's play() arrives
    // After a song, Jellyfin's player is left current with nothing loaded (dogear-bug-stop-leaves-player-current), and
    // every later play throws there (3617). The play this player then refuses lets that player go, as
    // removeCurrentPlayer would, and announces the change.
    const playerChanges = t => {
        const list = [];
        t.deps.events.on(t.pm, 'playerchange', (e, p, target, prev) => list.push((p ? p.id : 'none') + '<' + (prev ? prev.id : 'none')));
        return list;
    };
    for (const how of ['naming no player', 'naming Jellyfin\'s player (the bar\'s)']) {
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B, c3: C }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        await t.pm.play({ items: [song('s1')] });
        await turns();
        const ch = playerChanges(t);
        t.pm.play({ items: [B] });
        await faded();
        const before = leftEmpty(t) && t.hub.item() === null;
        await (how === 'naming no player' ? t.pm.stop() : t.pm.stop(t.own.audio));
        g.release();
        await turns();
        check(`a song, then a book, Stop ${how} before the book's play() arrives: not played, and no player is left current`,
            before && notPlayed(t) === 1 && reportsOf(t, 'start', 'b2').length === 0 && who(t) === null, { before, notPlayed: notPlayed(t), current: who(t), changes: ch });
        check('...: the change of player announced once', ch.join() === 'none<htmlaudioplayer', ch);
        await t.pm.play({ items: [C] });
        await turns();
        check('...: the next book plays', t.hub.item() === C && t.el().paused === false && who(t) === 'dogear' && t.pm.failedPlays.length === 0,
            { item: t.hub.item() && t.hub.item().Id, failed: t.pm.failedPlays, current: who(t) });
        await t.pm.stop();
        await t.pm.play({ items: [song('s2')] });
        await turns();
        check('...: and a song after it', t.own.plays.join() === 's1,s2' && who(t) === 'jellyfin', t.own.plays);
        done(t, 'stop: a song, then a book, before its play()');
    }
    for (const next of ['a song', 'another book']) {
        // The Stop lets Jellyfin's player go at once: a play picked before the refused play() arrives plays.
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B, c3: C }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        await t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.play({ items: [B] });
        await faded();
        const before = who(t) === 'jellyfin' && t.hub.item() === null;
        await t.pm.stop();
        const letGo = who(t) === null;
        await t.pm.play({ items: [next === 'a song' ? song('s2') : C] });
        await turns();
        g.release();
        await turns();
        const plays = next === 'a song' ? t.own.plays.join() === 's1,s2' && who(t) === 'jellyfin'
            : t.hub.item() === C && t.el().paused === false && who(t) === 'dogear';
        check(`a song, then a book, Stop before its play() arrives, then ${next} picked before that play() comes: it plays`,
            before && letGo && plays && t.pm.failedPlays.length === 0 && reportsOf(t, 'start', 'b2').length === 0,
            { before, letGo, current: who(t), jellyfin: t.own.plays, item: t.hub.item() && t.hub.item().Id, failed: t.pm.failedPlays });
        done(t, 'stop: a song, then a book, then ' + next + ' before its play()');
    }
    for (const when of ['before nextTrack', 'with its PlaybackInfo on its way']) {
        // A song ends with a book queued after it, and Stop comes as the book is next.
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B, c3: C }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.play({ items: [song('s1'), B] });
        await turns();
        t.own.end();
        if (when !== 'before nextTrack') {
            await turns();
        }
        await t.pm.stop();
        g.release();
        await turns();
        check(`a song ends with a book queued, Stop ${when}: not played, no player left current`, notPlayed(t) === 1 && who(t) === null,
            { notPlayed: notPlayed(t), current: who(t) });
        await t.pm.play({ items: [C] });
        await turns();
        check('...: the next book plays', t.hub.item() === C && t.el().paused === false && t.pm.failedPlays.length === 0,
            { item: t.hub.item() && t.hub.item().Id, failed: t.pm.failedPlays });
        done(t, 'stop: a song ends with a book queued');
    }
    {
        // Book to book, a Stop between: as before the fix (this player current, holding nothing; the Stop ends the change).
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile });
        await t.pm.play({ items: [A] });
        await turns();
        t.pm.play({ items: [B] });
        await turns();
        await t.pm.stop();
        g.release();
        await turns();
        check('book to book, a Stop between: not played, no player current, no failed play', notPlayed(t) === 1 && who(t) === null && t.pm.failedPlays.length === 0,
            { notPlayed: notPlayed(t), current: who(t) });
        done(t, 'stop: book to book');
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: a book started over a video, stopped on its way
    // Its video player is left current with nothing loaded as after a song (3627, 3366): the Stop is the book's, and the
    // player goes, or every later play throws there (3617) until the page is reloaded (dogear-bug-stop-over-video-leaves-player).
    for (const when of ['before its play()', 'while its file loads']) {
        const B = book('b2', 20), C = book('c3', 20), g = gatedNext('b2');
        const t = await setup(Object.assign({ items: { b2: B, c3: C }, own: true, durationOf: heldFile('b2') }, when[0] === 'b' ? { profile: g.profile } : {}));
        await t.pm.play({ items: [video('v1')] });
        await turns();
        t.pm.play({ items: [B] });
        await turns();
        const onItsWay = leftEmpty(t, t.own.video) && (when[0] === 'b' ? t.hub.item() === null : t.hub.item() === B);
        await t.pm.stop();
        g.release();
        await turns();
        const after = { item: t.hub.item(), current: who(t) };
        await t.pm.play({ items: [video('v2')] });
        await turns();
        const film = t.own.plays.join();
        await t.pm.play({ items: [C] });
        await turns();
        check(`a video, then a book, Stop ${when}: the book isn't played, no player left current, and a film and a book play after it`,
            onItsWay && after.item === null && after.current === null && film === 'v1,v2' && t.hub.item() === C && t.pm.failedPlays.length === 0,
            { onItsWay, item: after.item && after.item.Id, current: after.current, film, now: t.hub.item() && t.hub.item().Id, failed: t.pm.failedPlays });
        done(t, 'stop: a book over a video, ' + when);
    }

    for (const seen of [true, false]) {
        // DogEar takes a start as lost while a second video still waits for the server, more than 15 s on: the video player,
        // emptied for that video, stays (dropped, a book sent again would play beside it), and the video plays. seen: a
        // book had started in the page before, so the video's change was noted.
        const A = book('a1', 30), t = await setup({ items: { a1: A }, own: true });
        if (seen) {
            await t.pm.play({ items: [A] });
            await turns();
            await t.pm.stop();
        }
        await t.pm.play({ items: [video('v1')] });
        await turns();
        const profile = t.own.video.getDeviceProfile;
        let release;
        const held = new Promise(r => { release = r; });
        t.own.video.getDeviceProfile = (...args) => held.then(() => profile.apply(t.own.video, args));
        t.pm.play({ items: [video('v2')] });
        await turns();
        const waits = leftEmpty(t, t.own.video);
        t.clock(16000);
        t.hub.watch(); // as DogEar's start does
        t.hub.letGo();
        const kept = who(t);
        release();
        await turns();
        check(`a start taken as lost as a second video waits (${seen ? 'its change noted' : 'before the page\'s first book'}): the video player stays, and the video plays`,
            waits && kept === 'other' && t.own.plays.join() === 'v1,v2' && who(t) === 'other', { waits, kept, plays: t.own.plays });
        done(t, 'letGo: a second video on its way, ' + seen);
    }

    {
        // ... and so at a Stop, and a Pause, with a book still counted as on its way (its server answer never came): they are
        // the waiting video's player's, which stays.
        const B = book('b2', 20), g = gatedNext('b2'), t = await setup({ items: { b2: B }, own: true, profile: g.profile });
        t.pm.play({ items: [B] });
        await turns();
        await t.pm.play({ items: [video('v1')] });
        await turns();
        t.own.video.getDeviceProfile = () => new Promise(() => {});
        t.pm.play({ items: [video('v2')] });
        await turns();
        const waits = leftEmpty(t, t.own.video);
        t.clock(16000);
        const asked = [];
        ['pause', 'stop'].forEach(name => { t.own.video[name] = () => { asked.push(name); return Promise.resolve(); }; });
        t.pm.pause();
        t.pm.stop();
        await turns();
        check('a Pause and a Stop as a second video waits, an older book still counted as on its way: that player\'s, which stays',
            waits && who(t) === 'other' && asked.includes('pause'), { waits, who: who(t), asked });
        done(t, 'a Stop as a second video waits');
    }
    {
        // ... but the song's player a video of the Android app's left empty goes (`jellyfin-web #8900`: that video's player
        // never becomes current, so every later play throws): a song waits for no answer of the server.
        const B = book('b2', 20), t = await setup({ items: { b2: B }, own: true, android: true });
        t.hub.watch();
        await t.pm.play({ items: [song('s1')] });
        await turns();
        await t.pm.play({ items: [video('v1')] });
        await turns();
        const stale = leftEmpty(t, t.own.audio);
        t.clock(16000);
        t.hub.letGo();
        await t.pm.play({ items: [B] });
        await turns();
        check('a start taken as lost over the song\'s player a video of the Android app\'s left empty: that player goes, and the book plays',
            stale && t.hub.item() === B && t.pm.failedPlays.length === 0, { stale, item: t.hub.item(), failed: t.pm.failedPlays });
        done(t, 'letGo: a song\'s player left by the Android app\'s video');
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: a Stop while a book's file loads after a song
    // Jellyfin's player is left current with nothing loaded until the book's start is reported (3627, 3366), so a Stop
    // naming none or it stops nothing there, and the book plays when its file comes
    // (dogear-bug-stop-after-other-player). The Stop goes to this player then (its play() arrived with that player left
    // behind: afterOther), which stops the book and lets that player go.
    for (const how of ['naming no player', 'naming Jellyfin\'s player (the bar\'s)']) {
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20);
        const t = await setup({ items: { a1: A, b2: B, c3: C }, own: true, durationOf: heldFile('b2') });
        const starts = [];
        t.hub.started = info => starts.push(info.itemId + ' ' + info.outcome);
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        await t.pm.play({ items: [song('s1')] });
        await turns();
        const ch = playerChanges(t);
        t.pm.play({ items: [B] });
        await faded();
        const loading = t.hub.item() === B && t.el().readyState === 0 && leftEmpty(t);
        const stopsBefore = t.pm.stops.length;
        await (how === 'naming no player' ? t.pm.stop() : t.pm.stop(t.own.audio));
        if (t.el().getAttribute('src') !== null) {
            t.media.metadata(t.el(), 1200);
        }
        await turns();
        check(`a song, then a book, Stop ${how} while its file loads: the book is stopped, its play() not answered`,
            loading && t.hub.item() === null && t.el().getAttribute('src') === null && reportsOf(t, 'start', 'b2').length === 0
            && starts.join() === 'a1 started,b2 interrupted', { loading, item: t.hub.item() && t.hub.item().Id, starts });
        check('...: Jellyfin told (a stop with nothing next, its queue reset), no player left current, the change announced once',
            t.pm.stops.length === stopsBefore + 1 && last(t.pm.stops).nextItem === null && t.pm.playlist.length === 0 && who(t) === null
            && ch.join() === 'none<htmlaudioplayer', { stops: t.pm.stops.length - stopsBefore, current: who(t), ch });
        check('...: reported as a Stop from idle is: one stop, no start, no progress', reportsOf(t, 'stopped', 'b2').length === 1
            && reportsOf(t, 'progress', 'b2').length === 0, t.pm.reports.filter(r => r.ItemId === 'b2'));
        await t.pm.play({ items: [C] });
        await turns();
        check('...: the next book plays', t.hub.item() === C && t.el().paused === false && t.pm.failedPlays.length === 0,
            { item: t.hub.item() && t.hub.item().Id, failed: t.pm.failedPlays });
        done(t, 'stop: a song, then a book, as its file loads');
    }
    {
        // ... with an element that resolves its play() as it is emptied (Chromium, for one that had just become ready:
        // dogear-bug-stop-overtaken-play-resolved), where one still loading rejects it: the play() is left unanswered
        // too.
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20);
        const t = await setup({ items: { a1: A, b2: B, c3: C }, own: true, durationOf: heldFile('b2') });
        const starts = [];
        t.hub.started = info => starts.push(info.itemId + ' ' + info.outcome);
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        await t.pm.play({ items: [song('s1')] });
        await turns();
        const held = heldPlay(t);
        t.pm.play({ items: [B] });
        await faded();
        held.restore();
        const loading = t.hub.item() === B && who(t) === 'jellyfin' && !!held.resolve;
        await t.pm.stop();
        await turns();
        held.resolve();
        await turns(10);
        check('a song, then a book, Stop while its file loads, the emptied element resolving its play(): the book is stopped, its play() not answered',
            loading && t.hub.item() === null && t.el().getAttribute('src') === null && reportsOf(t, 'start', 'b2').length === 0
            && starts.join() === 'a1 started,b2 interrupted' && who(t) === null,
            { loading, item: t.hub.item() && t.hub.item().Id, starts, cur: who(t), reports: t.pm.reports.filter(r => r.ItemId === 'b2').map(r => r.kind) });
        await t.pm.play({ items: [C] });
        await turns();
        check('...: the next book plays', t.hub.item() === C && t.el().paused === false && who(t) === 'dogear' && reportsOf(t, 'start', 'c3').length === 1,
            { item: t.hub.item() && t.hub.item().Id, cur: who(t) });
        done(t, 'stop: a song, then a book, as its file loads, play() resolved');
    }
    for (const [after, settles] of [['a song', 'resolves'], ['idle', 'resolves'], ['a song', 'rejects'], ['idle', 'rejects']]) {
        // ... and another book picked at once after the Stop, its move under way as the stopped book's play() settles
        // (resolves: an element that had just become ready; rejects: one still loading, AbortError).
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20);
        const t = await setup({ items: { a1: A, b2: B, c3: C }, own: true, durationOf: heldFile('b2', 'c3') });
        const starts = [];
        t.hub.started = info => starts.push(info.itemId + ' ' + info.outcome);
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        if (after === 'a song') {
            await t.pm.play({ items: [song('s1')] });
        }
        await turns();
        const held = heldPlay(t);
        t.pm.play({ items: [B] });
        await faded();
        held.restore();
        const loading = t.hub.item() === B && who(t) === (after === 'a song' ? 'jellyfin' : null) && !!held.resolve;
        await t.pm.stop();
        t.pm.play({ items: [C] });
        // Chromium rejects a pending play() of an element emptied by a task queued at the load (the fake does at once)
        if (settles === 'resolves') {
            held.resolve();
        } else {
            const e = new Error('The play() request was interrupted by a new load request.');
            e.name = 'AbortError';
            held.reject(e);
        }
        await turns(10);
        const b2 = reportsOf(t, 'start', 'b2').length;
        if (t.el().getAttribute('src') !== null && t.el().readyState === 0) {
            t.media.metadata(t.el(), 1200);
        }
        await turns();
        check(`after ${after}, a book, Stop while its file loads and another book picked at once, the first book's play() ${settles === 'resolves' ? 'resolving' : 'rejected'}: no start for it, the other book plays`,
            loading && b2 === 0 && !starts.includes('b2 started') && t.hub.item() === C && reportsOf(t, 'start', 'c3').length === 1,
            { loading, b2, starts, item: t.hub.item() && t.hub.item().Id, cur: who(t) });
        done(t, `stop: after ${after}, a book, as its file loads, then another book, play() ${settles}`);
    }
    {
        // ... but a Stop that went to another player (a remote device's, which isn't left behind): the book's
        // element isn't emptied, and its play() resolving is a start.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, own: true, durationOf: heldFile('b2') });
        const starts = [];
        t.hub.started = info => starts.push(info.itemId + ' ' + info.outcome);
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        await t.pm.play({ items: [video('v1')] });
        await turns();
        const held = heldPlay(t);
        t.pm.play({ items: [B] });
        await turns();
        held.restore();
        const left = leftEmpty(t, t.own.video);
        const loading = t.hub.item() === B && left && !!held.resolve;
        t.own.video.isLocalPlayer = false;
        await t.pm.stop();
        await turns();
        const kept = t.el().getAttribute('src') !== null;
        t.media.metadata(t.el(), 1200);
        held.resolve();
        await turns(10);
        check('a Stop that goes to a remote device\'s player, left current as a book\'s file loads, the book\'s play() resolving: a start, reported',
            loading && kept && last(starts) === 'b2 started' && reportsOf(t, 'start', 'b2').length === 1 && who(t) === 'dogear',
            { loading, kept, starts, cur: who(t) });
        done(t, 'stop: to another player as a book\'s file loads, play() resolved');
    }
    for (const how of ['naming no player', 'naming Jellyfin\'s player']) {
        // The same at once after the book was sought (DogEar's seek, a change of stream asked before its element can
        // seek): without the fix the Stop was lost, the seek dropped, and the book played from its start.
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 10);
        const t = await setup({ items: { a1: A, b2: B, c3: C }, own: true, durationOf: heldFile('b2') });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.play({ items: [B] });
        await faded();
        const events = ownEvents(t);
        t.hub.seek(5 * MIN);
        await (how === 'naming no player' ? t.pm.stop() : t.pm.stop(t.own.audio));
        await turns();
        const held = { cur: who(t), events: events.slice(), src: t.el().getAttribute('src'), item: t.hub.item() && t.hub.item().Id };
        if (t.el().getAttribute('src') !== null) {
            t.media.metadata(t.el(), 1200);
            await turns();
        }
        t.clock(11000);
        await turns();
        check(`a song, then a book, a seek of the book's, then Stop ${how} at once: the book stopped where sought, no player current`,
            held.cur === null && held.events.join() === 'stopped' && held.src === null && held.item === null && reportsOf(t, 'start', 'b2').length === 0
            && reportsOf(t, 'stopped', 'b2').length === 1 && who(t) === null && t.el().getAttribute('src') === null, { held, reports: t.pm.reports.filter(r => r.ItemId === 'b2').map(r => r.kind) });
        t.pm.play({ items: [C] });
        await turns();
        const bookNext = t.hub.item() === C && t.el().paused === false && who(t) === 'dogear';
        t.pm.play({ items: [song('s7')] });
        await turns();
        check('...: then a book and a song each play', bookNext && t.own.plays.join() === 's1,s7' && who(t) === 'jellyfin', { bookNext, ownPlays: t.own.plays });
        done(t, 'stop: at once after a seek of a loading book');
    }
    const secondPlayStops = [];
    for (const second of ['a song', 'a book']) {
        for (const ended of [false, true]) {
            for (const how of ['naming no player', 'naming Jellyfin\'s player']) {
                secondPlayStops.push({ second, ended, how });
            }
        }
    }
    for (const { second, ended, how } of secondPlayStops) {
        // A second play begun while the book's file loads after a song (jellyfin-web 12.4 loses it until the change ends:
        // wcf-bug-second-play-during-change-lost), then Stop: at once, its profile on its way, or once it has ended.
        // The loading book is stopped. A song on its way then plays when its profile comes; a book is ended by the Stop
        // too.
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 20), g = gatedProfile(item => !ended && !!item && (item.Id === 's9' || item.Id === 'c3'));
        const t = await setup({ items: { a1: A, b2: B, c3: C }, own: true, durationOf: heldFile('b2', 'c3'), profile: g.profile });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.play({ items: [B] });
        await faded();
        const loading = t.hub.item() === B && leftEmpty(t);
        const events = ownEvents(t);
        playLost(t, second === 'a song' ? song('s9') : C);
        if (ended) {
            await turns();
        }
        await (how === 'naming no player' ? t.pm.stop() : t.pm.stop(t.own.audio));
        const atOnce = { events: events.slice(), src: t.el().getAttribute('src') !== null, item: t.hub.item() && t.hub.item().Id };
        await turns();
        g.release();
        await turns();
        const songNext = second === 'a song' && !ended;
        const later = songNext ? t.own.plays.join() === 's1,s9' && who(t) === 'jellyfin' : who(t) === null && t.hub.item() === null && t.own.plays.join() === 's1';
        check(`a song, then a book, ${second} played while its file loads${ended ? ' and ended' : ''}, Stop ${how}${ended ? '' : ' at once'}: the book stopped, ${songNext ? 'the song then plays' : 'nothing plays'}`,
            loading && atOnce.events.join() === 'stopped' && !atOnce.src && atOnce.item === null && later && reportsOf(t, 'start', 'b2').length === 0,
            { loading, atOnce, cur: who(t), item: t.hub.item() && t.hub.item().Id, ownPlays: t.own.plays });
        done(t, 'stop: a second play while a book loads after a song');
    }
    {
        // The page's first book, after a song: its play was asked before this player watched playbackManager, which it
        // does from the start's question for its profile on.
        const B = book('b2', 20);
        const t = await setup({ items: { b2: B }, own: true, durationOf: heldFile('b2') });
        await t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.play({ items: [B] });
        await faded();
        const loading = t.hub.item() === B && leftEmpty(t);
        await t.pm.stop();
        await turns();
        t.media.metadata(t.el(), 1200);
        await turns();
        check('the page\'s first book after a song, Stop while its file loads: nothing plays',
            loading && t.hub.item() === null && t.el().paused === true && who(t) === null && reportsOf(t, 'start', 'b2').length === 0, { loading, item: t.hub.item() && t.hub.item().Id, paused: t.el().paused, cur: who(t) });
        done(t, 'stop: the page\'s first book after a song');
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: a Pause as a book's file comes
    // Jellyfin's Pause and Play go to the player named or the current one (4088-4118): none while a book comes from idle,
    // or Jellyfin's player left with nothing loaded after a song, so the Pause is lost and the book plays
    // (dogear-bug-pause-while-loading). It is passed on naming this player then, through any wrapper set before
    // DogEar's (another plugin's): kept before play() arrives (once the start's profile was asked here: the move's
    // mark), the element paused while the file loads.
    const pauseCases = [];
    for (const after of ['idle', 'a song']) {
        for (const window of ['before play() arrives', 'while the file loads']) {
            for (const how of ['pause()', 'playPause()'].concat(after === 'a song' ? ['the bar\'s playPause(Jellyfin\'s player)'] : ['the media session\'s pause(null)'])) {
                pauseCases.push({ after, window, how });
            }
        }
    }
    for (const { after, window, how } of pauseCases) {
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile, own: true, durationOf: heldFile('b2') });
        const starts = [], under = [];
        t.hub.started = info => starts.push(info.itemId + ' ' + info.outcome);
        ['pause', 'unpause'].forEach(name => {
            const fn = t.pm[name];
            t.pm[name] = function (player) {
                under.push(name + ':' + (player === t.player ? 'dogear' : 'other'));
                return fn.apply(this, arguments);
            };
        });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        if (after === 'a song') {
            await t.pm.play({ items: [song('s1')] });
            await turns();
        }
        t.pm.play({ items: [B] });
        await faded();
        if (window === 'while the file loads') {
            g.release();
            await turns();
        }
        const onItsWay = who(t) === (after === 'a song' ? 'jellyfin' : null) && (window === 'while the file loads' ? t.hub.item() === B && t.el().readyState === 0 : t.hub.item() === null);
        under.length = 0;
        if (how === 'pause()') {
            t.pm.pause();
        } else if (how === 'playPause()') {
            t.pm.playPause();
        } else if (how.startsWith('the bar')) {
            t.pm.playPause(t.own.audio);
        } else {
            t.pm.pause(null);
        }
        await turns();
        const beneath = under.join();
        g.release();
        await turns();
        if (t.el().getAttribute('src') !== null && t.el().readyState === 0) {
            t.media.metadata(t.el(), 1200);
        }
        await turns();
        check(`after ${after}, a book's ${how} ${window}: passed on naming this player, the book starts paused, current and reported once`,
            onItsWay && beneath === 'pause:dogear' && t.hub.item() === B && t.el().paused === true && who(t) === 'dogear' && reportsOf(t, 'start', 'b2').length === 1
            && t.player.paused() === true && !t.own.pauses,
            { onItsWay, beneath, item: t.hub.item() && t.hub.item().Id, paused: t.el().paused, current: who(t), startReports: reportsOf(t, 'start', 'b2').length, starts, ownPauses: t.own.pauses });
        t.pm.playPause();
        await turns();
        check('...: Play then plays it', t.el().paused === false && t.player.paused() === false, { paused: t.el().paused });
        done(t, 'pause: as a book\'s file comes');
    }
    {
        // A Pause, then Play, before the file's play() arrives: it plays.
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        t.pm.play({ items: [B] });
        await turns();
        t.pm.playPause();
        const kept = t.player.paused();
        t.pm.playPause();
        g.release();
        await turns();
        check('a Pause, then Play, before a book\'s play() arrives: the book plays', kept === true && t.hub.item() === B && t.el().paused === false, { kept, paused: t.el().paused });
        done(t, 'pause: then Play, before play() arrives');
    }
    {
        // A song's start on its way from idle isn't this player's: a Pause there goes on as it came.
        const A = book('a1', 30), g = gatedNext('s1');
        const t = await setup({ items: { a1: A }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        const events = ownEvents(t);
        t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.pause();
        t.pm.playPause();
        g.release();
        await turns();
        check('a Pause while a song is on its way from idle: nothing of this player\'s', events.length === 0 && t.player.paused() === false && t.own.plays.join() === 's1',
            { events, plays: t.own.plays });
        done(t, 'pause: a song on its way from idle');
    }
    {
        // A Pause after a Stop ended the start isn't kept.
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        t.pm.play({ items: [B] });
        await turns();
        await t.pm.stop();
        const events = ownEvents(t);
        t.pm.pause();
        g.release();
        await turns();
        check('a Pause after a Stop ended a book\'s start: nothing of this player\'s', events.length === 0 && t.player.paused() === false && notPlayed(t) === 1, { events });
        done(t, 'pause: after a Stop ended the start');
    }
    for (const window of ['while the file loads', 'before play() arrives']) {
        // The page's first start: this player watches playbackManager from that start's question for its profile on.
        const B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { b2: B }, profile: g.profile, durationOf: heldFile('b2') });
        t.pm.play({ items: [B] });
        await turns();
        if (window === 'while the file loads') {
            g.release();
            await turns();
        }
        t.pm.pause();
        g.release();
        await turns();
        if (t.el() && t.el().getAttribute('src') !== null && t.el().readyState === 0) {
            t.media.metadata(t.el(), 1200);
        }
        await turns();
        check(`the page's first start, a Pause ${window}: the book starts paused`,
            t.el().paused === true && who(t) === 'dogear' && reportsOf(t, 'start', 'b2').length === 1, { paused: t.el().paused, current: who(t) });
        done(t, 'pause: the page\'s first start');
    }
    // A slow server: the start's file is on its way until it comes, over 15 s too. (first: the page's first start.)
    for (const first of [true, false]) {
        for (const after of ['idle', 'a song']) {
            for (const window of ['before play() arrives', 'while the file loads']) {
                for (const press of ['Stop', 'Pause']) {
                    const B = book('b2', 20), g = gatedNext('b2');
                    const t = await setup({ items: { w0: book('w0', 30), b2: B }, profile: g.profile, own: true, durationOf: heldFile('b2') });
                    if (!first) {
                        await watched(t);
                    }
                    if (after === 'a song') {
                        await t.pm.play({ items: [song('s1')] });
                        await turns();
                    }
                    t.pm.play({ items: [B] });
                    await (after === 'a song' ? faded() : turns());
                    if (window === 'while the file loads') {
                        g.release();
                        await turns();
                    }
                    t.clock(17000);
                    if (press === 'Stop') {
                        await t.pm.stop();
                    } else {
                        t.pm.pause();
                    }
                    t.clock(17000);
                    g.release();
                    await turns();
                    const el = t.el();
                    if (el && el.getAttribute('src') !== null && el.readyState === 0) {
                        t.media.metadata(el, 1200);
                    }
                    await turns();
                    const starts = reportsOf(t, 'start', 'b2').length;
                    check(`after ${after}${first ? ' (the page\'s first book)' : ''}, a book over 15 s on its way, ${press} ${window}: ${press === 'Stop' ? 'nothing plays' : 'it starts paused'}`,
                        press === 'Stop' ? t.hub.item() === null && starts === 0 && who(t) === null : t.hub.item() === B && el.paused === true && starts === 1 && who(t) === 'dogear',
                        { item: t.hub.item() && t.hub.item().Id, paused: el && el.paused, starts, who: who(t) });
                    done(t, 'a slow start: ' + press);
                }
            }
        }
    }
    for (const first of [true, false]) {
        // A start that failed is over (cancelPlayback): a Pause later isn't this player's, nor kept for the next.
        const B = book('b2', 20), fails = [];
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, profile: item => (item === B ? new Promise((yes, no) => fails.push(no)) : browserProfile()) });
        if (!first) {
            await watched(t);
        }
        t.pm.play({ items: [B] }).catch(() => {});
        await turns();
        fails[0](new Error('500'));
        await turns();
        const events = ownEvents(t);
        t.pm.pause();
        check(`a ${first ? 'page\'s first ' : ''}book's start failed, then a Pause: nothing of this player's`, events.length === 0 && t.player.paused() === false,
            { events, paused: t.player.paused() });
        done(t, 'a start cancelled, then a Pause');
    }
    // Books on their way at once, their answers slow, each held on its own (gates, by id). press(t): the Stop or Pause.
    const slowBooks = async (ids, first) => {
        const books = {}, gates = {}, waits = {};
        ids.forEach(id => {
            books[id] = book(id, 30);
            waits[id] = new Promise(r => { gates[id] = r; });
        });
        const profile = (item, options) => (!options && item && waits[item.Id] ? waits[item.Id].then(() => browserProfile()) : browserProfile());
        const t = await setup({ items: Object.assign({ w0: book('w0', 30) }, books), profile, own: true });
        if (!first) {
            await watched(t);
        }
        return { t, books, gates };
    };
    const comes = async (gates, id) => {
        gates[id]();
        await turns();
    };
    for (const press of ['Stop', 'Pause']) {
        // The older of two starts over (its own start reported) while the newer is still on its way, over 15 s.
        const { t, books, gates } = await slowBooks(['b2', 'c3']);
        t.pm.play({ items: [books.b2] });
        t.clock(5000);
        t.pm.play({ items: [books.c3] });
        await turns();
        t.clock(20000);
        await comes(gates, 'b2');
        const older = t.hub.item() === books.b2 && who(t) === 'dogear';
        if (press === 'Stop') {
            await t.pm.stop();
        } else {
            t.pm.pause();
        }
        await turns();
        t.clock(3000);
        await comes(gates, 'c3');
        check(`two books over 15 s on their way, the older one's starts, then ${press}: ${press === 'Stop' ? 'the newer doesn\'t play' : 'the older is paused'}`,
            older && (press === 'Stop' ? t.hub.item() === null && notPlayed(t) === 1 : reportsOf(t, 'start', 'c3').length < 2), { older, item: t.hub.item() && t.hub.item().Id, notPlayed: notPlayed(t) });
        done(t, 'the older of two slow books starts, then ' + press);
    }
    for (const again of ['Next', 'Play']) {
        for (const press of ['Stop', 'Pause']) {
            // Next (or Play) pressed again while the file is on its way: jellyfin-web drops that one (line 3617), and the
            // file still comes.
            const { t, books, gates } = await slowBooks(['b2', 'c3']);
            const A = book('w1', 30);
            t.pm.play({ items: [A, books.b2, books.c3] });
            await turns();
            t.pm.nextTrack();
            await turns();
            t.clock(2000);
            Promise.resolve(again === 'Next' ? t.pm.nextTrack() : t.pm.play({ items: [books.c3] })).catch(() => {});
            await turns();
            t.clock(17000);
            if (press === 'Stop') {
                await t.pm.stop();
            } else {
                t.pm.pause();
            }
            await comes(gates, 'b2');
            const item = t.hub.item();
            check(`Next to a slow file, ${again} again, then ${press} 17 s on: ${press === 'Stop' ? 'it doesn\'t play' : 'it starts paused'}`,
                press === 'Stop' ? item === null && notPlayed(t) === 1 : item === books.b2 && t.el().paused === true, { item: item && item.Id, paused: t.el().paused, notPlayed: notPlayed(t) });
            done(t, `Next, ${again} again, ${press}`);
        }
    }
    for (const same of [false, true]) {
        // Two starts on their way (two books, or DogEar's own sent again), a Stop, and their files coming 16 s apart.
        const { t, books, gates } = await slowBooks(['b2', 'c3']);
        t.pm.play({ items: [books.b2] });
        t.clock(15100);
        t.pm.play({ items: [same ? books.b2 : books.c3] });
        await turns();
        t.clock(1000);
        await t.pm.stop();
        await comes(gates, 'b2');
        t.clock(16000);
        await comes(gates, 'c3');
        check(`two starts of ${same ? 'a book' : 'two books'} on their way, a Stop, the second file 16 s after the first: neither plays`, t.hub.item() === null && notPlayed(t) === 2,
            { item: t.hub.item() && t.hub.item().Id, notPlayed: notPlayed(t) });
        done(t, 'two starts, a Stop, files 16 s apart');
    }
    for (const press of ['Stop', 'Pause']) {
        // A second book picked from idle while the first one's file loads (its play() has come).
        const g = gatedNext('c3'), B = book('b2', 20), C = book('c3', 30);
        const t = await setup({ items: { w0: book('w0', 30), b2: B, c3: C }, profile: g.profile, durationOf: heldFile('b2') });
        await watched(t);
        t.pm.play({ items: [B] });
        await turns();
        const loading = t.hub.item() === B && t.pm.getCurrentPlayer() == null;
        t.clock(100);
        t.pm.play({ items: [C] });
        await turns();
        t.clock(17000);
        if (press === 'Stop') {
            await t.pm.stop();
        } else {
            t.pm.pause();
        }
        await turns();
        g.release();
        await turns();
        check(`a book's file loading, another picked, ${press} 17 s on: ${press === 'Stop' ? 'neither plays' : 'the second starts paused'}`, loading
            && (press === 'Stop' ? t.hub.item() === null && reportsOf(t, 'start', 'b2').length === 0 : t.hub.item() === C && t.el().paused === true),
        { loading, item: t.hub.item() && t.hub.item().Id, paused: t.el().paused });
        done(t, 'a book loading, another picked, ' + press);
    }
    {
        // The page's first book after a song, a Stop while it is on its way, its start fails; Play again (the same
        // object, as Jellyfin's item page passes it) within 15 s plays.
        const B = book('b2', 20), fails = [];
        const profile = item => (item === B && !fails.length ? new Promise((r, j) => fails.push(j)) : browserProfile());
        const t = await setup({ items: { b2: B }, profile, own: true });
        await t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.play({ items: [B] }).catch(() => {});
        t.clock(50); // the song's stop is told as its fade ends
        await faded();
        await t.pm.stop();
        fails[0](new Error('500'));
        await turns();
        t.clock(3000);
        t.pm.play({ items: [B] }).catch(() => {});
        await turns();
        check('a first book stopped on its way, its start failed, Play again: it plays', t.hub.item() === B && t.el().paused === false && who(t) === 'dogear',
            { item: t.hub.item() && t.hub.item().Id, notPlayed: notPlayed(t), who: who(t) });
        done(t, 'a first book stopped, failed, played again');
    }
    {
        // A SyncPlay group joined before the page's first book: its plays go through the play it found (_localPlay), which
        // this player doesn't watch. One started after a Stop and a failed start plays.
        const { t, books, gates } = await slowBooks(['b2', 'c3'], true);
        const localPlay = t.pm.play;
        localPlay.call(t.pm, { items: [books.b2] }).catch(() => {});
        await turns();
        await t.pm.stop();
        t.deps.events.trigger(t.pm, 'playbackcancelled');
        localPlay.call(t.pm, { items: [books.c3] }).catch(() => {});
        await turns();
        await comes(gates, 'c3');
        check('a group\'s first book stopped on its way, then the group\'s next: it plays', t.hub.item() === books.c3 && t.el().paused === false, { item: t.hub.item() && t.hub.item().Id, notPlayed: notPlayed(t) });
        done(t, 'a group\'s book stopped, then its next');
    }
    {
        // The page's first book on its way, a song picked, then the book's start fails: nothing tells that apart from
        // the song's own failure, so once the song has played a Pause is still taken for the book's, until a Stop (a limit).
        const B = book('b2', 20), fails = [];
        const t = await setup({ items: { b2: B }, profile: item => (item === B ? new Promise((yes, no) => fails.push(no)) : browserProfile()), own: true });
        t.pm.play({ items: [B] }).catch(() => {});
        await turns();
        t.clock(1000);
        const start = t.own.audio.getDeviceProfile;
        let go = null;
        t.own.audio.getDeviceProfile = function () { return new Promise(yes => { go = () => yes(start.apply(this, arguments)); }); };
        t.pm.play({ items: [song('s1')] }).catch(() => {});
        await turns();
        fails[0](new Error('500'));
        await turns();
        go();
        await turns();
        const plays = playsSong(t, 's1');
        t.own.end();
        await turns();
        t.clock(20000);
        t.pm.pause();
        const paused = t.player.paused();
        await t.pm.stop();
        t.pm.pause();
        check('the page\'s first book fails as a song starts, the song ends, then a Pause (a limit): kept for the next book, but not after a Stop', plays && paused === true && t.player.paused() === false,
            { plays, paused, afterStop: t.player.paused() });
        done(t, 'a first book fails as a song starts');
    }
    {
        // Two books picked within a song's fade: the first play hangs for good in Jellyfin's player (its second stop ends
        // the fade under way). Once the second book has played, a Pause is still taken for the first one's, until a Stop (a limit: no event tells).
        const B = book('b2', 20), C = book('c3', 30);
        const t = await setup({ items: { w0: book('w0', 30), b2: B, c3: C }, own: true });
        await watched(t);
        await t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.play({ items: [B] }).catch(() => {});
        await turns();
        t.clock(100);
        t.pm.play({ items: [C] }).catch(() => {});
        await faded();
        await turns();
        const plays = t.hub.item() === C;
        t.media.finish(t.el());
        await turns();
        t.clock(60000);
        t.pm.pause();
        const paused = t.player.paused(), held = t.hub.item();
        await t.pm.stop();
        t.pm.pause();
        check('two books picked within a song\'s fade, the second played to its end, then a Pause (a limit): kept for the next book, but not after a Stop',
            plays && held === null && paused === true && t.player.paused() === false, { plays, item: held && held.Id, paused, afterStop: t.player.paused() });
        done(t, 'two books within a fade');
    }
    {
        // DogEar's own start, its profile asked over 15 s after the press (a slow bitrate test), given up on: its play(),
        // refused, ends it for a Pause too.
        const B = book('b2', 20), held = [];
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, profile: item => (item === B ? new Promise(yes => held.push(() => yes(browserProfile()))) : browserProfile()) });
        await watched(t);
        t.pm.play({ items: [B], aspectRatio: 'dogear-7' }).catch(() => {});
        t.clock(16000); // before it asks
        await turns();
        t.hub.giveUp(7);
        t.clock(1000);
        held[0]();
        await turns();
        t.clock(20000);
        t.pm.pause();
        check('a start given up on, its profile asked late, refused, then a Pause: nothing is paused', t.hub.item() === null && t.player.paused() === false,
            { item: t.hub.item() && t.hub.item().Id, paused: t.player.paused() });
        done(t, 'given up on, its profile asked late');
    }
    {
        // Next to a slow file, Next again (jellyfin-web drops it with no event: it throws at line 3617), then the file's
        // start fails: nothing is on its way.
        const B = book('b2', 20), fails = [];
        const t = await setup({ items: { a1: book('a1', 30), b2: B, c3: book('c3', 30) }, profile: item => (item === B ? new Promise((yes, no) => fails.push(no)) : browserProfile()) });
        await t.pm.play({ items: [book('a1', 30), B, book('c3', 30)] });
        await turns();
        t.pm.nextTrack();
        await turns();
        t.clock(2000);
        Promise.resolve(t.pm.nextTrack()).catch(() => {});
        await turns();
        t.clock(17000);
        fails[0](new Error('500'));
        await turns();
        t.pm.pause();
        check('Next to a slow file, Next again, its start fails, then a Pause: nothing is paused', t.hub.item() === null && t.player.paused() === false, { paused: t.player.paused() });
        done(t, 'Next twice, the file fails');
    }
    for (const press of ['Pause', 'Stop']) {
        // A book picked as another one's file loads, its own on its way for over 15 s: jellyfin-web reports the first
        // one's start all the same, its play() aborted, which leaves the second one's way here be.
        const A = book('a1', 30), C = book('c3', 30), g = gatedNext('c3');
        const t = await setup({ items: { w0: book('w0', 30), a1: A, c3: C }, profile: g.profile, durationOf: heldFile('a1') });
        await t.pm.play({ items: [book('w0', 30)] });
        await turns();
        t.pm.play({ items: [A] }).catch(() => {});
        await turns();
        t.pm.play({ items: [C] }).catch(() => {});
        await turns();
        t.clock(20000);
        t.pm[press.toLowerCase()]();
        g.release();
        await turns();
        check('a book picked as another loads, a ' + press + ' 20 s into its way here: it ' + (press === 'Pause' ? 'comes paused' : 'isn\'t played, and the player is let go'),
            press === 'Pause' ? t.hub.item() === C && t.el().paused === true : t.hub.item() === null && notPlayed(t) === 1 && !t.pm.getCurrentPlayer(), { player: !!t.pm.getCurrentPlayer(), item: t.hub.item() && t.hub.item().Id, paused: t.el().paused });
        done(t, 'a book picked as another loads, ' + press);
    }
    for (const second of ['a song', 'a quick book']) {
        // A slow book, something else picked meanwhile that plays and ends first: the book still comes, so a Pause is its.
        const B = book('b2', 20), C = book('c3', 30), g = gatedNext('b2');
        const t = await setup({ items: { b2: B, c3: C }, profile: g.profile, own: true });
        t.pm.play({ items: [B] }).catch(() => {});
        await turns();
        t.clock(1000);
        await t.pm.play({ items: [second === 'a song' ? song('s1') : C] });
        await turns();
        const plays = second === 'a song' ? playsSong(t, 's1') : t.hub.item() === C;
        if (second === 'a song') {
            t.own.end();
        } else {
            t.media.finish(t.el());
        }
        await turns();
        t.clock(20000);
        t.pm.pause();
        g.release();
        await turns();
        check('a slow book, ' + second + ' played to its end meanwhile, then a Pause: the book comes paused', plays && t.hub.item() === B && t.el().paused === true,
            { plays, item: t.hub.item() && t.hub.item().Id, paused: t.el().paused });
        done(t, 'a slow book, ' + second + ' meanwhile');
    }
    for (const from of ['a song', 'a book']) {
        // A book stopped while its file loads, Play pressed again (the same object) 3 s later: it plays.
        const B = book('b2', 20);
        const t = await setup({ items: { a1: book('a1', 30), b2: B }, own: true, durationOf: heldFile('b2') });
        await t.pm.play({ items: [from === 'a song' ? song('s1') : book('a1', 30)] });
        await turns();
        t.pm.play({ items: [B] }).catch(() => {});
        await (from === 'a song' ? faded() : turns());
        const loading = t.hub.item() === B && t.el().paused === false;
        await t.pm.stop();
        await turns();
        const stopped = t.hub.item() === null;
        t.clock(3000);
        t.pm.play({ items: [B] }).catch(() => {});
        await turns();
        check(`after ${from}, a book stopped as its file loads, then Play again: it plays`, loading && stopped && t.hub.item() === B && t.el().paused === false,
            { loading, stopped, item: t.hub.item() && t.hub.item().Id, notPlayed: notPlayed(t) });
        done(t, 'a book stopped as it loads, played again');
    }
    {
        // A stopped book's start fails while another is on its way: that one is still on its way, for a Pause too.
        const B = book('b2', 20), C = book('c3', 30), held = {};
        const profile = item => (item === B || item === C ? new Promise((yes, no) => { held[item.Id] = { yes: () => yes(browserProfile()), no }; }) : browserProfile());
        const t = await setup({ items: { b2: B, c3: C }, profile });
        t.pm.play({ items: [B] }).catch(() => {});
        await turns();
        await t.pm.stop();
        t.clock(1000);
        t.pm.play({ items: [C] }).catch(() => {});
        await turns();
        t.clock(17000);
        held.b2.no(new Error('500'));
        await turns();
        t.pm.pause();
        held.c3.yes();
        await turns();
        check('a stopped book\'s start fails while another is on its way, then a Pause: the other starts paused', t.hub.item() === C && t.el().paused === true,
            { item: t.hub.item() && t.hub.item().Id, paused: t.el().paused });
        done(t, 'a stopped book fails, another comes, Pause');
    }
    {
        // The queue's last book on its way, Next (there is none), then its start fails, over 15 s on: nothing is on its way.
        const B = book('b2', 20), fails = [];
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, profile: item => (item === B ? new Promise((yes, no) => fails.push(no)) : browserProfile()) });
        await watched(t);
        t.pm.play({ items: [B] }).catch(() => {});
        await turns();
        t.pm.nextTrack();
        t.clock(17000);
        fails[0](new Error('500'));
        await turns();
        t.pm.pause();
        check('the last book on its way, Next, then its start fails, then a Pause: nothing is paused', t.player.paused() === false, { paused: t.player.paused() });
        done(t, 'the last book on its way, Next, fails');
    }
    // Starts whose answers each come, or fail, when told: held(t, id, n) is the n-th profile asked for item id.
    const heldStarts = async (items, ids) => {
        const asks = {};
        const profile = (item, options) => (!options && item && ids.includes(item.Id)
            ? new Promise((yes, no) => { (asks[item.Id] = asks[item.Id] || []).push({ yes: () => yes(browserProfile()), no: () => no(new Error('500')) }); }) : browserProfile());
        const t = await setup({ items: Object.assign({ w0: book('w0', 30) }, items), profile, own: true });
        await watched(t);
        return { t, answer: async (id, n, how) => { asks[id][n][how](); await turns(); }, asks };
    };
    const pick = async (t, item, options) => {
        t.pm.play(Object.assign({ items: [].concat(item) }, options)).catch(() => {});
        await turns();
        t.clock(1000);
    };
    {
        // Two Stops at once as a book's file loads: its start isn't reported.
        const B = book('b2', 20);
        const t = await setup({ items: { w0: book('w0', 30), b2: B }, durationOf: heldFile('b2') });
        await watched(t);
        await pick(t, B);
        t.pm.stop();
        t.pm.stop();
        await turns();
        check('two Stops at once as a book\'s file loads: no start is reported, no player left', reportsOf(t, 'start', 'b2').length === 0 && t.pm.getCurrentPlayer() == null,
            { starts: reportsOf(t, 'start', 'b2').length, who: who(t) });
        done(t, 'two Stops at once');
    }
    {
        // A book stopped on its way, then started at another place, both answers coming: it ends up at that place.
        const B = book('b2', 30), { t, answer } = await heldStarts({ b2: B }, ['b2']);
        await pick(t, B);
        await t.pm.stop();
        await pick(t, B, { startPositionTicks: 10 * MIN });
        await answer('b2', 0, 'yes');
        await answer('b2', 1, 'yes');
        check('a book stopped on its way, started again at 10:00: it plays from there', /#t=600/.test(t.el().getAttribute('src') || '') && notPlayed(t) === 0 && t.hub.changing() === 0,
            { src: t.el().getAttribute('src'), notPlayed: notPlayed(t), changing: t.hub.changing() });
        done(t, 'stopped, started at another place');
    }
    {
        // A start that failed, Play again, stopped much later: a Pause then isn't for a file on its way.
        const B = book('b2', 30), { t, answer } = await heldStarts({ b2: B }, ['b2']);
        await pick(t, B);
        await answer('b2', 0, 'no');
        t.clock(20000);
        await pick(t, B);
        await answer('b2', 1, 'yes');
        const plays = t.hub.item() === B;
        t.media.finish(t.el());
        await turns();
        t.clock(20000);
        t.pm.pause();
        check('a book\'s start failed, Play again, played to its end, then a Pause: nothing is paused', plays && t.hub.item() === null && t.player.paused() === false,
            { plays, item: t.hub.item() && t.hub.item().Id, paused: t.player.paused() });
        done(t, 'failed, played again, ended');
    }
    for (const stopped of [true, false]) {
        // A newer book's start fails while an older one, stopped or not, is still on its way: only the older one's
        // Pause counts, and nothing is left behind.
        const B = book('b2', 30), C = book('c3', 30), { t, answer } = await heldStarts({ b2: B, c3: C }, ['b2', 'c3']);
        await pick(t, B);
        if (stopped) {
            await t.pm.stop();
        }
        await pick(t, C);
        t.clock(17000);
        await answer('c3', 0, 'no');
        t.pm.pause();
        const paused = t.player.paused();
        await answer('b2', 0, 'yes');
        const item = t.hub.item(), elPaused = t.el().paused;
        check(`a book on its way${stopped ? ', stopped' : ''}, a newer one's start fails, then a Pause: ${stopped ? 'nothing is paused, nor plays' : 'the first starts paused'}`,
            stopped ? !paused && item === null : paused && item === B && elPaused, { paused, item: item && item.Id, elPaused });
        done(t, 'a newer start fails' + (stopped ? ', the older stopped' : ''));
    }
    {
        // A book on its way, then a song picked whose start fails 17 s on, then a Pause: the book starts paused.
        const B = book('b2', 30), { t, answer } = await heldStarts({ b2: B, s1: song('s1') }, ['b2']);
        await pick(t, B);
        let no = null;
        t.own.audio.getDeviceProfile = () => new Promise((yes, fail) => { no = fail; });
        await pick(t, song('s1'));
        t.clock(17000);
        no(new Error('500'));
        await turns();
        t.pm.pause();
        await answer('b2', 0, 'yes');
        check('a book on its way, a song\'s start fails 17 s on, then a Pause: the book starts paused', t.hub.item() === B && t.el().paused === true,
            { item: t.hub.item() && t.hub.item().Id, paused: t.el().paused });
        done(t, 'a song fails while a book is on its way');
    }
    {
        // The page's first book gives way to a song that started meanwhile: its file isn't on its way any more, however
        // long the song plays.
        const B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { b2: B }, profile: g.profile, own: true });
        t.pm.play({ items: [B] });
        await turns();
        await t.pm.play({ items: [song('s1')] });
        await turns();
        g.release();
        await turns();
        const song1 = playsSong(t, 's1') && t.hub.item() === null;
        await t.pm.stop();
        const events = ownEvents(t);
        t.pm.pause();
        check('the page\'s first book gives way to a song, that song stopped, then a Pause: nothing of this player\'s', song1 && events.length === 0 && t.player.paused() === false,
            { song1, events, who: who(t) });
        done(t, 'a first book gave way, then a Pause');
    }
    {
        // Two plays of books on their way, over 15 s, and a Stop: neither plays, though the second to come is the older.
        const A = book('a1', 30), B = book('b2', 20), C = book('c3', 10), g = gatedProfile(item => !!item && item.Id !== 'a1');
        const t = await setup({ items: { a1: A, b2: B, c3: C }, profile: g.profile });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        t.pm.play({ items: [B] });
        await turns();
        t.pm.play({ items: [C] });
        await turns();
        t.clock(17000);
        await t.pm.stop();
        t.clock(17000);
        g.release();
        await turns();
        check('two books over 15 s on their way, then Stop: neither plays', t.hub.item() === null && notPlayed(t) === 2, { item: t.hub.item() && t.hub.item().Id, notPlayed: notPlayed(t) });
        await t.pm.play({ items: [A] });
        await turns();
        check('... and a book played after it does', t.hub.item() === A && t.el().paused === false, { item: t.hub.item() && t.hub.item().Id });
        done(t, 'two slow books, then Stop');
    }
    for (const second of ['a song', 'a book']) {
        for (const ended of [false, true]) {
            // A second play begun while the book's file loads after a song (lost by jellyfin-web until the change ends:
            // wcf-bug-second-play-during-change-lost), then a Pause: while that play is on its way, or once it has
            // ended.
            const A = book('a1', 30), B = book('b2', 20), C = book('c3', 10);
            const g = gatedProfile(item => !ended && !!item && (item.Id === 's9' || item.Id === 'c3'));
            const t = await setup({ items: { a1: A, b2: B, c3: C }, own: true, durationOf: heldFile('b2', 'c3'), profile: g.profile });
            await t.pm.play({ items: [A] });
            await turns();
            await t.pm.stop();
            t.pm.play({ items: [song('s1')] });
            await turns();
            t.pm.play({ items: [B] });
            await faded();
            const loading = t.hub.item() === B && leftEmpty(t);
            const events = ownEvents(t), n0 = t.pm.reports.length;
            playLost(t, second === 'a song' ? song('s9') : C);
            if (ended) {
                await turns();
            }
            t.pm.pause();
            await turns();
            const after = { cur: who(t), events: events.slice(), src: t.el().getAttribute('src') !== null, elPaused: t.el().paused, item: t.hub.item() && t.hub.item().Id };
            g.release();
            await turns();
            const b2At = t.pm.reports.slice(n0).filter(r => r.ItemId === 'b2').map(r => r.kind + '@' + Math.round((r.PositionTicks || 0) / TICKS));
            const later = { cur: who(t), item: t.hub.item() && t.hub.item().Id, elPaused: t.el().paused, ownPlays: t.own.plays.join() };
            if (ended) {
                check(`a song, then a book, ${second} played while its file loads and ended, then Pause: the book starts paused here`,
                    loading && after.cur === 'dogear' && after.events.join() === 'pause' && after.item === 'b2' && after.elPaused
                    && later.cur === 'dogear' && later.item === 'b2' && later.elPaused && later.ownPlays === 's1', { loading, after, later });
            } else {
                // The Pause pauses the loading book. A song picked since is the newer play, bound for another player: the
                // book is over, and nothing is reported for it (losesLate). For a book its start is answered (paused, this
                // player current), and the second play's change then stops it. What comes next is the second play's.
                const next = second === 'a song' ? later.cur === 'jellyfin' && later.ownPlays === 's1,s9'
                    : later.cur === 'dogear' && later.item === 'c3' && later.ownPlays === 's1';
                const reported = second === 'a song' ? after.events.length === 0 && b2At.length === 0
                    : after.events.join() === 'pause,stopped' && b2At.every(k => /@0$/.test(k)) && b2At.filter(k => /^stopped/.test(k)).length === 1;
                check(`a song, then a book, ${second} played while its file loads, Pause at once: the book stops, then ${second === 'a song' ? 'the song' : 'that book'} plays; `
                    + (second === 'a song' ? 'nothing is reported for the book' : 'the first book\'s reports at its own place'),
                    loading && !after.src && after.item === null && next && reported, { loading, after, later, b2At });
            }
            done(t, 'pause: a second play while a book loads after a song');
        }
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: a seek or a skip as a book's file comes
    // As a Pause (above): a seek or a skip naming no player, or Jellyfin's left with nothing loaded, while a book's file
    // loads goes to that player or none, and is lost (dogear-bug-seek-rate-while-loading-lost). Once the file's play()
    // has come it is passed on naming this player. A speed isn't (audiobooks.js would put the saved one back): it goes
    // on as it came. fastForward and rewind are the fake's (options.skips, playbackmanager.js 12.4 lines 3974-3995:
    // skips of 30 s and 10 s).
    // A seek before the element can seek is a new stream from there, which interrupts the first one's play() (as for
    // DogEar's own seek of a loading book): the book's start is reported once, for the stream that plays.
    // [what, the call, where the book plays from (s)]
    const seekCalls = [['a seek to 1:00', pm => pm.seek(60 * TICKS), 60], ['a seek in ms to 1:00 (seekMs)', pm => pm.seekMs(60000), 60],
        ['a skip forward', pm => pm.fastForward(), 30], ['a skip back', pm => pm.rewind(), 0]];
    const seekCases = [];
    for (const after of ['idle', 'a song']) {
        seekCalls.forEach(([how, call, at]) => seekCases.push({ after, how, call, at }));
    }
    for (const { after, how, call, at } of seekCases) {
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, own: true, durationOf: heldFile('b2') });
        const starts = [];
        t.hub.started = info => starts.push(info.itemId + ' ' + info.outcome);
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        if (after === 'a song') {
            await t.pm.play({ items: [song('s1')] });
            await turns();
        }
        t.pm.play({ items: [B] });
        await faded();
        const loading = t.hub.item() === B && t.el().readyState === 0 && who(t) === (after === 'a song' ? 'jellyfin' : null);
        let threw = null;
        try {
            call(t.pm);
        } catch (e) {
            threw = String(e);
        }
        await turns();
        if (t.el().getAttribute('src') !== null && t.el().readyState === 0) {
            t.media.metadata(t.el(), 1200);
        }
        await turns();
        t.clock(2000);
        await turns();
        check(`after ${after}, ${how} naming no player while a book's file loads: passed on here, the book plays from ${at} s`,
            loading && threw === null && t.hub.item() === B && t.el().paused === false && who(t) === 'dogear' && near(t.el().currentTime, at, 2)
            && t.el().playbackRate === 1 && last(starts) === 'b2 started' && reportsOf(t, 'start', 'b2').length === 1,
            { loading, threw, cur: who(t), time: t.el().currentTime, rate: t.el().playbackRate, starts, item: t.hub.item() && t.hub.item().Id });
        done(t, `seek or skip as a file comes: ${after}, ${how}`);
    }
    for (const after of ['idle', 'a song']) {
        // A skip passed on as the book's file loads has the book change its stream: the new stream's load interrupts the
        // first one's play() (AbortError, at once in Chromium: a task queued at the load), and jellyfin-web makes this
        // player current (onPlaybackStarted, playbackmanager.js 12.4 line 3366). A Stop once the new stream's play() has
        // come goes to this player, and the book doesn't play when its file comes.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, own: true, durationOf: heldFile('b2') });
        const starts = [];
        t.hub.started = info => starts.push(info.itemId + ' ' + info.outcome);
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        if (after === 'a song') {
            await t.pm.play({ items: [song('s1')] });
            await turns();
        }
        t.pm.play({ items: [B] });
        await faded();
        const loading = t.hub.item() === B && t.el().readyState === 0 && who(t) === (after === 'a song' ? 'jellyfin' : null);
        const play = t.player.play;
        let plays = 0;
        t.player.play = function () {
            plays++;
            return play.apply(this, arguments);
        };
        t.pm.fastForward();
        await turns(10);
        t.player.play = play;
        const current = who(t); // the first stream's play(), interrupted by the new one's load, made this player current
        await t.pm.stop();
        await turns(10);
        if (t.el().getAttribute('src') !== null && t.el().readyState === 0) {
            t.media.metadata(t.el(), 1200);
        }
        await turns();
        t.clock(2000);
        await turns();
        const playing = t.el().getAttribute('src') !== null && t.el().paused === false;
        check(`after ${after}, a skip passed on while a book's file loads, then Stop once its new stream's play() came: the book doesn't play`,
            loading && plays === 1 && current === 'dogear' && !playing && !starts.includes('b2 started') && (t.hub.item() === null || who(t) !== 'dogear'),
            { loading, plays, current, playing, starts, cur: who(t), item: t.hub.item() && t.hub.item().Id, ownPlays: t.own.plays.join() });
        done(t, `seek or skip as a file comes: ${after}, then Stop`);
    }
    {
        // A seek naming Jellyfin's left-behind player (the bar's slider: seekPercent works out its ticks from that empty
        // player, 0, playbackmanager.js 12.4 lines 4011-4017) isn't the book's: it goes on as it came, and the book plays
        // from where it was started.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, own: true, durationOf: heldFile('b2') });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        await t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.play({ items: [B], startPositionTicks: 5 * MIN });
        await faded();
        const loading = t.hub.item() === B && t.el().readyState === 0 && who(t) === 'jellyfin';
        try { t.pm.seek(0, t.own.audio); } catch (e) { /* lost, as jellyfin-web loses it */ }
        await turns();
        t.media.metadata(t.el(), 1200);
        await turns();
        t.clock(2000);
        await turns();
        check('after a song, a seek naming Jellyfin\'s left-behind player while a book\'s file loads: not taken here, the book plays from its start place',
            loading && t.hub.item() === B && who(t) === 'dogear' && near(t.el().currentTime, 300, 2), { loading, cur: who(t), time: t.el().currentTime });
        done(t, 'seek or skip as a file comes: a seek naming the left-behind player');
    }
    {
        // A speed naming none while a book's file loads after a song goes on as it came (a limit: audiobooks.js would put
        // the book's saved speed back): to Jellyfin's player, not the book.
        const A = book('a1', 30), B = book('b2', 20);
        const t = await setup({ items: { a1: A, b2: B }, own: true, durationOf: heldFile('b2') });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        await t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.play({ items: [B] });
        await faded();
        const loading = t.hub.item() === B && t.el().readyState === 0 && who(t) === 'jellyfin';
        let rated = null;
        t.own.audio.setPlaybackRate = r => { rated = r; };
        t.pm.setPlaybackRate(1.5);
        t.media.metadata(t.el(), 1200);
        await turns();
        check('after a song, a speed naming none while a book\'s file loads: goes on as it came, the book plays at 1x',
            loading && rated === 1.5 && who(t) === 'dogear' && t.el().playbackRate === 1 && t.player.getPlaybackRate() === 1,
            { loading, rated, rate: t.el().playbackRate, cur: who(t) });
        done(t, 'seek or skip as a file comes: a speed, not passed on');
    }
    // ---------------------------------------------------------------- Jellyfin's bugs: a failing playbackstop listener
    const nowPlayingThrows = () => { throw new TypeError('Cannot read properties of undefined (reading \'Type\')'); };
    // jellyfin-web's Stop, and what escaped from it (null: nothing).
    const stopThrough = async t => {
        try {
            await t.pm.stop();
            return null;
        } catch (e) {
            return e;
        }
    };
    {
        // Now Playing open on a phone: its playbackstop listener on the player throws (remotecontrol.js).
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A] });
        await turns();
        let backs = 0, after = 0;
        t.deps.appRouter.back = () => { backs++; };
        t.deps.events.on(t.player, 'playbackstop', nowPlayingThrows);
        t.deps.events.on(t.player, 'playbackstop', () => { after++; });
        t.w.location.hash = '#/queue';
        const escaped = await stopThrough(t);
        await turns();
        check('playbackstop listener failing: nothing escapes into jellyfin-web\'s stop handling', escaped === null, String(escaped));
        check('playbackstop listener failing: the listeners after it still run', after === 1);
        check('playbackstop listener failing: playbackManager\'s own playbackstop goes out, nothing stays current', t.pm.stops.length === 1 && t.pm.getCurrentPlayer() === null);
        check('playbackstop listener failing: Now Playing\'s step back is taken', backs === 1);
        check('playbackstop listener failing: the error still reaches the console', t.errors.length === 1 && /reading 'Type'/.test(t.errors[0]), t.errors);
        t.errors.length = 0;
        done(t, 'playbackstop guard');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A] });
        await turns();
        let backs = 0;
        t.deps.appRouter.back = () => { backs++; };
        t.deps.events.on(t.player, 'playbackstop', () => { t.deps.appRouter.back(); });
        t.deps.events.on(t.player, 'playbackstop', nowPlayingThrows);
        t.w.location.hash = '#/queue';
        await stopThrough(t);
        await turns();
        check('playbackstop listener failing: no second step back when one was taken', backs === 1 && t.pm.getCurrentPlayer() === null);
        t.errors.length = 0;
        done(t, 'playbackstop guard back taken');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A] });
        await turns();
        let backs = 0;
        t.deps.appRouter.back = () => { backs++; };
        t.deps.events.on(t.player, 'playbackstop', nowPlayingThrows);
        t.w.location.hash = '#/home';
        await stopThrough(t);
        await turns();
        check('playbackstop listener failing: no step back away from Now Playing', backs === 0 && t.pm.getCurrentPlayer() === null);
        t.errors.length = 0;
        const other = {}, events = t.deps.events;
        events.on(other, 'playbackstop', nowPlayingThrows);
        let thrown = false;
        try {
            events.trigger(other, 'playbackstop', [{}]);
        } catch (e) {
            thrown = true;
        }
        check('playbackstop listener failing: another player\'s events go on as they are', thrown);
        const trigger = events.trigger;
        new t.Player(t.deps); // eslint-disable-line no-new
        check('playbackstop guard: Events.trigger wrapped once', events.trigger === trigger);
        done(t, 'playbackstop guard elsewhere');
    }
    {
        // Listeners that come and go as the event goes round (utils/events.ts 12.4 lines 41-48): each registered as it
        // began is called once, with the player as this; one taken off by itself or by another is off for good, one put on is called from the next.
        const t = await setup({ items: {} });
        const events = t.deps.events, player = t.player, calls = [];
        const once = function (e, info) { calls.push(['once', this === player, e.type, info.n].join()); events.off(player, 'playbackstop', once); };
        const late = () => calls.push('late');
        const last = () => calls.push('last');
        const puts = () => { calls.push('puts'); events.on(player, 'playbackstop', late); events.off(player, 'playbackstop', puts); events.off(player, 'playbackstop', last); };
        [once, puts, nowPlayingThrows, last].forEach(fn => events.on(player, 'playbackstop', fn));
        events.trigger(player, 'playbackstop', [{ n: 1 }]);
        const first = calls.splice(0).join(' ');
        events.trigger(player, 'playbackstop', [{ n: 2 }]);
        await turns();
        check('playbackstop guard: listeners put on and taken off as the event goes round, as with Jellyfin\'s own', first === 'once,true,playbackstop,1 puts last'
            && calls.join(' ') === 'late', { first, second: calls.join(' ') });
        t.errors.length = 0;
        done(t, 'playbackstop guard, listeners that come and go');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A] });
        await turns();
        t.deps.events.on(t.player, 'stopped', () => { throw new Error('a stopped listener failing'); });
        let failed = false;
        try {
            await t.pm.stop();
        } catch (e) {
            failed = true; // out of jellyfin-web's stop, as before
        }
        check('stopped listener failing: the player is still stopped', failed && t.hub.item() === null && t.player.currentSrc() === null);
        done(t, 'stopped listener failing');
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: the TV remote's Pause key
    function pauseKey(w, init) {
        const e = new w.KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, init));
        Object.defineProperty(e, 'keyCode', { value: 19 });
        w.document.body.dispatchEvent(e);
        return e;
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        await t.pm.play({ items: [A] });
        await turns();
        const el = t.el();
        pauseKey(t.w, { code: '' });
        await turns();
        check('pause key: LG\'s Pause (keyCode 19, no code) pauses the book', el.paused === true && logged(t, 'pause key').length === 1);
        t.player.unpause();
        await turns();
        pauseKey(t.w, { code: 'Pause' });
        await turns();
        check('pause key: one with its name is jellyfin-web\'s', el.paused === false);
        const handled = e => { if (e.keyCode === 19) { e.preventDefault(); } };
        t.w.addEventListener('keydown', handled);
        pauseKey(t.w, { code: '' });
        await turns();
        check('pause key: one jellyfin-web handled is left to it', el.paused === false);
        t.w.removeEventListener('keydown', handled);
        await t.pm.stop();
        pauseKey(t.w, { code: '' });
        await turns();
        check('pause key: nothing with no book', logged(t, 'pause key').length === 1);
        done(t, 'pause key');
    }
    {
        // Between two items of Jellyfin's own player (songs after a book), the key is left to jellyfin-web: nothing kept here.
        const A = book('a1', 30), g = gatedNext('s2');
        const t = await setup({ items: { a1: A }, profile: g.profile, own: true });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.play({ items: [song('s2')] });
        await turns();
        const between = t.pm.getCurrentPlayer() === t.own.audio && t.hub.changing() > 0 && t.hub.item() === null;
        pauseKey(t.w, { code: '' });
        await turns();
        check('pause key: between two items of another player, nothing kept here', between && t.player.paused() === false && logged(t, 'pause key').length === 0,
            { between, paused: t.player.paused() });
        g.release();
        await turns();
        done(t, 'pause key, another player');
    }
    {
        // Between two files of a book (the next one's PlaybackInfo on its way): the key keeps the Pause for it, as Jellyfin's
        // Pause does there (see "a pause between two files").
        const A1 = book('a1', 30), A2 = book('a2', 30), g = gatedNext('a2');
        const t = await setup({ items: { a1: A1, a2: A2 }, profile: g.profile });
        await t.pm.play({ items: [A1, A2] });
        await turns();
        const el = t.el();
        t.media.advance(el, 5);
        t.media.finish(el);
        await turns();
        pauseKey(t.w, { code: '' });
        await turns();
        const kept = t.hub.item() === null && t.player.paused() === true && logged(t, 'pause key').length === 1;
        g.release();
        await turns();
        check('pause key: between two files of a book, kept: the next file starts paused', kept && t.hub.item() === A2 && el.paused === true
            && t.player.paused() === true, { kept, item: t.hub.item() && t.hub.item().Id, elPaused: el.paused });
        done(t, 'pause key between files');
    }
    for (const after of ['idle', 'a song']) {
        // A book's file on its way (before its play() arrives), from idle or after a song: the key is taken here as
        // jellyfin-web's own Pause is then (see "a pause as a file comes"), and the book starts paused.
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile, own: true, durationOf: heldFile('b2') });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        if (after === 'a song') {
            await t.pm.play({ items: [song('s1')] });
            await turns();
        }
        t.pm.play({ items: [B] });
        await faded();
        const onItsWay = t.hub.item() === null && who(t) === (after === 'a song' ? 'jellyfin' : null);
        pauseKey(t.w, { code: '' });
        await turns();
        g.release();
        await turns();
        t.media.metadata(t.el(), 1200);
        await turns();
        check(`pause key: a book's file on its way after ${after}: the book starts paused`, onItsWay && t.hub.item() === B && t.el().paused === true
            && t.player.paused() === true && logged(t, 'pause key').length === 1 && !t.own.pauses,
            { onItsWay, item: t.hub.item() && t.hub.item().Id, paused: t.el().paused, keys: logged(t, 'pause key').length });
        done(t, 'pause key as a book comes');
    }
    for (const [id, mine] of [['htmlvideoplayer', true], ['mpvaudioplayer', true], ['a remote device', false]]) {
        // Any local player left current with nothing loaded: its Pause would be lost there. Never a remote
        // device's, nor one with a queue of its own ("a local player with a queue of its own", above).
        const A = book('a1', 30), B = book('b2', 20), g = gatedNext('b2');
        const t = await setup({ items: { a1: A, b2: B }, profile: g.profile, own: true, durationOf: heldFile('b2') });
        await t.pm.play({ items: [A] });
        await turns();
        await t.pm.stop();
        const left = id === 'mpvaudioplayer' ? t.own.audio : t.own.video;
        left.id = id; // the audio player stands for mpv's; the video player has this id already
        await t.pm.play({ items: [left === t.own.audio ? song('s1') : video('v1')] });
        await turns();
        t.pm.play({ items: [B] });
        await faded();
        const onItsWay = t.hub.item() === null && leftEmpty(t, left);
        if (!mine) {
            left.isLocalPlayer = false;
        }
        t.pm.pause();
        await turns();
        const kept = t.player.paused();
        g.release();
        await turns();
        check(`${id} left with nothing loaded: a Pause naming none ${mine ? 'is taken here' : 'goes to it, not taken here'}`,
        onItsWay && kept === mine, { id, onItsWay, kept });
        done(t, 'pause: a player left with nothing loaded, ' + id);
    }

    // ---------------------------------------------------------------- Jellyfin's bugs: KDE Plasma's media controls
    // The Plasma Browser Integration's page script, as it shims navigator.mediaSession (own setActionHandler, metadata
    // and playbackState); its content script's pagehide listener on window.
    function plasmaShim(w) {
        const shim = { actions: [], metadataSets: [], callbacks: {}, metadata: null, playbackState: 'none' };
        const session = {};
        session.setActionHandler = (name, cb) => {
            shim.actions.push([name, !!cb]);
            if (cb) { shim.callbacks[name] = cb; } else { delete shim.callbacks[name]; }
        };
        Object.defineProperty(session, 'metadata', { get: () => shim.metadata, set: m => { shim.metadataSets.push(m); shim.metadata = m; } });
        Object.defineProperty(session, 'playbackState', { get: () => shim.playbackState, set: s => { shim.playbackState = s; } });
        Object.defineProperty(w.navigator, 'mediaSession', { value: session, configurable: true });
        shim.session = session;
        shim.gone = 0;
        w.addEventListener('pagehide', () => { shim.gone++; });
        return shim;
    }
    function pageChange(w) {
        const view = w.document.createElement('div');
        view.className = 'page';
        w.document.body.appendChild(view);
        view.dispatchEvent(new w.CustomEvent('pagehide', { bubbles: true, detail: {} }));
        view.remove();
    }
    {
        const A = book('a1', 30);
        let shim = null;
        const t = await setup({ items: { a1: A }, beforeLoad: w => { shim = plasmaShim(w); } });
        let pages = 0;
        t.w.document.addEventListener('pagehide', () => { pages++; }); // jellyfin-web's own page listeners (pageClassOn)
        shim.session.setActionHandler('nexttrack', () => {});
        shim.session.metadata = { title: 'File a1' };
        pageChange(t.w);
        check('plasma: with no book, a change of page reaches window as before', shim.gone === 1 && pages === 1);
        const sets = shim.metadataSets.length;
        await t.pm.play({ items: [A] });
        await turns();
        check('plasma: when the book plays after that, the shim is told its actions again', shim.actions.some(a => a[0] === 'skipad' && a[1])
            && last(shim.actions)[0] === 'skipad' && last(shim.actions)[1] === false && shim.callbacks.nexttrack && !shim.callbacks.skipad, shim.actions);
        check('plasma: and the metadata again', shim.metadataSets.length === sets + 2 && shim.metadataSets[sets] === null && shim.metadata.title === 'File a1');
        pageChange(t.w);
        check('plasma: while the book is loaded, a change of page stops at the document', shim.gone === 1 && pages === 2);
        t.player.pause();
        await turns();
        pageChange(t.w);
        check('plasma: paused too', shim.gone === 1 && pages === 3);
        const told = shim.actions.length;
        t.player.unpause();
        await turns();
        check('plasma: nothing told again when nothing was lost', shim.actions.length === told);
        t.w.dispatchEvent(new t.w.Event('pagehide'));
        check('plasma: the browser\'s own pagehide still reaches window', shim.gone === 2);
        await t.pm.stop();
        pageChange(t.w);
        check('plasma: stopped, a change of page reaches window again', shim.gone === 3);
        check('plasma: no playbackState of the player\'s own', typeof Object.getOwnPropertyDescriptor(t.w.navigator.mediaSession, 'playbackState').get === 'function'
            && shim.playbackState === 'none');
        done(t, 'plasma');
    }
    {
        const A = book('a1', 30);
        const t = await setup({ items: { a1: A } });
        let gone = 0;
        t.w.addEventListener('pagehide', () => { gone++; });
        await t.pm.play({ items: [A] });
        await turns();
        pageChange(t.w);
        check('plasma: without the extension, a change of page goes on to window', gone === 1);
        done(t, 'plasma none');
    }
});
