// ================================================================ audio-route
'use strict';
const {
    addMedia, appliedCount, appliedDetails, checks, checksOf, fakePm, modeOf, setup, test, throws, wait
} = require('../shared');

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
