// ================================================================ set-up and start: nothing switched on, modes, one fix failing, no polling
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const {
    fakePm, htmlVideoPlayer, jellyfinEvents, SCRIPT, SCRIPT_FIXES, setup, stopGuarded, test, tests, throws, UA, wait
} = require('../shared');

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
    const { w } = await setup([], { data: { f: 'pause-key', v: '0.33.0.0' } });
    check('set-up: a page sent while Jellyfin starts has the version in data-v, not in the URL', w.__webClientFixes.version === '0.33.0.0', w.__webClientFixes.version);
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
    // (the query cache, the API client, the SDK, the cast and audio players, a plugin), or on a player only at a reload or a move.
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
        pm._playQueueManager = methods(['getPlaylist', 'getRepeatMode', 'setRepeatMode', 'setPlaylist', 'queue', 'queueNext']); // its queue (repeat-mode, playlist-twice)
        const { w } = await setup(all, { events, ua, app: app && pm, before: win => {
            win.fetch = () => Promise.resolve({ ok: true, status: 200 });
            if (app) {
                win.NativeShell = shell;
                win.NavigationHelper.goBack = () => {};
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
        return [['window', w]].concat(prototypes(w), [['Events', events], ['playbackManager', pm], ['playQueueManager', pm._playQueueManager], ['NativeShell', shell], ['NavigationHelper', w.NavigationHelper || {}], ['player', video], ['playerClass', playerClass]])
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
    const player = 'player.play:9,player.currentTime:1,player.getDeviceProfile:1', chromiumPlayer = 'player.getDeviceProfile:2,player.play:9,player.currentTime:1';
    const pmStreams = 'playbackManager.setMaxStreamingBitrate:1,playbackManager.setAudioStreamIndex:1,playbackManager.setSubtitleStreamIndex:1,playbackManager.pause:1,playbackManager.unpause:1,playQueueManager.setPlaylist:2,playQueueManager.queue:1,playQueueManager.queueNext:1';
    check('wrapper guard: the Android app: what the script wraps', android === ['window.fetch:1,AudioContext.createMediaElementSource:1,NetworkInformation.downlinkMax:1,HTMLMediaElement.play:1', common,
        'Storage.setItem:1,Events.trigger:1,playbackManager.play:10,playbackManager.getPlayerState:1,playbackManager.stop:4,playbackManager.playPause:1,playbackManager.setCurrentPlaylistItem:3,playbackManager.previousTrack:3,playbackManager.seek:1,playbackManager.seekMs:1,playbackManager.nextTrack:5,playbackManager.nextItem:1', pmStreams,
        'NativeShell.enableFullscreen:1,NativeShell.disableFullscreen:1,NativeShell.updateMediaSession:1,NativeShell.hideMediaSession:1,NavigationHelper.goBack:1', player].join(), android);
    const browser = pmMethods => ['window.fetch:1,AudioContext.createMediaElementSource:1', common, 'Storage.getItem:1,Events.trigger:1', pmMethods, pmStreams, chromiumPlayer].join();
    check('wrapper guard: Chrome on a computer: what the script wraps', chrome === browser('playbackManager.play:9,playbackManager.getPlayerState:1,playbackManager.stop:4,playbackManager.playPause:1,playbackManager.setCurrentPlaylistItem:3,playbackManager.previousTrack:3,playbackManager.seek:1,playbackManager.nextTrack:5,playbackManager.nextItem:1'), chrome);
    check('wrapper guard: Jellyfin Desktop: what the script wraps', desktop === browser('playbackManager.play:9,playbackManager.getPlayerState:1,playbackManager.stop:4,playbackManager.playPause:1,playbackManager.setCurrentPlaylistItem:3,playbackManager.previousTrack:4,playbackManager.seek:1,playbackManager.nextTrack:6,playbackManager.nextItem:1'), desktop);
});
test('set-up', async check => {
    // Every fix's file shares the script's one scope, where a second function of the same name silently replaces the
    // first, the earlier fix then calling the later one's (audio-route's first draft did that to stale-player's).
    const names = [...SCRIPT.matchAll(/^ {4}(?:function (\w+)|var (\w+)\b)/gm)].map(m => m[1] || m[2]);
    const twice = names.filter((n, i) => names.indexOf(n) !== i);
    check('scope: no function or variable declared twice in the script\'s scope', names.length > 100 && !twice.length, twice.join());
});
test('set-up', async check => {
    // The tests follow the catalogue (Fixes.cs), whose order the server tests hold fixes.js and the settings page to:
    // set-up, the reports, then a file per fix in that order, playing-favorite's (on the server, no file in
    // Web/fixes) included, each testing its own fix. All of them, so not with WCF_ONLY. Two fixes that landed the same day once put early-tracks' tests ahead of next-stop's.
    const catalogue = [...fs.readFileSync(path.join(__dirname, '../../../Jellyfin.Plugin.WebClientFixes/Fixes.cs'), 'utf8').matchAll(/new FixInfo\("([^"]+)"/g)].map(m => m[1]);
    const groups = tests.map(t => t.name.replace(/ \d+$/, '')).filter((g, i, all) => g !== all[i - 1]);
    const expected = ['set-up', 'reports'].concat(catalogue.filter(id => groups.includes(id)));
    check('tests: set-up, the reports, then each fix\'s blocks together, in the catalogue\'s order', catalogue.length > 40 && (process.env.WCF_ONLY || groups.join() === expected.join()), groups.join());
    // The shared start-up check (tools/live-start.js) turns every fix on through tools/live-start-init.js, an
    // --init-module whose arg reads the fixes from fixes.js; moduleScript is how the tool turns it into the page's script.
    const initFile = path.join(__dirname, '../../../tools/live-start-init.js');
    const initFixes = require(initFile).arg(), initScript = require('../../../../tools/live-start.js').moduleScript(initFile);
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
